import { useCallback, useEffect, useRef, useState } from "react";
import {
  FluentDebugRestart,
  FluentPlay,
  FluentStop,
  FluentSymbolFile,
  FluentSync,
} from "@react-symbols/icons/fluent";
import { CalendarClock, SlidersHorizontal } from "lucide-react";
import {
  apiListServices,
  apiReadCron,
  apiServiceAction,
  apiServiceLogs,
  isAbortError,
} from "../api";
import type { Host, SystemdService } from "../types";
import { ConfirmDialog, LogViewerModal } from "./Modal";

interface SystemViewProps {
  hosts: Host[];
  selectedHostId: number;
  onSelectHostId: (hostId: number) => void;
}

type SubTab = "services" | "cron";

const MAX_DISPLAYED_SERVICES = 80;

export function SystemView({ hosts, selectedHostId, onSelectHostId }: SystemViewProps) {
  const [subTab, setSubTab] = useState<SubTab>("services");
  const hostId = selectedHostId;
  const activeHost = hosts.find((h) => h.id === hostId) ?? null;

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

  const servicesAbortRef = useRef<AbortController | null>(null);
  const cronAbortRef = useRef<AbortController | null>(null);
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
    setCronText("");
    setCronError(null);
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

  useEffect(() => {
    if (subTab === "services") void loadServices();
    if (subTab === "cron") void loadCron();
    return () => {
      servicesAbortRef.current?.abort();
      cronAbortRef.current?.abort();
      logsAbortRef.current?.abort();
    };
  }, [subTab, loadServices, loadCron]);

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
              onClick={() => void (subTab === "services" ? loadServices() : loadCron())}
              className="inline-flex items-center gap-1 rounded-lg border border-slate-300 dark:border-slate-700 bg-slate-100 dark:bg-slate-900 px-3 py-1.5 text-xs text-slate-700 dark:text-slate-200 hover:bg-slate-200/80 dark:hover:bg-slate-800 transition"
            >
              <FluentSync
                className={`h-3.5 w-3.5 text-cyan-600 dark:text-cyan-400 ${
                  loadingServices || loadingCron ? "animate-spin" : ""
                }`}
                aria-hidden="true"
              />
              Refresh
            </button>
          </div>
        )}
      </div>

      {subTab === "services" && hosts.length === 0 && (
        <div className="rounded-2xl border border-slate-300/90 dark:border-slate-800 bg-slate-100 dark:bg-slate-900 p-6 text-center text-sm text-slate-500 dark:text-slate-400">
          Add a host in Settings first to inspect systemd services.
        </div>
      )}

      {subTab === "services" && hosts.length > 0 && (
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

      {subTab === "cron" && hosts.length === 0 && (
        <div className="rounded-2xl border border-slate-300/90 dark:border-slate-800 bg-slate-100 dark:bg-slate-900 p-6 text-center text-sm text-slate-500 dark:text-slate-400">
          Add a host in Settings first to view cron jobs.
        </div>
      )}

      {subTab === "cron" && hosts.length > 0 && (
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
