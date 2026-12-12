import { useCallback, useEffect, useRef, useState } from "react";
import {
  FluentSync,
  FluentTerminal,
} from "@react-symbols/icons/fluent";
import { Server, Thermometer } from "lucide-react";
import { apiGetHostHealth, isAbortError } from "../api";
import type { Host, HostHealth } from "../types";

interface DashboardViewProps {
  hosts: Host[];
  onOpenTerminal: (hostId: number, cwd?: string) => void;
  onGoToSettings: () => void;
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
  onGoToSettings,
}: DashboardViewProps) {
  const [healthMap, setHealthMap] = useState<Record<number, HostHealth>>({});
  const [loadingMap, setLoadingMap] = useState<Record<number, boolean>>({});
  const controllersRef = useRef<Map<number, AbortController>>(new Map());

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
    const controllers = controllersRef.current;
    return () => {
      controllers.forEach((ctrl) => ctrl.abort());
      controllers.clear();
    };
  }, [refreshAll]);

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

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between">
        <div>
          <h2 className="text-lg font-semibold text-slate-900 dark:text-white">Homelab Nodes</h2>
          <p className="text-xs text-slate-500 dark:text-slate-400">
            Lightweight SSH health checks
          </p>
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

      <div className="grid grid-cols-1 gap-4 md:grid-cols-2 xl:grid-cols-3">
        {hosts.map((host) => {
          const h = healthMap[host.id];
          const isLoading = loadingMap[host.id];
          const memPct =
            h?.mem_total_mb && h.mem_used_mb !== undefined
              ? Math.round((h.mem_used_mb / h.mem_total_mb) * 100)
              : 0;

          return (
            <div
              key={host.id}
              className="rounded-2xl border border-slate-300/90 dark:border-slate-800 bg-slate-100 dark:bg-slate-900 p-4 flex flex-col justify-between gap-4 shadow-sm dark:shadow-none"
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
                        <span className="rounded bg-sky-100 dark:bg-sky-950/80 px-1.5 py-0.5 text-[10px] font-medium text-sky-700 dark:text-sky-300">
                          Docker
                        </span>
                      )}
                      {host.has_proxmox && (
                        <span className="rounded bg-amber-100 dark:bg-amber-950/80 px-1.5 py-0.5 text-[10px] font-medium text-amber-800 dark:text-amber-300">
                          Proxmox
                        </span>
                      )}
                      {host.has_gpio && (
                        <span className="rounded bg-emerald-100 dark:bg-emerald-950/80 px-1.5 py-0.5 text-[10px] font-medium text-emerald-700 dark:text-emerald-300">
                          GPIO
                        </span>
                      )}
                    </div>
                  </div>

                  <button
                    type="button"
                    onClick={() => void refreshHost(host.id)}
                    title="Refresh host"
                    aria-label={`Refresh ${host.name}`}
                    className="rounded-lg p-1.5 text-slate-500 dark:text-slate-400 hover:bg-slate-200 dark:hover:bg-slate-800 hover:text-slate-900 dark:hover:text-white transition"
                  >
                    <FluentSync
                      className={`h-4 w-4 ${isLoading ? "animate-spin text-cyan-600 dark:text-cyan-400" : ""}`}
                      aria-hidden="true"
                    />
                  </button>
                </div>

                {h?.online ? (
                  <div className="mt-4 space-y-3 text-xs">
                    <div className="grid grid-cols-3 gap-2 rounded-xl bg-slate-200/60 dark:bg-slate-950 border border-slate-300/80 dark:border-slate-800/60 p-2.5">
                      <div>
                        <span className="text-slate-500 block">Load (1m)</span>
                        <span className="font-medium text-slate-800 dark:text-slate-200">
                          {h.load_1m?.toFixed(2)} / {h.cpu_cores}c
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
                        <span className="font-medium text-slate-800 dark:text-slate-200">
                          {h.temp_c !== null && h.temp_c !== undefined ? `${h.temp_c}°C` : "—"}
                        </span>
                      </div>
                    </div>

                    <div>
                      <div className="flex justify-between text-slate-600 dark:text-slate-400 mb-1">
                        <span>RAM</span>
                        <span>
                          {h.mem_used_mb} / {h.mem_total_mb} MB ({memPct}%)
                        </span>
                      </div>
                      <div className="h-1.5 w-full rounded-full bg-slate-200 dark:bg-slate-800 overflow-hidden">
                        <div
                          className="h-full bg-cyan-500 transition-all"
                          style={{ width: `${Math.min(100, memPct)}%` }}
                        />
                      </div>
                    </div>

                    <div>
                      <div className="flex justify-between text-slate-600 dark:text-slate-400 mb-1">
                        <span>Disk (/)</span>
                        <span>
                          {h.disk_used_gb} / {h.disk_total_gb} GB ({h.disk_pct}%)
                        </span>
                      </div>
                      <div className="h-1.5 w-full rounded-full bg-slate-200 dark:bg-slate-800 overflow-hidden">
                        <div
                          className="h-full bg-indigo-500 transition-all"
                          style={{ width: `${Math.min(100, h.disk_pct ?? 0)}%` }}
                        />
                      </div>
                    </div>
                  </div>
                ) : h?.error ? (
                  <p className="mt-3 rounded-lg bg-rose-50 dark:bg-rose-950/40 border border-rose-200 dark:border-rose-900/50 p-2 text-xs text-rose-700 dark:text-rose-300 break-all">
                    {h.error}
                  </p>
                ) : null}
              </div>

              <button
                type="button"
                onClick={() => onOpenTerminal(host.id)}
                className="w-full inline-flex items-center justify-center gap-2 rounded-xl bg-slate-200/80 dark:bg-slate-800 px-3 py-2 text-xs font-medium text-slate-800 dark:text-white hover:bg-cyan-600 hover:text-white transition"
              >
                <FluentTerminal className="h-3.5 w-3.5" aria-hidden="true" />
                Open Terminal
              </button>
            </div>
          );
        })}
      </div>
    </div>
  );
}
