"""SFTP file operations, POSIX path normalization, protection guards, diffs, and backups."""

import contextlib
import difflib
import json
import posixpath
import re
import stat
import urllib.parse
import uuid
from collections.abc import AsyncIterator
from dataclasses import dataclass
from weakref import WeakKeyDictionary

import asyncssh
import yaml
from fastapi import HTTPException, UploadFile, status
from pydantic import BaseModel, Field

from app.db import get_db, record_audit, utc_now_iso
from app.deps import raise_for_ssh_error
from app.ssh_service import HostConfig, ssh_pool

MAX_EDITABLE_BYTES = 1_048_576  # 1 MiB
MAX_UPLOAD_BYTES = 16 * 1024 * 1024  # 16 MiB
BACKUP_DEPTH = 12
UPLOAD_CHUNK_SIZE = 131_072  # 128 KiB
DOWNLOAD_CHUNK_SIZE = 65_536  # 64 KiB
_MAX_YAML_ALIASES = 64


class _BoundedSafeLoader(yaml.SafeLoader):
    """YAML SafeLoader capping alias dereferences to prevent Billion Laughs OOM."""

    def __init__(self, stream: str) -> None:
        super().__init__(stream)
        self._alias_count = 0

    def compose_node(self, parent: object, index: object) -> yaml.Node:
        if self.check_event(yaml.AliasEvent):
            self._alias_count += 1
            if self._alias_count > _MAX_YAML_ALIASES:
                raise yaml.YAMLError(
                    f"Too many YAML aliases (limit {_MAX_YAML_ALIASES})."
                )
        return super().compose_node(parent, index)


def _check_editable_content_size(content: str, action: str) -> None:
    """Reject editor payloads larger than MAX_EDITABLE_BYTES before touching SFTP."""
    if len(content.encode("utf-8")) > MAX_EDITABLE_BYTES:
        raise HTTPException(
            status_code=status.HTTP_413_CONTENT_TOO_LARGE,
            detail=f"Content exceeds 1 MiB editor limit; cannot {action}.",
        )


def _check_regular_file_mode(file_stat: object, action: str) -> None:
    """Reject device nodes, FIFOs, sockets, and directories where a regular file is expected."""
    perms = getattr(file_stat, "permissions", None)
    if perms is not None and not stat.S_ISREG(perms):
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=f"Only regular files can be {action}.",
        )


class ProtectedPathIn(BaseModel):
    path_prefix: str = Field(min_length=1, max_length=255)
    reason: str = Field(default="", max_length=255)


class ProtectedPathOut(ProtectedPathIn):
    id: int


class FileEntry(BaseModel):
    name: str
    path: str
    is_dir: bool
    size: int
    mtime: int
    permissions: str
    writable: bool = True
    readonly: bool = False
    readonly_reason: str | None = None


class FileReadResponse(BaseModel):
    path: str
    content: str
    protected_reason: str | None = None
    writable: bool = True
    readonly: bool = False
    readonly_reason: str | None = None


class DiffRequest(BaseModel):
    path: str
    content: str


class DiffResponse(BaseModel):
    path: str
    diff: str
    has_changes: bool
    protected_reason: str | None = None


class FileWriteRequest(BaseModel):
    path: str
    content: str
    confirm_protected: bool = False


class BackupOut(BaseModel):
    id: int
    host_id: int
    path: str
    created_at: str
    size: int


class MkdirRequest(BaseModel):
    path: str


class CreateFileRequest(BaseModel):
    path: str
    content: str = ""


class RenameRequest(BaseModel):
    old_path: str
    new_path: str


class BookmarkIn(BaseModel):
    path: str = Field(min_length=1, max_length=512)
    label: str = Field(default="", max_length=64)


class BookmarkOut(BaseModel):
    id: int
    host_id: int
    path: str
    label: str
    created_at: str


class ValidateRequest(BaseModel):
    path: str
    content: str


class ValidateResponse(BaseModel):
    valid: bool
    validator: str
    message: str


@dataclass(frozen=True)
class RemoteUserIdentity:
    """Remote UID and supplementary GIDs cached per SSH connection."""

    uid: int | None
    gids: frozenset[int]


_IDENTITY_CACHE: WeakKeyDictionary[object, RemoteUserIdentity] = WeakKeyDictionary()


_WIN_DRIVE_RE = re.compile(r"^/?([A-Za-z]:)(?:/(.*))?$")


def normalize_posix_path(path: str) -> str:
    """Normalize a remote POSIX or Windows OpenSSH SFTP path safely."""
    raw = path.strip().replace("\\", "/")
    win_match = _WIN_DRIVE_RE.match(raw)
    if win_match:
        drive = win_match.group(1).upper()
        rest = (win_match.group(2) or "").strip()
        if not rest:
            return f"/{drive}/"
        norm_rest = posixpath.normpath("/" + rest).lstrip("/")
        if not norm_rest or norm_rest == ".":
            return f"/{drive}/"
        return f"/{drive}/{norm_rest}"

    cleaned = re.sub(r"^/+", "/", raw) or "/"
    if not cleaned.startswith("/"):
        cleaned = "/" + cleaned
    norm = posixpath.normpath(cleaned)
    return re.sub(r"^/+", "/", norm)


