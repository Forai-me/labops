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
_APT_LINE_RE = re.compile(
    r"^([^/\s]+)/(\S+)\s+(\S+)\s+(\S+)\s+\[upgradable from:\s+([^\]]+)\]"
)
CRITICAL_STOP_UNITS = frozenset(
    {
        "ssh",
        "ssh.service",
        "ssh.socket",
        "sshd",
        "sshd.service",
        "sshd.socket",
        "networking.service",
        "systemd-networkd.service",
        "networkmanager.service",
    }
)

_MARKER_NO_APT = "===NO_APT==="
_MARKER_REBOOT_YES = "===REBOOT=1==="
_MARKER_APT_LIST = "===APT_LIST==="


class SystemdServiceOut(BaseModel):
    unit: str
    load: str
    active: str
    sub: str
    description: str


class SystemdTimerOut(BaseModel):
    unit: str
    activates: str
    next_run: str
    last_run: str


class AptPackageOut(BaseModel):
    name: str
    current_version: str
    new_version: str
    arch: str
    security: bool = False


class SystemUpdatesOut(BaseModel):
    available: bool
    manager: str = "apt"
    packages: list[AptPackageOut]
    reboot_required: bool = False
    note: str = ""


def parse_apt_upgradable(raw: str) -> list[AptPackageOut]:
    """Parse `LC_ALL=C apt list --upgradable` output into sorted AptPackageOut items."""
    packages: list[AptPackageOut] = []
    for line in raw.splitlines():
        match = _APT_LINE_RE.match(line.strip())
        if not match:
            continue
        name, suite, new_ver, arch, cur_ver = match.groups()
        packages.append(
            AptPackageOut(
                name=name,
                current_version=cur_ver.strip(),
                new_version=new_ver.strip(),
                arch=arch.strip(),
                security="security" in suite.lower(),
            )
        )
    packages.sort(key=lambda p: (not p.security, p.name.lower()))
    return packages


def parse_apt_script_output(raw: str) -> SystemUpdatesOut:
    """Parse combined marker output from the APT check SSH script."""
    if _MARKER_NO_APT in raw:
        return SystemUpdatesOut(
            available=False,
            packages=[],
            reboot_required=False,
            note="APT package manager is not installed on this host.",
        )

    reboot_required = _MARKER_REBOOT_YES in raw
    apt_lines: list[str] = []
    in_list = False
    for line in raw.splitlines():
        if line.strip() == _MARKER_APT_LIST:
            in_list = True
            continue
        if in_list:
            apt_lines.append(line)

    packages = parse_apt_upgradable("\n".join(apt_lines))
    return SystemUpdatesOut(
        available=True,
        packages=packages,
        reboot_required=reboot_required,
    )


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


def parse_systemctl_timers(raw: str) -> list[SystemdTimerOut]:
    """Parse `systemctl list-timers --all --no-pager --no-legend --plain` output."""
    timers: list[SystemdTimerOut] = []
    for line in raw.splitlines():
        stripped = line.strip()
        if not stripped:
            continue
        # Columns are separated by 2+ spaces: NEXT | LEFT | LAST | PASSED | UNIT | ACTIVATES
        cols = [c.strip() for c in re.split(r"\s{2,}", stripped) if c.strip()]
        if len(cols) < 2:
            continue
        # Find the .timer token from the right
        timer_idx = next(
            (i for i in range(len(cols) - 1, -1, -1) if cols[i].endswith(".timer")),
            None,
        )
        if timer_idx is None:
            continue
        unit = cols[timer_idx]
        activates = cols[timer_idx + 1] if timer_idx + 1 < len(cols) else ""
        next_run = cols[0] if timer_idx >= 1 else "n/a"
        last_run = cols[2] if timer_idx >= 3 else "n/a"
        timers.append(
            SystemdTimerOut(
                unit=unit,
                activates=activates,
                next_run=next_run,
                last_run=last_run,
            )
        )
    timers.sort(key=lambda t: t.unit.lower())
    return timers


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
    """Fetch recent journalctl logs for a systemd unit (with passwordless sudo fallback)."""
    safe_unit = _validate_unit(unit)
    base_cmd = f"journalctl --unit={safe_unit} -n {lines} --no-pager 2>&1"
    cmd = (
        base_cmd
        if host.username == "root"
        else (
            f"out=$({base_cmd}); rc=$?; "
            'if [ $rc -ne 0 ] || printf "%s" "$out" '
            '| grep -qiE "insufficient permissions|no journal files were opened"; then '
            f'sudo -n {base_cmd} || {{ printf "%s\\n" "$out"; exit $rc; }}; '
            'else printf "%s\\n" "$out"; fi'
        )
    )
    try:
        async with ssh_pool.lease(host) as conn:
            res = await conn.run(cmd, check=False, timeout=15)
            stdout = res.stdout if isinstance(res.stdout, str) else ""
            if res.exit_status != 0:
                err = res.stderr if isinstance(res.stderr, str) else ""
                raise _systemctl_error_http(
                    stdout or err, f"Failed to fetch logs for {safe_unit}"
                )
            return {"unit": safe_unit, "logs": stdout}
    except Exception as exc:
        raise_for_ssh_error(exc, f"fetch logs for '{safe_unit}'")


