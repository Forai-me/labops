import { useEffect, useState } from "react";
import { FluentCompareChanges } from "@react-symbols/icons/fluent";
import { Palette, Power, Server, ShieldAlert, ShieldCheck, TerminalSquare } from "lucide-react";
import type { Host, QuickCommand } from "../types";
import { AppearanceTab } from "./settings/AppearanceTab";
import { AuditLogTab } from "./settings/AuditLogTab";
import { CommandsTab } from "./settings/CommandsTab";
import { HostsTab } from "./settings/HostsTab";
import { ProtectedPathsTab } from "./settings/ProtectedPathsTab";
import { SecurityTab } from "./settings/SecurityTab";
import { WolTab } from "./settings/WolTab";
import type { SettingsSubTab } from "./settings/shared";

export type { SettingsSubTab };

interface SettingsViewProps {
  hosts: Host[];
  commands: QuickCommand[];
  initialSubTab?: SettingsSubTab;
  onReload: () => Promise<void>;
}

const SETTINGS_TABS: Array<{ key: SettingsSubTab; label: string; icon: typeof Server }> = [
  { key: "hosts", label: "Hosts", icon: Server },
  { key: "wol", label: "Wake-on-LAN", icon: Power },
  { key: "security", label: "Security & 2FA", icon: ShieldCheck },
  { key: "commands", label: "Quick Commands", icon: TerminalSquare },
  { key: "protected", label: "Protected Paths", icon: ShieldAlert },
  { key: "appearance", label: "Appearance", icon: Palette },
  { key: "audit", label: "Audit Log", icon: ShieldCheck },
];

export function SettingsView({
  hosts,
  commands,
  initialSubTab = "hosts",
  onReload,
}: SettingsViewProps) {
  const [subTab, setSubTab] = useState<SettingsSubTab>(initialSubTab);

  useEffect(() => {
    setSubTab(initialSubTab);
  }, [initialSubTab]);

  return (
    <div className="space-y-4">
      <div
        role="tablist"
        aria-label="Settings sections"
        className="flex items-center gap-1.5 overflow-x-auto no-scrollbar rounded-2xl border border-slate-300/90 dark:border-slate-800 bg-slate-100 dark:bg-slate-900 p-1.5 shadow-sm dark:shadow-none"
      >
        {SETTINGS_TABS.map((tab) => {
          const Icon = tab.icon;
          const active = subTab === tab.key;
          return (
            <button
              key={tab.key}
              type="button"
              role="tab"
              aria-selected={active}
              onClick={() => setSubTab(tab.key)}
              className={`shrink-0 inline-flex items-center gap-1.5 rounded-xl px-3 py-1.5 text-xs font-medium transition ${
                active
                  ? "bg-cyan-600 text-white shadow-sm"
                  : "text-slate-600 dark:text-slate-300 hover:bg-slate-200/80 dark:hover:bg-slate-800 hover:text-slate-900 dark:hover:text-white"
              }`}
            >
              {tab.key === "audit" ? (
                <FluentCompareChanges className="h-3.5 w-3.5" aria-hidden="true" />
              ) : (
                <Icon className="h-3.5 w-3.5" aria-hidden="true" />
              )}
              {tab.label}
            </button>
          );
        })}
      </div>

      {subTab === "hosts" && <HostsTab hosts={hosts} onReload={onReload} />}
      {subTab === "wol" && <WolTab hosts={hosts} />}
      {subTab === "security" && <SecurityTab />}
      {subTab === "commands" && <CommandsTab commands={commands} onReload={onReload} />}
      {subTab === "protected" && <ProtectedPathsTab />}
      {subTab === "appearance" && <AppearanceTab hosts={hosts} />}
      {subTab === "audit" && <AuditLogTab />}
    </div>
  );
}
