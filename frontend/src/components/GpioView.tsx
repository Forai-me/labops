import { FormEvent, useEffect, useMemo, useRef, useState } from "react";
import {
  FluentSave,
  FluentSymbolInterface,
  FluentSync,
} from "@react-symbols/icons/fluent";
import { apiListGpioPins, apiReadLiveGpio, apiUpdateGpioPin, isAbortError } from "../api";
import type { GpioPin, GpioPinLiveState, Host } from "../types";

interface GpioViewProps {
  hosts: Host[];
  selectedHostId: number;
  onSelectHostId: (hostId: number) => void;
  onGoToSettings: () => void;
}

const CATEGORY_COLORS: Record<string, string> = {
  power3v3:
    "bg-amber-100 text-amber-800 border-amber-300 dark:bg-amber-500/20 dark:text-amber-300 dark:border-amber-500/40",
  power5v:
    "bg-rose-100 text-rose-800 border-rose-300 dark:bg-rose-500/20 dark:text-rose-300 dark:border-rose-500/40",
  ground:
    "bg-slate-200 text-slate-700 border-slate-300 dark:bg-slate-800 dark:text-slate-400 dark:border-slate-700",
  i2c: "bg-sky-100 text-sky-800 border-sky-300 dark:bg-sky-500/20 dark:text-sky-300 dark:border-sky-500/40",
  spi: "bg-violet-100 text-violet-800 border-violet-300 dark:bg-violet-500/20 dark:text-violet-300 dark:border-violet-500/40",
  uart: "bg-teal-100 text-teal-800 border-teal-300 dark:bg-teal-500/20 dark:text-teal-300 dark:border-teal-500/40",
  eeprom:
    "bg-yellow-100 text-yellow-800 border-yellow-300 dark:bg-yellow-500/20 dark:text-yellow-300 dark:border-yellow-500/40",
  gpio: "bg-emerald-100 text-emerald-800 border-emerald-300 dark:bg-emerald-500/20 dark:text-emerald-300 dark:border-emerald-500/40",
};

