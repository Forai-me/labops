import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { FluentSync } from "@react-symbols/icons/fluent";
import { apiListAuditLogs, isAbortError } from "../../api";
import type { AuditEntry } from "../../types";
import { formatUtcToLocal } from "../../utils/time";
import { INPUT_CLS } from "./shared";

export function AuditLogTab() {
  const [auditLogs, setAuditLogs] = useState<AuditEntry[]>([]);
  const [loadingAudit, setLoadingAudit] = useState(false);
  const [auditError, setAuditError] = useState<string | null>(null);
  const [auditSearch, setAuditSearch] = useState("");
  const auditAbortRef = useRef<AbortController | null>(null);

  const loadAudit = useCallback(async () => {
    auditAbortRef.current?.abort();
    const controller = new AbortController();
    auditAbortRef.current = controller;
    setLoadingAudit(true);
    setAuditError(null);
    try {
      const logs = await apiListAuditLogs(200, controller.signal);
      if (!controller.signal.aborted) setAuditLogs(logs);
    } catch (err) {
      if (isAbortError(err) || controller.signal.aborted) return;
      setAuditError(err instanceof Error ? err.message : "Failed to load audit logs");
    } finally {
      if (auditAbortRef.current === controller) setLoadingAudit(false);
    }
  }, []);

  useEffect(() => {
    void loadAudit();
    return () => auditAbortRef.current?.abort();
  }, [loadAudit]);

  const filteredAuditLogs = useMemo(() => {
    const q = auditSearch.trim().toLowerCase();
    if (!q) return auditLogs;
    return auditLogs.filter(
      (entry) =>
        entry.action.toLowerCase().includes(q) ||
        entry.target.toLowerCase().includes(q) ||
        entry.detail.toLowerCase().includes(q) ||
        entry.username.toLowerCase().includes(q)
    );
  }, [auditLogs, auditSearch]);

  return (
    <section className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <input
          aria-label="Filter audit log"
          placeholder="Filter audit log (action, target, detail, user)..."
          value={auditSearch}
          onChange={(e) => setAuditSearch(e.target.value)}
          className={`w-full max-w-sm ${INPUT_CLS}`}
        />
        <button
          type="button"
          onClick={() => void loadAudit()}
          className="inline-flex items-center gap-1 rounded-lg border border-slate-300 dark:border-slate-700 bg-slate-100 dark:bg-slate-900 px-3 py-1.5 text-xs text-slate-700 dark:text-slate-200 hover:bg-slate-200/80 dark:hover:bg-slate-800 transition"
        >
          <FluentSync
            className={`h-3.5 w-3.5 text-cyan-600 dark:text-cyan-400 ${loadingAudit ? "animate-spin" : ""}`}
            aria-hidden="true"
          />
          Refresh
        </button>
      </div>

      {auditError && (
        <div className="rounded-xl border border-rose-300 dark:border-rose-900/50 bg-rose-50 dark:bg-rose-950/50 px-3 py-2 text-xs text-rose-700 dark:text-rose-300">
          {auditError}
        </div>
      )}

      <div className="rounded-2xl border border-slate-300/90 dark:border-slate-800 bg-slate-100 dark:bg-slate-900 overflow-hidden shadow-sm dark:shadow-none">
        {filteredAuditLogs.length === 0 ? (
          <p className="p-4 text-xs text-slate-500">No audit events recorded yet.</p>
        ) : (
          filteredAuditLogs.map((entry) => (
            <div
              key={entry.id}
              className="flex flex-col gap-1 border-b border-slate-300/80 dark:border-slate-800/80 px-4 py-2.5 text-xs last:border-b-0"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2 min-w-0">
                  <span className="rounded bg-slate-200/80 dark:bg-slate-800 px-2 py-0.5 font-mono text-[11px] text-cyan-700 dark:text-cyan-300 shrink-0">
                    {entry.action}
                  </span>
                  <span className="font-mono text-slate-900 dark:text-white truncate">
                    {entry.target}
                  </span>
                </div>
                <div
                  className="text-slate-500 dark:text-slate-400 text-[11px] shrink-0"
                  title={entry.created_at}
                >
                  {entry.username} · {formatUtcToLocal(entry.created_at)}
                </div>
              </div>
              {entry.detail && (
                <div className="font-mono text-[11px] text-slate-500 dark:text-slate-400 break-all pl-0.5">
                  {entry.detail}
                </div>
              )}
            </div>
          ))
        )}
      </div>
    </section>
  );
}
