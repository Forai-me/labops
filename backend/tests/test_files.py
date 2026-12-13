"""Tests for file protection, POSIX normalization, writability, atomic writes, and SFTP."""

import asyncio
import io
import stat
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock

import asyncssh
import pytest
from fastapi.testclient import TestClient

from app.file_service import (
    BACKUP_DEPTH,
    MAX_EDITABLE_BYTES,
    build_unified_diff,
    format_content_disposition,
    match_protected_path,
    normalize_posix_path,
    save_backup,
)


def _login(client: TestClient) -> None:
    res = client.post("/api/auth/login", json={"username": "admin", "password": "super-secret"})
    assert res.status_code == 200


def _create_host(client: TestClient, username: str = "user") -> int:
    res = client.post(
        "/api/hosts",
        json={
            "name": f"host-{username}",
            "hostname": "10.0.0.10",
            "port": 22,
            "username": username,
            "description": "",
        },
    )
    assert res.status_code == 201
    return int(res.json()["id"])


class _AsyncCtx:
    def __init__(self, obj: object) -> None:
        self._obj = obj

    async def __aenter__(self) -> object:
        return self._obj

    async def __aexit__(self, *_args: object) -> None:
        return None


def _make_fake_conn(sftp: object, uid: int = 1000, gids: str = "1000 100") -> MagicMock:
    conn = MagicMock()
    conn.is_closed.return_value = False
    conn.run = AsyncMock(
        return_value=SimpleNamespace(exit_status=0, stdout=f"{uid}\n{gids}\n", stderr="")
    )
    conn.start_sftp_client = MagicMock(return_value=_AsyncCtx(sftp))
    return conn


def test_normalize_and_match_protected_path() -> None:
    """Verify POSIX normalization (including leading // and ../) and prefix matching."""
    protected = [("/etc", "System config"), ("/boot", "Bootloader")]
    assert normalize_posix_path("//etc/hosts") == "/etc/hosts"
    assert normalize_posix_path("../etc/passwd") == "/etc/passwd"
    assert normalize_posix_path("../../etc/hosts") == "/etc/hosts"
    assert normalize_posix_path("///") == "/"
    assert normalize_posix_path("/etc/caddy/../caddy/Caddyfile") == "/etc/caddy/Caddyfile"
    assert match_protected_path("//etc/hosts", protected) == "System config"
    assert match_protected_path("../etc/passwd", protected) == "System config"
    assert match_protected_path("../../etc/hosts", protected) == "System config"
    assert match_protected_path("/etc/caddy/Caddyfile", protected) == "System config"
    assert match_protected_path("/etc", protected) == "System config"
    assert match_protected_path("/etcetera/file", protected) is None
    assert match_protected_path("/home/pi/docker-compose.yml", protected) is None


def test_build_unified_diff() -> None:
    """Verify unified diff output contains expected changes."""
    diff = build_unified_diff("/home/pi/app.yml", "port: 80\n", "port: 443\n")
    assert "-port: 80" in diff
    assert "+port: 443" in diff
    assert build_unified_diff("/home/pi/app.yml", "same\n", "same\n") == ""


def test_format_content_disposition_rfc5987() -> None:
    """Verify Content-Disposition escapes unsafe ASCII and adds RFC 5987 filename*."""
    header = format_content_disposition('my "report" café.txt')
    assert 'filename="my _report_ caf_.txt"' in header
    assert "filename*=UTF-8''my%20%22report%22%20caf%C3%A9.txt" in header


