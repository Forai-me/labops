import { lazy, Suspense, useCallback, useEffect, useRef, useState, type ComponentType } from "react";
import { FluentCancel, FluentDebugDisconnect } from "@react-symbols/icons/fluent";
import { apiListCommands, apiListHosts, apiLogout, apiMe, setUnauthorizedHandler } from "./api";
import { DashboardView } from "./components/DashboardView";
import {
  DockerIcon,
  FilesIcon,
  GpioIcon,
  LabIconDefs,
  MoreIcon,
  NodesIcon,
  ProxmoxIcon,
  SettingsIcon,
  SystemIcon,
  TerminalIcon,
  type LabIconProps,
} from "./components/LabIcons";
import { LoginView } from "./components/LoginView";
import type { FileOpenRequest } from "./components/FilesView";
import type { SettingsSubTab } from "./components/settings/shared";
import type { TerminalOpenRequest } from "./components/TerminalView";
import { useSelectedHost } from "./hooks/useSelectedHost";
import type { AuthUser, Host, QuickCommand } from "./types";

const DockerView = lazy(() =>
  import("./components/DockerView").then((m) => ({ default: m.DockerView }))
);
const FilesView = lazy(() =>
  import("./components/FilesView").then((m) => ({ default: m.FilesView }))
);
const GpioView = lazy(() =>
  import("./components/GpioView").then((m) => ({ default: m.GpioView }))
);
const ProxmoxView = lazy(() =>
  import("./components/ProxmoxView").then((m) => ({ default: m.ProxmoxView }))
);
const SettingsView = lazy(() =>
  import("./components/SettingsView").then((m) => ({ default: m.SettingsView }))
);
const SystemView = lazy(() =>
  import("./components/SystemView").then((m) => ({ default: m.SystemView }))
);
const TerminalView = lazy(() =>
  import("./components/TerminalView").then((m) => ({ default: m.TerminalView }))
);

function TabFallback() {
  return (
    <div className="flex flex-1 items-center justify-center py-12 text-xs text-slate-500 dark:text-slate-400">
      Loading view...
    </div>
  );
}

type TabKey =
  | "dashboard"
  | "files"
  | "docker"
  | "proxmox"
  | "terminal"
  | "gpio"
  | "system"
  | "settings";

const VALID_TABS: ReadonlySet<TabKey> = new Set([
  "dashboard",
  "files",
  "docker",
  "proxmox",
  "terminal",
  "gpio",
  "system",
  "settings",
]);

