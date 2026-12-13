import { FormEvent, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  FluentAdd,
  FluentCancel,
  FluentSymbolEvent,
  FluentTerminal,
} from "@react-symbols/icons/fluent";
import { FitAddon } from "@xterm/addon-fit";
import { Terminal as XTerm, type ITheme } from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";
import {
  Check,
  ClipboardPaste,
  Copy,
  CornerDownLeft,
  Eye,
  EyeOff,
  RotateCw,
} from "lucide-react";
import { useTheme } from "../hooks/useTheme";
import type { Host, QuickCommand } from "../types";

const XTERM_DARK_THEME: ITheme = {
  background: "#020617",
  foreground: "#e2e8f0",
  cursor: "#38bdf8",
  selectionBackground: "rgba(56, 189, 248, 0.3)",
};

const XTERM_LIGHT_THEME: ITheme = {
  background: "#eef2f7",
  foreground: "#0f172a",
  cursor: "#0284c7",
  cursorAccent: "#eef2f7",
  selectionBackground: "rgba(2, 132, 199, 0.22)",
  black: "#0f172a",
  red: "#be123c",
  green: "#047857",
  yellow: "#b45309",
  blue: "#1d4ed8",
  magenta: "#7e22ce",
  cyan: "#0e7490",
  white: "#475569",
  brightBlack: "#64748b",
  brightRed: "#e11d48",
  brightGreen: "#059669",
  brightYellow: "#d97706",
  brightBlue: "#2563eb",
  brightMagenta: "#9333ea",
  brightCyan: "#0891b2",
  brightWhite: "#0f172a",
};

const WS_PING_INTERVAL_MS = 45_000;

function matchesHostFilter(filter: string, hostName?: string): boolean {
  const trimmed = filter.trim();
  if (!trimmed) return true;
  if (!hostName) return false;
  const target = hostName.trim().toLowerCase();
  return trimmed
    .split(",")
    .map((part) => part.trim().toLowerCase())
    .filter(Boolean)
    .some((part) => part === "*" || part === target);
}

export interface TerminalOpenRequest {
  hostId: number;
  cwd?: string;
  initialCommand?: string;
  titleSuffix?: string;
  seq: number;
}

interface TerminalTab {
  id: string;
  hostId: number;
  cwd?: string;
  initialCommand?: string;
  title: string;
}

interface CopyOutputResult {
  copied: boolean;
  lines: number;
}

interface TerminalActions {
  paste: (text: string) => void;
  focus: () => void;
  copyLastOutput: () => CopyOutputResult;
}

interface PastePopoverState {
  mode: "normal" | "clean";
  value: string;
  masked: boolean;
}

interface TerminalViewProps {
  hosts: Host[];
  commands: QuickCommand[];
  selectedHostId: number;
  onSelectHostId: (hostId: number) => void;
  isVisible: boolean;
  openRequest: TerminalOpenRequest | null;
  onConsumeOpenRequest: () => void;
  mobileHeaderSlot: HTMLDivElement | null;
}

function formatTabTitle(hostName: string, cwd?: string): string {
  if (!cwd) return hostName;
  const trimmed = cwd.length > 1 && cwd.endsWith("/") ? cwd.slice(0, -1) : cwd;
  if (trimmed === "/") return `${hostName} · /`;
  const parts = trimmed.split("/").filter(Boolean);
  const tail = parts[parts.length - 1] ?? "/";
  return `${hostName} · ${tail}`;
}

