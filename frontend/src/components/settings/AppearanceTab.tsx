import { LayoutGrid, Monitor, Moon, Rows3, Sun } from "lucide-react";
import { useDashboardLayout, type DashboardLayoutMode } from "../../hooks/useDashboardLayout";
import { useTheme, type ThemeMode } from "../../hooks/useTheme";
import type { Host } from "../../types";
import { INPUT_CLS } from "./shared";

interface AppearanceTabProps {
  hosts?: Host[];
}

export function AppearanceTab({ hosts = [] }: AppearanceTabProps) {
  const { mode, resolvedTheme, keepTerminalDark, setMode, setKeepTerminalDark } = useTheme();
  const { layout, featuredHostId, setLayout, setFeaturedHostId } = useDashboardLayout();

  const layoutChoices: Array<{
    value: DashboardLayoutMode;
    label: string;
    desc: string;
    icon: typeof LayoutGrid;
  }> = [
    {
      value: "hero",
      label: "Featured Node",
      desc: "Spotlight one selected node full-width with ring disk gauges above the server grid",
      icon: Rows3,
    },
    {
      value: "compact",
      label: "Compact Uniform",
      desc: "Equal-height cards showing primary disk and one-line GPU summary with expandable details",
      icon: LayoutGrid,
    },
  ];

  const themeChoices: Array<{ value: ThemeMode; label: string; desc: string; icon: typeof Moon }> = [
    { value: "dark", label: "Dark", desc: "High-contrast slate dark workspace", icon: Moon },
    { value: "light", label: "Light", desc: "Clean daylight interface", icon: Sun },
    {
      value: "system",
      label: "System",
      desc: `Follow OS preference (currently ${resolvedTheme})`,
      icon: Monitor,
    },
  ];

  return (
    <section className="max-w-2xl rounded-2xl border border-slate-300/90 dark:border-slate-800 bg-slate-100 dark:bg-slate-900 p-5 space-y-5 shadow-sm dark:shadow-none">
      <div>
        <h2 className="text-base font-semibold text-slate-900 dark:text-white">
          Theme & Appearance
        </h2>
        <p className="text-xs text-slate-500 dark:text-slate-400">
          Choose how LabOps looks across the dashboard, code editor, icons, and terminal.
        </p>
      </div>

      <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
        {themeChoices.map((choice) => {
          const Icon = choice.icon;
          const selected = mode === choice.value;
          return (
            <button
              key={choice.value}
              type="button"
              onClick={() => setMode(choice.value)}
              aria-pressed={selected}
              className={`flex flex-col items-start gap-1.5 rounded-xl border p-3.5 text-left transition ${
                selected
                  ? "border-cyan-500 bg-cyan-50 dark:bg-cyan-950/50 ring-1 ring-cyan-500"
                  : "border-slate-300/90 dark:border-slate-800 bg-slate-200/60 dark:bg-slate-950 hover:border-slate-400 dark:hover:border-slate-700"
              }`}
            >
              <div className="flex items-center gap-2 text-xs font-semibold text-slate-900 dark:text-white">
                <Icon
                  className={`h-4 w-4 ${selected ? "text-cyan-600 dark:text-cyan-400" : "text-slate-500"}`}
                  aria-hidden="true"
                />
                {choice.label}
              </div>
              <p className="text-[11px] text-slate-500 dark:text-slate-400">{choice.desc}</p>
            </button>
          );
        })}
      </div>

      <div className="rounded-xl border border-slate-300/90 dark:border-slate-800 bg-slate-200/60 dark:bg-slate-950 p-3.5">
        <label className="flex items-start justify-between gap-3 cursor-pointer">
          <div>
            <div className="text-xs font-semibold text-slate-900 dark:text-white">
              Keep terminal dark
            </div>
            <p className="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5">
              Preserve the dark xterm.js color palette even when Light theme is active.
            </p>
          </div>
          <input
            type="checkbox"
            checked={keepTerminalDark}
            onChange={(e) => setKeepTerminalDark(e.target.checked)}
            className="mt-0.5 h-4 w-4 rounded border-slate-400 accent-cyan-600"
          />
        </label>
      </div>

      <div className="border-t border-slate-300/80 dark:border-slate-800 pt-5 space-y-3">
        <div>
          <h3 className="text-sm font-semibold text-slate-900 dark:text-white">
            Dashboard Layout
          </h3>
          <p className="text-xs text-slate-500 dark:text-slate-400">
            Choose how node cards are arranged on the Homelab Nodes screen.
          </p>
        </div>

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          {layoutChoices.map((choice) => {
            const Icon = choice.icon;
            const selected = layout === choice.value;
            return (
              <button
                key={choice.value}
                type="button"
                onClick={() => setLayout(choice.value)}
                aria-pressed={selected}
                className={`flex flex-col items-start gap-1.5 rounded-xl border p-3.5 text-left transition ${
                  selected
                    ? "border-cyan-500 bg-cyan-50 dark:bg-cyan-950/50 ring-1 ring-cyan-500"
                    : "border-slate-300/90 dark:border-slate-800 bg-slate-200/60 dark:bg-slate-950 hover:border-slate-400 dark:hover:border-slate-700"
                }`}
              >
                <div className="flex items-center gap-2 text-xs font-semibold text-slate-900 dark:text-white">
                  <Icon
                    className={`h-4 w-4 ${selected ? "text-cyan-600 dark:text-cyan-400" : "text-slate-500"}`}
                    aria-hidden="true"
                  />
                  {choice.label}
                </div>
                <p className="text-[11px] text-slate-500 dark:text-slate-400">{choice.desc}</p>
              </button>
            );
          })}
        </div>

        {layout === "hero" && hosts.length > 0 && (
          <div className="rounded-xl border border-slate-300/90 dark:border-slate-800 bg-slate-200/60 dark:bg-slate-950 p-3.5 flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
            <div>
              <label
                htmlFor="featured-node-select"
                className="text-xs font-semibold text-slate-900 dark:text-white block"
              >
                Featured node
              </label>
              <p className="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5">
                Pick which node appears as the full-width card at the top of the dashboard.
              </p>
            </div>
            <select
              id="featured-node-select"
              value={featuredHostId ?? ""}
              onChange={(e) => setFeaturedHostId(e.target.value ? Number(e.target.value) : null)}
              className={`${INPUT_CLS} sm:w-52 shrink-0`}
            >
              <option value="">Auto (GPU / Windows / 3+ disks)</option>
              {hosts.map((h) => (
                <option key={h.id} value={h.id}>
                  {h.name} ({h.os_family})
                </option>
              ))}
            </select>
          </div>
        )}
      </div>
    </section>
  );
}
