"""Unit tests for Wake-on-LAN validation, magic packet relay, MAC lookup, and CRUD."""

from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock

import pytest
from fastapi.testclient import TestClient

from app.wol_service import (
    build_magic_packet,
    build_relay_wol_command,
    normalize_mac,
    validate_broadcast,
    validate_ipv4_optional,
)


def _login(client: TestClient) -> None:
    res = client.post("/api/auth/login", json={"username": "admin", "password": "super-secret"})
    assert res.status_code == 200


def _make_fake_conn(stdout: str = "", stderr: str = "", exit_status: int = 0) -> MagicMock:
    conn = MagicMock()
    conn.run = AsyncMock(
        return_value=SimpleNamespace(stdout=stdout, stderr=stderr, exit_status=exit_status)
    )
    conn.close = MagicMock()
    conn.wait_closed = AsyncMock()
    conn.is_closed = MagicMock(return_value=False)
    return conn


def test_wol_helpers_validation() -> None:
    assert normalize_mac("aa-bb-cc-dd-ee-01") == "AA:BB:CC:DD:EE:01"
    assert normalize_mac("aabb.ccdd.ee01") == "AA:BB:CC:DD:EE:01"
    assert normalize_mac("aabbccddeeff") == "AA:BB:CC:DD:EE:FF"

    with pytest.raises(ValueError):
        normalize_mac("not-a-mac")
    with pytest.raises(ValueError):
        normalize_mac("00:00:00:00:00:00")
    with pytest.raises(ValueError):
        normalize_mac("FF:FF:FF:FF:FF:FF")

    assert validate_ipv4_optional("") == ""
    assert validate_ipv4_optional("192.0.2.50") == "192.0.2.50"
    with pytest.raises(ValueError):
        validate_ipv4_optional("999.0.0.1")

    assert validate_broadcast("") == "255.255.255.255"
    assert validate_broadcast("192.0.2.255") == "192.0.2.255"
    with pytest.raises(ValueError):
        validate_broadcast("invalid")

    pkt = build_magic_packet("aa:bb:cc:dd:ee:01")
    assert len(pkt) == 102
    assert pkt[:6] == b"\xff" * 6
    assert pkt[6:] == bytes.fromhex("aabbccddee01") * 16

    cmd = build_relay_wol_command("aa:bb:cc:dd:ee:01", "192.0.2.255", 9)
    assert "python3 -c" in cmd
    assert "AA:BB:CC:DD:EE:01" in cmd
    assert "192.0.2.255" in cmd