function createTabId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  if (typeof crypto !== "undefined" && typeof crypto.getRandomValues === "function") {
    const bytes = new Uint8Array(16);
    crypto.getRandomValues(bytes);
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
  }
  return `tab-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

function execCommandCopy(text: string): boolean {
  const textarea = document.createElement("textarea");
  textarea.value = text;
  textarea.setAttribute("readonly", "");
  textarea.style.position = "fixed";
  textarea.style.top = "-9999px";
  textarea.style.left = "-9999px";
  textarea.style.opacity = "0";
  document.body.appendChild(textarea);
  textarea.focus();
  textarea.select();
  let ok = false;
  try {
    ok = document.execCommand("copy");
  } catch {
    ok = false;
  } finally {
    document.body.removeChild(textarea);
  }
  return ok;
}

function copyText(text: string, restoreFocus?: () => void): void {
  if (!text) return;
  if (window.isSecureContext && navigator.clipboard?.writeText) {
    navigator.clipboard.writeText(text).catch(() => {
      execCommandCopy(text);
      restoreFocus?.();
    });
    return;
  }
  execCommandCopy(text);
  restoreFocus?.();
}

const MOBILE_KEYS: Array<{ label: string; seq: string }> = [
  { label: "Esc", seq: "\x1b" },
  { label: "Tab", seq: "\t" },
  { label: "Ctrl+C", seq: "\x03" },
  { label: "Ctrl+D", seq: "\x04" },
  { label: "←", seq: "\x1b[D" },
  { label: "→", seq: "\x1b[C" },
];

interface LogicalLine {
  text: string;
  startRow: number;
  endRow: number;
}

function isShellPromptLine(text: string): boolean {
  const trimmed = text.trimEnd();
  if (!trimmed) return false;
  if (/^(\([^)]+\)\s*)?[a-zA-Z0-9._-]+@[a-zA-Z0-9._-]+:[^$#%]*[$#%](\s|$)/.test(trimmed)) {
    return true;
  }
  if (/^(?:[~\/.\w@()-]+\s+)?[$#%❯➜]\s*$/.test(trimmed)) {
    return true;
  }
  return false;
}

function extractLastCommandOutput(term: XTerm): {
  text: string;
  startRow: number;
  endRow: number;
  lineCount: number;
} | null {
  const buf = term.buffer.active;
  const total = buf.length;
  if (total === 0) return null;

  const logical: LogicalLine[] = [];
  for (let row = 0; row < total; row++) {
    const line = buf.getLine(row);
    if (!line) continue;
    const str = line.translateToString(true);
    if (line.isWrapped && logical.length > 0) {
      const prev = logical[logical.length - 1];
      prev.text += str;
      prev.endRow = row;
    } else {
      logical.push({ text: str, startRow: row, endRow: row });
    }
  }

  let lastIdx = logical.length - 1;
  while (lastIdx >= 0 && logical[lastIdx].text.trim() === "") {
    lastIdx--;
  }
  if (lastIdx < 0) return null;

  let endIdx = lastIdx;
  let promptPrefix: string | null = null;
  const lastText = logical[lastIdx].text.trimEnd();

  const userHostMatch = lastText.match(
    /^((?:\([^)]+\)\s*)?[a-zA-Z0-9._-]+@[a-zA-Z0-9._-]+:)/
  );
  if (userHostMatch) {
    promptPrefix = userHostMatch[1];
  }

  const isIdleBottomPrompt =
    isShellPromptLine(lastText) && /[$#%❯➜>]\s*$/.test(lastText);
  if (isIdleBottomPrompt) {
    endIdx = lastIdx - 1;
  }

  while (endIdx >= 0 && logical[endIdx].text.trim() === "") {
    endIdx--;
  }
  if (endIdx < 0) return null;

  let startIdx = endIdx;
  while (startIdx > 0) {
    const candidate = logical[startIdx - 1].text;
    if (promptPrefix && candidate.startsWith(promptPrefix)) {
      break;
    }
    if (isShellPromptLine(candidate)) {
      break;
    }
    startIdx--;
  }

  if (startIdx === endIdx && isShellPromptLine(logical[startIdx].text)) {
    return null;
  }

  const slice = logical.slice(startIdx, endIdx + 1);
  const text = slice.map((l) => l.text).join("\n").trimEnd();
  if (!text.trim()) return null;

  return {
    text,
    startRow: slice[0].startRow,
    endRow: slice[slice.length - 1].endRow,
    lineCount: slice.length,
  };
}

function TerminalSession({
  hostId,
  cwd,
  initialCommand,
  active,
  isVisible,
  useLightPalette,
  onRegisterSender,
  onRegisterActions,
  onRequestPaste,
}: {
  hostId: number;
  cwd?: string;
  initialCommand?: string;
  active: boolean;
  isVisible: boolean;
  useLightPalette: boolean;
  onRegisterSender: (fn: ((data: string) => void) | null) => void;
  onRegisterActions: (actions: TerminalActions | null) => void;
  onRequestPaste: (mode: "normal" | "clean") => void;
}) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const wsRef = useRef<WebSocket | null>(null);
  const fitRef = useRef<FitAddon | null>(null);
  const termRef = useRef<XTerm | null>(null);
  const encoderRef = useRef<TextEncoder>(new TextEncoder());
  const onRequestPasteRef = useRef(onRequestPaste);
  const useLightPaletteRef = useRef(useLightPalette);
  const initialCommandRef = useRef(initialCommand);
  const [disconnected, setDisconnected] = useState(false);
  const [reconnectSeq, setReconnectSeq] = useState(0);

  useEffect(() => {
    onRequestPasteRef.current = onRequestPaste;
  }, [onRequestPaste]);

  useEffect(() => {
    useLightPaletteRef.current = useLightPalette;
    if (termRef.current) {
      termRef.current.options.theme = useLightPalette ? XTERM_LIGHT_THEME : XTERM_DARK_THEME;
    }
  }, [useLightPalette]);

  // Create and dispose the xterm.js instance once per tab so scrollback survives reconnects.
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;

    const term = new XTerm({
      cursorBlink: true,
      fontSize: 13,
      fontFamily: "ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace",
      theme: useLightPaletteRef.current ? XTERM_LIGHT_THEME : XTERM_DARK_THEME,
    });
    const fitAddon = new FitAddon();
    term.loadAddon(fitAddon);
    term.open(el);
    termRef.current = term;
    fitRef.current = fitAddon;

    if (el.clientWidth > 0 && el.clientHeight > 0) {
      fitAddon.fit();
    }

    term.attachCustomKeyEventHandler((event: KeyboardEvent) => {
      if (event.type !== "keydown") return true;
      if (event.altKey || event.metaKey) return true;

      const isKeyC = event.code === "KeyC" || event.key.toLowerCase() === "c";
      const isKeyV = event.code === "KeyV" || event.key.toLowerCase() === "v";

      if (event.ctrlKey && event.shiftKey && isKeyC) {
        event.preventDefault();
        if (term.hasSelection()) {
          copyText(term.getSelection(), () => term.focus());
        }
        return false;
      }

      if (event.ctrlKey && !event.shiftKey && isKeyC) {
        if (term.hasSelection()) {
          event.preventDefault();
          copyText(term.getSelection(), () => term.focus());
          term.clearSelection();
          return false;
        }
        return true;
      }

      if (event.ctrlKey && isKeyV) {
        event.preventDefault();
        onRequestPasteRef.current("normal");
        return false;
      }

      return true;
    });

    const dataDisposable = term.onData((data) => {
      if (wsRef.current?.readyState === WebSocket.OPEN) {
        wsRef.current.send(encoderRef.current.encode(data));
      }
    });

    const observer = new ResizeObserver(() => {
      if (el.clientWidth === 0 || el.clientHeight === 0) return;
      fitAddon.fit();
      if (wsRef.current?.readyState === WebSocket.OPEN) {
        wsRef.current.send(
          JSON.stringify({ type: "resize", cols: term.cols, rows: term.rows })
        );
      }
    });
    observer.observe(el);

    return () => {
      observer.disconnect();
      dataDisposable.dispose();
      term.dispose();
      termRef.current = null;
      fitRef.current = null;
    };
  }, [hostId, cwd]);

  // Connect / reconnect WebSocket session while preserving xterm.js scrollback buffer.
  useEffect(() => {
    const el = containerRef.current;
    const term = termRef.current;
    const fitAddon = fitRef.current;
    if (!el || !term || !fitAddon) return;

    setDisconnected(false);
    if (reconnectSeq > 0) {
      term.write("\r\n\x1b[36m[Reconnecting...]\x1b[0m\r\n");
    }

    const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
    const cwdQuery = cwd ? `?cwd=${encodeURIComponent(cwd)}` : "";
    const ws = new WebSocket(`${proto}//${window.location.host}/api/ws/terminal/${hostId}${cwdQuery}`);
    ws.binaryType = "arraybuffer";
    wsRef.current = ws;

    const sendResize = () => {
      if (el.clientWidth === 0 || el.clientHeight === 0) return;
      fitAddon.fit();
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: "resize", cols: term.cols, rows: term.rows }));
      }
    };

    const pingInterval = window.setInterval(() => {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: "ping" }));
      }
    }, WS_PING_INTERVAL_MS);

    let initialCmdSent = reconnectSeq > 0;
    let initialCmdTimer: number | null = null;

    const sendInitialCommandNow = () => {
      if (initialCmdSent) return;
      const cmd = initialCommandRef.current;
      if (!cmd) return;
      if (ws.readyState === WebSocket.OPEN) {
        initialCmdSent = true;
        if (initialCmdTimer !== null) {
          window.clearTimeout(initialCmdTimer);
          initialCmdTimer = null;
        }
        ws.send(encoderRef.current.encode(cmd));
      }
    };

    ws.onopen = () => {
      setDisconnected(false);
      sendResize();
      if (initialCommandRef.current && !initialCmdSent) {
        initialCmdTimer = window.setTimeout(sendInitialCommandNow, 1200);
      }
    };

    ws.onmessage = (event) => {
      if (event.data instanceof ArrayBuffer) {
        term.write(new Uint8Array(event.data));
        if (initialCommandRef.current && !initialCmdSent) {
          if (initialCmdTimer !== null) {
            window.clearTimeout(initialCmdTimer);
          }
          initialCmdTimer = window.setTimeout(sendInitialCommandNow, 150);
        }
      } else if (typeof event.data === "string") {
        try {
          const ctrl = JSON.parse(event.data) as { type?: string; detail?: string };
          if (ctrl.type === "pong") return;
          if (ctrl.type === "error" && ctrl.detail) {
            term.write(`\r\n\x1b[33m[${ctrl.detail}]\x1b[0m\r\n`);
          }
        } catch {
          // Ignore unexpected non-JSON text control frames
        }
      }
    };

    ws.onclose = () => {
      window.clearInterval(pingInterval);
      setDisconnected(true);
      term.write("\r\n\x1b[33m[Session closed]\x1b[0m\r\n");
    };

    return () => {
      if (initialCmdTimer !== null) {
        window.clearTimeout(initialCmdTimer);
      }
      window.clearInterval(pingInterval);
      ws.close();
      if (wsRef.current === ws) {
        wsRef.current = null;
      }
    };
  }, [hostId, cwd, reconnectSeq]);

  useEffect(() => {
    if (!active || !isVisible) return;

    onRegisterSender((data: string) => {
      if (wsRef.current?.readyState === WebSocket.OPEN) {
        wsRef.current.send(encoderRef.current.encode(data));
      }
    });
    onRegisterActions({
      paste: (text: string) => {
        termRef.current?.paste(text);
      },
      focus: () => {
        termRef.current?.focus();
      },
      copyLastOutput: () => {
        const term = termRef.current;
        if (!term) return { copied: false, lines: 0 };
        const extracted = extractLastCommandOutput(term);
        if (!extracted) return { copied: false, lines: 0 };
        term.selectLines(extracted.startRow, extracted.endRow);
        copyText(extracted.text, () => term.focus());
        return { copied: true, lines: extracted.lineCount };
      },
    });

    const rafId = window.requestAnimationFrame(() => {
      const el = containerRef.current;
      const term = termRef.current;
      const fitAddon = fitRef.current;
      const ws = wsRef.current;
      if (!el || !term || !fitAddon) return;
      if (el.clientWidth === 0 || el.clientHeight === 0) return;
      fitAddon.fit();
      if (ws?.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: "resize", cols: term.cols, rows: term.rows }));
      }
      term.focus();
    });

    return () => {
      window.cancelAnimationFrame(rafId);
      onRegisterSender(null);
      onRegisterActions(null);
    };
  }, [active, isVisible, onRegisterSender, onRegisterActions]);

  return (
    <div className={`relative h-full w-full ${active ? "block" : "hidden"}`}>
      <div ref={containerRef} className="h-full w-full p-1 overflow-hidden overscroll-contain" />
      {disconnected && (
        <div className="absolute bottom-3 right-3 z-10 flex items-center gap-2 rounded-xl border border-amber-500/40 bg-slate-900/95 px-3 py-2 text-xs text-slate-200 shadow-lg backdrop-blur">
          <span className="text-amber-300">Disconnected</span>
          <button
            type="button"
            onClick={() => setReconnectSeq((n) => n + 1)}
            className="inline-flex items-center gap-1 rounded-lg bg-cyan-600 px-2.5 py-1 text-xs font-medium text-white hover:bg-cyan-500 transition"
          >
            <RotateCw className="h-3 w-3" aria-hidden="true" />
            Reconnect
          </button>
        </div>
      )}
    </div>
  );
}

