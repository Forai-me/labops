"""AsyncSSH client helpers, connection pool, TOFU host key verification, and health collection."""

import asyncio
import base64
import contextlib
import os
import time
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from dataclasses import dataclass, field
from pathlib import Path

import asyncssh

from app.config import settings
from app.db import record_audit

HEALTH_SCRIPT = r"""
uptime_s=$(cut -d. -f1 /proc/uptime 2>/dev/null || echo 0)
load=$(awk '{print $1","$2","$3}' /proc/loadavg 2>/dev/null || echo "0,0,0")
cores=$(nproc 2>/dev/null || echo 1)
mem=$(awk '
  /^MemTotal:/ {t=$2}
  /^MemAvailable:/ {a=$2}
  /^MemFree:/ {f=$2}
  /^Buffers:/ {b=$2}
  /^Cached:/ {c=$2}
  END {
    avail = (a > 0 ? a : (f + b + c));
    total_mb = int(t / 1024);
    used_mb = int((t - avail) / 1024);
    if (used_mb < 0) used_mb = 0;
    print total_mb "," used_mb;
  }' /proc/meminfo 2>/dev/null)
disk=$(df -Pm / 2>/dev/null | awk '
  NR>1 && NF>=5 {
    total_gb=int(($(NF-4)+512)/1024);
    used_gb=int(($(NF-3)+512)/1024);
    print total_gb","used_gb","$(NF-1);
    exit
  }')
temp_raw=""
for hw in /sys/class/hwmon/hwmon*; do
  [ -r "$hw/name" ] || continue
  hw_name=$(cat "$hw/name" 2>/dev/null)
  case "$hw_name" in
    coretemp|k10temp|zenpower|cpu_thermal)
      for ti in "$hw"/temp*_input; do
        [ -r "$ti" ] || continue
        lbl=$(cat "${ti%_input}_label" 2>/dev/null)
        case "$lbl" in
          "Package id 0"|Tctl|Tdie)
            temp_raw=$(cat "$ti" 2>/dev/null)
            [ -n "$temp_raw" ] && break 2
            ;;
        esac
      done
      for ti in "$hw"/temp*_input; do
        [ -r "$ti" ] && temp_raw=$(cat "$ti" 2>/dev/null) && [ -n "$temp_raw" ] && break 2
      done
      ;;
  esac
done
if [ -z "$temp_raw" ]; then
  for tz in /sys/class/thermal/thermal_zone*; do
    [ -r "$tz/temp" ] || continue
    tz_type=$(cat "$tz/type" 2>/dev/null)
    case "$tz_type" in
      x86_pkg_temp|cpu-thermal|soc_thermal)
        temp_raw=$(cat "$tz/temp" 2>/dev/null)
        [ -n "$temp_raw" ] && break
        ;;
    esac
  done
fi
if [ -z "$temp_raw" ]; then
  for tz in /sys/class/thermal/thermal_zone*/temp; do
    [ -r "$tz" ] && temp_raw=$(cat "$tz" 2>/dev/null) && [ -n "$temp_raw" ] && break
  done
fi
disks=$(df -Pm -x tmpfs -x devtmpfs -x overlay -x squashfs -x efivarfs 2>/dev/null | awk '
  NR>1 && NF>=6 {
    dev=$1; total_mb=$2; used_mb=$3; pct=$5; mnt=$6;
    if (dev ~ /^\/dev\// && mnt !~ /^\/boot\/efi$/ && mnt !~ /^\/run\// \
        && mnt !~ /^\/var\/lib\/docker\// && !seen[dev]++) {
      total_gb=int((total_mb+512)/1024);
      used_gb=int((used_mb+512)/1024);
      if (total_gb > 0) {
        if (n++) printf ";";
        printf "%s|%d|%d|%s", mnt, total_gb, used_gb, pct;
        if (n >= 6) exit;
      }
    }
  }')
zfs_pools=""
if command -v zpool >/dev/null 2>&1; then
  zfs_pools=$(zpool list -H -o name,health,size,alloc,cap 2>/dev/null | awk '
    NF>=5 {
      if (n++) printf ";";
      printf "%s|%s|%s|%s|%s", $1, $2, $3, $4, $5;
      if (n >= 6) exit;
    }')
fi
echo "UPTIME=$uptime_s"
echo "LOAD=$load"
echo "CORES=$cores"
echo "MEM=${mem:-0,0}"
echo "DISK=${disk:-0,0,0%}"
echo "DISKS=$disks"
echo "ZFS=$zfs_pools"
echo "TEMP=$temp_raw"
""".strip()

