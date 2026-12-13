"""Tests for Docker JSON parser, container logs/errors, YAML/JSON validation, and TOTP 2FA."""

from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock

import pyotp
import pytest
from fastapi.testclient import TestClient

from app.routers.docker_ops import parse_docker_ps_json


def _login(client: TestClient) -> None:
    res = client.post("/api/auth/login", json={"username": "admin", "password": "super-secret"})
    assert res.status_code == 200


def test_parse_docker_ps_json() -> None:
    """Verify docker ps JSON lines parse into ContainerOut objects, skipping bad lines/nulls."""
    raw = (
        "WARNING: experimental feature enabled\n"
        '{"ID":"abc123","Names":"caddy","Image":"caddy:2","Status":"Up 2 days",'
        '"State":"running","Ports":"0.0.0.0:443->443/tcp"}\n'
        '{"ID":"def456","Names":"labops","Image":"labops:latest","Status":"Exited",'
        '"State":"exited","Ports":null}\n'
    )
    items = parse_docker_ps_json(raw)
    assert len(items) == 2
    assert items[0].name == "caddy"
    assert items[0].state == "running"
    assert items[1].state == "exited"
    assert items[1].ports == ""


def test_docker_logs_and_error_status_mapping(
    client: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Verify container_logs checks exit_status and maps 404/502/504 accurately."""
    _login(client)
    hid = client.post(
        "/api/hosts",
        json={"name": "docker-host", "hostname": "10.0.0.41", "port": 22, "username": "user"},
    ).json()["id"]

    conn = MagicMock()
    conn.is_closed.return_value = False
    monkeypatch.setattr("app.ssh_service.open_ssh_connection", AsyncMock(return_value=conn))

    conn.run = AsyncMock(
        return_value=SimpleNamespace(
            exit_status=1, stdout="Error response from daemon: No such container: ghost", stderr=""
        )
    )
    missing = client.get(f"/api/docker/{hid}/containers/ghost/logs")
    assert missing.status_code == 404

    conn.run = AsyncMock(
        return_value=SimpleNamespace(exit_status=1, stdout="daemon error", stderr="")
    )
    failed = client.get(f"/api/docker/{hid}/containers/caddy/logs")
    assert failed.status_code == 502

    conn.run = AsyncMock(side_effect=TimeoutError("timed out"))
    timed_out = client.get(f"/api/docker/{hid}/containers/caddy/logs")
    assert timed_out.status_code == 504

    conn.run = AsyncMock(return_value=SimpleNamespace(exit_status=0, stdout="line1\n", stderr=""))
    ok = client.get(f"/api/docker/{hid}/containers/caddy/logs")
    assert ok.status_code == 200
    assert ok.json()["logs"] == "line1\n"


def test_service_logs_nonzero_exit_with_stdout_error_raises_http_error(
    client: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    """journalctl 2>&1 errors on stdout with non-zero exit_status must raise 403/502, not 200."""
    _login(client)
    hid = client.post(
        "/api/hosts",
        json={"name": "sys-host", "hostname": "10.0.0.42", "port": 22, "username": "user"},
    ).json()["id"]

    conn = MagicMock()
    conn.is_closed.return_value = False
    monkeypatch.setattr("app.ssh_service.open_ssh_connection", AsyncMock(return_value=conn))

    conn.run = AsyncMock(
        return_value=SimpleNamespace(
            exit_status=1,
            stdout="Hint: You are currently not seeing messages from other users.\nAccess denied\n",
            stderr="",
        )
    )
    denied = client.get(f"/api/system/{hid}/services/caddy.service/logs")
    assert denied.status_code == 403

    conn.run = AsyncMock(
        return_value=SimpleNamespace(
            exit_status=1,
            stdout="Failed to open journal files: Input/output error\n",
            stderr="",
        )
    )
    failed = client.get(f"/api/system/{hid}/services/caddy.service/logs")
    assert failed.status_code == 502

    conn.run = AsyncMock(
        return_value=SimpleNamespace(exit_status=0, stdout="Dec 07 caddy started\n", stderr="")
    )
    ok = client.get(f"/api/system/{hid}/services/caddy.service/logs")
    assert ok.status_code == 200
    assert "caddy started" in ok.json()["logs"]


def test_config_validation_json_and_yaml(client: TestClient) -> None:
    """Verify JSON and YAML syntax validation endpoints."""
    _login(client)
    host = client.post(
        "/api/hosts",
        json={
            "name": "docker",
            "hostname": "10.0.0.41",
            "port": 22,
            "username": "root",
            "description": "",
        },
    ).json()
    hid = host["id"]

    ok_json = client.post(
        f"/api/files/{hid}/validate",
        json={"path": "/tmp/test.json", "content": '{"ok": true}'},
    ).json()
    assert ok_json["valid"] is True

    bad_json = client.post(
        f"/api/files/{hid}/validate",
        json={"path": "/tmp/test.json", "content": "{bad"},
    ).json()
    assert bad_json["valid"] is False

    ok_yaml = client.post(
        f"/api/files/{hid}/validate",
        json={"path": "/tmp/compose.yml", "content": "services:\n  app:\n    image: alpine\n"},
    ).json()
    assert ok_yaml["valid"] is True

    bad_yaml = client.post(
        f"/api/files/{hid}/validate",
        json={"path": "/tmp/compose.yml", "content": "services:\n  app: [\n"},
    ).json()
    assert bad_yaml["valid"] is False


def test_config_validation_caddyfile_supports_docker_fallback(
    client: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Caddyfile validation invokes host caddy or falls back to docker exec caddy."""
    _login(client)
    host = client.post(
        "/api/hosts",
        json={
            "name": "core-caddy",
            "hostname": "10.0.0.10",
            "port": 22,
            "username": "user",
            "description": "",
        },
    ).json()
    hid = host["id"]

    seen_cmds: list[str] = []

    class _FakeConn:
        def is_closed(self) -> bool:
            return False

        async def run(self, cmd: str, **_kwargs: object) -> SimpleNamespace:
            seen_cmds.append(cmd)
            return SimpleNamespace(exit_status=0, stdout="Valid configuration\n", stderr="")

    monkeypatch.setattr(
        "app.ssh_service.open_ssh_connection",
        AsyncMock(return_value=_FakeConn()),
    )

    resp = client.post(
        f"/api/files/{hid}/validate",
        json={"path": "/home/user/Caddyfile", "content": "labops.local {\n  tls internal\n}\n"},
    )
    assert resp.status_code == 200
    assert resp.json()["valid"] is True
    assert len(seen_cmds) == 1
    assert "caddy validate --adapter caddyfile --config -" in seen_cmds[0]
    assert "docker exec -i caddy caddy validate --adapter caddyfile --config -" in seen_cmds[0]


def test_totp_2fa_lifecycle(client: TestClient, monkeypatch: pytest.MonkeyPatch) -> None:
    """Verify enabling, enforcing on login, and disabling TOTP 2FA."""
    import time

    base_ts = 1_700_000_000.0
    monkeypatch.setattr(time, "time", lambda: base_ts)

    _login(client)
    assert client.get("/api/auth/2fa/status").json()["enabled"] is False

    setup = client.post("/api/auth/2fa/setup").json()
    secret = setup["secret"]
    code = pyotp.TOTP(secret).at(int(base_ts))

    enable_res = client.post("/api/auth/2fa/enable", json={"code": code})
    assert enable_res.status_code == 200
    assert enable_res.json()["enabled"] is True

    client.post("/api/auth/logout")

    no_code = client.post("/api/auth/login", json={"username": "admin", "password": "super-secret"})
    assert no_code.status_code == 401
    assert no_code.json()["totp_required"] is True

    with_code = client.post(
        "/api/auth/login",
        json={
            "username": "admin",
            "password": "super-secret",
            "totp_code": pyotp.TOTP(secret).at(int(base_ts)),
        },
    )
    assert with_code.status_code == 200

    next_ts = base_ts + 30.0
    monkeypatch.setattr(time, "time", lambda: next_ts)
    disable_res = client.post(
        "/api/auth/2fa/disable", json={"code": pyotp.TOTP(secret).at(int(next_ts))}
    )
    assert disable_res.status_code == 200
    assert disable_res.json()["enabled"] is False
