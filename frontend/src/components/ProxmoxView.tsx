import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  FluentDebugRestart,
  FluentPlay,
  FluentStop,
  FluentSync,
} from "@react-symbols/icons/fluent";
import { Boxes, Power } from "lucide-react";
import { apiListProxmoxGuests, apiProxmoxGuestAction, isAbortError } from "../api";
import type { Host, ProxmoxAction, ProxmoxGuest, ProxmoxGuestType } from "../types";
import { ConfirmDialog } from "./Modal";

interface ProxmoxViewProps {
  hosts: Host[];
  selectedHostId: number;
  onSelectHostId: (hostId: number) => void;
  onGoToSettings: () => void;
}

type TypeFilter = "all" | ProxmoxGuestType;

function formatUptime(seconds?: number | null): string {
  if (!seconds || seconds <= 0) return "—";
  const days = Math.floor(seconds / 86400);
  const hours = Math.floor((seconds % 86400) / 3600);
  const mins = Math.floor((seconds % 3600) / 60);
  if (days > 0) return `${days}d ${hours}h`;
  if (hours > 0) return `${hours}h ${mins}m`;
  return `${mins}m`;
}

function formatMemory(mb?: number | null): string {
  if (mb === null || mb === undefined) return "—";
  if (mb >= 1024) return `${(mb / 1024).toFixed(1)} GB`;
  return `${mb} MB`;
}

