"""Unit tests for Proxmox VE (QEMU/LXC) guest listing and lifecycle actions."""

import json
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock

import pytest
from fastapi.testclient import TestClient

from app.routers.proxmox import (
    _MARKER_PCT_LIST,
    _MARKER_PVESH_LXC,
    _MARKER_PVESH_QEMU,
    _MARKER_QM_LIST,
    parse_pct_list,
    parse_proxmox_guests_output,
    parse_qm_list,
)


def test_parse_pvesh_json_output() -> None:
    """Verify pvesh JSON output for QEMU and LXC parses and sorts by VMID."""
    qemu_payload = json.dumps(
        [
            {
                "vmid": 102,
                "name": "docker-vm",
                "status": "running",
                "cpus": 4,
                "cpu": 0.1234,
                "mem": 2 * 1024 * 1024 * 1024,
                "maxmem": 8 * 1024 * 1024 * 1024,
                "disk": 0,
                "maxdisk": 64 * 1024**3,
                "uptime": 86400,
                "template": 0,
            }
        ]
    )
    lxc_payload = json.dumps(
        [
            {
                "vmid": 100,
                "name": "pihole",
                "status": "stopped",
                "cpus": 1,
                "cpu": 0.0,
                "mem": 0,
                "maxmem": 512 * 1024 * 1024,
                "disk": 1024**3,
                "maxdisk": 8 * 1024**3,
                "uptime": 0,
                "template": 1,
            }
        ]
    )
    raw = f"{_MARKER_PVESH_QEMU}\n{qemu_payload}\n{_MARKER_PVESH_LXC}\n{lxc_payload}\n"
    guests = parse_proxmox_guests_output(raw)
    assert [g.vmid for g in guests] == [100, 102]
    assert guests[0].type == "lxc"
    assert guests[0].template is True
    assert guests[0].disk_used_gb == 1.0
    assert guests[0].disk_max_gb == 8.0
    assert guests[1].type == "qemu"
    assert guests[1].cpu_pct == 12.3
    assert guests[1].mem_used_mb == 2048
    assert guests[1].mem_max_mb == 8192
    assert guests[1].uptime_seconds == 86400


def test_parse_qm_and_pct_fallback() -> None:
    """Verify tabular fallback parsing for qm list and pct list (with and without Lock)."""
    qm_raw = (
        "      VMID NAME                 STATUS     MEM(MB)    BOOTDISK(GB) PID\n"
        "       101 ubuntu-srv           running    4096              32.00 2221\n"
        "       105 win-lab              stopped    8192             120.50 0\n"
    )
    pct_raw = (
        "VMID       Status     Lock         Name\n"
        "200        running                 dns-ct\n"
        "201        stopped    backup       media-ct\n"
    )
    qm_guests = parse_qm_list(qm_raw)
    assert len(qm_guests) == 2
    assert qm_guests[0].vmid == 101
    assert qm_guests[0].mem_max_mb == 4096
    assert qm_guests[1].disk_max_gb == 120.5

    pct_guests = parse_pct_list(pct_raw)
    assert len(pct_guests) == 2
    assert pct_guests[0].name == "dns-ct"
    assert pct_guests[1].name == "media-ct"
    assert pct_guests[1].status == "stopped"

    combined = f"{_MARKER_QM_LIST}\n{qm_raw}\n{_MARKER_PCT_LIST}\n{pct_raw}\n"
    all_guests = parse_proxmox_guests_output(combined)
    assert [g.vmid for g in all_guests] == [101, 105, 200, 201]


def test_proxmox_endpoints_and_audit(
    client: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Verify Proxmox API listing, actions (root vs non-root), validation, and audit."""
    assert (
        client.post(
            "/api/auth/login", json={"username": "admin", "password": "super-secret"}
        ).status_code
        == 200
    )

    root_host_id = client.post(
        "/api/hosts",
        json={
            "name": "pve",
            "hostname": "10.0.0.40",
            "port": 22,
            "username": "root",
            "has_proxmox": True,
            "auto_probe": False,
        },
    ).json()["id"]

    user_host_id = client.post(
        "/api/hosts",
        json={
            "name": "pve-sudo",
            "hostname": "10.0.0.41",
            "port": 22,
            "username": "ops",
            "has_proxmox": True,
            "auto_probe": False,
        },
    ).json()["id"]

    pvesh_stdout = (
        f"{_MARKER_PVESH_QEMU}\n"
        '[{"vmid": 100, "name": "docker", "status": "running", "cpus": 4, "cpu": 0.05, '
        '"mem": 1073741824, "maxmem": 4294967296, "uptime": 3600}]\n'
        f"{_MARKER_PVESH_LXC}\n[]\n"
    )
    conn = MagicMock()
    conn.is_closed.return_value = False
    conn.run = AsyncMock(
        return_value=SimpleNamespace(exit_status=0, stdout=pvesh_stdout, stderr="")
    )
    monkeypatch.setattr("app.ssh_service.open_ssh_connection", AsyncMock(return_value=conn))

    list_res = client.get(f"/api/proxmox/{root_host_id}/guests")
    assert list_res.status_code == 200
    items = list_res.json()
    assert len(items) == 1
    assert items[0]["vmid"] == 100
    assert items[0]["name"] == "docker"

    # Root host runs `qm shutdown 100` without sudo
    conn.run.return_value = SimpleNamespace(exit_status=0, stdout="", stderr="")
    act_res = client.post(f"/api/proxmox/{root_host_id}/guests/qemu/100/shutdown")
    assert act_res.status_code == 200
    assert conn.run.call_args_list[-1].args[0] == "qm shutdown 100"

    # Non-root host runs `sudo -n pct reboot 200`
    act_res2 = client.post(f"/api/proxmox/{user_host_id}/guests/lxc/200/reboot")
    assert act_res2.status_code == 200
    assert conn.run.call_args_list[-1].args[0] == "sudo -n pct reboot 200"

    # Invalid VMID (< 100) rejected with 422
    bad_vmid = client.post(f"/api/proxmox/{root_host_id}/guests/qemu/5/stop")
    assert bad_vmid.status_code == 422

    # Invalid action rejected with 422
    bad_action = client.post(f"/api/proxmox/{root_host_id}/guests/qemu/100/destroy")
    assert bad_action.status_code == 422

    # Already running maps to 409 Conflict
    conn.run.return_value = SimpleNamespace(
        exit_status=255, stdout="", stderr="VM 100 already running"
    )
    conflict_res = client.post(f"/api/proxmox/{root_host_id}/guests/qemu/100/start")
    assert conflict_res.status_code == 409

    # Audit log recorded proxmox actions
    audit_entries = client.get("/api/audit").json()
    actions = [e["action"] for e in audit_entries]
    assert "proxmox.shutdown" in actions
    assert "proxmox.reboot" in actions