WINDOWS_HEALTH_PS = r"""
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$os = Get-CimInstance Win32_OperatingSystem
$uptime = [int]((Get-Date) - $os.LastBootUpTime).TotalSeconds
$cpu = Get-CimInstance Win32_Processor
$cores = ($cpu | Measure-Object -Property NumberOfLogicalProcessors -Sum).Sum
if (-not $cores) { $cores = 1 }
$cpuPct = [int](($cpu | Measure-Object -Property LoadPercentage -Average).Average)
$memTotal = [int]($os.TotalVisibleMemorySize / 1024)
$memFree = [int]($os.FreePhysicalMemory / 1024)
$memUsed = [math]::Max(0, $memTotal - $memFree)
$disksOut = @()
$sysDisk = "0,0,0%"
$drives = Get-CimInstance Win32_LogicalDisk -Filter "DriveType=3" | Select-Object -First 6
foreach ($d in $drives) {
  if ($d.Size -gt 0) {
    $tGb = [int][math]::Round($d.Size / 1GB)
    $uGb = [int][math]::Round(($d.Size - $d.FreeSpace) / 1GB)
    $pct = [int][math]::Round((($d.Size - $d.FreeSpace) / $d.Size) * 100)
    $disksOut += "$($d.DeviceID)|$tGb|$uGb|$pct%"
    if ($d.DeviceID -eq "C:") { $sysDisk = "$tGb,$uGb,$pct%" }
  }
}
if ($sysDisk -eq "0,0,0%" -and $disksOut.Count -gt 0) {
  $p = $disksOut[0].Split('|')
  $sysDisk = "$($p[1]),$($p[2]),$($p[3])"
}
$gpusOut = @()
$nv = Get-Command nvidia-smi -ErrorAction SilentlyContinue
if ($nv) {
  $q = "name,temperature.gpu,utilization.gpu,memory.used,memory.total"
  $nvLines = & nvidia-smi --query-gpu=$q --format=csv,noheader,nounits 2>$null
  foreach ($line in $nvLines) {
    if ($line -and $line.Trim()) {
      $parts = $line.Split(',') | ForEach-Object { $_.Trim() }
      if ($parts.Count -ge 5) {
        $name = $parts[0] -replace '[|;]', ' '
        $gpusOut += "$name|$($parts[1])|$($parts[2])|$($parts[3])|$($parts[4])"
      }
    }
  }
}
Write-Output "UPTIME=$uptime"
Write-Output "CORES=$cores"
Write-Output "CPU_PCT=$cpuPct"
Write-Output "MEM=$memTotal,$memUsed"
Write-Output "DISK=$sysDisk"
Write-Output "DISKS=$($disksOut -join ';')"
Write-Output "GPUS=$($gpusOut -join ';')"
""".strip()


def encode_powershell_command(script: str) -> str:
    """Wrap a PowerShell script in -EncodedCommand to avoid cmd.exe/ps quoting issues."""
    encoded = base64.b64encode(script.encode("utf-16le")).decode("ascii")
    return f"powershell -NoProfile -NonInteractive -EncodedCommand {encoded}"


