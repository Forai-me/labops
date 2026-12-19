import { useCallback, useEffect, useRef, useState } from "react";
import {
  FluentSync,
  FluentTerminal,
} from "@react-symbols/icons/fluent";
import { Cpu, FolderOpen, Moon, Power, RotateCw, Server, Thermometer } from "lucide-react";
import {
  apiGetHostHealth,
  apiHostPowerAction,
  apiListWolDevices,
  apiProbeWolDevice,
  apiWakeWolDevice,
  isAbortError,
} from "../api";
import { useDashboardLayout } from "../hooks/useDashboardLayout";
import type { Host, HostHealth, PowerAction, WolDevice } from "../types";
import { ConfirmDialog } from "./Modal";

interface DashboardViewProps {
  hosts: Host[];
  onOpenTerminal: (hostId: number, cwd?: string) => void;
  onOpenHostTab?: (hostId: number, tab: "docker" | "proxmox" | "files" | "gpio") => void;
  onGoToSettings: () => void;
}

type AutoRefreshSec = 0 | 15 | 30;

function usageBarClass(pct: number, defaultCls: string): string {
  if (pct >= 90) return "bg-rose-500";
  if (pct >= 80) return "bg-amber-500";
  return defaultCls;
}

function tempTextClass(temp: number | null | undefined): string {
  if (temp === null || temp === undefined) return "text-slate-800 dark:text-slate-200";
  if (temp >= 80) return "text-rose-600 dark:text-rose-400 font-semibold";
  if (temp >= 70) return "text-amber-600 dark:text-amber-400 font-semibold";
  return "text-slate-800 dark:text-slate-200";
}

function usageStrokeClass(pct: number): string {
  if (pct >= 90) return "stroke-rose-500";
  if (pct >= 80) return "stroke-amber-500";
  return "stroke-indigo-500 dark:stroke-cyan-400";
}

function DiskRing({
  mount,
  usedGb,
  totalGb,
  pct,
}: {
  mount: string;
  usedGb: number;
  totalGb: number;
  pct: number;
}) {
  const clamped = Math.max(0, Math.min(100, pct));
  const radius = 26;
  const circumference = 2 * Math.PI * radius;
  const offset = circumference - (clamped / 100) * circumference;

  return (
    <div
      className="flex flex-col items-center gap-1 rounded-xl border border-slate-300/70 dark:border-slate-800/80 bg-slate-200/50 dark:bg-slate-950/60 px-2 py-2 min-w-0"
      title={`${mount}: ${usedGb} / ${totalGb} GB (${clamped}%)`}
    >
      <div className="relative h-16 w-16 shrink-0">
        <svg viewBox="0 0 64 64" className="h-16 w-16 -rotate-90" aria-hidden="true">
          <circle
            cx="32"
            cy="32"
            r={radius}
            fill="none"
            strokeWidth="6"
            className="stroke-slate-300 dark:stroke-slate-800"
          />
          <circle
            cx="32"
            cy="32"
            r={radius}
            fill="none"
            strokeWidth="6"
            strokeLinecap="round"
            strokeDasharray={circumference}
            strokeDashoffset={offset}
            className={`${usageStrokeClass(clamped)} transition-all duration-300`}
          />
        </svg>
        <span className="absolute inset-0 flex items-center justify-center font-mono text-xs font-semibold tabular-nums text-slate-900 dark:text-white">
          {clamped}%
        </span>
      </div>
      <div className="text-center min-w-0 leading-tight">
        <div className="font-mono text-[11px] font-semibold text-slate-800 dark:text-slate-200 truncate">
          {mount}
        </div>
        <div className="font-mono text-[10px] text-slate-500 dark:text-slate-400 tabular-nums">
          {usedGb}/{totalGb}G
        </div>
      </div>
    </div>
  );
}

function formatUptime(seconds?: number): string {
  if (!seconds) return "—";
  const days = Math.floor(seconds / 86400);
  const hours = Math.floor((seconds % 86400) / 3600);
  const mins = Math.floor((seconds % 3600) / 60);
  if (days > 0) return `${days}d ${hours}h`;
  if (hours > 0) return `${hours}h ${mins}m`;
  return `${mins}m`;
}

