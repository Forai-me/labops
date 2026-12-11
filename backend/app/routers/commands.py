"""Saved quick commands CRUD endpoints."""

from fastapi import APIRouter, Depends, HTTPException, status
from pydantic import BaseModel, Field

from app.auth import require_auth
from app.db import get_db, record_audit, utc_now_iso

router = APIRouter(prefix="/api/commands", tags=["commands"], dependencies=[Depends(require_auth)])


class QuickCommandCreate(BaseModel):
    label: str = Field(min_length=1, max_length=64)
    command: str = Field(min_length=1, max_length=512)
    host_filter: str = Field(default="", max_length=64)
    sort_order: int = Field(default=100, ge=0, le=10000)


class QuickCommandOut(QuickCommandCreate):
    id: int
    created_at: str


@router.get("", response_model=list[QuickCommandOut])
async def list_commands() -> list[QuickCommandOut]:
    """List saved quick commands ordered by sort_order."""
    async with get_db() as db:
        cursor = await db.execute(
            "SELECT id, label, command, host_filter, sort_order, created_at "
            "FROM quick_commands ORDER BY sort_order ASC, id ASC"
        )
        rows = await cursor.fetchall()
        return [QuickCommandOut(**dict(row)) for row in rows]


@router.post("", response_model=QuickCommandOut, status_code=status.HTTP_201_CREATED)
async def create_command(
    body: QuickCommandCreate,
    username: str = Depends(require_auth),
) -> QuickCommandOut:
    """Create a new saved quick command."""
    clean_label = body.label.strip()
    clean_filter = body.host_filter.strip()
    async with get_db() as db:
        cursor = await db.execute(
            "INSERT INTO quick_commands (label, command, host_filter, sort_order, created_at) "
            "VALUES (?, ?, ?, ?, ?)",
            (
                clean_label,
                body.command,
                clean_filter,
                body.sort_order,
                utc_now_iso(),
            ),
        )
        await db.commit()
        cmd_id = cursor.lastrowid
        row_cursor = await db.execute(
            "SELECT id, label, command, host_filter, sort_order, created_at "
            "FROM quick_commands WHERE id = ?",
            (cmd_id,),
        )
        row = await row_cursor.fetchone()
        assert row is not None
        created = QuickCommandOut(**dict(row))

    await record_audit(
        username,
        "command.create",
        created.label,
        f"filter={created.host_filter or '*'} cmd={created.command[:120]}",
    )
    return created


@router.put("/{command_id}", response_model=QuickCommandOut)
async def update_command(
    command_id: int,
    body: QuickCommandCreate,
    username: str = Depends(require_auth),
) -> QuickCommandOut:
    """Update an existing saved quick command."""
    clean_label = body.label.strip()
    clean_filter = body.host_filter.strip()
    async with get_db() as db:
        cursor = await db.execute(
            "UPDATE quick_commands "
            "SET label = ?, command = ?, host_filter = ?, sort_order = ? "
            "WHERE id = ?",
            (clean_label, body.command, clean_filter, body.sort_order, command_id),
        )
        await db.commit()
        if cursor.rowcount == 0:
            raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Command not found")
        row_cursor = await db.execute(
            "SELECT id, label, command, host_filter, sort_order, created_at "
            "FROM quick_commands WHERE id = ?",
            (command_id,),
        )
        row = await row_cursor.fetchone()
        assert row is not None
        updated = QuickCommandOut(**dict(row))

    await record_audit(
        username,
        "command.update",
        updated.label,
        f"filter={updated.host_filter or '*'} cmd={updated.command[:120]}",
    )
    return updated


@router.delete("/{command_id}")
async def delete_command(
    command_id: int,
    username: str = Depends(require_auth),
) -> dict[str, bool]:
    """Delete a saved quick command."""
    async with get_db() as db:
        row_cursor = await db.execute(
            "SELECT label, command FROM quick_commands WHERE id = ?",
            (command_id,),
        )
        existing = await row_cursor.fetchone()
        if existing is None:
            raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Command not found")
        await db.execute("DELETE FROM quick_commands WHERE id = ?", (command_id,))
        await db.commit()

    await record_audit(
        username,
        "command.delete",
        str(existing["label"]),
        str(existing["command"])[:120],
    )
    return {"ok": True}
