"""SFTP file manager, diff preview, auto-backup, rollback, and protected paths API."""

import aiosqlite
from fastapi import APIRouter, Depends, File, HTTPException, Query, UploadFile, status
from fastapi.responses import StreamingResponse

from app.auth import require_auth
from app.db import get_db, record_audit, utc_now_iso
from app.deps import get_host_or_404
from app.file_service import (
    BackupOut,
    BookmarkIn,
    BookmarkOut,
    CreateFileRequest,
    DiffRequest,
    DiffResponse,
    FileEntry,
    FileReadResponse,
    FileWriteRequest,
    MkdirRequest,
    ProtectedPathIn,
    ProtectedPathOut,
    RenameRequest,
    ValidateRequest,
    ValidateResponse,
    create_remote_directory,
    create_remote_file,
    delete_remote_path,
    get_home_directory,
    list_backups,
    list_directory,
    normalize_posix_path,
    open_download_stream,
    preview_backup_diff,
    preview_diff,
    read_remote_file,
    rename_remote_path,
    rollback_backup,
    upload_remote_file,
    validate_config_content,
    write_remote_file,
)
from app.ssh_service import HostConfig

router = APIRouter(prefix="/api/files", tags=["files"], dependencies=[Depends(require_auth)])


@router.get("/protected-paths", response_model=list[ProtectedPathOut])
async def list_protected_paths() -> list[ProtectedPathOut]:
    """List configured protected path prefixes."""
    async with get_db() as db:
        cursor = await db.execute(
            "SELECT id, path_prefix, reason FROM protected_paths ORDER BY path_prefix ASC"
        )
        rows = await cursor.fetchall()
        return [ProtectedPathOut(**dict(row)) for row in rows]


@router.post(
    "/protected-paths",
    response_model=ProtectedPathOut,
    status_code=status.HTTP_201_CREATED,
)
async def add_protected_path(
    body: ProtectedPathIn,
    username: str = Depends(require_auth),
) -> ProtectedPathOut:
    """Add a protected path prefix."""
    norm = normalize_posix_path(body.path_prefix)
    reason = body.reason.strip()
    async with get_db() as db:
        try:
            cursor = await db.execute(
                "INSERT INTO protected_paths (path_prefix, reason) VALUES (?, ?)",
                (norm, reason),
            )
            await db.commit()
        except aiosqlite.IntegrityError as exc:
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail=f"Protected path '{norm}' already exists",
            ) from exc
        row_cursor = await db.execute(
            "SELECT id, path_prefix, reason FROM protected_paths WHERE id = ?",
            (cursor.lastrowid,),
        )
        row = await row_cursor.fetchone()
        assert row is not None
        created = ProtectedPathOut(**dict(row))

    await record_audit(username, "protected_path.create", created.path_prefix, created.reason)
    return created


@router.put("/protected-paths/{path_id}", response_model=ProtectedPathOut)
async def update_protected_path(
    path_id: int,
    body: ProtectedPathIn,
    username: str = Depends(require_auth),
) -> ProtectedPathOut:
    """Update a protected path prefix or its reason."""
    norm = normalize_posix_path(body.path_prefix)
    reason = body.reason.strip()
    async with get_db() as db:
        try:
            cursor = await db.execute(
                "UPDATE protected_paths SET path_prefix = ?, reason = ? WHERE id = ?",
                (norm, reason, path_id),
            )
            await db.commit()
        except aiosqlite.IntegrityError as exc:
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail=f"Protected path '{norm}' already exists",
            ) from exc
        if cursor.rowcount == 0:
            raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Not found")
        row_cursor = await db.execute(
            "SELECT id, path_prefix, reason FROM protected_paths WHERE id = ?",
            (path_id,),
        )
        row = await row_cursor.fetchone()
        assert row is not None
        updated = ProtectedPathOut(**dict(row))

    await record_audit(username, "protected_path.update", updated.path_prefix, updated.reason)
    return updated