export function DashboardView({
  hosts,
  onOpenTerminal,
  onOpenHostTab,
  onGoToSettings,
}: DashboardViewProps) {
  const [healthMap, setHealthMap] = useState<Record<number, HostHealth>>({});
  const [loadingMap, setLoadingMap] = useState<Record<number, boolean>>({});
  const [wolDevices, setWolDevices] = useState<WolDevice[]>([]);
  const [wolOnlineMap, setWolOnlineMap] = useState<Record<number, boolean>>({});
  const [wolBusyMap, setWolBusyMap] = useState<Record<number, boolean>>({});
  const [wakingDevices, setWakingDevices] = useState<Record<number, boolean>>({});
  const [wolError, setWolError] = useState("");
  const [powerConfirm, setPowerConfirm] = useState<{
    host: Host;
    action: PowerAction;
  } | null>(null);
  const [powerBusyId, setPowerBusyId] = useState<number | null>(null);
  const [expandedDiskHosts, setExpandedDiskHosts] = useState<Record<number, boolean>>({});
  const [autoRefreshSec, setAutoRefreshSec] = useState<AutoRefreshSec>(0);
  const { layout, featuredHostId } = useDashboardLayout();
  const controllersRef = useRef<Map<number, AbortController>>(new Map());
  const pollTimersRef = useRef<Map<number, number>>(new Map());

  const wolByHostId = new Map<number, WolDevice>();
  const standaloneWol: WolDevice[] = [];
  for (const d of wolDevices) {
    if (d.host_id !== null) {
      wolByHostId.set(d.host_id, d);
    } else {
      standaloneWol.push(d);
    }
  }

  const refreshWolDevices = useCallback(async (signal?: AbortSignal) => {
    try {
      const list = await apiListWolDevices(signal);
      if (!signal?.aborted) setWolDevices(list);
    } catch {
      // Ignore transient WoL list errors on dashboard load
    }
  }, []);

  const probeWol = useCallback(async (deviceId: number) => {
    setWolBusyMap((prev) => ({ ...prev, [deviceId]: true }));
    try {
      const res = await apiProbeWolDevice(deviceId);
      setWolOnlineMap((prev) => ({ ...prev, [deviceId]: res.online }));
      return res.online;
    } catch {
      return false;
    } finally {
      setWolBusyMap((prev) => ({ ...prev, [deviceId]: false }));
    }
  }, []);

  const refreshHost = useCallback(async (hostId: number) => {
    controllersRef.current.get(hostId)?.abort();
    const controller = new AbortController();
    controllersRef.current.set(hostId, controller);
    setLoadingMap((prev) => ({ ...prev, [hostId]: true }));
    try {
      const data = await apiGetHostHealth(hostId, controller.signal);
      if (controller.signal.aborted) return;
      setHealthMap((prev) => ({ ...prev, [hostId]: data }));
    } catch (err) {
      if (isAbortError(err) || controller.signal.aborted) return;
      setHealthMap((prev) => ({
        ...prev,
        [hostId]: {
          online: false,
          error: err instanceof Error ? err.message : "Failed to fetch health",
        },
      }));
    } finally {
      if (controllersRef.current.get(hostId) === controller) {
        setLoadingMap((prev) => ({ ...prev, [hostId]: false }));
      }
    }
  }, []);

  const refreshAll = useCallback(() => {
    hosts.forEach((h) => {
      void refreshHost(h.id);
    });
  }, [hosts, refreshHost]);

  useEffect(() => {
    refreshAll();
    const wolCtrl = new AbortController();
    void refreshWolDevices(wolCtrl.signal);
    const controllers = controllersRef.current;
    const pollTimers = pollTimersRef.current;
    return () => {
      wolCtrl.abort();
      controllers.forEach((ctrl) => ctrl.abort());
      controllers.clear();
      pollTimers.forEach((timerId) => window.clearInterval(timerId));
      pollTimers.clear();
    };
  }, [refreshAll, refreshWolDevices]);

  const handleWake = useCallback(
    async (device: WolDevice) => {
      setWolError("");
      setWakingDevices((prev) => ({ ...prev, [device.id]: true }));
      try {
        await apiWakeWolDevice(device.id);
      } catch (err) {
        setWakingDevices((prev) => ({ ...prev, [device.id]: false }));
        setWolError(err instanceof Error ? err.message : "Failed to send Wake-on-LAN packet");
        return;
      }

      const existing = pollTimersRef.current.get(device.id);
      if (existing) window.clearInterval(existing);

      let attempts = 0;
      const maxAttempts = 12;
      const timerId = window.setInterval(async () => {
        attempts += 1;
        const online = await probeWol(device.id);
        if (online) {
          window.clearInterval(timerId);
          pollTimersRef.current.delete(device.id);
          setWakingDevices((prev) => ({ ...prev, [device.id]: false }));
          if (device.host_id !== null) {
            void refreshHost(device.host_id);
          }
          return;
        }
        if (attempts >= maxAttempts) {
          window.clearInterval(timerId);
          pollTimersRef.current.delete(device.id);
          setWakingDevices((prev) => ({ ...prev, [device.id]: false }));
        }
      }, 3000);
      pollTimersRef.current.set(device.id, timerId);
    },
    [probeWol, refreshHost]
  );

  const handlePowerConfirm = useCallback(async () => {
    if (!powerConfirm) return;
    const { host, action } = powerConfirm;
    setPowerConfirm(null);
    setWolError("");
    setPowerBusyId(host.id);
    try {
      await apiHostPowerAction(host.id, action);
      setHealthMap((prev) => ({
        ...prev,
        [host.id]: { online: false, error: `Power action '${action}' sent` },
      }));
    } catch (err) {
      setWolError(err instanceof Error ? err.message : `Failed to ${action} ${host.name}`);
    } finally {
      setPowerBusyId(null);
    }
  }, [powerConfirm]);

  useEffect(() => {
    if (autoRefreshSec === 0 || hosts.length === 0) return;
    const id = window.setInterval(() => {
      if (!document.hidden) {
        refreshAll();
      }
    }, autoRefreshSec * 1000);
    return () => window.clearInterval(id);
  }, [autoRefreshSec, hosts.length, refreshAll]);

  if (hosts.length === 0) {
    return (
      <div className="rounded-2xl border border-dashed border-slate-300 dark:border-slate-800 bg-slate-100/80 dark:bg-slate-900/50 p-8 text-center">
        <Server className="mx-auto h-10 w-10 text-slate-400 dark:text-slate-500" aria-hidden="true" />
        <h2 className="mt-3 text-lg font-semibold text-slate-900 dark:text-white">
          No hosts configured yet
        </h2>
        <p className="mt-1 text-sm text-slate-600 dark:text-slate-400">
          Add your homelab nodes (e.g. node-1, server-2) to monitor health and open SSH terminals.
        </p>
        <button
          type="button"
          onClick={onGoToSettings}
          className="mt-4 rounded-lg bg-cyan-600 px-4 py-2 text-sm font-medium text-white hover:bg-cyan-500 transition"
        >
          Add First Host
        </button>
      </div>
    );
  }

  const isAutoHero = (host: Host): boolean => {
    const h = healthMap[host.id];
    return (
      host.os_family === "windows" ||
      (h?.gpus?.length ?? 0) > 0 ||
      (h?.disks?.length ?? 0) > 2
    );
  };

  let featuredHost: Host | null = null;
  if (layout === "hero" && hosts.length > 0) {
    if (featuredHostId !== null) {
      featuredHost = hosts.find((h) => h.id === featuredHostId) ?? null;
    }
    if (!featuredHost) {
      featuredHost = hosts.find(isAutoHero) ?? null;
    }
  }
  const heroHosts = featuredHost ? [featuredHost] : [];
  const serverHosts = featuredHost
    ? hosts.filter((host) => host.id !== featuredHost!.id)
    : hosts;

  const renderHostCard = (host: Host, isHero: boolean) => {
    const h = healthMap[host.id];
    const isLoading = loadingMap[host.id];
    const wol = wolByHostId.get(host.id);
    const isWaking = wol ? Boolean(wakingDevices[wol.id]) : false;
    const memPct =
      h?.mem_total_mb && h.mem_used_mb !== undefined
        ? Math.round((h.mem_used_mb / h.mem_total_mb) * 100)
        : 0;
    const allDisks = h?.disks ?? [];
    const disksExpanded = Boolean(expandedDiskHosts[host.id]);
    const isCompact = layout === "compact";
    const visibleDisks =
      isCompact && !disksExpanded && allDisks.length > 1 ? allDisks.slice(0, 1) : allDisks;
    const hiddenDiskCount = isCompact ? Math.max(0, allDisks.length - visibleDisks.length) : 0;

    return (
      <div
        key={host.id}
        className={`rounded-2xl border p-4 flex flex-col justify-between gap-4 shadow-sm dark:shadow-none ${
          isHero
            ? "border-cyan-500/45 dark:border-cyan-500/40 ring-1 ring-cyan-500/20 bg-gradient-to-br from-slate-100 to-cyan-50/50 dark:from-slate-900 dark:to-cyan-950/20"
            : "border-slate-300/90 dark:border-slate-800 bg-slate-100 dark:bg-slate-900"
        }`}
      >
        <div>
          <div className="flex items-start justify-between gap-2">
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2">
                <h3 className="font-semibold text-slate-900 dark:text-white">{host.name}</h3>
                {isLoading ? (
                  <span className="text-xs text-slate-500">checking...</span>
                ) : h?.online ? (
                  <span className="inline-flex items-center gap-1 rounded-full bg-emerald-100 dark:bg-emerald-950 px-2 py-0.5 text-[11px] font-medium text-emerald-700 dark:text-emerald-400">
                    <span className="h-1.5 w-1.5 rounded-full bg-emerald-500 dark:bg-emerald-400" />
                    online
                  </span>
                ) : isWaking ? (
                  <span className="inline-flex items-center gap-1 rounded-full bg-cyan-100 dark:bg-cyan-950 px-2 py-0.5 text-[11px] font-medium text-cyan-700 dark:text-cyan-300">
                    <span className="h-1.5 w-1.5 rounded-full bg-cyan-500 animate-pulse" />
                    waking...
                  </span>
                ) : wol ? (
                  <span className="inline-flex items-center gap-1 rounded-full bg-amber-100 dark:bg-amber-950 px-2 py-0.5 text-[11px] font-medium text-amber-800 dark:text-amber-300">
                    <span className="h-1.5 w-1.5 rounded-full bg-amber-500 dark:bg-amber-400" />
                    sleeping
                  </span>
                ) : (
                  <span className="inline-flex items-center gap-1 rounded-full bg-rose-100 dark:bg-rose-950 px-2 py-0.5 text-[11px] font-medium text-rose-700 dark:text-rose-400">
                    <span className="h-1.5 w-1.5 rounded-full bg-rose-500 dark:bg-rose-400" />
                    offline
                  </span>
                )}
              </div>
              <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5 truncate">
                {host.username}@{host.hostname}:{host.port}
              </p>
              <div className="flex flex-wrap items-center gap-1 mt-1.5">
                <span className="rounded bg-slate-200/80 dark:bg-slate-800 px-1.5 py-0.5 text-[10px] font-medium uppercase text-slate-600 dark:text-slate-400">
                  {host.os_family}
                </span>
                {host.has_docker && (
                  <button
                    type="button"
                    onClick={() => onOpenHostTab?.(host.id, "docker")}
                    className="rounded bg-sky-100 dark:bg-sky-950/80 px-1.5 py-0.5 text-[10px] font-medium text-sky-700 dark:text-sky-300 hover:ring-1 hover:ring-sky-400 transition"
                  >
                    Docker
                  </button>
                )}
                {host.has_proxmox && (
                  <button
                    type="button"
                    onClick={() => onOpenHostTab?.(host.id, "proxmox")}
                    className="rounded bg-amber-100 dark:bg-amber-950/80 px-1.5 py-0.5 text-[10px] font-medium text-amber-800 dark:text-amber-300 hover:ring-1 hover:ring-amber-400 transition"
                  >
                    Proxmox
                  </button>
                )}
                {host.has_gpio && (
                  <button
                    type="button"
                    onClick={() => onOpenHostTab?.(host.id, "gpio")}
                    className="rounded bg-emerald-100 dark:bg-emerald-950/80 px-1.5 py-0.5 text-[10px] font-medium text-emerald-700 dark:text-emerald-300 hover:ring-1 hover:ring-emerald-400 transition"
                  >
                    GPIO
                  </button>
                )}
              </div>
            </div>

            <button
              type="button"
              onClick={() => void refreshHost(host.id)}
              title="Refresh host"
              aria-label={`Refresh ${host.name}`}
              className="rounded-lg p-1.5 text-slate-500 dark:text-slate-400 hover:bg-slate-200/80 dark:hover:bg-slate-800 hover:text-cyan-600 dark:hover:text-cyan-400 transition"
            >
              <FluentSync
                className={`h-3.5 w-3.5 ${isLoading ? "animate-spin" : ""}`}
                aria-hidden="true"
              />
            </button>
          </div>

          {h?.online ? (
            <div className="mt-4 space-y-3 text-xs">
              <div
                className={
                  isHero ? "grid grid-cols-1 gap-4 lg:grid-cols-2 items-center" : "space-y-3"
                }
              >
                <div className="space-y-3">
                  <div className="grid grid-cols-3 gap-2 rounded-xl bg-slate-200/60 dark:bg-slate-950 border border-slate-300/80 dark:border-slate-800/60 p-2.5">
                    <div>
                      <span className="text-slate-500 block">
                        {h.cpu_pct !== null && h.cpu_pct !== undefined ? "CPU" : "Load (1m)"}
                      </span>
                      <span
                        className={`font-medium ${
                          h.cpu_pct !== null && h.cpu_pct !== undefined
                            ? h.cpu_pct >= 90
                              ? "text-rose-600 dark:text-rose-400"
                              : h.cpu_pct >= 80
                                ? "text-amber-600 dark:text-amber-400"
                                : "text-slate-800 dark:text-slate-200"
                            : h.load_1m !== undefined && h.cpu_cores && h.load_1m > h.cpu_cores
                              ? "text-amber-600 dark:text-amber-400"
                              : "text-slate-800 dark:text-slate-200"
                        }`}
                      >
                        {h.cpu_pct !== null && h.cpu_pct !== undefined
                          ? `${h.cpu_pct}% / ${h.cpu_cores}c`
                          : `${h.load_1m?.toFixed(2)} / ${h.cpu_cores}c`}
                      </span>
                    </div>
                    <div>
                      <span className="text-slate-500 block">Uptime</span>
                      <span className="font-medium text-slate-800 dark:text-slate-200">
                        {formatUptime(h.uptime_seconds)}
                      </span>
                    </div>
                    <div>
                      <span className="text-slate-500 flex items-center gap-1">
                        <Thermometer className="h-3 w-3" /> Temp
                      </span>
                      <span className={`font-medium ${tempTextClass(h.temp_c)}`}>
                        {h.temp_c !== null && h.temp_c !== undefined ? `${h.temp_c}°C` : "—"}
                      </span>
                    </div>
                  </div>

                  <div>
                    <div className="flex justify-between text-slate-600 dark:text-slate-400 mb-1">
                      <span>RAM</span>
                      <span className="tabular-nums">
                        {h.mem_used_mb} / {h.mem_total_mb} MB ({memPct}%)
                      </span>
                    </div>
                    <div className="h-1.5 w-full rounded-full bg-slate-200 dark:bg-slate-800 overflow-hidden">
                      <div
                        className={`h-full transition-all ${usageBarClass(memPct, "bg-cyan-500")}`}
                        style={{ width: `${Math.min(100, memPct)}%` }}
                      />
                    </div>
                  </div>
                </div>

                <div className="space-y-2">
                  {allDisks.length > 0 ? (
                    <>
                      {isHero && allDisks.length > 2 ? (
                        <>
                          <div className="hidden sm:grid sm:grid-cols-4 gap-2">
                            {allDisks.map((d) => (
                              <DiskRing
                                key={d.mount}
                                mount={d.mount}
                                usedGb={d.used_gb}
                                totalGb={d.total_gb}
                                pct={d.pct}
                              />
                            ))}
                          </div>
                          <div className="grid grid-cols-2 gap-x-4 gap-y-2 sm:hidden">
                            {allDisks.map((d) => (
                              <div key={d.mount} className="min-w-0">
                                <div className="flex justify-between text-slate-600 dark:text-slate-400 mb-1 gap-1.5">
                                  <span className="font-mono truncate" title={d.mount}>
                                    {d.mount}
                                  </span>
                                  <span className="shrink-0 tabular-nums text-[11px]">
                                    {d.used_gb}/{d.total_gb}G ({d.pct}%)
                                  </span>
                                </div>
                                <div className="h-1.5 w-full rounded-full bg-slate-200 dark:bg-slate-800 overflow-hidden">
                                  <div
                                    className={`h-full transition-all ${usageBarClass(d.pct, "bg-indigo-500")}`}
                                    style={{ width: `${Math.min(100, d.pct)}%` }}
                                  />
                                </div>
                              </div>
                            ))}
                          </div>
                        </>
                      ) : (
                        <div
                          className={
                            visibleDisks.length > 1
                              ? "grid grid-cols-2 gap-x-4 gap-y-2"
                              : "space-y-2"
                          }
                        >
                          {visibleDisks.map((d) => (
                            <div key={d.mount} className="min-w-0">
                              <div className="flex justify-between text-slate-600 dark:text-slate-400 mb-1 gap-1.5">
                                <span className="font-mono truncate" title={d.mount}>
                                  {allDisks.length === 1 ? `Disk (${d.mount})` : d.mount}
                                </span>
                                <span className="shrink-0 tabular-nums text-[11px]">
                                  {d.used_gb}/{d.total_gb}G ({d.pct}%)
                                </span>
                              </div>
                              <div className="h-1.5 w-full rounded-full bg-slate-200 dark:bg-slate-800 overflow-hidden">
                                <div
                                  className={`h-full transition-all ${usageBarClass(d.pct, "bg-indigo-500")}`}
                                  style={{ width: `${Math.min(100, d.pct)}%` }}
                                />
                              </div>
                            </div>
                          ))}
                        </div>
                      )}
                      {isCompact && allDisks.length > 1 && (
                        <button
                          type="button"
                          onClick={() =>
                            setExpandedDiskHosts((prev) => ({
                              ...prev,
                              [host.id]: !prev[host.id],
                            }))
                          }
                          className="text-[11px] font-medium text-cyan-700 dark:text-cyan-400 hover:underline"
                        >
                          {disksExpanded ? "Hide extra disks" : `+${hiddenDiskCount} more disks`}
                        </button>
                      )}
                    </>
                  ) : (
                    <div>
                      <div className="flex justify-between text-slate-600 dark:text-slate-400 mb-1">
                        <span>Disk (/)</span>
                        <span className="tabular-nums">
                          {h.disk_used_gb} / {h.disk_total_gb} GB ({h.disk_pct}%)
                        </span>
                      </div>
                      <div className="h-1.5 w-full rounded-full bg-slate-200 dark:bg-slate-800 overflow-hidden">
                        <div
                          className={`h-full transition-all ${usageBarClass(h.disk_pct ?? 0, "bg-indigo-500")}`}
                          style={{ width: `${Math.min(100, h.disk_pct ?? 0)}%` }}
                        />
                      </div>
                    </div>
                  )}

                  {h.zfs_pools && h.zfs_pools.length > 0 && (
                    <div className="flex flex-wrap gap-1.5 pt-0.5">
                      {h.zfs_pools.map((pool) => {
                        const healthy = pool.health.toUpperCase() === "ONLINE";
                        return (
                          <span
                            key={pool.name}
                            title={`ZFS ${pool.name}: ${pool.alloc} / ${pool.size} (${pool.cap})`}
                            className={`inline-flex items-center gap-1 rounded-md border px-2 py-0.5 font-mono text-[10px] ${
                              healthy
                                ? "border-emerald-300 dark:border-emerald-800/60 bg-emerald-50 dark:bg-emerald-950/40 text-emerald-800 dark:text-emerald-300"
                                : "border-rose-300 dark:border-rose-800/60 bg-rose-50 dark:bg-rose-950/40 text-rose-800 dark:text-rose-300"
                            }`}
                          >
                            ZFS:{pool.name} {pool.health} ({pool.cap})
                          </span>
                        );
                      })}
                    </div>
                  )}
                </div>
              </div>

              {h.gpus && h.gpus.length > 0 && (
                <div className="space-y-2">
                  {h.gpus.map((gpu, idx) => {
                    const vramPct =
                      gpu.mem_total_mb > 0
                        ? Math.round((gpu.mem_used_mb / gpu.mem_total_mb) * 100)
                        : 0;
                    if (isCompact) {
                      return (
                        <div
                          key={`${gpu.name}-${idx}`}
                          className="flex items-center justify-between gap-2 rounded-lg border border-slate-300/80 dark:border-slate-800/70 bg-slate-200/50 dark:bg-slate-950/70 px-2.5 py-1.5 text-[11px]"
                        >
                          <span className="inline-flex items-center gap-1 font-medium text-slate-800 dark:text-slate-200 truncate">
                            <Cpu className="h-3 w-3 text-emerald-500 shrink-0" aria-hidden="true" />
                            <span className="truncate">{gpu.name}</span>
                          </span>
                          <span className="shrink-0 font-mono text-slate-600 dark:text-slate-400">
                            {gpu.util_pct}% ·{" "}
                            <span className={tempTextClass(gpu.temp_c)}>{gpu.temp_c}°C</span> ·{" "}
                            {(gpu.mem_used_mb / 1024).toFixed(1)}/
                            {(gpu.mem_total_mb / 1024).toFixed(0)}G
                          </span>
                        </div>
                      );
                    }
                    return (
                      <div
                        key={`${gpu.name}-${idx}`}
                        className="rounded-xl border border-slate-300/80 dark:border-slate-800/70 bg-slate-200/50 dark:bg-slate-950/70 p-2.5 space-y-1.5"
                      >
                        <div className="flex items-center justify-between gap-2">
                          <span className="inline-flex items-center gap-1.5 font-medium text-slate-800 dark:text-slate-200 truncate">
                            <Cpu className="h-3.5 w-3.5 text-emerald-500 shrink-0" aria-hidden="true" />
                            <span className="truncate">{gpu.name}</span>
                          </span>
                          <span className="shrink-0 font-mono text-[11px] text-slate-600 dark:text-slate-400">
                            {gpu.util_pct}% •{" "}
                            <span className={tempTextClass(gpu.temp_c)}>{gpu.temp_c}°C</span>
                          </span>
                        </div>
                        <div>
                          <div className="flex justify-between text-[11px] text-slate-600 dark:text-slate-400 mb-0.5">
                            <span>VRAM</span>
                            <span className="tabular-nums">
                              {gpu.mem_used_mb} / {gpu.mem_total_mb} MB ({vramPct}%)
                            </span>
                          </div>
                          <div className="h-1.5 w-full rounded-full bg-slate-300/70 dark:bg-slate-800 overflow-hidden">
                            <div
                              className={`h-full transition-all ${usageBarClass(vramPct, "bg-emerald-500")}`}
                              style={{ width: `${Math.min(100, vramPct)}%` }}
                            />
                          </div>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          ) : h?.error && !wol ? (
            <p className="mt-3 rounded-lg bg-rose-50 dark:bg-rose-950/40 border border-rose-200 dark:border-rose-900/50 p-2 text-xs text-rose-700 dark:text-rose-300 break-all">
              {h.error}
            </p>
          ) : h?.error && wol ? (
            <p className="mt-3 rounded-lg bg-amber-50 dark:bg-amber-950/30 border border-amber-200 dark:border-amber-900/40 p-2 text-xs text-amber-800 dark:text-amber-300">
              {isWaking
                ? "Magic packet sent — waiting for host to come online..."
                : "Host is asleep or unreachable. Click Wake to send a magic packet."}
            </p>
          ) : null}
        </div>

        <div className="flex items-center gap-2">
          {wol && !h?.online && (
            <button
              type="button"
              disabled={!wol.relay_host_id || isWaking}
              onClick={() => void handleWake(wol)}
              className="inline-flex items-center justify-center gap-1.5 rounded-xl bg-amber-500/20 px-3 py-2 text-xs font-medium text-amber-800 dark:text-amber-300 hover:bg-amber-500 hover:text-white disabled:opacity-50 transition"
            >
              <Power className="h-3.5 w-3.5" aria-hidden="true" />
              {isWaking ? "Waking..." : "Wake"}
            </button>
          )}
          <button
            type="button"
            onClick={() => onOpenTerminal(host.id)}
            className="flex-1 inline-flex items-center justify-center gap-2 rounded-xl bg-slate-200/80 dark:bg-slate-800 px-3 py-2 text-xs font-medium text-slate-800 dark:text-white hover:bg-cyan-600 hover:text-white transition"
          >
            <FluentTerminal className="h-3.5 w-3.5" aria-hidden="true" />
            Terminal
          </button>
          <button
            type="button"
            onClick={() => onOpenHostTab?.(host.id, "files")}
            className="inline-flex items-center justify-center gap-1.5 rounded-xl border border-slate-300 dark:border-slate-700 bg-slate-200/50 dark:bg-slate-950 px-3 py-2 text-xs font-medium text-slate-700 dark:text-slate-200 hover:border-cyan-500 hover:text-cyan-700 dark:hover:text-cyan-300 transition"
          >
            <FolderOpen className="h-3.5 w-3.5" aria-hidden="true" />
            Files
          </button>
          {host.os_family === "windows" && h?.online && (
            <div className="flex items-center gap-1 shrink-0">
              <button
                type="button"
                disabled={powerBusyId === host.id}
                onClick={() => setPowerConfirm({ host, action: "sleep" })}
                title="Suspend (Sleep)"
                aria-label={`Sleep ${host.name}`}
                className="rounded-xl border border-slate-300 dark:border-slate-700 bg-slate-200/50 dark:bg-slate-950 p-2 text-amber-700 dark:text-amber-300 hover:border-amber-500 disabled:opacity-50 transition"
              >
                <Moon className="h-3.5 w-3.5" aria-hidden="true" />
              </button>
              <button
                type="button"
                disabled={powerBusyId === host.id}
                onClick={() => setPowerConfirm({ host, action: "reboot" })}
                title="Reboot"
                aria-label={`Reboot ${host.name}`}
                className="rounded-xl border border-slate-300 dark:border-slate-700 bg-slate-200/50 dark:bg-slate-950 p-2 text-slate-700 dark:text-slate-300 hover:border-cyan-500 disabled:opacity-50 transition"
              >
                <RotateCw className="h-3.5 w-3.5" aria-hidden="true" />
              </button>
              <button
                type="button"
                disabled={powerBusyId === host.id}
                onClick={() => setPowerConfirm({ host, action: "shutdown" })}
                title="Shutdown"
                aria-label={`Shutdown ${host.name}`}
                className="rounded-xl border border-slate-300 dark:border-slate-700 bg-slate-200/50 dark:bg-slate-950 p-2 text-rose-700 dark:text-rose-400 hover:border-rose-500 disabled:opacity-50 transition"
              >
                <Power className="h-3.5 w-3.5" aria-hidden="true" />
              </button>
            </div>
          )}
        </div>
      </div>
    );
  };

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between">
        <div>
          <h2 className="text-lg font-semibold text-slate-900 dark:text-white">Homelab Nodes</h2>
          <p className="text-xs text-slate-500 dark:text-slate-400">
            Lightweight SSH health checks
          </p>
        </div>
        <div className="flex items-center gap-2">
          <div
            role="group"
            aria-label="Auto refresh interval"
            className="inline-flex items-center rounded-lg border border-slate-300 dark:border-slate-700 bg-slate-100 dark:bg-slate-900 p-0.5 text-[11px]"
          >
            {([0, 15, 30] as const).map((sec) => (
              <button
                key={sec}
                type="button"
                onClick={() => setAutoRefreshSec(sec)}
                aria-pressed={autoRefreshSec === sec}
                className={`rounded-md px-2 py-1 font-medium transition ${
                  autoRefreshSec === sec
                    ? "bg-cyan-600 text-white"
                    : "text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white"
                }`}
              >
                {sec === 0 ? "Off" : `${sec}s`}
              </button>
            ))}
          </div>
          <button
            type="button"
            onClick={refreshAll}
            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 dark:border-slate-700 bg-slate-100 dark:bg-slate-900 px-3 py-1.5 text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-200/80 dark:hover:bg-slate-800 transition"
          >
            <FluentSync
              className="h-3.5 w-3.5 text-cyan-600 dark:text-cyan-400"
              aria-hidden="true"
            />
            Refresh All
          </button>
        </div>
      </div>

      {heroHosts.length > 0 && (
        <div className="space-y-4">
          {heroHosts.map((host) => renderHostCard(host, true))}
        </div>
      )}

      {serverHosts.length > 0 && (
        <div
          className={`grid grid-cols-1 gap-4 ${
            layout === "hero" ? "items-start " : ""
          }${
            serverHosts.length === 3
              ? "md:grid-cols-2 lg:grid-cols-3"
              : serverHosts.length === 4
                ? "md:grid-cols-2"
                : "md:grid-cols-2 xl:grid-cols-3"
          }`}
        >
          {serverHosts.map((host) => renderHostCard(host, false))}
        </div>
      )}

      {wolError && (
        <div className="rounded-xl border border-rose-300 dark:border-rose-900/60 bg-rose-50 dark:bg-rose-950/40 px-3 py-2 text-xs text-rose-700 dark:text-rose-300">
          {wolError}
        </div>
      )}

      {standaloneWol.length > 0 && (
        <div className="space-y-2.5 pt-2">
          <div>
            <h3 className="text-sm font-semibold text-slate-900 dark:text-white">
              Wake-on-LAN Devices
            </h3>
            <p className="text-xs text-slate-500 dark:text-slate-400">
              Standalone devices woken via SSH relay
            </p>
          </div>
          <div className="grid grid-cols-1 gap-3 md:grid-cols-2 xl:grid-cols-3">
            {standaloneWol.map((d) => {
              const online = wolOnlineMap[d.id];
              const isWaking = Boolean(wakingDevices[d.id]);
              const isChecking = Boolean(wolBusyMap[d.id]);
              return (
                <div
                  key={d.id}
                  className="rounded-2xl border border-slate-300/90 dark:border-slate-800 bg-slate-100 dark:bg-slate-900 p-4 flex items-center justify-between gap-3 shadow-sm dark:shadow-none"
                >
                  <div className="min-w-0">
                    <div className="flex items-center gap-2">
                      <span className="font-semibold text-sm text-slate-900 dark:text-white truncate">
                        {d.name}
                      </span>
                      {isWaking ? (
                        <span className="rounded-full bg-cyan-100 dark:bg-cyan-950 px-2 py-0.5 text-[10px] font-medium text-cyan-700 dark:text-cyan-300">
                          waking...
                        </span>
                      ) : online === true ? (
                        <span className="rounded-full bg-emerald-100 dark:bg-emerald-950 px-2 py-0.5 text-[10px] font-medium text-emerald-700 dark:text-emerald-400">
                          online
                        </span>
                      ) : online === false ? (
                        <span className="rounded-full bg-amber-100 dark:bg-amber-950 px-2 py-0.5 text-[10px] font-medium text-amber-800 dark:text-amber-300">
                          sleeping
                        </span>
                      ) : null}
                    </div>
                    <p className="text-[11px] font-mono text-slate-500 dark:text-slate-400 mt-0.5 truncate">
                      {d.mac_address}
                      {d.ip_address ? ` • ${d.ip_address}` : ""}
                    </p>
                  </div>
                  <div className="flex items-center gap-1.5 shrink-0">
                    {d.ip_address && (
                      <button
                        type="button"
                        disabled={isChecking}
                        onClick={() => void probeWol(d.id)}
                        className="rounded-lg border border-slate-300 dark:border-slate-700 px-2.5 py-1.5 text-[11px] font-medium text-slate-600 dark:text-slate-300 hover:border-cyan-500 disabled:opacity-50 transition"
                      >
                        {isChecking ? "..." : "Ping"}
                      </button>
                    )}
                    <button
                      type="button"
                      disabled={!d.relay_host_id || isWaking}
                      onClick={() => void handleWake(d)}
                      className="inline-flex items-center gap-1 rounded-lg bg-amber-500/20 px-2.5 py-1.5 text-[11px] font-medium text-amber-800 dark:text-amber-300 hover:bg-amber-500 hover:text-white disabled:opacity-50 transition"
                    >
                      <Power className="h-3.5 w-3.5" aria-hidden="true" />
                      Wake
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}
      <ConfirmDialog
        open={powerConfirm !== null}
        title={
          powerConfirm
            ? `${powerConfirm.action.charAt(0).toUpperCase() + powerConfirm.action.slice(1)} ${powerConfirm.host.name}`
            : ""
        }
        message={
          powerConfirm
            ? `Are you sure you want to ${powerConfirm.action} Windows host "${powerConfirm.host.name}" (${powerConfirm.host.hostname})?`
            : ""
        }
        confirmLabel={
          powerConfirm
            ? powerConfirm.action.charAt(0).toUpperCase() + powerConfirm.action.slice(1)
            : "Confirm"
        }
        variant={powerConfirm?.action === "shutdown" ? "danger" : "warning"}
        onConfirm={() => void handlePowerConfirm()}
        onCancel={() => setPowerConfirm(null)}
      />
    </div>
  );
}
