"""Host management, capability profiles, SSH host-key trust, and health endpoints."""

from typing import Literal

import aiosqlite
from fastapi import APIRouter, Depends, HTTPException, status
from pydantic import BaseModel, Field

from app.auth import require_auth
from app.config import settings
from app.db import get_db, record_audit, utc_now_iso
from app.deps import get_host_or_404, raise_for_ssh_error
from app.routers.summary import clear_summary_cache
from app.ssh_service import (
    HostConfig,
    ensure_ssh_keypair,
    fetch_host_health,
    probe_host_capabilities,
    remove_known_host,
    run_windows_power_action,
    ssh_pool,
    test_ssh_connection,
    trust_host_key,
)

router = APIRouter(prefix="/api/hosts", tags=["hosts"], dependencies=[Depends(require_auth)])

OsFamily = Literal["linux", "windows", "macos", "other"]

_HOST_SELECT_COLS = (
    "id, name, hostname, port, username, description, "
    "os_family, has_docker, has_proxmox, has_gpio, created_at"
)


class HostBase(BaseModel):
    name: str = Field(min_length=1, max_length=64)
    hostname: str = Field(min_length=1, max_length=255)
    port: int = Field(default=22, ge=1, le=65535)
    username: str = Field(min_length=1, max_length=64)
    description: str = Field(default="", max_length=255)
    os_family: OsFamily = "linux"
    has_docker: bool = False
    has_proxmox: bool = False
    has_gpio: bool = False


class HostCreate(HostBase):
    auto_probe: bool = False


class HostOut(HostBase):
    id: int
    created_at: str


class HostTestIn(BaseModel):
    hostname: str = Field(min_length=1, max_length=255)
    port: int = Field(default=22, ge=1, le=65535)
    username: str = Field(min_length=1, max_length=64)


class SshPublicKeyOut(BaseModel):
    public_key: str
    fingerprint: str
    key_path: str


def _row_to_host_out(row: aiosqlite.Row) -> HostOut:
    data = dict(row)
    data["has_docker"] = bool(data["has_docker"])
    data["has_proxmox"] = bool(data["has_proxmox"])
    data["has_gpio"] = bool(data["has_gpio"])
    return HostOut(**data)


@router.get("/ssh-key", response_model=SshPublicKeyOut)
async def get_ssh_public_key() -> SshPublicKeyOut:
    """Return LabOps's Ed25519 SSH public key (auto-generating the keypair if missing)."""
    try:
        pub, fp = ensure_ssh_keypair()
    except Exception as exc:
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail=f"Could not read or generate SSH keypair: {exc}",
        ) from exc
    return SshPublicKeyOut(
        public_key=pub,
        fingerprint=fp,
        key_path=str(settings.ssh_key_path),
    )


@router.post("/test")
async def test_host_connection(body: HostTestIn) -> dict[str, object]:
    """Test SSH connectivity and key auth to a target host before or after saving."""
    return await test_ssh_connection(body.hostname.strip(), body.port, body.username.strip())


@router.get("", response_model=list[HostOut])
async def list_hosts() -> list[HostOut]:
    """List all configured homelab hosts."""
    async with get_db() as db:
        cursor = await db.execute(f"SELECT {_HOST_SELECT_COLS} FROM hosts ORDER BY name ASC")
        rows = await cursor.fetchall()
        return [_row_to_host_out(row) for row in rows]


@router.post("", response_model=HostOut, status_code=status.HTTP_201_CREATED)
async def create_host(
    body: HostCreate,
    username: str = Depends(require_auth),
) -> HostOut:
    """Create a new host entry with optional SSH capability auto-detection."""
    clean_name = body.name.strip()
    clean_hostname = body.hostname.strip()
    clean_username = body.username.strip()
    clean_desc = body.description.strip()

    async with get_db() as db:
        try:
            cursor = await db.execute(
                "INSERT INTO hosts "
                "(name, hostname, port, username, description, "
                "os_family, has_docker, has_proxmox, has_gpio, created_at) "
                "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                (
                    clean_name,
                    clean_hostname,
                    body.port,
                    clean_username,
                    clean_desc,
                    body.os_family,
                    int(body.has_docker),
                    int(body.has_proxmox),
                    int(body.has_gpio),
                    utc_now_iso(),
                ),
            )
            await db.commit()
        except aiosqlite.IntegrityError as exc:
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail=f"Host '{clean_name}' already exists",
            ) from exc

        host_id = cursor.lastrowid
        assert host_id is not None

    if body.auto_probe:
        host_cfg = HostConfig(
            id=int(host_id),
            name=clean_name,
            hostname=clean_hostname,
            port=body.port,
            username=clean_username,
        )
        try:
            detected = await probe_host_capabilities(host_cfg, timeout=6.0)
            async with get_db() as db:
                await db.execute(
                    "UPDATE hosts SET os_family = ?, has_docker = ?, "
                    "has_proxmox = ?, has_gpio = ? WHERE id = ?",
                    (
                        str(detected["os_family"]),
                        int(bool(detected["has_docker"])),
                        int(bool(detected["has_proxmox"])),
                        int(bool(detected["has_gpio"])),
                        host_id,
                    ),
                )
                await db.commit()
        except Exception:
            # Keep the newly created host with user-supplied defaults if SSH probe fails.
            pass

    async with get_db() as db:
        row_cursor = await db.execute(
            f"SELECT {_HOST_SELECT_COLS} FROM hosts WHERE id = ?",
            (host_id,),
        )
        row = await row_cursor.fetchone()
        assert row is not None
        created = _row_to_host_out(row)

    clear_summary_cache()
    await record_audit(
        username,
        "host.create",
        created.name,
        f"{created.username}@{created.hostname}:{created.port} os={created.os_family}",
    )
    return created