function readTabFromHash(): TabKey {
  if (typeof window === "undefined") return "dashboard";
  const raw = window.location.hash.replace(/^#\/?/, "").trim().toLowerCase() as TabKey;
  return VALID_TABS.has(raw) ? raw : "dashboard";
}

const MOBILE_PRIMARY_TABS: ReadonlySet<TabKey> = new Set([
  "dashboard",
  "files",
  "docker",
  "terminal",
]);

export default function App() {
  const [user, setUser] = useState<AuthUser | null>(null);
  const [checkingAuth, setCheckingAuth] = useState(true);
  const [activeTab, setActiveTab] = useState<TabKey>(() => readTabFromHash());
  const [settingsSubTab, setSettingsSubTab] = useState<SettingsSubTab>("hosts");
  const [mobileMoreOpen, setMobileMoreOpen] = useState(false);
  const [hosts, setHosts] = useState<Host[]>([]);
  const { selectedHostId, setSelectedHostId } = useSelectedHost(hosts);
  const [commands, setCommands] = useState<QuickCommand[]>([]);
  const [workspaceError, setWorkspaceError] = useState<string | null>(null);
  const [terminalRequest, setTerminalRequest] = useState<TerminalOpenRequest | null>(null);
  const terminalSeqRef = useRef(0);
  const [fileRequest, setFileRequest] = useState<FileOpenRequest | null>(null);
  const fileSeqRef = useRef(0);
  const [visitedTabs, setVisitedTabs] = useState<{ files: boolean; terminal: boolean }>(() => {
    const initial = readTabFromHash();
    return {
      files: initial === "files",
      terminal: initial === "terminal",
    };
  });
  const [mobileHeaderSlot, setMobileHeaderSlot] = useState<HTMLDivElement | null>(null);
  const mobileSheetRef = useRef<HTMLDivElement | null>(null);

  const resetSessionState = useCallback(() => {
    setUser(null);
    setHosts([]);
    setCommands([]);
    setWorkspaceError(null);
    setTerminalRequest(null);
    setFileRequest(null);
    setActiveTab("dashboard");
    setMobileMoreOpen(false);
    setVisitedTabs({ files: false, terminal: false });
  }, []);

  const loadWorkspaceData = useCallback(async () => {
    setWorkspaceError(null);
    const [h, c] = await Promise.all([apiListHosts(), apiListCommands()]);
    setHosts(h);
    setCommands(c);
  }, []);

  useEffect(() => {
    setUnauthorizedHandler(resetSessionState);
    return () => setUnauthorizedHandler(null);
  }, [resetSessionState]);

  useEffect(() => {
    if (!mobileMoreOpen) return;
    const previouslyFocused = document.activeElement as HTMLElement | null;
    const rafId = window.requestAnimationFrame(() => {
      mobileSheetRef.current?.focus();
    });
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setMobileMoreOpen(false);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.cancelAnimationFrame(rafId);
      window.removeEventListener("keydown", onKeyDown);
      if (previouslyFocused && document.contains(previouslyFocused)) {
        previouslyFocused.focus();
      }
    };
  }, [mobileMoreOpen]);

  useEffect(() => {
    apiMe()
      .then(async (u) => {
        setUser(u);
        try {
          await loadWorkspaceData();
        } catch (err) {
          setWorkspaceError(err instanceof Error ? err.message : "Failed to load workspace data");
        }
      })
      .catch(() => {
        setUser(null);
      })
      .finally(() => setCheckingAuth(false));
  }, [loadWorkspaceData]);

  async function handleLoginSuccess(u: AuthUser) {
    setUser(u);
    try {
      await loadWorkspaceData();
    } catch (err) {
      setWorkspaceError(err instanceof Error ? err.message : "Failed to load workspace data");
    }
  }

  async function handleLogout() {
    try {
      await apiLogout();
    } catch {
      // Ignore logout errors so client session state always resets cleanly
    } finally {
      resetSessionState();
    }
  }

  const navigateToTab = useCallback((tab: TabKey) => {
    setActiveTab(tab);
    setMobileMoreOpen(false);
    if (tab === "files") {
      setVisitedTabs((prev) => (prev.files ? prev : { ...prev, files: true }));
    } else if (tab === "terminal") {
      setVisitedTabs((prev) => (prev.terminal ? prev : { ...prev, terminal: true }));
    }
    if (typeof window !== "undefined") {
      const targetHash = `#${tab}`;
      if (window.location.hash !== targetHash) {
        window.history.pushState(null, "", targetHash);
      }
    }
  }, []);

  useEffect(() => {
    const onHashChange = () => {
      const next = readTabFromHash();
      setActiveTab(next);
      setMobileMoreOpen(false);
      if (next === "files") {
        setVisitedTabs((prev) => (prev.files ? prev : { ...prev, files: true }));
      } else if (next === "terminal") {
        setVisitedTabs((prev) => (prev.terminal ? prev : { ...prev, terminal: true }));
      }
    };
    window.addEventListener("hashchange", onHashChange);
    return () => window.removeEventListener("hashchange", onHashChange);
  }, []);

  const handleOpenHostTab = useCallback(
    (hostId: number, tab: "docker" | "proxmox" | "files" | "gpio") => {
      setSelectedHostId(hostId);
      navigateToTab(tab);
    },
    [navigateToTab, setSelectedHostId]
  );

  const goToSettingsHosts = useCallback(() => {
    setSettingsSubTab("hosts");
    navigateToTab("settings");
  }, [navigateToTab]);

  const handleOpenTerminal = useCallback(
    (hostId: number, cwd?: string, initialCommand?: string, titleSuffix?: string) => {
      terminalSeqRef.current += 1;
      setSelectedHostId(hostId);
      setTerminalRequest({
        hostId,
        cwd,
        initialCommand,
        titleSuffix,
        seq: terminalSeqRef.current,
      });
      setVisitedTabs((prev) => (prev.terminal ? prev : { ...prev, terminal: true }));
      setMobileMoreOpen(false);
      setActiveTab("terminal");
    },
    [setSelectedHostId]
  );

  const handleConsumeOpenRequest = useCallback(() => {
    setTerminalRequest(null);
  }, []);

  const handleOpenFile = useCallback(
    (hostId: number, path: string) => {
      fileSeqRef.current += 1;
      setSelectedHostId(hostId);
      setFileRequest({ hostId, path, seq: fileSeqRef.current });
      setVisitedTabs((prev) => (prev.files ? prev : { ...prev, files: true }));
      setMobileMoreOpen(false);
      setActiveTab("files");
    },
    [setSelectedHostId]
  );

  const handleConsumeFileRequest = useCallback(() => {
    setFileRequest(null);
  }, []);

  if (checkingAuth) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-slate-200 dark:bg-slate-950 text-sm text-slate-600 dark:text-slate-400">
        Loading LabOps...
      </div>
    );
  }

  if (!user) {
    return <LoginView onSuccess={(u) => void handleLoginSuccess(u)} />;
  }

  const navItems: Array<{ key: TabKey; label: string; icon: ComponentType<LabIconProps> }> = [
    { key: "dashboard", label: "Nodes", icon: NodesIcon },
    { key: "files", label: "Files", icon: FilesIcon },
    { key: "docker", label: "Docker", icon: DockerIcon },
    { key: "proxmox", label: "Proxmox", icon: ProxmoxIcon },
    { key: "terminal", label: "Terminal", icon: TerminalIcon },
    { key: "gpio", label: "GPIO", icon: GpioIcon },
    { key: "system", label: "System", icon: SystemIcon },
    { key: "settings", label: "Settings", icon: SettingsIcon },
  ];

  const mobilePrimaryItems = navItems.filter((item) => MOBILE_PRIMARY_TABS.has(item.key));
  const mobileMoreItems = navItems.filter((item) => !MOBILE_PRIMARY_TABS.has(item.key));
  const isMoreActive = mobileMoreOpen || !MOBILE_PRIMARY_TABS.has(activeTab);

  const isFullHeightTab = activeTab === "files" || activeTab === "terminal";

  return (
    <div className="h-[100dvh] w-full overflow-hidden bg-slate-200 dark:bg-slate-950 text-slate-900 dark:text-slate-100 flex flex-col md:flex-row">
      <LabIconDefs />
      {/* Desktop Sidebar */}
      <aside className="hidden md:flex md:w-56 md:flex-col shrink-0 overflow-y-auto border-r border-slate-300/90 dark:border-slate-800 bg-slate-100 dark:bg-slate-900 p-4 justify-between">
        <div>
          <div className="flex items-center gap-2.5 px-2 pb-6">
            <img
              src="/logo.png"
              alt="LabOps"
              className="h-7 w-7 rounded-lg ring-1 ring-slate-300 dark:ring-slate-700/70"
            />
            <span className="text-lg font-bold tracking-tight text-slate-900 dark:text-white">
              LabOps
            </span>
          </div>

          <nav aria-label="Main navigation" className="space-y-1">
            {navItems.map((item) => {
              const Icon = item.icon;
              const isActive = activeTab === item.key;
              return (
                <button
                  type="button"
                  key={item.key}
                  onClick={() => navigateToTab(item.key)}
                  aria-current={isActive ? "page" : undefined}
                  className={`w-full flex items-center gap-2.5 rounded-xl px-3 py-2 text-sm font-medium transition ${
                    isActive
                      ? "bg-cyan-600/15 dark:bg-cyan-500/10 text-cyan-950 dark:text-white ring-1 ring-cyan-600/35 dark:ring-cyan-400/30"
                      : "text-slate-600 dark:text-slate-400 hover:bg-slate-200/80 dark:hover:bg-slate-800 hover:text-slate-900 dark:hover:text-slate-100"
                  }`}
                >
                  <Icon className="h-4 w-4 shrink-0" active={isActive} />
                  {item.label}
                </button>
              );
            })}
          </nav>
        </div>

        <button
          type="button"
          onClick={() => void handleLogout()}
          className="flex items-center gap-2 rounded-xl px-3 py-2 text-xs font-medium text-slate-600 dark:text-slate-400 hover:bg-slate-200/80 dark:hover:bg-slate-800 hover:text-slate-900 dark:hover:text-white transition"
        >
          <FluentDebugDisconnect className="h-4 w-4" aria-hidden="true" />
          Sign out ({user.username})
        </button>
      </aside>

      {/* Mobile Top Header */}
      <header
        className="shrink-0 flex md:hidden items-center gap-2 border-b border-slate-300/90 dark:border-slate-800 bg-slate-100 dark:bg-slate-900 px-3 py-2"
        style={{ paddingTop: "calc(env(safe-area-inset-top, 0px) + 0.5rem)" }}
      >
        <div className="flex items-center gap-1.5 shrink-0">
          <img
            src="/logo.png"
            alt="LabOps"
            className="h-6 w-6 rounded-md ring-1 ring-slate-200 dark:ring-slate-700/70"
          />
          <span
            className={`font-bold text-slate-900 dark:text-white ${
              activeTab === "terminal" ? "text-sm" : "text-base"
            }`}
          >
            LabOps
          </span>
        </div>

        {/* Portal target for mobile terminal tabs */}
        <div
          ref={setMobileHeaderSlot}
          className="flex-1 min-w-0 flex items-center overflow-x-auto no-scrollbar"
        />

        <button
          type="button"
          onClick={() => void handleLogout()}
          title="Sign out"
          aria-label="Sign out"
          className="shrink-0 inline-flex items-center gap-1 rounded-lg px-2 py-1 text-xs text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white"
        >
          <FluentDebugDisconnect className="h-3.5 w-3.5" aria-hidden="true" />
          <span className={activeTab === "terminal" ? "hidden min-[400px]:inline" : ""}>Exit</span>
        </button>
      </header>

      {/* Main Content */}
      <main
        className={
          isFullHeightTab
            ? "flex-1 min-h-0 min-w-0 flex flex-col overflow-hidden p-2 md:p-4"
            : "flex-1 min-h-0 min-w-0 overflow-y-auto overscroll-contain p-3 pb-6 md:p-6"
        }
      >
        {workspaceError && (
          <div className="mb-3 shrink-0 flex items-center justify-between gap-2 rounded-xl border border-rose-300 dark:border-rose-900/50 bg-rose-50 dark:bg-rose-950/50 px-3 py-2 text-xs text-rose-700 dark:text-rose-300">
            <span>{workspaceError}</span>
            <button
              type="button"
              onClick={() =>
                void loadWorkspaceData().catch((err) =>
                  setWorkspaceError(
                    err instanceof Error ? err.message : "Failed to load workspace data"
                  )
                )
              }
              className="rounded-lg border border-rose-300 dark:border-rose-700/60 px-2 py-1 text-[11px] font-medium hover:bg-rose-100 dark:hover:bg-rose-900/50"
            >
              Retry
            </button>
          </div>
        )}
        {activeTab === "dashboard" && (
          <DashboardView
            hosts={hosts}
            onOpenTerminal={handleOpenTerminal}
            onOpenHostTab={handleOpenHostTab}
            onGoToSettings={goToSettingsHosts}
          />
        )}
        {visitedTabs.files && (
          <div className={activeTab === "files" ? "flex-1 min-h-0 flex flex-col" : "hidden"}>
            <Suspense fallback={<TabFallback />}>
              <FilesView
                hosts={hosts}
                selectedHostId={selectedHostId}
                onSelectHostId={setSelectedHostId}
                onOpenTerminal={handleOpenTerminal}
                openRequest={fileRequest}
                onConsumeOpenRequest={handleConsumeFileRequest}
              />
            </Suspense>
          </div>
        )}
        {activeTab === "docker" && (
          <Suspense fallback={<TabFallback />}>
            <DockerView
              hosts={hosts}
              selectedHostId={selectedHostId}
              onSelectHostId={setSelectedHostId}
              onGoToSettings={goToSettingsHosts}
              onOpenFile={handleOpenFile}
            />
          </Suspense>
        )}
        {activeTab === "proxmox" && (
          <Suspense fallback={<TabFallback />}>
            <ProxmoxView
              hosts={hosts}
              selectedHostId={selectedHostId}
              onSelectHostId={setSelectedHostId}
              onGoToSettings={goToSettingsHosts}
            />
          </Suspense>
        )}
        {visitedTabs.terminal && (
          <div className={activeTab === "terminal" ? "flex-1 min-h-0 flex flex-col" : "hidden"}>
            <Suspense fallback={<TabFallback />}>
              <TerminalView
                hosts={hosts}
                commands={commands}
                selectedHostId={selectedHostId}
                onSelectHostId={setSelectedHostId}
                isVisible={activeTab === "terminal"}
                openRequest={terminalRequest}
                onConsumeOpenRequest={handleConsumeOpenRequest}
                mobileHeaderSlot={mobileHeaderSlot}
              />
            </Suspense>
          </div>
        )}
        {activeTab === "gpio" && (
          <Suspense fallback={<TabFallback />}>
            <GpioView
              hosts={hosts}
              selectedHostId={selectedHostId}
              onSelectHostId={setSelectedHostId}
              onGoToSettings={goToSettingsHosts}
            />
          </Suspense>
        )}
        {activeTab === "system" && (
          <Suspense fallback={<TabFallback />}>
            <SystemView
              hosts={hosts}
              selectedHostId={selectedHostId}
              onSelectHostId={setSelectedHostId}
              onOpenTerminal={handleOpenTerminal}
            />
          </Suspense>
        )}
        {activeTab === "settings" && (
          <Suspense fallback={<TabFallback />}>
            <SettingsView
              hosts={hosts}
              commands={commands}
              initialSubTab={settingsSubTab}
              onReload={loadWorkspaceData}
            />
          </Suspense>
        )}
      </main>

      {/* Mobile "More" Bottom Sheet (GPIO, System, Settings, future Proxmox) */}
      {mobileMoreOpen && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="More tools"
          className="fixed inset-0 z-30 md:hidden flex flex-col justify-end bg-slate-950/50 dark:bg-black/65 backdrop-blur-[2px]"
          onClick={() => setMobileMoreOpen(false)}
        >
          <div
            ref={mobileSheetRef}
            tabIndex={-1}
            onClick={(e) => e.stopPropagation()}
            className="rounded-t-3xl border-t border-slate-300 dark:border-slate-800 bg-slate-100 dark:bg-slate-900 px-4 pt-3 shadow-2xl outline-none"
            style={{ paddingBottom: "calc(env(safe-area-inset-bottom, 0px) + 1.25rem)" }}
          >
            <div className="mx-auto mb-3 h-1 w-10 rounded-full bg-slate-400/70 dark:bg-slate-700" />
            <div className="flex items-center justify-between mb-3 px-1">
              <span className="text-xs font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">
                More Tools
              </span>
              <button
                type="button"
                onClick={() => setMobileMoreOpen(false)}
                aria-label="Close menu"
                className="rounded-lg p-1 text-slate-500 hover:bg-slate-200 dark:text-slate-400 dark:hover:bg-slate-800"
              >
                <FluentCancel className="h-4 w-4" aria-hidden="true" />
              </button>
            </div>
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5">
              {mobileMoreItems.map((item) => {
                const Icon = item.icon;
                const isActive = activeTab === item.key;
                return (
                  <button
                    type="button"
                    key={item.key}
                    onClick={() => navigateToTab(item.key)}
                    className={`flex flex-col items-center justify-center gap-1.5 rounded-2xl border py-3.5 px-2 text-xs font-medium transition ${
                      isActive
                        ? "border-cyan-600/40 bg-cyan-600/15 dark:bg-cyan-500/10 text-cyan-950 dark:text-cyan-200"
                        : "border-slate-300/80 dark:border-slate-800 bg-slate-200/70 dark:bg-slate-950 text-slate-700 dark:text-slate-300 active:bg-slate-300/70 dark:active:bg-slate-800"
                    }`}
                  >
                    <Icon className="h-5 w-5" active={isActive} />
                    <span>{item.label}</span>
                  </button>
                );
              })}
            </div>
          </div>
        </div>
      )}

      {/* Mobile Bottom Nav (5 clean slots with Pixel rounded-corner & gesture-bar inset) */}
      <nav
        aria-label="Mobile navigation"
        className="shrink-0 z-20 flex md:hidden items-center justify-between gap-1 border-t border-slate-300/90 dark:border-slate-800 bg-slate-100/95 dark:bg-slate-900/95 backdrop-blur px-4 pt-1.5"
        style={{ paddingBottom: "calc(env(safe-area-inset-bottom, 0px) + 0.9rem)" }}
      >
        {mobilePrimaryItems.map((item) => {
          const Icon = item.icon;
          const isActive = activeTab === item.key && !mobileMoreOpen;
          return (
            <button
              type="button"
              key={item.key}
              onClick={() => navigateToTab(item.key)}
              aria-current={isActive ? "page" : undefined}
              className={`flex-1 min-w-0 flex flex-col items-center justify-center gap-0.5 rounded-xl py-1.5 px-1 text-[11px] leading-tight font-medium transition ${
                isActive
                  ? "text-cyan-800 dark:text-cyan-300 bg-cyan-500/15 dark:bg-cyan-500/10"
                  : "text-slate-500 dark:text-slate-400"
              }`}
            >
              <Icon className="h-4 w-4 shrink-0" active={isActive} />
              <span className="truncate max-w-full">{item.label}</span>
            </button>
          );
        })}

        <button
          type="button"
          onClick={() => setMobileMoreOpen((open) => !open)}
          aria-expanded={mobileMoreOpen}
          className={`flex-1 min-w-0 flex flex-col items-center justify-center gap-0.5 rounded-xl py-1.5 px-1 text-[11px] leading-tight font-medium transition ${
            isMoreActive
              ? "text-cyan-800 dark:text-cyan-300 bg-cyan-500/15 dark:bg-cyan-500/10"
              : "text-slate-500 dark:text-slate-400"
          }`}
        >
          <MoreIcon className="h-4 w-4 shrink-0" active={isMoreActive} />
          <span className="truncate max-w-full">More</span>
        </button>
      </nav>
    </div>
  );
}