def test_protected_paths_api_and_write_delete_guards(client: TestClient) -> None:
    """Verify protected paths CRUD and 403 guards on protected writes/deletes/uploads."""
    _login(client)

    paths = client.get("/api/files/protected-paths").json()
    assert any(p["path_prefix"] == "/etc" for p in paths)

    created = client.post(
        "/api/files/protected-paths",
        json={"path_prefix": "/var/lib/docker", "reason": "Docker runtime"},
    )
    assert created.status_code == 201
    path_id = created.json()["id"]

    updated = client.put(
        f"/api/files/protected-paths/{path_id}",
        json={"path_prefix": "/var/lib/docker", "reason": "Updated Docker runtime"},
    )
    assert updated.status_code == 200
    assert updated.json()["reason"] == "Updated Docker runtime"

    host_id = _create_host(client, username="pi")

    write_res = client.put(
        f"/api/files/{host_id}/write",
        json={"path": "//etc/hosts", "content": "127.0.0.1 localhost", "confirm_protected": False},
    )
    assert write_res.status_code == 403

    del_res = client.delete(f"/api/files/{host_id}/delete", params={"path": "//etc/hosts"})
    assert del_res.status_code == 403

    up_res = client.post(
        f"/api/files/{host_id}/upload",
        params={"dir_path": "//etc"},
        files={"file": ("hosts", io.BytesIO(b"127.0.0.1 localhost"), "text/plain")},
    )
    assert up_res.status_code == 403

    assert client.delete(f"/api/files/protected-paths/{path_id}").status_code == 200


