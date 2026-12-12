"""Aggregated homelab summary endpoint for Homepage customapi widgets."""

import asyncio
import time

from fastapi import APIRouter, Depends, Query
from pydantic import BaseModel

from app.auth import require_summary_auth
from app.db import get_db, utc_now_iso
from app.ssh_service import HostConfig, fetch_host_health, ssh_pool

router = APIRouter(prefix="/api/summary", tags=["summary"])

SUMMARY_CACHE_TTL_SECONDS = 15.0
_MAX_PARALLEL_HOSTS = 5

_cache_lock = asyncio.Lock()
_cached_payload: tuple[float, "SummaryOut"] | None = None


class SummaryHostOut(BaseModel):
    name: str
    online: bool
    load_1m: float | None = None
    mem_pct: int | None = None
    disk_pct: int | None = None
    temp_c: float | None = None
    containers_running: int = 0
    containers_total: int = 0


class SummaryOut(BaseModel):
    hosts_total: int
    hosts_online: int
    hosts_offline: int
    containers_total: int
    containers_running: int
    containers_stopped: int
    max_temp_c: float | None = None
    generated_at: str
    hosts: list[SummaryHostOut]


def clear_summary_cache() -> None:
    """Clear the in-memory summary TTL cache (used in tests)."""
    global _cached_payload
    _cached_payload = None


async def _fetch_docker_counts(host: HostConfig) -> tuple[int, int]:
    """Return `(running, total)` Docker container counts for a host."""
    try:
        async with ssh_pool.lease(host) as conn:
            res = await conn.run(
                "docker ps -a --format '{{.State}}'",
                check=False,
                timeout=8,
            )
            if res.exit_status != 0:
                return (0, 0)
            stdout = res.stdout if isinstance(res.stdout, str) else ""
            total = 0
            running = 0
            for line in stdout.splitlines():
                state = line.strip().lower()
                if not state:
                    continue
                total += 1
                if state == "running":
                    running += 1
            return (running, total)
    except Exception:
        return (0, 0)


async def _collect_single_host_summary(
    host: HostConfig,
    sem: asyncio.Semaphore,
) -> SummaryHostOut:
    async with sem:
        health = await fetch_host_health(host)
        online = bool(health.get("online"))
        if not online:
            return SummaryHostOut(name=host.name, online=False)

        mem_total = int(health.get("mem_total_mb") or 0)
        mem_used = int(health.get("mem_used_mb") or 0)
        mem_pct = round((mem_used / mem_total) * 100) if mem_total > 0 else 0

        disk_pct_raw = health.get("disk_pct")
        disk_pct = int(disk_pct_raw) if isinstance(disk_pct_raw, (int, float)) else None

        load_raw = health.get("load_1m")
        load_1m = float(load_raw) if isinstance(load_raw, (int, float)) else None

        temp_raw = health.get("temp_c")
        temp_c = float(temp_raw) if isinstance(temp_raw, (int, float)) else None

        c_running, c_total = (0, 0)
        if host.has_docker:
            c_running, c_total = await _fetch_docker_counts(host)

        return SummaryHostOut(
            name=host.name,
            online=True,
            load_1m=load_1m,
            mem_pct=mem_pct,
            disk_pct=disk_pct,
            temp_c=temp_c,
            containers_running=c_running,
            containers_total=c_total,
        )


async def _build_summary() -> SummaryOut:
    async with get_db() as db:
        cursor = await db.execute(
            "SELECT id, name, hostname, port, username, os_family, "
            "has_docker, has_proxmox, has_gpio FROM hosts ORDER BY name ASC"
        )
        rows = await cursor.fetchall()

    hosts = [
        HostConfig(
            id=int(r["id"]),
            name=str(r["name"]),
            hostname=str(r["hostname"]),
            port=int(r["port"]),
            username=str(r["username"]),
            os_family=str(r["os_family"]),
            has_docker=bool(r["has_docker"]),
            has_proxmox=bool(r["has_proxmox"]),
            has_gpio=bool(r["has_gpio"]),
        )
        for r in rows
    ]

    sem = asyncio.Semaphore(_MAX_PARALLEL_HOSTS)
    results = await asyncio.gather(*(_collect_single_host_summary(h, sem) for h in hosts))

    hosts_total = len(results)
    hosts_online = sum(1 for r in results if r.online)
    hosts_offline = hosts_total - hosts_online
    containers_total = sum(r.containers_total for r in results)
    containers_running = sum(r.containers_running for r in results)
    containers_stopped = max(0, containers_total - containers_running)
    temps = [r.temp_c for r in results if r.online and r.temp_c is not None]
    max_temp_c = max(temps) if temps else None

    return SummaryOut(
        hosts_total=hosts_total,
        hosts_online=hosts_online,
        hosts_offline=hosts_offline,
        containers_total=containers_total,
        containers_running=containers_running,
        containers_stopped=containers_stopped,
        max_temp_c=max_temp_c,
        generated_at=utc_now_iso(),
        hosts=list(results),
    )


@router.get("", response_model=SummaryOut)
async def get_summary(
    fresh: bool = Query(default=False),
    auth: tuple[str, bool] = Depends(require_summary_auth),
) -> SummaryOut:
    """Return aggregated homelab node and container metrics (15s TTL cache)."""
    global _cached_payload
    _principal, is_session_admin = auth
    bypass_cache = fresh and is_session_admin

    now = time.monotonic()
    if not bypass_cache and _cached_payload is not None:
        cached_at, cached_data = _cached_payload
        if now - cached_at < SUMMARY_CACHE_TTL_SECONDS:
            return cached_data

    async with _cache_lock:
        now = time.monotonic()
        if not bypass_cache and _cached_payload is not None:
            cached_at, cached_data = _cached_payload
            if now - cached_at < SUMMARY_CACHE_TTL_SECONDS:
                return cached_data

        data = await _build_summary()
        _cached_payload = (time.monotonic(), data)
        return data
