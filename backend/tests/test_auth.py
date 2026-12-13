"""Authentication, CSRF/Origin, session revocation, SPA fallback, and WS CSWSH tests."""

import asyncio
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from starlette.websockets import WebSocketDisconnect

from app.auth import SESSION_COOKIE_NAME
from app.config import settings, validate_runtime_settings
from app.main import app, mount_frontend
from app.ssh_service import ssh_pool


def test_unauthenticated_me_returns_401(client: TestClient) -> None:
    """Unauthenticated requests to /api/auth/me must fail with 401."""
    res = client.get("/api/auth/me")
    assert res.status_code == 401


def test_login_and_logout_flow(client: TestClient) -> None:
    """Valid login issues session cookie; logout revokes token and clears cookie."""
    res = client.post("/api/auth/login", json={"username": "admin", "password": "super-secret"})
    assert res.status_code == 200
    assert res.json()["username"] == "admin"

    token = client.cookies.get(SESSION_COOKIE_NAME)
    assert token

    me_res = client.get("/api/auth/me")
    assert me_res.status_code == 200
    assert me_res.json()["authenticated"] is True

    logout_res = client.post("/api/auth/logout")
    assert logout_res.status_code == 200
    assert client.get("/api/auth/me").status_code == 401

    # Replaying the revoked cookie token must still fail with 401
    client.cookies.set(SESSION_COOKIE_NAME, token)
    replay_res = client.get("/api/auth/me")
    assert replay_res.status_code == 401


def test_login_rate_limiting(client: TestClient) -> None:
    """Repeated failed logins trigger HTTP 429 rate limiting."""
    for _ in range(3):
        res = client.post("/api/auth/login", json={"username": "admin", "password": "wrong"})
        assert res.status_code == 401

    blocked = client.post("/api/auth/login", json={"username": "admin", "password": "wrong"})
    assert blocked.status_code == 429


def test_validate_runtime_settings_rejects_weak_secrets(monkeypatch: pytest.MonkeyPatch) -> None:
    """Runtime startup validation must reject empty, default, or <32 char session secrets."""
    for bad in ("", "change-me-in-env", "replace-with-random-secret", "too-short-secret"):
        monkeypatch.setattr(settings, "session_secret", bad)
        with pytest.raises(RuntimeError, match="SESSION_SECRET"):
            validate_runtime_settings()

    monkeypatch.setattr(settings, "session_secret", "a" * 32)
    validate_runtime_settings()


def test_csrf_and_origin_enforcement_on_mutating_routes(client: TestClient) -> None:
    """Mutating /api/* routes require X-LabOps-CSRF and valid Origin when present."""
    bare = TestClient(app)
    no_csrf = bare.post(
        "/api/auth/login",
        json={"username": "admin", "password": "super-secret"},
    )
    assert no_csrf.status_code == 403

    bad_origin = bare.post(
        "/api/auth/login",
        json={"username": "admin", "password": "super-secret"},
        headers={"X-LabOps-CSRF": "1", "Origin": "https://evil.example"},
    )
    assert bad_origin.status_code == 403

    null_origin = bare.post(
        "/api/auth/login",
        json={"username": "admin", "password": "super-secret"},
        headers={"X-LabOps-CSRF": "1", "Origin": "null"},
    )
    assert null_origin.status_code == 403

    # Untrusted direct client spoofing X-Forwarded-Host must be rejected (403)
    untrusted_forwarded = bare.post(
        "/api/auth/login",
        json={"username": "admin", "password": "super-secret"},
        headers={
            "X-LabOps-CSRF": "1",
            "Origin": "https://lab.example.com",
            "X-Forwarded-Host": "lab.example.com",
            "X-Forwarded-Proto": "https",
            "Host": "backend:8000",
        },
    )
    assert untrusted_forwarded.status_code == 403

    # Trusted proxy (e.g. Docker bridge gateway 172.18.0.1) is honored
    from app.auth import is_valid_origin

    assert is_valid_origin(
        "https://lab.example.com",
        "backend:8000",
        "lab.example.com",
        "https",
        trusted_proxy=True,
    ) is True
    assert is_valid_origin(
        "https://lab.example.com",
        "backend:8000",
        "lab.example.com",
        "https",
        trusted_proxy=False,
    ) is False

    # Security headers are applied by FastAPI and OpenAPI docs are disabled by default
    health = bare.get("/api/health")
    assert health.status_code == 200
    assert health.headers.get("x-frame-options") == "DENY"
    assert health.headers.get("x-content-type-options") == "nosniff"
    assert "script-src 'self'" in (health.headers.get("content-security-policy") or "")
    assert bare.get("/docs").status_code == 404
    assert bare.get("/openapi.json").status_code == 404


