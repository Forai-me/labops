"""FastAPI application entry point."""

import contextlib
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from pathlib import Path

from fastapi import FastAPI, Response, status
from fastapi.responses import FileResponse, JSONResponse
from fastapi.staticfiles import StaticFiles
from starlette.datastructures import Headers, MutableHeaders
from starlette.types import ASGIApp, Message, Receive, Scope, Send

from app.auth import is_valid_origin
from app.config import is_trusted_proxy, settings, validate_runtime_settings
from app.db import init_db
from app.routers import (
    audit,
    auth,
    commands,
    docker_ops,
    files,
    gpio,
    hosts,
    proxmox,
    summary,
    system_ops,
    terminal,
    tokens,
    wol,
)
from app.ssh_service import ensure_ssh_keypair, ssh_pool

_MUTATING_METHODS = frozenset({"POST", "PUT", "PATCH", "DELETE"})

_SECURITY_HEADERS: tuple[tuple[str, str], ...] = (
    ("X-Content-Type-Options", "nosniff"),
    ("X-Frame-Options", "DENY"),
    ("Referrer-Policy", "strict-origin-when-cross-origin"),
    ("Permissions-Policy", "camera=(), microphone=(), geolocation=()"),
    (
        "Content-Security-Policy",
        "default-src 'self'; "
        "script-src 'self'; "
        "style-src 'self' 'unsafe-inline'; "
        "img-src 'self' data:; "
        "font-src 'self' data:; "
        "connect-src 'self' ws: wss:; "
        "frame-ancestors 'none'; "
        "object-src 'none'; "
        "base-uri 'self'",
    ),
)


class CSRFAndOriginMiddleware:
    """Pure ASGI middleware enforcing Origin/CSRF on mutating /api/* routes & security headers."""

    def __init__(self, app: ASGIApp) -> None:
        self.app = app

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] == "http":
            method = str(scope.get("method", "GET")).upper()
            path = str(scope.get("path", ""))
            client = scope.get("client")
            client_host = client[0] if client else None

            if path.startswith("/api/") and method in _MUTATING_METHODS:
                headers = Headers(scope=scope)
                if not is_valid_origin(
                    headers.get("origin"),
                    headers.get("host"),
                    headers.get("x-forwarded-host"),
                    headers.get("x-forwarded-proto"),
                    require_present=False,
                    trusted_proxy=is_trusted_proxy(client_host),
                ):
                    resp = JSONResponse(
                        {"detail": "Invalid request origin"},
                        status_code=status.HTTP_403_FORBIDDEN,
                    )
                    await resp(scope, receive, send)
                    return

                if not (headers.get("x-labops-csrf") or "").strip():
                    resp = JSONResponse(
                        {"detail": "Missing or invalid CSRF header"},
                        status_code=status.HTTP_403_FORBIDDEN,
                    )
                    await resp(scope, receive, send)
                    return

            async def send_with_security_headers(message: Message) -> None:
                if message["type"] == "http.response.start":
                    resp_headers = MutableHeaders(scope=message)
                    for header_name, header_val in _SECURITY_HEADERS:
                        if header_name not in resp_headers:
                            resp_headers[header_name] = header_val
                await send(message)

            await self.app(scope, receive, send_with_security_headers)
            return

        await self.app(scope, receive, send)


@asynccontextmanager
async def lifespan(_app: FastAPI) -> AsyncIterator[None]:
    """Validate runtime settings, initialize SQLite schema, and manage SSH pool lifecycle."""
    validate_runtime_settings()
    await init_db()
    with contextlib.suppress(OSError):
        ensure_ssh_keypair()
    await ssh_pool.start()
    try:
        yield
    finally:
        await ssh_pool.close_all()


app = FastAPI(
    title=settings.app_name,
    version="0.6.1",
    lifespan=lifespan,
    docs_url="/docs" if settings.docs_enabled else None,
    redoc_url="/redoc" if settings.docs_enabled else None,
    openapi_url="/openapi.json" if settings.docs_enabled else None,
)
app.add_middleware(CSRFAndOriginMiddleware)

app.include_router(auth.router)
app.include_router(hosts.router)
app.include_router(commands.router)
app.include_router(docker_ops.router)
app.include_router(proxmox.router)
app.include_router(files.router)
app.include_router(gpio.router)
app.include_router(system_ops.router)
app.include_router(audit.router)
app.include_router(tokens.router)
app.include_router(summary.router)
app.include_router(wol.router)
app.include_router(terminal.router)


@app.get("/api/health")
async def health() -> dict[str, str]:
    """Return basic service health status."""
    return {"status": "ok", "service": "labops"}


def mount_frontend(application: FastAPI, static_dir: Path) -> None:
    """Serve built frontend SPA assets when available."""
    index_file = static_dir / "index.html"
    if not index_file.exists():
        return

    assets_dir = static_dir / "assets"
    if assets_dir.exists():
        application.mount("/assets", StaticFiles(directory=assets_dir), name="assets")

    @application.get("/{full_path:path}")
    async def spa_fallback(full_path: str) -> Response:
        if full_path == "api" or full_path.startswith("api/"):
            return JSONResponse(
                {"detail": "Not found"},
                status_code=status.HTTP_404_NOT_FOUND,
            )
        candidate = (static_dir / full_path).resolve()
        if candidate.is_file() and candidate.is_relative_to(static_dir.resolve()):
            return FileResponse(candidate)
        return FileResponse(index_file, headers={"Cache-Control": "no-cache"})


mount_frontend(app, settings.static_dir)
