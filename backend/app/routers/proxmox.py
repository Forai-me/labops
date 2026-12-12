"""Proxmox VE (QEMU VM & LXC container) listing and lifecycle control over SSH."""

import json
from typing import Literal

from fastapi import APIRouter, Depends, HTTPException, Path, status
from pydantic import BaseModel

from app.auth import require_auth
from app.db import record_audit
from app.deps import get_host_or_404, raise_for_ssh_error
from app.ssh_service import HostConfig, ssh_pool

router = APIRouter(
    prefix="/api/proxmox",
    tags=["proxmox"],
    dependencies=[Depends(require_auth)],
)

ProxmoxGuestType = Literal["qemu", "lxc"]
ProxmoxAction = Literal["start", "shutdown", "stop", "reboot"]

_MARKER_PVESH_QEMU = "===PVESH_QEMU==="
_MARKER_PVESH_LXC = "===PVESH_LXC==="
_MARKER_QM_LIST = "===QM_LIST==="
_MARKER_PCT_LIST = "===PCT_LIST==="
_MARKER_NO_PROXMOX = "===NO_PROXMOX==="


class ProxmoxGuestOut(BaseModel):
    vmid: int
    name: str
    type: ProxmoxGuestType
    status: str
    cpus: int | None = None
    cpu_pct: float | None = None
    mem_used_mb: int | None = None
    mem_max_mb: int | None = None
    disk_used_gb: float | None = None
    disk_max_gb: float | None = None
    uptime_seconds: int | None = None
    template: bool = False


def build_list_guests_script(is_root: bool) -> str:
    """Build a single SSH script preferring pvesh JSON with fallback to qm/pct list."""
    p = "" if is_root else "sudo -n "
    return (
        "if command -v pvesh >/dev/null 2>&1; then\n"
        f"  q_json=$({p}pvesh get /nodes/localhost/qemu --output-format json 2>/dev/null)\n"
        "  q_rc=$?\n"
        f"  l_json=$({p}pvesh get /nodes/localhost/lxc --output-format json 2>/dev/null)\n"
        "  l_rc=$?\n"
        "  if [ $q_rc -eq 0 ] || [ $l_rc -eq 0 ]; then\n"
        f"    echo '{_MARKER_PVESH_QEMU}'\n"
        '    printf \'%s\\n\' "${q_json:-[]}"\n'
        f"    echo '{_MARKER_PVESH_LXC}'\n"
        '    printf \'%s\\n\' "${l_json:-[]}"\n'
        "    exit 0\n"
        "  fi\n"
        "fi\n"
        "if ! command -v qm >/dev/null 2>&1 && ! command -v pct >/dev/null 2>&1; then\n"
        f"  echo '{_MARKER_NO_PROXMOX}'\n"
        "  exit 127\n"
        "fi\n"
        f"echo '{_MARKER_QM_LIST}'\n"
        f"command -v qm >/dev/null 2>&1 && {p}qm list 2>&1 || true\n"
        f"echo '{_MARKER_PCT_LIST}'\n"
        f"command -v pct >/dev/null 2>&1 && {p}pct list 2>&1 || true\n"
    )


def _to_int(value: object) -> int | None:
    if value is None or isinstance(value, bool):
        return None
    try:
        return int(value)
    except (TypeError, ValueError):
        return None


def _to_float(value: object) -> float | None:
    if value is None or isinstance(value, bool):
        return None
    try:
        return float(value)
    except (TypeError, ValueError):
        return None


