"""Docker container listing, lifecycle actions, Compose stacks, and logs over SSH."""

import asyncio
import contextlib
import json
import re
import shlex
import urllib.parse
from collections.abc import AsyncIterator
from typing import Literal

from fastapi import APIRouter, Depends, HTTPException, Query, status
from fastapi.responses import StreamingResponse
from pydantic import BaseModel, Field

from app.auth import require_auth
from app.db import record_audit
from app.deps import get_host_or_404, raise_for_ssh_error
from app.file_service import normalize_posix_path
from app.ssh_service import HostConfig, ssh_pool

router = APIRouter(
    prefix="/api/docker",
    tags=["docker"],
    dependencies=[Depends(require_auth)],
)

_CONTAINER_ID_RE = re.compile(r"^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$")
_LABEL_KEY_RE = re.compile(r"^[a-zA-Z0-9._/-]+$")

_MARKER_PS = "===DOCKER_PS==="
_MARKER_COMPOSE_LS = "===DOCKER_COMPOSE_LS==="

ComposeAction = Literal["pull_up", "up", "restart", "down"]


class ContainerOut(BaseModel):
    id: str
    name: str
    image: str
    status: str
    state: str
    ports: str
    compose_project: str = ""
    compose_config_files: str = ""
    compose_working_dir: str = ""
    ui_url: str = ""


class ComposeStackOut(BaseModel):
    project: str
    status: str
    config_files: list[str]
    working_dir: str
    services_total: int
    services_running: int
    containers: list[str]


class ComposeActionRequest(BaseModel):
    project: str = Field(..., min_length=1, max_length=128)
    config_file: str = Field(default="", max_length=1024)
    config_files: list[str] = Field(default_factory=list, max_length=16)
    action: ComposeAction


def parse_docker_labels(raw: str | None) -> dict[str, str]:
    """Parse Docker's comma-separated `Labels` string from `docker ps --format '{{json .}}'`."""
    if not raw:
        return {}
    labels: dict[str, str] = {}
    last_key: str | None = None
    for segment in raw.split(","):
        if "=" in segment:
            key, val = segment.split("=", 1)
            key_s = key.strip()
            if key_s and _LABEL_KEY_RE.match(key_s):
                labels[key_s] = val.strip()
                last_key = key_s
                continue
        if last_key is not None:
            labels[last_key] = f"{labels[last_key]},{segment}"
    return labels


def sanitize_ui_url(raw_url: str | None) -> str:
    """Allow only absolute http/https URLs for container Open UI links."""
    if not raw_url:
        return ""
    candidate = raw_url.strip()
    if not candidate or any(ord(ch) < 32 or ord(ch) == 127 for ch in candidate):
        return ""
    parsed = urllib.parse.urlparse(candidate)
    if parsed.scheme.lower() not in ("http", "https") or not parsed.netloc:
        return ""
    return candidate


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

        labels_raw = item.get("Labels")
        labels = parse_docker_labels(str(labels_raw) if isinstance(labels_raw, str) else None)
        ui_url = sanitize_ui_url(labels.get("labops.url") or labels.get("homepage.href"))

        containers.append(
            ContainerOut(
                id=str(item.get("ID") or ""),
                name=str(item.get("Names") or ""),
                image=str(item.get("Image") or ""),
                status=str(item.get("Status") or ""),
                state=str(item.get("State") or ""),
                ports=str(item.get("Ports") or ""),
                compose_project=labels.get("com.docker.compose.project", ""),
                compose_config_files=labels.get("com.docker.compose.project.config_files", ""),
                compose_working_dir=labels.get("com.docker.compose.project.working_dir", ""),
                ui_url=ui_url,
            )
        )
    return containers


def _split_config_files(raw: str) -> list[str]:
    files: list[str] = []
    for part in raw.split(","):
        cleaned = part.strip()
        if cleaned and cleaned not in files:
            files.append(cleaned)
    return files