def parse_gpus_field(raw: str) -> list[dict[str, object]]:
    """Parse semicolon-separated GPU entries: name|temp_c|util_pct|mem_used_mb|mem_total_mb."""
    gpus: list[dict[str, object]] = []
    cleaned = raw.strip()
    if not cleaned:
        return gpus
    for item in cleaned.split(";"):
        parts = item.split("|")
        if len(parts) >= 5 and parts[0].strip():
            gpus.append(
                {
                    "name": parts[0].strip(),
                    "temp_c": _safe_int(parts[1], 0),
                    "util_pct": _safe_int(parts[2], 0),
                    "mem_used_mb": _safe_int(parts[3], 0),
                    "mem_total_mb": _safe_int(parts[4], 0),
                }
            )
    return gpus


def build_windows_power_command(action: str) -> str:
    """Return a safe deferred Windows power command so SSH finishes cleanly."""
    if action == "sleep":
        ps = (
            "Start-Process -WindowStyle Hidden powershell -ArgumentList "
            "'-NoProfile','-NonInteractive','-Command',"
            "\"Start-Sleep -Seconds 2; "
            "Add-Type -AssemblyName System.Windows.Forms; "
            "[System.Windows.Forms.Application]::SetSuspendState('Suspend', $false, $false)\""
        )
        return encode_powershell_command(ps)
    if action == "reboot":
        return "shutdown /r /t 2"
    if action == "shutdown":
        return "shutdown /s /t 2"
    raise ValueError(f"Unsupported Windows power action: {action}")


PROBE_CAPABILITIES_SCRIPT = r"""
uname_s=$(uname -s 2>/dev/null || echo Linux)
case "$uname_s" in
  Linux*) os_family="linux" ;;
  Darwin*) os_family="macos" ;;
  MINGW*|MSYS*|CYGWIN*) os_family="windows" ;;
  *) os_family="other" ;;
esac
has_docker=0
if command -v docker >/dev/null 2>&1; then has_docker=1; fi
has_proxmox=0
if command -v qm >/dev/null 2>&1 || command -v pct >/dev/null 2>&1; then has_proxmox=1; fi
has_gpio=0
if command -v pinctrl >/dev/null 2>&1 \
  || command -v gpioinfo >/dev/null 2>&1 \
  || ls /dev/gpiochip* >/dev/null 2>&1; then
  has_gpio=1
fi
echo "OS_FAMILY=$os_family"
echo "HAS_DOCKER=$has_docker"
echo "HAS_PROXMOX=$has_proxmox"
echo "HAS_GPIO=$has_gpio"
""".strip()


class HostKeyVerificationError(Exception):
    """Raised when an SSH server host key fails TOFU or known_hosts verification."""


@dataclass
class HostConfig:
    """Connection parameters and capability profile for a managed homelab host."""

    id: int
    name: str
    hostname: str
    port: int
    username: str
    os_family: str = "linux"
    has_docker: bool = False
    has_proxmox: bool = False
    has_gpio: bool = False


@dataclass
class _PoolEntry:
    host: HostConfig
    conn: asyncssh.SSHClientConnection | None = None
    last_used: float = 0.0
    lock: asyncio.Lock = field(default_factory=asyncio.Lock)
    active_leases: int = 0


_tofu_lock = asyncio.Lock()


def ensure_ssh_keypair() -> tuple[str, str]:
    """Ensure LabOps Ed25519 SSH keypair exists without overwriting existing keys.

    Returns `(public_key_openssh, sha256_fingerprint)`.
    """
    priv_path = settings.ssh_key_path
    pub_path = priv_path.with_suffix(".pub")
    priv_path.parent.mkdir(parents=True, exist_ok=True)
    with contextlib.suppress(OSError):
        os.chmod(priv_path.parent, 0o700)

    if not priv_path.exists():
        key = asyncssh.generate_private_key("ssh-ed25519", comment="labops")
        priv_bytes = key.export_private_key()
        pub_bytes = key.export_public_key("openssh")
        fd = os.open(priv_path, os.O_CREAT | os.O_WRONLY | os.O_TRUNC, 0o600)
        try:
            os.write(fd, priv_bytes)
        finally:
            os.close(fd)
        pub_path.write_bytes(pub_bytes)
        with contextlib.suppress(OSError):
            os.chmod(pub_path, 0o644)
        return (pub_bytes.decode("ascii").strip(), key.get_fingerprint("sha256"))

    key = asyncssh.read_private_key(str(priv_path))
    if not pub_path.exists():
        pub_bytes = key.export_public_key("openssh")
        pub_path.write_bytes(pub_bytes)
        with contextlib.suppress(OSError):
            os.chmod(pub_path, 0o644)
        pub_text = pub_bytes.decode("ascii").strip()
    else:
        pub_text = pub_path.read_text(encoding="utf-8").strip()
    return (pub_text, key.get_fingerprint("sha256"))