def _parse_pvesh_items(raw_json: str, guest_type: ProxmoxGuestType) -> list[ProxmoxGuestOut]:
    text = raw_json.strip()
    if not text:
        return []
    try:
        data = json.loads(text)
    except json.JSONDecodeError:
        return []
    if not isinstance(data, list):
        return []

    guests: list[ProxmoxGuestOut] = []
    for item in data:
        if not isinstance(item, dict):
            continue
        vmid = _to_int(item.get("vmid"))
        if vmid is None:
            continue

        cpu_frac = _to_float(item.get("cpu"))
        cpu_pct = round(cpu_frac * 100.0, 1) if cpu_frac is not None else None

        mem_bytes = _to_int(item.get("mem"))
        maxmem_bytes = _to_int(item.get("maxmem"))
        mem_used_mb = round(mem_bytes / (1024 * 1024)) if mem_bytes is not None else None
        mem_max_mb = round(maxmem_bytes / (1024 * 1024)) if maxmem_bytes is not None else None

        disk_bytes = _to_int(item.get("disk"))
        maxdisk_bytes = _to_int(item.get("maxdisk"))
        disk_used_gb = round(disk_bytes / (1024**3), 1) if disk_bytes else None
        disk_max_gb = round(maxdisk_bytes / (1024**3), 1) if maxdisk_bytes else None

        guests.append(
            ProxmoxGuestOut(
                vmid=vmid,
                name=str(item.get("name") or f"{guest_type}-{vmid}"),
                type=guest_type,
                status=str(item.get("status") or "unknown").lower(),
                cpus=_to_int(item.get("cpus")),
                cpu_pct=cpu_pct,
                mem_used_mb=mem_used_mb,
                mem_max_mb=mem_max_mb,
                disk_used_gb=disk_used_gb,
                disk_max_gb=disk_max_gb,
                uptime_seconds=_to_int(item.get("uptime")),
                template=bool(item.get("template")),
            )
        )
    return guests


def parse_qm_list(raw: str) -> list[ProxmoxGuestOut]:
    """Parse tabular output from `qm list`."""
    guests: list[ProxmoxGuestOut] = []
    for line in raw.splitlines():
        parts = line.split()
        if len(parts) < 3 or not parts[0].isdigit():
            continue
        vmid = int(parts[0])
        name = parts[1]
        guest_status = parts[2].lower()
        mem_max_mb = _to_int(parts[3]) if len(parts) > 3 else None
        disk_max_gb = _to_float(parts[4]) if len(parts) > 4 else None
        guests.append(
            ProxmoxGuestOut(
                vmid=vmid,
                name=name,
                type="qemu",
                status=guest_status,
                mem_max_mb=mem_max_mb,
                disk_max_gb=round(disk_max_gb, 1) if disk_max_gb is not None else None,
            )
        )
    return guests


def parse_pct_list(raw: str) -> list[ProxmoxGuestOut]:
    """Parse tabular output from `pct list` (with optional Lock column)."""
    guests: list[ProxmoxGuestOut] = []
    for line in raw.splitlines():
        parts = line.split()
        if len(parts) < 3 or not parts[0].isdigit():
            continue
        vmid = int(parts[0])
        guest_status = parts[1].lower()
        name = parts[2] if len(parts) == 3 else parts[-1]
        guests.append(
            ProxmoxGuestOut(
                vmid=vmid,
                name=name,
                type="lxc",
                status=guest_status,
            )
        )
    return guests


def parse_proxmox_guests_output(raw: str) -> list[ProxmoxGuestOut]:
    """Parse combined output from `build_list_guests_script` into sorted guest models."""
    sections: dict[str, list[str]] = {}
    current_marker: str | None = None
    all_markers = {
        _MARKER_PVESH_QEMU,
        _MARKER_PVESH_LXC,
        _MARKER_QM_LIST,
        _MARKER_PCT_LIST,
        _MARKER_NO_PROXMOX,
    }

    for line in raw.splitlines():
        stripped = line.strip()
        if stripped in all_markers:
            current_marker = stripped
            sections[current_marker] = []
        elif current_marker is not None:
            sections[current_marker].append(line)

    guests: list[ProxmoxGuestOut] = []
    if _MARKER_PVESH_QEMU in sections or _MARKER_PVESH_LXC in sections:
        guests.extend(
            _parse_pvesh_items("\n".join(sections.get(_MARKER_PVESH_QEMU, [])), "qemu")
        )
        guests.extend(
            _parse_pvesh_items("\n".join(sections.get(_MARKER_PVESH_LXC, [])), "lxc")
        )
    else:
        guests.extend(parse_qm_list("\n".join(sections.get(_MARKER_QM_LIST, []))))
        guests.extend(parse_pct_list("\n".join(sections.get(_MARKER_PCT_LIST, []))))

    guests.sort(key=lambda g: g.vmid)
    return guests


