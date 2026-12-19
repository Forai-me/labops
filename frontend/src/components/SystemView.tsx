import { useCallback, useEffect, useRef, useState } from "react";
import {
  FluentDebugRestart,
  FluentPlay,
  FluentStop,
  FluentSymbolFile,
  FluentSync,
  FluentTerminal,
} from "@react-symbols/icons/fluent";
import { AlertTriangle, CalendarClock, Clock, PackageCheck, ShieldAlert, SlidersHorizontal } from "lucide-react";
import {
  apiListAptUpdates,
  apiListServices,
  apiListTimers,
  apiReadCron,
  apiRefreshAptUpdates,
  apiServiceAction,
  apiServiceLogs,
  isAbortError,
} from "../api";
import type { Host, SystemdService, SystemdTimer, SystemUpdates } from "../types";
import { ConfirmDialog, LogViewerModal } from "./Modal";

interface SystemViewProps {
  hosts: Host[];
  selectedHostId: number;
  onSelectHostId: (hostId: number) => void;
  onOpenTerminal: (
    hostId: number,
    cwd?: string,
    initialCommand?: string,
    titleSuffix?: string
  ) => void;
}

type SubTab = "services" | "timers" | "cron" | "updates";

const MAX_DISPLAYED_SERVICES = 80;

