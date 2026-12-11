"""Shared FastAPI dependencies and SSH/SFTP exception mapping helpers."""

import asyncio
from typing import NoReturn

import asyncssh
from fastapi import HTTPException, status

from app.db import get_db
from app.ssh_service import HostConfig, HostKeyVerificationError


async def get_host_by_id(host_id: int) -> HostConfig | None:
    """Fetch a HostConfig row by ID, or return None if not found."""
    async with get_db() as db:
        cursor = await db.execute(
            "SELECT id, name, hostname, port, username, os_family, "
            "has_docker, has_proxmox, has_gpio FROM hosts WHERE id = ?",
            (host_id,),
        )
        row = await cursor.fetchone()
    if not row:
        return None
    return HostConfig(
        id=row["id"],
        name=row["name"],
        hostname=row["hostname"],
        port=row["port"],
        username=row["username"],
        os_family=row["os_family"],
        has_docker=bool(row["has_docker"]),
        has_proxmox=bool(row["has_proxmox"]),
        has_gpio=bool(row["has_gpio"]),
    )


async def get_host_or_404(host_id: int) -> HostConfig:
    """FastAPI dependency returning a HostConfig or raising HTTP 404."""
    host = await get_host_by_id(host_id)
    if host is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Host not found")
    return host


def map_ssh_exception(exc: Exception, action: str = "SSH operation") -> HTTPException:
    """Map SSH/SFTP/timeout exceptions to accurate HTTP status codes."""
    if isinstance(exc, HTTPException):
        return exc
    if isinstance(exc, (TimeoutError, asyncio.TimeoutError)):
        return HTTPException(
            status_code=status.HTTP_504_GATEWAY_TIMEOUT,
            detail=f"{action} timed out: {exc}",
        )
    if isinstance(exc, asyncssh.SFTPNoSuchFile):
        return HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=f"{action}: not found",
        )
    if isinstance(exc, asyncssh.SFTPPermissionDenied):
        return HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail=f"{action}: permission denied",
        )
    if isinstance(
        exc,
        (HostKeyVerificationError, asyncssh.HostKeyNotVerifiable, asyncssh.Error, OSError),
    ):
        return HTTPException(
            status_code=status.HTTP_502_BAD_GATEWAY,
            detail=f"{action} failed: {exc}",
        )
    return HTTPException(
        status_code=status.HTTP_502_BAD_GATEWAY,
        detail=f"{action} failed: {exc}",
    )


def raise_for_ssh_error(exc: Exception, action: str = "SSH operation") -> NoReturn:
    """Re-raise HTTPException or raise a mapped SSH/SFTP HTTPException."""
    if isinstance(exc, HTTPException):
        raise exc
    raise map_ssh_exception(exc, action) from exc
