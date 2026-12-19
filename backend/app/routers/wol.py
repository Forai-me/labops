"""Wake-on-LAN device management, magic packet relay, and MAC discovery endpoints."""

import aiosqlite
from fastapi import APIRouter, Depends, HTTPException, status
from pydantic import BaseModel, Field

from app.auth import require_auth
from app.db import get_db, record_audit, utc_now_iso
from app.deps import get_host_by_id, raise_for_ssh_error
from app.wol_service import (
    lookup_mac_via_relay,
    normalize_mac,
    probe_icmp_via_relay,
    probe_tcp_port,
    send_wol_via_relay,
    validate_broadcast,
    validate_ipv4_optional,
)

router = APIRouter(prefix="/api/wol", tags=["wol"], dependencies=[Depends(require_auth)])

_WOL_SELECT_SQL = """
SELECT
    w.id,
    w.name,
    w.mac_address,
    w.ip_address,
    w.broadcast,
    w.port,
    w.relay_host_id,
    r.name AS relay_host_name,
    w.host_id,
    h.name AS host_name,
    h.hostname AS host_hostname,
    h.port AS host_port,
    w.description,
    w.last_wake_at,
    w.created_at
FROM wol_devices w
LEFT JOIN hosts r ON r.id = w.relay_host_id
LEFT JOIN hosts h ON h.id = w.host_id
"""


class WolDeviceIn(BaseModel):
    name: str = Field(min_length=1, max_length=64)
    mac_address: str = Field(min_length=12, max_length=32)
    ip_address: str = Field(default="", max_length=64)
    broadcast: str = Field(default="255.255.255.255", max_length=64)
    port: int = Field(default=9, ge=1, le=65535)
    relay_host_id: int | None = None
    host_id: int | None = None
    description: str = Field(default="", max_length=255)


class WolDeviceOut(BaseModel):
    id: int
    name: str
    mac_address: str
    ip_address: str
    broadcast: str
    port: int
    relay_host_id: int | None = None
    relay_host_name: str | None = None
    host_id: int | None = None
    host_name: str | None = None
    description: str
    last_wake_at: str | None = None
    created_at: str


class WolMacLookupIn(BaseModel):
    relay_host_id: int
    ip_address: str = Field(min_length=7, max_length=64)


class WolMacLookupOut(BaseModel):
    ip_address: str
    mac_address: str | None = None


class WolWakeOut(BaseModel):
    ok: bool
    device_id: int
    name: str
    mac_address: str
    relay_host_id: int
    last_wake_at: str


class WolProbeOut(BaseModel):
    device_id: int
    online: bool
    method: str


def _row_to_out(row: aiosqlite.Row) -> WolDeviceOut:
    return WolDeviceOut(
        id=int(row["id"]),
        name=str(row["name"]),
        mac_address=str(row["mac_address"]),
        ip_address=str(row["ip_address"]),
        broadcast=str(row["broadcast"]),
        port=int(row["port"]),
        relay_host_id=int(row["relay_host_id"]) if row["relay_host_id"] is not None else None,
        relay_host_name=str(row["relay_host_name"]) if row["relay_host_name"] is not None else None,
        host_id=int(row["host_id"]) if row["host_id"] is not None else None,
        host_name=str(row["host_name"]) if row["host_name"] is not None else None,
        description=str(row["description"]),
        last_wake_at=str(row["last_wake_at"]) if row["last_wake_at"] is not None else None,
        created_at=str(row["created_at"]),
    )


def _validate_wol_payload(body: WolDeviceIn) -> tuple[str, str, str, str, str]:
    clean_name = body.name.strip()
    if not clean_name:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Device name is required",
        )
    try:
        mac = normalize_mac(body.mac_address)
        ip_addr = validate_ipv4_optional(body.ip_address)
        broadcast = validate_broadcast(body.broadcast)
    except ValueError as exc:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=str(exc),
        ) from exc
    return clean_name, mac, ip_addr, broadcast, body.description.strip()


async def _ensure_host_refs(relay_host_id: int | None, host_id: int | None) -> None:
    if relay_host_id is not None:
        relay = await get_host_by_id(relay_host_id)
        if relay is None:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail="Selected relay host does not exist",
            )
    if host_id is not None:
        linked = await get_host_by_id(host_id)
        if linked is None:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail="Selected linked SSH host does not exist",
            )


async def _fetch_device_row(device_id: int) -> aiosqlite.Row:
    async with get_db() as db:
        cursor = await db.execute(f"{_WOL_SELECT_SQL} WHERE w.id = ?", (device_id,))
        row = await cursor.fetchone()
    if row is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="WoL device not found",
        )
    return row


@router.get("", response_model=list[WolDeviceOut])
async def list_wol_devices() -> list[WolDeviceOut]:
    """List all configured Wake-on-LAN devices."""
    async with get_db() as db:
        cursor = await db.execute(f"{_WOL_SELECT_SQL} ORDER BY w.name ASC")
        rows = await cursor.fetchall()
    return [_row_to_out(row) for row in rows]