export function SystemView({
  hosts,
  selectedHostId,
  onSelectHostId,
  onOpenTerminal,
}: SystemViewProps) {
  const [subTab, setSubTab] = useState<SubTab>("services");
  const hostId = selectedHostId;
  const activeHost = hosts.find((h) => h.id === hostId) ?? null;
  const isWindowsHost = activeHost?.os_family === "windows";

  const [services, setServices] = useState<SystemdService[]>([]);
  const [filter, setFilter] = useState("");
  const [loadingServices, setLoadingServices] = useState(false);
  const [serviceError, setServiceError] = useState<string | null>(null);
  const [busyUnits, setBusyUnits] = useState<Set<string>>(() => new Set());
  const [confirmAction, setConfirmAction] = useState<{
    unit: string;
    action: "stop" | "restart";
  } | null>(null);
  const [logsModal, setLogsModal] = useState<{ unit: string; logs: string } | null>(null);

  const [cronText, setCronText] = useState("");
  const [loadingCron, setLoadingCron] = useState(false);
  const [cronError, setCronError] = useState<string | null>(null);

  const [timers, setTimers] = useState<SystemdTimer[]>([]);
  const [timersFilter, setTimersFilter] = useState("");
  const [loadingTimers, setLoadingTimers] = useState(false);
  const [timersError, setTimersError] = useState<string | null>(null);

  const [updates, setUpdates] = useState<SystemUpdates | null>(null);
  const [updatesFilter, setUpdatesFilter] = useState("");
  const [loadingUpdates, setLoadingUpdates] = useState(false);
  const [refreshingCache, setRefreshingCache] = useState(false);
  const [updatesError, setUpdatesError] = useState<string | null>(null);

  const servicesAbortRef = useRef<AbortController | null>(null);
  const timersAbortRef = useRef<AbortController | null>(null);
  const cronAbortRef = useRef<AbortController | null>(null);
  const updatesAbortRef = useRef<AbortController | null>(null);
  const logsAbortRef = useRef<AbortController | null>(null);

  const markBusy = useCallback((unit: string, busy: boolean) => {
    setBusyUnits((prev) => {
      const next = new Set(prev);
      if (busy) {
        next.add(unit);
      } else {
        next.delete(unit);
      }
      return next;
    });
  }, []);

  useEffect(() => {
    setServices([]);
    setServiceError(null);
    setTimers([]);
    setTimersError(null);
    setCronText("");
    setCronError(null);
    setUpdates(null);
    setUpdatesError(null);
    setLogsModal(null);
    setConfirmAction(null);
    logsAbortRef.current?.abort();
  }, [hostId]);

  const loadServices = useCallback(async () => {
    servicesAbortRef.current?.abort();
    if (!hostId) {
      setServices([]);
      setServiceError(null);
      setLoadingServices(false);
      return;
    }
    const controller = new AbortController();
    servicesAbortRef.current = controller;
    setLoadingServices(true);
    setServiceError(null);
    try {
      const list = await apiListServices(hostId, controller.signal);
      if (controller.signal.aborted) return;
      setServices(list);
    } catch (err) {
      if (isAbortError(err) || controller.signal.aborted) return;
      setServices([]);
      setServiceError(err instanceof Error ? err.message : "Failed to load services");
    } finally {
      if (servicesAbortRef.current === controller) {
        setLoadingServices(false);
      }
    }
  }, [hostId]);

  const loadTimers = useCallback(async () => {
    timersAbortRef.current?.abort();
    if (!hostId) {
      setTimers([]);
      setTimersError(null);
      setLoadingTimers(false);
      return;
    }
    const controller = new AbortController();
    timersAbortRef.current = controller;
    setLoadingTimers(true);
    setTimersError(null);
    try {
      const list = await apiListTimers(hostId, controller.signal);
      if (controller.signal.aborted) return;
      setTimers(list);
    } catch (err) {
      if (isAbortError(err) || controller.signal.aborted) return;
      setTimers([]);
      setTimersError(err instanceof Error ? err.message : "Failed to load systemd timers");
    } finally {
      if (timersAbortRef.current === controller) {
        setLoadingTimers(false);
      }
    }
  }, [hostId]);

  const loadCron = useCallback(async () => {
    cronAbortRef.current?.abort();
    if (!hostId) {
      setCronText("");
      setCronError(null);
      setLoadingCron(false);
      return;
    }
    const controller = new AbortController();
    cronAbortRef.current = controller;
    setLoadingCron(true);
    setCronError(null);
    try {
      const res = await apiReadCron(hostId, controller.signal);
      if (controller.signal.aborted) return;
      setCronText(res.content);
    } catch (err) {
      if (isAbortError(err) || controller.signal.aborted) return;
      setCronText("");
      setCronError(err instanceof Error ? err.message : "Failed to load cron");
    } finally {
      if (cronAbortRef.current === controller) {
        setLoadingCron(false);
      }
    }
  }, [hostId]);

  const loadUpdates = useCallback(async () => {
    updatesAbortRef.current?.abort();
    if (!hostId) {
      setUpdates(null);
      setUpdatesError(null);
      setLoadingUpdates(false);
      return;
    }
    const controller = new AbortController();
    updatesAbortRef.current = controller;
    setLoadingUpdates(true);
    setUpdatesError(null);
    try {
      const res = await apiListAptUpdates(hostId, controller.signal);
      if (controller.signal.aborted) return;
      setUpdates(res);
    } catch (err) {
      if (isAbortError(err) || controller.signal.aborted) return;
      setUpdates(null);
      setUpdatesError(err instanceof Error ? err.message : "Failed to check OS updates");
    } finally {
      if (updatesAbortRef.current === controller) {
        setLoadingUpdates(false);
      }
    }
  }, [hostId]);

  async function handleRefreshAptCache() {
    if (!hostId) return;
    setRefreshingCache(true);
    setUpdatesError(null);
    try {
      const res = await apiRefreshAptUpdates(hostId);
      setUpdates(res);
    } catch (err) {
      if (!isAbortError(err)) {
        setUpdatesError(err instanceof Error ? err.message : "Failed to refresh APT cache");
      }
    } finally {
      setRefreshingCache(false);
    }
  }

  function handleRunUpgradeInTerminal() {
    if (!activeHost) return;
    const cmd =
      activeHost.username === "root"
        ? "apt update && apt upgrade\r"
        : "sudo apt update && sudo apt upgrade\r";
    onOpenTerminal(activeHost.id, undefined, cmd, "apt upgrade");
  }

  useEffect(() => {
    if (isWindowsHost) return;
    if (subTab === "services") void loadServices();
    if (subTab === "timers") void loadTimers();
    if (subTab === "cron") void loadCron();
    if (subTab === "updates") void loadUpdates();
    return () => {
      servicesAbortRef.current?.abort();
      timersAbortRef.current?.abort();
      cronAbortRef.current?.abort();
      updatesAbortRef.current?.abort();
      logsAbortRef.current?.abort();
    };
  }, [isWindowsHost, subTab, loadServices, loadTimers, loadCron, loadUpdates]);

  async function executeServiceAction(unit: string, action: "start" | "stop" | "restart") {
    markBusy(unit, true);
    setServiceError(null);
    try {
      await apiServiceAction(hostId, unit, action);
      await loadServices();
    } catch (err) {
      if (!isAbortError(err)) {
        setServiceError(err instanceof Error ? err.message : `Failed to ${action} ${unit}`);
      }
    } finally {
      markBusy(unit, false);
    }
  }

  async function handleViewLogs(unit: string) {
    logsAbortRef.current?.abort();
    const controller = new AbortController();
    logsAbortRef.current = controller;
    markBusy(unit, true);
    setServiceError(null);
    try {
      const res = await apiServiceLogs(hostId, unit, 100, controller.signal);
      if (controller.signal.aborted) return;
      setLogsModal({ unit, logs: res.logs || "(no logs)" });
    } catch (err) {
      if (isAbortError(err) || controller.signal.aborted) return;
      setServiceError(err instanceof Error ? err.message : `Failed to load logs for ${unit}`);
    } finally {
      markBusy(unit, false);
    }
  }

  const filteredServices = services.filter(
    (s) =>
      s.unit.toLowerCase().includes(filter.toLowerCase()) ||
      s.description.toLowerCase().includes(filter.toLowerCase())
  );
  const visibleServices = filteredServices.slice(0, MAX_DISPLAYED_SERVICES);

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-1.5 rounded-xl border border-slate-300/90 dark:border-slate-800 bg-slate-100 dark:bg-slate-900 p-1">
          <button
            type="button"
            onClick={() => setSubTab("services")}
            className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-medium transition ${
              subTab === "services"
                ? "bg-cyan-600 text-white"
                : "text-slate-600 dark:text-slate-300 hover:text-slate-900 dark:hover:text-white"
            }`}
          >
            <SlidersHorizontal className="h-3.5 w-3.5" aria-hidden="true" />
            Systemd
          </button>
          <button
            type="button"
            onClick={() => setSubTab("timers")}
            className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-medium transition ${
              subTab === "timers"
                ? "bg-cyan-600 text-white"
                : "text-slate-600 dark:text-slate-300 hover:text-slate-900 dark:hover:text-white"
            }`}
          >
            <Clock className="h-3.5 w-3.5" aria-hidden="true" />
            Timers
          </button>
          <button
            type="button"
            onClick={() => setSubTab("cron")}
            className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-medium transition ${
              subTab === "cron"
                ? "bg-cyan-600 text-white"
                : "text-slate-600 dark:text-slate-300 hover:text-slate-900 dark:hover:text-white"
            }`}
          >
            <CalendarClock className="h-3.5 w-3.5" aria-hidden="true" />
            Cron
          </button>
          <button
            type="button"
            onClick={() => setSubTab("updates")}
            className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-medium transition ${
              subTab === "updates"
                ? "bg-cyan-600 text-white"
                : "text-slate-600 dark:text-slate-300 hover:text-slate-900 dark:hover:text-white"
            }`}
          >
            <PackageCheck className="h-3.5 w-3.5" aria-hidden="true" />
            Updates
          </button>
        </div>

        {hosts.length > 0 && (
          <div className="flex items-center gap-2">
            <select
              aria-label="Select host"
              value={hostId}
              onChange={(e) => onSelectHostId(Number(e.target.value))}
              className="rounded-lg border border-slate-300 dark:border-slate-700 bg-slate-100 dark:bg-slate-900 px-2.5 py-1.5 text-xs text-slate-900 dark:text-white focus:border-cyan-500 focus:outline-none focus-visible:ring-2 focus-visible:ring-cyan-500/60"
            >
              {hosts.map((h) => (
                <option key={h.id} value={h.id}>
                  {h.name}
                </option>
              ))}
            </select>
            <button
              type="button"
              onClick={() =>
                void (
                  subTab === "services"
                    ? loadServices()
                    : subTab === "timers"
                      ? loadTimers()
                      : subTab === "cron"
                        ? loadCron()
                        : loadUpdates()
                )
              }
              className="inline-flex items-center gap-1 rounded-lg border border-slate-300 dark:border-slate-700 bg-slate-100 dark:bg-slate-900 px-3 py-1.5 text-xs text-slate-700 dark:text-slate-200 hover:bg-slate-200/80 dark:hover:bg-slate-800 transition"
            >
              <FluentSync
                className={`h-3.5 w-3.5 text-cyan-600 dark:text-cyan-400 ${
                  loadingServices || loadingTimers || loadingCron || loadingUpdates
                    ? "animate-spin"
                    : ""
                }`}
                aria-hidden="true"
              />
              Refresh
            </button>
          </div>
        )}
      </div>

      {isWindowsHost && (
        <div className="rounded-2xl border border-amber-300/80 dark:border-amber-800/60 bg-amber-50 dark:bg-amber-950/30 p-5 text-sm text-amber-900 dark:text-amber-200">
          Systemd, Timers, Cron, and APT updates are Linux-only tools and are not available for{" "}
          <strong>{activeHost?.name}</strong> (Windows). Select a Linux node above or use the
          PowerShell terminal.
        </div>
      )}

      {!isWindowsHost && subTab === "services" && hosts.length === 0 && (
        <div className="rounded-2xl border border-slate-300/90 dark:border-slate-800 bg-slate-100 dark:bg-slate-900 p-6 text-center text-sm text-slate-500 dark:text-slate-400">
          Add a host in Settings first to inspect systemd services.
        </div>
      )}

      {!isWindowsHost && subTab === "services" && hosts.length > 0 && (
        <div className="space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <input
              aria-label="Filter systemd services"
              placeholder="Filter services (e.g. caddy, docker, ssh)..."
              value={filter}
              onChange={(e) => setFilter(e.target.value)}
              className="w-full max-w-sm rounded-lg border border-slate-300 dark:border-slate-700 bg-slate-100 dark:bg-slate-900 px-3 py-2 text-xs text-slate-900 dark:text-white focus:border-cyan-500 focus:outline-none focus-visible:ring-2 focus-visible:ring-cyan-500/60"
            />
            {filteredServices.length > MAX_DISPLAYED_SERVICES && (
              <span className="rounded-lg border border-amber-300 dark:border-amber-800/60 bg-amber-50 dark:bg-amber-950/40 px-2.5 py-1 text-[11px] font-medium text-amber-800 dark:text-amber-300">
                Showing {MAX_DISPLAYED_SERVICES} of {filteredServices.length} services — filter to
                narrow results
              </span>
            )}
          </div>

          {serviceError && (
            <div className="rounded-xl border border-rose-300 dark:border-rose-900/50 bg-rose-50 dark:bg-rose-950/50 px-3 py-2 text-xs text-rose-700 dark:text-rose-300">
              {serviceError}
            </div>
          )}

          <div className="space-y-2">
            {visibleServices.map((s) => {
              const isActive = s.active === "active";
              const isBusy = busyUnits.has(s.unit);
              return (
                <div
                  key={s.unit}
                  className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-slate-300/90 dark:border-slate-800 bg-slate-100 dark:bg-slate-900 px-3 py-2 text-xs shadow-sm dark:shadow-none"
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2">
                      <span className="font-mono font-medium text-slate-900 dark:text-white truncate">
                        {s.unit}
                      </span>
                      <span
                        className={`rounded-full px-2 py-0.5 text-[10px] font-medium ${
                          isActive
                            ? "bg-emerald-100 text-emerald-700 dark:bg-emerald-950 dark:text-emerald-400"
                            : "bg-slate-200/80 text-slate-600 dark:bg-slate-800 dark:text-slate-400"
                        }`}
                      >
                        {s.active} ({s.sub})
                      </span>
                    </div>
                    <p className="text-slate-500 dark:text-slate-400 truncate mt-0.5">
                      {s.description}
                    </p>
                  </div>

                  <div className="flex items-center gap-1">
                    {!isActive ? (
                      <button
                        type="button"
                        disabled={isBusy}
                        onClick={() => void executeServiceAction(s.unit, "start")}
                        title="Start"
                        aria-label={`Start ${s.unit}`}
                        className="rounded-lg bg-emerald-100 dark:bg-emerald-600/20 p-1.5 text-emerald-700 dark:text-emerald-300 hover:bg-emerald-200 dark:hover:bg-emerald-600/30 disabled:opacity-40 transition"
                      >
                        <FluentPlay className="h-3.5 w-3.5" aria-hidden="true" />
                      </button>
                    ) : (
                      <button
                        type="button"
                        disabled={isBusy}
                        onClick={() => setConfirmAction({ unit: s.unit, action: "stop" })}
                        title="Stop"
                        aria-label={`Stop ${s.unit}`}
                        className="rounded-lg bg-rose-100 dark:bg-rose-600/20 p-1.5 text-rose-700 dark:text-rose-300 hover:bg-rose-200 dark:hover:bg-rose-600/30 disabled:opacity-40 transition"
                      >
                        <FluentStop className="h-3.5 w-3.5" aria-hidden="true" />
                      </button>
                    )}
                    <button
                      type="button"
                      disabled={isBusy}
                      onClick={() => setConfirmAction({ unit: s.unit, action: "restart" })}
                      title="Restart"
                      aria-label={`Restart ${s.unit}`}
                      className="rounded-lg bg-slate-200/80 dark:bg-slate-800 p-1.5 text-slate-700 dark:text-slate-200 hover:bg-slate-300/80 dark:hover:bg-slate-700 disabled:opacity-40 transition"
                    >
                      <FluentDebugRestart className="h-3.5 w-3.5" aria-hidden="true" />
                    </button>
                    <button
                      type="button"
                      disabled={isBusy}
                      onClick={() => void handleViewLogs(s.unit)}
                      title="journalctl logs"
                      aria-label={`View logs for ${s.unit}`}
                      className="rounded-lg bg-slate-200/80 dark:bg-slate-800 p-1.5 text-cyan-700 dark:text-cyan-300 hover:bg-slate-300/80 dark:hover:bg-slate-700 disabled:opacity-40 transition"
                    >
                      <FluentSymbolFile className="h-3.5 w-3.5" aria-hidden="true" />
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {!isWindowsHost && subTab === "timers" && hosts.length === 0 && (
        <div className="rounded-2xl border border-slate-300/90 dark:border-slate-800 bg-slate-100 dark:bg-slate-900 p-6 text-center text-sm text-slate-500 dark:text-slate-400">
          Add a host in Settings first to inspect systemd timers.
        </div>
      )}

      {!isWindowsHost && subTab === "timers" && hosts.length > 0 && (
        <div className="space-y-3">
          <input
            aria-label="Filter systemd timers"
            placeholder="Filter timers (e.g. apt, fstrim, certbot)..."
            value={timersFilter}
            onChange={(e) => setTimersFilter(e.target.value)}
            className="w-full max-w-sm rounded-lg border border-slate-300 dark:border-slate-700 bg-slate-100 dark:bg-slate-900 px-3 py-2 text-xs text-slate-900 dark:text-white focus:border-cyan-500 focus:outline-none focus-visible:ring-2 focus-visible:ring-cyan-500/60"
          />
          {timersError && (
            <div className="rounded-xl border border-rose-300 dark:border-rose-900/50 bg-rose-50 dark:bg-rose-950/50 px-3 py-2 text-xs text-rose-700 dark:text-rose-300">
              {timersError}
            </div>
          )}
          {loadingTimers && timers.length === 0 ? (
            <div className="rounded-2xl border border-slate-300/90 dark:border-slate-800 bg-slate-100 dark:bg-slate-900 p-6 text-center text-xs text-slate-500">
              Loading systemd timers...
            </div>
          ) : (
            <div className="space-y-2">
              {timers
                .filter((t) => {
                  const q = timersFilter.trim().toLowerCase();
                  if (!q) return true;
                  return (
                    t.unit.toLowerCase().includes(q) || t.activates.toLowerCase().includes(q)
                  );
                })
                .map((t) => (
                  <div
                    key={t.unit}
                    className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-slate-300/90 dark:border-slate-800 bg-slate-100 dark:bg-slate-900 px-3 py-2.5 text-xs shadow-sm dark:shadow-none"
                  >
                    <div className="min-w-0">
                      <div className="font-mono font-medium text-slate-900 dark:text-white truncate">
                        {t.unit}
                      </div>
                      {t.activates && (
                        <div className="font-mono text-[11px] text-cyan-700 dark:text-cyan-400 truncate">
                          → {t.activates}
                        </div>
                      )}
                    </div>
                    <div className="text-[11px] text-slate-500 dark:text-slate-400 text-right font-mono">
                      <div>Next: {t.next_run}</div>
                      <div>Last: {t.last_run}</div>
                    </div>
                  </div>
                ))}
              {!loadingTimers && timers.length === 0 && !timersError && (
                <div className="rounded-2xl border border-slate-300/90 dark:border-slate-800 bg-slate-100 dark:bg-slate-900 p-6 text-center text-xs text-slate-500">
                  No systemd timers found on this host.
                </div>
              )}
            </div>
          )}
        </div>
      )}

      {!isWindowsHost && subTab === "cron" && hosts.length === 0 && (
        <div className="rounded-2xl border border-slate-300/90 dark:border-slate-800 bg-slate-100 dark:bg-slate-900 p-6 text-center text-sm text-slate-500 dark:text-slate-400">
          Add a host in Settings first to view cron jobs.
        </div>
      )}

      {!isWindowsHost && subTab === "cron" && hosts.length > 0 && (
        <div className="space-y-2">
          {cronError && (
            <div className="rounded-xl border border-rose-300 dark:border-rose-900/50 bg-rose-50 dark:bg-rose-950/50 px-3 py-2 text-xs text-rose-700 dark:text-rose-300">
              {cronError}
            </div>
          )}
          {(!cronError || loadingCron) && (
            <pre className="rounded-2xl border border-slate-300/90 dark:border-slate-800 bg-slate-100 dark:bg-slate-900 p-4 font-mono text-xs text-slate-800 dark:text-slate-200 overflow-x-auto whitespace-pre-wrap">
              {loadingCron ? "Loading cron jobs..." : cronText || "(no cron entries)"}
            </pre>
          )}
        </div>
      )}

      {!isWindowsHost && subTab === "updates" && hosts.length === 0 && (
        <div className="rounded-2xl border border-slate-300/90 dark:border-slate-800 bg-slate-100 dark:bg-slate-900 p-6 text-center text-sm text-slate-500 dark:text-slate-400">
          Add a host in Settings first to check OS package updates.
        </div>
      )}

      {!isWindowsHost && subTab === "updates" && hosts.length > 0 && (
        <div className="space-y-3">
          {updates?.reboot_required && (
            <div className="flex items-center gap-2 rounded-xl border border-amber-300 dark:border-amber-700/60 bg-amber-50 dark:bg-amber-950/40 px-3 py-2 text-xs text-amber-800 dark:text-amber-300">
              <AlertTriangle className="h-4 w-4 shrink-0" aria-hidden="true" />
              <span>
                System reboot required on <span className="font-semibold">{activeHost?.name}</span>{" "}
                (<code className="font-mono">/var/run/reboot-required</code> is present).
              </span>
            </div>
          )}

          {updatesError && (
            <div className="rounded-xl border border-rose-300 dark:border-rose-900/50 bg-rose-50 dark:bg-rose-950/50 px-3 py-2 text-xs text-rose-700 dark:text-rose-300">
              {updatesError}
            </div>
          )}

          {updates && !updates.available ? (
            <div className="rounded-2xl border border-slate-300/90 dark:border-slate-800 bg-slate-100 dark:bg-slate-900 p-6 text-center text-xs text-slate-500 dark:text-slate-400">
              {updates.note || "APT is not available on this host."}
            </div>
          ) : (
            <>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-2">
                  <input
                    aria-label="Filter upgradable packages"
                    placeholder="Filter packages..."
                    value={updatesFilter}
                    onChange={(e) => setUpdatesFilter(e.target.value)}
                    className="w-full sm:w-64 rounded-lg border border-slate-300 dark:border-slate-700 bg-slate-100 dark:bg-slate-900 px-3 py-2 text-xs text-slate-900 dark:text-white focus:border-cyan-500 focus:outline-none focus-visible:ring-2 focus-visible:ring-cyan-500/60"
                  />
                  {updates && (
                    <span className="text-xs text-slate-600 dark:text-slate-400">
                      <span className="font-semibold text-slate-900 dark:text-white">
                        {updates.packages.length}
                      </span>{" "}
                      upgradable
                      {updates.packages.some((p) => p.security) && (
                        <>
                          {" "}
                          (
                          <span className="font-semibold text-amber-700 dark:text-amber-300">
                            {updates.packages.filter((p) => p.security).length} security
                          </span>
                          )
                        </>
                      )}
                    </span>
                  )}
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    disabled={refreshingCache || loadingUpdates}
                    onClick={() => void handleRefreshAptCache()}
                    title="Run apt-get update (requires root or passwordless sudo)"
                    className="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 dark:border-slate-700 bg-slate-100 dark:bg-slate-900 px-3 py-1.5 text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-200/80 dark:hover:bg-slate-800 disabled:opacity-50 transition"
                  >
                    <FluentSync
                      className={`h-3.5 w-3.5 text-cyan-600 dark:text-cyan-400 ${refreshingCache ? "animate-spin" : ""}`}
                      aria-hidden="true"
                    />
                    {refreshingCache ? "Updating cache..." : "Refresh Cache"}
                  </button>
                  <button
                    type="button"
                    onClick={handleRunUpgradeInTerminal}
                    className="inline-flex items-center gap-1.5 rounded-lg bg-cyan-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-cyan-500 transition"
                  >
                    <FluentTerminal className="h-3.5 w-3.5" aria-hidden="true" />
                    Run Upgrade in Terminal
                  </button>
                </div>
              </div>

              {loadingUpdates && !updates ? (
                <div className="rounded-2xl border border-slate-300/90 dark:border-slate-800 bg-slate-100 dark:bg-slate-900 p-6 text-center text-xs text-slate-500 dark:text-slate-400">
                  Checking upgradable APT packages...
                </div>
              ) : updates && updates.packages.length === 0 ? (
                <div className="rounded-2xl border border-slate-300/90 dark:border-slate-800 bg-slate-100 dark:bg-slate-900 p-6 text-center text-xs text-emerald-700 dark:text-emerald-400">
                  All APT packages on {activeHost?.name} are up to date.
                </div>
              ) : (
                <div className="space-y-1.5">
                  {(updates?.packages ?? [])
                    .filter((p) =>
                      p.name.toLowerCase().includes(updatesFilter.trim().toLowerCase())
                    )
                    .map((pkg) => (
                      <div
                        key={`${pkg.name}-${pkg.arch}`}
                        className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-slate-300/90 dark:border-slate-800 bg-slate-100 dark:bg-slate-900 px-3 py-2 text-xs shadow-sm dark:shadow-none"
                      >
                        <div className="flex flex-wrap items-center gap-2 min-w-0">
                          <span className="font-mono font-semibold text-slate-900 dark:text-white">
                            {pkg.name}
                          </span>
                          <span className="rounded bg-slate-200/80 dark:bg-slate-800 px-1.5 py-0.5 font-mono text-[10px] text-slate-600 dark:text-slate-400">
                            {pkg.arch}
                          </span>
                          {pkg.security && (
                            <span className="inline-flex items-center gap-1 rounded-full bg-amber-100 dark:bg-amber-950 px-2 py-0.5 text-[10px] font-medium text-amber-800 dark:text-amber-300">
                              <ShieldAlert className="h-3 w-3" aria-hidden="true" />
                              security
                            </span>
                          )}
                        </div>
                        <div className="font-mono text-[11px] text-slate-500 dark:text-slate-400 break-all">
                          {pkg.current_version}{" "}
                          <span className="text-slate-400 dark:text-slate-600">→</span>{" "}
                          <span className="text-cyan-700 dark:text-cyan-300 font-medium">
                            {pkg.new_version}
                          </span>
                        </div>
                      </div>
                    ))}
                </div>
              )}
            </>
          )}
        </div>
      )}

      <LogViewerModal
        open={logsModal !== null}
        title={
          logsModal ? (
            <>
              journalctl:{" "}
              <span className="font-mono text-cyan-700 dark:text-cyan-400">{logsModal.unit}</span>
            </>
          ) : null
        }
        logs={logsModal?.logs ?? ""}
        onClose={() => setLogsModal(null)}
      />

      <ConfirmDialog
        open={confirmAction !== null}
        title={confirmAction?.action === "stop" ? "Stop service?" : "Restart service?"}
        message={
          confirmAction ? (
            <>
              Are you sure you want to{" "}
              <span className="font-semibold text-slate-900 dark:text-white">
                {confirmAction.action}
              </span>{" "}
              systemd unit{" "}
              <span className="font-mono text-slate-900 dark:text-cyan-300">
                {confirmAction.unit}
              </span>{" "}
              on{" "}
              <span className="font-medium text-slate-900 dark:text-white">
                {activeHost?.name}
              </span>
              ?
            </>
          ) : null
        }
        confirmLabel={confirmAction?.action === "stop" ? "Stop Service" : "Restart Service"}
        variant={confirmAction?.action === "stop" ? "danger" : "warning"}
        busy={confirmAction ? busyUnits.has(confirmAction.unit) : false}
        onCancel={() => setConfirmAction(null)}
        onConfirm={() => {
          if (!confirmAction) return;
          const target = confirmAction;
          setConfirmAction(null);
          void executeServiceAction(target.unit, target.action);
        }}
      />
    </div>
  );
}
