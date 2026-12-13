"""Authentication, signed cookie sessions, origin validation, and login rate limiting."""

import base64
import hashlib
import hmac
import json
import secrets
import time
import urllib.parse
from datetime import UTC, datetime

from argon2 import PasswordHasher
from argon2.exceptions import VerifyMismatchError
from fastapi import Cookie, HTTPException, Request, WebSocket, status

from app.config import is_trusted_proxy, settings
from app.db import get_db, utc_now_iso

SESSION_COOKIE_NAME = "labops_session"
SUMMARY_TOKEN_SCOPE = "summary:read"
API_TOKEN_PREFIX = "lo_sum_"
API_TOKEN_TOUCH_INTERVAL_SECONDS = 300
_password_hasher = PasswordHasher()


class LoginRateLimiter:
    """Bounded in-memory sliding window rate limiter for failed auth/2FA attempts."""

    def __init__(self, max_tracked_keys: int = 1024) -> None:
        self._attempts: dict[str, list[float]] = {}
        self._max_tracked_keys = max_tracked_keys

    def _prune(self, key: str, now: float) -> list[float]:
        cutoff = now - settings.rate_limit_window_seconds
        existing = self._attempts.get(key)
        if not existing:
            self._attempts.pop(key, None)
            return []
        recent = [ts for ts in existing if ts > cutoff]
        if recent:
            self._attempts[key] = recent
        else:
            self._attempts.pop(key, None)
        return recent

    def _evict_if_full(self, now: float) -> None:
        if len(self._attempts) < self._max_tracked_keys:
            return
        cutoff = now - settings.rate_limit_window_seconds
        for tracked_key in list(self._attempts.keys()):
            recent = [ts for ts in self._attempts[tracked_key] if ts > cutoff]
            if recent:
                self._attempts[tracked_key] = recent
            else:
                self._attempts.pop(tracked_key, None)

        while len(self._attempts) >= self._max_tracked_keys:
            oldest_key = min(
                self._attempts,
                key=lambda k: self._attempts[k][-1] if self._attempts[k] else 0.0,
            )
            self._attempts.pop(oldest_key, None)

    def is_limited(self, key: str) -> bool:
        """Return True if the caller has exceeded allowed failed attempts."""
        now = time.monotonic()
        return len(self._prune(key, now)) >= settings.rate_limit_max_attempts

    def record_failure(self, key: str) -> None:
        """Record a failed attempt timestamp for the given IP/key."""
        now = time.monotonic()
        recent = self._prune(key, now)
        if not recent:
            self._evict_if_full(now)
            self._attempts[key] = [now]
        else:
            recent.append(now)

    def reset(self, key: str) -> None:
        """Clear failed attempts after a successful verification."""
        self._attempts.pop(key, None)


rate_limiter = LoginRateLimiter()


def verify_password(plain_password: str, password_hash: str) -> bool:
    """Verify a plaintext password against an Argon2 hash."""
    if not password_hash:
        return False
    try:
        return _password_hasher.verify(password_hash, plain_password)
    except VerifyMismatchError:
        return False
    except Exception:
        return False


def _password_version_digest() -> str:
    """Return a short digest bound to the configured admin_password_hash."""
    if not settings.admin_password_hash:
        return ""
    return hashlib.sha256(settings.admin_password_hash.encode("utf-8")).hexdigest()[:16]


def _sign(payload: str) -> str:
    mac = hmac.new(
        settings.session_secret.encode("utf-8"),
        payload.encode("utf-8"),
        hashlib.sha256,
    ).digest()
    return base64.urlsafe_b64encode(mac).decode("ascii").rstrip("=")


def create_session_token(username: str, session_epoch: int = 0) -> str:
    """Create a signed session token bound to jti, expiration, password hash, and session epoch."""
    exp = int(time.time()) + settings.session_ttl_hours * 3600
    jti = secrets.token_urlsafe(16)
    payload_obj = {
        "u": username,
        "exp": exp,
        "jti": jti,
        "pw": _password_version_digest(),
        "ep": session_epoch,
    }
    payload_json = json.dumps(payload_obj, separators=(",", ":"), sort_keys=True)
    encoded = base64.urlsafe_b64encode(payload_json.encode("utf-8")).decode("ascii").rstrip("=")
    sig = _sign(encoded)
    return f"{encoded}.{sig}"