def match_protected_path(
    path: str, protected_rows: list[tuple[str, str]]
) -> str | None:
    """Return the protection reason if path falls under a protected prefix, else None."""
    norm = normalize_posix_path(path)
    for prefix, reason in protected_rows:
        norm_prefix = normalize_posix_path(prefix)
        if norm_prefix == "/":
            return reason or "Root filesystem is protected"
        if norm == norm_prefix or norm.startswith(norm_prefix + "/"):
            return reason or f"Protected path ({norm_prefix})"
    return None


def build_unified_diff(path: str, original: str, updated: str) -> str:
    """Generate a unified diff string between original and updated file contents."""
    orig_lines = original.splitlines(keepends=True)
    new_lines = updated.splitlines(keepends=True)
    diff = difflib.unified_diff(
        orig_lines,
        new_lines,
        fromfile=f"a{path}",
        tofile=f"b{path}",
        lineterm="",
    )
    return "\n".join(line.rstrip("\r\n") for line in diff)


def format_content_disposition(filename: str) -> str:
    """Build a safe Content-Disposition header with ASCII fallback and RFC 5987 encoding."""
    clean = re.sub(r"[\x00-\x1f\x7f/\\]", "_", filename).strip() or "download"
    ascii_safe = "".join(
        ch if 32 <= ord(ch) <= 126 and ch not in {'"', "\\", ";"} else "_"
        for ch in clean
    ).strip() or "download"
    utf8_encoded = urllib.parse.quote(clean, safe="")
    return f'attachment; filename="{ascii_safe}"; filename*=UTF-8\'\'{utf8_encoded}'


async def get_protected_rows() -> list[tuple[str, str]]:
    """Load configured protected path prefixes from SQLite."""
    async with get_db() as db:
        cursor = await db.execute("SELECT path_prefix, reason FROM protected_paths")
        rows = await cursor.fetchall()
        return [(row["path_prefix"], row["reason"]) for row in rows]


async def save_backup(host_id: int, path: str, content: str) -> bool:
    """Save a file backup if changed vs latest stored version, retaining at most BACKUP_DEPTH."""
    async with get_db() as db:
        cursor = await db.execute(
            "SELECT content FROM file_backups WHERE host_id = ? AND path = ? "
            "ORDER BY id DESC LIMIT 1",
            (host_id, path),
        )
        latest = await cursor.fetchone()
        if latest is not None and latest["content"] == content:
            return False

        await db.execute(
            "INSERT INTO file_backups (host_id, path, content, created_at) "
            "VALUES (?, ?, ?, ?)",
            (host_id, path, content, utc_now_iso()),
        )
        await db.execute(
            "DELETE FROM file_backups WHERE host_id = ? AND path = ? AND id NOT IN ("
            "  SELECT id FROM file_backups WHERE host_id = ? AND path = ? "
            f"  ORDER BY id DESC LIMIT {BACKUP_DEPTH}"
            ")",
            (host_id, path, host_id, path),
        )
        await db.commit()
        return True


async def get_remote_identity(conn: object, host: HostConfig) -> RemoteUserIdentity:
    """Resolve and cache remote UID and GIDs for honest POSIX writability checks."""
    if host.os_family == "windows":
        return RemoteUserIdentity(uid=None, gids=frozenset())
    if host.username == "root":
        return RemoteUserIdentity(uid=0, gids=frozenset({0}))

    try:
        cached = _IDENTITY_CACHE.get(conn)
    except TypeError:
        cached = None
    if cached is not None:
        return cached

    identity = RemoteUserIdentity(uid=None, gids=frozenset())
    with contextlib.suppress(Exception):
        res = await conn.run("id -u && id -G", check=False, timeout=5)  # type: ignore[attr-defined]
        stdout = res.stdout if isinstance(getattr(res, "stdout", None), str) else ""
        if getattr(res, "exit_status", 1) == 0:
            lines = [ln.strip() for ln in stdout.splitlines() if ln.strip()]
            if len(lines) >= 2 and lines[0].isdigit():
                uid = int(lines[0])
                gids = frozenset(int(tok) for tok in lines[1].split() if tok.isdigit())
                identity = RemoteUserIdentity(uid=uid, gids=gids)

    with contextlib.suppress(TypeError):
        _IDENTITY_CACHE[conn] = identity
    return identity