def build_compose_stacks(
    containers: list[ContainerOut],
    compose_ls_raw: str = "",
) -> list[ComposeStackOut]:
    """Combine `docker ps` compose labels with `docker compose ls --format json` output."""
    by_project: dict[str, dict[str, object]] = {}

    for c in containers:
        proj = c.compose_project.strip()
        if not proj:
            continue
        entry = by_project.setdefault(
            proj,
            {
                "config_files": [],
                "working_dir": "",
                "containers": [],
                "running": 0,
                "total": 0,
                "ls_status": "",
            },
        )
        cfg_list: list[str] = entry["config_files"]  # type: ignore[assignment]
        for cf in _split_config_files(c.compose_config_files):
            if cf not in cfg_list:
                cfg_list.append(cf)
        if not entry["working_dir"] and c.compose_working_dir:
            entry["working_dir"] = c.compose_working_dir
        c_list: list[str] = entry["containers"]  # type: ignore[assignment]
        if c.name and c.name not in c_list:
            c_list.append(c.name)
        entry["total"] = int(entry["total"]) + 1  # type: ignore[arg-type]
        if c.state.lower() == "running":
            entry["running"] = int(entry["running"]) + 1  # type: ignore[arg-type]

    text = compose_ls_raw.strip()
    if text:
        try:
            ls_items = json.loads(text)
        except json.JSONDecodeError:
            ls_items = []
        if isinstance(ls_items, list):
            for item in ls_items:
                if not isinstance(item, dict):
                    continue
                proj = str(item.get("Name") or "").strip()
                if not proj:
                    continue
                entry = by_project.setdefault(
                    proj,
                    {
                        "config_files": [],
                        "working_dir": "",
                        "containers": [],
                        "running": 0,
                        "total": 0,
                        "ls_status": "",
                    },
                )
                cfg_list = entry["config_files"]  # type: ignore[assignment]
                for cf in _split_config_files(str(item.get("ConfigFiles") or "")):
                    if cf not in cfg_list:
                        cfg_list.append(cf)
                if not entry["working_dir"] and cfg_list:
                    first = cfg_list[0]
                    if "/" in first:
                        entry["working_dir"] = first.rsplit("/", 1)[0] or "/"
                if item.get("Status"):
                    entry["ls_status"] = str(item["Status"])

    stacks: list[ComposeStackOut] = []
    for proj in sorted(by_project.keys(), key=str.lower):
        entry = by_project[proj]
        total = int(entry["total"])  # type: ignore[arg-type]
        running = int(entry["running"])  # type: ignore[arg-type]
        ls_status = str(entry["ls_status"])
        if ls_status:
            stack_status = ls_status
        elif running == total and total > 0:
            stack_status = f"running({running})"
        elif running > 0:
            stack_status = f"running({running}), stopped({total - running})"
        else:
            stack_status = f"stopped({total})"

        stacks.append(
            ComposeStackOut(
                project=proj,
                status=stack_status,
                config_files=list(entry["config_files"]),  # type: ignore[arg-type]
                working_dir=str(entry["working_dir"]),
                services_total=total,
                services_running=running,
                containers=sorted(entry["containers"]),  # type: ignore[arg-type]
            )
        )
    return stacks


def _validate_container_ref(container_ref: str) -> str:
    if not _CONTAINER_ID_RE.match(container_ref):
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Invalid container ID or name",
        )
    return container_ref


def _validate_compose_config_file(config_file: str) -> str:
    cleaned = config_file.strip()
    if not cleaned or any(ord(ch) < 32 or ord(ch) == 127 for ch in cleaned):
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Invalid Compose file path",
        )
    norm = normalize_posix_path(cleaned)
    lower = norm.lower()
    if not (lower.endswith(".yml") or lower.endswith(".yaml")):
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Compose config file must end with .yml or .yaml",
        )
    return norm