def parse_session_claims(token: str | None) -> tuple[str, str, int, int] | None:
    """Synchronously verify token signature, expiration, and password hash binding.

    Returns `(username, jti, exp, session_epoch)` or None.
    """
    if not token or "." not in token:
        return None
    try:
        encoded, sig = token.split(".", 1)
        expected_sig = _sign(encoded)
        if not hmac.compare_digest(sig, expected_sig):
            return None

        padded = encoded + "=" * (-len(encoded) % 4)
        payload_raw = base64.urlsafe_b64decode(padded.encode("ascii")).decode("utf-8")
        data = json.loads(payload_raw)
        if not isinstance(data, dict):
            return None

        username = data.get("u")
        jti = data.get("jti")
        exp = data.get("exp")
        pw_ver = data.get("pw")
        ep = data.get("ep", 0)

        if (
            not isinstance(username, str)
            or not username
            or not isinstance(jti, str)
            or not jti
            or not isinstance(exp, int)
            or isinstance(exp, bool)
            or not isinstance(pw_ver, str)
            or not isinstance(ep, int)
            or isinstance(ep, bool)
        ):
            return None

        if exp < int(time.time()):
            return None

        current_pw_ver = _password_version_digest()
        if not current_pw_ver or not hmac.compare_digest(pw_ver, current_pw_ver):
            return None

        return (username, jti, exp, ep)
    except Exception:
        return None


async def get_session_epoch() -> int:
    """Return the current global session epoch integer from SQLite app_settings."""
    async with get_db() as db:
        cursor = await db.execute("SELECT value FROM app_settings WHERE key = 'session_epoch'")
        row = await cursor.fetchone()
        if row and str(row["value"]).isdigit():
            return int(row["value"])
        return 0


async def bump_session_epoch() -> int:
    """Increment and persist the global session epoch to invalidate all older sessions."""
    async with get_db() as db:
        cursor = await db.execute("SELECT value FROM app_settings WHERE key = 'session_epoch'")
        row = await cursor.fetchone()
        current = int(row["value"]) if row and str(row["value"]).isdigit() else 0
        next_epoch = current + 1
        await db.execute(
            "INSERT INTO app_settings (key, value) VALUES ('session_epoch', ?) "
            "ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            (str(next_epoch),),
        )
        await db.commit()
        return next_epoch


async def is_session_revoked(jti: str) -> bool:
    """Return True if the given token jti has been revoked in SQLite."""
    async with get_db() as db:
        cursor = await db.execute("SELECT 1 FROM revoked_sessions WHERE jti = ?", (jti,))
        row = await cursor.fetchone()
        return row is not None


async def revoke_session(jti: str, expires_at: int) -> None:
    """Persist a revoked token jti in SQLite and prune already-expired entries."""
    now_ts = int(time.time())
    async with get_db() as db:
        await db.execute(
            "INSERT INTO revoked_sessions (jti, expires_at, revoked_at) VALUES (?, ?, ?) "
            "ON CONFLICT(jti) DO NOTHING",
            (jti, expires_at, utc_now_iso()),
        )
        await db.execute("DELETE FROM revoked_sessions WHERE expires_at < ?", (now_ts,))
        await db.commit()


async def verify_session_token(token: str | None) -> str | None:
    """Validate a session token including server-side revocation and session_epoch check."""
    claims = parse_session_claims(token)
    if claims is None:
        return None
    username, jti, _exp, token_epoch = claims
    async with get_db() as db:
        cursor = await db.execute("SELECT 1 FROM revoked_sessions WHERE jti = ?", (jti,))
        if await cursor.fetchone() is not None:
            return None
        ep_cursor = await db.execute(
            "SELECT value FROM app_settings WHERE key = 'session_epoch'"
        )
        ep_row = await ep_cursor.fetchone()
        current_epoch = int(ep_row["value"]) if ep_row and str(ep_row["value"]).isdigit() else 0
        if token_epoch != current_epoch:
            return None
    return username


def _normalize_host_port(netloc: str, scheme: str) -> str:
    netloc = netloc.strip().lower()
    if scheme in ("http", "ws") and netloc.endswith(":80"):
        return netloc[:-3]
    if scheme in ("https", "wss") and netloc.endswith(":443"):
        return netloc[:-4]
    return netloc


def _last_header_value(raw: str | None) -> str:
    """Return the last comma-separated value (the one added by the nearest proxy)."""
    if not raw:
        return ""
    parts = [part.strip() for part in raw.split(",") if part.strip()]
    return parts[-1] if parts else ""