def evaluate_writability(
    attrs: object,
    identity: RemoteUserIdentity,
    host_username: str,
    os_family: str = "linux",
) -> tuple[bool, bool, str | None]:
    """Evaluate write permission for the connected user without sudo."""
    if os_family == "windows":
        # Windows OpenSSH reports synthetic POSIX uid/mode bits; NTFS ACLs are enforced on write.
        return (True, False, None)
    perms = getattr(attrs, "permissions", None)
    owner_uid = getattr(attrs, "uid", None)
    owner_gid = getattr(attrs, "gid", None)

    if host_username == "root" or identity.uid == 0:
        return (True, False, None)

    if perms is None:
        if owner_uid == 0:
            return (False, True, "Read-Only (root)")
        return (True, False, None)

    if identity.uid is not None:
        if owner_uid == identity.uid:
            is_writable = bool(perms & stat.S_IWUSR)
        elif owner_gid is not None and owner_gid in identity.gids:
            is_writable = bool(perms & stat.S_IWGRP)
        else:
            is_writable = bool(perms & stat.S_IWOTH)
    else:
        if owner_uid == 0:
            is_writable = bool(perms & stat.S_IWOTH)
        else:
            is_writable = bool(perms & (stat.S_IWUSR | stat.S_IWOTH))

    if is_writable:
        return (True, False, None)
    if owner_uid == 0:
        return (False, True, "Read-Only (root)")
    return (False, True, "Read-Only")


async def _check_protected_with_realpath(
    sftp: object,
    norm_path: str,
    protected_rows: list[tuple[str, str]],
    *,
    check_existing_target: bool = True,
) -> str | None:
    """Check protected prefixes against norm_path, resolved parent, and resolved target."""
    reason = match_protected_path(norm_path, protected_rows)
    if reason:
        return reason

    parent = posixpath.dirname(norm_path)
    basename = posixpath.basename(norm_path)
    with contextlib.suppress(asyncssh.SFTPError, NotImplementedError, AttributeError):
        real_parent = await sftp.realpath(parent)  # type: ignore[attr-defined]
        if isinstance(real_parent, str) and real_parent:
            resolved_candidate = (
                posixpath.join(normalize_posix_path(real_parent), basename)
                if basename
                else normalize_posix_path(real_parent)
            )
            reason = match_protected_path(resolved_candidate, protected_rows)
            if reason:
                return reason

    if check_existing_target:
        with contextlib.suppress(asyncssh.SFTPError, NotImplementedError, AttributeError):
            real_target = await sftp.realpath(norm_path)  # type: ignore[attr-defined]
            if isinstance(real_target, str) and real_target:
                reason = match_protected_path(real_target, protected_rows)
                if reason:
                    return reason

    return None


async def _resolve_write_target_and_mode(
    sftp: object,
    norm_path: str,
) -> tuple[str, int | None, int | None, int | None]:
    """Determine final write target (following symlinks), mode bits, uid, and gid."""
    try:
        lstat_attrs = await sftp.lstat(norm_path)  # type: ignore[attr-defined]
    except asyncssh.SFTPNoSuchFile:
        return (norm_path, None, None, None)

    perms = getattr(lstat_attrs, "permissions", None)
    if perms is not None and stat.S_ISLNK(perms):
        real_target = await sftp.realpath(norm_path)  # type: ignore[attr-defined]
        write_target = (
            normalize_posix_path(real_target) if isinstance(real_target, str) else norm_path
        )
        try:
            target_attrs = await sftp.stat(write_target)  # type: ignore[attr-defined]
            t_perms = getattr(target_attrs, "permissions", None)
            orig_mode = stat.S_IMODE(t_perms) if t_perms is not None else None
            orig_uid = getattr(target_attrs, "uid", None)
            orig_gid = getattr(target_attrs, "gid", None)
        except asyncssh.SFTPNoSuchFile:
            orig_mode = None
            orig_uid = None
            orig_gid = None
        return (write_target, orig_mode, orig_uid, orig_gid)

    orig_mode = stat.S_IMODE(perms) if perms is not None else None
    orig_uid = getattr(lstat_attrs, "uid", None)
    orig_gid = getattr(lstat_attrs, "gid", None)
    return (norm_path, orig_mode, orig_uid, orig_gid)


