"""Authentication endpoints (login, logout, current user, and TOTP 2FA)."""

import hmac
import time

import pyotp
from fastapi import APIRouter, Cookie, Depends, HTTPException, Request, Response, status
from fastapi.responses import JSONResponse
from pydantic import BaseModel

from app.auth import (
    SESSION_COOKIE_NAME,
    _last_header_value,
    create_session_token,
    get_client_ip,
    parse_session_claims,
    rate_limiter,
    require_auth,
    revoke_session,
    verify_password,
)
from app.config import is_trusted_proxy, settings
from app.db import get_db, record_audit

router = APIRouter(prefix="/api/auth", tags=["auth"])


class LoginRequest(BaseModel):
    username: str
    password: str
    totp_code: str = ""


class AuthStatusResponse(BaseModel):
    username: str
    authenticated: bool = True


class TwoFactorSetupResponse(BaseModel):
    secret: str
    otpauth_uri: str


class TwoFactorCodeRequest(BaseModel):
    code: str


def _effective_cookie_secure(request: Request) -> bool:
    """Return True if session cookie should be marked Secure for this request."""
    if settings.cookie_secure:
        return True
    if request.url.scheme == "https":
        return True
    client_host = request.client.host if request.client else ""
    if is_trusted_proxy(client_host):
        fwd_proto = _last_header_value(request.headers.get("x-forwarded-proto")).lower()
        if fwd_proto == "https":
            return True
    return False


def _match_totp_step(secret: str, code: str, valid_window: int = 1) -> int | None:
    """Return the matched 30-second TOTP counter step, or None if invalid."""
    cleaned = code.strip()
    if not cleaned:
        return None
    totp = pyotp.TOTP(secret)
    now_step = int(time.time()) // totp.interval
    for offset in range(-valid_window, valid_window + 1):
        step = now_step + offset
        if step < 0:
            continue
        expected = totp.at(step * totp.interval)
        if hmac.compare_digest(expected, cleaned):
            return step
    return None


async def _verify_totp_no_replay(secret: str, code: str) -> bool:
    """Verify a TOTP code and reject replayed codes within the same or older 30s step."""
    matched_step = _match_totp_step(secret, code, valid_window=1)
    if matched_step is None:
        return False
    last_raw = await _get_setting("totp_last_step")
    last_step = int(last_raw) if last_raw.isdigit() else -1
    if matched_step <= last_step:
        return False
    await _set_setting("totp_last_step", str(matched_step))
    return True


async def _get_setting(key: str) -> str:
    async with get_db() as db:
        cursor = await db.execute("SELECT value FROM app_settings WHERE key = ?", (key,))
        row = await cursor.fetchone()
        return str(row["value"]) if row else ""


async def _set_setting(key: str, value: str) -> None:
    async with get_db() as db:
        await db.execute(
            "INSERT INTO app_settings (key, value) VALUES (?, ?) "
            "ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            (key, value),
        )
        await db.commit()


@router.post("/login", response_model=AuthStatusResponse)
async def login(
    body: LoginRequest, request: Request, response: Response
) -> AuthStatusResponse | JSONResponse:
    """Authenticate user with Argon2 password hash, optional TOTP 2FA, and cookie session."""
    client_ip = get_client_ip(request)
    if rate_limiter.is_limited(client_ip):
        raise HTTPException(
            status_code=status.HTTP_429_TOO_MANY_REQUESTS,
            detail="Too many failed login attempts. Try again later.",
        )

    if not settings.admin_password_hash:
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail="Server admin password is not configured.",
        )

    username_ok = hmac.compare_digest(body.username.strip(), settings.admin_username)
    password_ok = verify_password(body.password, settings.admin_password_hash)

    if not (username_ok and password_ok):
        rate_limiter.record_failure(client_ip)
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Invalid username or password",
        )

    totp_enabled = await _get_setting("totp_enabled") == "1"
    totp_secret = await _get_setting("totp_secret")
    if totp_enabled and totp_secret:
        code = body.totp_code.strip()
        if not code:
            return JSONResponse(
                status_code=status.HTTP_401_UNAUTHORIZED,
                content={"detail": "2FA code required", "totp_required": True},
            )
        if not await _verify_totp_no_replay(totp_secret, code):
            rate_limiter.record_failure(client_ip)
            return JSONResponse(
                status_code=status.HTTP_401_UNAUTHORIZED,
                content={"detail": "Invalid 2FA code", "totp_required": True},
            )

    rate_limiter.reset(client_ip)
    await record_audit(settings.admin_username, "auth.login", client_ip)
    token = create_session_token(settings.admin_username)
    response.set_cookie(
        key=SESSION_COOKIE_NAME,
        value=token,
        httponly=True,
        samesite="lax",
        secure=_effective_cookie_secure(request),
        max_age=settings.session_ttl_hours * 3600,
        path="/",
    )
    return AuthStatusResponse(username=settings.admin_username)