def is_valid_origin(
    origin: str | None,
    host_header: str | None,
    forwarded_host: str | None,
    forwarded_proto: str | None = None,
    *,
    require_present: bool = False,
    trusted_proxy: bool = False,
) -> bool:
    """Validate an Origin header against Host (and X-Forwarded-* from trusted proxies only)."""
    if origin is None:
        return not require_present

    origin_clean = origin.strip()
    if not origin_clean or origin_clean.lower() == "null":
        return False

    parsed = urllib.parse.urlparse(origin_clean)
    scheme = parsed.scheme.lower()
    if scheme not in {"http", "https"} or not parsed.netloc:
        return False
    if parsed.path not in ("", "/") or parsed.query or parsed.fragment:
        return False
    if parsed.username is not None or parsed.password is not None:
        return False

    if trusted_proxy and forwarded_proto:
        proto = _last_header_value(forwarded_proto).lower()
        if proto in {"http", "https"} and scheme != proto:
            return False

    origin_host = _normalize_host_port(parsed.netloc, scheme)
    candidates: set[str] = set()
    if trusted_proxy and forwarded_host:
        fh = _last_header_value(forwarded_host)
        if fh:
            candidates.add(_normalize_host_port(fh, scheme))
    if host_header:
        hh = host_header.strip()
        if hh:
            candidates.add(_normalize_host_port(hh, scheme))

    return bool(candidates) and origin_host in candidates


def get_client_ip(request: Request) -> str:
    """Extract client IP, trusting X-Forwarded-For only from configured trusted proxies."""
    direct_host = request.client.host if request.client else ""
    if is_trusted_proxy(direct_host):
        forwarded = _last_header_value(request.headers.get("x-forwarded-for"))
        if forwarded:
            return forwarded
    return direct_host or "unknown"


async def require_auth(
    labops_session: str | None = Cookie(default=None, alias=SESSION_COOKIE_NAME),
) -> str:
    """FastAPI dependency enforcing an authenticated session cookie."""
    username = await verify_session_token(labops_session)
    if not username:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Authentication required",
        )
    return username


async def authenticate_websocket(websocket: WebSocket) -> str | None:
    """Validate session cookie on a WebSocket handshake."""
    token = websocket.cookies.get(SESSION_COOKIE_NAME)
    return await verify_session_token(token)


def hash_api_token(raw_token: str) -> str:
    """Return a SHA-256 hex digest for a high-entropy API Bearer token."""
    return hashlib.sha256(raw_token.encode("utf-8")).hexdigest()


def generate_api_token() -> tuple[str, str, str]:
    """Generate a new summary read-only token returning (raw_token, display_prefix, sha256_hash)."""
    raw = f"{API_TOKEN_PREFIX}{secrets.token_urlsafe(32)}"
    prefix = raw[:15]
    return raw, prefix, hash_api_token(raw)


async def verify_summary_bearer_token(raw_token: str) -> str | None:
    """Verify a Bearer token against SQLite `api_tokens` with strict `summary:read` scope."""
    cleaned = raw_token.strip()
    if not cleaned:
        return None
    digest = hash_api_token(cleaned)
    async with get_db() as db:
        cursor = await db.execute(
            "SELECT id, name, scope, last_used_at FROM api_tokens WHERE token_hash = ?",
            (digest,),
        )
        row = await cursor.fetchone()
        if row is None or str(row["scope"]) != SUMMARY_TOKEN_SCOPE:
            return None
        if _token_touch_due(row["last_used_at"]):
            await db.execute(
                "UPDATE api_tokens SET last_used_at = ? WHERE id = ?",
                (utc_now_iso(), int(row["id"])),
            )
            await db.commit()
        return f"token:{row['name']}"


def _token_touch_due(last_used_at: str | None) -> bool:
    """Throttle `last_used_at` writes so polling widgets don't hammer SQLite."""
    if not last_used_at:
        return True
    try:
        last = datetime.strptime(last_used_at, "%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=UTC)
    except ValueError:
        return True
    return (datetime.now(UTC) - last).total_seconds() >= API_TOKEN_TOUCH_INTERVAL_SECONDS


async def require_summary_auth(
    request: Request,
    labops_session: str | None = Cookie(default=None, alias=SESSION_COOKIE_NAME),
) -> tuple[str, bool]:
    """Allow either a `summary:read` Bearer token or an authenticated admin session cookie.

    Returns `(principal, is_session_admin)`.
    """
    auth_header = (request.headers.get("authorization") or "").strip()
    if auth_header:
        parts = auth_header.split(None, 1)
        if len(parts) != 2 or parts[0].lower() != "bearer":
            raise HTTPException(
                status_code=status.HTTP_401_UNAUTHORIZED,
                detail="Invalid Authorization header",
            )
        rate_key = f"bearer:{get_client_ip(request)}"
        if rate_limiter.is_limited(rate_key):
            raise HTTPException(
                status_code=status.HTTP_429_TOO_MANY_REQUESTS,
                detail="Too many failed token attempts",
            )
        principal = await verify_summary_bearer_token(parts[1])
        if not principal:
            rate_limiter.record_failure(rate_key)
            raise HTTPException(
                status_code=status.HTTP_401_UNAUTHORIZED,
                detail="Invalid API token",
            )
        rate_limiter.reset(rate_key)
        return (principal, False)

    username = await verify_session_token(labops_session)
    if not username:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Authentication required",
        )
    return (username, True)