@router.delete("/protected-paths/{path_id}")
async def remove_protected_path(
    path_id: int,
    username: str = Depends(require_auth),
) -> dict[str, bool]:
    """Remove a protected path prefix."""
    async with get_db() as db:
        row_cursor = await db.execute(
            "SELECT path_prefix, reason FROM protected_paths WHERE id = ?",
            (path_id,),
        )
        existing = await row_cursor.fetchone()
        if existing is None:
            raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Not found")
        await db.execute("DELETE FROM protected_paths WHERE id = ?", (path_id,))
        await db.commit()

    await record_audit(
        username,
        "protected_path.delete",
        str(existing["path_prefix"]),
        str(existing["reason"]),
    )
    return {"ok": True}


@router.get("/{host_id}/home")
async def get_home_directory_endpoint(
    host: HostConfig = Depends(get_host_or_404),
) -> dict[str, str]:
    """Resolve the remote user's home directory via SFTP."""
    return {"path": await get_home_directory(host)}


@router.get("/{host_id}/list", response_model=list[FileEntry])
async def list_directory_endpoint(
    host: HostConfig = Depends(get_host_or_404),
    path: str = Query(default="/"),
) -> list[FileEntry]:
    """List files and subdirectories in a remote directory via SFTP."""
    return await list_directory(host, path)


@router.get("/{host_id}/read", response_model=FileReadResponse)
async def read_file_endpoint(
    host: HostConfig = Depends(get_host_or_404),
    path: str = Query(...),
) -> FileReadResponse:
    """Read a UTF-8 text file (up to 1 MiB) from the remote host."""
    return await read_remote_file(host, path)


@router.post("/{host_id}/diff", response_model=DiffResponse)
async def preview_diff_endpoint(
    body: DiffRequest,
    host: HostConfig = Depends(get_host_or_404),
) -> DiffResponse:
    """Compare proposed content against the current remote file."""
    return await preview_diff(host, body.path, body.content)


@router.put("/{host_id}/write")
async def write_file_endpoint(
    body: FileWriteRequest,
    host: HostConfig = Depends(get_host_or_404),
    username: str = Depends(require_auth),
) -> dict[str, object]:
    """Auto-backup the existing remote file and write updated content via SFTP."""
    return await write_remote_file(host, body.path, body.content, body.confirm_protected, username)


@router.get("/{host_id}/backups", response_model=list[BackupOut])
async def list_backups_endpoint(
    host: HostConfig = Depends(get_host_or_404),
    path: str = Query(...),
) -> list[BackupOut]:
    """List saved automatic backups for a specific host and path."""
    return await list_backups(host.id, path)


@router.get("/{host_id}/backups/{backup_id}/diff", response_model=DiffResponse)
async def preview_backup_diff_endpoint(
    backup_id: int,
    host: HostConfig = Depends(get_host_or_404),
) -> DiffResponse:
    """Preview unified diff between current remote file and a stored backup."""
    return await preview_backup_diff(host, backup_id)


@router.post("/{host_id}/rollback/{backup_id}")
async def rollback_backup_endpoint(
    backup_id: int,
    confirm_protected: bool = Query(default=False),
    host: HostConfig = Depends(get_host_or_404),
    username: str = Depends(require_auth),
) -> dict[str, object]:
    """Restore a file from a saved backup after backing up its current version."""
    return await rollback_backup(host, backup_id, confirm_protected, username)


@router.get("/{host_id}/download")
async def download_file_endpoint(
    host: HostConfig = Depends(get_host_or_404),
    path: str = Query(...),
    username: str = Depends(require_auth),
) -> StreamingResponse:
    """Download a remote file via pooled SFTP."""
    content_disposition, stream = await open_download_stream(host, path, username)
    return StreamingResponse(
        stream,
        media_type="application/octet-stream",
        headers={"Content-Disposition": content_disposition},
    )


@router.post("/{host_id}/upload")
async def upload_file_endpoint(
    dir_path: str = Query(...),
    file: UploadFile = File(...),
    host: HostConfig = Depends(get_host_or_404),
    username: str = Depends(require_auth),
) -> dict[str, object]:
    """Upload a file into a remote directory via pooled SFTP."""
    return await upload_remote_file(host, dir_path, file, username)


