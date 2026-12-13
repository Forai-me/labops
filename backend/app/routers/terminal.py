"""Interactive WebSocket SSH PTY terminal endpoint."""

import asyncio
import contextlib
import json
import shlex

from fastapi import APIRouter, Query, WebSocket, WebSocketDisconnect, status

from app.auth import authenticate_websocket, is_valid_origin
from app.config import is_trusted_proxy
from app.db import record_audit
from app.deps import get_host_by_id
from app.file_service import normalize_posix_path
from app.ssh_service import ssh_pool

router = APIRouter(tags=["terminal"])

MIN_COLS = 10
MAX_COLS = 500
MIN_ROWS = 5
MAX_ROWS = 200
WS_IDLE_TIMEOUT_SECONDS = 300.0


def sanitize_terminal_cwd(cwd: str | None) -> str | None:
    """Validate and normalize an optional initial POSIX working directory."""
    if not cwd:
        return None
    cleaned = cwd.strip()
    if not cleaned:
        return None
    if any(ord(ch) < 32 or ord(ch) == 127 for ch in cleaned):
        return None
    return normalize_posix_path(cleaned)


def build_cwd_shell_command(cwd: str) -> str:
    """Build a POSIX-safe shell exec command that enters cwd before starting the login shell."""
    quoted = shlex.quote(cwd)
    return f'exec /bin/sh -c \'cd -- "$1" 2>/dev/null; exec "${{SHELL:-/bin/sh}}" -l\' _ {quoted}'


@router.websocket("/api/ws/terminal/{host_id}")
async def terminal_ws(
    websocket: WebSocket,
    host_id: int,
    cwd: str | None = Query(default=None),
) -> None:
    """Bridge browser xterm.js WebSocket with an interactive remote SSH PTY."""
    client_host = websocket.client.host if websocket.client else None
    if not is_valid_origin(
        websocket.headers.get("origin"),
        websocket.headers.get("host"),
        websocket.headers.get("x-forwarded-host"),
        websocket.headers.get("x-forwarded-proto"),
        require_present=True,
        trusted_proxy=is_trusted_proxy(client_host),
    ):
        await websocket.close(code=status.WS_1008_POLICY_VIOLATION)
        return

    username = await authenticate_websocket(websocket)
    if not username:
        await websocket.close(code=status.WS_1008_POLICY_VIOLATION)
        return

    host = await get_host_by_id(host_id)
    if host is None:
        await websocket.close(code=status.WS_1008_POLICY_VIOLATION)
        return

    initial_cwd = sanitize_terminal_cwd(cwd)
    await record_audit(
        username,
        "terminal.open",
        host.name,
        f"cwd={initial_cwd}" if initial_cwd else "",
    )
    await websocket.accept()

    try:
        async with ssh_pool.lease(host) as conn:
            create_kwargs: dict[str, object] = {
                "term_type": "xterm-256color",
                "term_size": (80, 24),
                "encoding": None,
            }
            if initial_cwd:
                process = await conn.create_process(
                    build_cwd_shell_command(initial_cwd),
                    **create_kwargs,
                )
            else:
                process = await conn.create_process(**create_kwargs)

            async def forward_ssh_to_ws() -> None:
                while True:
                    data = await process.stdout.read(4096)
                    if not data:
                        break
                    await websocket.send_bytes(data)

            async def forward_ws_to_ssh() -> None:
                while True:
                    try:
                        message = await asyncio.wait_for(
                            websocket.receive(),
                            timeout=WS_IDLE_TIMEOUT_SECONDS,
                        )
                    except TimeoutError:
                        with contextlib.suppress(Exception):
                            await websocket.send_text(
                                json.dumps({"type": "error", "detail": "Idle timeout"})
                            )
                        break

                    if message.get("type") == "websocket.disconnect":
                        break
                    text_data = message.get("text")
                    bytes_data = message.get("bytes")

                    # Strict framing: text frames are JSON control commands only;
                    # binary frames carry raw PTY stdin bytes (never JSON-parsed).
                    if bytes_data is not None:
                        if bytes_data:
                            process.stdin.write(bytes_data)
                            await process.stdin.drain()
                    elif text_data is not None:
                        try:
                            payload = json.loads(text_data)
                        except (ValueError, TypeError):
                            continue
                        if not isinstance(payload, dict):
                            continue
                        msg_type = payload.get("type")
                        if msg_type == "resize":
                            try:
                                cols = max(MIN_COLS, min(MAX_COLS, int(payload.get("cols", 80))))
                                rows = max(MIN_ROWS, min(MAX_ROWS, int(payload.get("rows", 24))))
                            except (ValueError, TypeError):
                                continue
                            process.change_terminal_size(cols, rows)
                        elif msg_type == "ping":
                            await websocket.send_text(json.dumps({"type": "pong"}))

            ssh_task = asyncio.create_task(forward_ssh_to_ws())
            ws_task = asyncio.create_task(forward_ws_to_ssh())

            try:
                done, pending = await asyncio.wait(
                    {ssh_task, ws_task},
                    return_when=asyncio.FIRST_COMPLETED,
                )
                for task in pending:
                    task.cancel()
                for task in done:
                    with contextlib.suppress(
                        WebSocketDisconnect, asyncio.CancelledError, Exception
                    ):
                        task.result()
            finally:
                with contextlib.suppress(Exception):
                    process.stdin.write_eof()
                    await process.stdin.drain()
                with contextlib.suppress(Exception):
                    process.send_signal("HUP")
                with contextlib.suppress(Exception):
                    process.terminate()
                with contextlib.suppress(Exception):
                    await asyncio.wait_for(process.wait_closed(), timeout=1.5)
                with contextlib.suppress(Exception):
                    process.close()
    except WebSocketDisconnect:
        pass
    except Exception as exc:
        with contextlib.suppress(Exception):
            await websocket.send_bytes(f"\r\n[SSH terminal error: {exc}]\r\n".encode())
    finally:
        with contextlib.suppress(Exception):
            await websocket.close()