async def _atomic_write_chunks(
    sftp: object,
    norm_path: str,
    chunks: AsyncIterator[bytes],
    identity: RemoteUserIdentity | None = None,
) -> int:
    """Write bytes atomically via temp file + posix_rename, preserving owner/group/mode."""
    write_target, orig_mode, orig_uid, orig_gid = await _resolve_write_target_and_mode(
        sftp, norm_path
    )

    # When editing a group-writable file owned by another user (e.g. root:docker),
    # replacing the inode via posix_rename would change ownership to the SSH user.
    # Write in-place to preserve original inode uid/gid/ACLs (SQLite backup is already saved).
    if (
        orig_uid is not None
        and identity is not None
        and identity.uid is not None
        and identity.uid != 0
        and orig_uid != identity.uid
    ):
        total_written = 0
        async with sftp.open(write_target, "wb") as remote_f:  # type: ignore[attr-defined]
            async for chunk in chunks:
                if chunk:
                    await remote_f.write(chunk)
                    total_written += len(chunk)
        return total_written

    parent_dir = posixpath.dirname(write_target) or "/"
    base_name = posixpath.basename(write_target) or "file"
    tmp_path = posixpath.join(parent_dir, f".{base_name}.labops.{uuid.uuid4().hex[:8]}.tmp")

    total_written = 0
    try:
        async with sftp.open(tmp_path, "wb") as remote_f:  # type: ignore[attr-defined]
            async for chunk in chunks:
                if chunk:
                    await remote_f.write(chunk)
                    total_written += len(chunk)

        if orig_mode is not None:
            with contextlib.suppress(asyncssh.SFTPOpUnsupported, AttributeError):
                await sftp.chmod(tmp_path, orig_mode)  # type: ignore[attr-defined]

        chown_uid = (
            orig_uid
            if orig_uid is not None
            else (identity.uid if identity is not None else None)
        )
        if (
            orig_gid is not None
            and chown_uid is not None
            and chown_uid >= 0
            and orig_gid >= 0
            and identity is not None
            and orig_gid in identity.gids
        ):
            with contextlib.suppress(
                asyncssh.SFTPError,
                asyncssh.SFTPOpUnsupported,
                AttributeError,
                OverflowError,
                ValueError,
            ):
                await sftp.chown(tmp_path, chown_uid, orig_gid)  # type: ignore[attr-defined]

        try:
            await sftp.posix_rename(tmp_path, write_target)  # type: ignore[attr-defined]
        except (asyncssh.SFTPOpUnsupported, AttributeError):
            await sftp.rename(tmp_path, write_target)  # type: ignore[attr-defined]
        return total_written
    except Exception:
        with contextlib.suppress(Exception):
            await sftp.remove(tmp_path)  # type: ignore[attr-defined]
        raise


async def _bytes_iterator(data: bytes) -> AsyncIterator[bytes]:
    yield data


async def get_home_directory(host: HostConfig) -> str:
    """Resolve the remote SSH user's home/working directory via SFTP realpath('.')."""
    fallback = "/root" if host.username == "root" else f"/home/{host.username}"
    try:
        async with ssh_pool.lease(host) as conn:
            async with conn.start_sftp_client() as sftp:
                resolved = await sftp.realpath(".")
    except Exception as exc:
        raise_for_ssh_error(exc, "resolve home directory")

    if isinstance(resolved, str) and resolved.strip():
        return normalize_posix_path(resolved)
    return normalize_posix_path(fallback)


async def list_directory(host: HostConfig, path: str) -> list[FileEntry]:
    """List files and subdirectories in a remote directory via SFTP."""
    norm_path = normalize_posix_path(path)
    try:
        async with ssh_pool.lease(host) as conn:
            identity = await get_remote_identity(conn, host)
            async with conn.start_sftp_client() as sftp:
                attrs_list = await sftp.readdir(norm_path)
    except Exception as exc:
        raise_for_ssh_error(exc, f"list '{norm_path}'")

    entries: list[FileEntry] = []
    for item in attrs_list:
        name = item.filename
        if name in (".", ".."):
            continue
        mode = item.attrs.permissions or 0
        is_dir = stat.S_ISDIR(mode)
        full_path = posixpath.join(norm_path, name)
        writable, readonly, readonly_reason = evaluate_writability(
            item.attrs, identity, host.username, host.os_family
        )
        entries.append(
            FileEntry(
                name=name,
                path=full_path,
                is_dir=is_dir,
                size=int(item.attrs.size or 0),
                mtime=int(item.attrs.mtime or 0),
                permissions=stat.filemode(mode) if mode else "----------",
                writable=writable,
                readonly=readonly,
                readonly_reason=readonly_reason,
            )
        )

    entries.sort(key=lambda e: (not e.is_dir, e.name.lower()))
    return entries


async def read_remote_file(host: HostConfig, path: str) -> FileReadResponse:
    """Read a UTF-8 text file (up to 1 MiB) from the remote host."""
    norm_path = normalize_posix_path(path)
    protected_rows = await get_protected_rows()
    protected_reason = match_protected_path(norm_path, protected_rows)

    try:
        async with ssh_pool.lease(host) as conn:
            identity = await get_remote_identity(conn, host)
            async with conn.start_sftp_client() as sftp:
                file_stat = await sftp.stat(norm_path)
                _check_regular_file_mode(file_stat, "opened in editor")
                if file_stat.size and file_stat.size > MAX_EDITABLE_BYTES:
                    raise HTTPException(
                        status_code=status.HTTP_413_CONTENT_TOO_LARGE,
                        detail="File exceeds 1 MiB editor limit; use Download instead.",
                    )
                writable, readonly, readonly_reason = evaluate_writability(
                    file_stat, identity, host.username
                )
                async with sftp.open(norm_path, "rb") as remote_f:
                    raw = await remote_f.read()
    except Exception as exc:
        raise_for_ssh_error(exc, f"read '{norm_path}'")

    try:
        content = raw.decode("utf-8")
    except UnicodeDecodeError as exc:
        raise HTTPException(
            status_code=status.HTTP_415_UNSUPPORTED_MEDIA_TYPE,
            detail="Binary or non-UTF-8 file cannot be opened in text editor.",
        ) from exc

    return FileReadResponse(
        path=norm_path,
        content=content,
        protected_reason=protected_reason,
        writable=writable,
        readonly=readonly,
        readonly_reason=readonly_reason,
    )


