"""Read-only API token management for external widgets (e.g. Homepage /api/summary)."""

from fastapi import APIRouter, Depends, HTTPException, status
from pydantic import BaseModel, Field

from app.auth import SUMMARY_TOKEN_SCOPE, generate_api_token, require_auth
from app.db import get_db, record_audit, utc_now_iso

router = APIRouter(
    prefix="/api/tokens",
    tags=["tokens"],
    dependencies=[Depends(require_auth)],
)


class ApiTokenCreateIn(BaseModel):
    name: str = Field(..., min_length=1, max_length=64)


class ApiTokenOut(BaseModel):
    id: int
    name: str
    token_prefix: str
    scope: str
    created_at: str
    last_used_at: str | None = None


class ApiTokenCreatedOut(ApiTokenOut):
    token: str


@router.get("", response_model=list[ApiTokenOut])
async def list_tokens() -> list[ApiTokenOut]:
    """List configured read-only API tokens (never exposing token hashes or secrets)."""
    async with get_db() as db:
        cursor = await db.execute(
            "SELECT id, name, token_prefix, scope, created_at, last_used_at "
            "FROM api_tokens ORDER BY id DESC"
        )
        rows = await cursor.fetchall()
        return [ApiTokenOut(**dict(row)) for row in rows]


@router.post("", response_model=ApiTokenCreatedOut, status_code=status.HTTP_201_CREATED)
async def create_token(
    payload: ApiTokenCreateIn,
    username: str = Depends(require_auth),
) -> ApiTokenCreatedOut:
    """Create a read-only `summary:read` API token and return its plaintext value once."""
    clean_name = payload.name.strip()
    if not clean_name:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Token name is required",
        )

    raw_token, prefix, digest = generate_api_token()
    created_at = utc_now_iso()

    async with get_db() as db:
        cursor = await db.execute(
            "INSERT INTO api_tokens (name, token_prefix, token_hash, scope, created_at) "
            "VALUES (?, ?, ?, ?, ?)",
            (clean_name, prefix, digest, SUMMARY_TOKEN_SCOPE, created_at),
        )
        token_id = int(cursor.lastrowid)
        await db.commit()

    await record_audit(username, "token.create", clean_name, f"scope={SUMMARY_TOKEN_SCOPE}")
    return ApiTokenCreatedOut(
        id=token_id,
        name=clean_name,
        token_prefix=prefix,
        scope=SUMMARY_TOKEN_SCOPE,
        created_at=created_at,
        last_used_at=None,
        token=raw_token,
    )


@router.delete("/{token_id}")
async def revoke_token(
    token_id: int,
    username: str = Depends(require_auth),
) -> dict[str, object]:
    """Revoke and delete an API token by ID."""
    async with get_db() as db:
        cursor = await db.execute("SELECT name FROM api_tokens WHERE id = ?", (token_id,))
        row = await cursor.fetchone()
        if row is None:
            raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Token not found")
        name = str(row["name"])
        await db.execute("DELETE FROM api_tokens WHERE id = ?", (token_id,))
        await db.commit()

    await record_audit(username, "token.revoke", name, f"id={token_id}")
    return {"ok": True, "id": token_id}