def build_compose_action_command(
    project: str, config_files: str | list[str], action: ComposeAction
) -> str:
    """Build a POSIX-safe `docker compose` shell command supporting single or multi-file stacks."""
    q_proj = shlex.quote(project)
    files = [config_files] if isinstance(config_files, str) else list(config_files)
    file_flags = " ".join(f"-f {shlex.quote(f)}" for f in files)
    base = f"docker compose -p {q_proj} {file_flags}"
    if action == "pull_up":
        return f"{base} pull && {base} up -d"
    if action == "up":
        return f"{base} up -d"
    if action == "restart":
        return f"{base} restart"
    return f"{base} down"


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


@router.get("/{host_id}/stacks", response_model=list[ComposeStackOut])
async def list_compose_stacks(
    host: HostConfig = Depends(get_host_or_404),
) -> list[ComposeStackOut]:
    """Discover Docker Compose stacks on the target host from container labels and compose ls."""
    script = (
        f"echo '{_MARKER_PS}'\n"
        "docker ps -a --format '{{json .}}'\n"
        "ps_rc=$?\n"
        f"echo '{_MARKER_COMPOSE_LS}'\n"
        "docker compose ls --all --format json 2>/dev/null || echo '[]'\n"
        "exit $ps_rc\n"
    )
    try:
        async with ssh_pool.lease(host) as conn:
            res = await conn.run(script, check=False, timeout=15)
            stdout = res.stdout if isinstance(res.stdout, str) else ""
            stderr = res.stderr if isinstance(res.stderr, str) else ""
            if res.exit_status != 0:
                raise _docker_error_http(stderr or stdout, "Failed to query Docker Compose stacks")

            ps_lines: list[str] = []
            ls_lines: list[str] = []
            section: str | None = None
            for line in stdout.splitlines():
                stripped = line.strip()
                if stripped == _MARKER_PS:
                    section = _MARKER_PS
                elif stripped == _MARKER_COMPOSE_LS:
                    section = _MARKER_COMPOSE_LS
                elif section == _MARKER_PS:
                    ps_lines.append(line)
                elif section == _MARKER_COMPOSE_LS:
                    ls_lines.append(line)

            containers = parse_docker_ps_json("\n".join(ps_lines))
            return build_compose_stacks(containers, "\n".join(ls_lines))
    except Exception as exc:
        raise_for_ssh_error(exc, "list Docker Compose stacks")


@router.post("/{host_id}/stacks/action")
async def compose_stack_action(
    payload: ComposeActionRequest,
    host: HostConfig = Depends(get_host_or_404),
    username: str = Depends(require_auth),
) -> StreamingResponse:
    """Execute a Docker Compose stack action and stream stdout/stderr live."""
    safe_project = _validate_container_ref(payload.project.strip())
    raw_files = payload.config_files or ([payload.config_file] if payload.config_file else [])
    if not raw_files:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="At least one Compose config file is required",
        )
    safe_configs = [_validate_compose_config_file(cf) for cf in raw_files]
    cmd = build_compose_action_command(safe_project, safe_configs, payload.action)

    await record_audit(
        username,
        f"docker.compose.{payload.action}",
        f"{host.name}:{safe_project}",
        ",".join(safe_configs),
    )

    async def stream_output() -> AsyncIterator[str]:
        yield f"$ {cmd}\n\n"
        try:
            async with ssh_pool.lease(host) as conn:
                process = await conn.create_process(f"{cmd} 2>&1", encoding=None)
                try:
                    while True:
                        chunk = await asyncio.wait_for(process.stdout.read(4096), timeout=300.0)
                        if not chunk:
                            break
                        yield chunk.decode("utf-8", errors="replace")
                    await asyncio.wait_for(process.wait_closed(), timeout=10.0)
                    rc = process.exit_status
                    if rc == 0:
                        yield "\n[LabOps] Done (exit 0)\n"
                    else:
                        yield f"\n[LabOps] Command failed (exit {rc})\n"
                finally:
                    with contextlib.suppress(Exception):
                        process.close()
        except TimeoutError:
            yield "\n[LabOps] Error: command timed out\n"
        except Exception as exc:
            yield f"\n[LabOps] Error: {exc}\n"

    return StreamingResponse(
        stream_output(),
        media_type="text/plain; charset=utf-8",
        headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"},
    )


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