async def test_ssh_connection(hostname: str, port: int, username: str) -> dict[str, object]:
    """Test SSH reachability and key authentication with human-readable diagnostics."""
    started = time.monotonic()
    temp_host = HostConfig(id=0, name=hostname, hostname=hostname, port=port, username=username)
    try:
        conn = await open_ssh_connection(temp_host)
        try:
            await conn.run("true", check=False, timeout=5)
        finally:
            conn.close()
        latency_ms = round((time.monotonic() - started) * 1000)
        return {
            "ok": True,
            "latency_ms": latency_ms,
            "detail": f"Connected to {username}@{hostname}:{port} ({latency_ms} ms)",
            "hint": "",
        }
    except HostKeyVerificationError as exc:
        return {
            "ok": False,
            "latency_ms": None,
            "detail": str(exc),
            "hint": "Use Trust Key or Clear Key if the server was reinstalled.",
        }
    except asyncssh.PermissionDenied as exc:
        return {
            "ok": False,
            "latency_ms": None,
            "detail": f"SSH authentication failed: {exc}",
            "hint": "Add the LabOps public key to ~/.ssh/authorized_keys on the target host.",
        }
    except TimeoutError:
        return {
            "ok": False,
            "latency_ms": None,
            "detail": f"Connection timed out to {hostname}:{port}",
            "hint": "Verify IP/hostname, firewall rules, and that sshd is running.",
        }
    except OSError as exc:
        return {
            "ok": False,
            "latency_ms": None,
            "detail": f"Network error connecting to {hostname}:{port}: {exc}",
            "hint": (
                "Check host IP, port, and container routing "
                "(use host.docker.internal for the Docker host)."
            ),
        }
    except Exception as exc:
        return {
            "ok": False,
            "latency_ms": None,
            "detail": f"SSH check failed: {exc}",
            "hint": "",
        }


def _host_spec(host: HostConfig) -> str:
    return host.hostname if host.port == 22 else f"[{host.hostname}]:{host.port}"


def _ensure_known_hosts_file() -> Path:
    path = settings.ssh_known_hosts_path
    path.parent.mkdir(parents=True, exist_ok=True)
    os.chmod(path.parent, 0o700)
    if not path.exists():
        fd = os.open(path, os.O_CREAT | os.O_WRONLY, 0o600)
        os.close(fd)
    else:
        os.chmod(path, 0o600)
    return path


def _match_known_hosts_entries(path: Path, host: HostConfig) -> tuple[bool, bool]:
    if not path.exists() or path.stat().st_size == 0:
        return (False, False)
    host_keys, ca_keys, revoked_keys, *_ = asyncssh.match_known_hosts(
        str(path), host.hostname, host.hostname, host.port
    )
    return (bool(host_keys or ca_keys), bool(revoked_keys))


def _remove_known_hosts_entries(path: Path, host: HostConfig) -> int:
    if not path.exists() or path.stat().st_size == 0:
        return 0
    lines = path.read_text(encoding="utf-8").splitlines(keepends=True)
    kept: list[str] = []
    removed = 0
    for line in lines:
        stripped = line.strip()
        if not stripped or stripped.startswith("#"):
            kept.append(line)
            continue
        try:
            host_keys, ca_keys, revoked_keys, *_ = asyncssh.match_known_hosts(
                stripped.encode("utf-8"), host.hostname, host.hostname, host.port
            )
            if host_keys or ca_keys or revoked_keys:
                removed += 1
                continue
        except Exception:
            pass
        kept.append(line)

    if removed > 0:
        path.write_text("".join(kept), encoding="utf-8")
        os.chmod(path, 0o600)
    return removed


