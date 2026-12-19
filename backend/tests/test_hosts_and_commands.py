"""Host CRUD, quick commands CRUD, DB PRAGMAs/migrations, SSH pool, and TOFU tests."""

import asyncio
import re
import sqlite3
import subprocess
from pathlib import Path
from unittest.mock import AsyncMock, MagicMock

import asyncssh
import pytest
from fastapi.testclient import TestClient

from app.config import settings
from app.db import init_db
from app.ssh_service import (
    HEALTH_SCRIPT,
    HostConfig,
    SSHConnectionPool,
    parse_health_output,
    ssh_pool,
)


def _login(client: TestClient) -> None:
    res = client.post("/api/auth/login", json={"username": "admin", "password": "super-secret"})
    assert res.status_code == 200


def test_host_crud(client: TestClient) -> None:
    """Authenticated user can create, list, update, and delete a host with UTC Z timestamps."""
    _login(client)

    create_res = client.post(
        "/api/hosts",
        json={
            "name": "node-1",
            "hostname": "10.0.0.10",
            "port": 22,
            "username": "pi",
            "description": "Raspberry Pi 5",
        },
    )
    assert create_res.status_code == 201
    assert create_res.json()["created_at"].endswith("Z")
    host_id = create_res.json()["id"]

    list_res = client.get("/api/hosts")
    assert list_res.status_code == 200
    assert len(list_res.json()) == 1
    assert list_res.json()[0]["name"] == "node-1"

    upd_res = client.put(
        f"/api/hosts/{host_id}",
        json={
            "name": "node-1",
            "hostname": "10.0.0.10",
            "port": 2222,
            "username": "pi",
            "description": "Updated",
        },
    )
    assert upd_res.status_code == 200
    assert upd_res.json()["port"] == 2222

    del_res = client.delete(f"/api/hosts/{host_id}")
    assert del_res.status_code == 200
    assert client.get("/api/hosts").json() == []


