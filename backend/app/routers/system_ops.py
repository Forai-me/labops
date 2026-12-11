"""Systemd services, journalctl logs, and cron job viewer over SSH."""

import re
from typing import Literal

from fastapi import APIRouter, Depends, HTTPException, Query, status
from pydantic import BaseModel

from app.auth import require_auth
from app.db import record_audit
from app.deps import get_host_or_404, raise_for_ssh_error
from app.ssh_service import HostConfig, ssh_pool

router = APIRouter(
    prefix="/api/system",
    tags=["system"],
    dependencies=[Depends(require_auth)],
)

_UNIT_RE = re.compile(r"^[a-zA-Z0-9][a-zA-Z0-9_.@-]{0,127}$")
CRITICAL_STOP_UNITS = frozenset({"ssh", "ssh.service", "sshd", "sshd.service"})


class SystemdServiceOut(BaseModel):
    unit: str
    load: str
    active: str
    sub: str
    description: str


def parse_systemctl_units(raw: str) -> list[SystemdServiceOut]:
    """Parse `systemctl list-units --type=service --all --no-pager --no-legend --plain`."""
    services: list[SystemdServiceOut] = []
    for line in raw.splitlines():
        parts = line.split(None, 4)
        if len(parts) < 4:
            continue
        services.append(
            SystemdServiceOut(
                unit=parts[0],
                load=parts[1],
                active=parts[2],
                sub=parts[3],
                description=parts[4] if len(parts) > 4 else "",
            )
        )
    return services


def _validate_unit(unit: str) -> str:
    if not _UNIT_RE.match(unit):
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Invalid systemd unit name",
        )
    return unit


def _systemctl_error_http(output: str, fallback: str) -> HTTPException:
    detail = output.strip() or fallback
    lower = detail.lower()
    if any(
        needle in lower
        for needle in (
            "permission denied",
            "access denied",
            "not permitted",
            "interactive authentication required",
            "a password is required",
        )
    ):
        return HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail=detail)
    if any(needle in lower for needle in ("not found", "not loaded", "could not be found")):
        return HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=detail)
    return HTTPException(status_code=status.HTTP_502_BAD_GATEWAY, detail=detail)


@router.get("/{host_id}/services", response_model=list[SystemdServiceOut])
async def list_services(
    host: HostConfig = Depends(get_host_or_404),
) -> list[SystemdServiceOut]:
    """List systemd services on the target host."""
    try:
        async with ssh_pool.lease(host) as conn:
            res = await conn.run(
                "systemctl list-units --type=service --all --no-pager --no-legend --plain",
                check=False,
                timeout=10,
            )
            stdout = res.stdout if isinstance(res.stdout, str) else ""
            if res.exit_status != 0 and not stdout.strip():
                err = res.stderr if isinstance(res.stderr, str) else "systemctl failed"
                raise _systemctl_error_http(err, "systemctl failed")
            return parse_systemctl_units(stdout)
    except Exception as exc:
        raise_for_ssh_error(exc, "list services")


@router.post("/{host_id}/services/{unit}/{action}")
async def service_action(
    unit: str,
    action: Literal["start", "stop", "restart"],
    host: HostConfig = Depends(get_host_or_404),
    username: str = Depends(require_auth),
) -> dict[str, object]:
    """Start, stop, or restart a systemd service on the target host."""
    safe_unit = _validate_unit(unit)
    if action == "stop" and safe_unit.lower() in CRITICAL_STOP_UNITS:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail=f"Stopping critical service '{safe_unit}' is blocked",
        )

    cmd = (
        f"systemctl {action} -- {safe_unit}"
        if host.username == "root"
        else f"sudo -n systemctl {action} -- {safe_unit}"
    )
    try:
        async with ssh_pool.lease(host) as conn:
            res = await conn.run(cmd, check=False, timeout=20)
            if res.exit_status != 0:
                err = res.stderr if isinstance(res.stderr, str) else "systemctl action failed"
                raise _systemctl_error_http(err, f"Failed to {action} {safe_unit}")
    except Exception as exc:
        raise_for_ssh_error(exc, f"{action} service '{safe_unit}'")

    await record_audit(username, f"systemd.{action}", f"{host.name}:{safe_unit}")
    return {"ok": True, "unit": safe_unit, "action": action}


@router.get("/{host_id}/services/{unit}/logs")
async def service_logs(
    unit: str,
    lines: int = Query(default=100, ge=1, le=500),
    host: HostConfig = Depends(get_host_or_404),
) -> dict[str, str]:
    """Fetch recent journalctl logs for a systemd unit."""
    safe_unit = _validate_unit(unit)
    try:
        async with ssh_pool.lease(host) as conn:
            res = await conn.run(
                f"journalctl --unit={safe_unit} -n {lines} --no-pager 2>&1",
                check=False,
                timeout=15,
            )
            stdout = res.stdout if isinstance(res.stdout, str) else ""
            if res.exit_status != 0:
                err = res.stderr if isinstance(res.stderr, str) else ""
                raise _systemctl_error_http(
                    stdout or err, f"Failed to fetch logs for {safe_unit}"
                )
            return {"unit": safe_unit, "logs": stdout}
    except Exception as exc:
        raise_for_ssh_error(exc, f"fetch logs for '{safe_unit}'")


@router.get("/{host_id}/cron")
async def read_cron(host: HostConfig = Depends(get_host_or_404)) -> dict[str, str]:
    """Read user, root (read-only), and system cron definitions on the target host."""
    script = (
        "echo '=== User Crontab ==='; "
        "crontab -l 2>/dev/null || echo '(none)'; "
        "echo ''; echo '=== Root Crontab ==='; "
        'if [ "$(id -u)" = "0" ]; then '
        "crontab -l 2>/dev/null || echo '(none)'; "
        "elif sudo -n crontab -u root -l 2>/dev/null; then "
        "true; "
        "else "
        "echo '(unavailable without root/sudo read access)'; "
        "fi; "
        "echo ''; echo '=== /etc/crontab & /etc/cron.d ==='; "
        "head -n 200 /etc/crontab /etc/cron.d/* 2>/dev/null || echo '(none)'"
    )
    try:
        async with ssh_pool.lease(host) as conn:
            res = await conn.run(script, check=False, timeout=10)
            stdout = res.stdout if isinstance(res.stdout, str) else ""
            return {"content": stdout}
    except Exception as exc:
        raise_for_ssh_error(exc, "read cron jobs")
