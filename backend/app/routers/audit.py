"""Audit log viewer endpoint."""

from fastapi import APIRouter, Depends, Query
from pydantic import BaseModel

from app.auth import require_auth
from app.db import get_db

router = APIRouter(prefix="/api/audit", tags=["audit"], dependencies=[Depends(require_auth)])


class AuditEntryOut(BaseModel):
    id: int
    username: str
    action: str
    target: str
    detail: str
    created_at: str


@router.get("", response_model=list[AuditEntryOut])
async def list_audit_logs(limit: int = Query(default=100, ge=1, le=500)) -> list[AuditEntryOut]:
    """Return recent audit log entries ordered newest first."""
    async with get_db() as db:
        cursor = await db.execute(
            "SELECT id, username, action, target, detail, created_at "
            "FROM audit_logs ORDER BY id DESC LIMIT ?",
            (limit,),
        )
        rows = await cursor.fetchall()
        return [AuditEntryOut(**dict(row)) for row in rows]
