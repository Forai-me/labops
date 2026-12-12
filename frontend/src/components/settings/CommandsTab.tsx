import { FormEvent, useState } from "react";
import { FluentAdd, FluentSave, FluentTrash } from "@react-symbols/icons/fluent";
import { Pencil } from "lucide-react";
import { apiCreateCommand, apiDeleteCommand, apiUpdateCommand } from "../../api";
import type { QuickCommand } from "../../types";
import { ConfirmDialog } from "../Modal";
import { INPUT_CLS } from "./shared";

interface CommandsTabProps {
  commands: QuickCommand[];
  onReload: () => Promise<void>;
}

export function CommandsTab({ commands, onReload }: CommandsTabProps) {
  const [cmdLabel, setCmdLabel] = useState("");
  const [cmdText, setCmdText] = useState("");
  const [cmdHostFilter, setCmdHostFilter] = useState("");
  const [cmdSortOrder, setCmdSortOrder] = useState(100);
  const [cmdError, setCmdError] = useState<string | null>(null);
  const [editingCmd, setEditingCmd] = useState<QuickCommand | null>(null);
  const [deleteCmdTarget, setDeleteCmdTarget] = useState<QuickCommand | null>(null);

  function startEditCommand(cmd: QuickCommand) {
    setCmdError(null);
    setEditingCmd(cmd);
    setCmdLabel(cmd.label);
    setCmdText(cmd.command);
    setCmdHostFilter(cmd.host_filter);
    setCmdSortOrder(cmd.sort_order);
  }

  function resetCommandForm() {
    setEditingCmd(null);
    setCmdLabel("");
    setCmdText("");
    setCmdHostFilter("");
    setCmdSortOrder(100);
    setCmdError(null);
  }

  async function handleSubmitCommand(e: FormEvent) {
    e.preventDefault();
    setCmdError(null);
    try {
      const payload = {
        label: cmdLabel,
        command: cmdText,
        host_filter: cmdHostFilter,
        sort_order: cmdSortOrder,
      };
      if (editingCmd) {
        await apiUpdateCommand(editingCmd.id, payload);
      } else {
        await apiCreateCommand(payload);
      }
      resetCommandForm();
      await onReload();
    } catch (err) {
      setCmdError(err instanceof Error ? err.message : "Failed to save command");
    }
  }

  async function confirmDeleteCommand() {
    if (!deleteCmdTarget) return;
    const target = deleteCmdTarget;
    setDeleteCmdTarget(null);
    setCmdError(null);
    try {
      await apiDeleteCommand(target.id);
      if (editingCmd?.id === target.id) resetCommandForm();
      await onReload();
    } catch (err) {
      setCmdError(err instanceof Error ? err.message : "Failed to delete command");
    }
  }

  return (
    <>
      <div className="grid grid-cols-1 gap-6 lg:grid-cols-5">
        <section className="lg:col-span-2 rounded-2xl border border-slate-300/90 dark:border-slate-800 bg-slate-100 dark:bg-slate-900 p-4 space-y-4 h-fit shadow-sm dark:shadow-none">
          <div>
            <h2 className="text-base font-semibold text-slate-900 dark:text-white">
              {editingCmd ? "Edit Quick Command" : "Add Quick Command"}
            </h2>
            <p className="text-xs text-slate-500 dark:text-slate-400">
              1-tap commands available in the terminal quick bar
            </p>
          </div>

          <form onSubmit={(e) => void handleSubmitCommand(e)} className="space-y-2.5 text-xs">
            <input
              placeholder="Label (e.g. Disk Usage)"
              value={cmdLabel}
              onChange={(e) => setCmdLabel(e.target.value)}
              required
              className={`w-full ${INPUT_CLS}`}
            />
            <input
              placeholder="Command (e.g. df -h)"
              value={cmdText}
              onChange={(e) => setCmdText(e.target.value)}
              required
              className={`w-full font-mono ${INPUT_CLS}`}
            />
            <div className="grid grid-cols-2 gap-2">
              <input
                placeholder="Host filter (empty = all)"
                value={cmdHostFilter}
                onChange={(e) => setCmdHostFilter(e.target.value)}
                title="Optional host name or comma-separated host names"
                className={INPUT_CLS}
              />
              <input
                type="number"
                min={0}
                max={10000}
                placeholder="Sort order"
                value={cmdSortOrder}
                onChange={(e) => setCmdSortOrder(Number(e.target.value))}
                className={INPUT_CLS}
              />
            </div>
            {cmdError && <p className="text-rose-600 dark:text-rose-400">{cmdError}</p>}
            <div className="flex gap-2">
              <button
                type="submit"
                className="flex-1 inline-flex items-center justify-center gap-1.5 rounded-lg bg-cyan-600 px-3 py-2 font-medium text-white hover:bg-cyan-500 transition"
              >
                {editingCmd ? (
                  <>
                    <FluentSave className="h-4 w-4" aria-hidden="true" />
                    Save Changes
                  </>
                ) : (
                  <>
                    <FluentAdd className="h-4 w-4" aria-hidden="true" />
                    Add Command
                  </>
                )}
              </button>
              {editingCmd && (
                <button
                  type="button"
                  onClick={resetCommandForm}
                  className="rounded-lg border border-slate-300 dark:border-slate-700 px-3 py-2 text-slate-700 dark:text-slate-300 hover:bg-slate-200/80 dark:hover:bg-slate-800 transition"
                >
                  Cancel
                </button>
              )}
            </div>
          </form>
        </section>

        <section className="lg:col-span-3 rounded-2xl border border-slate-300/90 dark:border-slate-800 bg-slate-100 dark:bg-slate-900 p-4 space-y-3 shadow-sm dark:shadow-none">
          <h2 className="text-base font-semibold text-slate-900 dark:text-white">
            Saved Commands ({commands.length})
          </h2>
          <div className="space-y-2 max-h-[60vh] overflow-y-auto">
            {commands.map((c) => (
              <div
                key={c.id}
                className="flex items-center justify-between gap-2 rounded-xl border border-slate-300/90 dark:border-slate-800 bg-slate-200/60 dark:bg-slate-950 px-3 py-2.5 text-xs"
              >
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-medium text-slate-900 dark:text-white">{c.label}</span>
                    {c.host_filter && (
                      <span className="rounded bg-cyan-100 dark:bg-cyan-950 px-1.5 py-0.5 font-mono text-[10px] text-cyan-700 dark:text-cyan-300">
                        {c.host_filter}
                      </span>
                    )}
                    <span className="text-[10px] text-slate-400">#{c.sort_order}</span>
                  </div>
                  <div className="font-mono text-[11px] text-slate-500 dark:text-slate-400 truncate mt-0.5">
                    {c.command}
                  </div>
                </div>
                <div className="flex items-center gap-1 shrink-0">
                  <button
                    type="button"
                    onClick={() => startEditCommand(c)}
                    title="Edit command"
                    aria-label={`Edit command ${c.label}`}
                    className="rounded p-1.5 text-slate-500 hover:bg-slate-200 hover:text-slate-900 dark:text-slate-400 dark:hover:bg-slate-800 dark:hover:text-white"
                  >
                    <Pencil className="h-3.5 w-3.5" aria-hidden="true" />
                  </button>
                  <button
                    type="button"
                    onClick={() => setDeleteCmdTarget(c)}
                    title="Delete command"
                    aria-label={`Delete command ${c.label}`}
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
        open={deleteCmdTarget !== null}
        title="Delete quick command?"
        message={
          deleteCmdTarget ? (
            <>
              Delete quick command{" "}
              <span className="font-semibold text-slate-900 dark:text-white">
                {deleteCmdTarget.label}
              </span>
              ?
            </>
          ) : null
        }
        confirmLabel="Delete Command"
        variant="danger"
        onCancel={() => setDeleteCmdTarget(null)}
        onConfirm={() => void confirmDeleteCommand()}
      />
    </>
  );
}
