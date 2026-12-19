"""Unit tests for Windows health/GPU parsing, power actions, and Windows SFTP paths."""

import base64
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock

import pytest
from fastapi.testclient import TestClient

from app.file_service import RemoteUserIdentity, evaluate_writability, normalize_posix_path
from app.ssh_service import (
    build_windows_power_command,
    encode_powershell_command,
    parse_gpus_field,
    parse_health_output,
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


def test_windows_path_normalization_and_writability() -> None:
    assert normalize_posix_path("C:\\Users\\demo\\file.txt") == "/C:/Users/demo/file.txt"
    assert normalize_posix_path("/c:/Projects/../Config/app.json") == "/C:/Config/app.json"
    assert normalize_posix_path("d:") == "/D:/"
    assert normalize_posix_path("/D:\\") == "/D:/"
    assert normalize_posix_path("//etc/hosts") == "/etc/hosts"

    fake_attrs = SimpleNamespace(permissions=0o100444, uid=0, gid=0)
    ident = RemoteUserIdentity(uid=None, gids=frozenset())
    assert evaluate_writability(fake_attrs, ident, "demo", os_family="windows") == (
        True,
        False,
        None,
    )
    assert evaluate_writability(fake_attrs, ident, "demo", os_family="linux")[1] is True


def test_windows_health_and_gpu_parsing() -> None:
    raw = "\n".join(
        [
            "UPTIME=7200",
            "CORES=16",
            "CPU_PCT=34",
            "MEM=32768,12288",
            "DISK=953,412,43%",
            "DISKS=C:|953|412|43%;D:|1863|500|27%",
            "GPUS=NVIDIA GeForce RTX 4090|52|68|14320|24564",
        ]
    )
    parsed = parse_health_output(raw)
    assert parsed["online"] is True
    assert parsed["uptime_seconds"] == 7200
    assert parsed["cpu_cores"] == 16
    assert parsed["cpu_pct"] == 34
    assert parsed["mem_total_mb"] == 32768
    assert parsed["mem_used_mb"] == 12288
    assert parsed["disk_pct"] == 43
    assert len(parsed["disks"]) == 2
    assert parsed["disks"][1]["mount"] == "D:"
    assert parsed["gpus"] == [
        {
            "name": "NVIDIA GeForce RTX 4090",
            "temp_c": 52,
            "util_pct": 68,
            "mem_used_mb": 14320,
            "mem_total_mb": 24564,
        }
    ]
    assert parse_gpus_field("") == []


def test_encode_powershell_and_power_commands() -> None:
    cmd = encode_powershell_command("Write-Output 'ok'")
    assert cmd.startswith("powershell -NoProfile -NonInteractive -EncodedCommand ")
    b64 = cmd.split("-EncodedCommand ", 1)[1]
    assert base64.b64decode(b64).decode("utf-16le") == "Write-Output 'ok'"

    sleep_cmd = build_windows_power_command("sleep")
    assert "EncodedCommand" in sleep_cmd
    sleep_b64 = sleep_cmd.split("-EncodedCommand ", 1)[1]
    decoded_sleep = base64.b64decode(sleep_b64).decode("utf-16le")
    assert "SetSuspendState" in decoded_sleep

    assert build_windows_power_command("reboot") == "shutdown /r /t 2"
    assert build_windows_power_command("shutdown") == "shutdown /s /t 2"
    with pytest.raises(ValueError):
        build_windows_power_command("hibernate")


def test_windows_power_endpoint(client: TestClient, monkeypatch: pytest.MonkeyPatch) -> None:
    _login(client)

    linux_res = client.post(
        "/api/hosts",
        json={
            "name": "linux-node",
            "hostname": "192.0.2.10",
            "port": 22,
            "username": "user",
            "os_family": "linux",
            "auto_probe": False,
        },
    )
    linux_id = linux_res.json()["id"]
    assert client.post(f"/api/hosts/{linux_id}/power/sleep").status_code == 400

    win_res = client.post(
        "/api/hosts",
        json={
            "name": "win-gpu",
            "hostname": "192.0.2.20",
            "port": 22,
            "username": "demo",
            "os_family": "windows",
            "auto_probe": False,
        },
    )
    win_id = win_res.json()["id"]

    conn = _make_fake_conn(exit_status=0)
    monkeypatch.setattr("app.ssh_service.open_ssh_connection", AsyncMock(return_value=conn))
    from app.ssh_service import ssh_pool

    ssh_pool._entries.clear()
    res = client.post(f"/api/hosts/{win_id}/power/reboot")
    assert res.status_code == 200
    assert res.json() == {"ok": True, "host_id": win_id, "action": "reboot"}
    assert conn.run.call_args.args[0] == "shutdown /r /t 2"

    audit_actions = {row["action"] for row in client.get("/api/audit?limit=50").json()}
    assert "host.power.reboot" in audit_actions