def test_list_and_read_user_writability_metadata(
    client: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    """List and read report honest Read-Only (root) / Read-Only / writable flags for user."""
    _login(client)
    hid = _create_host(client, username="user")

    items = [
        SimpleNamespace(
            filename="root_owned.conf",
            attrs=SimpleNamespace(
                permissions=stat.S_IFREG | 0o644, uid=0, gid=0, size=10, mtime=100
            ),
        ),
        SimpleNamespace(
            filename="other_user.conf",
            attrs=SimpleNamespace(
                permissions=stat.S_IFREG | 0o644, uid=1001, gid=1001, size=10, mtime=100
            ),
        ),
        SimpleNamespace(
            filename="group_rw.conf",
            attrs=SimpleNamespace(
                permissions=stat.S_IFREG | 0o664, uid=1001, gid=100, size=10, mtime=100
            ),
        ),
        SimpleNamespace(
            filename="user_rw.conf",
            attrs=SimpleNamespace(
                permissions=stat.S_IFREG | 0o644, uid=1000, gid=1000, size=10, mtime=100
            ),
        ),
    ]

    sftp = MagicMock()
    sftp.readdir = AsyncMock(return_value=items)
    sftp.stat = AsyncMock(
        return_value=SimpleNamespace(permissions=stat.S_IFREG | 0o644, uid=0, gid=0, size=12)
    )
    remote_file = MagicMock()
    remote_file.read = AsyncMock(return_value=b"server_name\n")
    sftp.open = MagicMock(return_value=_AsyncCtx(remote_file))

    conn = _make_fake_conn(sftp, uid=1000, gids="1000 100")
    monkeypatch.setattr("app.ssh_service.open_ssh_connection", AsyncMock(return_value=conn))

    list_res = client.get(f"/api/files/{hid}/list", params={"path": "/srv"})
    assert list_res.status_code == 200
    by_name = {entry["name"]: entry for entry in list_res.json()}

    assert by_name["root_owned.conf"]["writable"] is False
    assert by_name["root_owned.conf"]["readonly"] is True
    assert by_name["root_owned.conf"]["readonly_reason"] == "Read-Only (root)"

    assert by_name["other_user.conf"]["writable"] is False
    assert by_name["other_user.conf"]["readonly"] is True
    assert by_name["other_user.conf"]["readonly_reason"] == "Read-Only"

    assert by_name["group_rw.conf"]["writable"] is True
    assert by_name["group_rw.conf"]["readonly"] is False
    assert by_name["group_rw.conf"]["readonly_reason"] is None

    assert by_name["user_rw.conf"]["writable"] is True
    assert by_name["user_rw.conf"]["readonly"] is False

    read_res = client.get(f"/api/files/{hid}/read", params={"path": "/srv/root_owned.conf"})
    assert read_res.status_code == 200
    body = read_res.json()
    assert body["writable"] is False
    assert body["readonly"] is True
    assert body["readonly_reason"] == "Read-Only (root)"


def test_large_file_rejected_before_reading_with_413(
    client: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    """read, diff, write, and rollback reject >MAX_EDITABLE_BYTES files with 413 before read."""
    _login(client)
    hid = _create_host(client, username="user")

    sftp = MagicMock()
    sftp.realpath = AsyncMock(return_value="/home/user")
    sftp.stat = AsyncMock(
        return_value=SimpleNamespace(
            permissions=stat.S_IFREG | 0o644,
            uid=1000,
            gid=1000,
            size=MAX_EDITABLE_BYTES + 1,
        )
    )
    sftp.open = MagicMock(side_effect=AssertionError("Should not open oversized file"))

    conn = _make_fake_conn(sftp)
    monkeypatch.setattr("app.ssh_service.open_ssh_connection", AsyncMock(return_value=conn))

    assert (
        client.get(
            f"/api/files/{hid}/read", params={"path": "/home/user/big.log"}
        ).status_code
        == 413
    )
    assert (
        client.post(
            f"/api/files/{hid}/diff",
            json={"path": "/home/user/big.log", "content": "small"},
        ).status_code
        == 413
    )
    assert (
        client.put(
            f"/api/files/{hid}/write",
            json={"path": "/home/user/big.log", "content": "small", "confirm_protected": False},
        ).status_code
        == 413
    )

    assert asyncio.run(save_backup(hid, "/home/user/big.log", "previous content\n")) is True
    backups = client.get(f"/api/files/{hid}/backups", params={"path": "/home/user/big.log"}).json()
    assert len(backups) == 1
    assert client.post(f"/api/files/{hid}/rollback/{backups[0]['id']}").status_code == 413


def test_atomic_write_backup_depth_12_and_rollback_guard(
    client: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Atomic writes preserve mode via posix_rename, cap backups at 12, and guard rollback."""
    _login(client)
    hid = _create_host(client, username="user")

    files_on_remote: dict[str, bytes] = {"/home/user/app.yml": b"v0\n"}
    modes: dict[str, int] = {"/home/user/app.yml": 0o640}
    rename_calls: list[tuple[str, str]] = []
    chmod_calls: list[tuple[str, int]] = []

    class FakeRemoteFile:
        def __init__(self, path: str, mode: str) -> None:
            self.path = path
            self.mode = mode
            self.buf = bytearray()

        async def read(self, _n: int = -1) -> bytes:
            return files_on_remote[self.path]

        async def write(self, data: bytes) -> None:
            self.buf.extend(data)

        async def __aenter__(self) -> "FakeRemoteFile":
            return self

        async def __aexit__(self, *_args: object) -> None:
            if "w" in self.mode:
                files_on_remote[self.path] = bytes(self.buf)

    async def fake_realpath(p: str) -> str:
        return p

    async def fake_lstat(p: str) -> SimpleNamespace:
        if p not in files_on_remote:
            raise asyncssh.SFTPNoSuchFile("missing")
        return SimpleNamespace(
            permissions=stat.S_IFREG | modes[p], uid=1000, gid=1000, size=len(files_on_remote[p])
        )

    async def fake_chmod(p: str, mode: int) -> None:
        chmod_calls.append((p, mode))
        modes[p] = mode

    async def fake_posix_rename(src: str, dst: str) -> None:
        rename_calls.append((src, dst))
        files_on_remote[dst] = files_on_remote.pop(src)
        if src in modes:
            modes[dst] = modes.pop(src)

    sftp = MagicMock()
    sftp.realpath = fake_realpath
    sftp.lstat = fake_lstat
    sftp.stat = fake_lstat
    sftp.chmod = fake_chmod
    sftp.chown = AsyncMock()
    sftp.posix_rename = fake_posix_rename
    sftp.remove = AsyncMock()
    sftp.open = lambda p, mode="rb": FakeRemoteFile(p, mode)

    conn = _make_fake_conn(sftp)
    monkeypatch.setattr("app.ssh_service.open_ssh_connection", AsyncMock(return_value=conn))

    # Write 14 distinct updates -> should retain at most BACKUP_DEPTH (12) backups
    for i in range(1, 15):
        res = client.put(
            f"/api/files/{hid}/write",
            json={"path": "/home/user/app.yml", "content": f"v{i}\n", "confirm_protected": False},
        )
        assert res.status_code == 200

    # Writing identical content skips backup insert
    before_count = len(
        client.get(f"/api/files/{hid}/backups", params={"path": "/home/user/app.yml"}).json()
    )
    assert before_count == BACKUP_DEPTH
    same_res = client.put(
        f"/api/files/{hid}/write",
        json={"path": "/home/user/app.yml", "content": "v14\n", "confirm_protected": False},
    )
    assert same_res.status_code == 200
    backups = client.get(f"/api/files/{hid}/backups", params={"path": "/home/user/app.yml"}).json()
    assert len(backups) == BACKUP_DEPTH
    assert all(b["created_at"].endswith("Z") for b in backups)
    assert any(mode == 0o640 for _, mode in chmod_calls)
    assert any(dst == "/home/user/app.yml" and ".labops." in src for src, dst in rename_calls)

    # Protect /home/user/app.yml -> rollback must be blocked with 403 unless confirmed
    prot = client.post(
        "/api/files/protected-paths",
        json={"path_prefix": "/home/user/app.yml", "reason": "Pinned"},
    )
    assert prot.status_code == 201
    bid = backups[0]["id"]
    blocked_rb = client.post(f"/api/files/{hid}/rollback/{bid}")
    assert blocked_rb.status_code == 403

    # Confirming protected rollback succeeds with 200
    confirmed_rb = client.post(
        f"/api/files/{hid}/rollback/{bid}", params={"confirm_protected": "true"}
    )
    assert confirmed_rb.status_code == 200
    assert files_on_remote["/home/user/app.yml"] == confirmed_rb.json()["content"].encode("utf-8")

    # Unprotect and verify rollback restores content atomically
    assert client.delete(f"/api/files/protected-paths/{prot.json()['id']}").status_code == 200
    ok_rb = client.post(f"/api/files/{hid}/rollback/{bid}")
    assert ok_rb.status_code == 200
    assert files_on_remote["/home/user/app.yml"] == ok_rb.json()["content"].encode("utf-8")

    # Chunked upload >128 KiB writes atomically without loading whole file at once
    payload = b"x" * (200 * 1024)
    up_ok = client.post(
        f"/api/files/{hid}/upload",
        params={"dir_path": "/home/user"},
        files={"file": ("big_upload.bin", io.BytesIO(payload), "application/octet-stream")},
    )
    assert up_ok.status_code == 200
    assert up_ok.json()["size"] == len(payload)
    assert files_on_remote["/home/user/big_upload.bin"] == payload


def test_symlink_escape_delete_and_download_stream(
    client: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Symlinked parent dir is blocked by realpath; symlink leaf uses lstat; download streams."""
    _login(client)
    hid = _create_host(client, username="user")

    async def fake_realpath(p: str) -> str:
        if p == "/home/user/etc_link":
            return "/etc"
        return p

    sftp = MagicMock()
    sftp.realpath = fake_realpath
    sftp.lstat = AsyncMock(
        return_value=SimpleNamespace(permissions=stat.S_IFLNK | 0o777, uid=1000, gid=1000, size=10)
    )
    sftp.stat = AsyncMock(
        return_value=SimpleNamespace(permissions=stat.S_IFREG | 0o644, uid=1000, gid=1000, size=13)
    )
    sftp.remove = AsyncMock()
    sftp.rmdir = AsyncMock()

    chunks = [b"chunk1-", b"chunk2", b""]

    class FakeDownloadFile:
        async def read(self, _n: int) -> bytes:
            return chunks.pop(0)

        async def __aenter__(self) -> "FakeDownloadFile":
            return self

        async def __aexit__(self, *_args: object) -> None:
            return None

    sftp.open = MagicMock(return_value=FakeDownloadFile())

    conn = _make_fake_conn(sftp)
    monkeypatch.setattr("app.ssh_service.open_ssh_connection", AsyncMock(return_value=conn))

    # Delete inside symlinked parent pointing to /etc -> 403
    escaped = client.delete(
        f"/api/files/{hid}/delete", params={"path": "/home/user/etc_link/passwd"}
    )
    assert escaped.status_code == 403

    # Delete symlink itself -> uses lstat + remove (not rmdir)
    sym_del = client.delete(f"/api/files/{hid}/delete", params={"path": "/home/user/sym"})
    assert sym_del.status_code == 200
    sftp.remove.assert_awaited_once_with("/home/user/sym")
    sftp.rmdir.assert_not_awaited()

    # Download streams content with RFC 5987 header, audits download, and keeps pooled conn open
    dl = client.get(f"/api/files/{hid}/download", params={"path": "/home/user/notes €.txt"})
    assert dl.status_code == 200
    assert dl.content == b"chunk1-chunk2"
    assert "filename*=UTF-8''notes%20%E2%82%AC.txt" in dl.headers["content-disposition"]
    conn.close.assert_not_called()
    audits = [a["action"] for a in client.get("/api/audit").json()]
    assert "file.download" in audits

    # Non-regular file (e.g. char device /dev/zero) is rejected with 400
    sftp.stat = AsyncMock(
        return_value=SimpleNamespace(permissions=stat.S_IFCHR | 0o666, uid=0, gid=0, size=0)
    )
    dev_dl = client.get(f"/api/files/{hid}/download", params={"path": "/dev/zero"})
    assert dev_dl.status_code == 400


def test_incoming_content_size_and_yaml_alias_bomb_guards(client: TestClient) -> None:
    """Oversized incoming content returns 413 and YAML alias bombs are rejected cleanly."""
    _login(client)
    hid = _create_host(client, username="user")
    huge = "a" * (MAX_EDITABLE_BYTES + 1)

    assert (
        client.put(
            f"/api/files/{hid}/write",
            json={"path": "/home/user/huge.txt", "content": huge, "confirm_protected": False},
        ).status_code
        == 413
    )
    assert (
        client.post(
            f"/api/files/{hid}/diff",
            json={"path": "/home/user/huge.txt", "content": huge},
        ).status_code
        == 413
    )
    assert (
        client.post(
            f"/api/files/{hid}/validate",
            json={"path": "/home/user/huge.yml", "content": huge},
        ).status_code
        == 413
    )

    bomb = "a: &a [x, x]\nb:\n" + "".join("  - *a\n" for _ in range(70))
    val = client.post(
        f"/api/files/{hid}/validate",
        json={"path": "/home/user/bomb.yml", "content": bomb},
    )
    assert val.status_code == 200
    assert val.json()["valid"] is False
    assert "alias" in val.json()["message"].lower()


def test_create_rename_bookmarks_and_backup_diff(
    client: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Verify New File, Rename, Backup Diff preview, and Bookmarks CRUD endpoints."""
    _login(client)
    hid = _create_host(client, username="user")

    files_on_remote: dict[str, bytes] = {"/home/user/old.yml": b"a: 1\n"}

    class _MemFile:
        def __init__(self, path: str, mode: str) -> None:
            self.path = path
            self.mode = mode
            self.buf = bytearray()

        async def read(self, _n: int = -1) -> bytes:
            return files_on_remote[self.path]

        async def write(self, data: bytes) -> None:
            self.buf.extend(data)

        async def __aenter__(self) -> "_MemFile":
            return self

        async def __aexit__(self, *_args: object) -> None:
            if "w" in self.mode:
                files_on_remote[self.path] = bytes(self.buf)

    async def fake_lstat(p: str) -> SimpleNamespace:
        if p not in files_on_remote:
            raise asyncssh.SFTPNoSuchFile("missing")
        return SimpleNamespace(
            permissions=stat.S_IFREG | 0o644, uid=1000, gid=1000, size=len(files_on_remote[p])
        )

    async def fake_rename(src: str, dst: str) -> None:
        files_on_remote[dst] = files_on_remote.pop(src)

    sftp = MagicMock()
    sftp.realpath = AsyncMock(side_effect=lambda p: p)
    sftp.lstat = fake_lstat
    sftp.stat = fake_lstat
    sftp.chmod = AsyncMock()
    sftp.chown = AsyncMock()
    sftp.posix_rename = fake_rename
    sftp.remove = AsyncMock()
    sftp.open = lambda p, mode="rb": _MemFile(p, mode)

    conn = _make_fake_conn(sftp)
    monkeypatch.setattr("app.ssh_service.open_ssh_connection", AsyncMock(return_value=conn))

    # Create new file
    created = client.post(
        f"/api/files/{hid}/create",
        json={"path": "/home/user/new.yml", "content": "port: 80\n"},
    )
    assert created.status_code == 201
    assert files_on_remote["/home/user/new.yml"] == b"port: 80\n"

    # Creating existing file fails with 409
    dup = client.post(f"/api/files/{hid}/create", json={"path": "/home/user/new.yml"})
    assert dup.status_code == 409

    # Rename file
    ren = client.post(
        f"/api/files/{hid}/rename",
        json={"old_path": "/home/user/old.yml", "new_path": "/home/user/renamed.yml"},
    )
    assert ren.status_code == 200
    assert "/home/user/renamed.yml" in files_on_remote
    assert "/home/user/old.yml" not in files_on_remote

    # Backup diff preview
    assert asyncio.run(save_backup(hid, "/home/user/renamed.yml", "a: 0\n")) is True
    backups = client.get(
        f"/api/files/{hid}/backups", params={"path": "/home/user/renamed.yml"}
    ).json()
    bdiff = client.get(f"/api/files/{hid}/backups/{backups[0]['id']}/diff")
    assert bdiff.status_code == 200
    assert bdiff.json()["has_changes"] is True
    assert "-a: 1" in bdiff.json()["diff"]
    assert "+a: 0" in bdiff.json()["diff"]

    # Bookmarks CRUD
    bm = client.post(f"/api/files/{hid}/bookmarks", json={"path": "/home/user/stacks"})
    assert bm.status_code == 201
    bm_id = bm.json()["id"]
    assert bm.json()["label"] == "stacks"
    assert len(client.get(f"/api/files/{hid}/bookmarks").json()) == 1
    assert client.delete(f"/api/files/{hid}/bookmarks/{bm_id}").status_code == 200
    assert client.get(f"/api/files/{hid}/bookmarks").json() == []


def test_get_home_directory_uses_sftp_realpath_and_fallback(
    client: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    """GET /api/files/{host_id}/home resolves SFTP '.' and falls back to username home."""
    _login(client)
    hid = _create_host(client, username="user")

    sftp = MagicMock()
    sftp.realpath = AsyncMock(return_value="/home/user")
    conn = _make_fake_conn(sftp)
    monkeypatch.setattr("app.ssh_service.open_ssh_connection", AsyncMock(return_value=conn))

    res = client.get(f"/api/files/{hid}/home")
    assert res.status_code == 200
    assert res.json() == {"path": "/home/user"}
    sftp.realpath.assert_awaited_once_with(".")

    # Empty realpath falls back to /home/<username>
    sftp.realpath = AsyncMock(return_value="")
    res_fallback = client.get(f"/api/files/{hid}/home")
    assert res_fallback.status_code == 200
    assert res_fallback.json() == {"path": "/home/user"}