@router.put("/{host_id}", response_model=HostOut)
async def update_host(
    host_id: int,
    body: HostBase,
    username: str = Depends(require_auth),
) -> HostOut:
    """Update an existing host entry and invalidate any pooled SSH connection."""
    clean_name = body.name.strip()
    clean_hostname = body.hostname.strip()
    clean_username = body.username.strip()
    clean_desc = body.description.strip()

    async with get_db() as db:
        try:
            cursor = await db.execute(
                "UPDATE hosts SET name = ?, hostname = ?, port = ?, username = ?, "
                "description = ?, os_family = ?, has_docker = ?, has_proxmox = ?, has_gpio = ? "
                "WHERE id = ?",
                (
                    clean_name,
                    clean_hostname,
                    body.port,
                    clean_username,
                    clean_desc,
                    body.os_family,
                    int(body.has_docker),
                    int(body.has_proxmox),
                    int(body.has_gpio),
                    host_id,
                ),
            )
            await db.commit()
        except aiosqlite.IntegrityError as exc:
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail=f"Host '{clean_name}' already exists",
            ) from exc

        if cursor.rowcount == 0:
            raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Host not found")

        row_cursor = await db.execute(
            f"SELECT {_HOST_SELECT_COLS} FROM hosts WHERE id = ?",
            (host_id,),
        )
        row = await row_cursor.fetchone()
        assert row is not None
        updated = _row_to_host_out(row)

    await ssh_pool.invalidate(host_id)
    clear_summary_cache()
    await record_audit(
        username,
        "host.update",
        updated.name,
        (
            f"{updated.username}@{updated.hostname}:{updated.port} "
            f"os={updated.os_family} docker={int(updated.has_docker)} "
            f"proxmox={int(updated.has_proxmox)} gpio={int(updated.has_gpio)}"
        ),
    )
    return updated


@router.post("/{host_id}/probe", response_model=HostOut)
async def probe_host(
    host: HostConfig = Depends(get_host_or_404),
    username: str = Depends(require_auth),
) -> HostOut:
    """Probe remote host over SSH and persist detected OS family and capabilities."""
    try:
        detected = await probe_host_capabilities(host)
    except Exception as exc:
        raise_for_ssh_error(exc, f"probe capabilities for '{host.name}'")

    async with get_db() as db:
        await db.execute(
            "UPDATE hosts SET os_family = ?, has_docker = ?, has_proxmox = ?, has_gpio = ? "
            "WHERE id = ?",
            (
                str(detected["os_family"]),
                int(bool(detected["has_docker"])),
                int(bool(detected["has_proxmox"])),
                int(bool(detected["has_gpio"])),
                host.id,
            ),
        )
        await db.commit()
        row_cursor = await db.execute(
            f"SELECT {_HOST_SELECT_COLS} FROM hosts WHERE id = ?",
            (host.id,),
        )
        row = await row_cursor.fetchone()
        assert row is not None
        updated = _row_to_host_out(row)

    await record_audit(
        username,
        "host.probe",
        updated.name,
        (
            f"os={updated.os_family} docker={int(updated.has_docker)} "
            f"proxmox={int(updated.has_proxmox)} gpio={int(updated.has_gpio)}"
        ),
    )
    return updated


@router.delete("/{host_id}")
async def delete_host(
    host_id: int,
    username: str = Depends(require_auth),
) -> dict[str, bool]:
    """Delete a host entry and invalidate any pooled SSH connection."""
    async with get_db() as db:
        row_cursor = await db.execute("SELECT name, hostname FROM hosts WHERE id = ?", (host_id,))
        existing = await row_cursor.fetchone()
        if existing is None:
            raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Host not found")
        await db.execute("DELETE FROM hosts WHERE id = ?", (host_id,))
        await db.commit()
    await ssh_pool.invalidate(host_id)
    clear_summary_cache()
    await record_audit(username, "host.delete", str(existing["name"]), str(existing["hostname"]))
    return {"ok": True}


@router.get("/{host_id}/health")
async def host_health(host: HostConfig = Depends(get_host_or_404)) -> dict[str, object]:
    """Fetch live CPU, memory, disk, GPU, uptime, and temperature over pooled SSH."""
    return await fetch_host_health(host)


PowerAction = Literal["sleep", "reboot", "shutdown"]


@router.post("/{host_id}/power/{action}")
async def host_power_action(
    action: PowerAction,
    host: HostConfig = Depends(get_host_or_404),
    username: str = Depends(require_auth),
) -> dict[str, object]:
    """Trigger a deferred power action (sleep, reboot, shutdown) on a Windows host."""
    if host.os_family != "windows":
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Power actions are only supported for Windows hosts",
        )
    try:
        await run_windows_power_action(host, action)
    except Exception as exc:
        raise_for_ssh_error(exc, f"power action '{action}' on '{host.name}'")
    await record_audit(username, f"host.power.{action}", host.name, host.hostname)
    return {"ok": True, "host_id": host.id, "action": action}


@router.post("/{host_id}/trust-key")
async def trust_host_key_endpoint(
    host: HostConfig = Depends(get_host_or_404),
    username: str = Depends(require_auth),
) -> dict[str, object]:
    """Fetch and trust/pin the target host's current SSH host key."""
    try:
        return await trust_host_key(host, username)
    except Exception as exc:
        raise_for_ssh_error(exc, f"trust host key for '{host.name}'")


@router.delete("/{host_id}/known-host")
async def remove_known_host_endpoint(
    host: HostConfig = Depends(get_host_or_404),
    username: str = Depends(require_auth),
) -> dict[str, object]:
    """Remove pinned known_hosts entries for the target host."""
    return await remove_known_host(host, username)