async def preview_diff(host: HostConfig, path: str, content: str) -> DiffResponse:
    """Compare proposed content against the current remote file (enforcing 1 MiB limit)."""
    _check_editable_content_size(content, "diff")
    norm_path = normalize_posix_path(path)
    protected_rows = await get_protected_rows()
    protected_reason = match_protected_path(norm_path, protected_rows)

    original = ""
    try:
        async with ssh_pool.lease(host) as conn:
            async with conn.start_sftp_client() as sftp:
                try:
                    file_stat = await sftp.stat(norm_path)
                except asyncssh.SFTPNoSuchFile:
                    file_stat = None

                if file_stat is not None:
                    if file_stat.size and file_stat.size > MAX_EDITABLE_BYTES:
                        raise HTTPException(
                            status_code=status.HTTP_413_CONTENT_TOO_LARGE,
                            detail="File exceeds 1 MiB editor limit; cannot diff.",
                        )
                    async with sftp.open(norm_path, "rb") as remote_f:
                        raw = await remote_f.read()
                    original = raw.decode("utf-8", errors="replace")
    except Exception as exc:
        raise_for_ssh_error(exc, f"diff '{norm_path}'")

    diff_text = build_unified_diff(norm_path, original, content)
    return DiffResponse(
        path=norm_path,
        diff=diff_text,
        has_changes=bool(diff_text),
        protected_reason=protected_reason,
    )


async def write_remote_file(
    host: HostConfig,
    path: str,
    content: str,
    confirm_protected: bool,
    username: str,
) -> dict[str, object]:
    """Auto-backup existing remote file (if changed) and atomically write updated content."""
    _check_editable_content_size(content, "save in editor")
    norm_path = normalize_posix_path(path)
    protected_rows = await get_protected_rows()
    direct_reason = match_protected_path(norm_path, protected_rows)
    if direct_reason and not confirm_protected:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail=f"Protected path requires explicit confirmation: {direct_reason}",
        )

    try:
        async with ssh_pool.lease(host) as conn:
            identity = await get_remote_identity(conn, host)
            async with conn.start_sftp_client() as sftp:
                protected_reason = await _check_protected_with_realpath(
                    sftp, norm_path, protected_rows, check_existing_target=True
                )
                if protected_reason and not confirm_protected:
                    raise HTTPException(
                        status_code=status.HTTP_403_FORBIDDEN,
                        detail=f"Protected path requires explicit confirmation: {protected_reason}",
                    )

                try:
                    file_stat = await sftp.stat(norm_path)
                except asyncssh.SFTPNoSuchFile:
                    file_stat = None

                if file_stat is not None:
                    if file_stat.size and file_stat.size > MAX_EDITABLE_BYTES:
                        raise HTTPException(
                            status_code=status.HTTP_413_CONTENT_TOO_LARGE,
                            detail="File exceeds 1 MiB editor limit; cannot overwrite in editor.",
                        )
                    async with sftp.open(norm_path, "rb") as remote_f:
                        old_raw = await remote_f.read()
                    old_content = old_raw.decode("utf-8", errors="replace")
                    if old_content != content:
                        await save_backup(host.id, norm_path, old_content)

                await _atomic_write_chunks(
                    sftp, norm_path, _bytes_iterator(content.encode("utf-8")), identity=identity
                )
    except Exception as exc:
        raise_for_ssh_error(exc, f"write '{norm_path}'")

    await record_audit(username, "file.write", f"{host.name}:{norm_path}")
    return {"ok": True, "path": norm_path}


async def list_backups(host_id: int, path: str) -> list[BackupOut]:
    """List saved automatic backups for a specific host and normalized path."""
    norm_path = normalize_posix_path(path)
    async with get_db() as db:
        cursor = await db.execute(
            "SELECT id, host_id, path, created_at, LENGTH(content) AS size "
            "FROM file_backups WHERE host_id = ? AND path = ? ORDER BY id DESC",
            (host_id, norm_path),
        )
        rows = await cursor.fetchall()
        return [BackupOut(**dict(row)) for row in rows]