export function ProxmoxView({
  hosts,
  selectedHostId,
  onSelectHostId,
  onGoToSettings,
}: ProxmoxViewProps) {
  const pveHosts = useMemo(() => hosts.filter((h) => h.has_proxmox), [hosts]);
  const activeHost = useMemo(
    () => pveHosts.find((h) => h.id === selectedHostId) ?? pveHosts[0] ?? null,
    [pveHosts, selectedHostId]
  );
  const hostId = activeHost?.id ?? 0;

  const [guests, setGuests] = useState<ProxmoxGuest[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [typeFilter, setTypeFilter] = useState<TypeFilter>("all");
  const [query, setQuery] = useState("");
  const [busyKeys, setBusyKeys] = useState<Set<string>>(() => new Set());
  const [confirmAction, setConfirmAction] = useState<{
    guest: ProxmoxGuest;
    action: Exclude<ProxmoxAction, "start">;
  } | null>(null);

  const abortRef = useRef<AbortController | null>(null);

  const guestKey = (g: Pick<ProxmoxGuest, "type" | "vmid">) => `${g.type}:${g.vmid}`;

  const markBusy = useCallback((key: string, busy: boolean) => {
    setBusyKeys((prev) => {
      const next = new Set(prev);
      if (busy) {
        next.add(key);
      } else {
        next.delete(key);
      }
      return next;
    });
  }, []);

  useEffect(() => {
    setConfirmAction(null);
  }, [hostId]);

  const loadGuests = useCallback(async () => {
    abortRef.current?.abort();
    if (!hostId) {
      setGuests([]);
      setError(null);
      setLoading(false);
      return;
    }
    const controller = new AbortController();
    abortRef.current = controller;
    setLoading(true);
    setError(null);
    try {
      const list = await apiListProxmoxGuests(hostId, controller.signal);
      if (controller.signal.aborted) return;
      setGuests(list);
    } catch (err) {
      if (isAbortError(err) || controller.signal.aborted) return;
      setGuests([]);
      setError(err instanceof Error ? err.message : "Failed to load Proxmox guests");
    } finally {
      if (abortRef.current === controller) {
        setLoading(false);
      }
    }
  }, [hostId]);

  useEffect(() => {
    void loadGuests();
    return () => {
      abortRef.current?.abort();
    };
  }, [loadGuests]);

  async function executeAction(guest: ProxmoxGuest, action: ProxmoxAction) {
    const key = guestKey(guest);
    markBusy(key, true);
    setError(null);
    try {
      await apiProxmoxGuestAction(hostId, guest.type, guest.vmid, action);
      await loadGuests();
    } catch (err) {
      if (!isAbortError(err)) {
        setError(
          err instanceof Error
            ? err.message
            : `Failed to ${action} ${guest.type.toUpperCase()} ${guest.vmid}`
        );
      }
    } finally {
      markBusy(key, false);
    }
  }

  const filteredGuests = useMemo(() => {
    const q = query.trim().toLowerCase();
    return guests.filter((g) => {
      if (typeFilter !== "all" && g.type !== typeFilter) return false;
      if (!q) return true;
      return g.name.toLowerCase().includes(q) || String(g.vmid).includes(q);
    });
  }, [guests, typeFilter, query]);

  const counts = useMemo(() => {
    let qemu = 0;
    let lxc = 0;
    let running = 0;
    for (const g of guests) {
      if (g.type === "qemu") qemu += 1;
      else lxc += 1;
      if (g.status === "running") running += 1;
    }
    return { total: guests.length, qemu, lxc, running };
  }, [guests]);

  if (hosts.length === 0) {
    return (
      <div className="rounded-2xl border border-slate-300/90 dark:border-slate-800 bg-slate-100 dark:bg-slate-900 p-6 text-center text-sm text-slate-600 dark:text-slate-400 space-y-3">
        <p>Add a host in Settings first to manage Proxmox VMs and LXC containers.</p>
        <button
          type="button"
          onClick={onGoToSettings}
          className="rounded-lg bg-cyan-600 px-3.5 py-1.5 text-xs font-medium text-white hover:bg-cyan-500 transition"
        >
          Open Settings → Hosts
        </button>
      </div>
    );
  }

  if (pveHosts.length === 0) {
    return (
      <div className="rounded-2xl border border-slate-300/90 dark:border-slate-800 bg-slate-100 dark:bg-slate-900 p-6 text-center text-sm text-slate-600 dark:text-slate-400 space-y-3">
        <p>
          No hosts have Proxmox enabled yet. Probe capabilities or toggle{" "}
          <span className="font-mono text-slate-900 dark:text-slate-200">Proxmox</span> in{" "}
          <span className="font-medium text-slate-900 dark:text-white">Settings → Hosts</span>.
        </p>
        <button
          type="button"
          onClick={onGoToSettings}
          className="rounded-lg bg-cyan-600 px-3.5 py-1.5 text-xs font-medium text-white hover:bg-cyan-500 transition"
        >
          Configure Hosts
        </button>
      </div>
    );
  }

  const confirmMeta = confirmAction
    ? confirmAction.action === "stop"
      ? {
          title: "Force stop guest?",
          label: "Force Stop",
          variant: "danger" as const,
          note: "This immediately cuts power (hard stop) and may cause data loss if the OS is busy.",
        }
      : confirmAction.action === "shutdown"
        ? {
            title: "Shutdown guest?",
            label: "Shutdown",
            variant: "warning" as const,
            note: "Sends a graceful ACPI / OS shutdown signal.",
          }
        : {
            title: "Reboot guest?",
            label: "Reboot",
            variant: "warning" as const,
            note: "Reboots the guest cleanly.",
          }
    : null;

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-lg font-semibold text-slate-900 dark:text-white flex items-center gap-2">
            <Boxes className="h-5 w-5 text-amber-600 dark:text-amber-400" aria-hidden="true" />
            Proxmox VE
          </h2>
          <p className="text-xs text-slate-500 dark:text-slate-400">
            QEMU virtual machines and LXC containers over SSH ({counts.running}/{counts.total} running)
          </p>
        </div>

        <div className="flex items-center gap-2">
          <select
            aria-label="Select Proxmox host"
            value={hostId}
            onChange={(e) => onSelectHostId(Number(e.target.value))}
            className="rounded-lg border border-slate-300 dark:border-slate-700 bg-slate-100 dark:bg-slate-900 px-2.5 py-1.5 text-xs text-slate-900 dark:text-white focus:border-cyan-500 focus:outline-none focus-visible:ring-2 focus-visible:ring-cyan-500/60"
          >
            {pveHosts.map((h) => (
              <option key={h.id} value={h.id}>
                {h.name}
              </option>
            ))}
          </select>
          <button
            type="button"
            onClick={() => void loadGuests()}
            disabled={loading}
            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 dark:border-slate-700 bg-slate-100 dark:bg-slate-900 px-3 py-1.5 text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-200/80 dark:hover:bg-slate-800 transition"
          >
            <FluentSync
              className={`h-3.5 w-3.5 text-cyan-600 dark:text-cyan-400 ${loading ? "animate-spin" : ""}`}
              aria-hidden="true"
            />
            Refresh
          </button>
        </div>
      </div>

      {/* Filter bar */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div
          role="group"
          aria-label="Filter guest type"
          className="inline-flex items-center gap-1 rounded-xl border border-slate-300/90 dark:border-slate-800 bg-slate-100 dark:bg-slate-900 p-1"
        >
          {(
            [
              { key: "all", label: `All (${counts.total})` },
              { key: "qemu", label: `VMs (${counts.qemu})` },
              { key: "lxc", label: `LXC (${counts.lxc})` },
            ] as const
          ).map((item) => (
            <button
              key={item.key}
              type="button"
              onClick={() => setTypeFilter(item.key)}
              aria-pressed={typeFilter === item.key}
              className={`rounded-lg px-2.5 py-1 text-xs font-medium transition ${
                typeFilter === item.key
                  ? "bg-cyan-600 text-white"
                  : "text-slate-600 dark:text-slate-300 hover:bg-slate-200/80 dark:hover:bg-slate-800"
              }`}
            >
              {item.label}
            </button>
          ))}
        </div>

        <input
          aria-label="Filter Proxmox guests by name or VMID"
          placeholder="Filter by name or VMID..."
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          className="w-full sm:w-64 rounded-lg border border-slate-300 dark:border-slate-700 bg-slate-100 dark:bg-slate-900 px-3 py-1.5 text-xs text-slate-900 dark:text-white focus:border-cyan-500 focus:outline-none focus-visible:ring-2 focus-visible:ring-cyan-500/60"
        />
      </div>

      {error && (
        <div className="rounded-xl border border-rose-300 dark:border-rose-900/50 bg-rose-50 dark:bg-rose-950/50 px-3 py-2 text-xs text-rose-700 dark:text-rose-300">
          {error}
        </div>
      )}

      <div className="grid grid-cols-1 gap-3 md:grid-cols-2 xl:grid-cols-3">
        {filteredGuests.map((g) => {
          const isRunning = g.status === "running";
          const isBusy = busyKeys.has(guestKey(g));
          const memPct =
            g.mem_max_mb && g.mem_used_mb !== null && g.mem_used_mb !== undefined
              ? Math.round((g.mem_used_mb / g.mem_max_mb) * 100)
              : null;

          return (
            <div
              key={guestKey(g)}
              className="rounded-2xl border border-slate-300/90 dark:border-slate-800 bg-slate-100 dark:bg-slate-900 p-4 flex flex-col justify-between gap-3 shadow-sm dark:shadow-none"
            >
              <div className="space-y-2.5">
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="rounded bg-slate-200/80 dark:bg-slate-800 px-1.5 py-0.5 font-mono text-[11px] font-semibold text-slate-700 dark:text-slate-300">
                        {g.vmid}
                      </span>
                      <span
                        className={`rounded px-1.5 py-0.5 text-[10px] font-semibold uppercase ${
                          g.type === "qemu"
                            ? "bg-amber-100 text-amber-800 dark:bg-amber-950/80 dark:text-amber-300"
                            : "bg-cyan-100 text-cyan-800 dark:bg-cyan-950/80 dark:text-cyan-300"
                        }`}
                      >
                        {g.type === "qemu" ? "VM" : "LXC"}
                      </span>
                      {g.template && (
                        <span className="rounded bg-violet-100 dark:bg-violet-950/80 px-1.5 py-0.5 text-[10px] font-medium text-violet-800 dark:text-violet-300">
                          Template
                        </span>
                      )}
                    </div>
                    <h3 className="mt-1 font-semibold text-slate-900 dark:text-white truncate">
                      {g.name}
                    </h3>
                  </div>

                  <span
                    className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium shrink-0 ${
                      isRunning
                        ? "bg-emerald-100 text-emerald-700 dark:bg-emerald-950 dark:text-emerald-400"
                        : "bg-slate-200/80 text-slate-600 dark:bg-slate-800 dark:text-slate-400"
                    }`}
                  >
                    <span
                      className={`h-1.5 w-1.5 rounded-full ${
                        isRunning ? "bg-emerald-500 dark:bg-emerald-400" : "bg-slate-400 dark:bg-slate-500"
                      }`}
                    />
                    {g.status}
                  </span>
                </div>

                {/* Resource metrics */}
                <div className="grid grid-cols-3 gap-2 rounded-xl bg-slate-200/60 dark:bg-slate-950 border border-slate-300/80 dark:border-slate-800/60 p-2.5 text-xs">
                  <div>
                    <span className="text-slate-500 block text-[11px]">CPU</span>
                    <span className="font-medium text-slate-800 dark:text-slate-200">
                      {isRunning && g.cpu_pct !== null && g.cpu_pct !== undefined
                        ? `${g.cpu_pct}%`
                        : "—"}
                      {g.cpus ? ` / ${g.cpus}c` : ""}
                    </span>
                  </div>
                  <div>
                    <span className="text-slate-500 block text-[11px]">Disk</span>
                    <span className="font-medium text-slate-800 dark:text-slate-200">
                      {g.disk_used_gb
                        ? `${g.disk_used_gb}/${g.disk_max_gb ?? "?"} GB`
                        : g.disk_max_gb
                          ? `${g.disk_max_gb} GB`
                          : "—"}
                    </span>
                  </div>
                  <div>
                    <span className="text-slate-500 block text-[11px]">Uptime</span>
                    <span className="font-medium text-slate-800 dark:text-slate-200">
                      {isRunning ? formatUptime(g.uptime_seconds) : "—"}
                    </span>
                  </div>
                </div>

                {g.mem_max_mb ? (
                  <div className="text-xs">
                    <div className="flex justify-between text-slate-600 dark:text-slate-400 mb-1">
                      <span>RAM</span>
                      <span>
                        {isRunning && g.mem_used_mb !== null && g.mem_used_mb !== undefined
                          ? `${formatMemory(g.mem_used_mb)} / ${formatMemory(g.mem_max_mb)} (${memPct ?? 0}%)`
                          : `${formatMemory(g.mem_max_mb)} allocated`}
                      </span>
                    </div>
                    <div className="h-1.5 w-full rounded-full bg-slate-200 dark:bg-slate-800 overflow-hidden">
                      <div
                        className="h-full bg-cyan-500 transition-all"
                        style={{ width: `${isRunning && memPct !== null ? Math.min(100, memPct) : 0}%` }}
                      />
                    </div>
                  </div>
                ) : null}
              </div>

              <div className="flex flex-wrap items-center gap-1.5 pt-2 border-t border-slate-300/90 dark:border-slate-800">
                {g.template ? (
                  <span className="text-[11px] text-slate-500 dark:text-slate-400">
                    Read-only template
                  </span>
                ) : !isRunning ? (
                  <button
                    type="button"
                    onClick={() => void executeAction(g, "start")}
                    disabled={isBusy}
                    className="inline-flex items-center gap-1 rounded-lg bg-emerald-100 dark:bg-emerald-600/20 px-2.5 py-1 text-xs font-medium text-emerald-700 dark:text-emerald-300 hover:bg-emerald-200 dark:hover:bg-emerald-600/30 disabled:opacity-40 transition"
                  >
                    <FluentPlay className="h-3 w-3" aria-hidden="true" /> Start
                  </button>
                ) : (
                  <>
                    <button
                      type="button"
                      onClick={() => setConfirmAction({ guest: g, action: "shutdown" })}
                      disabled={isBusy}
                      title="Graceful ACPI / OS shutdown"
                      className="inline-flex items-center gap-1 rounded-lg bg-amber-100 dark:bg-amber-600/20 px-2.5 py-1 text-xs font-medium text-amber-800 dark:text-amber-300 hover:bg-amber-200 dark:hover:bg-amber-600/30 disabled:opacity-40 transition"
                    >
                      <Power className="h-3 w-3" aria-hidden="true" /> Shutdown
                    </button>
                    <button
                      type="button"
                      onClick={() => setConfirmAction({ guest: g, action: "reboot" })}
                      disabled={isBusy}
                      title="Reboot guest"
                      className="inline-flex items-center gap-1 rounded-lg bg-slate-200/80 dark:bg-slate-800 px-2.5 py-1 text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-300/80 dark:hover:bg-slate-700 disabled:opacity-40 transition"
                    >
                      <FluentDebugRestart className="h-3 w-3" aria-hidden="true" /> Reboot
                    </button>
                    <button
                      type="button"
                      onClick={() => setConfirmAction({ guest: g, action: "stop" })}
                      disabled={isBusy}
                      title="Force Stop (immediate power off)"
                      className="ml-auto inline-flex items-center gap-1 rounded-lg bg-rose-100 dark:bg-rose-600/20 px-2.5 py-1 text-xs font-medium text-rose-700 dark:text-rose-300 hover:bg-rose-200 dark:hover:bg-rose-600/30 disabled:opacity-40 transition"
                    >
                      <FluentStop className="h-3 w-3" aria-hidden="true" /> Force Stop
                    </button>
                  </>
                )}
              </div>
            </div>
          );
        })}
      </div>

      {!loading && filteredGuests.length === 0 && !error && (
        <div className="rounded-2xl border border-slate-300/90 dark:border-slate-800 bg-slate-100 dark:bg-slate-900 p-6 text-center text-xs text-slate-500 dark:text-slate-400">
          {guests.length === 0
            ? "No QEMU VMs or LXC containers found on this host."
            : "No guests match the current filter."}
        </div>
      )}

      <ConfirmDialog
        open={confirmAction !== null}
        title={confirmMeta?.title ?? "Confirm action"}
        message={
          confirmAction && confirmMeta ? (
            <div className="space-y-2">
              <p>
                Are you sure you want to{" "}
                <span className="font-semibold text-slate-900 dark:text-white">
                  {confirmAction.action === "stop" ? "force stop" : confirmAction.action}
                </span>{" "}
                {confirmAction.guest.type === "qemu" ? "VM" : "LXC"}{" "}
                <span className="font-mono text-slate-900 dark:text-cyan-300">
                  {confirmAction.guest.vmid} ({confirmAction.guest.name})
                </span>{" "}
                on{" "}
                <span className="font-medium text-slate-900 dark:text-white">
                  {activeHost?.name}
                </span>
                ?
              </p>
              <p className="text-[11px] text-slate-500 dark:text-slate-400">{confirmMeta.note}</p>
            </div>
          ) : null
        }
        confirmLabel={confirmMeta?.label ?? "Confirm"}
        variant={confirmMeta?.variant ?? "warning"}
        busy={confirmAction ? busyKeys.has(guestKey(confirmAction.guest)) : false}
        onCancel={() => setConfirmAction(null)}
        onConfirm={() => {
          if (!confirmAction) return;
          const { guest, action } = confirmAction;
          setConfirmAction(null);
          void executeAction(guest, action);
        }}
      />
    </div>
  );
}
