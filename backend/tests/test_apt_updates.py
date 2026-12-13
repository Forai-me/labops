"""Unit tests for APT OS update checker and cache refresh endpoints."""

from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock

import pytest
from fastapi.testclient import TestClient

from app.routers.system_ops import (
    _MARKER_APT_LIST,
    _MARKER_NO_APT,
    _MARKER_REBOOT_YES,
    parse_apt_script_output,
    parse_apt_upgradable,
)


def _login(client: TestClient) -> None:
    res = client.post("/api/auth/login", json={"username": "admin", "password": "super-secret"})
    assert res.status_code == 200


def test_parse_apt_upgradable_and_security_sorting() -> None:
    """Verify apt list --upgradable parsing sorts security updates first."""
    raw = (
        "Listing...\n"
        "docker-ce/bookworm 5:27.4.0-1 arm64 [upgradable from: 5:27.3.1-1]\n"
        "libssl3/bookworm-security,now 3.0.15-1~deb12u1 amd64 [upgradable from: 3.0.14-1~deb12u2]\n"
        "curl/bookworm-security 7.88.1-10+deb12u8 arm64 [upgradable from: 7.88.1-10+deb12u7]\n"
    )
    pkgs = parse_apt_upgradable(raw)
    assert [p.name for p in pkgs] == ["curl", "libssl3", "docker-ce"]
    assert pkgs[0].security is True
    assert pkgs[1].security is True
    assert pkgs[2].security is False
    assert pkgs[0].current_version == "7.88.1-10+deb12u7"
    assert pkgs[0].new_version == "7.88.1-10+deb12u8"


def test_parse_apt_script_output_variants() -> None:
    """Verify NO_APT detection and reboot-required flag parsing."""
    no_apt = parse_apt_script_output(f"{_MARKER_NO_APT}\n")
    assert no_apt.available is False
    assert no_apt.packages == []

    with_reboot = parse_apt_script_output(
        f"{_MARKER_REBOOT_YES}\n{_MARKER_APT_LIST}\n"
        "Listing...\n"
        "linux-image-arm64/bookworm-security 6.6.1-1 arm64 [upgradable from: 6.6.0-1]\n"
    )
    assert with_reboot.available is True
    assert with_reboot.reboot_required is True
    assert len(with_reboot.packages) == 1


def test_apt_endpoints_and_sudo_fallback(
    client: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Verify GET /updates and POST /updates/refresh for root and non-root hosts."""
    _login(client)
    root_hid = client.post(
        "/api/hosts",
        json={"name": "pve", "hostname": "10.0.0.40", "port": 22, "username": "root"},
    ).json()["id"]
    user_hid = client.post(
        "/api/hosts",
        json={"name": "node-1", "hostname": "10.0.0.10", "port": 22, "username": "user"},
    ).json()["id"]

    apt_out = (
        "===REBOOT=0===\n"
        f"{_MARKER_APT_LIST}\n"
        "Listing...\n"
        "curl/bookworm-security 7.88.1-2 arm64 [upgradable from: 7.88.1-1]\n"
    )
    conn = MagicMock()
    conn.is_closed.return_value = False
    conn.run = AsyncMock(return_value=SimpleNamespace(exit_status=0, stdout=apt_out, stderr=""))
    monkeypatch.setattr("app.ssh_service.open_ssh_connection", AsyncMock(return_value=conn))

    res = client.get(f"/api/system/{user_hid}/updates")
    assert res.status_code == 200
    body = res.json()
    assert body["available"] is True
    assert body["reboot_required"] is False
    assert len(body["packages"]) == 1
    assert body["packages"][0]["security"] is True

    # Non-root host without passwordless sudo gets helpful 403
    conn.run = AsyncMock(
        return_value=SimpleNamespace(
            exit_status=1, stdout="sudo: a password is required\n", stderr=""
        )
    )
    denied = client.post(f"/api/system/{user_hid}/updates/refresh")
    assert denied.status_code == 403
    assert "Terminal" in denied.json()["detail"]

    # Root host runs `LC_ALL=C apt-get update` without sudo and logs audit event
    conn.run = AsyncMock(
        side_effect=[
            SimpleNamespace(exit_status=0, stdout="Hit:1 http://deb.debian.org\n", stderr=""),
            SimpleNamespace(exit_status=0, stdout=apt_out, stderr=""),
        ]
    )
    ok = client.post(f"/api/system/{root_hid}/updates/refresh")
    assert ok.status_code == 200
    assert conn.run.call_args_list[0].args[0] == "LC_ALL=C apt-get update 2>&1"

    audit_entries = client.get("/api/audit").json()
    assert any(e["action"] == "system.apt_refresh" for e in audit_entries)