def test_wol_crud_wake_lookup_and_probe(
    client: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    _login(client)

    relay_res = client.post(
        "/api/hosts",
        json={
            "name": "relay-node",
            "hostname": "192.0.2.10",
            "port": 22,
            "username": "user",
            "os_family": "linux",
            "auto_probe": False,
        },
    )
    assert relay_res.status_code == 201
    relay_id = relay_res.json()["id"]

    # Reject invalid MAC
    bad = client.post(
        "/api/wol",
        json={"name": "bad", "mac_address": "zz:zz:zz:zz:zz:zz", "relay_host_id": relay_id},
    )
    assert bad.status_code == 400

    # Create standalone WoL device
    created_res = client.post(
        "/api/wol",
        json={
            "name": "nas-box",
            "mac_address": "aa-bb-cc-dd-ee-01",
            "ip_address": "192.0.2.50",
            "broadcast": "192.0.2.255",
            "port": 9,
            "relay_host_id": relay_id,
            "description": "Backup NAS",
        },
    )
    assert created_res.status_code == 201
    created = created_res.json()
    device_id = created["id"]
    assert created["mac_address"] == "AA:BB:CC:DD:EE:01"
    assert created["relay_host_name"] == "relay-node"

    # Duplicate name returns 409
    dup = client.post(
        "/api/wol",
        json={"name": "nas-box", "mac_address": "aa:bb:cc:dd:ee:02", "relay_host_id": relay_id},
    )
    assert dup.status_code == 409

    # Update device
    upd = client.put(
        f"/api/wol/{device_id}",
        json={
            "name": "nas-box",
            "mac_address": "aa:bb:cc:dd:ee:02",
            "ip_address": "192.0.2.51",
            "broadcast": "255.255.255.255",
            "port": 7,
            "relay_host_id": relay_id,
            "description": "Updated NAS",
        },
    )
    assert upd.status_code == 200
    assert upd.json()["mac_address"] == "AA:BB:CC:DD:EE:02"
    assert upd.json()["port"] == 7

    # Wake via mocked SSH relay
    wake_conn = _make_fake_conn(exit_status=0)
    monkeypatch.setattr("app.ssh_service.open_ssh_connection", AsyncMock(return_value=wake_conn))
    wake_res = client.post(f"/api/wol/{device_id}/wake")
    assert wake_res.status_code == 200
    wake_data = wake_res.json()
    assert wake_data["ok"] is True
    assert wake_data["last_wake_at"] is not None
    called_cmd = wake_conn.run.call_args.args[0]
    assert "AA:BB:CC:DD:EE:02" in called_cmd
    assert "255.255.255.255" in called_cmd

    # Lookup MAC via mocked ARP output
    arp_conn = _make_fake_conn(
        stdout="192.0.2.51 dev eth0 lladdr aa:bb:cc:dd:ee:02 REACHABLE\n",
        exit_status=0,
    )
    monkeypatch.setattr("app.ssh_service.open_ssh_connection", AsyncMock(return_value=arp_conn))
    # Clear pool so the new mocked connection is used
    from app.ssh_service import ssh_pool

    ssh_pool._entries.clear()
    lookup_res = client.post(
        "/api/wol/lookup-mac",
        json={"relay_host_id": relay_id, "ip_address": "192.0.2.51"},
    )
    assert lookup_res.status_code == 200
    assert lookup_res.json()["mac_address"] == "AA:BB:CC:DD:EE:02"

    # Probe ICMP via relay (PING_OK)
    ping_conn = _make_fake_conn(stdout="PING_OK\n", exit_status=0)
    monkeypatch.setattr("app.ssh_service.open_ssh_connection", AsyncMock(return_value=ping_conn))
    ssh_pool._entries.clear()
    probe_res = client.post(f"/api/wol/{device_id}/probe")
    assert probe_res.status_code == 200
    assert probe_res.json() == {"device_id": device_id, "online": True, "method": "icmp"}

    # Probe ARP fallback when ICMP is blocked (e.g. Windows Firewall)
    arp_only_conn = _make_fake_conn(
        stdout="192.0.2.51 dev eth0 lladdr aa:bb:cc:dd:ee:02 REACHABLE\n",
        exit_status=0,
    )
    monkeypatch.setattr(
        "app.ssh_service.open_ssh_connection", AsyncMock(return_value=arp_only_conn)
    )
    ssh_pool._entries.clear()
    probe_arp = client.post(f"/api/wol/{device_id}/probe")
    assert probe_arp.status_code == 200
    assert probe_arp.json() == {"device_id": device_id, "online": True, "method": "arp"}

    # Stale ARP entry must not be reported as online
    stale_conn = _make_fake_conn(
        stdout="192.0.2.51 dev eth0 lladdr aa:bb:cc:dd:ee:02 STALE\n",
        exit_status=0,
    )
    monkeypatch.setattr("app.ssh_service.open_ssh_connection", AsyncMock(return_value=stale_conn))
    ssh_pool._entries.clear()
    probe_stale = client.post(f"/api/wol/{device_id}/probe")
    assert probe_stale.status_code == 200
    assert probe_stale.json() == {"device_id": device_id, "online": False, "method": "icmp+arp"}

    # Delete device
    del_res = client.delete(f"/api/wol/{device_id}")
    assert del_res.status_code == 200
    assert client.get("/api/wol").json() == []

    # Verify audit entries recorded
    audit_actions = {row["action"] for row in client.get("/api/audit?limit=50").json()}
    assert {"wol.create", "wol.update", "wol.wake", "wol.delete"}.issubset(audit_actions)
