"""Raspberry Pi 5 GPIO pinout, persistent notes, and read-only live state API."""

from fastapi import APIRouter, Depends, HTTPException, status
from pydantic import BaseModel, Field

from app.auth import require_auth
from app.db import get_db, record_audit, utc_now_iso
from app.deps import get_host_or_404
from app.gpio_service import RPI5_HEADER_PINS, parse_pinctrl_output
from app.ssh_service import HostConfig, ssh_pool

router = APIRouter(prefix="/api/gpio", tags=["gpio"], dependencies=[Depends(require_auth)])


class PinNoteUpdate(BaseModel):
    label: str = Field(default="", max_length=64)
    note: str = Field(default="", max_length=500)


class PinOut(BaseModel):
    pin: int
    name: str
    bcm: int | None
    category: str
    alt_functions: str
    label: str
    note: str


@router.get("/{host_id}/pins", response_model=list[PinOut])
async def list_pins(host: HostConfig = Depends(get_host_or_404)) -> list[PinOut]:
    """Return all 40 header pins merged with host-scoped user notes from SQLite."""
    async with get_db() as db:
        cursor = await db.execute(
            "SELECT pin_number, label, note FROM gpio_notes WHERE host_id = ?",
            (host.id,),
        )
        rows = await cursor.fetchall()
        notes_map = {row["pin_number"]: (row["label"], row["note"]) for row in rows}

    result: list[PinOut] = []
    for p in RPI5_HEADER_PINS:
        label, note = notes_map.get(p.pin, ("", ""))
        result.append(
            PinOut(
                pin=p.pin,
                name=p.name,
                bcm=p.bcm,
                category=p.category,
                alt_functions=p.alt_functions,
                label=label,
                note=note,
            )
        )
    return result


@router.put("/{host_id}/pins/{pin_number}", response_model=PinOut)
async def update_pin_note(
    pin_number: int,
    body: PinNoteUpdate,
    host: HostConfig = Depends(get_host_or_404),
    username: str = Depends(require_auth),
) -> PinOut:
    """Save or update custom label and note for a physical pin (1..40) on a host."""
    if pin_number < 1 or pin_number > 40:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Pin number must be between 1 and 40",
        )

    now = utc_now_iso()
    clean_label = body.label.strip()
    clean_note = body.note.strip()
    async with get_db() as db:
        await db.execute(
            "INSERT INTO gpio_notes (host_id, pin_number, label, note, updated_at) "
            "VALUES (?, ?, ?, ?, ?) "
            "ON CONFLICT(host_id, pin_number) DO UPDATE SET "
            "label = excluded.label, note = excluded.note, updated_at = excluded.updated_at",
            (host.id, pin_number, clean_label, clean_note, now),
        )
        await db.commit()

    await record_audit(username, "gpio.update", f"{host.name}:pin-{pin_number}", clean_label)
    pin_def = RPI5_HEADER_PINS[pin_number - 1]
    return PinOut(
        pin=pin_def.pin,
        name=pin_def.name,
        bcm=pin_def.bcm,
        category=pin_def.category,
        alt_functions=pin_def.alt_functions,
        label=clean_label,
        note=clean_note,
    )


@router.get("/live/{host_id}")
async def read_live_gpio(host: HostConfig = Depends(get_host_or_404)) -> dict[str, object]:
    """Safely read live GPIO states over pooled SSH using read-only `pinctrl get`."""
    try:
        async with ssh_pool.lease(host) as conn:
            res = await conn.run("pinctrl get 0-27 2>/dev/null", check=False, timeout=10)
            stdout = res.stdout if isinstance(res.stdout, str) else ""
            if res.exit_status != 0 or not stdout.strip():
                return {
                    "available": False,
                    "error": "pinctrl not available or returned no data on this host",
                    "states": {},
                }
            states = parse_pinctrl_output(stdout)
            return {
                "available": True,
                "states": {str(k): v for k, v in states.items()},
            }
    except Exception as exc:
        return {
            "available": False,
            "error": str(exc),
            "states": {},
        }
