"""Wake-on-LAN magic packet relay, MAC lookup, and reachability helpers."""

import asyncio
import ipaddress
import re
import shlex

from app.ssh_service import HostConfig, ssh_pool

_MAC_HEX_RE = re.compile(r"^[0-9A-Fa-f]{12}$")
_LLADDR_RE = re.compile(r"\blladdr\s+([0-9A-Fa-f:]{17})\b")

_INVALID_MACS = frozenset({"00:00:00:00:00:00", "FF:FF:FF:FF:FF:FF"})


def normalize_mac(raw: str) -> str:
    """Validate and normalize a MAC address to uppercase colon-separated format."""
    cleaned = re.sub(r"[:\-\.\s]", "", raw.strip())
    if not _MAC_HEX_RE.match(cleaned):
        raise ValueError("Invalid MAC address format (expected AA:BB:CC:DD:EE:FF)")
    upper = cleaned.upper()
    normalized = ":".join(upper[i : i + 2] for i in range(0, 12, 2))
    if normalized in _INVALID_MACS:
        raise ValueError("Broadcast or zero MAC address is not allowed")
    return normalized


def validate_ipv4_optional(raw: str) -> str:
    """Validate an optional IPv4 address string (empty string allowed)."""
    stripped = raw.strip()
    if not stripped:
        return ""
    try:
        return str(ipaddress.IPv4Address(stripped))
    except ipaddress.AddressValueError as exc:
        raise ValueError(f"Invalid IPv4 address: {stripped}") from exc


def validate_broadcast(raw: str) -> str:
    """Validate a WoL IPv4 broadcast address (defaults to 255.255.255.255)."""
    stripped = raw.strip() or "255.255.255.255"
    try:
        return str(ipaddress.IPv4Address(stripped))
    except ipaddress.AddressValueError as exc:
        raise ValueError(f"Invalid broadcast address: {stripped}") from exc


def build_magic_packet(mac: str) -> bytes:
    """Construct a standard 102-byte Wake-on-LAN magic packet."""
    normalized = normalize_mac(mac)
    raw_mac = bytes.fromhex(normalized.replace(":", ""))
    return b"\xff" * 6 + raw_mac * 16


def build_relay_wol_command(mac: str, broadcast: str, port: int) -> str:
    """Build a safe remote Python command to emit a UDP WoL magic packet."""
    norm_mac = normalize_mac(mac)
    norm_broadcast = validate_broadcast(broadcast)
    if not (1 <= port <= 65535):
        raise ValueError("WoL UDP port must be between 1 and 65535")

    py_snippet = (
        "import socket,sys;"
        "m=sys.argv[1].replace(':','');"
        "p=b'\\xff'*6+bytes.fromhex(m)*16;"
        "s=socket.socket(socket.AF_INET,socket.SOCK_DGRAM);"
        "s.setsockopt(socket.SOL_SOCKET,socket.SO_BROADCAST,1);"
        "s.sendto(p,(sys.argv[2],int(sys.argv[3])));"
        "s.close()"
    )
    return (
        f"python3 -c {shlex.quote(py_snippet)} "
        f"{shlex.quote(norm_mac)} {shlex.quote(norm_broadcast)} {int(port)}"
    )


async def send_wol_via_relay(
    relay_host: HostConfig,
    mac: str,
    broadcast: str = "255.255.255.255",
    port: int = 9,
) -> None:
    """Send a Wake-on-LAN magic packet from an always-on Linux relay host over SSH."""
    cmd = build_relay_wol_command(mac, broadcast, port)
    async with ssh_pool.lease(relay_host) as conn:
        result = await asyncio.wait_for(conn.run(cmd, check=False), timeout=10.0)
    if result.exit_status != 0:
        err = (result.stderr or result.stdout or "").strip()
        raise RuntimeError(err or f"Relay exited with status {result.exit_status}")


async def lookup_mac_via_relay(relay_host: HostConfig, ip_address: str) -> str | None:
    """Resolve an IPv4 address to a MAC address using the relay host's ARP table."""
    valid_ip = validate_ipv4_optional(ip_address)
    if not valid_ip:
        raise ValueError("IPv4 address is required for MAC lookup")

    quoted_ip = shlex.quote(valid_ip)
    cmd = f"ping -c 1 -W 1 {quoted_ip} >/dev/null 2>&1 || true; ip neigh show {quoted_ip}"
    async with ssh_pool.lease(relay_host) as conn:
        result = await asyncio.wait_for(conn.run(cmd, check=False), timeout=10.0)

    output = f"{result.stdout or ''}\n{result.stderr or ''}"
    match = _LLADDR_RE.search(output)
    if not match:
        return None
    try:
        return normalize_mac(match.group(1))
    except ValueError:
        return None


async def probe_tcp_port(target: str, port: int = 22, timeout: float = 1.5) -> bool:
    """Attempt a quick TCP connect to check if a host port is accepting connections."""
    clean_target = target.strip()
    if not clean_target:
        return False
    try:
        reader, writer = await asyncio.wait_for(
            asyncio.open_connection(clean_target, port),
            timeout=timeout,
        )
        writer.close()
        await writer.wait_closed()
        del reader
        return True
    except (TimeoutError, OSError):
        return False


_ACTIVE_NEIGH_STATES = frozenset({"REACHABLE", "DELAY"})


async def probe_via_relay(relay_host: HostConfig, ip_address: str) -> tuple[bool, str]:
    """Check host reachability via ICMP echo, falling back to active ARP neighbor state.

    Windows Firewall often drops ICMP echo by default while still answering L2 ARP.
    Only active neighbor states (REACHABLE/DELAY) are treated as online to avoid stale cache hits.
    """
    valid_ip = validate_ipv4_optional(ip_address)
    if not valid_ip:
        return (False, "none")
    quoted_ip = shlex.quote(valid_ip)
    cmd = (
        f"if ping -c 1 -W 1 {quoted_ip} >/dev/null 2>&1; then "
        f"echo PING_OK; "
        f"else "
        f"ip neigh show {quoted_ip} 2>/dev/null || true; "
        f"fi"
    )
    async with ssh_pool.lease(relay_host) as conn:
        result = await asyncio.wait_for(conn.run(cmd, check=False), timeout=6.0)
    output = (result.stdout or "").strip()
    if "PING_OK" in output:
        return (True, "icmp")
    for line in output.splitlines():
        tokens = line.upper().split()
        if any(tok in _ACTIVE_NEIGH_STATES for tok in tokens):
            return (True, "arp")
    return (False, "icmp+arp")


async def probe_icmp_via_relay(relay_host: HostConfig, ip_address: str) -> bool:
    """Check whether an IPv4 address is reachable via ICMP or active ARP from the relay host."""
    online, _method = await probe_via_relay(relay_host, ip_address)
    return online