def test_update_host_duplicate_name_returns_409_and_invalidates_pool(
    client: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Duplicate host name on update returns 409; update and delete invalidate ssh_pool."""
    _login(client)
    h1 = client.post(
        "/api/hosts",
        json={"name": "alpha", "hostname": "10.0.0.1", "port": 22, "username": "user"},
    ).json()
    h2 = client.post(
        "/api/hosts",
        json={"name": "beta", "hostname": "10.0.0.2", "port": 22, "username": "user"},
    ).json()

    dup = client.put(
        f"/api/hosts/{h2['id']}",
        json={"name": "alpha", "hostname": "10.0.0.2", "port": 22, "username": "user"},
    )
    assert dup.status_code == 409

    inv_spy = AsyncMock()
    monkeypatch.setattr(ssh_pool, "invalidate", inv_spy)

    upd = client.put(
        f"/api/hosts/{h1['id']}",
        json={"name": "alpha-2", "hostname": "10.0.0.1", "port": 2222, "username": "user"},
    )
    assert upd.status_code == 200
    inv_spy.assert_awaited_with(h1["id"])

    delete_res = client.delete(f"/api/hosts/{h1['id']}")
    assert delete_res.status_code == 200
    assert inv_spy.await_count == 2


def test_quick_commands_seeded_and_crud(client: TestClient) -> None:
    """Default quick commands are seeded with UTC Z timestamps and can be created/deleted."""
    _login(client)

    cmds = client.get("/api/commands").json()
    assert len(cmds) >= 1
    assert all(c["created_at"].endswith("Z") for c in cmds)

    created = client.post(
        "/api/commands",
        json={"label": "Test Cmd", "command": "uptime", "host_filter": "", "sort_order": 5},
    )
    assert created.status_code == 201
    assert created.json()["created_at"].endswith("Z")
    cmd_id = created.json()["id"]

    updated = client.put(
        f"/api/commands/{cmd_id}",
        json={
            "label": "Updated Cmd",
            "command": "uname -a",
            "host_filter": "node-1",
            "sort_order": 15,
        },
    )
    assert updated.status_code == 200
    assert updated.json()["label"] == "Updated Cmd"
    assert updated.json()["host_filter"] == "node-1"
    assert updated.json()["sort_order"] == 15

    assert client.put(
        "/api/commands/99999",
        json={"label": "x", "command": "y", "host_filter": "", "sort_order": 1},
    ).status_code == 404

    assert client.delete(f"/api/commands/{cmd_id}").status_code == 200

    audits = [a["action"] for a in client.get("/api/audit").json()]
    assert "command.create" in audits
    assert "command.update" in audits
    assert "command.delete" in audits


def test_parse_health_output() -> None:
    """Verify POSIX health script output parses into structured metrics."""
    sample = "\n".join(
        [
            "UPTIME=123456",
            "LOAD=0.42,0.30,0.25",
            "CORES=4",
            "MEM=8192,2048",
            "DISK=100,35,35%",
            "TEMP=47200",
        ]
    )
    parsed = parse_health_output(sample)
    assert parsed["online"] is True
    assert parsed["uptime_seconds"] == 123456
    assert parsed["load_1m"] == 0.42
    assert parsed["cpu_cores"] == 4
    assert parsed["mem_total_mb"] == 8192
    assert parsed["mem_used_mb"] == 2048
    assert parsed["disk_pct"] == 35
    assert parsed["temp_c"] == 47.2


def test_health_script_df_awk_and_malformed_health_output() -> None:
    """HEALTH_SCRIPT awk handles 5-col, 6-col, space-containing, and wrapped df -Pm / outputs."""
    match = re.search(r"disk=\$\(df -Pm / 2>/dev/null \| awk '([^']+)'\)", HEALTH_SCRIPT)
    assert match is not None
    awk_prog = match.group(1)

    df_5col = (
        "Filesystem     1048576-blocks   Used Available Capacity Mounted on\n"
        "                         4032      0      4032       0% /\n"
    )
    df_6col = (
        "Filesystem     1048576-blocks   Used Available Capacity Mounted on\n"
        "/dev/mmcblk0p2         239300  50123    177000      23% /\n"
    )
    df_spaces = (
        "Filesystem     1048576-blocks   Used Available Capacity Mounted on\n"
        "//nas/my share         102400  25600     76800      25% /\n"
    )
    df_wrapped = (
        "Filesystem     1048576-blocks   Used Available Capacity Mounted on\n"
        "/dev/mapper/very-long-vg-root-volume\n"
        "                       102400  51200     51200      50% /\n"
    )

    for df_out, expected in (
        (df_5col, (4, 0, 0)),
        (df_6col, (234, 49, 23)),
        (df_spaces, (100, 25, 25)),
        (df_wrapped, (100, 50, 50)),
    ):
        proc = subprocess.run(
            ["awk", awk_prog],
            input=df_out,
            text=True,
            capture_output=True,
            check=True,
        )
        disk_line = proc.stdout.strip()
        health_raw = (
            f"UPTIME=1\nLOAD=0,0,0\nCORES=1\nMEM=100,50\nDISK={disk_line}\n"
        )
        parsed = parse_health_output(health_raw)
        assert (parsed["disk_total_gb"], parsed["disk_used_gb"], parsed["disk_pct"]) == expected

    malformed = parse_health_output(
        "UPTIME=bad\nLOAD=bad,0.5,nope\nCORES=\nMEM=oops,nan\nDISK=0,4,/\nTEMP=bad\n"
    )
    assert malformed["online"] is True
    assert malformed["uptime_seconds"] == 0
    assert malformed["cpu_cores"] == 1
    assert malformed["mem_total_mb"] == 0
    assert malformed["disk_pct"] == 0
    assert malformed["temp_c"] is None

    # HEALTH_SCRIPT prioritizes hwmon CPU sensors (Package id 0 / Tctl) over thermal_zone acpitz
    assert HEALTH_SCRIPT.index("/sys/class/hwmon/hwmon*") < HEALTH_SCRIPT.index(
        "/sys/class/thermal/thermal_zone*"
    )
    assert '"Package id 0"|Tctl|Tdie' in HEALTH_SCRIPT
    assert "x86_pkg_temp|cpu-thermal|soc_thermal" in HEALTH_SCRIPT


def test_db_pragmas_and_legacy_v1_to_v2_migration(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """init_db migrates v0/v1 schema to user_version=2, adds host profiles, scopes gpio_notes."""
    monkeypatch.setattr(settings, "data_dir", tmp_path)
    legacy_db = tmp_path / "labops.db"
    con = sqlite3.connect(legacy_db)
    con.executescript(
        """
        CREATE TABLE hosts (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            name TEXT NOT NULL UNIQUE,
            hostname TEXT NOT NULL,
            port INTEGER NOT NULL DEFAULT 22,
            username TEXT NOT NULL,
            description TEXT NOT NULL DEFAULT '',
            created_at TEXT NOT NULL DEFAULT (datetime('now'))
        );
        CREATE TABLE gpio_notes (
            pin_number INTEGER PRIMARY KEY,
            label TEXT NOT NULL DEFAULT '',
            note TEXT NOT NULL DEFAULT '',
            updated_at TEXT NOT NULL DEFAULT (datetime('now'))
        );
        INSERT INTO hosts (name, hostname, port, username, created_at)
        VALUES ('node-1', '10.0.0.10', 22, 'user', '2026-01-01 12:34:56');
        INSERT INTO hosts (name, hostname, port, username, created_at)
        VALUES ('node-2', '10.0.0.11', 22, 'user', '2026-01-01 12:35:00');
        INSERT INTO gpio_notes (pin_number, label, note, updated_at)
        VALUES (3, 'Fan I2C', 'SDA pin', '2026-01-01 12:40:00');
        """
    )
    con.commit()
    con.close()

    asyncio.run(init_db())

    check = sqlite3.connect(legacy_db)
    assert check.execute("PRAGMA journal_mode").fetchone()[0].lower() == "wal"
    assert check.execute("PRAGMA auto_vacuum").fetchone()[0] == 2
    assert check.execute("PRAGMA user_version").fetchone()[0] == 5
    wol_tbl = check.execute(
        "SELECT name FROM sqlite_master WHERE type='table' AND name='wol_devices'"
    ).fetchone()
    assert wol_tbl is not None
    api_tokens_tbl = check.execute(
        "SELECT name FROM sqlite_master WHERE type='table' AND name='api_tokens'"
    ).fetchone()
    assert api_tokens_tbl is not None

    rows = check.execute(
        "SELECT id, name, os_family, has_docker, has_proxmox, has_gpio, created_at "
        "FROM hosts ORDER BY id ASC"
    ).fetchall()
    assert len(rows) == 2
    assert rows[0][1] == "node-1"
    assert rows[0][2] == "linux"
    assert rows[0][3] == 1  # pre-existing hosts keep Docker access until probed
    assert rows[0][4] == 0
    assert rows[0][5] == 1  # first host inherits legacy gpio_notes
    assert rows[0][6] == "2026-01-01T12:34:56Z"
    assert rows[1][3] == 1
    assert rows[1][5] == 0

    note_row = check.execute(
        "SELECT host_id, pin_number, label, note, updated_at FROM gpio_notes"
    ).fetchone()
    assert note_row == (rows[0][0], 3, "Fan I2C", "SDA pin", "2026-01-01T12:40:00Z")
    check.close()


def test_host_capability_probe_and_auto_probe(
    client: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    """POST /api/hosts/{id}/probe and auto_probe=True detect and persist capability flags."""
    from types import SimpleNamespace

    _login(client)
    conn = MagicMock()
    conn.is_closed.return_value = False
    conn.run = AsyncMock(
        return_value=SimpleNamespace(
            exit_status=0,
            stdout="OS_FAMILY=linux\nHAS_DOCKER=1\nHAS_PROXMOX=1\nHAS_GPIO=0\n",
            stderr="",
        )
    )
    monkeypatch.setattr("app.ssh_service.open_ssh_connection", AsyncMock(return_value=conn))

    created = client.post(
        "/api/hosts",
        json={
            "name": "pve-node",
            "hostname": "10.0.0.40",
            "port": 22,
            "username": "root",
            "auto_probe": True,
        },
    )
    assert created.status_code == 201
    data = created.json()
    assert data["os_family"] == "linux"
    assert data["has_docker"] is True
    assert data["has_proxmox"] is True
    assert data["has_gpio"] is False

    # Re-probe with updated output
    conn.run = AsyncMock(
        return_value=SimpleNamespace(
            exit_status=0,
            stdout="OS_FAMILY=linux\nHAS_DOCKER=0\nHAS_PROXMOX=0\nHAS_GPIO=1\n",
            stderr="",
        )
    )
    probed = client.post(f"/api/hosts/{data['id']}/probe")
    assert probed.status_code == 200
    assert probed.json()["has_docker"] is False
    assert probed.json()["has_gpio"] is True

    audits = [a["action"] for a in client.get("/api/audit").json()]
    assert "host.create" in audits
    assert "host.probe" in audits


def test_ssh_pool_multiplexes_and_reaps_idle(monkeypatch: pytest.MonkeyPatch) -> None:
    """SSHConnectionPool multiplexes concurrent leases, reconnects closed conns, and reaps idle."""
    host = HostConfig(id=1, name="node-1", hostname="10.0.0.1", port=22, username="user")
    created_conns: list[MagicMock] = []

    async def fake_open(_host: HostConfig) -> MagicMock:
        conn = MagicMock()
        conn.is_closed.return_value = False
        created_conns.append(conn)
        return conn

    monkeypatch.setattr("app.ssh_service.open_ssh_connection", fake_open)
    pool = SSHConnectionPool(idle_timeout=0.0, reaper_interval=10.0)

    async def exercise() -> None:
        async with pool.lease(host) as c1:
            async with pool.lease(host) as c2:
                assert c1 is c2
                assert len(created_conns) == 1
                # Active lease must not be reaped
                assert await pool.reap_idle() == 0

        # Idle connection with 0 active leases should be reaped when idle_timeout=0
        assert await pool.reap_idle() == 1
        created_conns[0].close.assert_called_once()

        # Re-lease creates a new connection; closed conn triggers reconnect
        async with pool.lease(host) as c3:
            assert len(created_conns) == 2
            c3.is_closed.return_value = True
        async with pool.lease(host) as c4:
            assert c4 is not c3
            assert len(created_conns) == 3

        # Concurrent invalidate while a second lease awaits entry.lock must not orphan connections
        connect_started = asyncio.Event()
        allow_connect = asyncio.Event()

        async def slow_open(_host: HostConfig) -> MagicMock:
            conn = MagicMock()
            conn.is_closed.return_value = False
            created_conns.append(conn)
            if not connect_started.is_set():
                connect_started.set()
                await allow_connect.wait()
            return conn

        monkeypatch.setattr("app.ssh_service.open_ssh_connection", slow_open)
        await pool.invalidate(host.id)

        async def lease_once() -> MagicMock:
            async with pool.lease(host) as c:
                return c

        t1 = asyncio.create_task(lease_once())
        await connect_started.wait()
        t2 = asyncio.create_task(lease_once())
        await asyncio.sleep(0)
        inv_task = asyncio.create_task(pool.invalidate(host.id))
        await asyncio.sleep(0)
        allow_connect.set()

        c_first, c_second, _ = await asyncio.gather(t1, t2, inv_task)
        assert c_first is not c_second
        assert pool._entries.get(host.id) is not None
        await pool.close_all()
        c_first.close.assert_called_once()
        c_second.close.assert_called_once()

    asyncio.run(exercise())


def test_ssh_tofu_pinning_mismatch_and_rotation_endpoints(
    client: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    """TOFU pins unknown key with 0600 perms + audit; mismatch returns 502; trust/delete rotate."""
    _login(client)
    hid = client.post(
        "/api/hosts",
        json={"name": "tofu-host", "hostname": "192.168.50.10", "port": 2222, "username": "user"},
    ).json()["id"]

    key1 = asyncssh.generate_private_key("ssh-ed25519")
    key2 = asyncssh.generate_private_key("ssh-ed25519")
    current_key = {"key": key1}

    async def fake_get_server_host_key(
        _host: str, port: int = 22, **_kwargs: object
    ) -> asyncssh.SSHKey:
        assert port == 2222
        return current_key["key"]

    fake_conn = MagicMock()
    fake_conn.is_closed.return_value = False
    health_out = (
        "UPTIME=10\nLOAD=0.1,0.1,0.1\nCORES=4\n"
        "MEM=1000,200\nDISK=50,10,20%\nTEMP=45000\n"
    )
    fake_conn.run = AsyncMock(return_value=type("Res", (), {"stdout": health_out})())

    connect_calls: list[str] = []
    pub1 = key1.export_public_key("openssh").decode().strip()
    pub2 = key2.export_public_key("openssh").decode().strip()

    async def fake_connect(**kwargs: object) -> MagicMock:
        kh = kwargs.get("known_hosts")
        assert isinstance(kh, str) and kh
        connect_calls.append(kh)
        kh_text = Path(kh).read_text(encoding="utf-8")
        if current_key["key"] is key2 and pub2 not in kh_text:
            raise asyncssh.HostKeyNotVerifiable("Host key mismatch")
        return fake_conn

    monkeypatch.setattr(asyncssh, "get_server_host_key", fake_get_server_host_key)
    monkeypatch.setattr(asyncssh, "connect", fake_connect)

    # First health check triggers TOFU pinning + audit log
    health = client.get(f"/api/hosts/{hid}/health")
    assert health.status_code == 200
    assert health.json()["online"] is True

    kh_path = settings.ssh_known_hosts_path
    assert kh_path.exists()
    assert (kh_path.stat().st_mode & 0o777) == 0o600
    assert (kh_path.parent.stat().st_mode & 0o777) == 0o700
    assert "[192.168.50.10]:2222" in kh_path.read_text(encoding="utf-8")

    audits = client.get("/api/audit").json()
    assert any(a["action"] == "ssh.tofu_trusted" for a in audits)

    # Simulate remote key rotation without trust-key -> mismatch -> 502 and key1 preserved
    asyncio.run(ssh_pool.invalidate(hid))
    current_key["key"] = key2
    sys_res = client.get(f"/api/system/{hid}/services")
    assert sys_res.status_code == 502
    assert pub1 in kh_path.read_text(encoding="utf-8")

    # Trust new key via POST /api/hosts/{id}/trust-key
    trust_res = client.post(f"/api/hosts/{hid}/trust-key")
    assert trust_res.status_code == 200
    assert trust_res.json()["fingerprint"] == key2.get_fingerprint("sha256")
    assert pub2 in kh_path.read_text(encoding="utf-8")
    assert pub1 not in kh_path.read_text(encoding="utf-8")

    # Remove known host via DELETE /api/hosts/{id}/known-host
    del_kh = client.delete(f"/api/hosts/{hid}/known-host")
    assert del_kh.status_code == 200
    assert del_kh.json()["removed"] is True
    assert pub2 not in kh_path.read_text(encoding="utf-8")