@router.get("/{host_id}/timers", response_model=list[SystemdTimerOut])
async def list_timers(
    host: HostConfig = Depends(get_host_or_404),
) -> list[SystemdTimerOut]:
    """List systemd timers on the target host."""
    try:
        async with ssh_pool.lease(host) as conn:
            res = await conn.run(
                "systemctl list-timers --all --no-pager --no-legend --plain",
                check=False,
                timeout=10,
            )
            stdout = res.stdout if isinstance(res.stdout, str) else ""
            if res.exit_status != 0 and not stdout.strip():
                err = res.stderr if isinstance(res.stderr, str) else "systemctl list-timers failed"
                raise _systemctl_error_http(err, "systemctl list-timers failed")
            return parse_systemctl_timers(stdout)
    except Exception as exc:
        raise_for_ssh_error(exc, "list systemd timers")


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
        "found=0; "
        "for f in /etc/crontab /etc/cron.d/*; do "
        '  if [ -f "$f" ] && [ -r "$f" ]; then '
        "    found=1; "
        '    echo "==> $f <=="; '
        '    head -n 200 "$f"; '
        "  fi; "
        "done; "
        '[ "$found" = "0" ] && echo \'(none)\' || true'
    )
    try:
        async with ssh_pool.lease(host) as conn:
            res = await conn.run(script, check=False, timeout=10)
            stdout = res.stdout if isinstance(res.stdout, str) else ""
            return {"content": stdout}
    except Exception as exc:
        raise_for_ssh_error(exc, "read cron jobs")


_APT_CHECK_SCRIPT = (
    "if ! command -v apt >/dev/null 2>&1; then\n"
    f"  echo '{_MARKER_NO_APT}'\n"
    "  exit 0\n"
    "fi\n"
    f"if [ -f /var/run/reboot-required ]; then echo '{_MARKER_REBOOT_YES}'; "
    "else echo '===REBOOT=0==='; fi\n"
    f"echo '{_MARKER_APT_LIST}'\n"
    "LC_ALL=C apt list --upgradable 2>/dev/null || true\n"
)


@router.get("/{host_id}/updates", response_model=SystemUpdatesOut)
async def list_apt_updates(
    host: HostConfig = Depends(get_host_or_404),
) -> SystemUpdatesOut:
    """List upgradable APT packages and reboot-required status on the target host."""
    try:
        async with ssh_pool.lease(host) as conn:
            res = await conn.run(_APT_CHECK_SCRIPT, check=False, timeout=15)
            stdout = res.stdout if isinstance(res.stdout, str) else ""
            return parse_apt_script_output(stdout)
    except Exception as exc:
        raise_for_ssh_error(exc, "check OS updates")


@router.post("/{host_id}/updates/refresh", response_model=SystemUpdatesOut)
async def refresh_apt_updates(
    host: HostConfig = Depends(get_host_or_404),
    username: str = Depends(require_auth),
) -> SystemUpdatesOut:
    """Run `apt-get update` (root or passwordless sudo) and return updated package list."""
    update_cmd = (
        "LC_ALL=C apt-get update"
        if host.username == "root"
        else "LC_ALL=C sudo -n apt-get update"
    )
    try:
        async with ssh_pool.lease(host) as conn:
            upd = await conn.run(f"{update_cmd} 2>&1", check=False, timeout=60)
            upd_out = upd.stdout if isinstance(upd.stdout, str) else ""
            upd_err = upd.stderr if isinstance(upd.stderr, str) else ""
            if upd.exit_status != 0:
                combined = (upd_err or upd_out).strip()
                lower = combined.lower()
                if any(
                    needle in lower
                    for needle in (
                        "a password is required",
                        "permission denied",
                        "are you root",
                        "not permitted",
                    )
                ):
                    raise HTTPException(
                        status_code=status.HTTP_403_FORBIDDEN,
                        detail=(
                            "Passwordless sudo is not configured for apt-get update. "
                            "Use 'Run Upgrade in Terminal' to enter your sudo password."
                        ),
                    )
                raise HTTPException(
                    status_code=status.HTTP_502_BAD_GATEWAY,
                    detail=combined or "apt-get update failed",
                )

            check_res = await conn.run(_APT_CHECK_SCRIPT, check=False, timeout=15)
            stdout = check_res.stdout if isinstance(check_res.stdout, str) else ""
    except Exception as exc:
        raise_for_ssh_error(exc, "refresh APT cache")

    await record_audit(username, "system.apt_refresh", host.name)
    return parse_apt_script_output(stdout)