def _append_known_host_entry(path: Path, host: HostConfig, server_key: asyncssh.SSHKey) -> str:
    fingerprint = server_key.get_fingerprint("sha256")
    pub = server_key.export_public_key("openssh").decode("ascii").strip()
    entry_line = f"{_host_spec(host)} {pub}\n"
    existing = path.read_text(encoding="utf-8") if path.exists() else ""
    prefix = "\n" if existing and not existing.endswith("\n") else ""
    path.write_text(f"{existing}{prefix}{entry_line}", encoding="utf-8")
    os.chmod(path, 0o600)
    return fingerprint


async def _fetch_server_host_key(host: HostConfig) -> asyncssh.SSHKey:
    server_key = await asyncio.wait_for(
        asyncssh.get_server_host_key(host.hostname, port=host.port),
        timeout=8.0,
    )
    if server_key is None:
        raise HostKeyVerificationError(
            f"No SSH host key presented by {host.hostname}:{host.port}"
        )
    return server_key


async def _ensure_tofu_known_host(host: HostConfig) -> Path:
    async with _tofu_lock:
        path = _ensure_known_hosts_file()
        has_trusted, has_revoked = _match_known_hosts_entries(path, host)
        if has_revoked:
            raise HostKeyVerificationError(
                f"SSH host key for {host.hostname}:{host.port} is marked as revoked."
            )
        if not has_trusted:
            server_key = await _fetch_server_host_key(host)
            fingerprint = _append_known_host_entry(path, host, server_key)
            await record_audit(
                "system",
                "ssh.tofu_trusted",
                f"{host.name} ({host.hostname}:{host.port})",
                fingerprint,
            )
        return path


def _ssh_connect_kwargs(host: HostConfig, known_hosts_path: Path) -> dict[str, object]:
    client_keys: list[str] = []
    if settings.ssh_key_path.exists():
        client_keys = [str(settings.ssh_key_path)]

    return {
        "host": host.hostname,
        "port": host.port,
        "username": host.username,
        "client_keys": client_keys,
        "known_hosts": str(known_hosts_path),
        "connect_timeout": 8,
        "keepalive_interval": 20,
    }


async def open_ssh_connection(host: HostConfig) -> asyncssh.SSHClientConnection:
    """Open an authenticated AsyncSSH connection using strict known_hosts + TOFU."""
    known_hosts_path = await _ensure_tofu_known_host(host)
    kwargs = _ssh_connect_kwargs(host, known_hosts_path)
    try:
        return await asyncssh.connect(**kwargs)  # type: ignore[arg-type]
    except asyncssh.HostKeyNotVerifiable as exc:
        raise HostKeyVerificationError(
            f"SSH host key mismatch for {host.hostname}:{host.port}. "
            "Use Trust New Key if the server key was intentionally rotated."
        ) from exc


