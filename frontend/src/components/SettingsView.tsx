import { FormEvent, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  FluentAdd,
  FluentCompareChanges,
  FluentSave,
  FluentSync,
  FluentTrash,
} from "@react-symbols/icons/fluent";
import {
  Check,
  Copy,
  KeyRound,
  Monitor,
  Moon,
  Palette,
  Pencil,
  Radar,
  Server,
  ShieldAlert,
  ShieldCheck,
  Sun,
  TerminalSquare,
} from "lucide-react";
import QRCode from "qrcode";
import {
  api2FADisable,
  api2FAEnable,
  api2FASetup,
  api2FAStatus,
  apiAddProtectedPath,
  apiCreateCommand,
  apiCreateHost,
  apiDeleteCommand,
  apiDeleteHost,
  apiListAuditLogs,
  apiListProtectedPaths,
  apiProbeHost,
  apiRemoveKnownHost,
  apiRemoveProtectedPath,
  apiTrustHostKey,
  apiUpdateCommand,
  apiUpdateHost,
  apiUpdateProtectedPath,
  isAbortError,
} from "../api";
import { useTheme, type ThemeMode } from "../hooks/useTheme";
import type {
  AuditEntry,
  Host,
  HostInput,
  OsFamily,
  ProtectedPath,
  QuickCommand,
  TwoFactorSetup,
} from "../types";
import { formatUtcToLocal } from "../utils/time";
import { ConfirmDialog, Modal } from "./Modal";

export type SettingsSubTab =
  | "hosts"
  | "security"
  | "commands"
  | "protected"
  | "appearance"
  | "audit";

interface SettingsViewProps {
  hosts: Host[];
  commands: QuickCommand[];
  initialSubTab?: SettingsSubTab;
  onReload: () => Promise<void>;
}

const EMPTY_HOST_FORM: HostInput = {
  name: "",
  hostname: "",
  port: 22,
  username: "user",
  description: "",
  os_family: "linux",
  has_docker: false,
  has_proxmox: false,
  has_gpio: false,
  auto_probe: true,
};

function copyToClipboard(text: string): Promise<boolean> {
  if (window.isSecureContext && navigator.clipboard?.writeText) {
    return navigator.clipboard
      .writeText(text)
      .then(() => true)
      .catch(() => false);
  }
  const textarea = document.createElement("textarea");
  textarea.value = text;
  textarea.setAttribute("readonly", "");
  textarea.style.position = "fixed";
  textarea.style.opacity = "0";
  document.body.appendChild(textarea);
  textarea.select();
  let ok = false;
  try {
    ok = document.execCommand("copy");
  } catch {
    ok = false;
  } finally {
    document.body.removeChild(textarea);
  }
  return Promise.resolve(ok);
}

const INPUT_CLS =
  "rounded-lg border border-slate-300 dark:border-slate-700 bg-slate-200/60 dark:bg-slate-950 px-3 py-2 text-xs text-slate-900 dark:text-white focus:border-sky-500 focus:outline-none focus-visible:ring-2 focus-visible:ring-sky-500/60";

