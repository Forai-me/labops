import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Docker } from "@react-symbols/icons/files";
import {
  FluentDebugRestart,
  FluentPlay,
  FluentStop,
  FluentSymbolFile,
  FluentSync,
} from "@react-symbols/icons/fluent";
import { AlertTriangle, ArrowDownToLine, ExternalLink, FileCode2, Layers } from "lucide-react";
import {
  apiContainerAction,
  apiContainerLogs,
  apiListComposeStacks,
  apiListContainers,
  apiRunComposeStackAction,
  isAbortError,
} from "../api";
import type { ComposeAction, ComposeStack, DockerContainer, Host } from "../types";
import { ConfirmDialog, LogViewerModal } from "./Modal";

interface DockerViewProps {
  hosts: Host[];
  selectedHostId: number;
  onSelectHostId: (hostId: number) => void;
  onGoToSettings: () => void;
  onOpenFile: (hostId: number, path: string) => void;
}

type DockerSubTab = "containers" | "stacks";
type ContainerStateFilter = "all" | "running" | "stopped";

function isCriticalConsoleTarget(name: string): boolean {
  const lower = name.toLowerCase();
  return (
    lower === "labops" ||
    lower.includes("labops") ||
    lower === "caddy" ||
    lower === "traefik" ||
    lower === "nginx-proxy"
  );
}