class SSHConnectionPool:
    """Per-host pooled AsyncSSH connection manager supporting channel multiplexing."""

    def __init__(self, idle_timeout: float = 90.0, reaper_interval: float = 30.0) -> None:
        self._idle_timeout = idle_timeout
        self._reaper_interval = reaper_interval
        self._entries: dict[int, _PoolEntry] = {}
        self._reaper_task: asyncio.Task[None] | None = None

    async def start(self) -> None:
        """Start the background idle connection reaper."""
        loop = asyncio.get_running_loop()
        if (
            self._reaper_task is None
            or self._reaper_task.done()
            or self._reaper_task.get_loop() is not loop
        ):
            self._reaper_task = asyncio.create_task(self._reaper_loop())

    async def close_all(self) -> None:
        """Stop the reaper and close all pooled SSH connections."""
        loop = asyncio.get_running_loop()
        if self._reaper_task is not None:
            task = self._reaper_task
            self._reaper_task = None
            if task.get_loop() is loop:
                task.cancel()
                with contextlib.suppress(asyncio.CancelledError):
                    await task

        entries = list(self._entries.values())
        self._entries.clear()
        for entry in entries:
            async with entry.lock:
                if entry.conn is not None:
                    with contextlib.suppress(Exception):
                        entry.conn.close()
                    entry.conn = None

    @staticmethod
    def _is_usable(entry: _PoolEntry, host: HostConfig) -> bool:
        return (
            entry.conn is not None
            and not entry.conn.is_closed()
            and entry.host.hostname == host.hostname
            and entry.host.port == host.port
            and entry.host.username == host.username
        )

    @asynccontextmanager
    async def lease(self, host: HostConfig) -> AsyncIterator[asyncssh.SSHClientConnection]:
        """Acquire a leased pooled SSH connection, releasing the entry lock during use."""
        while True:
            entry = self._entries.get(host.id)
            if entry is None:
                entry = _PoolEntry(host=host)
                self._entries[host.id] = entry

            async with entry.lock:
                if self._entries.get(host.id) is not entry:
                    continue
                if not self._is_usable(entry, host):
                    if entry.conn is not None:
                        with contextlib.suppress(Exception):
                            entry.conn.close()
                    entry.host = host
                    entry.conn = await open_ssh_connection(host)
                conn = entry.conn
                assert conn is not None
                entry.active_leases += 1
                entry.last_used = time.monotonic()
                break

        try:
            yield conn
        finally:
            async with entry.lock:
                entry.active_leases = max(0, entry.active_leases - 1)
                entry.last_used = time.monotonic()
                if entry.conn is conn and conn.is_closed():
                    entry.conn = None

    async def invalidate(self, host_id: int) -> None:
        """Close and evict any pooled connection for the given host_id."""
        entry = self._entries.pop(host_id, None)
        if entry is None:
            return
        async with entry.lock:
            if entry.conn is not None:
                with contextlib.suppress(Exception):
                    entry.conn.close()
                entry.conn = None

    async def reap_idle(self) -> int:
        """Close pooled connections that have been idle with zero active leases."""
        now = time.monotonic()
        reaped = 0
        for host_id, entry in list(self._entries.items()):
            if entry.lock.locked():
                continue
            async with entry.lock:
                if self._entries.get(host_id) is not entry:
                    continue
                if (
                    entry.active_leases == 0
                    and entry.conn is not None
                    and (now - entry.last_used) >= self._idle_timeout
                ):
                    with contextlib.suppress(Exception):
                        entry.conn.close()
                    entry.conn = None
                    reaped += 1
        return reaped

    async def _reaper_loop(self) -> None:
        while True:
            await asyncio.sleep(self._reaper_interval)
            with contextlib.suppress(Exception):
                await self.reap_idle()


ssh_pool = SSHConnectionPool()


async def trust_host_key(host: HostConfig, username: str) -> dict[str, object]:
    """Fetch and pin/replace the server's current SSH host key in known_hosts."""
    server_key = await _fetch_server_host_key(host)
    async with _tofu_lock:
        path = _ensure_known_hosts_file()
        _remove_known_hosts_entries(path, host)
        fingerprint = _append_known_host_entry(path, host, server_key)
    await ssh_pool.invalidate(host.id)
    await record_audit(
        username,
        "ssh.trust_key",
        f"{host.name} ({host.hostname}:{host.port})",
        fingerprint,
    )
    return {
        "ok": True,
        "host_id": host.id,
        "fingerprint": fingerprint,
        "algorithm": server_key.get_algorithm(),
    }


async def remove_known_host(host: HostConfig, username: str) -> dict[str, object]:
    """Remove pinned known_hosts entries for a host and invalidate its pooled connection."""
    async with _tofu_lock:
        path = _ensure_known_hosts_file()
        removed = _remove_known_hosts_entries(path, host)
    await ssh_pool.invalidate(host.id)
    await record_audit(
        username,
        "ssh.known_host_removed",
        f"{host.name} ({host.hostname}:{host.port})",
        f"removed={removed}",
    )
    return {"ok": True, "host_id": host.id, "removed": removed > 0}