def test_session_invalidated_when_password_hash_changes(
    client: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Changing admin_password_hash immediately invalidates existing session tokens."""
    res = client.post("/api/auth/login", json={"username": "admin", "password": "super-secret"})
    assert res.status_code == 200
    assert client.get("/api/auth/me").status_code == 200

    monkeypatch.setattr(settings, "admin_password_hash", "$argon2id$v=19$m=65536,t=3,p=4$changed")
    assert client.get("/api/auth/me").status_code == 401


def test_spa_fallback_returns_404_json_for_unknown_api(tmp_path: Path) -> None:
    """Unknown /api/* GET paths return JSON 404 even when frontend index.html is mounted."""
    (tmp_path / "index.html").write_text("<html><body>SPA</body></html>", encoding="utf-8")
    test_app = FastAPI()

    @test_app.get("/api/health")
    async def _health() -> dict[str, str]:
        return {"status": "ok"}

    mount_frontend(test_app, tmp_path)
    with TestClient(test_app) as c:
        api_404 = c.get("/api/unknown/endpoint")
        assert api_404.status_code == 404
        assert api_404.json() == {"detail": "Not found"}

        spa_ok = c.get("/hosts")
        assert spa_ok.status_code == 200
        assert "SPA" in spa_ok.text


def test_websocket_origin_and_terminal_pty_lifecycle(
    client: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    """WS terminal validates Origin (1008 before accept), drains stdin, and terminates PTY."""
    login = client.post("/api/auth/login", json={"username": "admin", "password": "super-secret"})
    assert login.status_code == 200

    host = client.post(
        "/api/hosts",
        json={
            "name": "ws-host",
            "hostname": "10.0.0.20",
            "port": 22,
            "username": "user",
            "description": "",
        },
    ).json()
    hid = host["id"]

    # Missing Origin (via bare client without default Origin header) -> 1008
    token = client.cookies.get(SESSION_COOKIE_NAME)
    assert token
    bare_ws_client = TestClient(app)
    bare_ws_client.cookies.set(SESSION_COOKIE_NAME, token)
    with pytest.raises(WebSocketDisconnect) as exc_missing:
        with bare_ws_client.websocket_connect(f"/api/ws/terminal/{hid}"):
            pass
    assert exc_missing.value.code == 1008

    # Bad Origin -> 1008
    with pytest.raises(WebSocketDisconnect) as exc_bad:
        with client.websocket_connect(
            f"/api/ws/terminal/{hid}", headers={"Origin": "https://evil.example"}
        ):
            pass
    assert exc_bad.value.code == 1008

    # Unknown host -> 1008
    with pytest.raises(WebSocketDisconnect) as exc_nohost:
        with client.websocket_connect(
            "/api/ws/terminal/99999", headers={"Origin": "http://testserver"}
        ):
            pass
    assert exc_nohost.value.code == 1008

    # Valid WS terminal session with mocked SSH PTY process
    fake_stdin = MagicMock()
    fake_stdin.write = MagicMock()
    fake_stdin.drain = AsyncMock()
    fake_stdin.write_eof = MagicMock()

    read_calls = 0

    async def fake_read(_n: int) -> bytes:
        nonlocal read_calls
        read_calls += 1
        if read_calls == 1:
            return b"hello-pty\n"
        await asyncio.sleep(0.05)
        return b""

    fake_stdout = SimpleNamespace(read=fake_read)
    fake_process = MagicMock()
    fake_process.stdin = fake_stdin
    fake_process.stdout = fake_stdout
    fake_process.change_terminal_size = MagicMock()
    fake_process.terminate = MagicMock()
    fake_process.wait_closed = AsyncMock()
    fake_process.close = MagicMock()

    fake_conn = MagicMock()
    fake_conn.is_closed.return_value = False
    fake_conn.create_process = AsyncMock(return_value=fake_process)
    monkeypatch.setattr("app.ssh_service.open_ssh_connection", AsyncMock(return_value=fake_conn))

    with client.websocket_connect(
        f"/api/ws/terminal/{hid}", headers={"Origin": "http://testserver"}
    ) as ws:
        out = ws.receive_bytes()
        assert out == b"hello-pty\n"
        # Control messages arrive as text JSON; resize is clamped to [10..500] x [5..200]
        ws.send_text('{"type": "resize", "cols": 999, "rows": 400}')
        ws.send_text('{"type": "ping"}')
        pong = ws.receive_text()
        assert pong == '{"type": "pong"}'
        # Plain text frames must NOT be written to PTY stdin
        ws.send_text("not-binary-input")
        # Binary frames go straight to PTY stdin, including JSON that looks like resize
        ws.send_bytes(b'{"type": "resize", "cols": 10, "rows": 5}\n')
        ws.send_bytes(b"ls\n")

    fake_process.change_terminal_size.assert_called_with(500, 200)
    fake_stdin.write.assert_any_call(b'{"type": "resize", "cols": 10, "rows": 5}\n')
    fake_stdin.write.assert_any_call(b"ls\n")
    written_payloads = [call.args[0] for call in fake_stdin.write.call_args_list]
    assert b"not-binary-input" not in written_payloads
    assert fake_stdin.drain.await_count >= 2
    fake_process.terminate.assert_called_once()
    fake_conn.close.assert_not_called()
    assert ssh_pool._entries[hid].active_leases == 0

    audits = [a["action"] for a in client.get("/api/audit").json()]
    assert "terminal.open" in audits


def test_effective_cookie_secure_hybrid_proxy(monkeypatch: pytest.MonkeyPatch) -> None:
    """_effective_cookie_secure honors cookie_secure=True and trusted loopback X-Forwarded-Proto."""
    from app.routers.auth import _effective_cookie_secure

    def _req(scheme: str, client_host: str, fwd_proto: str = "") -> SimpleNamespace:
        headers = {"x-forwarded-proto": fwd_proto} if fwd_proto else {}
        return SimpleNamespace(
            url=SimpleNamespace(scheme=scheme),
            client=SimpleNamespace(host=client_host),
            headers=headers,
        )

    monkeypatch.setattr(settings, "cookie_secure", False)
    assert _effective_cookie_secure(_req("http", "10.0.0.50")) is False
    assert _effective_cookie_secure(_req("https", "10.0.0.50")) is True
    assert _effective_cookie_secure(_req("http", "127.0.0.1", "https")) is True
    assert _effective_cookie_secure(_req("http", "172.18.0.1", "https")) is True
    assert _effective_cookie_secure(_req("http", "::1", "http, https")) is True
    # Untrusted remote client spoofing X-Forwarded-Proto is ignored
    assert _effective_cookie_secure(_req("http", "203.0.113.5", "https")) is False

    monkeypatch.setattr(settings, "cookie_secure", True)
    assert _effective_cookie_secure(_req("http", "10.0.0.50")) is True


def test_terminal_cwd_sanitization_and_websocket_start(
    client: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    """WS terminal accepts optional cwd, normalizes/quotes it, and ignores unsafe control chars."""
    from app.routers.terminal import build_cwd_shell_command, sanitize_terminal_cwd

    assert sanitize_terminal_cwd(None) is None
    assert sanitize_terminal_cwd("   ") is None
    assert sanitize_terminal_cwd("/home/user\nrm -rf /") is None
    assert sanitize_terminal_cwd("/home/user/\x00bad") is None
    assert sanitize_terminal_cwd("//home/user/../user/homelab/") == "/home/user/homelab"

    cmd = build_cwd_shell_command("/home/user/my dir")
    assert "'/home/user/my dir'" in cmd
    assert 'cd -- "$1"' in cmd

    login = client.post(
        "/api/auth/login",
        json={"username": "admin", "password": "super-secret"},
    )
    assert login.status_code == 200
    hid = client.post(
        "/api/hosts",
        json={"name": "cwd-host", "hostname": "10.0.0.10", "port": 22, "username": "user"},
    ).json()["id"]

    fake_stdin = MagicMock()
    fake_stdin.write = MagicMock()
    fake_stdin.drain = AsyncMock()
    fake_stdin.write_eof = MagicMock()

    async def fake_read(_n: int) -> bytes:
        return b""

    fake_process = MagicMock()
    fake_process.stdin = fake_stdin
    fake_process.stdout = SimpleNamespace(read=fake_read)
    fake_process.change_terminal_size = MagicMock()
    fake_process.terminate = MagicMock()
    fake_process.wait_closed = AsyncMock()
    fake_process.close = MagicMock()

    fake_conn = MagicMock()
    fake_conn.is_closed.return_value = False
    fake_conn.create_process = AsyncMock(return_value=fake_process)
    monkeypatch.setattr("app.ssh_service.open_ssh_connection", AsyncMock(return_value=fake_conn))

    with client.websocket_connect(
        f"/api/ws/terminal/{hid}?cwd=%2Fhome%2Fuser%2Fhomelab",
        headers={"Origin": "http://testserver"},
    ):
        pass

    assert fake_conn.create_process.await_count == 1
    call_args = fake_conn.create_process.await_args
    assert call_args is not None
    assert len(call_args.args) == 1
    assert "/home/user/homelab" in call_args.args[0]
    assert call_args.kwargs["term_type"] == "xterm-256color"


def test_get_client_ip_and_rate_limiter_bounds() -> None:
    """get_client_ip trusts X-Forwarded-For only from loopback proxies; limiter caps key count."""
    from app.auth import LoginRateLimiter, get_client_ip

    def _req(direct: str, xff: str = "") -> SimpleNamespace:
        return SimpleNamespace(
            client=SimpleNamespace(host=direct),
            headers={"x-forwarded-for": xff} if xff else {},
        )

    assert get_client_ip(_req("10.0.0.50", "1.2.3.4")) == "10.0.0.50"
    assert get_client_ip(_req("127.0.0.1", "10.0.0.50")) == "10.0.0.50"
    assert get_client_ip(_req("172.18.0.1", "10.0.0.55")) == "10.0.0.55"
    assert get_client_ip(_req("::1", "9.9.9.9, 10.0.0.77")) == "10.0.0.77"
    assert get_client_ip(_req("127.0.0.1")) == "127.0.0.1"

    limiter = LoginRateLimiter(max_tracked_keys=5)
    for idx in range(20):
        limiter.record_failure(f"10.0.0.{idx}")
    assert len(limiter._attempts) <= 5


def test_2fa_json_login_flow_rate_limiting_and_audit(
    client: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    """2FA blocks overwrite when enabled, prevents TOTP replay, and audits all transitions."""
    import time

    import pyotp

    assert client.post(
        "/api/auth/login", json={"username": "admin", "password": "super-secret"}
    ).status_code == 200

    setup = client.post("/api/auth/2fa/setup")
    assert setup.status_code == 200
    secret = setup.json()["secret"]
    assert setup.json()["otpauth_uri"].startswith("otpauth://totp/")

    # Failed 2FA enable attempts trigger rate limit (max 3)
    for _ in range(3):
        bad = client.post("/api/auth/2fa/enable", json={"code": "000000"})
        assert bad.status_code == 400
    limited = client.post("/api/auth/2fa/enable", json={"code": "000000"})
    assert limited.status_code == 429

    # Clear 2FA rate limiter and enable with valid TOTP code
    from app.auth import rate_limiter

    base_ts = 1_700_000_000.0
    monkeypatch.setattr(time, "time", lambda: base_ts)
    rate_limiter._attempts.clear()
    valid_code = pyotp.TOTP(secret).at(int(base_ts))
    enabled = client.post("/api/auth/2fa/enable", json={"code": valid_code})
    assert enabled.status_code == 200
    assert enabled.json()["enabled"] is True

    # Overwriting already-enabled 2FA via /setup or /enable must be blocked with 409
    assert client.post("/api/auth/2fa/setup").status_code == 409
    assert client.post("/api/auth/2fa/enable", json={"code": valid_code}).status_code == 409

    # Logout is audited
    assert client.post("/api/auth/logout").status_code == 200

    # Login without 2FA code returns JSON totp_required=True without X-Require-2FA header
    need_code = client.post(
        "/api/auth/login", json={"username": "admin", "password": "super-secret"}
    )
    assert need_code.status_code == 401
    assert need_code.json()["totp_required"] is True
    assert "x-require-2fa" not in {k.lower() for k in need_code.headers}

    # Login with valid 2FA code succeeds
    ok_login = client.post(
        "/api/auth/login",
        json={"username": "admin", "password": "super-secret", "totp_code": valid_code},
    )
    assert ok_login.status_code == 200

    # Replaying the exact same TOTP code within the same 30s window must fail with 401
    replay_login = client.post(
        "/api/auth/login",
        json={"username": "admin", "password": "super-secret", "totp_code": valid_code},
    )
    assert replay_login.status_code == 401
    assert replay_login.json()["totp_required"] is True

    # Advancing by 30s produces a fresh code that disables 2FA cleanly
    next_ts = base_ts + 30.0
    monkeypatch.setattr(time, "time", lambda: next_ts)
    next_code = pyotp.TOTP(secret).at(int(next_ts))
    disabled = client.post("/api/auth/2fa/disable", json={"code": next_code})
    assert disabled.status_code == 200
    assert disabled.json()["enabled"] is False

    actions = [a["action"] for a in client.get("/api/audit").json()]
    for expected in (
        "auth.2fa_setup",
        "auth.2fa_enable",
        "auth.logout",
        "auth.2fa_disable",
    ):
        assert expected in actions


def test_terminal_ws_idle_timeout(
    client: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Idle WebSocket terminal session closes cleanly when WS_IDLE_TIMEOUT_SECONDS expires."""
    import app.routers.terminal as term_mod

    monkeypatch.setattr(term_mod, "WS_IDLE_TIMEOUT_SECONDS", 0.05)

    assert client.post(
        "/api/auth/login", json={"username": "admin", "password": "super-secret"}
    ).status_code == 200
    hid = client.post(
        "/api/hosts",
        json={"name": "idle-host", "hostname": "10.0.0.30", "port": 22, "username": "user"},
    ).json()["id"]

    async def slow_read(_n: int) -> bytes:
        await asyncio.sleep(5.0)
        return b""

    fake_stdin = MagicMock()
    fake_stdin.write = MagicMock()
    fake_stdin.drain = AsyncMock()
    fake_stdin.write_eof = MagicMock()
    fake_process = MagicMock()
    fake_process.stdin = fake_stdin
    fake_process.stdout = SimpleNamespace(read=slow_read)
    fake_process.terminate = MagicMock()
    fake_process.wait_closed = AsyncMock()
    fake_process.close = MagicMock()

    fake_conn = MagicMock()
    fake_conn.is_closed.return_value = False
    fake_conn.create_process = AsyncMock(return_value=fake_process)
    monkeypatch.setattr("app.ssh_service.open_ssh_connection", AsyncMock(return_value=fake_conn))

    with client.websocket_connect(
        f"/api/ws/terminal/{hid}", headers={"Origin": "http://testserver"}
    ) as ws:
        msg = ws.receive_text()
        assert '"Idle timeout"' in msg

    fake_process.terminate.assert_called_once()


def test_audit_log_auto_rotation(client: TestClient, monkeypatch: pytest.MonkeyPatch) -> None:
    """record_audit caps stored audit_logs rows at AUDIT_MAX_ROWS."""
    import app.db as db_mod

    monkeypatch.setattr(db_mod, "AUDIT_MAX_ROWS", 5)

    async def _write_many() -> None:
        for i in range(9):
            await db_mod.record_audit("admin", f"test.event.{i}", "target", f"detail-{i}")

    asyncio.run(_write_many())

    assert client.post(
        "/api/auth/login", json={"username": "admin", "password": "super-secret"}
    ).status_code == 200
    entries = client.get("/api/audit", params={"limit": 100}).json()
    assert len(entries) == 5
    assert entries[0]["action"] == "auth.login"


def test_revoke_all_sessions_and_2fa_recovery_codes(
    client: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Session epoch invalidates other sessions; 2FA recovery codes are single-use."""
    import time

    import pyotp

    assert client.post(
        "/api/auth/login", json={"username": "admin", "password": "super-secret"}
    ).status_code == 200
    old_cookie = client.cookies.get(SESSION_COOKIE_NAME)
    assert old_cookie

    # Revoke all other sessions: current client stays logged in, old_cookie is rejected
    rev = client.post("/api/auth/sessions/revoke-all")
    assert rev.status_code == 200
    assert client.get("/api/auth/me").status_code == 200

    other = TestClient(app, headers={"X-LabOps-CSRF": "1", "Origin": "http://testserver"})
    other.cookies.set(SESSION_COOKIE_NAME, old_cookie)
    assert other.get("/api/auth/me").status_code == 401

    # Enable 2FA and verify 8 recovery codes are returned
    base_ts = 1_700_000_000.0
    monkeypatch.setattr(time, "time", lambda: base_ts)
    secret = client.post("/api/auth/2fa/setup").json()["secret"]
    enable = client.post("/api/auth/2fa/enable", json={"code": pyotp.TOTP(secret).at(int(base_ts))})
    assert enable.status_code == 200
    codes = enable.json()["recovery_codes"]
    assert len(codes) == 8

    # Log out and sign in using a single-use recovery code
    assert client.post("/api/auth/logout").status_code == 200
    rec_login = client.post(
        "/api/auth/login",
        json={"username": "admin", "password": "super-secret", "totp_code": codes[0]},
    )
    assert rec_login.status_code == 200
    assert client.get("/api/auth/2fa/status").json()["recovery_codes_remaining"] == 7

    # Reusing the consumed recovery code must fail
    assert client.post("/api/auth/logout").status_code == 200
    reuse = client.post(
        "/api/auth/login",
        json={"username": "admin", "password": "super-secret", "totp_code": codes[0]},
    )
    assert reuse.status_code == 401

    # SSH public key auto-generation endpoint works
    ssh_login = client.post(
        "/api/auth/login",
        json={"username": "admin", "password": "super-secret", "totp_code": codes[1]},
    )
    assert ssh_login.status_code == 200
    key_res = client.get("/api/hosts/ssh-key")
    assert key_res.status_code == 200
    assert key_res.json()["public_key"].startswith("ssh-ed25519 ")
    assert key_res.json()["fingerprint"].startswith("SHA256:")
