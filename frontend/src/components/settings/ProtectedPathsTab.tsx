import { FormEvent, useCallback, useEffect, useRef, useState } from "react";
import { FluentAdd, FluentSave, FluentSync, FluentTrash } from "@react-symbols/icons/fluent";
import { Pencil } from "lucide-react";
import {
  apiAddProtectedPath,
  apiListProtectedPaths,
  apiRemoveProtectedPath,
  apiUpdateProtectedPath,
  isAbortError,
} from "../../api";
import type { ProtectedPath } from "../../types";
import { ConfirmDialog } from "../Modal";
import { INPUT_CLS } from "./shared";

export function ProtectedPathsTab() {
  const [protectedPaths, setProtectedPaths] = useState<ProtectedPath[]>([]);
  const [loadingPaths, setLoadingPaths] = useState(false);
  const [pathPrefix, setPathPrefix] = useState("");
  const [pathReason, setPathReason] = useState("");
  const [pathError, setPathError] = useState<string | null>(null);
  const [editingPath, setEditingPath] = useState<ProtectedPath | null>(null);
  const [deletePathTarget, setDeletePathTarget] = useState<ProtectedPath | null>(null);
  const pathsAbortRef = useRef<AbortController | null>(null);

  const loadProtectedPaths = useCallback(async () => {
    pathsAbortRef.current?.abort();
    const controller = new AbortController();
    pathsAbortRef.current = controller;
    setLoadingPaths(true);
    setPathError(null);
    try {
      const list = await apiListProtectedPaths(controller.signal);
      if (!controller.signal.aborted) setProtectedPaths(list);
    } catch (err) {
      if (isAbortError(err) || controller.signal.aborted) return;
      setPathError(err instanceof Error ? err.message : "Failed to load protected paths");
    } finally {
      if (pathsAbortRef.current === controller) setLoadingPaths(false);
    }
  }, []);

  useEffect(() => {
    void loadProtectedPaths();
    return () => pathsAbortRef.current?.abort();
  }, [loadProtectedPaths]);

  function startEditPath(item: ProtectedPath) {
    setPathError(null);
    setEditingPath(item);
    setPathPrefix(item.path_prefix);
    setPathReason(item.reason);
  }

  function resetPathForm() {
    setEditingPath(null);
    setPathPrefix("");
    setPathReason("");
    setPathError(null);
  }

  async function handleSubmitPath(e: FormEvent) {
    e.preventDefault();
    setPathError(null);
    try {
      if (editingPath) {
        await apiUpdateProtectedPath(editingPath.id, pathPrefix, pathReason);
      } else {
        await apiAddProtectedPath(pathPrefix, pathReason);
      }
      resetPathForm();
      await loadProtectedPaths();
    } catch (err) {
      setPathError(err instanceof Error ? err.message : "Failed to save protected path");
    }
  }

  async function confirmDeletePath() {
    if (!deletePathTarget) return;
    const target = deletePathTarget;
    setDeletePathTarget(null);
    setPathError(null);
    try {
      await apiRemoveProtectedPath(target.id);
      if (editingPath?.id === target.id) resetPathForm();
      await loadProtectedPaths();
    } catch (err) {
      setPathError(err instanceof Error ? err.message : "Failed to delete protected path");
    }
  }

  return (
    <>
      <div className="grid grid-cols-1 gap-6 lg:grid-cols-5">
        <section className="lg:col-span-2 rounded-2xl border border-slate-300/90 dark:border-slate-800 bg-slate-100 dark:bg-slate-900 p-4 space-y-4 h-fit shadow-sm dark:shadow-none">
          <div>
            <h2 className="text-base font-semibold text-slate-900 dark:text-white">
              {editingPath ? "Edit Protected Path" : "Add Protected Path"}
            </h2>
            <p className="text-xs text-slate-500 dark:text-slate-400">
              Writes require explicit confirmation; deletes, uploads, and mkdir are blocked.
            </p>
          </div>

          <form onSubmit={(e) => void handleSubmitPath(e)} className="space-y-2.5 text-xs">
            <input
              placeholder="Path prefix (e.g. /var/lib/docker)"
              value={pathPrefix}
              onChange={(e) => setPathPrefix(e.target.value)}
              required
              className={`w-full font-mono ${INPUT_CLS}`}
            />
            <input
              placeholder="Reason (e.g. Critical runtime data)"
              value={pathReason}
              onChange={(e) => setPathReason(e.target.value)}
              className={`w-full ${INPUT_CLS}`}
            />
            {pathError && <p className="text-rose-600 dark:text-rose-400">{pathError}</p>}
            <div className="flex gap-2">
              <button
                type="submit"
                className="flex-1 inline-flex items-center justify-center gap-1.5 rounded-lg bg-cyan-600 px-3 py-2 font-medium text-white hover:bg-cyan-500 transition"
              >
                {editingPath ? (
                  <>
                    <FluentSave className="h-4 w-4" aria-hidden="true" />
                    Save Path
                  </>
                ) : (
                  <>
                    <FluentAdd className="h-4 w-4" aria-hidden="true" />
                    Add Protected Path
                  </>
                )}
              </button>
              {editingPath && (
                <button
                  type="button"
                  onClick={resetPathForm}
                  className="rounded-lg border border-slate-300 dark:border-slate-700 px-3 py-2 text-slate-700 dark:text-slate-300 hover:bg-slate-200/80 dark:hover:bg-slate-800 transition"
                >
                  Cancel
                </button>
              )}
            </div>
          </form>
        </section>

        <section className="lg:col-span-3 rounded-2xl border border-slate-300/90 dark:border-slate-800 bg-slate-100 dark:bg-slate-900 p-4 space-y-3 shadow-sm dark:shadow-none">
          <div className="flex items-center justify-between">
            <h2 className="text-base font-semibold text-slate-900 dark:text-white">
              Protected Prefixes ({protectedPaths.length})
            </h2>
            <button
              type="button"
              onClick={() => void loadProtectedPaths()}
              className="inline-flex items-center gap-1 rounded-lg border border-slate-300 dark:border-slate-700 px-2.5 py-1 text-xs text-slate-700 dark:text-slate-200 hover:bg-slate-200/80 dark:hover:bg-slate-800"
            >
              <FluentSync
                className={`h-3.5 w-3.5 text-cyan-600 dark:text-cyan-400 ${loadingPaths ? "animate-spin" : ""}`}
                aria-hidden="true"
              />
              Refresh
            </button>
          </div>
          <div className="space-y-2">
            {protectedPaths.map((p) => (
              <div
                key={p.id}
                className="flex items-center justify-between gap-2 rounded-xl border border-slate-300/90 dark:border-slate-800 bg-slate-200/60 dark:bg-slate-950 px-3 py-2.5 text-xs"
              >
                <div className="min-w-0">
                  <div className="font-mono font-semibold text-amber-700 dark:text-amber-300">
                    {p.path_prefix}
                  </div>
                  {p.reason && (
                    <div className="text-[11px] text-slate-500 dark:text-slate-400">
                      {p.reason}
                    </div>
                  )}
                </div>
                <div className="flex items-center gap-1 shrink-0">
                  <button
                    type="button"
                    onClick={() => startEditPath(p)}
                    title="Edit protected path"
                    aria-label={`Edit protected path ${p.path_prefix}`}
                    className="rounded p-1.5 text-slate-500 hover:bg-slate-200 hover:text-slate-900 dark:text-slate-400 dark:hover:bg-slate-800 dark:hover:text-white"
                  >
                    <Pencil className="h-3.5 w-3.5" aria-hidden="true" />
                  </button>
                  <button
                    type="button"
                    onClick={() => setDeletePathTarget(p)}
                    title="Remove protected path"
                    aria-label={`Remove protected path ${p.path_prefix}`}
                    className="rounded p-1.5 text-slate-500 hover:bg-rose-100 hover:text-rose-700 dark:text-slate-400 dark:hover:bg-rose-950 dark:hover:text-rose-400"
                  >
                    <FluentTrash className="h-3.5 w-3.5" aria-hidden="true" />
                  </button>
                </div>
              </div>
            ))}
          </div>
        </section>
      </div>

      <ConfirmDialog
        open={deletePathTarget !== null}
        title="Remove protected path?"
        message={
          deletePathTarget ? (
            <>
              Remove write/delete protection for{" "}
              <span className="font-mono font-semibold text-slate-900 dark:text-amber-300">
                {deletePathTarget.path_prefix}
              </span>
              ?
            </>
          ) : null
        }
        confirmLabel="Remove Protection"
        variant="warning"
        onCancel={() => setDeletePathTarget(null)}
        onConfirm={() => void confirmDeletePath()}
      />
    </>
  );
}