def _proxmox_error_http(output: str, fallback: str) -> HTTPException:
    detail = output.strip() or fallback
    lower = detail.lower()
    if any(
        needle in lower
        for needle in (
            "permission denied",
            "access denied",
            "not permitted",
            "a password is required",
            "authentication failure",
        )
    ):
        return HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail=detail)
    if any(
        needle in lower
        for needle in ("does not exist", "no such", "not found", "configuration file")
    ):
        return HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=detail)
    if any(needle in lower for needle in ("already running", "not running", "is locked")):
        return HTTPException(status_code=status.HTTP_409_CONFLICT, detail=detail)
    return HTTPException(status_code=status.HTTP_502_BAD_GATEWAY, detail=detail)


@router.get("/{host_id}/guests", response_model=list[ProxmoxGuestOut])
async def list_proxmox_guests(
    host: HostConfig = Depends(get_host_or_404),
) -> list[ProxmoxGuestOut]:
    """List QEMU virtual machines and LXC containers on a Proxmox VE host."""
    script = build_list_guests_script(host.username == "root")
    try:
        async with ssh_pool.lease(host) as conn:
            res = await conn.run(script, check=False, timeout=15)
            stdout = res.stdout if isinstance(res.stdout, str) else ""
            stderr = res.stderr if isinstance(res.stderr, str) else ""
            if _MARKER_NO_PROXMOX in stdout or res.exit_status == 127:
                raise HTTPException(
                    status_code=status.HTTP_400_BAD_REQUEST,
                    detail="Proxmox tools (pvesh/qm/pct) are not available on this host",
                )
            if res.exit_status != 0 and not stdout.strip():
                raise _proxmox_error_http(stderr, "Failed to query Proxmox guests")
            guests = parse_proxmox_guests_output(stdout)
            if not guests and (
                "a password is required" in stdout.lower()
                or "permission denied" in stdout.lower()
                or "a password is required" in stderr.lower()
                or "permission denied" in stderr.lower()
            ):
                raise _proxmox_error_http(
                    stderr or stdout, "Insufficient privileges to query Proxmox guests"
                )
            return guests
    except Exception as exc:
        raise_for_ssh_error(exc, "query Proxmox guests")


@router.post("/{host_id}/guests/{guest_type}/{vmid}/{action}")
async def proxmox_guest_action(
    guest_type: ProxmoxGuestType,
    vmid: int = Path(..., ge=100, le=999_999_999),
    action: ProxmoxAction = ...,
    host: HostConfig = Depends(get_host_or_404),
    username: str = Depends(require_auth),
) -> dict[str, object]:
    """Execute start, shutdown, stop, or reboot on a Proxmox VM or LXC container."""
    tool = "qm" if guest_type == "qemu" else "pct"
    prefix = "" if host.username == "root" else "sudo -n "
    cmd = f"{prefix}{tool} {action} {vmid}"
    try:
        async with ssh_pool.lease(host) as conn:
            res = await conn.run(cmd, check=False, timeout=30)
            stdout = res.stdout if isinstance(res.stdout, str) else ""
            stderr = res.stderr if isinstance(res.stderr, str) else ""
            if res.exit_status != 0:
                raise _proxmox_error_http(
                    stderr or stdout, f"Failed to {action} {guest_type} {vmid}"
                )
    except Exception as exc:
        raise_for_ssh_error(exc, f"{action} Proxmox {guest_type}/{vmid}")

    await record_audit(username, f"proxmox.{action}", f"{host.name}:{guest_type}/{vmid}")
    return {"ok": True, "type": guest_type, "vmid": vmid, "action": action}
