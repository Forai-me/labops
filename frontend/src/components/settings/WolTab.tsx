import { useCallback, useEffect, useState } from "react";
import { Pencil, Plus, Power, Radar, Trash2 } from "lucide-react";
import {
  apiCreateWolDevice,
  apiDeleteWolDevice,
  apiListWolDevices,
  apiLookupWolMac,
  apiUpdateWolDevice,
  apiWakeWolDevice,
} from "../../api";
import type { Host, WolDevice, WolDeviceInput } from "../../types";
import { formatUtcToLocal } from "../../utils/time";
import { ConfirmDialog } from "../Modal";
import { INPUT_CLS } from "./shared";

interface WolTabProps {
  hosts: Host[];
}

const EMPTY_FORM: WolDeviceInput = {
  name: "",
  mac_address: "",
  ip_address: "",
  broadcast: "255.255.255.255",
  port: 9,
  relay_host_id: null,
  host_id: null,
  description: "",
};

export function WolTab({ hosts }: WolTabProps) {
  const [devices, setDevices] = useState<WolDevice[]>([]);
  const [loading, setLoading] = useState(true);
  const [form, setForm] = useState<WolDeviceInput>(EMPTY_FORM);
  const [editingId, setEditingId] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const [lookupBusy, setLookupBusy] = useState(false);
  const [wakingId, setWakingId] = useState<number | null>(null);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [deleteTarget, setDeleteTarget] = useState<WolDevice | null>(null);

  const linuxHosts = hosts.filter((h) => h.os_family === "linux");
  const relayOptions = linuxHosts.length > 0 ? linuxHosts : hosts;

  const loadDevices = useCallback(async (signal?: AbortSignal) => {
    setLoading(true);
    try {
      const list = await apiListWolDevices(signal);
      if (!signal?.aborted) setDevices(list);
    } catch (err) {
      if (!signal?.aborted) {
        setError(err instanceof Error ? err.message : "Failed to load WoL devices");
      }
    } finally {
      if (!signal?.aborted) setLoading(false);
    }
  }, []);

  useEffect(() => {
    const ctrl = new AbortController();
    void loadDevices(ctrl.signal);
    return () => ctrl.abort();
  }, [loadDevices]);

  useEffect(() => {
    if (form.relay_host_id === null && editingId === null && relayOptions.length > 0) {
      setForm((prev) =>
        prev.relay_host_id === null ? { ...prev, relay_host_id: relayOptions[0].id } : prev
      );
    }
  }, [relayOptions, form.relay_host_id, editingId]);

  const resetForm = () => {
    setEditingId(null);
    setForm({
      ...EMPTY_FORM,
      relay_host_id: relayOptions[0]?.id ?? null,
    });
  };

  const handleEdit = (d: WolDevice) => {
    setError("");
    setNotice("");
    setEditingId(d.id);
    setForm({
      name: d.name,
      mac_address: d.mac_address,
      ip_address: d.ip_address,
      broadcast: d.broadcast,
      port: d.port,
      relay_host_id: d.relay_host_id,
      host_id: d.host_id,
      description: d.description,
    });
  };

  const handleLookupMac = async () => {
    setError("");
    setNotice("");
    if (!form.relay_host_id) {
      setError("Select a relay host first to query its ARP table.");
      return;
    }
    if (!form.ip_address.trim()) {
      setError("Enter the device IPv4 address before looking up its MAC.");
      return;
    }
    setLookupBusy(true);
    try {
      const res = await apiLookupWolMac(form.relay_host_id, form.ip_address.trim());
      if (res.mac_address) {
        setForm((prev) => ({ ...prev, mac_address: res.mac_address ?? prev.mac_address }));
        setNotice(`Found MAC ${res.mac_address} for ${res.ip_address}.`);
      } else {
        setError(
          `No ARP entry found for ${res.ip_address}. Make sure the device is online and reachable from the relay node.`
        );
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "MAC lookup failed");
    } finally {
      setLookupBusy(false);
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError("");
    setNotice("");
    setBusy(true);
    try {
      if (editingId !== null) {
        await apiUpdateWolDevice(editingId, form);
        setNotice("WoL device updated.");
      } else {
        await apiCreateWolDevice(form);
        setNotice("WoL device added.");
      }
      resetForm();
      await loadDevices();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to save WoL device");
    } finally {
      setBusy(false);
    }
  };

  const handleWake = async (d: WolDevice) => {
    setError("");
    setNotice("");
    setWakingId(d.id);
    try {
      const res = await apiWakeWolDevice(d.id);
      setNotice(`Magic packet sent to ${res.name} (${res.mac_address}).`);
      await loadDevices();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to send magic packet");
    } finally {
      setWakingId(null);
    }
  };

  const handleDelete = async () => {
    if (!deleteTarget) return;
    setError("");
    setNotice("");
    try {
      await apiDeleteWolDevice(deleteTarget.id);
      setNotice(`Deleted ${deleteTarget.name}.`);
      if (editingId === deleteTarget.id) resetForm();
      setDeleteTarget(null);
      await loadDevices();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to delete WoL device");
      setDeleteTarget(null);
    }
  };

  return (
    <div className="space-y-4">
      <div className="rounded-2xl border border-slate-300/90 dark:border-slate-800 bg-slate-100 dark:bg-slate-900 p-4 space-y-3 shadow-sm dark:shadow-none">
        <div>
          <h3 className="text-sm font-semibold text-slate-900 dark:text-white">
            {editingId !== null ? "Edit Wake-on-LAN Device" : "Add Wake-on-LAN Device"}
          </h3>
          <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
            Send magic packets via an always-on Linux SSH relay node — works for both linked SSH
            hosts and standalone devices (NAS, media server, workstation).
          </p>
        </div>

        {error && (
          <div className="rounded-xl border border-rose-300 dark:border-rose-900/60 bg-rose-50 dark:bg-rose-950/40 px-3 py-2 text-xs text-rose-700 dark:text-rose-300">
            {error}
          </div>
        )}
        {notice && (
          <div className="rounded-xl border border-emerald-300 dark:border-emerald-900/60 bg-emerald-50 dark:bg-emerald-950/40 px-3 py-2 text-xs text-emerald-700 dark:text-emerald-300">
            {notice}
          </div>
        )}

        <form onSubmit={handleSubmit} className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
          <label className="flex flex-col gap-1 text-[11px] font-medium text-slate-600 dark:text-slate-400">
            Name
            <input
              required
              value={form.name}
              onChange={(e) => setForm({ ...form, name: e.target.value })}
              placeholder="Workstation / NAS"
              className={INPUT_CLS}
            />
          </label>

          <label className="flex flex-col gap-1 text-[11px] font-medium text-slate-600 dark:text-slate-400">
            IPv4 Address (optional)
            <div className="flex gap-1.5">
              <input
                value={form.ip_address}
                onChange={(e) => setForm({ ...form, ip_address: e.target.value })}
                placeholder="192.168.1.50"
                className={`${INPUT_CLS} flex-1 min-w-0 font-mono`}
              />
              <button
                type="button"
                disabled={lookupBusy || !form.relay_host_id || !form.ip_address.trim()}
                onClick={handleLookupMac}
                title="Detect MAC from relay host ARP table (ip neigh)"
                className="shrink-0 inline-flex items-center gap-1 rounded-lg border border-slate-300 dark:border-slate-700 bg-slate-200/80 dark:bg-slate-800 px-2.5 text-[11px] font-medium text-slate-700 dark:text-slate-200 hover:border-cyan-500 hover:text-cyan-700 dark:hover:text-cyan-300 disabled:opacity-50 transition"
              >
                <Radar className="h-3.5 w-3.5" aria-hidden="true" />
                {lookupBusy ? "..." : "MAC"}
              </button>
            </div>
          </label>

          <label className="flex flex-col gap-1 text-[11px] font-medium text-slate-600 dark:text-slate-400">
            MAC Address
            <input
              required
              value={form.mac_address}
              onChange={(e) => setForm({ ...form, mac_address: e.target.value })}
              placeholder="AA:BB:CC:DD:EE:FF"
              className={`${INPUT_CLS} font-mono`}
            />
          </label>

          <label className="flex flex-col gap-1 text-[11px] font-medium text-slate-600 dark:text-slate-400">
            Relay Node (always-on Linux)
            <select
              value={form.relay_host_id ?? ""}
              onChange={(e) =>
                setForm({
                  ...form,
                  relay_host_id: e.target.value ? Number(e.target.value) : null,
                })
              }
              className={INPUT_CLS}
            >
              <option value="">— None —</option>
              {relayOptions.map((h) => (
                <option key={h.id} value={h.id}>
                  {h.name} ({h.hostname})
                </option>
              ))}
            </select>
          </label>

          <label className="flex flex-col gap-1 text-[11px] font-medium text-slate-600 dark:text-slate-400">
            Linked SSH Host (optional)
            <select
              value={form.host_id ?? ""}
              onChange={(e) =>
                setForm({
                  ...form,
                  host_id: e.target.value ? Number(e.target.value) : null,
                })
              }
              className={INPUT_CLS}
            >
              <option value="">— Standalone device (no SSH) —</option>
              {hosts.map((h) => (
                <option key={h.id} value={h.id}>
                  {h.name} ({h.hostname})
                </option>
              ))}
            </select>
          </label>

          <div className="grid grid-cols-3 gap-2">
            <label className="col-span-2 flex flex-col gap-1 text-[11px] font-medium text-slate-600 dark:text-slate-400">
              Broadcast
              <input
                value={form.broadcast}
                onChange={(e) => setForm({ ...form, broadcast: e.target.value })}
                placeholder="255.255.255.255"
                className={`${INPUT_CLS} font-mono`}
              />
            </label>
            <label className="flex flex-col gap-1 text-[11px] font-medium text-slate-600 dark:text-slate-400">
              Port
              <input
                type="number"
                min={1}
                max={65535}
                value={form.port}
                onChange={(e) => setForm({ ...form, port: Number(e.target.value) || 9 })}
                className={`${INPUT_CLS} font-mono`}
              />
            </label>
          </div>

          <label className="flex flex-col gap-1 text-[11px] font-medium text-slate-600 dark:text-slate-400 sm:col-span-2">
            Description (optional)
            <input
              value={form.description}
              onChange={(e) => setForm({ ...form, description: e.target.value })}
              placeholder="BIOS: Resume by PCI-E / NIC Wake on Magic Packet enabled"
              className={INPUT_CLS}
            />
          </label>

          <div className="flex items-end gap-2">
            <button
              type="submit"
              disabled={busy}
              className="flex-1 inline-flex items-center justify-center gap-1.5 rounded-lg bg-cyan-600 px-3 py-2 text-xs font-medium text-white hover:bg-cyan-500 disabled:opacity-50 transition"
            >
              <Plus className="h-3.5 w-3.5" aria-hidden="true" />
              {busy ? "Saving..." : editingId !== null ? "Update Device" : "Add Device"}
            </button>
            {editingId !== null && (
              <button
                type="button"
                onClick={resetForm}
                className="rounded-lg border border-slate-300 dark:border-slate-700 px-3 py-2 text-xs font-medium text-slate-700 dark:text-slate-300 hover:bg-slate-200/80 dark:hover:bg-slate-800 transition"
              >
                Cancel
              </button>
            )}
          </div>
        </form>
      </div>

      <div className="rounded-2xl border border-slate-300/90 dark:border-slate-800 bg-slate-100 dark:bg-slate-900 overflow-hidden shadow-sm dark:shadow-none">
        <div className="px-4 py-3 border-b border-slate-300/80 dark:border-slate-800 flex items-center justify-between">
          <h3 className="text-sm font-semibold text-slate-900 dark:text-white">
            Configured Devices ({devices.length})
          </h3>
        </div>

        {loading ? (
          <p className="p-4 text-xs text-slate-500">Loading WoL devices...</p>
        ) : devices.length === 0 ? (
          <p className="p-4 text-xs text-slate-500 dark:text-slate-400">
            No Wake-on-LAN devices yet. Add a workstation, GPU node, or NAS above.
          </p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead className="bg-slate-200/60 dark:bg-slate-950/60 text-[11px] uppercase tracking-wide text-slate-500 dark:text-slate-400">
                <tr>
                  <th className="px-4 py-2.5 font-medium">Name</th>
                  <th className="px-4 py-2.5 font-medium">MAC</th>
                  <th className="px-4 py-2.5 font-medium">IP / Host</th>
                  <th className="px-4 py-2.5 font-medium">Relay</th>
                  <th className="px-4 py-2.5 font-medium">Last Wake</th>
                  <th className="px-4 py-2.5 font-medium text-right">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-200 dark:divide-slate-800">
                {devices.map((d) => (
                  <tr key={d.id} className="hover:bg-slate-200/40 dark:hover:bg-slate-800/40">
                    <td className="px-4 py-2.5">
                      <div className="font-medium text-slate-900 dark:text-white">{d.name}</div>
                      {d.description && (
                        <div className="text-[11px] text-slate-500 dark:text-slate-400 truncate max-w-[220px]">
                          {d.description}
                        </div>
                      )}
                    </td>
                    <td className="px-4 py-2.5 font-mono text-slate-700 dark:text-slate-300">
                      {d.mac_address}
                    </td>
                    <td className="px-4 py-2.5 text-slate-600 dark:text-slate-400">
                      <div className="font-mono">{d.ip_address || "—"}</div>
                      {d.host_name && (
                        <span className="inline-block mt-0.5 rounded bg-cyan-100 dark:bg-cyan-950 px-1.5 py-0.5 text-[10px] text-cyan-700 dark:text-cyan-300">
                          SSH: {d.host_name}
                        </span>
                      )}
                    </td>
                    <td className="px-4 py-2.5 text-slate-600 dark:text-slate-400">
                      <div>{d.relay_host_name || "—"}</div>
                      <div className="font-mono text-[10px] text-slate-500">
                        {d.broadcast}:{d.port}
                      </div>
                    </td>
                    <td className="px-4 py-2.5 text-slate-500 dark:text-slate-400 whitespace-nowrap">
                      {d.last_wake_at ? formatUtcToLocal(d.last_wake_at) : "Never"}
                    </td>
                    <td className="px-4 py-2.5">
                      <div className="flex items-center justify-end gap-1.5">
                        <button
                          type="button"
                          disabled={!d.relay_host_id || wakingId === d.id}
                          onClick={() => handleWake(d)}
                          title={d.relay_host_id ? "Send magic packet" : "Configure a relay host first"}
                          className="inline-flex items-center gap-1 rounded-lg bg-amber-500/15 px-2.5 py-1 text-[11px] font-medium text-amber-700 dark:text-amber-300 hover:bg-amber-500 hover:text-white disabled:opacity-40 transition"
                        >
                          <Power className="h-3 w-3" aria-hidden="true" />
                          {wakingId === d.id ? "Waking..." : "Wake"}
                        </button>
                        <button
                          type="button"
                          onClick={() => handleEdit(d)}
                          aria-label={`Edit ${d.name}`}
                          className="rounded-lg p-1.5 text-slate-500 hover:bg-slate-200 dark:hover:bg-slate-800 hover:text-slate-900 dark:hover:text-white transition"
                        >
                          <Pencil className="h-3.5 w-3.5" aria-hidden="true" />
                        </button>
                        <button
                          type="button"
                          onClick={() => setDeleteTarget(d)}
                          aria-label={`Delete ${d.name}`}
                          className="rounded-lg p-1.5 text-slate-500 hover:bg-rose-100 dark:hover:bg-rose-950/60 hover:text-rose-600 dark:hover:text-rose-400 transition"
                        >
                          <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                        </button>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      <p className="text-[11px] text-slate-500 dark:text-slate-400 px-1">
        Tip: Enable <strong>Wake on LAN / Resume by PCI-E</strong> in BIOS/UEFI and{" "}
        <strong>Wake on Magic Packet</strong> in your network adapter settings. On Windows, disable{" "}
        <em>Fast Startup</em> if wake packets are ignored after shutdown.
      </p>

      <ConfirmDialog
        open={deleteTarget !== null}
        title="Delete WoL Device"
        message={
          deleteTarget ? `Remove "${deleteTarget.name}" (${deleteTarget.mac_address}) from Wake-on-LAN?` : ""
        }
        confirmLabel="Delete"
        variant="danger"
        onConfirm={handleDelete}
        onCancel={() => setDeleteTarget(null)}
      />
    </div>
  );
}