@router.post("/{host_id}/mkdir")
async def create_directory_endpoint(
    body: MkdirRequest,
    host: HostConfig = Depends(get_host_or_404),
    username: str = Depends(require_auth),
) -> dict[str, object]:
    """Create a directory on the remote host via pooled SFTP."""
    return await create_remote_directory(host, body.path, username)


@router.post("/{host_id}/create", status_code=status.HTTP_201_CREATED)
async def create_file_endpoint(
    body: CreateFileRequest,
    host: HostConfig = Depends(get_host_or_404),
    username: str = Depends(require_auth),
) -> dict[str, object]:
    """Create a new regular file on the remote host via pooled SFTP."""
    return await create_remote_file(host, body.path, body.content, username)


@router.post("/{host_id}/rename")
async def rename_path_endpoint(
    body: RenameRequest,
    host: HostConfig = Depends(get_host_or_404),
    username: str = Depends(require_auth),
) -> dict[str, object]:
    """Rename or move a remote file or directory via pooled SFTP."""
    return await rename_remote_path(host, body.old_path, body.new_path, username)


@router.get("/{host_id}/bookmarks", response_model=list[BookmarkOut])
async def list_bookmarks_endpoint(
    host: HostConfig = Depends(get_host_or_404),
) -> list[BookmarkOut]:
    """List pinned directory bookmarks for the target host."""
    async with get_db() as db:
        cursor = await db.execute(
            "SELECT id, host_id, path, label, created_at "
            "FROM file_bookmarks WHERE host_id = ? ORDER BY path ASC",
            (host.id,),
        )
        rows = await cursor.fetchall()
        return [BookmarkOut(**dict(row)) for row in rows]


@router.post(
    "/{host_id}/bookmarks",
    response_model=BookmarkOut,
    status_code=status.HTTP_201_CREATED,
)
async def create_bookmark_endpoint(
    body: BookmarkIn,
    host: HostConfig = Depends(get_host_or_404),
) -> BookmarkOut:
    """Pin a directory path as a bookmark for the target host."""
    norm = normalize_posix_path(body.path)
    label = body.label.strip() or (norm.rsplit("/", 1)[-1] or "/")
    now = utc_now_iso()
    async with get_db() as db:
        try:
            cursor = await db.execute(
                "INSERT INTO file_bookmarks (host_id, path, label, created_at) "
                "VALUES (?, ?, ?, ?)",
                (host.id, norm, label, now),
            )
            await db.commit()
        except aiosqlite.IntegrityError as exc:
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail=f"Bookmark '{norm}' already exists",
            ) from exc
        row_cursor = await db.execute(
            "SELECT id, host_id, path, label, created_at FROM file_bookmarks WHERE id = ?",
            (cursor.lastrowid,),
        )
        row = await row_cursor.fetchone()
        assert row is not None
        return BookmarkOut(**dict(row))


@router.delete("/{host_id}/bookmarks/{bookmark_id}")
async def delete_bookmark_endpoint(
    bookmark_id: int,
    host: HostConfig = Depends(get_host_or_404),
) -> dict[str, bool]:
    """Remove a pinned directory bookmark for the target host."""
    async with get_db() as db:
        cursor = await db.execute(
            "DELETE FROM file_bookmarks WHERE id = ? AND host_id = ?",
            (bookmark_id, host.id),
        )
        await db.commit()
        if cursor.rowcount == 0:
            raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Bookmark not found")
    return {"ok": True}


@router.delete("/{host_id}/delete")
async def delete_path_endpoint(
    path: str = Query(...),
    host: HostConfig = Depends(get_host_or_404),
    username: str = Depends(require_auth),
) -> dict[str, object]:
    """Delete a file or empty directory (strictly blocked on protected paths)."""
    return await delete_remote_path(host, path, username)


@router.post("/{host_id}/validate", response_model=ValidateResponse)
async def validate_config_endpoint(
    body: ValidateRequest,
    host: HostConfig = Depends(get_host_or_404),
) -> ValidateResponse:
    """Validate YAML, JSON, or Caddyfile syntax before saving."""
    return await validate_config_content(host, body.path, body.content)