export function SettingsView({
  hosts,
  commands,
  initialSubTab = "hosts",
  onReload,
}: SettingsViewProps) {
  const [subTab, setSubTab] = useState<SettingsSubTab>(initialSubTab);
  const { mode, resolvedTheme, keepTerminalDark, setMode, setKeepTerminalDark } = useTheme();

  useEffect(() => {
    setSubTab(initialSubTab);
  }, [initialSubTab]);

  // --- Hosts state ---
  const [newHost, setNewHost] = useState<HostInput>(EMPTY_HOST_FORM);
  const [addingHost, setAddingHost] = useState(false);
  const [hostError, setHostError] = useState<string | null>(null);
  const [hostNotice, setHostNotice] = useState<string | null>(null);
  const [probingIds, setProbingIds] = useState<Set<number>>(() => new Set());
  const [editingHost, setEditingHost] = useState<Host | null>(null);
  const [editHostForm, setEditHostForm] = useState<HostInput>(EMPTY_HOST_FORM);
  const [savingHost, setSavingHost] = useState(false);
  const [deleteHostTarget, setDeleteHostTarget] = useState<Host | null>(null);

  // --- Security / 2FA state ---
  const [tfaEnabled, setTfaEnabled] = useState(false);
  const [tfaSetup, setTfaSetup] = useState<TwoFactorSetup | null>(null);
  const [qrDataUrl, setQrDataUrl] = useState<string | null>(null);
  const [copiedSecret, setCopiedSecret] = useState(false);
  const [tfaCode, setTfaCode] = useState("");
  const [tfaMessage, setTfaMessage] = useState<string | null>(null);
  const [tfaError, setTfaError] = useState<string | null>(null);

  // --- Quick Commands state ---
  const [cmdLabel, setCmdLabel] = useState("");
  const [cmdText, setCmdText] = useState("");
  const [cmdHostFilter, setCmdHostFilter] = useState("");
  const [cmdSortOrder, setCmdSortOrder] = useState(100);
  const [cmdError, setCmdError] = useState<string | null>(null);
  const [editingCmd, setEditingCmd] = useState<QuickCommand | null>(null);
  const [deleteCmdTarget, setDeleteCmdTarget] = useState<QuickCommand | null>(null);

  // --- Protected Paths state ---
  const [protectedPaths, setProtectedPaths] = useState<ProtectedPath[]>([]);
  const [loadingPaths, setLoadingPaths] = useState(false);
  const [pathPrefix, setPathPrefix] = useState("");
  const [pathReason, setPathReason] = useState("");
  const [pathError, setPathError] = useState<string | null>(null);
  const [editingPath, setEditingPath] = useState<ProtectedPath | null>(null);
  const [deletePathTarget, setDeletePathTarget] = useState<ProtectedPath | null>(null);
  const pathsAbortRef = useRef<AbortController | null>(null);

  // --- Audit Log state ---
  const [auditLogs, setAuditLogs] = useState<AuditEntry[]>([]);
  const [loadingAudit, setLoadingAudit] = useState(false);
  const [auditError, setAuditError] = useState<string | null>(null);
  const [auditSearch, setAuditSearch] = useState("");
  const auditAbortRef = useRef<AbortController | null>(null);

  // Load 2FA status on mount
  useEffect(() => {
    const controller = new AbortController();
    api2FAStatus(controller.signal)
      .then((res) => {
        if (!controller.signal.aborted) setTfaEnabled(res.enabled);
      })
      .catch((err) => {
        if (isAbortError(err) || controller.signal.aborted) return;
        setTfaError(err instanceof Error ? err.message : "Failed to load 2FA status");
      });
    return () => controller.abort();
  }, []);

  // Generate local in-browser QR code whenever tfaSetup changes
  useEffect(() => {
    let cancelled = false;
    if (!tfaSetup?.otpauth_uri) {
      setQrDataUrl(null);
      return;
    }
    QRCode.toDataURL(tfaSetup.otpauth_uri, {
      width: 200,
      margin: 2,
      errorCorrectionLevel: "M",
      color: { dark: "#0f172a", light: "#ffffff" },
    })
      .then((url) => {
        if (!cancelled) setQrDataUrl(url);
      })
      .catch(() => {
        if (!cancelled) setQrDataUrl(null);
      });
    return () => {
      cancelled = true;
    };
  }, [tfaSetup]);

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
    if (subTab === "protected") void loadProtectedPaths();
    if (subTab === "audit") void loadAudit();
    return () => {
      pathsAbortRef.current?.abort();
      auditAbortRef.current?.abort();
    };
  }, [subTab, loadProtectedPaths, loadAudit]);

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

  // --- Host handlers ---
  async function handleAddHost(e: FormEvent) {
    e.preventDefault();
    setHostError(null);
    setHostNotice(null);
    setAddingHost(true);
    try {
      const created = await apiCreateHost(newHost);
      setNewHost(EMPTY_HOST_FORM);
      setHostNotice(
        `Added '${created.name}' (${created.os_family}${created.has_docker ? ", Docker" : ""}${created.has_proxmox ? ", Proxmox" : ""}${created.has_gpio ? ", GPIO" : ""}).`
      );
      await onReload();
    } catch (err) {
      setHostError(err instanceof Error ? err.message : "Failed to add host");
    } finally {
      setAddingHost(false);
    }
  }

  function openEditHost(h: Host) {
    setHostError(null);
    setEditingHost(h);
    setEditHostForm({
      name: h.name,
      hostname: h.hostname,
      port: h.port,
      username: h.username,
      description: h.description,
      os_family: h.os_family,
      has_docker: h.has_docker,
      has_proxmox: h.has_proxmox,
      has_gpio: h.has_gpio,
    });
  }

  async function handleSaveEditHost(e: FormEvent) {
    e.preventDefault();
    if (!editingHost) return;
    setSavingHost(true);
    setHostError(null);
    try {
      await apiUpdateHost(editingHost.id, editHostForm);
      setEditingHost(null);
      setHostNotice(`Updated host '${editHostForm.name}'.`);
      await onReload();
    } catch (err) {
      setHostError(err instanceof Error ? err.message : "Failed to update host");
    } finally {
      setSavingHost(false);
    }
  }

  async function handleProbeHost(host: Host) {
    setHostError(null);
    setHostNotice(null);
    setProbingIds((prev) => new Set(prev).add(host.id));
    try {
      const updated = await apiProbeHost(host.id);
      setHostNotice(
        `Probed '${updated.name}': os=${updated.os_family}, docker=${updated.has_docker ? "yes" : "no"}, proxmox=${updated.has_proxmox ? "yes" : "no"}, gpio=${updated.has_gpio ? "yes" : "no"}.`
      );
      await onReload();
    } catch (err) {
      setHostError(err instanceof Error ? err.message : `Failed to probe ${host.name}`);
    } finally {
      setProbingIds((prev) => {
        const next = new Set(prev);
        next.delete(host.id);
        return next;
      });
    }
  }

  async function handleTrustHostKey(host: Host) {
    setHostError(null);
    setHostNotice(null);
    setProbingIds((prev) => new Set(prev).add(host.id));
    try {
      const res = await apiTrustHostKey(host.id);
      setHostNotice(`Pinned ${res.algorithm} host key for '${host.name}' (${res.fingerprint}).`);
    } catch (err) {
      setHostError(err instanceof Error ? err.message : `Failed to trust key for ${host.name}`);
    } finally {
      setProbingIds((prev) => {
        const next = new Set(prev);
        next.delete(host.id);
        return next;
      });
    }
  }

  async function handleRemoveKnownHost(host: Host) {
    setHostError(null);
    setHostNotice(null);
    try {
      const res = await apiRemoveKnownHost(host.id);
      setHostNotice(
        res.removed
          ? `Removed pinned known_hosts entry for '${host.name}'.`
          : `No pinned known_hosts entry existed for '${host.name}'.`
      );
    } catch (err) {
      setHostError(err instanceof Error ? err.message : `Failed to clear known_hosts`);
    }
  }

  async function confirmDeleteHost() {
    if (!deleteHostTarget) return;
    const target = deleteHostTarget;
    setDeleteHostTarget(null);
    setHostError(null);
    try {
      await apiDeleteHost(target.id);
      setHostNotice(`Deleted host '${target.name}'.`);
      await onReload();
    } catch (err) {
      setHostError(err instanceof Error ? err.message : "Failed to delete host");
    }
  }

  // --- 2FA handlers ---
  async function handleStart2FA() {
    setTfaMessage(null);
    setTfaError(null);
    setCopiedSecret(false);
    try {
      const setup = await api2FASetup();
      setTfaSetup(setup);
    } catch (err) {
      setTfaError(err instanceof Error ? err.message : "Failed to start 2FA setup");
    }
  }

  async function handleCopySecret() {
    if (!tfaSetup?.secret) return;
    const ok = await copyToClipboard(tfaSetup.secret);
    if (ok) {
      setCopiedSecret(true);
      window.setTimeout(() => setCopiedSecret(false), 2000);
    }
  }

  async function handleEnable2FA(e: FormEvent) {
    e.preventDefault();
    setTfaMessage(null);
    setTfaError(null);
    try {
      await api2FAEnable(tfaCode);
      setTfaEnabled(true);
      setTfaSetup(null);
      setTfaCode("");
      setTfaMessage("Two-factor authentication is now enabled.");
    } catch (err) {
      setTfaError(err instanceof Error ? err.message : "Invalid code");
    }
  }

  async function handleDisable2FA(e: FormEvent) {
    e.preventDefault();
    setTfaMessage(null);
    setTfaError(null);
    try {
      await api2FADisable(tfaCode);
      setTfaEnabled(false);
      setTfaCode("");
      setTfaMessage("Two-factor authentication has been disabled.");
    } catch (err) {
      setTfaError(err instanceof Error ? err.message : "Invalid code");
    }
  }

  // --- Quick Commands handlers ---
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

  // --- Protected Paths handlers ---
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

  const tabs: Array<{ key: SettingsSubTab; label: string; icon: typeof Server }> = [
    { key: "hosts", label: "Hosts", icon: Server },
    { key: "security", label: "Security & 2FA", icon: ShieldCheck },
    { key: "commands", label: "Quick Commands", icon: TerminalSquare },
    { key: "protected", label: "Protected Paths", icon: ShieldAlert },
    { key: "appearance", label: "Appearance", icon: Palette },
    { key: "audit", label: "Audit Log", icon: ShieldCheck },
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
    <div className="space-y-4">
      {/* Settings sub-navigation */}
      <div className="flex items-center gap-1.5 overflow-x-auto no-scrollbar rounded-2xl border border-slate-300/90 dark:border-slate-800 bg-slate-100 dark:bg-slate-900 p-1.5 shadow-sm dark:shadow-none">
        {tabs.map((tab) => {
          const Icon = tab.icon;
          const active = subTab === tab.key;
          return (
            <button
              key={tab.key}
              type="button"
              onClick={() => setSubTab(tab.key)}
              className={`shrink-0 inline-flex items-center gap-1.5 rounded-xl px-3 py-1.5 text-xs font-medium transition ${
                active
                  ? "bg-sky-600 text-white shadow-sm"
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

      {/* ================= HOSTS TAB ================= */}
      {subTab === "hosts" && (
        <div className="grid grid-cols-1 gap-6 xl:grid-cols-5">
          <section className="xl:col-span-2 rounded-2xl border border-slate-300/90 dark:border-slate-800 bg-slate-100 dark:bg-slate-900 p-4 space-y-4 h-fit shadow-sm dark:shadow-none">
            <div>
              <h2 className="text-base font-semibold text-slate-900 dark:text-white">
                Add SSH Host
              </h2>
              <p className="text-xs text-slate-500 dark:text-slate-400">
                Register a node (e.g. node-1, server-2) and detect Docker / Proxmox / GPIO
              </p>
            </div>

            <form onSubmit={(e) => void handleAddHost(e)} className="grid grid-cols-2 gap-2.5 text-xs">
              <input
                placeholder="Name (e.g. node-1)"
                value={newHost.name}
                onChange={(e) => setNewHost((p) => ({ ...p, name: e.target.value }))}
                required
                className={INPUT_CLS}
              />
              <input
                placeholder="IP / Hostname (10.0.0.10)"
                value={newHost.hostname}
                onChange={(e) => setNewHost((p) => ({ ...p, hostname: e.target.value }))}
                required
                className={INPUT_CLS}
              />
              <input
                placeholder="SSH user"
                value={newHost.username}
                onChange={(e) => setNewHost((p) => ({ ...p, username: e.target.value }))}
                required
                className={INPUT_CLS}
              />
              <input
                type="number"
                placeholder="Port"
                min={1}
                max={65535}
                value={newHost.port}
                onChange={(e) => setNewHost((p) => ({ ...p, port: Number(e.target.value) }))}
                required
                className={INPUT_CLS}
              />
              <select
                aria-label="OS family"
                value={newHost.os_family}
                onChange={(e) =>
                  setNewHost((p) => ({ ...p, os_family: e.target.value as OsFamily }))
                }
                className={INPUT_CLS}
              >
                <option value="linux">OS: Linux</option>
                <option value="windows">OS: Windows</option>
                <option value="macos">OS: macOS</option>
                <option value="other">OS: Other</option>
              </select>
              <input
                placeholder="Description (optional)"
                value={newHost.description}
                onChange={(e) => setNewHost((p) => ({ ...p, description: e.target.value }))}
                className={INPUT_CLS}
              />

              <div className="col-span-2 flex flex-wrap items-center gap-3 rounded-xl border border-slate-300/90 dark:border-slate-800 bg-slate-200/60 dark:bg-slate-950 px-3 py-2">
                <label className="inline-flex items-center gap-1.5 text-slate-700 dark:text-slate-300 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={newHost.has_docker}
                    onChange={(e) => setNewHost((p) => ({ ...p, has_docker: e.target.checked }))}
                    className="rounded border-slate-400"
                  />
                  Docker
                </label>
                <label className="inline-flex items-center gap-1.5 text-slate-700 dark:text-slate-300 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={newHost.has_proxmox}
                    onChange={(e) => setNewHost((p) => ({ ...p, has_proxmox: e.target.checked }))}
                    className="rounded border-slate-400"
                  />
                  Proxmox
                </label>
                <label className="inline-flex items-center gap-1.5 text-slate-700 dark:text-slate-300 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={newHost.has_gpio}
                    onChange={(e) => setNewHost((p) => ({ ...p, has_gpio: e.target.checked }))}
                    className="rounded border-slate-400"
                  />
                  GPIO
                </label>
              </div>

              <label className="col-span-2 inline-flex items-center gap-2 text-slate-600 dark:text-slate-300 cursor-pointer">
                <input
                  type="checkbox"
                  checked={Boolean(newHost.auto_probe)}
                  onChange={(e) => setNewHost((p) => ({ ...p, auto_probe: e.target.checked }))}
                  className="rounded border-slate-400"
                />
                Auto-detect capabilities over SSH on add
              </label>

              <button
                type="submit"
                disabled={addingHost}
                className="col-span-2 inline-flex items-center justify-center gap-1.5 rounded-lg bg-sky-600 px-3 py-2 font-medium text-white hover:bg-sky-500 disabled:opacity-50 transition"
              >
                <FluentAdd className="h-4 w-4" aria-hidden="true" />
                {addingHost ? "Adding & Probing..." : "Add Host"}
              </button>
            </form>
          </section>

          <section className="xl:col-span-3 rounded-2xl border border-slate-300/90 dark:border-slate-800 bg-slate-100 dark:bg-slate-900 p-4 space-y-3 shadow-sm dark:shadow-none">
            <div>
              <h2 className="text-base font-semibold text-slate-900 dark:text-white">
                Configured Hosts ({hosts.length})
              </h2>
              <p className="text-xs text-slate-500 dark:text-slate-400">
                Probe capabilities, edit profiles, or manage pinned SSH host keys (TOFU)
              </p>
            </div>

            {hostNotice && (
              <div className="rounded-xl border border-sky-300 dark:border-sky-800/60 bg-sky-50 dark:bg-sky-950/40 px-3 py-2 text-xs text-sky-800 dark:text-sky-300">
                {hostNotice}
              </div>
            )}
            {hostError && (
              <div className="rounded-xl border border-rose-300 dark:border-rose-900/50 bg-rose-50 dark:bg-rose-950/50 px-3 py-2 text-xs text-rose-700 dark:text-rose-300">
                {hostError}
              </div>
            )}

            {hosts.length === 0 ? (
              <p className="text-xs text-slate-500 py-4 text-center">No hosts configured yet.</p>
            ) : (
              <div className="space-y-2.5">
                {hosts.map((h) => {
                  const busy = probingIds.has(h.id);
                  return (
                    <div
                      key={h.id}
                      className="rounded-xl border border-slate-300/90 dark:border-slate-800 bg-slate-200/60 dark:bg-slate-950 p-3 text-xs space-y-2"
                    >
                      <div className="flex flex-wrap items-start justify-between gap-2">
                        <div className="min-w-0">
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="font-semibold text-slate-900 dark:text-white">
                              {h.name}
                            </span>
                            <span className="font-mono text-slate-500 dark:text-slate-400">
                              {h.username}@{h.hostname}:{h.port}
                            </span>
                          </div>
                          {h.description && (
                            <p className="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5">
                              {h.description}
                            </p>
                          )}
                          <div className="flex flex-wrap items-center gap-1 mt-1.5">
                            <span className="rounded bg-slate-200 dark:bg-slate-800 px-1.5 py-0.5 text-[10px] font-medium uppercase text-slate-700 dark:text-slate-300">
                              {h.os_family}
                            </span>
                            <span
                              className={`rounded px-1.5 py-0.5 text-[10px] font-medium ${
                                h.has_docker
                                  ? "bg-sky-100 text-sky-700 dark:bg-sky-950 dark:text-sky-300"
                                  : "bg-slate-200/70 text-slate-400 dark:bg-slate-900 dark:text-slate-600 line-through"
                              }`}
                            >
                              Docker
                            </span>
                            <span
                              className={`rounded px-1.5 py-0.5 text-[10px] font-medium ${
                                h.has_proxmox
                                  ? "bg-amber-100 text-amber-800 dark:bg-amber-950 dark:text-amber-300"
                                  : "bg-slate-200/70 text-slate-400 dark:bg-slate-900 dark:text-slate-600 line-through"
                              }`}
                            >
                              Proxmox
                            </span>
                            <span
                              className={`rounded px-1.5 py-0.5 text-[10px] font-medium ${
                                h.has_gpio
                                  ? "bg-emerald-100 text-emerald-700 dark:bg-emerald-950 dark:text-emerald-300"
                                  : "bg-slate-200/70 text-slate-400 dark:bg-slate-900 dark:text-slate-600 line-through"
                              }`}
                            >
                              GPIO
                            </span>
                          </div>
                        </div>

                        <div className="flex flex-wrap items-center gap-1">
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() => void handleProbeHost(h)}
                            title="Probe capabilities via SSH"
                            className="inline-flex items-center gap-1 rounded-lg border border-slate-300 dark:border-slate-700 bg-slate-100 dark:bg-slate-900 px-2 py-1 text-[11px] font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-200/80 dark:hover:bg-slate-800 disabled:opacity-40 transition"
                          >
                            <Radar
                              className={`h-3 w-3 text-cyan-600 dark:text-cyan-400 ${busy ? "animate-spin" : ""}`}
                              aria-hidden="true"
                            />
                            Probe
                          </button>
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() => void handleTrustHostKey(h)}
                            title="Fetch & pin current SSH host key (TOFU)"
                            className="inline-flex items-center gap-1 rounded-lg border border-slate-300 dark:border-slate-700 bg-slate-100 dark:bg-slate-900 px-2 py-1 text-[11px] font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-200/80 dark:hover:bg-slate-800 disabled:opacity-40 transition"
                          >
                            <KeyRound className="h-3 w-3 text-amber-600 dark:text-amber-400" aria-hidden="true" />
                            Trust Key
                          </button>
                          <button
                            type="button"
                            onClick={() => void handleRemoveKnownHost(h)}
                            title="Remove pinned known_hosts entry"
                            className="rounded-lg border border-slate-300 dark:border-slate-700 bg-slate-100 dark:bg-slate-900 px-2 py-1 text-[11px] text-slate-600 dark:text-slate-400 hover:bg-slate-200/80 dark:hover:bg-slate-800 transition"
                          >
                            Clear Key
                          </button>
                          <button
                            type="button"
                            onClick={() => openEditHost(h)}
                            title="Edit host"
                            aria-label={`Edit host ${h.name}`}
                            className="rounded-lg p-1.5 text-slate-500 hover:bg-slate-200 hover:text-slate-900 dark:text-slate-400 dark:hover:bg-slate-800 dark:hover:text-white transition"
                          >
                            <Pencil className="h-3.5 w-3.5" aria-hidden="true" />
                          </button>
                          <button
                            type="button"
                            onClick={() => setDeleteHostTarget(h)}
                            title="Delete host"
                            aria-label={`Delete host ${h.name}`}
                            className="rounded-lg p-1.5 text-slate-500 hover:bg-rose-100 hover:text-rose-700 dark:text-slate-400 dark:hover:bg-rose-950 dark:hover:text-rose-400 transition"
                          >
                            <FluentTrash className="h-3.5 w-3.5" aria-hidden="true" />
                          </button>
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </section>
        </div>
      )}

      {/* ================= SECURITY & 2FA TAB ================= */}
      {subTab === "security" && (
        <section className="max-w-2xl rounded-2xl border border-slate-300/90 dark:border-slate-800 bg-slate-100 dark:bg-slate-900 p-5 space-y-4 shadow-sm dark:shadow-none">
          <div className="flex items-center justify-between gap-2">
            <div>
              <h2 className="text-base font-semibold text-slate-900 dark:text-white flex items-center gap-2">
                <ShieldCheck className="h-4 w-4 text-emerald-600 dark:text-emerald-400" />
                Two-Factor Authentication (TOTP)
              </h2>
              <p className="text-xs text-slate-500 dark:text-slate-400">
                Scan the QR code locally generated in your browser with Google Authenticator, Aegis,
                1Password, or Bitwarden.
              </p>
            </div>
            <span
              className={`rounded-full px-2.5 py-0.5 text-xs font-medium shrink-0 ${
                tfaEnabled
                  ? "bg-emerald-100 text-emerald-700 dark:bg-emerald-950 dark:text-emerald-400"
                  : "bg-slate-200/80 text-slate-600 dark:bg-slate-800 dark:text-slate-400"
              }`}
            >
              {tfaEnabled ? "Enabled" : "Disabled"}
            </span>
          </div>

          {tfaMessage && (
            <div className="rounded-xl border border-sky-300 dark:border-sky-800/60 bg-sky-50 dark:bg-sky-950/40 px-3 py-2 text-xs text-sky-800 dark:text-sky-300">
              {tfaMessage}
            </div>
          )}
          {tfaError && (
            <div className="rounded-xl border border-rose-300 dark:border-rose-900/50 bg-rose-50 dark:bg-rose-950/50 px-3 py-2 text-xs text-rose-700 dark:text-rose-300">
              {tfaError}
            </div>
          )}

          {!tfaEnabled && !tfaSetup && (
            <button
              type="button"
              onClick={() => void handleStart2FA()}
              className="rounded-lg bg-sky-600 px-3.5 py-2 text-xs font-medium text-white hover:bg-sky-500 transition"
            >
              Set up TOTP 2FA
            </button>
          )}

          {!tfaEnabled && tfaSetup && (
            <form onSubmit={(e) => void handleEnable2FA(e)} className="space-y-4 text-xs">
              <div className="flex flex-col sm:flex-row items-center sm:items-start gap-4 rounded-xl border border-slate-300/90 dark:border-slate-800 bg-slate-200/60 dark:bg-slate-950 p-4">
                {qrDataUrl && (
                  <div className="rounded-xl bg-white p-2.5 ring-1 ring-slate-300 shadow-sm shrink-0">
                    <img
                      src={qrDataUrl}
                      alt="TOTP 2FA QR Code"
                      className="h-44 w-44 block"
                    />
                  </div>
                )}
                <div className="space-y-2.5 min-w-0 flex-1 w-full">
                  <div className="text-slate-600 dark:text-slate-300 font-medium">
                    1. Scan this QR code in your authenticator app, or copy the setup key manually:
                  </div>
                  <div className="flex items-center gap-2">
                    <code className="flex-1 rounded-lg border border-slate-300/90 dark:border-slate-800 bg-slate-100 dark:bg-slate-900 px-3 py-2 font-mono text-xs text-amber-700 dark:text-amber-300 break-all select-all">
                      {tfaSetup.secret}
                    </code>
                    <button
                      type="button"
                      onClick={() => void handleCopySecret()}
                      className="shrink-0 inline-flex items-center gap-1 rounded-lg border border-slate-300 dark:border-slate-700 bg-slate-200/80 dark:bg-slate-800 px-2.5 py-2 text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-300/70 dark:hover:bg-slate-700 transition"
                    >
                      {copiedSecret ? (
                        <>
                          <Check className="h-3.5 w-3.5 text-emerald-500" />
                          Copied
                        </>
                      ) : (
                        <>
                          <Copy className="h-3.5 w-3.5" />
                          Copy
                        </>
                      )}
                    </button>
                  </div>
                  <p className="text-[11px] text-slate-500">
                    Generated completely offline in your browser from the server provisioning URI.
                  </p>
                </div>
              </div>

              <div className="flex flex-wrap gap-2">
                <input
                  type="text"
                  inputMode="numeric"
                  autoComplete="one-time-code"
                  placeholder="Enter 6-digit verification code"
                  value={tfaCode}
                  onChange={(e) => setTfaCode(e.target.value)}
                  required
                  className={`flex-1 min-w-[180px] font-mono ${INPUT_CLS}`}
                />
                <button
                  type="submit"
                  className="rounded-lg bg-emerald-600 px-4 py-2 font-medium text-white hover:bg-emerald-500 transition"
                >
                  Verify & Enable
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setTfaSetup(null);
                    setTfaCode("");
                    setTfaError(null);
                  }}
                  className="rounded-lg border border-slate-300 dark:border-slate-700 px-3 py-2 text-slate-700 dark:text-slate-300 hover:bg-slate-200/80 dark:hover:bg-slate-800 transition"
                >
                  Cancel
                </button>
              </div>
            </form>
          )}

          {tfaEnabled && (
            <form onSubmit={(e) => void handleDisable2FA(e)} className="flex flex-wrap gap-2 text-xs max-w-md">
              <input
                type="text"
                inputMode="numeric"
                autoComplete="one-time-code"
                placeholder="Current 6-digit code"
                value={tfaCode}
                onChange={(e) => setTfaCode(e.target.value)}
                required
                className={`flex-1 min-w-[160px] font-mono ${INPUT_CLS}`}
              />
              <button
                type="submit"
                className="rounded-lg bg-rose-600 px-3.5 py-2 font-medium text-white hover:bg-rose-500 transition"
              >
                Disable 2FA
              </button>
            </form>
          )}
        </section>
      )}

      {/* ================= QUICK COMMANDS TAB ================= */}
      {subTab === "commands" && (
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
                  className="flex-1 inline-flex items-center justify-center gap-1.5 rounded-lg bg-sky-600 px-3 py-2 font-medium text-white hover:bg-sky-500 transition"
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
                        <span className="rounded bg-sky-100 dark:bg-sky-950 px-1.5 py-0.5 font-mono text-[10px] text-sky-700 dark:text-sky-300">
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
      )}

      {/* ================= PROTECTED PATHS TAB ================= */}
      {subTab === "protected" && (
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
                  className="flex-1 inline-flex items-center justify-center gap-1.5 rounded-lg bg-sky-600 px-3 py-2 font-medium text-white hover:bg-sky-500 transition"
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
      )}

      {/* ================= APPEARANCE TAB ================= */}
      {subTab === "appearance" && (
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
                  className={`flex flex-col items-start gap-1.5 rounded-xl border p-3.5 text-left transition ${
                    selected
                      ? "border-sky-500 bg-sky-50 dark:bg-sky-950/50 ring-1 ring-sky-500"
                      : "border-slate-300/90 dark:border-slate-800 bg-slate-200/60 dark:bg-slate-950 hover:border-slate-300 dark:hover:border-slate-700"
                  }`}
                >
                  <div className="flex items-center gap-2 text-xs font-semibold text-slate-900 dark:text-white">
                    <Icon
                      className={`h-4 w-4 ${selected ? "text-sky-600 dark:text-sky-400" : "text-slate-500"}`}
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
                className="mt-0.5 h-4 w-4 rounded border-slate-400 accent-sky-600"
              />
            </label>
          </div>
        </section>
      )}

      {/* ================= AUDIT LOG TAB ================= */}
      {subTab === "audit" && (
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
                      <span className="rounded bg-slate-200/80 dark:bg-slate-800 px-2 py-0.5 font-mono text-[11px] text-sky-700 dark:text-sky-300 shrink-0">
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
      )}

      {/* ================= EDIT HOST MODAL ================= */}
      <Modal
        open={editingHost !== null}
        title={editingHost ? `Edit Host: ${editingHost.name}` : "Edit Host"}
        onClose={() => setEditingHost(null)}
        maxWidthClass="max-w-lg"
      >
        <form onSubmit={(e) => void handleSaveEditHost(e)} className="p-4 grid grid-cols-2 gap-2.5 text-xs">
          <input
            placeholder="Name"
            value={editHostForm.name}
            onChange={(e) => setEditHostForm((p) => ({ ...p, name: e.target.value }))}
            required
            className={INPUT_CLS}
          />
          <input
            placeholder="IP / Hostname"
            value={editHostForm.hostname}
            onChange={(e) => setEditHostForm((p) => ({ ...p, hostname: e.target.value }))}
            required
            className={INPUT_CLS}
          />
          <input
            placeholder="SSH user"
            value={editHostForm.username}
            onChange={(e) => setEditHostForm((p) => ({ ...p, username: e.target.value }))}
            required
            className={INPUT_CLS}
          />
          <input
            type="number"
            min={1}
            max={65535}
            placeholder="Port"
            value={editHostForm.port}
            onChange={(e) => setEditHostForm((p) => ({ ...p, port: Number(e.target.value) }))}
            required
            className={INPUT_CLS}
          />
          <select
            aria-label="Edit host OS family"
            value={editHostForm.os_family}
            onChange={(e) =>
              setEditHostForm((p) => ({ ...p, os_family: e.target.value as OsFamily }))
            }
            className={INPUT_CLS}
          >
            <option value="linux">OS: Linux</option>
            <option value="windows">OS: Windows</option>
            <option value="macos">OS: macOS</option>
            <option value="other">OS: Other</option>
          </select>
          <input
            placeholder="Description"
            value={editHostForm.description}
            onChange={(e) => setEditHostForm((p) => ({ ...p, description: e.target.value }))}
            className={INPUT_CLS}
          />

          <div className="col-span-2 flex flex-wrap items-center gap-4 rounded-xl border border-slate-300/90 dark:border-slate-800 bg-slate-200/60 dark:bg-slate-950 px-3 py-2.5">
            <label className="inline-flex items-center gap-1.5 text-slate-700 dark:text-slate-300 cursor-pointer">
              <input
                type="checkbox"
                checked={editHostForm.has_docker}
                onChange={(e) => setEditHostForm((p) => ({ ...p, has_docker: e.target.checked }))}
              />
              Docker
            </label>
            <label className="inline-flex items-center gap-1.5 text-slate-700 dark:text-slate-300 cursor-pointer">
              <input
                type="checkbox"
                checked={editHostForm.has_proxmox}
                onChange={(e) => setEditHostForm((p) => ({ ...p, has_proxmox: e.target.checked }))}
              />
              Proxmox
            </label>
            <label className="inline-flex items-center gap-1.5 text-slate-700 dark:text-slate-300 cursor-pointer">
              <input
                type="checkbox"
                checked={editHostForm.has_gpio}
                onChange={(e) => setEditHostForm((p) => ({ ...p, has_gpio: e.target.checked }))}
              />
              GPIO
            </label>
          </div>

          <div className="col-span-2 flex justify-end gap-2 pt-2">
            <button
              type="button"
              onClick={() => setEditingHost(null)}
              className="rounded-lg border border-slate-300 dark:border-slate-700 px-3 py-1.5 text-slate-700 dark:text-slate-300 hover:bg-slate-200/80 dark:hover:bg-slate-800"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={savingHost}
              className="rounded-lg bg-sky-600 px-4 py-1.5 font-medium text-white hover:bg-sky-500 disabled:opacity-50"
            >
              {savingHost ? "Saving..." : "Save Host"}
            </button>
          </div>
        </form>
      </Modal>

      {/* ================= CONFIRM DIALOGS ================= */}
      <ConfirmDialog
        open={deleteHostTarget !== null}
        title="Delete host?"
        message={
          deleteHostTarget ? (
            <>
              Remove host{" "}
              <span className="font-semibold text-slate-900 dark:text-white">
                {deleteHostTarget.name}
              </span>{" "}
              ({deleteHostTarget.hostname})? Its saved file backups and GPIO pin notes will also be
              deleted.
            </>
          ) : null
        }
        confirmLabel="Delete Host"
        variant="danger"
        onCancel={() => setDeleteHostTarget(null)}
        onConfirm={() => void confirmDeleteHost()}
      />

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
    </div>
  );
}