export function GpioView({
  hosts,
  selectedHostId,
  onSelectHostId,
  onGoToSettings,
}: GpioViewProps) {
  const gpioHosts = useMemo(() => hosts.filter((h) => h.has_gpio), [hosts]);
  const activeHost = useMemo(
    () => gpioHosts.find((h) => h.id === selectedHostId) ?? gpioHosts[0] ?? null,
    [gpioHosts, selectedHostId]
  );
  const hostId = activeHost?.id ?? 0;

  const [pins, setPins] = useState<GpioPin[]>([]);
  const [selectedPin, setSelectedPin] = useState<GpioPin | null>(null);
  const [labelInput, setLabelInput] = useState("");
  const [noteInput, setNoteInput] = useState("");
  const [saving, setSaving] = useState(false);
  const [pinsError, setPinsError] = useState<string | null>(null);
  const [noteError, setNoteError] = useState<string | null>(null);

  const [liveStates, setLiveStates] = useState<Record<string, GpioPinLiveState>>({});
  const [liveError, setLiveError] = useState<string | null>(null);
  const [loadingLive, setLoadingLive] = useState(false);
  const liveAbortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    liveAbortRef.current?.abort();
    setLiveStates({});
    setLiveError(null);
    setLoadingLive(false);
    setNoteError(null);

    if (!hostId) {
      setPins([]);
      setSelectedPin(null);
      setLabelInput("");
      setNoteInput("");
      return;
    }

    const controller = new AbortController();
    apiListGpioPins(hostId, controller.signal)
      .then((list) => {
        if (controller.signal.aborted) return;
        setPinsError(null);
        setPins(list);
        if (list.length > 0) {
          setSelectedPin((prev) => {
            const matched = prev ? list.find((p) => p.pin === prev.pin) : undefined;
            const next = matched ?? list[0];
            setLabelInput(next.label);
            setNoteInput(next.note);
            return next;
          });
        }
      })
      .catch((err) => {
        if (isAbortError(err) || controller.signal.aborted) return;
        setPinsError(err instanceof Error ? err.message : "Failed to load GPIO pins");
      });

    return () => {
      controller.abort();
      liveAbortRef.current?.abort();
    };
  }, [hostId]);

  function selectPin(pin: GpioPin) {
    setSelectedPin(pin);
    setLabelInput(pin.label);
    setNoteInput(pin.note);
    setNoteError(null);
  }

  async function handleSaveNote(e: FormEvent) {
    e.preventDefault();
    if (!selectedPin || !hostId) return;
    setSaving(true);
    setNoteError(null);
    try {
      const updated = await apiUpdateGpioPin(hostId, selectedPin.pin, labelInput, noteInput);
      setPins((prev) => prev.map((p) => (p.pin === updated.pin ? updated : p)));
      setSelectedPin(updated);
    } catch (err) {
      setNoteError(err instanceof Error ? err.message : "Failed to save pin note");
    } finally {
      setSaving(false);
    }
  }

  async function handleReadLive() {
    if (!hostId) return;
    liveAbortRef.current?.abort();
    const controller = new AbortController();
    liveAbortRef.current = controller;
    setLoadingLive(true);
    setLiveError(null);
    try {
      const res = await apiReadLiveGpio(hostId, controller.signal);
      if (controller.signal.aborted) return;
      if (res.available) {
        setLiveStates(res.states);
      } else {
        setLiveStates({});
        setLiveError(res.error ?? "pinctrl not available");
      }
    } catch (err) {
      if (isAbortError(err) || controller.signal.aborted) return;
      setLiveError(err instanceof Error ? err.message : "Failed to read GPIO");
    } finally {
      if (liveAbortRef.current === controller) {
        setLoadingLive(false);
      }
    }
  }

  if (gpioHosts.length === 0) {
    return (
      <div className="rounded-2xl border border-slate-300/90 dark:border-slate-800 bg-slate-100 dark:bg-slate-900 p-6 text-center text-sm text-slate-600 dark:text-slate-400 space-y-3">
        <p>
          No GPIO-capable hosts configured yet. Probe capabilities or enable{" "}
          <span className="font-mono text-slate-900 dark:text-slate-200">GPIO</span> for your
          Raspberry Pi / SBC node in{" "}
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

  // Pair pins into 20 rows: (left: odd, right: even)
  const rows: Array<[GpioPin, GpioPin]> = [];
  for (let i = 0; i < pins.length; i += 2) {
    if (pins[i] && pins[i + 1]) {
      rows.push([pins[i], pins[i + 1]]);
    }
  }

  return (
    <div className="space-y-4">
      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-lg font-semibold text-slate-900 dark:text-white flex items-center gap-2">
            <FluentSymbolInterface
              className="h-5 w-5 text-emerald-600 dark:text-emerald-400"
              aria-hidden="true"
            />
            GPIO Header ({activeHost?.name})
          </h2>
          <p className="text-xs text-slate-500 dark:text-slate-400">
            40-pin map, per-host wiring notes, and safe read-only pinctrl inspection
          </p>
        </div>

        <div className="flex items-center gap-2">
          <select
            aria-label="Select GPIO host"
            value={hostId}
            onChange={(e) => onSelectHostId(Number(e.target.value))}
            className="rounded-lg border border-slate-300 dark:border-slate-700 bg-slate-100 dark:bg-slate-900 px-2.5 py-1.5 text-xs text-slate-900 dark:text-white focus:border-cyan-500 focus:outline-none focus-visible:ring-2 focus-visible:ring-cyan-500/60"
          >
            {gpioHosts.map((h) => (
              <option key={h.id} value={h.id}>
                {h.name}
              </option>
            ))}
          </select>
          <button
            type="button"
            onClick={() => void handleReadLive()}
            disabled={loadingLive}
            className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-emerald-500 disabled:opacity-50 transition"
          >
            <FluentSync
              className={`h-3.5 w-3.5 ${loadingLive ? "animate-spin" : ""}`}
              aria-hidden="true"
            />
            Read Live State
          </button>
        </div>
      </div>

      {pinsError && (
        <div className="rounded-xl border border-rose-300 dark:border-rose-900/50 bg-rose-50 dark:bg-rose-950/50 px-3 py-2 text-xs text-rose-700 dark:text-rose-300">
          {pinsError}
        </div>
      )}

      {liveError && (
        <div className="rounded-xl border border-amber-300 dark:border-amber-900/50 bg-amber-50 dark:bg-amber-950/40 px-3 py-2 text-xs text-amber-800 dark:text-amber-300">
          {liveError}
        </div>
      )}

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-3">
        {/* 40-pin visual header */}
        <div className="lg:col-span-2 rounded-2xl border border-slate-300/90 dark:border-slate-800 bg-slate-100 dark:bg-slate-900 p-3 sm:p-4 overflow-x-auto shadow-sm dark:shadow-none">
          <div className="min-w-[340px] space-y-1.5">
            {rows.map(([left, right]) => {
              const renderPin = (p: GpioPin, align: "left" | "right") => {
                const live = p.bcm !== null ? liveStates[String(p.bcm)] : undefined;
                const isSelected = selectedPin?.pin === p.pin;
                const colorCls = CATEGORY_COLORS[p.category] ?? CATEGORY_COLORS.gpio;

                return (
                  <button
                    type="button"
                    key={p.pin}
                    onClick={() => selectPin(p)}
                    className={`flex items-center justify-between gap-2 rounded-lg border px-2 py-1.5 text-xs transition ${
                      align === "left" ? "flex-row" : "flex-row-reverse text-right"
                    } ${
                      isSelected
                        ? "border-cyan-500 bg-cyan-50 dark:border-cyan-400 dark:bg-cyan-950/60 ring-1 ring-cyan-400"
                        : "border-slate-300/80 bg-slate-200/60 hover:border-slate-300 dark:border-slate-800 dark:bg-slate-950 dark:hover:border-slate-700"
                    }`}
                  >
                    <div
                      className={`flex items-center gap-1.5 min-w-0 ${
                        align === "right" ? "flex-row-reverse" : ""
                      }`}
                    >
                      <span
                        className={`inline-flex h-5 w-6 items-center justify-center rounded border text-[10px] font-bold shrink-0 ${colorCls}`}
                      >
                        {p.pin}
                      </span>
                      <div className="min-w-0">
                        <div className="font-mono font-medium text-slate-900 dark:text-white truncate">
                          {p.name}
                        </div>
                        {p.label && (
                          <div className="text-[10px] text-amber-700 dark:text-amber-300 truncate">
                            {p.label}
                          </div>
                        )}
                      </div>
                    </div>

                    {live && (
                      <span
                        className={`rounded px-1.5 py-0.5 font-mono text-[10px] shrink-0 ${
                          live.level === "hi"
                            ? "bg-emerald-100 text-emerald-800 dark:bg-emerald-950 dark:text-emerald-300"
                            : "bg-slate-200 text-slate-600 dark:bg-slate-800 dark:text-slate-400"
                        }`}
                      >
                        {live.mode}:{live.level}
                      </span>
                    )}
                  </button>
                );
              };

              return (
                <div key={left.pin} className="grid grid-cols-2 gap-2">
                  {renderPin(left, "left")}
                  {renderPin(right, "right")}
                </div>
              );
            })}
          </div>
        </div>

        {/* Pin details & notes editor */}
        <div className="rounded-2xl border border-slate-300/90 dark:border-slate-800 bg-slate-100 dark:bg-slate-900 p-4 h-fit shadow-sm dark:shadow-none">
          {selectedPin ? (
            <form onSubmit={(e) => void handleSaveNote(e)} className="space-y-4">
              <div>
                <div className="flex items-center justify-between">
                  <span className="text-xs font-medium text-slate-500 dark:text-slate-400">
                    Physical Pin #{selectedPin.pin}
                  </span>
                  {selectedPin.bcm !== null && (
                    <span className="rounded bg-slate-200/80 dark:bg-slate-800 px-2 py-0.5 font-mono text-xs text-emerald-700 dark:text-emerald-300">
                      BCM {selectedPin.bcm}
                    </span>
                  )}
                </div>
                <h3 className="mt-1 text-lg font-bold text-slate-900 dark:text-white">
                  {selectedPin.name}
                </h3>
                <p className="text-xs text-slate-500 dark:text-slate-400">
                  {selectedPin.alt_functions}
                </p>
              </div>

              {selectedPin.bcm !== null && liveStates[String(selectedPin.bcm)] && (
                <div className="rounded-xl border border-slate-300/90 dark:border-slate-800 bg-slate-200/60 dark:bg-slate-950 p-3 text-xs space-y-1">
                  <div className="text-slate-500 dark:text-slate-400">Live pinctrl state</div>
                  <div className="font-mono text-emerald-700 dark:text-emerald-300">
                    mode={liveStates[String(selectedPin.bcm)].mode} | level=
                    {liveStates[String(selectedPin.bcm)].level} | pull=
                    {liveStates[String(selectedPin.bcm)].pull || "none"}
                  </div>
                  <div className="text-slate-500 dark:text-slate-400">
                    {liveStates[String(selectedPin.bcm)].detail}
                  </div>
                </div>
              )}

              <div>
                <label
                  htmlFor="gpio-pin-label"
                  className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1"
                >
                  Short Label (shown on header)
                </label>
                <input
                  id="gpio-pin-label"
                  value={labelInput}
                  onChange={(e) => setLabelInput(e.target.value)}
                  placeholder="e.g. Fan I2C SDA"
                  className="w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-slate-200/60 dark:bg-slate-950 px-3 py-2 text-xs text-slate-900 dark:text-white focus:border-cyan-500 focus:outline-none focus-visible:ring-2 focus-visible:ring-cyan-500/60"
                />
              </div>

              <div>
                <label
                  htmlFor="gpio-pin-note"
                  className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1"
                >
                  Wiring / Usage Notes
                </label>
                <textarea
                  id="gpio-pin-note"
                  rows={4}
                  value={noteInput}
                  onChange={(e) => setNoteInput(e.target.value)}
                  placeholder="What is connected to this pin, voltage/resistor details..."
                  className="w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-slate-200/60 dark:bg-slate-950 px-3 py-2 text-xs text-slate-900 dark:text-white focus:border-cyan-500 focus:outline-none focus-visible:ring-2 focus-visible:ring-cyan-500/60"
                />
              </div>

              {noteError && (
                <div className="rounded-lg border border-rose-300 dark:border-rose-900/50 bg-rose-50 dark:bg-rose-950/50 px-2.5 py-1.5 text-xs text-rose-700 dark:text-rose-300">
                  {noteError}
                </div>
              )}

              <button
                type="submit"
                disabled={saving}
                className="w-full inline-flex items-center justify-center gap-1.5 rounded-lg bg-cyan-600 px-3 py-2 text-xs font-medium text-white hover:bg-cyan-500 disabled:opacity-50 transition"
              >
                <FluentSave className="h-3.5 w-3.5" aria-hidden="true" />
                {saving ? "Saving..." : "Save Pin Note"}
              </button>
            </form>
          ) : (
            <p className="text-xs text-slate-500 dark:text-slate-400">
              Select a pin to view or edit notes.
            </p>
          )}
        </div>
      </div>
    </div>
  );
}