def _safe_int(value: str, default: int = 0) -> int:
    try:
        return int(value.strip())
    except (ValueError, TypeError):
        return default


def _safe_float(value: str, default: float = 0.0) -> float:
    try:
        return float(value.strip())
    except (ValueError, TypeError):
        return default


def parse_health_output(raw: str) -> dict[str, object]:
    """Parse key=value health metrics returned by HEALTH_SCRIPT."""
    values: dict[str, str] = {}
    for line in raw.splitlines():
        if "=" in line:
            k, v = line.split("=", 1)
            values[k.strip()] = v.strip()

    uptime_seconds = _safe_int(values.get("UPTIME", "0"), 0)
    load_parts = values.get("LOAD", "0,0,0").split(",")
    cores = _safe_int(values.get("CORES", "1"), 1)

    mem_parts = values.get("MEM", "0,0").split(",")
    mem_total_mb = _safe_int(mem_parts[0], 0) if len(mem_parts) >= 2 else 0
    mem_used_mb = _safe_int(mem_parts[1], 0) if len(mem_parts) >= 2 else 0

    disk_parts = values.get("DISK", "0,0,0%").split(",")
    disk_total_gb = _safe_int(disk_parts[0], 0) if len(disk_parts) >= 3 else 0
    disk_used_gb = _safe_int(disk_parts[1], 0) if len(disk_parts) >= 3 else 0
    disk_pct = _safe_int(disk_parts[2].rstrip("%"), 0) if len(disk_parts) >= 3 else 0

    disks: list[dict[str, object]] = []
    disks_raw = values.get("DISKS", "").strip()
    if disks_raw:
        for item in disks_raw.split(";"):
            parts = item.split("|")
            if len(parts) >= 4 and parts[0]:
                disks.append(
                    {
                        "mount": parts[0],
                        "total_gb": _safe_int(parts[1], 0),
                        "used_gb": _safe_int(parts[2], 0),
                        "pct": _safe_int(parts[3].rstrip("%"), 0),
                    }
                )

    zfs_pools: list[dict[str, str]] = []
    zfs_raw = values.get("ZFS", "").strip()
    if zfs_raw:
        for item in zfs_raw.split(";"):
            parts = item.split("|")
            if len(parts) >= 5 and parts[0]:
                zfs_pools.append(
                    {
                        "name": parts[0],
                        "health": parts[1],
                        "size": parts[2],
                        "alloc": parts[3],
                        "cap": parts[4],
                    }
                )

    temp_raw = values.get("TEMP", "")
    temp_c: float | None = None
    if temp_raw.isdigit():
        raw_val = int(temp_raw)
        temp_c = round(raw_val / 1000.0 if raw_val > 1000 else float(raw_val), 1)

    cpu_pct_raw = values.get("CPU_PCT", "")
    cpu_pct: int | None = _safe_int(cpu_pct_raw, 0) if cpu_pct_raw.isdigit() else None
    gpus = parse_gpus_field(values.get("GPUS", ""))

    return {
        "online": True,
        "uptime_seconds": uptime_seconds,
        "load_1m": _safe_float(load_parts[0], 0.0) if len(load_parts) >= 1 else 0.0,
        "load_5m": _safe_float(load_parts[1], 0.0) if len(load_parts) >= 2 else 0.0,
        "load_15m": _safe_float(load_parts[2], 0.0) if len(load_parts) >= 3 else 0.0,
        "cpu_cores": cores,
        "cpu_pct": cpu_pct,
        "mem_total_mb": mem_total_mb,
        "mem_used_mb": mem_used_mb,
        "disk_total_gb": disk_total_gb,
        "disk_used_gb": disk_used_gb,
        "disk_pct": disk_pct,
        "disks": disks,
        "zfs_pools": zfs_pools,
        "gpus": gpus,
        "temp_c": temp_c,
    }


