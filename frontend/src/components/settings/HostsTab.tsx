import { FormEvent, useEffect, useState } from "react";
import { FluentAdd, FluentTrash } from "@react-symbols/icons/fluent";
import { Check, Copy, KeyRound, Pencil, PlugZap, Radar } from "lucide-react";
import {
  apiCreateHost,
  apiDeleteHost,
  apiGetSshPublicKey,
  apiProbeHost,
  apiRemoveKnownHost,
  apiTestHostConnection,
  apiTrustHostKey,
  apiUpdateHost,
  isAbortError,
} from "../../api";
import type { Host, HostInput, HostTestResult, OsFamily, SshPublicKeyInfo } from "../../types";
import { ConfirmDialog, Modal } from "../Modal";
import { copyToClipboard, EMPTY_HOST_FORM, INPUT_CLS } from "./shared";

interface HostsTabProps {
  hosts: Host[];
  onReload: () => Promise<void>;
}

export function HostsTab({ hosts, onReload }: HostsTabProps) {
  const [newHost, setNewHost] = useState<HostInput>(EMPTY_HOST_FORM);
  const [addingHost, setAddingHost] = useState(false);
  const [hostError, setHostError] = useState<string | null>(null);
  const [hostNotice, setHostNotice] = useState<string | null>(null);
  const [probingIds, setProbingIds] = useState<Set<number>>(() => new Set());
  const [editingHost, setEditingHost] = useState<Host | null>(null);
  const [editHostForm, setEditHostForm] = useState<HostInput>(EMPTY_HOST_FORM);
  const [savingHost, setSavingHost] = useState(false);
  const [deleteHostTarget, setDeleteHostTarget] = useState<Host | null>(null);
  const [sshKey, setSshKey] = useState<SshPublicKeyInfo | null>(null);
  const [copiedKeyMode, setCopiedKeyMode] = useState<"pub" | "cmd" | null>(null);
  const [testingConn, setTestingConn] = useState(false);
  const [testResult, setTestResult] = useState<HostTestResult | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    apiGetSshPublicKey(controller.signal)
      .then((info) => {
        if (!controller.signal.aborted) setSshKey(info);
      })
      .catch((err) => {
        if (!isAbortError(err)) setSshKey(null);
      });
    return () => controller.abort();
  }, []);

  async function handleTestNewHost() {
    if (!newHost.hostname.trim() || !newHost.username.trim()) return;
    setTestingConn(true);
    setTestResult(null);
    try {
      const res = await apiTestHostConnection(
        newHost.hostname.trim(),
        newHost.port,
        newHost.username.trim()
      );
      setTestResult(res);
    } catch (err) {
      setTestResult({
        ok: false,
        latency_ms: null,
        detail: err instanceof Error ? err.message : "Connection test failed",
        hint: "",
      });
    } finally {
      setTestingConn(false);
    }
  }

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

  return (
    <>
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

            <div className="col-span-2 flex gap-2">
              <button
                type="button"
                disabled={testingConn || !newHost.hostname.trim() || !newHost.username.trim()}
                onClick={() => void handleTestNewHost()}
                className="inline-flex items-center justify-center gap-1.5 rounded-lg border border-slate-300 dark:border-slate-700 bg-slate-200/70 dark:bg-slate-800 px-3 py-2 font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-300/70 dark:hover:bg-slate-700 disabled:opacity-40 transition"
              >
                <PlugZap className="h-3.5 w-3.5 text-cyan-600 dark:text-cyan-400" aria-hidden="true" />
                {testingConn ? "Testing..." : "Test SSH"}
              </button>
              <button
                type="submit"
                disabled={addingHost}
                className="flex-1 inline-flex items-center justify-center gap-1.5 rounded-lg bg-cyan-600 px-3 py-2 font-medium text-white hover:bg-cyan-500 disabled:opacity-50 transition"
              >
                <FluentAdd className="h-4 w-4" aria-hidden="true" />
                {addingHost ? "Adding & Probing..." : "Add Host"}
              </button>
            </div>

            {testResult && (
              <div
                className={`col-span-2 rounded-xl border px-3 py-2 text-[11px] space-y-1 ${
                  testResult.ok
                    ? "border-emerald-300 dark:border-emerald-800/60 bg-emerald-50 dark:bg-emerald-950/40 text-emerald-800 dark:text-emerald-300"
                    : "border-rose-300 dark:border-rose-900/50 bg-rose-50 dark:bg-rose-950/50 text-rose-700 dark:text-rose-300"
                }`}
              >
                <div className="font-medium break-words">{testResult.detail}</div>
                {testResult.hint && <div className="opacity-85">{testResult.hint}</div>}
              </div>
            )}
          </form>

          {sshKey && (
            <div className="border-t border-slate-300/80 dark:border-slate-800 pt-3 space-y-2 text-xs">
              <div className="flex items-center justify-between gap-2">
                <span className="font-semibold text-slate-900 dark:text-white flex items-center gap-1.5">
                  <KeyRound className="h-3.5 w-3.5 text-cyan-600 dark:text-cyan-400" aria-hidden="true" />
                  LabOps SSH Public Key
                </span>
                <span className="font-mono text-[10px] text-slate-500 truncate" title={sshKey.fingerprint}>
                  {sshKey.fingerprint.slice(0, 22)}…
                </span>
              </div>
              <code className="block rounded-lg border border-slate-300/90 dark:border-slate-800 bg-slate-200/60 dark:bg-slate-950 px-2.5 py-2 font-mono text-[10px] text-slate-700 dark:text-slate-300 break-all select-all">
                {sshKey.public_key}
              </code>
              <div className="flex flex-wrap gap-1.5">
                <button
                  type="button"
                  onClick={async () => {
                    const ok = await copyToClipboard(sshKey.public_key);
                    if (ok) {
                      setCopiedKeyMode("pub");
                      window.setTimeout(() => setCopiedKeyMode(null), 2000);
                    }
                  }}
                  className="inline-flex items-center gap-1 rounded-lg border border-slate-300 dark:border-slate-700 bg-slate-200/70 dark:bg-slate-800 px-2.5 py-1 text-[11px] font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-300/70 dark:hover:bg-slate-700 transition"
                >
                  {copiedKeyMode === "pub" ? (
                    <Check className="h-3 w-3 text-emerald-500" aria-hidden="true" />
                  ) : (
                    <Copy className="h-3 w-3" aria-hidden="true" />
                  )}
                  {copiedKeyMode === "pub" ? "Copied key" : "Copy Public Key"}
                </button>
                <button
                  type="button"
                  onClick={async () => {
                    const cmd = `mkdir -p ~/.ssh && echo "${sshKey.public_key}" >> ~/.ssh/authorized_keys && chmod 700 ~/.ssh && chmod 600 ~/.ssh/authorized_keys`;
                    const ok = await copyToClipboard(cmd);
                    if (ok) {
                      setCopiedKeyMode("cmd");
                      window.setTimeout(() => setCopiedKeyMode(null), 2000);
                    }
                  }}
                  className="inline-flex items-center gap-1 rounded-lg border border-cyan-400/60 dark:border-cyan-500/35 bg-cyan-50 dark:bg-cyan-500/10 px-2.5 py-1 text-[11px] font-medium text-cyan-800 dark:text-cyan-300 hover:bg-cyan-100 dark:hover:bg-cyan-500/20 transition"
                >
                  {copiedKeyMode === "cmd" ? (
                    <Check className="h-3 w-3 text-emerald-500" aria-hidden="true" />
                  ) : (
                    <Copy className="h-3 w-3" aria-hidden="true" />
                  )}
                  {copiedKeyMode === "cmd" ? "Copied install cmd" : "Copy authorized_keys cmd"}
                </button>
              </div>
            </div>
          )}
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
            <div className="rounded-xl border border-cyan-300 dark:border-cyan-800/60 bg-cyan-50 dark:bg-cyan-950/40 px-3 py-2 text-xs text-cyan-800 dark:text-cyan-300">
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
              className="rounded-lg bg-cyan-600 px-4 py-1.5 font-medium text-white hover:bg-cyan-500 disabled:opacity-50"
            >
              {savingHost ? "Saving..." : "Save Host"}
            </button>
          </div>
        </form>
      </Modal>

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
    </>
  );
}