@router.post("/logout")
async def logout(
    request: Request,
    response: Response,
    labops_session: str | None = Cookie(default=None, alias=SESSION_COOKIE_NAME),
) -> dict[str, bool]:
    """Revoke the active session token and clear the session cookie."""
    claims = parse_session_claims(labops_session)
    if claims is not None:
        username, jti, exp = claims
        await revoke_session(jti, exp)
        await record_audit(username, "auth.logout", get_client_ip(request))
    response.delete_cookie(
        key=SESSION_COOKIE_NAME,
        path="/",
        httponly=True,
        samesite="lax",
        secure=_effective_cookie_secure(request),
    )
    return {"ok": True}


@router.get("/me", response_model=AuthStatusResponse)
async def me(username: str = Depends(require_auth)) -> AuthStatusResponse:
    """Return the currently authenticated username."""
    return AuthStatusResponse(username=username)


@router.get("/2fa/status", dependencies=[Depends(require_auth)])
async def two_factor_status() -> dict[str, bool]:
    """Return whether TOTP 2FA is currently enabled."""
    enabled = await _get_setting("totp_enabled") == "1"
    return {"enabled": enabled}


@router.post(
    "/2fa/setup",
    response_model=TwoFactorSetupResponse,
)
async def two_factor_setup(
    request: Request,
    username: str = Depends(require_auth),
) -> TwoFactorSetupResponse:
    """Generate a new pending TOTP secret and provisioning URI."""
    if await _get_setting("totp_enabled") == "1":
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="2FA is already enabled. Disable it first before setting up a new secret.",
        )
    secret = pyotp.random_base32()
    await _set_setting("totp_pending_secret", secret)
    uri = pyotp.TOTP(secret).provisioning_uri(
        name=settings.admin_username,
        issuer_name=settings.app_name,
    )
    await record_audit(username, "auth.2fa_setup", get_client_ip(request))
    return TwoFactorSetupResponse(secret=secret, otpauth_uri=uri)


@router.post("/2fa/enable")
async def two_factor_enable(
    body: TwoFactorCodeRequest,
    request: Request,
    username: str = Depends(require_auth),
) -> dict[str, bool]:
    """Verify a TOTP code against the pending secret and enable 2FA."""
    if await _get_setting("totp_enabled") == "1":
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="2FA is already enabled. Disable it first.",
        )
    client_ip = get_client_ip(request)
    rate_key = f"2fa:{client_ip}"
    if rate_limiter.is_limited(rate_key):
        raise HTTPException(
            status_code=status.HTTP_429_TOO_MANY_REQUESTS,
            detail="Too many failed 2FA attempts. Try again later.",
        )

    pending = await _get_setting("totp_pending_secret")
    if not pending:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Run 2FA setup first",
        )
    if _match_totp_step(pending, body.code, valid_window=1) is None:
        rate_limiter.record_failure(rate_key)
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Invalid TOTP verification code",
        )
    rate_limiter.reset(rate_key)
    await _set_setting("totp_secret", pending)
    await _set_setting("totp_enabled", "1")
    await _set_setting("totp_pending_secret", "")
    await _set_setting("totp_last_step", "")
    await record_audit(username, "auth.2fa_enable", client_ip)
    return {"enabled": True}


@router.post("/2fa/disable")
async def two_factor_disable(
    body: TwoFactorCodeRequest,
    request: Request,
    username: str = Depends(require_auth),
) -> dict[str, bool]:
    """Verify current TOTP code and disable 2FA."""
    client_ip = get_client_ip(request)
    rate_key = f"2fa:{client_ip}"
    if rate_limiter.is_limited(rate_key):
        raise HTTPException(
            status_code=status.HTTP_429_TOO_MANY_REQUESTS,
            detail="Too many failed 2FA attempts. Try again later.",
        )

    secret = await _get_setting("totp_secret")
    if not secret or not await _verify_totp_no_replay(secret, body.code):
        rate_limiter.record_failure(rate_key)
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Invalid TOTP verification code",
        )
    rate_limiter.reset(rate_key)
    await _set_setting("totp_enabled", "0")
    await _set_setting("totp_secret", "")
    await _set_setting("totp_pending_secret", "")
    await _set_setting("totp_last_step", "")
    await record_audit(username, "auth.2fa_disable", client_ip)
    return {"enabled": False}