async def fetch_host_health(host: HostConfig) -> dict[str, object]:
    """Collect lightweight host metrics over a pooled SSH connection."""
    try:
        async with ssh_pool.lease(host) as conn:
            if host.os_family == "windows":
                cmd = encode_powershell_command(WINDOWS_HEALTH_PS)
                timeout = 15.0
            else:
                cmd = HEALTH_SCRIPT
                timeout = 10.0
            result = await conn.run(cmd, check=True, timeout=timeout)
            stdout = result.stdout if isinstance(result.stdout, str) else ""
            return parse_health_output(stdout)
    except Exception as exc:
        return {
            "online": False,
            "error": str(exc),
        }


async def run_windows_power_action(host: HostConfig, action: str) -> None:
    """Execute a deferred Windows power action (sleep, reboot, shutdown) over SSH."""
    if host.os_family != "windows":
        raise ValueError("Power actions are currently supported for Windows hosts only")
    cmd = build_windows_power_command(action)
    async with ssh_pool.lease(host) as conn:
        result = await conn.run(cmd, check=False, timeout=10.0)
    if result.exit_status != 0:
        err = (result.stderr or result.stdout or "").strip()
        raise RuntimeError(err or f"Power action '{action}' exited with {result.exit_status}")
    await ssh_pool.invalidate(host.id)


_VALID_OS_FAMILIES = frozenset({"linux", "windows", "macos", "other"})


def parse_capabilities_output(raw: str) -> dict[str, object]:
    """Parse key=value capability flags returned by PROBE_CAPABILITIES_SCRIPT."""
    values: dict[str, str] = {}
    for line in raw.splitlines():
        if "=" in line:
            k, v = line.split("=", 1)
            values[k.strip()] = v.strip()

    os_family = values.get("OS_FAMILY", "linux").lower()
    if os_family not in _VALID_OS_FAMILIES:
        os_family = "other"

    return {
        "os_family": os_family,
        "has_docker": values.get("HAS_DOCKER", "0") == "1",
        "has_proxmox": values.get("HAS_PROXMOX", "0") == "1",
        "has_gpio": values.get("HAS_GPIO", "0") == "1",
    }


async def probe_host_capabilities(host: HostConfig, timeout: float = 10.0) -> dict[str, object]:
    """Detect OS family and available tooling (docker, proxmox, gpio) over SSH."""
    async with ssh_pool.lease(host) as conn:
        if host.os_family == "windows":
            ps = (
                "Write-Output 'OS_FAMILY=windows'; "
                "$d = if (Get-Command docker -ErrorAction SilentlyContinue) { 1 } else { 0 }; "
                "Write-Output \"HAS_DOCKER=$d\"; "
                "Write-Output 'HAS_PROXMOX=0'; "
                "Write-Output 'HAS_GPIO=0'"
            )
            result = await conn.run(encode_powershell_command(ps), check=False, timeout=timeout)
            stdout = result.stdout if isinstance(result.stdout, str) else ""
            return parse_capabilities_output(stdout)

        result = await conn.run(PROBE_CAPABILITIES_SCRIPT, check=False, timeout=timeout)
        stdout = result.stdout if isinstance(result.stdout, str) else ""
        if result.exit_status != 0 and not stdout.strip():
            # Fallback probe for Windows OpenSSH hosts whose default shell is cmd/PowerShell
            win_check = await conn.run(
                encode_powershell_command("Write-Output 'OS_FAMILY=windows'"),
                check=False,
                timeout=timeout,
            )
            win_out = win_check.stdout if isinstance(win_check.stdout, str) else ""
            if "OS_FAMILY=windows" in win_out:
                return {
                    "os_family": "windows",
                    "has_docker": False,
                    "has_proxmox": False,
                    "has_gpio": False,
                }
            stderr = result.stderr if isinstance(result.stderr, str) else "probe failed"
            raise RuntimeError(stderr.strip() or "Failed to probe host capabilities")
        return parse_capabilities_output(stdout)