async def rollback_backup(
    host: HostConfig,
    backup_id: int,
    confirm_protected: bool,
    username: str,
) -> dict[str, object]:
    """Restore a file from a saved backup with protected-path and size guards."""
    async with get_db() as db:
        cursor = await db.execute(
            "SELECT id, path, content FROM file_backups WHERE id = ? AND host_id = ?",
            (backup_id, host.id),
        )
        row = await cursor.fetchone()

    if not row:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Backup not found")

    norm_path = normalize_posix_path(row["path"])
    backup_content: str = row["content"]
    protected_rows = await get_protected_rows()
    direct_reason = match_protected_path(norm_path, protected_rows)
    if direct_reason and not confirm_protected:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail=f"Protected path requires explicit confirmation: {direct_reason}",
        )

    try:
        async with ssh_pool.lease(host) as conn:
            identity = await get_remote_identity(conn, host)
            async with conn.start_sftp_client() as sftp:
                protected_reason = await _check_protected_with_realpath(
                    sftp, norm_path, protected_rows, check_existing_target=True
                )
                if protected_reason and not confirm_protected:
                    raise HTTPException(
                        status_code=status.HTTP_403_FORBIDDEN,
                        detail=f"Protected path requires explicit confirmation: {protected_reason}",
                    )

                try:
                    file_stat = await sftp.stat(norm_path)
                except asyncssh.SFTPNoSuchFile:
                    file_stat = None

                if file_stat is not None:
                    if file_stat.size and file_stat.size > MAX_EDITABLE_BYTES:
                        raise HTTPException(
                            status_code=status.HTTP_413_CONTENT_TOO_LARGE,
                            detail="Remote file exceeds 1 MiB editor limit; cannot rollback.",
                        )
                    async with sftp.open(norm_path, "rb") as remote_f:
                        old_raw = await remote_f.read()
                    old_content = old_raw.decode("utf-8", errors="replace")
                    if old_content != backup_content:
                        await save_backup(host.id, norm_path, old_content)

                await _atomic_write_chunks(
                    sftp,
                    norm_path,
                    _bytes_iterator(backup_content.encode("utf-8")),
                    identity=identity,
                )
    except Exception as exc:
        raise_for_ssh_error(exc, f"rollback '{norm_path}'")

    await record_audit(
        username, "file.rollback", f"{host.name}:{norm_path}", f"backup_id={backup_id}"
    )
    return {"ok": True, "path": norm_path, "content": backup_content}


async def preview_backup_diff(host: HostConfig, backup_id: int) -> DiffResponse:
    """Return a unified diff showing what restoring backup_id would change on the remote host."""
    async with get_db() as db:
        cursor = await db.execute(
            "SELECT id, path, content FROM file_backups WHERE id = ? AND host_id = ?",
            (backup_id, host.id),
        )
        row = await cursor.fetchone()

    if not row:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Backup not found")

    return await preview_diff(host, str(row["path"]), str(row["content"]))


async def create_remote_file(
    host: HostConfig, path: str, content: str, username: str = "system"
) -> dict[str, object]:
    """Create a new regular file on the remote host via SFTP (rejecting existing or protected)."""
    _check_editable_content_size(content, "create")
    norm_path = normalize_posix_path(path)
    if norm_path == "/" or posixpath.basename(norm_path) in ("", ".", ".."):
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="Invalid file path")

    protected_rows = await get_protected_rows()
    direct_reason = match_protected_path(norm_path, protected_rows)
    if direct_reason:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail=f"File creation blocked on protected path: {direct_reason}",
        )

    try:
        async with ssh_pool.lease(host) as conn:
            identity = await get_remote_identity(conn, host)
            async with conn.start_sftp_client() as sftp:
                protected_reason = await _check_protected_with_realpath(
                    sftp, norm_path, protected_rows, check_existing_target=False
                )
                if protected_reason:
                    raise HTTPException(
                        status_code=status.HTTP_403_FORBIDDEN,
                        detail=f"File creation blocked on protected path: {protected_reason}",
                    )
                exists = True
                try:
                    await sftp.lstat(norm_path)
                except asyncssh.SFTPNoSuchFile:
                    exists = False
                if exists:
                    raise HTTPException(
                        status_code=status.HTTP_409_CONFLICT,
                        detail=f"Path already exists: {norm_path}",
                    )
                await _atomic_write_chunks(
                    sftp, norm_path, _bytes_iterator(content.encode("utf-8")), identity=identity
                )
    except Exception as exc:
        raise_for_ssh_error(exc, f"create '{norm_path}'")

    await record_audit(username, "file.create", f"{host.name}:{norm_path}")
    return {"ok": True, "path": norm_path}


