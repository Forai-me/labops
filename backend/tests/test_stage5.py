"""Tests for systemd unit hardening, cron viewer, and audit log recording."""

from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock

import pytest
from fastapi.testclient import TestClient

from app.routers.system_ops import parse_systemctl_timers, parse_systemctl_units


def test_parse_systemctl_units() -> None:
    """Verify systemctl list-units plain output parses into SystemdServiceOut."""
    raw = (
        "caddy.service loaded active running Caddy web server\n"
        "docker.service loaded active running Docker Application Container Engine\n"
        "ssh.service loaded inactive dead OpenBSD Secure Shell server\n"
    )
    units = parse_systemctl_units(raw)
    assert len(units) == 3
    assert units[0].unit == "caddy.service"
    assert units[0].active == "active"
    assert units[0].description == "Caddy web server"
    assert units[2].sub == "dead"


def test_audit_log_records_login(client: TestClient) -> None:
    """Verify successful login writes an entry to /api/audit with UTC Z timestamp."""
    res = client.post("/api/auth/login", json={"username": "admin", "password": "super-secret"})
    assert res.status_code == 200

    audit_res = client.get("/api/audit")
    assert audit_res.status_code == 200
    entries = audit_res.json()
    assert len(entries) >= 1
    assert entries[0]["action"] == "auth.login"
    assert entries[0]["username"] == "admin"
    assert entries[0]["created_at"].endswith("Z")


def test_systemd_unit_validation_and_critical_stop_guard(
    client: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Verify leading '-' unit rejection, critical stop 403, '--', and '--unit=' usage."""
    login = client.post(
        "/api/auth/login", json={"username": "admin", "password": "super-secret"}
    )
    assert login.status_code == 200
    hid = client.post(
        "/api/hosts",
        json={"name": "node-1", "hostname": "10.0.0.10", "port": 22, "username": "user"},
    ).json()["id"]

    conn = MagicMock()
    conn.is_closed.return_value = False
    conn.run = AsyncMock(return_value=SimpleNamespace(exit_status=0, stdout="ok\n", stderr=""))
    monkeypatch.setattr("app.ssh_service.open_ssh_connection", AsyncMock(return_value=conn))

    # Leading '-' unit must fail 400
    bad_unit = client.post(f"/api/system/{hid}/services/-bad.service/restart")
    assert bad_unit.status_code == 400

    # Stopping critical SSH units must return 403
    for unit in ("ssh", "ssh.service", "sshd", "sshd.service"):
        stop_res = client.post(f"/api/system/{hid}/services/{unit}/stop")
        assert stop_res.status_code == 403

    # Restarting normal unit passes '--' before unit name
    ok_res = client.post(f"/api/system/{hid}/services/caddy.service/restart")
    assert ok_res.status_code == 200
    called_cmd = conn.run.call_args_list[-1].args[0]
    assert called_cmd == "sudo -n systemctl restart -- caddy.service"

    # Logs use --unit=<safe_unit>
    logs_res = client.get(f"/api/system/{hid}/services/caddy.service/logs")
    assert logs_res.status_code == 200
    logs_cmd = conn.run.call_args_list[-1].args[0]
    assert "--unit=caddy.service" in logs_cmd

    # Cron endpoint queries Root Crontab as well
    cron_res = client.get(f"/api/system/{hid}/cron")
    assert cron_res.status_code == 200
    cron_script = conn.run.call_args_list[-1].args[0]
    assert "=== Root Crontab ===" in cron_script
    assert "sudo -n crontab -u root -l" in cron_script
    assert "/etc/crontab" in cron_script


def test_parse_systemctl_timers_and_endpoint(
    client: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Verify systemd timer parser and GET /api/system/{host_id}/timers endpoint."""
    raw = (
        "Mon 2026-12-14 06:00:00 UTC  12h left  Sun 2026-12-13 06:00:00 UTC  11h ago  "
        "apt-daily.timer  apt-daily.service\n"
        "n/a  n/a  n/a  n/a  fstrim.timer  fstrim.service\n"
    )
    timers = parse_systemctl_timers(raw)
    assert len(timers) == 2
    assert timers[0].unit == "apt-daily.timer"
    assert timers[0].activates == "apt-daily.service"
    assert timers[1].unit == "fstrim.timer"

    assert client.post(
        "/api/auth/login", json={"username": "admin", "password": "super-secret"}
    ).status_code == 200
    hid = client.post(
        "/api/hosts",
        json={"name": "timer-host", "hostname": "10.0.0.12", "port": 22, "username": "user"},
    ).json()["id"]
    conn = MagicMock()
    conn.is_closed.return_value = False
    conn.run = AsyncMock(return_value=SimpleNamespace(exit_status=0, stdout=raw, stderr=""))
    monkeypatch.setattr("app.ssh_service.open_ssh_connection", AsyncMock(return_value=conn))

    res = client.get(f"/api/system/{hid}/timers")
    assert res.status_code == 200
    assert [t["unit"] for t in res.json()] == ["apt-daily.timer", "fstrim.timer"]