export function DockerView({
  hosts,
  selectedHostId,
  onSelectHostId,
  onGoToSettings,
  onOpenFile,
}: DockerViewProps) {
  const dockerHosts = useMemo(() => hosts.filter((h) => h.has_docker), [hosts]);
  const activeHost = useMemo(
    () => dockerHosts.find((h) => h.id === selectedHostId) ?? dockerHosts[0] ?? null,
    [dockerHosts, selectedHostId]
  );
  const hostId = activeHost?.id ?? 0;

  const [subTab, setSubTab] = useState<DockerSubTab>("containers");
  const [containers, setContainers] = useState<DockerContainer[]>([]);
  const [stacks, setStacks] = useState<ComposeStack[]>([]);
  const [containerQuery, setContainerQuery] = useState("");
  const [stateFilter, setStateFilter] = useState<ContainerStateFilter>("all");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busyIds, setBusyIds] = useState<Set<string>>(() => new Set());
  const [confirmAction, setConfirmAction] = useState<{
    name: string;
    action: "stop" | "restart";
  } | null>(null);
  const [confirmStackAction, setConfirmStackAction] = useState<{
    stack: ComposeStack;
    configFiles: string[];
    action: ComposeAction;
  } | null>(null);

  const [logsModal, setLogsModal] = useState<{
    title: string;
    logs: string;
    streaming?: boolean;
  } | null>(null);

  const listAbortRef = useRef<AbortController | null>(null);
  const logsAbortRef = useRef<AbortController | null>(null);
  const streamAbortRef = useRef<AbortController | null>(null);

  const markBusy = useCallback((id: string, busy: boolean) => {
    setBusyIds((prev) => {
      const next = new Set(prev);
      if (busy) {
        next.add(id);
      } else {
        next.delete(id);
      }
      return next;
    });
  }, []);

  useEffect(() => {
    setLogsModal(null);
    setConfirmAction(null);
    setConfirmStackAction(null);
    logsAbortRef.current?.abort();
    streamAbortRef.current?.abort();
  }, [hostId]);

  const loadData = useCallback(async () => {
    listAbortRef.current?.abort();
    if (!hostId) {
      setContainers([]);
      setStacks([]);
      setError(null);
      setLoading(false);
      return;
    }
    const controller = new AbortController();
    listAbortRef.current = controller;
    setLoading(true);
    setError(null);
    try {
      if (subTab === "containers") {
        const list = await apiListContainers(hostId, controller.signal);
        if (controller.signal.aborted) return;
        setContainers(list);
      } else {
        const list = await apiListComposeStacks(hostId, controller.signal);
        if (controller.signal.aborted) return;
        setStacks(list);
      }
    } catch (err) {
      if (isAbortError(err) || controller.signal.aborted) return;
      if (subTab === "containers") setContainers([]);
      else setStacks([]);
      setError(
        err instanceof Error
          ? err.message
          : subTab === "containers"
            ? "Failed to load containers"
            : "Failed to load Compose stacks"
      );
    } finally {
      if (listAbortRef.current === controller) {
        setLoading(false);
      }
    }
  }, [hostId, subTab]);

  useEffect(() => {
    void loadData();
    return () => {
      listAbortRef.current?.abort();
      logsAbortRef.current?.abort();
      streamAbortRef.current?.abort();
    };
  }, [loadData]);

  async function executeAction(name: string, action: "start" | "stop" | "restart") {
    markBusy(name, true);
    setError(null);
    try {
      await apiContainerAction(hostId, name, action);
      await loadData();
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
      setLogsModal({ title: name, logs: data.logs || "(no logs)" });
    } catch (err) {
      if (isAbortError(err) || controller.signal.aborted) return;
      setError(err instanceof Error ? err.message : "Failed to load logs");
    } finally {
      markBusy(name, false);
    }
  }

  async function executeStackAction(
    stack: ComposeStack,
    configFiles: string[],
    action: ComposeAction
  ) {
    streamAbortRef.current?.abort();
    const controller = new AbortController();
    streamAbortRef.current = controller;

    const busyKey = `stack:${stack.project}`;
    markBusy(busyKey, true);
    setError(null);

    const actionLabel =
      action === "pull_up" ? "pull && up -d" : action === "up" ? "up -d" : action;
    setLogsModal({
      title: `${stack.project} (${actionLabel})`,
      logs: "Connecting to host...\n",
      streaming: true,
    });

    let firstChunk = true;
    try {
      await apiRunComposeStackAction(
        hostId,
        stack.project,
        configFiles,
        action,
        (chunk) => {
          setLogsModal((prev) => {
            if (!prev) return prev;
            const nextLogs = firstChunk ? chunk : `${prev.logs}${chunk}`;
            firstChunk = false;
            return { ...prev, logs: nextLogs };
          });
        },
        controller.signal
      );
      if (!controller.signal.aborted) {
        setLogsModal((prev) => (prev ? { ...prev, streaming: false } : null));
        await loadData();
      }
    } catch (err) {
      if (isAbortError(err) || controller.signal.aborted) return;
      const msg = err instanceof Error ? err.message : "Compose command failed";
      setLogsModal((prev) =>
        prev ? { ...prev, logs: `${prev.logs}\n[Error] ${msg}\n`, streaming: false } : null
      );
    } finally {
      markBusy(busyKey, false);
    }
  }

  const filteredContainers = useMemo(() => {
    const q = containerQuery.trim().toLowerCase();
    return containers.filter((c) => {
      const running = c.state.toLowerCase() === "running";
      if (stateFilter === "running" && !running) return false;
      if (stateFilter === "stopped" && running) return false;
      if (!q) return true;
      return (
        c.name.toLowerCase().includes(q) ||
        c.image.toLowerCase().includes(q) ||
        (c.compose_project ?? "").toLowerCase().includes(q)
      );
    });
  }, [containers, containerQuery, stateFilter]);

  const runningCount = useMemo(
    () => containers.filter((c) => c.state.toLowerCase() === "running").length,
    [containers]
  );

  if (hosts.length === 0) {
    return (
      <div className="rounded-2xl border border-slate-300/90 dark:border-slate-800 bg-slate-100 dark:bg-slate-900 p-6 text-center text-sm text-slate-600 dark:text-slate-400 space-y-3">
        <p>Add a host in Settings first to manage Docker containers and Compose stacks.</p>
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
            Docker
          </h2>
          <p className="text-xs text-slate-500 dark:text-slate-400">
            Containers, Compose stacks, Open UI links, and live logs over SSH
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div
            role="tablist"
            aria-label="Docker sections"
            className="flex items-center gap-1 rounded-xl border border-slate-300/90 dark:border-slate-800 bg-slate-100 dark:bg-slate-900 p-1"
          >
            <button
              type="button"
              role="tab"
              aria-selected={subTab === "containers"}
              onClick={() => setSubTab("containers")}
              className={`rounded-lg px-2.5 py-1 text-xs font-medium transition ${
                subTab === "containers"
                  ? "bg-cyan-600 text-white"
                  : "text-slate-600 dark:text-slate-300 hover:bg-slate-200/80 dark:hover:bg-slate-800"
              }`}
            >
              Containers
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={subTab === "stacks"}
              onClick={() => setSubTab("stacks")}
              className={`inline-flex items-center gap-1 rounded-lg px-2.5 py-1 text-xs font-medium transition ${
                subTab === "stacks"
                  ? "bg-cyan-600 text-white"
                  : "text-slate-600 dark:text-slate-300 hover:bg-slate-200/80 dark:hover:bg-slate-800"
              }`}
            >
              <Layers className="h-3.5 w-3.5" aria-hidden="true" />
              Compose Stacks
            </button>
          </div>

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
            onClick={() => void loadData()}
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

      {subTab === "containers" ? (
        <>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div
              role="group"
              aria-label="Filter container status"
              className="inline-flex items-center gap-1 rounded-xl border border-slate-300/90 dark:border-slate-800 bg-slate-100 dark:bg-slate-900 p-1"
            >
              {(
                [
                  { key: "all", label: `All (${containers.length})` },
                  { key: "running", label: `Running (${runningCount})` },
                  { key: "stopped", label: `Stopped (${containers.length - runningCount})` },
                ] as const
              ).map((item) => (
                <button
                  key={item.key}
                  type="button"
                  onClick={() => setStateFilter(item.key)}
                  aria-pressed={stateFilter === item.key}
                  className={`rounded-lg px-2.5 py-1 text-xs font-medium transition ${
                    stateFilter === item.key
                      ? "bg-cyan-600 text-white"
                      : "text-slate-600 dark:text-slate-300 hover:bg-slate-200/80 dark:hover:bg-slate-800"
                  }`}
                >
                  {item.label}
                </button>
              ))}
            </div>
            <input
              aria-label="Filter containers"
              placeholder="Filter by name, image, or stack..."
              value={containerQuery}
              onChange={(e) => setContainerQuery(e.target.value)}
              className="w-full sm:w-64 rounded-lg border border-slate-300 dark:border-slate-700 bg-slate-100 dark:bg-slate-900 px-3 py-1.5 text-xs text-slate-900 dark:text-white focus:border-cyan-500 focus:outline-none focus-visible:ring-2 focus-visible:ring-cyan-500/60"
            />
          </div>

          <div className="grid grid-cols-1 gap-3 md:grid-cols-2 xl:grid-cols-3">
            {filteredContainers.map((c) => {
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
                    {c.compose_project && (
                      <div className="flex items-center gap-1.5 pt-0.5">
                        <span className="inline-flex items-center gap-1 rounded bg-slate-200/80 dark:bg-slate-800 px-1.5 py-0.5 font-mono text-[10px] text-slate-700 dark:text-slate-300">
                          <Layers className="h-2.5 w-2.5 text-cyan-600 dark:text-cyan-400" aria-hidden="true" />
                          {c.compose_project}
                        </span>
                      </div>
                    )}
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

                    <div className="ml-auto flex items-center gap-1.5">
                      {c.ui_url && (
                        <a
                          href={c.ui_url}
                          target="_blank"
                          rel="noopener noreferrer"
                          title={`Open ${c.ui_url}`}
                          className="inline-flex items-center gap-1 rounded-lg border border-cyan-400/60 dark:border-cyan-500/35 bg-cyan-50 dark:bg-cyan-500/10 px-2.5 py-1 text-xs font-medium text-cyan-800 dark:text-cyan-300 hover:bg-cyan-100 dark:hover:bg-cyan-500/20 transition"
                        >
                          Open UI
                          <ExternalLink className="h-3 w-3" aria-hidden="true" />
                        </a>
                      )}
                      <button
                        type="button"
                        onClick={() => void handleViewLogs(c.name)}
                        disabled={isBusy}
                        className="inline-flex items-center gap-1 rounded-lg bg-slate-200/80 dark:bg-slate-800 px-2.5 py-1 text-xs font-medium text-cyan-700 dark:text-cyan-300 hover:bg-slate-300/80 dark:hover:bg-slate-700 disabled:opacity-40 transition"
                      >
                        <FluentSymbolFile className="h-3 w-3" aria-hidden="true" /> Logs
                      </button>
                    </div>
                  </div>
                </div>
              );
            })}
          </div>

          {!loading && filteredContainers.length === 0 && !error && (
            <div className="rounded-2xl border border-slate-300/90 dark:border-slate-800 bg-slate-100 dark:bg-slate-900 p-6 text-center text-xs text-slate-500 dark:text-slate-400">
              {containers.length === 0
                ? "No containers found on this host."
                : "No containers match the current filter."}
            </div>
          )}
        </>
      ) : (
        <>
          <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
            {stacks.map((stack) => {
              const primaryFile = stack.config_files[0] ?? "";
              const isBusy = busyIds.has(`stack:${stack.project}`);
              const allRunning =
                stack.services_total > 0 && stack.services_running === stack.services_total;
              return (
                <div
                  key={stack.project}
                  className="rounded-2xl border border-slate-300/90 dark:border-slate-800 bg-slate-100 dark:bg-slate-900 p-4 flex flex-col justify-between gap-3 shadow-sm dark:shadow-none"
                >
                  <div className="space-y-2">
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0">
                        <h3 className="font-semibold text-slate-900 dark:text-white flex items-center gap-1.5 truncate">
                          <Layers
                            className="h-4 w-4 text-cyan-600 dark:text-cyan-400 shrink-0"
                            aria-hidden="true"
                          />
                          {stack.project}
                        </h3>
                        {primaryFile && (
                          <p
                            className="font-mono text-[11px] text-slate-500 dark:text-slate-400 truncate mt-0.5"
                            title={primaryFile}
                          >
                            {primaryFile}
                          </p>
                        )}
                      </div>
                      <span
                        className={`rounded-full px-2 py-0.5 text-[11px] font-medium shrink-0 ${
                          allRunning
                            ? "bg-emerald-100 text-emerald-700 dark:bg-emerald-950 dark:text-emerald-400"
                            : "bg-slate-200/80 text-slate-600 dark:bg-slate-800 dark:text-slate-300"
                        }`}
                      >
                        {stack.status}
                      </span>
                    </div>

                    {stack.containers.length > 0 && (
                      <div className="flex flex-wrap items-center gap-1">
                        {stack.containers.map((name) => (
                          <span
                            key={name}
                            className="rounded bg-slate-200/80 dark:bg-slate-800 px-1.5 py-0.5 font-mono text-[10px] text-slate-700 dark:text-slate-300"
                          >
                            {name}
                          </span>
                        ))}
                      </div>
                    )}
                  </div>

                  <div className="flex flex-wrap items-center gap-1.5 pt-2 border-t border-slate-300/90 dark:border-slate-800">
                    <button
                      type="button"
                      disabled={!primaryFile || isBusy}
                      onClick={() => primaryFile && onOpenFile(hostId, primaryFile)}
                      title={
                        primaryFile
                          ? `Edit ${primaryFile} in LabOps Files`
                          : "Compose file path unknown"
                      }
                      className="inline-flex items-center gap-1 rounded-lg bg-slate-200/80 dark:bg-slate-800 px-2.5 py-1 text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-300/80 dark:hover:bg-slate-700 disabled:opacity-40 transition"
                    >
                      <FileCode2 className="h-3.5 w-3.5 text-cyan-600 dark:text-cyan-400" aria-hidden="true" />
                      Edit
                    </button>
                    <button
                      type="button"
                      disabled={!primaryFile || isBusy}
                      onClick={() =>
                        primaryFile &&
                        setConfirmStackAction({
                          stack,
                          configFiles: stack.config_files,
                          action: "up",
                        })
                      }
                      title="Apply compose config without pulling images (docker compose up -d)"
                      className="inline-flex items-center gap-1 rounded-lg bg-emerald-100 dark:bg-emerald-600/20 px-2.5 py-1 text-xs font-medium text-emerald-700 dark:text-emerald-300 hover:bg-emerald-200 dark:hover:bg-emerald-600/30 disabled:opacity-40 transition"
                    >
                      <FluentPlay className="h-3 w-3" aria-hidden="true" />
                      Up
                    </button>
                    <button
                      type="button"
                      disabled={!primaryFile || isBusy}
                      onClick={() =>
                        primaryFile &&
                        setConfirmStackAction({
                          stack,
                          configFiles: stack.config_files,
                          action: "restart",
                        })
                      }
                      className="inline-flex items-center gap-1 rounded-lg bg-slate-200/80 dark:bg-slate-800 px-2.5 py-1 text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-300/80 dark:hover:bg-slate-700 disabled:opacity-40 transition"
                    >
                      <FluentDebugRestart className="h-3 w-3" aria-hidden="true" />
                      Restart
                    </button>
                    <button
                      type="button"
                      disabled={!primaryFile || isBusy}
                      onClick={() =>
                        primaryFile &&
                        setConfirmStackAction({
                          stack,
                          configFiles: stack.config_files,
                          action: "down",
                        })
                      }
                      title="Stop and remove stack containers (docker compose down)"
                      className="inline-flex items-center gap-1 rounded-lg bg-rose-100 dark:bg-rose-600/20 px-2.5 py-1 text-xs font-medium text-rose-700 dark:text-rose-300 hover:bg-rose-200 dark:hover:bg-rose-600/30 disabled:opacity-40 transition"
                    >
                      <FluentStop className="h-3 w-3" aria-hidden="true" />
                      Down
                    </button>
                    <button
                      type="button"
                      disabled={!primaryFile || isBusy}
                      onClick={() =>
                        primaryFile &&
                        setConfirmStackAction({
                          stack,
                          configFiles: stack.config_files,
                          action: "pull_up",
                        })
                      }
                      className="ml-auto inline-flex items-center gap-1 rounded-lg bg-cyan-600 px-3 py-1 text-xs font-medium text-white hover:bg-cyan-500 disabled:opacity-40 transition"
                    >
                      <ArrowDownToLine className="h-3.5 w-3.5" aria-hidden="true" />
                      Pull & Up
                    </button>
                  </div>
                </div>
              );
            })}
          </div>

          {!loading && stacks.length === 0 && !error && (
            <div className="rounded-2xl border border-slate-300/90 dark:border-slate-800 bg-slate-100 dark:bg-slate-900 p-6 text-center text-xs text-slate-500 dark:text-slate-400">
              No Docker Compose projects discovered on this host.
            </div>
          )}
        </>
      )}

      <LogViewerModal
        open={logsModal !== null}
        title={
          logsModal ? (
            <span className="inline-flex items-center gap-2">
              <span>
                Logs:{" "}
                <span className="font-mono text-cyan-700 dark:text-cyan-400">
                  {logsModal.title}
                </span>
              </span>
              {logsModal.streaming && (
                <span className="rounded-full bg-cyan-100 dark:bg-cyan-950 px-2 py-0.5 text-[10px] font-medium text-cyan-800 dark:text-cyan-300 animate-pulse">
                  running...
                </span>
              )}
            </span>
          ) : null
        }
        logs={logsModal?.logs ?? ""}
        onClose={() => {
          streamAbortRef.current?.abort();
          setLogsModal(null);
        }}
      />

      <ConfirmDialog
        open={confirmAction !== null}
        title={confirmAction?.action === "stop" ? "Stop container?" : "Restart container?"}
        message={
          confirmAction ? (
            <div className="space-y-2">
              <p>
                Are you sure you want to{" "}
                <span className="font-semibold text-slate-900 dark:text-white">
                  {confirmAction.action}
                </span>{" "}
                container{" "}
                <span className="font-mono text-slate-900 dark:text-cyan-300">
                  {confirmAction.name}
                </span>{" "}
                on{" "}
                <span className="font-medium text-slate-900 dark:text-white">
                  {activeHost?.name}
                </span>
                ?
              </p>
              {isCriticalConsoleTarget(confirmAction.name) && (
                <div className="flex items-start gap-2 rounded-lg border border-amber-300 dark:border-amber-700/60 bg-amber-50 dark:bg-amber-950/40 p-2 text-[11px] text-amber-800 dark:text-amber-300">
                  <AlertTriangle className="h-4 w-4 shrink-0 mt-0.5" aria-hidden="true" />
                  <span>
                    This container appears to be LabOps or your reverse proxy — stopping or
                    restarting it may disconnect your console.
                  </span>
                </div>
              )}
            </div>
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

      <ConfirmDialog
        open={confirmStackAction !== null}
        title={
          confirmStackAction?.action === "pull_up"
            ? "Pull images & redeploy stack?"
            : confirmStackAction?.action === "up"
              ? "Apply Compose stack?"
              : confirmStackAction?.action === "down"
                ? "Take Compose stack down?"
                : "Restart Compose stack?"
        }
        message={
          confirmStackAction ? (
            <div className="space-y-2">
              <p>
                Run{" "}
                <span className="font-mono font-semibold text-slate-900 dark:text-cyan-300">
                  {confirmStackAction.action === "pull_up"
                    ? "docker compose pull && up -d"
                    : confirmStackAction.action === "up"
                      ? "docker compose up -d"
                      : `docker compose ${confirmStackAction.action}`}
                </span>{" "}
                for stack{" "}
                <span className="font-semibold text-slate-900 dark:text-white">
                  {confirmStackAction.stack.project}
                </span>{" "}
                on{" "}
                <span className="font-medium text-slate-900 dark:text-white">
                  {activeHost?.name}
                </span>
                ?
              </p>
              <p className="font-mono text-[11px] text-slate-500 dark:text-slate-400 break-all">
                {confirmStackAction.configFiles.join(", ")}
              </p>
              {(isCriticalConsoleTarget(confirmStackAction.stack.project) ||
                confirmStackAction.stack.containers.some(isCriticalConsoleTarget)) && (
                <div className="flex items-start gap-2 rounded-lg border border-amber-300 dark:border-amber-700/60 bg-amber-50 dark:bg-amber-950/40 p-2 text-[11px] text-amber-800 dark:text-amber-300">
                  <AlertTriangle className="h-4 w-4 shrink-0 mt-0.5" aria-hidden="true" />
                  <span>
                    This stack includes LabOps or your reverse proxy — recreating or stopping it
                    from inside LabOps may terminate this connection mid-flight.
                  </span>
                </div>
              )}
            </div>
          ) : null
        }
        confirmLabel={
          confirmStackAction?.action === "pull_up"
            ? "Pull & Up"
            : confirmStackAction?.action === "up"
              ? "Run Up -d"
              : confirmStackAction?.action === "down"
                ? "Run Down"
                : "Restart Stack"
        }
        variant={
          confirmStackAction?.action === "down"
            ? "danger"
            : confirmStackAction?.action === "restart"
              ? "warning"
              : "primary"
        }
        busy={confirmStackAction ? busyIds.has(`stack:${confirmStackAction.stack.project}`) : false}
        onCancel={() => setConfirmStackAction(null)}
        onConfirm={() => {
          if (!confirmStackAction) return;
          const { stack, configFiles, action } = confirmStackAction;
          setConfirmStackAction(null);
          void executeStackAction(stack, configFiles, action);
        }}
      />
    </div>
  );
}