async def rename_remote_path(
    host: HostConfig, old_path: str, new_path: str, username: str = "system"
) -> dict[str, object]:
    """Rename or move a file/directory via SFTP with protection checks on source and target."""
    norm_old = normalize_posix_path(old_path)
    norm_new = normalize_posix_path(new_path)
    if norm_old == "/" or norm_new == "/" or norm_old == norm_new:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Invalid source or destination path",
        )

    protected_rows = await get_protected_rows()
    for label, candidate in (("source", norm_old), ("destination", norm_new)):
        direct_reason = match_protected_path(candidate, protected_rows)
        if direct_reason:
            raise HTTPException(
                status_code=status.HTTP_403_FORBIDDEN,
                detail=f"Rename blocked on protected {label} path: {direct_reason}",
            )

    try:
        async with ssh_pool.lease(host) as conn:
            async with conn.start_sftp_client() as sftp:
                for label, candidate in (("source", norm_old), ("destination", norm_new)):
                    reason = await _check_protected_with_realpath(
                        sftp, candidate, protected_rows, check_existing_target=False
                    )
                    if reason:
                        raise HTTPException(
                            status_code=status.HTTP_403_FORBIDDEN,
                            detail=f"Rename blocked on protected {label} path: {reason}",
                        )
                dest_exists = True
                try:
                    await sftp.lstat(norm_new)
                except asyncssh.SFTPNoSuchFile:
                    dest_exists = False
                if dest_exists:
                    raise HTTPException(
                        status_code=status.HTTP_409_CONFLICT,
                        detail=f"Destination already exists: {norm_new}",
                    )
                try:
                    await sftp.posix_rename(norm_old, norm_new)
                except (asyncssh.SFTPOpUnsupported, AttributeError):
                    await sftp.rename(norm_old, norm_new)
    except Exception as exc:
        raise_for_ssh_error(exc, f"rename '{norm_old}'")

    await record_audit(username, "file.rename", f"{host.name}:{norm_old}", f"-> {norm_new}")
    return {"ok": True, "old_path": norm_old, "new_path": norm_new}


async def open_download_stream(
    host: HostConfig, path: str, username: str = "system"
) -> tuple[str, AsyncIterator[bytes]]:
    """Open a pooled SFTP download stream and return (Content-Disposition, chunk iterator)."""
    norm_path = normalize_posix_path(path)
    filename = posixpath.basename(norm_path) or "download"
    stack = contextlib.AsyncExitStack()

    try:
        conn = await stack.enter_async_context(ssh_pool.lease(host))
        sftp = await stack.enter_async_context(conn.start_sftp_client())
        file_stat = await sftp.stat(norm_path)
        _check_regular_file_mode(file_stat, "downloaded")
        remote_f = await stack.enter_async_context(sftp.open(norm_path, "rb"))
    except Exception as exc:
        await stack.aclose()
        raise_for_ssh_error(exc, f"open '{norm_path}'")

    await record_audit(username, "file.download", f"{host.name}:{norm_path}")

    async def stream() -> AsyncIterator[bytes]:
        try:
            while True:
                chunk = await remote_f.read(DOWNLOAD_CHUNK_SIZE)
                if not chunk:
                    break
                yield chunk
        finally:
            await stack.aclose()

    return (format_content_disposition(filename), stream())


async def _upload_file_chunks(file: UploadFile) -> AsyncIterator[bytes]:
    total = 0
    while True:
        chunk = await file.read(UPLOAD_CHUNK_SIZE)
        if not chunk:
            break
        total += len(chunk)
        if total > MAX_UPLOAD_BYTES:
            raise HTTPException(
                status_code=status.HTTP_413_CONTENT_TOO_LARGE,
                detail=f"Upload exceeds {MAX_UPLOAD_BYTES // (1024 * 1024)} MiB limit.",
            )
        yield chunk


async def upload_remote_file(
    host: HostConfig,
    dir_path: str,
    file: UploadFile,
    username: str,
) -> dict[str, object]:
    """Stream-upload a file atomically into a remote directory with protection guards."""
    norm_dir = normalize_posix_path(dir_path)
    raw_name = (file.filename or "uploaded_file").replace("\\", "/")
    safe_name = posixpath.basename(raw_name) or "uploaded_file"
    if safe_name in (".", ".."):
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Invalid upload filename",
        )
    target_path = normalize_posix_path(posixpath.join(norm_dir, safe_name))
    protected_rows = await get_protected_rows()

    direct_reason = match_protected_path(target_path, protected_rows)
    if direct_reason:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail=f"Upload blocked on protected path: {direct_reason}",
        )

    try:
        async with ssh_pool.lease(host) as conn:
            async with conn.start_sftp_client() as sftp:
                protected_reason = await _check_protected_with_realpath(
                    sftp, target_path, protected_rows, check_existing_target=True
                )
                if protected_reason:
                    raise HTTPException(
                        status_code=status.HTTP_403_FORBIDDEN,
                        detail=f"Upload blocked on protected path: {protected_reason}",
                    )
                total_size = await _atomic_write_chunks(
                    sftp, target_path, _upload_file_chunks(file)
                )
    except Exception as exc:
        raise_for_ssh_error(exc, f"upload '{target_path}'")

    await record_audit(username, "file.upload", f"{host.name}:{target_path}", f"size={total_size}")
    return {"ok": True, "path": target_path, "size": total_size}


