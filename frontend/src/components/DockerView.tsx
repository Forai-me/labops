import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Docker } from "@react-symbols/icons/files";
import {
  FluentDebugRestart,
  FluentPlay,
  FluentStop,
  FluentSymbolFile,
  FluentSync,
} from "@react-symbols/icons/fluent";
import { apiContainerAction, apiContainerLogs, apiListContainers, isAbortError } from "../api";
import type { DockerContainer, Host } from "../types";
import { ConfirmDialog, LogViewerModal } from "./Modal";

interface DockerViewProps {
  hosts: Host[];
  selectedHostId: number;
  onSelectHostId: (hostId: number) => void;
  onGoToSettings: () => void;
}

export function DockerView({
  hosts,
  selectedHostId,
  onSelectHostId,
  onGoToSettings,
}: DockerViewProps) {
  const dockerHosts = useMemo(() => hosts.filter((h) => h.has_docker), [hosts]);
  const activeHost = useMemo(
    () => dockerHosts.find((h) => h.id === selectedHostId) ?? dockerHosts[0] ?? null,
    [dockerHosts, selectedHostId]
  );
  const hostId = activeHost?.id ?? 0;

  const [containers, setContainers] = useState<DockerContainer[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busyIds, setBusyIds] = useState<Set<string>>(() => new Set());
  const [confirmAction, setConfirmAction] = useState<{
    name: string;
    action: "stop" | "restart";
  } | null>(null);

  const [logsModal, setLogsModal] = useState<{ name: string; logs: string } | null>(null);
  const listAbortRef = useRef<AbortController | null>(null);
  const logsAbortRef = useRef<AbortController | null>(null);

  const markBusy = useCallback((name: string, busy: boolean) => {
    setBusyIds((prev) => {
      const next = new Set(prev);
      if (busy) {
        next.add(name);
      } else {
        next.delete(name);
      }
      return next;
    });
  }, []);

  useEffect(() => {
    setLogsModal(null);
    setConfirmAction(null);
    logsAbortRef.current?.abort();
  }, [hostId]);

  const loadContainers = useCallback(async () => {
    listAbortRef.current?.abort();
    if (!hostId) {
      setContainers([]);
      setError(null);
      setLoading(false);
      return;
    }
    const controller = new AbortController();
    listAbortRef.current = controller;
    setLoading(true);
    setError(null);
    try {
      const list = await apiListContainers(hostId, controller.signal);
      if (controller.signal.aborted) return;
      setContainers(list);
    } catch (err) {
      if (isAbortError(err) || controller.signal.aborted) return;
      setContainers([]);
      setError(err instanceof Error ? err.message : "Failed to load containers");
    } finally {
      if (listAbortRef.current === controller) {
        setLoading(false);
      }
    }
  }, [hostId]);

  useEffect(() => {
    void loadContainers();
    return () => {
      listAbortRef.current?.abort();
      logsAbortRef.current?.abort();
    };
  }, [loadContainers]);

  async function executeAction(name: string, action: "start" | "stop" | "restart") {
    markBusy(name, true);
    setError(null);
    try {
      await apiContainerAction(hostId, name, action);
      await loadContainers();
    } catch (err) {
      if (!isAbortError(err)) {
        setError(err instanceof Error ? err.message : `Failed to ${action} ${name}`);
      }
    } finally {
      markBusy(name, false);
    }
  }

  async function handleViewLogs(name: string) {
    logsAbortRef.current?.abort();
    const controller = new AbortController();
    logsAbortRef.current = controller;
    markBusy(name, true);
    setError(null);
    try {
      const data = await apiContainerLogs(hostId, name, 200, controller.signal);
      if (controller.signal.aborted) return;
      setLogsModal({ name, logs: data.logs || "(no logs)" });
    } catch (err) {
      if (isAbortError(err) || controller.signal.aborted) return;
      setError(err instanceof Error ? err.message : "Failed to load logs");
    } finally {
      markBusy(name, false);
    }
  }

  if (hosts.length === 0) {
    return (
      <div className="rounded-2xl border border-slate-300/90 dark:border-slate-800 bg-slate-100 dark:bg-slate-900 p-6 text-center text-sm text-slate-600 dark:text-slate-400 space-y-3">
        <p>Add a host in Settings first to manage Docker containers.</p>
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

  if (dockerHosts.length === 0) {
    return (
      <div className="rounded-2xl border border-slate-300/90 dark:border-slate-800 bg-slate-100 dark:bg-slate-900 p-6 text-center text-sm text-slate-600 dark:text-slate-400 space-y-3">
        <p>
          No hosts have Docker enabled yet. Probe capabilities or toggle{" "}
          <span className="font-mono text-slate-900 dark:text-slate-200">Docker</span> in{" "}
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

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-lg font-semibold text-slate-900 dark:text-white flex items-center gap-2">
            <Docker className="h-5 w-5" aria-hidden="true" />
            Docker Containers
          </h2>
          <p className="text-xs text-slate-500 dark:text-slate-400">
            Lightweight container status, lifecycle control, and logs over SSH
          </p>
        </div>

        <div className="flex items-center gap-2">
          <select
            aria-label="Select Docker host"
            value={hostId}
            onChange={(e) => onSelectHostId(Number(e.target.value))}
            className="rounded-lg border border-slate-300 dark:border-slate-700 bg-slate-100 dark:bg-slate-900 px-2.5 py-1.5 text-xs text-slate-900 dark:text-white focus:border-cyan-500 focus:outline-none focus-visible:ring-2 focus-visible:ring-cyan-500/60"
          >
            {dockerHosts.map((h) => (
              <option key={h.id} value={h.id}>
                {h.name}
              </option>
            ))}
          </select>
          <button
            type="button"
            onClick={() => void loadContainers()}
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

      {error && (
        <div className="rounded-xl border border-rose-300 dark:border-rose-900/50 bg-rose-50 dark:bg-rose-950/50 px-3 py-2 text-xs text-rose-700 dark:text-rose-300">
          {error}
        </div>
      )}

      <div className="grid grid-cols-1 gap-3 md:grid-cols-2 xl:grid-cols-3">
        {containers.map((c) => {
          const isRunning = c.state.toLowerCase() === "running";
          const isBusy = busyIds.has(c.name);
          return (
            <div
              key={c.id}
              className="rounded-2xl border border-slate-300/90 dark:border-slate-800 bg-slate-100 dark:bg-slate-900 p-4 flex flex-col justify-between gap-3 shadow-sm dark:shadow-none"
            >
              <div className="space-y-1.5">
                <div className="flex items-center justify-between gap-2">
                  <h3 className="font-semibold text-slate-900 dark:text-white truncate">
                    {c.name}
                  </h3>
                  <span
                    className={`rounded-full px-2 py-0.5 text-[11px] font-medium shrink-0 ${
                      isRunning
                        ? "bg-emerald-100 text-emerald-700 dark:bg-emerald-950 dark:text-emerald-400"
                        : "bg-slate-200/80 text-slate-600 dark:bg-slate-800 dark:text-slate-400"
                    }`}
                  >
                    {c.state}
                  </span>
                </div>
                <p className="font-mono text-[11px] text-slate-500 dark:text-slate-400 truncate">
                  {c.image}
                </p>
                <p className="text-xs text-slate-700 dark:text-slate-300">{c.status}</p>
                {c.ports && (
                  <p className="font-mono text-[11px] text-cyan-700 dark:text-cyan-400 break-all">
                    {c.ports}
                  </p>
                )}
              </div>

              <div className="flex flex-wrap items-center gap-1.5 pt-2 border-t border-slate-300/90 dark:border-slate-800">
                {!isRunning ? (
                  <button
                    type="button"
                    onClick={() => void executeAction(c.name, "start")}
                    disabled={isBusy}
                    className="inline-flex items-center gap-1 rounded-lg bg-emerald-100 dark:bg-emerald-600/20 px-2.5 py-1 text-xs font-medium text-emerald-700 dark:text-emerald-300 hover:bg-emerald-200 dark:hover:bg-emerald-600/30 disabled:opacity-40 transition"
                  >
                    <FluentPlay className="h-3 w-3" aria-hidden="true" /> Start
                  </button>
                ) : (
                  <button
                    type="button"
                    onClick={() => setConfirmAction({ name: c.name, action: "stop" })}
                    disabled={isBusy}
                    className="inline-flex items-center gap-1 rounded-lg bg-rose-100 dark:bg-rose-600/20 px-2.5 py-1 text-xs font-medium text-rose-700 dark:text-rose-300 hover:bg-rose-200 dark:hover:bg-rose-600/30 disabled:opacity-40 transition"
                  >
                    <FluentStop className="h-3 w-3" aria-hidden="true" /> Stop
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => setConfirmAction({ name: c.name, action: "restart" })}
                  disabled={isBusy}
                  className="inline-flex items-center gap-1 rounded-lg bg-slate-200/80 dark:bg-slate-800 px-2.5 py-1 text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-300/80 dark:hover:bg-slate-700 disabled:opacity-40 transition"
                >
                  <FluentDebugRestart className="h-3 w-3" aria-hidden="true" /> Restart
                </button>
                <button
                  type="button"
                  onClick={() => void handleViewLogs(c.name)}
                  disabled={isBusy}
                  className="ml-auto inline-flex items-center gap-1 rounded-lg bg-slate-200/80 dark:bg-slate-800 px-2.5 py-1 text-xs font-medium text-cyan-700 dark:text-cyan-300 hover:bg-slate-300/80 dark:hover:bg-slate-700 disabled:opacity-40 transition"
                >
                  <FluentSymbolFile className="h-3 w-3" aria-hidden="true" /> Logs
                </button>
              </div>
            </div>
          );
        })}
      </div>

      {!loading && containers.length === 0 && !error && (
        <div className="rounded-2xl border border-slate-300/90 dark:border-slate-800 bg-slate-100 dark:bg-slate-900 p-6 text-center text-xs text-slate-500 dark:text-slate-400">
          No containers found on this host.
        </div>
      )}

      <LogViewerModal
        open={logsModal !== null}
        title={
          logsModal ? (
            <>
              Logs: <span className="font-mono text-cyan-700 dark:text-cyan-400">{logsModal.name}</span>
            </>
          ) : null
        }
        logs={logsModal?.logs ?? ""}
        onClose={() => setLogsModal(null)}
      />

      <ConfirmDialog
        open={confirmAction !== null}
        title={
          confirmAction?.action === "stop" ? "Stop container?" : "Restart container?"
        }
        message={
          confirmAction ? (
            <>
              Are you sure you want to{" "}
              <span className="font-semibold text-slate-900 dark:text-white">
                {confirmAction.action}
              </span>{" "}
              container{" "}
              <span className="font-mono text-slate-900 dark:text-cyan-300">
                {confirmAction.name}
              </span>{" "}
              on <span className="font-medium text-slate-900 dark:text-white">{activeHost?.name}</span>?
            </>
          ) : null
        }
        confirmLabel={confirmAction?.action === "stop" ? "Stop Container" : "Restart Container"}
        variant={confirmAction?.action === "stop" ? "danger" : "warning"}
        busy={confirmAction ? busyIds.has(confirmAction.name) : false}
        onCancel={() => setConfirmAction(null)}
        onConfirm={() => {
          if (!confirmAction) return;
          const target = confirmAction;
          setConfirmAction(null);
          void executeAction(target.name, target.action);
        }}
      />
    </div>
  );
}
