"""Docker container listing, lifecycle actions, and logs over SSH."""

import json
import re
from typing import Literal

from fastapi import APIRouter, Depends, HTTPException, Query, status
from pydantic import BaseModel

from app.auth import require_auth
from app.db import record_audit
from app.deps import get_host_or_404, raise_for_ssh_error
from app.ssh_service import HostConfig, ssh_pool

router = APIRouter(
    prefix="/api/docker",
    tags=["docker"],
    dependencies=[Depends(require_auth)],
)

_CONTAINER_ID_RE = re.compile(r"^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$")


class ContainerOut(BaseModel):
    id: str
    name: str
    image: str
    status: str
    state: str
    ports: str


def parse_docker_ps_json(raw: str) -> list[ContainerOut]:
    """Parse newline-delimited JSON output from `docker ps -a --format '{{json .}}'`."""
    containers: list[ContainerOut] = []
    for line in raw.splitlines():
        line = line.strip()
        if not line:
            continue
        try:
            item = json.loads(line)
        except json.JSONDecodeError:
            continue
        if not isinstance(item, dict):
            continue
        containers.append(
            ContainerOut(
                id=str(item.get("ID") or ""),
                name=str(item.get("Names") or ""),
                image=str(item.get("Image") or ""),
                status=str(item.get("Status") or ""),
                state=str(item.get("State") or ""),
                ports=str(item.get("Ports") or ""),
            )
        )
    return containers


def _validate_container_ref(container_ref: str) -> str:
    if not _CONTAINER_ID_RE.match(container_ref):
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Invalid container ID or name",
        )
    return container_ref


def _docker_error_http(output: str, fallback: str) -> HTTPException:
    detail = output.strip() or fallback
    lower = detail.lower()
    if "no such container" in lower:
        return HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=detail)
    if "permission denied" in lower or "access denied" in lower:
        return HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail=detail)
    return HTTPException(status_code=status.HTTP_502_BAD_GATEWAY, detail=detail)


@router.get("/{host_id}/containers", response_model=list[ContainerOut])
async def list_containers(
    host: HostConfig = Depends(get_host_or_404),
) -> list[ContainerOut]:
    """List all Docker containers on the target host."""
    try:
        async with ssh_pool.lease(host) as conn:
            res = await conn.run(
                "docker ps -a --format '{{json .}}'",
                check=False,
                timeout=10,
            )
            if res.exit_status != 0:
                err = res.stderr if isinstance(res.stderr, str) else "docker ps failed"
                raise _docker_error_http(err, "docker ps failed")
            stdout = res.stdout if isinstance(res.stdout, str) else ""
            return parse_docker_ps_json(stdout)
    except Exception as exc:
        raise_for_ssh_error(exc, "query Docker")


@router.post("/{host_id}/containers/{container_ref}/{action}")
async def container_action(
    container_ref: str,
    action: Literal["start", "stop", "restart"],
    host: HostConfig = Depends(get_host_or_404),
    username: str = Depends(require_auth),
) -> dict[str, object]:
    """Start, stop, or restart a Docker container on the target host."""
    safe_ref = _validate_container_ref(container_ref)
    try:
        async with ssh_pool.lease(host) as conn:
            res = await conn.run(f"docker {action} {safe_ref}", check=False, timeout=20)
            if res.exit_status != 0:
                err = res.stderr if isinstance(res.stderr, str) else "Docker action failed"
                raise _docker_error_http(err, f"Failed to {action} container")
    except Exception as exc:
        raise_for_ssh_error(exc, f"{action} container '{safe_ref}'")
    await record_audit(username, f"docker.{action}", f"{host.name}:{safe_ref}")
    return {"ok": True, "container": safe_ref, "action": action}


@router.get("/{host_id}/containers/{container_ref}/logs")
async def container_logs(
    container_ref: str,
    tail: int = Query(default=200, ge=1, le=1000),
    host: HostConfig = Depends(get_host_or_404),
) -> dict[str, str]:
    """Fetch recent logs for a Docker container."""
    safe_ref = _validate_container_ref(container_ref)
    try:
        async with ssh_pool.lease(host) as conn:
            res = await conn.run(
                f"docker logs --tail {tail} {safe_ref} 2>&1",
                check=False,
                timeout=15,
            )
            stdout = res.stdout if isinstance(res.stdout, str) else ""
            if res.exit_status != 0:
                err = res.stderr if isinstance(res.stderr, str) else ""
                raise _docker_error_http(stdout or err, "Failed to fetch container logs")
            return {"container": safe_ref, "logs": stdout}
    except Exception as exc:
        raise_for_ssh_error(exc, f"fetch logs for '{safe_ref}'")