async def create_remote_directory(
    host: HostConfig, path: str, username: str = "system"
) -> dict[str, object]:
    """Create a directory on the remote host via SFTP with protection checks."""
    norm_path = normalize_posix_path(path)
    protected_rows = await get_protected_rows()
    direct_reason = match_protected_path(norm_path, protected_rows)
    if direct_reason:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail=f"Directory creation blocked on protected path: {direct_reason}",
        )

    try:
        async with ssh_pool.lease(host) as conn:
            async with conn.start_sftp_client() as sftp:
                protected_reason = await _check_protected_with_realpath(
                    sftp, norm_path, protected_rows, check_existing_target=False
                )
                if protected_reason:
                    raise HTTPException(
                        status_code=status.HTTP_403_FORBIDDEN,
                        detail=f"Directory creation blocked on protected path: {protected_reason}",
                    )
                await sftp.mkdir(norm_path)
    except Exception as exc:
        raise_for_ssh_error(exc, f"mkdir '{norm_path}'")

    await record_audit(username, "file.mkdir", f"{host.name}:{norm_path}")
    return {"ok": True, "path": norm_path}


async def delete_remote_path(host: HostConfig, path: str, username: str) -> dict[str, object]:
    """Delete a file, symlink, or empty directory safely using lstat and realpath guards."""
    norm_path = normalize_posix_path(path)
    protected_rows = await get_protected_rows()
    direct_reason = match_protected_path(norm_path, protected_rows)
    if direct_reason:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail=f"Deletion blocked on protected path: {direct_reason}",
        )

    try:
        async with ssh_pool.lease(host) as conn:
            async with conn.start_sftp_client() as sftp:
                # Check resolved parent directory so symlinked parent dirs cannot escape into /etc
                protected_reason = await _check_protected_with_realpath(
                    sftp, norm_path, protected_rows, check_existing_target=False
                )
                if protected_reason:
                    raise HTTPException(
                        status_code=status.HTTP_403_FORBIDDEN,
                        detail=f"Deletion blocked on protected path: {protected_reason}",
                    )

                attrs = await sftp.lstat(norm_path)
                perms = attrs.permissions or 0
                if stat.S_ISDIR(perms) and not stat.S_ISLNK(perms):
                    await sftp.rmdir(norm_path)
                else:
                    await sftp.remove(norm_path)
    except Exception as exc:
        raise_for_ssh_error(exc, f"delete '{norm_path}'")

    await record_audit(username, "file.delete", f"{host.name}:{norm_path}")
    return {"ok": True, "path": norm_path}


async def validate_config_content(
    host: HostConfig, path: str, content: str
) -> ValidateResponse:
    """Validate YAML, JSON, or Caddyfile syntax before saving."""
    _check_editable_content_size(content, "validate")
    lower = posixpath.basename(path).lower()
    if lower.endswith(".json"):
        try:
            json.loads(content)
            return ValidateResponse(valid=True, validator="json", message="Valid JSON syntax.")
        except json.JSONDecodeError as exc:
            return ValidateResponse(valid=False, validator="json", message=str(exc))

    if lower.endswith(".yml") or lower.endswith(".yaml"):
        try:
            yaml.load(content, Loader=_BoundedSafeLoader)
            return ValidateResponse(valid=True, validator="yaml", message="Valid YAML syntax.")
        except yaml.YAMLError as exc:
            return ValidateResponse(valid=False, validator="yaml", message=str(exc))

    if "caddyfile" in lower:
        caddy_cmd = (
            "if command -v caddy >/dev/null 2>&1; then "
            "caddy validate --adapter caddyfile --config -; "
            "elif command -v docker >/dev/null 2>&1 "
            "&& docker ps --format '{{.Names}}' 2>/dev/null | grep -qx caddy; then "
            "docker exec -i caddy caddy validate --adapter caddyfile --config -; "
            "else echo 'caddy command not found (host binary or caddy container)' >&2; "
            "exit 127; fi"
        )
        try:
            async with ssh_pool.lease(host) as conn:
                res = await conn.run(
                    caddy_cmd,
                    input=content,
                    check=False,
                    timeout=10,
                )
                if res.exit_status == 0:
                    return ValidateResponse(
                        valid=True,
                        validator="caddy",
                        message="Caddyfile is valid.",
                    )
                err = res.stderr if isinstance(res.stderr, str) else "Validation failed"
                return ValidateResponse(
                    valid=False,
                    validator="caddy",
                    message=err.strip() or "Caddyfile validation failed.",
                )
        except Exception as exc:
            return ValidateResponse(
                valid=False,
                validator="caddy",
                message=f"Could not run caddy validate: {exc}",
            )

    return ValidateResponse(
        valid=True,
        validator="none",
        message="No validator available for this file type.",
    )