export function TerminalView({
  hosts,
  commands,
  selectedHostId,
  onSelectHostId,
  isVisible,
  openRequest,
  onConsumeOpenRequest,
  mobileHeaderSlot,
}: TerminalViewProps) {
  const { resolvedTheme, keepTerminalDark } = useTheme();
  const useLightTerminal = resolvedTheme === "light" && !keepTerminalDark;

  const initialDefaultHost = openRequest
    ? undefined
    : hosts.find((h) => h.id === selectedHostId) ?? hosts[0];
  const [tabs, setTabs] = useState<TerminalTab[]>(() =>
    initialDefaultHost
      ? [{ id: createTabId(), hostId: initialDefaultHost.id, title: initialDefaultHost.name }]
      : []
  );
  const [activeTabId, setActiveTabId] = useState<string>(() => tabs[0]?.id ?? "");
  const [showCommands, setShowCommands] = useState(false);
  const [autoRunCommands, setAutoRunCommands] = useState(true);
  const [pastePopover, setPastePopover] = useState<PastePopoverState | null>(null);
  const [copyFeedback, setCopyFeedback] = useState<string | null>(null);

  const activeTab = useMemo(
    () => tabs.find((t) => t.id === activeTabId) ?? null,
    [tabs, activeTabId]
  );
  const activeTabHost = useMemo(
    () =>
      hosts.find((h) => h.id === (activeTab?.hostId ?? selectedHostId)) ?? hosts[0] ?? null,
    [hosts, activeTab, selectedHostId]
  );
  const filteredCommands = useMemo(
    () => commands.filter((cmd) => matchesHostFilter(cmd.host_filter, activeTabHost?.name)),
    [commands, activeTabHost?.name]
  );

  const senderRef = useRef<((data: string) => void) | null>(null);
  const actionsRef = useRef<TerminalActions | null>(null);
  const handledSeqRef = useRef<number>(0);
  const hasSeededRef = useRef<boolean>(tabs.length > 0);
  const copyFeedbackTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (copyFeedbackTimerRef.current !== null) {
        window.clearTimeout(copyFeedbackTimerRef.current);
      }
    };
  }, []);

  const handleRegisterSender = useCallback((fn: ((data: string) => void) | null) => {
    senderRef.current = fn;
  }, []);

  const handleRegisterActions = useCallback((actions: TerminalActions | null) => {
    actionsRef.current = actions;
  }, []);

  const executePaste = useCallback((mode: "normal" | "clean", text: string) => {
    if (!text) return;
    if (mode === "clean") {
      senderRef.current?.(text);
    } else {
      actionsRef.current?.paste(text);
    }
    actionsRef.current?.focus();
  }, []);

  const triggerPaste = useCallback(
    async (mode: "normal" | "clean") => {
      if (window.isSecureContext && navigator.clipboard?.readText) {
        try {
          const text = await navigator.clipboard.readText();
          if (text) {
            executePaste(mode, text);
            return;
          }
        } catch {
          // Fall back to inline popover if clipboard access is denied
        }
      }
      setPastePopover({ mode, value: "", masked: mode === "clean" });
    },
    [executePaste]
  );

  const handleRequestPaste = useCallback(
    (mode: "normal" | "clean") => {
      void triggerPaste(mode);
    },
    [triggerPaste]
  );

  // Remove terminal tabs if their host was deleted
  useEffect(() => {
    const validIds = new Set(hosts.map((h) => h.id));
    setTabs((prev) => {
      const filtered = prev.filter((t) => validIds.has(t.hostId));
      return filtered.length === prev.length ? prev : filtered;
    });
  }, [hosts]);

  // Keep activeTabId valid when tabs change
  useEffect(() => {
    if (activeTabId && !tabs.some((t) => t.id === activeTabId)) {
      setActiveTabId(tabs[tabs.length - 1]?.id ?? "");
    }
  }, [tabs, activeTabId]);

  // Seed default tab if hosts arrived asynchronously after mount and no openRequest is pending
  useEffect(() => {
    if (hosts.length === 0 || openRequest || hasSeededRef.current) return;
    hasSeededRef.current = true;
    const host = hosts.find((h) => h.id === selectedHostId) ?? hosts[0];
    const id = createTabId();
    setTabs([{ id, hostId: host.id, title: host.name }]);
    setActiveTabId(id);
  }, [hosts, openRequest, selectedHostId]);

  // Handle explicit "Open Terminal" / "Open Terminal Here" requests cleanly without duplicates under StrictMode
  useEffect(() => {
    if (!openRequest) return;
    if (handledSeqRef.current === openRequest.seq) return;
    const target = hosts.find((h) => h.id === openRequest.hostId);
    if (!target) return;
    handledSeqRef.current = openRequest.seq;
    hasSeededRef.current = true;
    const id = createTabId();
    setTabs((prev) => [
      ...prev,
      {
        id,
        hostId: target.id,
        cwd: openRequest.cwd,
        initialCommand: openRequest.initialCommand,
        title: openRequest.titleSuffix
          ? `${target.name} · ${openRequest.titleSuffix}`
          : formatTabTitle(target.name, openRequest.cwd),
      },
    ]);
    setActiveTabId(id);
    onSelectHostId(target.id);
    onConsumeOpenRequest();
  }, [openRequest, hosts, onConsumeOpenRequest, onSelectHostId]);

  function addTab() {
    const host = hosts.find((h) => h.id === selectedHostId) ?? hosts[0];
    if (!host) return;
    hasSeededRef.current = true;
    const id = createTabId();
    setTabs((prev) => [...prev, { id, hostId: host.id, title: host.name }]);
    setActiveTabId(id);
  }

  function closeTab(id: string) {
    const next = tabs.filter((t) => t.id !== id);
    setTabs(next);
    if (activeTabId === id) {
      setActiveTabId(next[next.length - 1]?.id ?? "");
    }
  }

  function sendText(text: string) {
    senderRef.current?.(text);
  }

  function handleCopyLastOutput() {
    const result = actionsRef.current?.copyLastOutput();
    if (copyFeedbackTimerRef.current !== null) {
      window.clearTimeout(copyFeedbackTimerRef.current);
    }
    if (result?.copied) {
      setCopyFeedback(`${result.lines}L`);
    } else {
      setCopyFeedback("Empty");
    }
    copyFeedbackTimerRef.current = window.setTimeout(() => {
      setCopyFeedback(null);
      copyFeedbackTimerRef.current = null;
    }, 1800);
  }

  function closePopover() {
    setPastePopover(null);
    actionsRef.current?.focus();
  }

  function submitPopover(e?: FormEvent) {
    e?.preventDefault();
    if (!pastePopover) return;
    const { mode, value } = pastePopover;
    setPastePopover(null);
    if (value) {
      executePaste(mode, value);
    } else {
      actionsRef.current?.focus();
    }
  }

  if (hosts.length === 0) {
    return (
      <div className="rounded-2xl border border-slate-300/90 dark:border-slate-800 bg-slate-100 dark:bg-slate-900 p-6 text-center text-sm text-slate-500 dark:text-slate-400">
        Add a host in Settings first to open an SSH terminal.
      </div>
    );
  }

  const renderTabPill = (tab: TerminalTab, compact = false) => (
    <div
      key={tab.id}
      onClick={() => setActiveTabId(tab.id)}
      title={tab.cwd ? `${tab.title} (${tab.cwd})` : tab.title}
      className={`group flex items-center gap-1 rounded-lg font-medium cursor-pointer shrink-0 transition ${
        compact ? "px-2 py-1 text-[11px]" : "px-2.5 py-1 text-xs gap-1.5"
      } ${
        tab.id === activeTabId
          ? "bg-cyan-600 text-white"
          : "bg-slate-200 text-slate-700 hover:bg-slate-300 dark:bg-slate-800 dark:text-slate-300 dark:hover:bg-slate-700"
      }`}
    >
      {!compact && <FluentTerminal className="h-3 w-3" aria-hidden="true" />}
      <span className={compact ? "max-w-[84px] truncate" : ""}>{tab.title}</span>
      <button
        type="button"
        onClick={(e) => {
          e.stopPropagation();
          closeTab(tab.id);
        }}
        aria-label={`Close ${tab.title} tab`}
        className="rounded p-0.5 hover:bg-black/20"
      >
        <FluentCancel className="h-3 w-3" aria-hidden="true" />
      </button>
    </div>
  );

  return (
    <div
      className={`flex flex-col flex-1 min-h-0 h-full rounded-2xl border border-slate-300/90 dark:border-slate-800 overflow-hidden ${
        useLightTerminal ? "bg-[#eef2f7]" : "bg-slate-950"
      }`}
    >
      {/* Mobile-only portal: render terminal tabs inside the top app header */}
      {isVisible &&
        mobileHeaderSlot &&
        createPortal(
          <div className="flex items-center gap-1 min-w-0">
            {tabs.map((tab) => renderTabPill(tab, true))}
          </div>,
          mobileHeaderSlot
        )}

      {/* Top tab & host bar (tabs inline on desktop; controls-only row on mobile) */}
      <div className="shrink-0 flex items-center gap-2 border-b border-slate-300/90 dark:border-slate-800 bg-slate-100 dark:bg-slate-900 px-2 py-1.5 overflow-x-auto">
        <div className="hidden md:flex items-center gap-1 flex-1 min-w-0 overflow-x-auto">
          {tabs.map((tab) => renderTabPill(tab, false))}
        </div>

        <div className="flex items-center justify-between md:justify-end gap-1.5 w-full md:w-auto shrink-0">
          <div className="flex items-center gap-1.5">
            <select
              aria-label="Select host for new terminal tab"
              value={selectedHostId || hosts[0]?.id}
              onChange={(e) => onSelectHostId(Number(e.target.value))}
              className="min-h-[36px] md:min-h-0 rounded-lg border border-slate-300 dark:border-slate-700 bg-slate-200/60 dark:bg-slate-950 px-2 py-1 text-xs text-slate-900 dark:text-slate-200 focus:border-cyan-500 focus:outline-none focus-visible:ring-2 focus-visible:ring-cyan-500/60"
            >
              {hosts.map((h) => (
                <option key={h.id} value={h.id}>
                  {h.name}
                </option>
              ))}
            </select>
            <button
              type="button"
              onClick={addTab}
              title="New terminal tab"
              aria-label="New terminal tab"
              className="inline-flex items-center justify-center gap-1 min-h-[36px] min-w-[36px] md:min-h-0 md:min-w-0 rounded-lg bg-slate-200/80 dark:bg-slate-800 px-2 py-1 text-xs text-slate-700 dark:text-slate-200 hover:bg-slate-300/80 dark:hover:bg-slate-700 transition"
            >
              <FluentAdd className="h-3.5 w-3.5" aria-hidden="true" />
              <span className="hidden sm:inline">Tab</span>
            </button>
          </div>

          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={() => void triggerPaste("clean")}
              disabled={!activeTabId}
              title="Clean Paste: send text directly without bracketed-paste sequences (useful for sudo passwords)"
              className="inline-flex items-center gap-1 min-h-[36px] md:min-h-0 rounded-lg bg-slate-200/80 dark:bg-slate-800 px-2.5 py-1 text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-300/80 dark:hover:bg-slate-700 disabled:opacity-40 transition"
            >
              <ClipboardPaste className="h-3.5 w-3.5 text-cyan-600 dark:text-cyan-400" aria-hidden="true" />
              <span>Clean Paste</span>
            </button>
            <button
              type="button"
              onClick={() => setShowCommands((v) => !v)}
              title="Quick commands"
              aria-label="Toggle quick commands"
              aria-expanded={showCommands}
              className={`inline-flex items-center justify-center gap-1 min-h-[36px] min-w-[36px] md:min-h-0 md:min-w-0 rounded-lg px-2 py-1 text-xs font-medium transition ${
                showCommands
                  ? "bg-amber-100 text-amber-800 border border-amber-300 dark:bg-amber-500/20 dark:text-amber-300 dark:border-amber-500/40"
                  : "bg-slate-200/80 text-slate-700 hover:bg-slate-300/80 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700"
              }`}
            >
              <FluentSymbolEvent
                className={`h-3.5 w-3.5 ${showCommands ? "text-amber-600 dark:text-amber-300" : "text-amber-500 dark:text-amber-400"}`}
                aria-hidden="true"
              />
              <span className="hidden sm:inline">Quick</span>
            </button>
          </div>
        </div>
      </div>

      {/* Quick commands drawer */}
      {showCommands && (
        <div className="shrink-0 flex flex-wrap items-center gap-1.5 border-b border-slate-300/90 dark:border-slate-800 bg-slate-200/70 dark:bg-slate-900/90 p-2">
          <button
            type="button"
            onClick={() => setAutoRunCommands((v) => !v)}
            title={
              autoRunCommands
                ? "Auto-run: sends Enter immediately. Click to switch to Insert-only mode."
                : "Insert-only: pastes command without Enter so you can edit before running."
            }
            className={`inline-flex items-center gap-1 rounded-lg border px-2 py-1 text-[11px] font-medium transition ${
              autoRunCommands
                ? "border-cyan-300 bg-cyan-100 text-cyan-800 dark:border-cyan-500/40 dark:bg-cyan-500/15 dark:text-cyan-300"
                : "border-amber-300 bg-amber-100 text-amber-800 dark:border-amber-500/40 dark:bg-amber-500/15 dark:text-amber-300"
            }`}
          >
            <CornerDownLeft className="h-3 w-3" aria-hidden="true" />
            {autoRunCommands ? "Auto-run" : "Insert only"}
          </button>

          {filteredCommands.length === 0 ? (
            <span className="text-[11px] text-slate-500 dark:text-slate-400 px-1">
              No quick commands match {activeTabHost?.name ?? "this host"}.
            </span>
          ) : (
            filteredCommands.map((cmd) => (
              <button
                type="button"
                key={cmd.id}
                onClick={() => {
                  sendText(autoRunCommands ? `${cmd.command}\r` : cmd.command);
                  actionsRef.current?.focus();
                }}
                title={`${cmd.command}${cmd.host_filter ? ` (filter: ${cmd.host_filter})` : ""}`}
                className="rounded-lg border border-slate-300 dark:border-slate-700 bg-slate-200/60 dark:bg-slate-950 px-2.5 py-1 text-xs text-slate-700 dark:text-slate-200 hover:border-cyan-500 hover:text-cyan-700 dark:hover:text-cyan-300 transition"
              >
                {cmd.label}
              </button>
            ))
          )}
        </div>
      )}

      {/* Terminal viewport */}
      <div
        className={`relative flex-1 min-h-0 overflow-hidden overscroll-contain ${
          useLightTerminal ? "bg-[#eef2f7]" : "bg-slate-950"
        }`}
      >
        {tabs.length === 0 ? (
          <div className="flex h-full items-center justify-center p-6 text-xs text-slate-500">
            No active terminal tabs. Click + Tab to open a session.
          </div>
        ) : (
          tabs.map((tab) => (
            <TerminalSession
              key={tab.id}
              hostId={tab.hostId}
              cwd={tab.cwd}
              initialCommand={tab.initialCommand}
              active={tab.id === activeTabId}
              isVisible={isVisible}
              useLightPalette={useLightTerminal}
              onRegisterSender={handleRegisterSender}
              onRegisterActions={handleRegisterActions}
              onRequestPaste={handleRequestPaste}
            />
          ))
        )}

        {pastePopover && (
          <div className="absolute top-2 right-2 z-20 w-80 max-w-[calc(100%-1rem)] rounded-xl border border-slate-300 dark:border-slate-700 bg-slate-100/95 dark:bg-slate-900/95 p-3 shadow-2xl backdrop-blur">
            <div className="flex items-center justify-between gap-2 mb-2">
              <span className="text-xs font-semibold text-slate-900 dark:text-white">
                {pastePopover.mode === "clean"
                  ? "Clean Paste (no bracketed-paste)"
                  : "Paste into Terminal"}
              </span>
              <button
                type="button"
                onClick={closePopover}
                aria-label="Close paste dialog"
                className="rounded p-0.5 text-slate-500 hover:bg-slate-200 hover:text-slate-900 dark:text-slate-400 dark:hover:bg-slate-800 dark:hover:text-white"
              >
                <FluentCancel className="h-3.5 w-3.5" aria-hidden="true" />
              </button>
            </div>

            <form onSubmit={submitPopover} className="space-y-2.5">
              {pastePopover.mode === "clean" ? (
                <div className="flex items-center gap-1.5">
                  <input
                    type={pastePopover.masked ? "password" : "text"}
                    autoFocus
                    value={pastePopover.value}
                    onChange={(e) =>
                      setPastePopover((prev) =>
                        prev ? { ...prev, value: e.target.value } : null
                      )
                    }
                    onKeyDown={(e) => {
                      if (e.key === "Escape") {
                        e.preventDefault();
                        closePopover();
                      }
                    }}
                    placeholder="Paste or type password / text..."
                    aria-label="Clean paste input"
                    className="flex-1 rounded-lg border border-slate-300 dark:border-slate-700 bg-slate-200/60 dark:bg-slate-950 px-2.5 py-1.5 text-xs text-slate-900 dark:text-white focus:border-cyan-500 focus:outline-none focus-visible:ring-2 focus-visible:ring-cyan-500/60"
                  />
                  <button
                    type="button"
                    onClick={() =>
                      setPastePopover((prev) =>
                        prev ? { ...prev, masked: !prev.masked } : null
                      )
                    }
                    title={pastePopover.masked ? "Show" : "Hide"}
                    aria-label={pastePopover.masked ? "Show text" : "Hide text"}
                    className="rounded-lg border border-slate-300 dark:border-slate-700 bg-slate-200/60 dark:bg-slate-950 p-1.5 text-slate-600 dark:text-slate-300 hover:bg-slate-300/70 dark:hover:bg-slate-800"
                  >
                    {pastePopover.masked ? (
                      <Eye className="h-3.5 w-3.5" />
                    ) : (
                      <EyeOff className="h-3.5 w-3.5" />
                    )}
                  </button>
                </div>
              ) : (
                <textarea
                  rows={3}
                  autoFocus
                  value={pastePopover.value}
                  onChange={(e) =>
                    setPastePopover((prev) =>
                      prev ? { ...prev, value: e.target.value } : null
                    )
                  }
                  onKeyDown={(e) => {
                    if (e.key === "Escape") {
                      e.preventDefault();
                      closePopover();
                    } else if (e.key === "Enter" && e.ctrlKey) {
                      e.preventDefault();
                      submitPopover();
                    }
                  }}
                  placeholder="Paste text here (Ctrl+V)..."
                  aria-label="Terminal paste input"
                  className="w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-slate-200/60 dark:bg-slate-950 px-2.5 py-1.5 font-mono text-xs text-slate-900 dark:text-white focus:border-cyan-500 focus:outline-none focus-visible:ring-2 focus-visible:ring-cyan-500/60"
                />
              )}

              <div className="flex justify-end gap-1.5">
                <button
                  type="button"
                  onClick={closePopover}
                  className="rounded-lg border border-slate-300 dark:border-slate-700 px-2.5 py-1 text-xs text-slate-700 dark:text-slate-300 hover:bg-slate-200 dark:hover:bg-slate-800"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  className="rounded-lg bg-cyan-600 px-3 py-1 text-xs font-medium text-white hover:bg-cyan-500"
                >
                  {pastePopover.mode === "clean" ? "Send" : "Paste"}
                </button>
              </div>
            </form>
          </div>
        )}
      </div>

      {/* Mobile / touch special keys bar (hidden on desktop, pinned above bottom nav on phones) */}
      <div className="shrink-0 flex md:hidden items-center justify-between gap-1 border-t border-slate-300/90 dark:border-slate-800 bg-slate-100 dark:bg-slate-900 px-2 py-1.5">
        <div className="flex items-center gap-1 overflow-x-auto no-scrollbar">
          {MOBILE_KEYS.map((k) => (
            <button
              key={k.label}
              type="button"
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => {
                sendText(k.seq);
                actionsRef.current?.focus();
              }}
              className="shrink-0 min-h-[36px] rounded-md border border-slate-300 dark:border-slate-700 bg-slate-200/80 dark:bg-slate-800 px-3 py-1.5 text-xs font-mono text-slate-800 dark:text-slate-200 active:bg-cyan-600 active:text-white"
            >
              {k.label}
            </button>
          ))}
        </div>

        <button
          type="button"
          disabled={!activeTabId}
          onMouseDown={(e) => e.preventDefault()}
          onClick={handleCopyLastOutput}
          title="Select and copy last command output"
          className={`shrink-0 inline-flex items-center gap-1 min-h-[36px] rounded-md border px-2.5 py-1.5 text-xs font-medium transition disabled:opacity-40 ${
            copyFeedback && copyFeedback !== "Empty"
              ? "border-emerald-400 bg-emerald-100 text-emerald-800 dark:border-emerald-500/50 dark:bg-emerald-500/20 dark:text-emerald-300"
              : copyFeedback === "Empty"
                ? "border-amber-400 bg-amber-100 text-amber-800 dark:border-amber-500/40 dark:bg-amber-500/15 dark:text-amber-300"
                : "border-cyan-400 bg-cyan-50 text-cyan-800 dark:border-cyan-500/40 dark:bg-cyan-500/15 dark:text-cyan-200 active:bg-cyan-600 active:text-white"
          }`}
        >
          {copyFeedback && copyFeedback !== "Empty" ? (
            <Check className="h-3.5 w-3.5" />
          ) : (
            <Copy className="h-3.5 w-3.5" />
          )}
          <span>{copyFeedback ?? "Output"}</span>
        </button>
      </div>
    </div>
  );
}