@router.post("", response_model=WolDeviceOut, status_code=status.HTTP_201_CREATED)
async def create_wol_device(
    body: WolDeviceIn,
    username: str = Depends(require_auth),
) -> WolDeviceOut:
    """Create a new Wake-on-LAN device entry."""
    clean_name, mac, ip_addr, broadcast, clean_desc = _validate_wol_payload(body)
    await _ensure_host_refs(body.relay_host_id, body.host_id)
    now = utc_now_iso()

    async with get_db() as db:
        try:
            cursor = await db.execute(
                """
                INSERT INTO wol_devices (
                    name, mac_address, ip_address, broadcast, port,
                    relay_host_id, host_id, description, created_at
                )
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    clean_name,
                    mac,
                    ip_addr,
                    broadcast,
                    body.port,
                    body.relay_host_id,
                    body.host_id,
                    clean_desc,
                    now,
                ),
            )
            device_id = int(cursor.lastrowid)
            await db.commit()
        except aiosqlite.IntegrityError as exc:
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail="WoL device with this name or linked host already exists",
            ) from exc

    row = await _fetch_device_row(device_id)
    await record_audit(username, "wol.create", clean_name, f"mac={mac}")
    return _row_to_out(row)


@router.put("/{device_id}", response_model=WolDeviceOut)
async def update_wol_device(
    device_id: int,
    body: WolDeviceIn,
    username: str = Depends(require_auth),
) -> WolDeviceOut:
    """Update an existing Wake-on-LAN device entry."""
    await _fetch_device_row(device_id)
    clean_name, mac, ip_addr, broadcast, clean_desc = _validate_wol_payload(body)
    await _ensure_host_refs(body.relay_host_id, body.host_id)

    async with get_db() as db:
        try:
            await db.execute(
                """
                UPDATE wol_devices
                SET name = ?, mac_address = ?, ip_address = ?, broadcast = ?, port = ?,
                    relay_host_id = ?, host_id = ?, description = ?
                WHERE id = ?
                """,
                (
                    clean_name,
                    mac,
                    ip_addr,
                    broadcast,
                    body.port,
                    body.relay_host_id,
                    body.host_id,
                    clean_desc,
                    device_id,
                ),
            )
            await db.commit()
        except aiosqlite.IntegrityError as exc:
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail="WoL device with this name or linked host already exists",
            ) from exc

    row = await _fetch_device_row(device_id)
    await record_audit(username, "wol.update", clean_name, f"mac={mac}")
    return _row_to_out(row)


@router.delete("/{device_id}")
async def delete_wol_device(
    device_id: int,
    username: str = Depends(require_auth),
) -> dict[str, object]:
    """Delete a Wake-on-LAN device entry."""
    row = await _fetch_device_row(device_id)
    name = str(row["name"])
    async with get_db() as db:
        await db.execute("DELETE FROM wol_devices WHERE id = ?", (device_id,))
        await db.commit()
    await record_audit(username, "wol.delete", name, f"id={device_id}")
    return {"ok": True, "id": device_id}


@router.post("/lookup-mac", response_model=WolMacLookupOut)
async def lookup_mac_address(body: WolMacLookupIn) -> WolMacLookupOut:
    """Resolve a device's MAC address by IP via a relay host's ARP table."""
    try:
        valid_ip = validate_ipv4_optional(body.ip_address)
    except ValueError as exc:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=str(exc)) from exc
    if not valid_ip:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="IPv4 address is required",
        )

    relay = await get_host_by_id(body.relay_host_id)
    if relay is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="Relay host not found",
        )

    try:
        mac = await lookup_mac_via_relay(relay, valid_ip)
    except Exception as exc:
        raise_for_ssh_error(exc, f"MAC lookup via {relay.name}")

    return WolMacLookupOut(ip_address=valid_ip, mac_address=mac)


@router.post("/{device_id}/wake", response_model=WolWakeOut)
async def wake_device(
    device_id: int,
    username: str = Depends(require_auth),
) -> WolWakeOut:
    """Send a Wake-on-LAN magic packet for the configured device via its relay host."""
    row = await _fetch_device_row(device_id)
    relay_host_id = row["relay_host_id"]
    if relay_host_id is None:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="No relay host configured for this WoL device",
        )

    relay = await get_host_by_id(int(relay_host_id))
    if relay is None:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Configured relay host no longer exists",
        )

    mac = str(row["mac_address"])
    broadcast = str(row["broadcast"])
    port = int(row["port"])
    name = str(row["name"])

    try:
        await send_wol_via_relay(relay, mac, broadcast, port)
    except Exception as exc:
        raise_for_ssh_error(exc, f"Wake-on-LAN relay via {relay.name}")

    woke_at = utc_now_iso()
    async with get_db() as db:
        await db.execute(
            "UPDATE wol_devices SET last_wake_at = ? WHERE id = ?",
            (woke_at, device_id),
        )
        await db.commit()

    await record_audit(
        username,
        "wol.wake",
        name,
        f"mac={mac} relay={relay.name} broadcast={broadcast}:{port}",
    )
    return WolWakeOut(
        ok=True,
        device_id=device_id,
        name=name,
        mac_address=mac,
        relay_host_id=relay.id,
        last_wake_at=woke_at,
    )


@router.post("/{device_id}/probe", response_model=WolProbeOut)
async def probe_wol_device(device_id: int) -> WolProbeOut:
    """Check whether a WoL device appears online via SSH TCP port or ICMP relay ping."""
    row = await _fetch_device_row(device_id)
    host_hostname = row["host_hostname"]
    host_port = row["host_port"]
    ip_address = str(row["ip_address"] or "").strip()
    relay_host_id = row["relay_host_id"]

    if host_hostname:
        online = await probe_tcp_port(str(host_hostname), int(host_port or 22))
        return WolProbeOut(device_id=device_id, online=online, method="tcp")

    if ip_address and relay_host_id is not None:
        relay = await get_host_by_id(int(relay_host_id))
        if relay is not None:
            try:
                online = await probe_icmp_via_relay(relay, ip_address)
                return WolProbeOut(device_id=device_id, online=online, method="icmp")
            except Exception as exc:
                raise_for_ssh_error(exc, f"Ping check via {relay.name}")

    if ip_address:
        online = await probe_tcp_port(ip_address, 22)
        return WolProbeOut(device_id=device_id, online=online, method="tcp")

    return WolProbeOut(device_id=device_id, online=False, method="none")
