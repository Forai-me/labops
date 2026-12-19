import {
  ChangeEvent,
  KeyboardEvent as ReactKeyboardEvent,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import CodeMirror from "@uiw/react-codemirror";
import { Prec } from "@codemirror/state";
import { EditorView, keymap } from "@codemirror/view";
import {
  FluentCancel,
  FluentDebugRestart,
  FluentLock,
  FluentNewFolder,
  FluentSave,
  FluentSync,
  FluentTerminal,
  FluentTrash,
  FluentWarning,
} from "@react-symbols/icons/fluent";
import {
  ArrowLeft,
  ArrowUp,
  Bookmark,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Download,
  Eye,
  FilePlus,
  History,
  Home,
  Loader2,
  Pencil,
  Upload,
  WrapText,
} from "lucide-react";
import {
  apiCreateBookmark,
  apiCreateDir,
  apiCreateFile,
  apiDeleteBookmark,
  apiDeleteFile,
  apiGetHomeDir,
  apiListBackups,
  apiListBookmarks,
  apiListFiles,
  apiPreviewBackupDiff,
  apiPreviewDiff,
  apiReadFile,
  apiRenamePath,
  apiRollbackBackup,
  apiUploadFile,
  apiValidateConfig,
  apiWriteFile,
  isAbortError,
} from "../api";
import { useTheme } from "../hooks/useTheme";
import type { DiffResponse, FileBackup, FileBookmark, FileEntry, Host } from "../types";
import {
  getLanguageExtensions,
  getLanguageLabel,
  labopsDarkTheme,
  labopsLightTheme,
} from "../utils/editorConfig";
import { formatUtcToLocal } from "../utils/time";
import { FilesIcon, SftpItemIcon } from "./LabIcons";
import { ConfirmDialog, Modal } from "./Modal";

export interface FileOpenRequest {
  hostId: number;
  path: string;
  seq: number;
}

interface FilesViewProps {
  hosts: Host[];
  selectedHostId: number;
  onSelectHostId: (hostId: number) => void;
  onOpenTerminal: (hostId: number, cwd?: string) => void;
  openRequest?: FileOpenRequest | null;
  onConsumeOpenRequest?: () => void;
}

interface EditorTab {
  id: string;
  hostId: number;
  hostName: string;
  path: string;
  name: string;
  originalContent: string;
  content: string;
  protectedReason: string | null;
  isReadOnly: boolean;
  readonlyReason: string | null;
}

interface DiffModalState {
  tabId: string;
  hostId: number;
  contentSnapshot: string;
  diff: DiffResponse;
}

function makeTabId(hostId: number, path: string): string {
  return `${hostId}:${path}`;
}

function getBaseName(path: string): string {
  if (path === "/") return "/";
  const trimmed = path.endsWith("/") && path.length > 1 ? path.slice(0, -1) : path;
  const idx = trimmed.lastIndexOf("/");
  return idx >= 0 ? trimmed.slice(idx + 1) || "/" : trimmed;
}

function parentDir(path: string): string {
  if (path === "/" || !path) return "/";
  const trimmed = path.endsWith("/") && path.length > 1 ? path.slice(0, -1) : path;
  const idx = trimmed.lastIndexOf("/");
  return idx <= 0 ? "/" : trimmed.slice(0, idx);
}

function normalizePathInput(raw: string): string {
  const trimmed = raw.trim().replace(/\\/g, "/");
  if (!trimmed) return "/";
  const withSlash = trimmed.startsWith("/") ? trimmed : `/${trimmed}`;
  const collapsed = withSlash.replace(/\/{2,}/g, "/");
  if (/^\/[A-Za-z]:\/?$/.test(collapsed)) {
    return `${collapsed.slice(0, 2).toUpperCase()}:/`;
  }
  if (collapsed.length > 1 && collapsed.endsWith("/")) {
    return collapsed.replace(/\/+$/, "") || "/";
  }
  return collapsed;
}

function isItemReadOnly(item: { readonly?: boolean; writable?: boolean }): boolean {
  return item.readonly === true || item.writable === false;
}

function isTabDirty(tab: EditorTab): boolean {
  return tab.content !== tab.originalContent;
}

export function FilesView({
  hosts,
  selectedHostId,
  onSelectHostId,
  onOpenTerminal,
  openRequest,
  onConsumeOpenRequest,
}: FilesViewProps) {
  const { resolvedTheme } = useTheme();
  const hostId = selectedHostId;

  // Explorer tree state
  const [rootPath, setRootPath] = useState<string>("/");
  const [selectedDirPath, setSelectedDirPath] = useState<string>("/");
  const [pathInput, setPathInput] = useState<string>("/");
  const [dirCache, setDirCache] = useState<Record<string, FileEntry[]>>({});
  const [expandedDirs, setExpandedDirs] = useState<Record<string, boolean>>({});
  const [loadingDirs, setLoadingDirs] = useState<Record<string, boolean>>({});
  const [homeLoading, setHomeLoading] = useState(false);
  const [dirError, setDirError] = useState<string | null>(null);

  // Multi-tab editor state
  const [tabs, setTabs] = useState<EditorTab[]>([]);
  const [activeTabId, setActiveTabId] = useState<string | null>(null);
  const [mobileShowEditor, setMobileShowEditor] = useState(false);
  const [lineWrap, setLineWrap] = useState<boolean>(() =>
    typeof window !== "undefined" ? window.innerWidth < 768 : true
  );
  const [loadingFilePath, setLoadingFilePath] = useState<string | null>(null);
  const [fileError, setFileError] = useState<string | null>(null);
  const [saveMessage, setSaveMessage] = useState<string | null>(null);

  // Diff & save modal state
  const [diffModal, setDiffModal] = useState<DiffModalState | null>(null);
  const [confirmProtected, setConfirmProtected] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);

  // Backups modal state
  const [backupsOpen, setBackupsOpen] = useState(false);
  const [backups, setBackups] = useState<FileBackup[]>([]);
  const [loadingBackups, setLoadingBackups] = useState(false);
  const [rollingBackId, setRollingBackId] = useState<number | null>(null);
  const [confirmProtectedRollback, setConfirmProtectedRollback] = useState(false);
  const [backupError, setBackupError] = useState<string | null>(null);
  const [backupDiffPreview, setBackupDiffPreview] = useState<{
    backupId: number;
    diff: DiffResponse;
  } | null>(null);
  const [loadingBackupDiffId, setLoadingBackupDiffId] = useState<number | null>(null);

  // Bookmarks & modal dialogs (replacing native prompt/confirm)
  const [bookmarks, setBookmarks] = useState<FileBookmark[]>([]);
  const [pathModal, setPathModal] = useState<{
    mode: "mkdir" | "newfile" | "rename";
    baseDir: string;
    oldPath?: string;
    value: string;
    busy?: boolean;
    error?: string | null;
  } | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<FileEntry | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [closeDirtyTabTarget, setCloseDirtyTabTarget] = useState<EditorTab | null>(null);

  // Refs for cancellation & stable shortcuts
  const uploadInputRef = useRef<HTMLInputElement | null>(null);
  const hostEpochRef = useRef<number>(0);
  const dirAbortMapRef = useRef<Map<string, AbortController>>(new Map());
  const homeAbortRef = useRef<AbortController | null>(null);
  const fileAbortRef = useRef<AbortController | null>(null);
  const backupsAbortRef = useRef<AbortController | null>(null);
  const saveShortcutRef = useRef<() => void>(() => {});
  const lastOpenSeqRef = useRef<number>(0);

  const activeTab = useMemo(
    () => tabs.find((t) => t.id === activeTabId) ?? null,
    [tabs, activeTabId]
  );

  const activeTabDirty = activeTab ? isTabDirty(activeTab) : false;
  const hasAnyDirty = useMemo(() => tabs.some(isTabDirty), [tabs]);
  const hasMultipleHostsInTabs = useMemo(() => {
    const ids = new Set(tabs.map((t) => t.hostId));
    return ids.size > 1;
  }, [tabs]);

  const abortAllTreeRequests = useCallback(() => {
    dirAbortMapRef.current.forEach((ctrl) => ctrl.abort());
    dirAbortMapRef.current.clear();
    homeAbortRef.current?.abort();
    homeAbortRef.current = null;
  }, []);

  // Remove tabs if their host was deleted
  useEffect(() => {
    if (hosts.length === 0) {
      setTabs([]);
      setActiveTabId(null);
      return;
    }
    const validIds = new Set(hosts.map((h) => h.id));
    setTabs((prev) => {
      const filtered = prev.filter((t) => validIds.has(t.hostId));
      if (filtered.length === prev.length) return prev;
      return filtered;
    });
  }, [hosts]);

  // Keep activeTabId pointing to an existing tab
  useEffect(() => {
    if (activeTabId && !tabs.some((t) => t.id === activeTabId)) {
      const next = tabs[tabs.length - 1]?.id ?? null;
      setActiveTabId(next);
      if (!next) setMobileShowEditor(false);
    }
  }, [tabs, activeTabId]);

  // Warn before unloading browser tab when any editor tab has unsaved edits
  useEffect(() => {
    if (!hasAnyDirty) return;
    const handleBeforeUnload = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = "";
    };
    window.addEventListener("beforeunload", handleBeforeUnload);
    return () => window.removeEventListener("beforeunload", handleBeforeUnload);
  }, [hasAnyDirty]);

  // Cleanup all pending requests on unmount
  useEffect(() => {
    return () => {
      abortAllTreeRequests();
      fileAbortRef.current?.abort();
      backupsAbortRef.current?.abort();
    };
  }, [abortAllTreeRequests]);

  const fetchDirectory = useCallback(
    async (targetPath: string, opts?: { setAsRoot?: boolean }): Promise<boolean> => {
      if (!hostId) return false;
      const norm = normalizePathInput(targetPath);
      const epoch = hostEpochRef.current;

      dirAbortMapRef.current.get(norm)?.abort();
      const controller = new AbortController();
      dirAbortMapRef.current.set(norm, controller);

      setLoadingDirs((prev) => ({ ...prev, [norm]: true }));
      setDirError(null);

      try {
        const list = await apiListFiles(hostId, norm, controller.signal);
        if (controller.signal.aborted || hostEpochRef.current !== epoch) return false;
        setDirCache((prev) => ({ ...prev, [norm]: list }));
        if (opts?.setAsRoot) {
          setRootPath(norm);
          setSelectedDirPath(norm);
          setPathInput(norm);
          setExpandedDirs({});
          try {
            window.localStorage.setItem(`labops.lastDir.${hostId}`, norm);
          } catch {
            // ignore storage errors
          }
        }
        return true;
      } catch (err) {
        if (isAbortError(err) || controller.signal.aborted || hostEpochRef.current !== epoch) {
          return false;
        }
        setDirError(err instanceof Error ? err.message : `Failed to list ${norm}`);
        return false;
      } finally {
        if (dirAbortMapRef.current.get(norm) === controller) {
          dirAbortMapRef.current.delete(norm);
        }
        if (hostEpochRef.current === epoch) {
          setLoadingDirs((prev) => {
            if (!prev[norm]) return prev;
            const next = { ...prev };
            delete next[norm];
            return next;
          });
        }
      }
    },
    [hostId]
  );

  // Reset tree state when selected host changes: open last visited dir or home (~), and load bookmarks
  useEffect(() => {
    hostEpochRef.current += 1;
    const epoch = hostEpochRef.current;
    abortAllTreeRequests();
    setDirCache({});
    setExpandedDirs({});
    setLoadingDirs({});
    setHomeLoading(false);
    setDirError(null);
    setBookmarks([]);

    if (!hostId) {
      setRootPath("/");
      setSelectedDirPath("/");
      setPathInput("/");
      return;
    }

    const bmController = new AbortController();
    apiListBookmarks(hostId, bmController.signal)
      .then((list) => {
        if (!bmController.signal.aborted && hostEpochRef.current === epoch) {
          setBookmarks(list);
        }
      })
      .catch(() => {
        // Ignore bookmark load errors
      });

    let remembered = "";
    try {
      remembered = window.localStorage.getItem(`labops.lastDir.${hostId}`) || "";
    } catch {
      remembered = "";
    }

    if (remembered) {
      setRootPath(remembered);
      setSelectedDirPath(remembered);
      setPathInput(remembered);
      void fetchDirectory(remembered, { setAsRoot: true }).then((ok) => {
        if (!ok && hostEpochRef.current === epoch) {
          void fetchDirectory("/", { setAsRoot: true });
        }
      });
    } else {
      const homeCtrl = new AbortController();
      homeAbortRef.current = homeCtrl;
      setHomeLoading(true);
      apiGetHomeDir(hostId, homeCtrl.signal)
        .then((res) => {
          if (homeCtrl.signal.aborted || hostEpochRef.current !== epoch) return;
          void fetchDirectory(res.path || "/", { setAsRoot: true });
        })
        .catch(() => {
          if (homeCtrl.signal.aborted || hostEpochRef.current !== epoch) return;
          void fetchDirectory("/", { setAsRoot: true });
        })
        .finally(() => {
          if (homeAbortRef.current === homeCtrl) {
            homeAbortRef.current = null;
            setHomeLoading(false);
          }
        });
    }

    return () => {
      bmController.abort();
    };
  }, [hostId, abortAllTreeRequests, fetchDirectory]);

  const navigateToRoot = useCallback(
    async (targetPath: string) => {
      const norm = normalizePathInput(targetPath);
      abortAllTreeRequests();
      setLoadingDirs({});
      await fetchDirectory(norm, { setAsRoot: true });
    },
    [abortAllTreeRequests, fetchDirectory]
  );

  const handleGoHome = useCallback(async () => {
    if (!hostId) return;
    const epoch = hostEpochRef.current;
    homeAbortRef.current?.abort();
    const controller = new AbortController();
    homeAbortRef.current = controller;
    setHomeLoading(true);
    setDirError(null);
    try {
      const res = await apiGetHomeDir(hostId, controller.signal);
      if (controller.signal.aborted || hostEpochRef.current !== epoch) return;
      await navigateToRoot(res.path);
    } catch (err) {
      if (isAbortError(err) || controller.signal.aborted || hostEpochRef.current !== epoch) return;
      setDirError(err instanceof Error ? err.message : "Failed to resolve home directory");
    } finally {
      if (homeAbortRef.current === controller) {
        homeAbortRef.current = null;
        setHomeLoading(false);
      }
    }
  }, [hostId, navigateToRoot]);

  const handleRefreshTree = useCallback(async () => {
    if (!hostId) return;
    const pathsToRefresh = [
      rootPath,
      ...Object.keys(expandedDirs).filter((p) => expandedDirs[p] && p !== rootPath),
    ];
    await Promise.all(pathsToRefresh.map((p) => fetchDirectory(p)));
  }, [hostId, rootPath, expandedDirs, fetchDirectory]);

  const toggleDirectory = useCallback(
    async (entry: FileEntry) => {
      setSelectedDirPath(entry.path);
      setPathInput(entry.path);

      const currentlyExpanded = Boolean(expandedDirs[entry.path]);
      if (currentlyExpanded) {
        setExpandedDirs((prev) => ({ ...prev, [entry.path]: false }));
        return;
      }

      setExpandedDirs((prev) => ({ ...prev, [entry.path]: true }));
      if (!dirCache[entry.path]) {
        const ok = await fetchDirectory(entry.path);
        if (!ok) {
          setExpandedDirs((prev) => ({ ...prev, [entry.path]: false }));
        }
      }
    },
    [expandedDirs, dirCache, fetchDirectory]
  );

  const openFileTab = useCallback(
    async (entry: FileEntry) => {
      if (!hostId) return;
      const tabId = makeTabId(hostId, entry.path);
      const existing = tabs.find((t) => t.id === tabId);
      if (existing) {
        setActiveTabId(existing.id);
        setMobileShowEditor(true);
        setFileError(null);
        setSaveMessage(null);
        return;
      }

      fileAbortRef.current?.abort();
      const controller = new AbortController();
      fileAbortRef.current = controller;

      setLoadingFilePath(entry.path);
      setMobileShowEditor(true);
      setFileError(null);
      setSaveMessage(null);
      setBackupsOpen(false);

      const currentHostName =
        hosts.find((h) => h.id === hostId)?.name ?? `host-${hostId}`;

      try {
        const data = await apiReadFile(hostId, entry.path, controller.signal);
        if (controller.signal.aborted) return;

        const ro =
          data.readonly !== undefined || data.writable !== undefined
            ? isItemReadOnly(data)
            : isItemReadOnly(entry);
        const roReason = data.readonly_reason ?? entry.readonly_reason ?? "Read-Only (root)";
        const resolvedId = makeTabId(hostId, data.path);

        const newTab: EditorTab = {
          id: resolvedId,
          hostId,
          hostName: currentHostName,
          path: data.path,
          name: getBaseName(data.path),
          originalContent: data.content,
          content: data.content,
          protectedReason: data.protected_reason,
          isReadOnly: ro,
          readonlyReason: ro ? roReason || "Read-Only (root)" : null,
        };

        setTabs((prev) => {
          if (prev.some((t) => t.id === resolvedId)) {
            return prev;
          }
          return [...prev, newTab];
        });
        setActiveTabId(resolvedId);
        setMobileShowEditor(true);
      } catch (err) {
        if (isAbortError(err) || controller.signal.aborted) return;
        setFileError(err instanceof Error ? err.message : "Failed to open file");
      } finally {
        if (fileAbortRef.current === controller) {
          fileAbortRef.current = null;
          setLoadingFilePath(null);
        }
      }
    },
    [hostId, hosts, tabs]
  );

  const removeTabNow = useCallback(
    (tab: EditorTab) => {
      setTabs((prev) => {
        const idx = prev.findIndex((t) => t.id === tab.id);
        const next = prev.filter((t) => t.id !== tab.id);
        if (activeTabId === tab.id) {
          const fallback = next[idx] ?? next[idx - 1] ?? null;
          setActiveTabId(fallback?.id ?? null);
          if (!fallback) setMobileShowEditor(false);
        }
        return next;
      });
      setFileError(null);
      setSaveMessage(null);
    },
    [activeTabId]
  );

  const closeTab = useCallback(
    (tab: EditorTab) => {
      if (isTabDirty(tab)) {
        setCloseDirtyTabTarget(tab);
        return;
      }
      removeTabNow(tab);
    },
    [removeTabNow]
  );

  // Open requested file when navigated from another view (e.g. Docker Compose Edit)
  useEffect(() => {
    if (!openRequest || openRequest.seq === lastOpenSeqRef.current) return;
    if (hostId !== openRequest.hostId) return;
    lastOpenSeqRef.current = openRequest.seq;
    const normPath = normalizePathInput(openRequest.path);
    const dir = parentDir(normPath);
    void navigateToRoot(dir);
    void openFileTab({
      name: getBaseName(normPath),
      path: normPath,
      is_dir: false,
      size: 0,
      mtime: 0,
      permissions: "",
    });
    onConsumeOpenRequest?.();
  }, [openRequest, hostId, navigateToRoot, openFileTab, onConsumeOpenRequest]);

  const updateActiveTabContent = useCallback(
    (val: string) => {
      if (!activeTabId) return;
      setTabs((prev) =>
        prev.map((tab) =>
          tab.id === activeTabId && !tab.isReadOnly ? { ...tab, content: val } : tab
        )
      );
    },
    [activeTabId]
  );

  function closeDiffModal() {
    if (saving) return;
    setDiffModal(null);
    setSaveError(null);
    setConfirmProtected(false);
  }

  const handleRequestSave = useCallback(async () => {
    if (!activeTab || activeTab.isReadOnly) return;
    if (!isTabDirty(activeTab)) {
      setSaveMessage("No unsaved changes.");
      return;
    }
    setFileError(null);
    setSaveMessage(null);
    setSaveError(null);
    try {
      const diff = await apiPreviewDiff(activeTab.hostId, activeTab.path, activeTab.content);
      setConfirmProtected(false);
      setDiffModal({
        tabId: activeTab.id,
        hostId: activeTab.hostId,
        contentSnapshot: activeTab.content,
        diff,
      });
    } catch (err) {
      setFileError(err instanceof Error ? err.message : "Failed to generate diff");
    }
  }, [activeTab]);

  // Keep Ctrl+S / Cmd+S handler ref always up to date without recreating CodeMirror extensions
  useEffect(() => {
    saveShortcutRef.current = () => {
      if (diffModal || backupsOpen) return;
      void handleRequestSave();
    };
  }, [handleRequestSave, diffModal, backupsOpen]);

  const editorExtensions = useMemo(() => {
    const langExts = activeTab ? getLanguageExtensions(activeTab.path) : [];
    const saveKeymap = Prec.highest(
      keymap.of([
        {
          key: "Mod-s",
          run: () => {
            saveShortcutRef.current();
            return true;
          },
        },
      ])
    );
    return [...langExts, ...(lineWrap ? [EditorView.lineWrapping] : []), saveKeymap];
  }, [activeTab?.path, lineWrap]);

  function handleContainerKeyDown(e: ReactKeyboardEvent<HTMLDivElement>) {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") {
      e.preventDefault();
      saveShortcutRef.current();
    }
  }

  async function handleConfirmSave() {
    if (!diffModal) return;
    setSaving(true);
    setSaveError(null);
    try {
      await apiWriteFile(
        diffModal.hostId,
        diffModal.diff.path,
        diffModal.contentSnapshot,
        confirmProtected
      );
      setTabs((prev) =>
        prev.map((tab) =>
          tab.id === diffModal.tabId
            ? { ...tab, originalContent: diffModal.contentSnapshot }
            : tab
        )
      );
      setSaveError(null);
      setDiffModal(null);
      setConfirmProtected(false);
      setSaveMessage("Saved with automatic backup.");
    } catch (err) {
      setSaveError(err instanceof Error ? err.message : "Failed to save file");
    } finally {
      setSaving(false);
    }
  }

  async function handleValidate() {
    if (!activeTab) return;
    setFileError(null);
    setSaveMessage(null);
    try {
      const res = await apiValidateConfig(activeTab.hostId, activeTab.path, activeTab.content);
      if (res.valid) {
        setSaveMessage(`[${res.validator}] ${res.message}`);
      } else {
        setFileError(`[${res.validator}] ${res.message}`);
      }
    } catch (err) {
      setFileError(err instanceof Error ? err.message : "Validation failed");
    }
  }

  async function handleLoadBackups() {
    if (!activeTab) return;
    backupsAbortRef.current?.abort();
    const controller = new AbortController();
    backupsAbortRef.current = controller;

    setLoadingBackups(true);
    setBackupError(null);
    setFileError(null);
    try {
      const list = await apiListBackups(activeTab.hostId, activeTab.path, controller.signal);
      if (controller.signal.aborted) return;
      setBackups(list);
      setConfirmProtectedRollback(false);
      setBackupDiffPreview(null);
      setBackupsOpen(true);
    } catch (err) {
      if (isAbortError(err) || controller.signal.aborted) return;
      const msg = err instanceof Error ? err.message : "Failed to load backups";
      if (backupsOpen) {
        setBackupError(msg);
      } else {
        setFileError(msg);
      }
    } finally {
      if (backupsAbortRef.current === controller) {
        backupsAbortRef.current = null;
        setLoadingBackups(false);
      }
    }
  }

  async function handleRollback(backupId: number) {
    if (!activeTab || activeTab.isReadOnly) return;
    setRollingBackId(backupId);
    setBackupError(null);
    try {
      const res = await apiRollbackBackup(
        activeTab.hostId,
        backupId,
        Boolean(activeTab.protectedReason && confirmProtectedRollback)
      );
      setTabs((prev) =>
        prev.map((tab) =>
          tab.id === activeTab.id
            ? { ...tab, originalContent: res.content, content: res.content }
            : tab
        )
      );
      setConfirmProtectedRollback(false);
      setSaveMessage("Restored from backup.");
      const list = await apiListBackups(activeTab.hostId, activeTab.path);
      setBackups(list);
    } catch (err) {
      setBackupError(err instanceof Error ? err.message : "Failed to restore backup");
    } finally {
      setRollingBackId(null);
    }
  }

  async function handlePreviewBackupDiff(backupId: number) {
    if (!activeTab) return;
    if (backupDiffPreview?.backupId === backupId) {
      setBackupDiffPreview(null);
      return;
    }
    setLoadingBackupDiffId(backupId);
    setBackupError(null);
    try {
      const diff = await apiPreviewBackupDiff(activeTab.hostId, backupId);
      setBackupDiffPreview({ backupId, diff });
    } catch (err) {
      setBackupError(err instanceof Error ? err.message : "Failed to load backup diff");
    } finally {
      setLoadingBackupDiffId(null);
    }
  }

  function openMkdirModal() {
    if (!hostId) return;
    const baseDir = selectedDirPath || rootPath;
    setPathModal({ mode: "mkdir", baseDir, value: "", error: null });
  }

  function openNewFileModal() {
    if (!hostId) return;
    const baseDir = selectedDirPath || rootPath;
    setPathModal({ mode: "newfile", baseDir, value: "", error: null });
  }

  function openRenameModal(entry: FileEntry) {
    if (!hostId || isItemReadOnly(entry)) return;
    setPathModal({
      mode: "rename",
      baseDir: parentDir(entry.path),
      oldPath: entry.path,
      value: entry.name,
      error: null,
    });
  }

  async function handleSubmitPathModal() {
    if (!pathModal || !hostId) return;
    const trimmed = pathModal.value.trim();
    if (!trimmed) return;
    setPathModal((prev) => (prev ? { ...prev, busy: true, error: null } : null));
    try {
      const target =
        trimmed.startsWith("/")
          ? normalizePathInput(trimmed)
          : pathModal.baseDir === "/"
            ? `/${trimmed}`
            : `${pathModal.baseDir}/${trimmed}`;

      if (pathModal.mode === "mkdir") {
        await apiCreateDir(hostId, target);
        if (pathModal.baseDir !== rootPath) {
          setExpandedDirs((prev) => ({ ...prev, [pathModal.baseDir]: true }));
        }
        await fetchDirectory(pathModal.baseDir);
        setPathModal(null);
      } else if (pathModal.mode === "newfile") {
        const res = await apiCreateFile(hostId, target, "");
        if (pathModal.baseDir !== rootPath) {
          setExpandedDirs((prev) => ({ ...prev, [pathModal.baseDir]: true }));
        }
        await fetchDirectory(pathModal.baseDir);
        setPathModal(null);
        await openFileTab({
          name: getBaseName(res.path),
          path: res.path,
          is_dir: false,
          size: 0,
          mtime: 0,
          permissions: "-rw-r--r--",
        });
      } else if (pathModal.mode === "rename" && pathModal.oldPath) {
        const res = await apiRenamePath(hostId, pathModal.oldPath, target);
        const oldTabId = makeTabId(hostId, pathModal.oldPath);
        const newTabId = makeTabId(hostId, res.new_path);
        setTabs((prev) =>
          prev.map((t) =>
            t.id === oldTabId
              ? { ...t, id: newTabId, path: res.new_path, name: getBaseName(res.new_path) }
              : t
          )
        );
        if (activeTabId === oldTabId) setActiveTabId(newTabId);
        await fetchDirectory(pathModal.baseDir);
        const destParent = parentDir(res.new_path);
        if (destParent !== pathModal.baseDir) {
          await fetchDirectory(destParent);
        }
        setPathModal(null);
      }
    } catch (err) {
      setPathModal((prev) =>
        prev
          ? {
              ...prev,
              busy: false,
              error: err instanceof Error ? err.message : "Operation failed",
            }
          : null
      );
    }
  }

  async function handleToggleBookmark() {
    if (!hostId) return;
    const current = normalizePathInput(rootPath);
    const existing = bookmarks.find((b) => b.path === current);
    setDirError(null);
    try {
      if (existing) {
        await apiDeleteBookmark(hostId, existing.id);
        setBookmarks((prev) => prev.filter((b) => b.id !== existing.id));
      } else {
        const created = await apiCreateBookmark(hostId, current);
        setBookmarks((prev) => [...prev, created].sort((a, b) => a.path.localeCompare(b.path)));
      }
    } catch (err) {
      setDirError(err instanceof Error ? err.message : "Failed to update bookmark");
    }
  }

  async function handleRemoveBookmark(bm: FileBookmark) {
    if (!hostId) return;
    try {
      await apiDeleteBookmark(hostId, bm.id);
      setBookmarks((prev) => prev.filter((b) => b.id !== bm.id));
    } catch (err) {
      setDirError(err instanceof Error ? err.message : "Failed to remove bookmark");
    }
  }

  async function executeDelete(entry: FileEntry) {
    if (!hostId || isItemReadOnly(entry)) return;
    setDeleting(true);
    setDirError(null);
    try {
      await apiDeleteFile(hostId, entry.path);
      const deletedTabId = makeTabId(hostId, entry.path);
      setTabs((prev) => prev.filter((t) => t.id !== deletedTabId));
      const parent = parentDir(entry.path);
      await fetchDirectory(parent);
      if (entry.is_dir) {
        setExpandedDirs((prev) => {
          if (!prev[entry.path]) return prev;
          const next = { ...prev };
          delete next[entry.path];
          return next;
        });
        setDirCache((prev) => {
          if (!prev[entry.path]) return prev;
          const next = { ...prev };
          delete next[entry.path];
          return next;
        });
        if (selectedDirPath === entry.path) {
          setSelectedDirPath(parent);
          setPathInput(parent);
        }
      }
      setDeleteTarget(null);
    } catch (err) {
      setDirError(err instanceof Error ? err.message : "Failed to delete");
      setDeleteTarget(null);
    } finally {
      setDeleting(false);
    }
  }

  async function handleUpload(e: ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    if (!file || !hostId) return;
    const targetDir = selectedDirPath || rootPath;
    setDirError(null);
    try {
      await apiUploadFile(hostId, targetDir, file);
      if (targetDir !== rootPath) {
        setExpandedDirs((prev) => ({ ...prev, [targetDir]: true }));
      }
      await fetchDirectory(targetDir);
    } catch (err) {
      setDirError(err instanceof Error ? err.message : "Upload failed");
    } finally {
      e.target.value = "";
    }
  }

  function renderTreeBranch(dirPath: string, depth: number) {
    const items = dirCache[dirPath] ?? [];
    const isLoadingBranch = Boolean(loadingDirs[dirPath]);

    if (items.length === 0 && !isLoadingBranch) {
      return (
        <div
          style={{ paddingLeft: `${depth * 14 + 24}px` }}
          className="py-1.5 pr-3 text-[11px] italic text-slate-500"
        >
          Empty folder
        </div>
      );
    }

    return items.map((entry) => {
      const entryRo = isItemReadOnly(entry);
      const isExpanded = Boolean(entry.is_dir && expandedDirs[entry.path]);
      const isDirLoading = Boolean(entry.is_dir && loadingDirs[entry.path]);
      const entryTabId = makeTabId(hostId, entry.path);
      const openTab = !entry.is_dir ? tabs.find((t) => t.id === entryTabId) : undefined;
      const isActiveFile = Boolean(!entry.is_dir && activeTabId === entryTabId);
      const isSelectedDir = Boolean(entry.is_dir && selectedDirPath === entry.path);

      return (
        <div key={entry.path}>
          <div
            style={{ paddingLeft: `${depth * 14 + 8}px` }}
            className={`group flex items-center justify-between pr-2.5 md:pr-2 py-2.5 md:py-1.5 text-sm md:text-xs border-b border-slate-100 dark:border-slate-900/70 cursor-pointer transition-colors ${
              isActiveFile
                ? "bg-cyan-500/15 text-cyan-800 dark:text-cyan-200"
                : isSelectedDir
                  ? "bg-slate-100 dark:bg-slate-900/90 text-slate-900 dark:text-white"
                  : "text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-900/70"
            }`}
            onClick={() => {
              if (entry.is_dir) {
                void toggleDirectory(entry);
              } else {
                void openFileTab(entry);
              }
            }}
            onDoubleClick={() => {
              if (entry.is_dir) {
                void navigateToRoot(entry.path);
              }
            }}
          >
            <div className="flex items-center gap-2 md:gap-1.5 min-w-0">
              {entry.is_dir ? (
                <span className="inline-flex h-5 w-5 md:h-4 md:w-4 items-center justify-center text-slate-500 shrink-0">
                  {isDirLoading ? (
                    <Loader2 className="h-4 w-4 md:h-3 md:w-3 animate-spin text-cyan-600 dark:text-cyan-400" />
                  ) : isExpanded ? (
                    <ChevronDown className="h-4 w-4 md:h-3.5 md:w-3.5 text-slate-500 dark:text-slate-400" />
                  ) : (
                    <ChevronRight className="h-4 w-4 md:h-3.5 md:w-3.5" />
                  )}
                </span>
              ) : (
                <span className="inline-block w-5 md:w-4 shrink-0" />
              )}

              <SftpItemIcon
                name={entry.name}
                isDir={entry.is_dir}
                isOpen={isExpanded}
                className="h-5 w-5 md:h-4 md:w-4 shrink-0"
              />
              <span className="truncate">{entry.name}</span>

              {openTab && isTabDirty(openTab) && (
                <span
                  title="Unsaved changes"
                  className="h-1.5 w-1.5 rounded-full bg-amber-500 dark:bg-amber-400 shrink-0"
                />
              )}

              {entryRo && (
                <span
                  title={entry.readonly_reason ?? "Read-Only (root)"}
                  className="rounded bg-amber-100 dark:bg-amber-500/15 border border-amber-300 dark:border-amber-500/30 px-1 py-0.2 text-[9px] font-medium text-amber-800 dark:text-amber-300 shrink-0"
                >
                  RO
                </span>
              )}
            </div>

            <div className="flex items-center gap-1 md:gap-0.5 shrink-0">
              {entry.is_dir ? (
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    onOpenTerminal(hostId, entry.path);
                  }}
                  title={`Open terminal in ${entry.path}`}
                  aria-label={`Open terminal in ${entry.path}`}
                  className="rounded p-2 md:p-1 text-slate-500 hover:text-cyan-700 dark:hover:text-cyan-300 md:opacity-0 md:group-hover:opacity-100 focus-visible:opacity-100"
                >
                  <FluentTerminal className="h-4 w-4 md:h-3.5 md:w-3.5" aria-hidden="true" />
                </button>
              ) : (
                <a
                  href={`/api/files/${hostId}/download?path=${encodeURIComponent(entry.path)}`}
                  onClick={(e) => e.stopPropagation()}
                  title="Download"
                  aria-label={`Download ${entry.name}`}
                  className="rounded p-2 md:p-1 text-slate-500 hover:text-slate-900 dark:hover:text-slate-200 md:opacity-0 md:group-hover:opacity-100 focus-visible:opacity-100"
                >
                  <Download className="h-4 w-4 md:h-3.5 md:w-3.5" aria-hidden="true" />
                </a>
              )}
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  openRenameModal(entry);
                }}
                disabled={entryRo}
                title={entryRo ? (entry.readonly_reason ?? "Read-Only (root)") : "Rename / Move"}
                aria-label={entryRo ? `${entry.name} is read-only` : `Rename ${entry.name}`}
                className="rounded p-2 md:p-1 text-slate-500 hover:text-cyan-700 dark:hover:text-cyan-300 disabled:opacity-30 disabled:cursor-not-allowed md:opacity-0 md:group-hover:opacity-100 focus-visible:opacity-100"
              >
                <Pencil className="h-4 w-4 md:h-3.5 md:w-3.5" aria-hidden="true" />
              </button>
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  setDeleteTarget(entry);
                }}
                disabled={entryRo}
                title={entryRo ? (entry.readonly_reason ?? "Read-Only (root)") : "Delete"}
                aria-label={entryRo ? `${entry.name} is read-only` : `Delete ${entry.name}`}
                className="rounded p-2 md:p-1 text-slate-500 hover:text-rose-600 dark:hover:text-rose-400 disabled:opacity-30 disabled:cursor-not-allowed disabled:hover:text-slate-500 md:opacity-0 md:group-hover:opacity-100 focus-visible:opacity-100"
              >
                <FluentTrash className="h-4 w-4 md:h-3.5 md:w-3.5" aria-hidden="true" />
              </button>
            </div>
          </div>

          {entry.is_dir && isExpanded && renderTreeBranch(entry.path, depth + 1)}
        </div>
      );
    });
  }

  if (hosts.length === 0) {
    return (
      <div className="rounded-2xl border border-slate-300/90 dark:border-slate-800 bg-slate-100 dark:bg-slate-900 p-6 text-center text-sm text-slate-500 dark:text-slate-400">
        Add a host in Settings first to browse remote files.
      </div>
    );
  }

  const isRootLoading = Boolean(loadingDirs[rootPath]);
  const activeLanguageLabel = activeTab ? getLanguageLabel(activeTab.path) : "";
  const showMobileEditorPane =
    mobileShowEditor &&
    (Boolean(activeTab) || Boolean(loadingFilePath) || Boolean(fileError));

  return (
    <div
      onKeyDown={handleContainerKeyDown}
      className="flex flex-col flex-1 min-h-0 h-full rounded-2xl border border-slate-300/90 dark:border-slate-800 bg-slate-100 dark:bg-slate-900 overflow-hidden"
    >
      {/* Top toolbar (hidden on mobile while full-screen file viewer/editor is open) */}
      <div
        className={`flex-wrap items-center gap-2 border-b border-slate-300/90 dark:border-slate-800 bg-slate-100 dark:bg-slate-900 p-2 ${
          showMobileEditorPane ? "hidden md:flex" : "flex"
        }`}
      >
        <select
          aria-label="Select host"
          value={hostId}
          onChange={(e) => onSelectHostId(Number(e.target.value))}
          className="min-h-[36px] md:min-h-0 rounded-lg border border-slate-300 dark:border-slate-700 bg-slate-200/60 dark:bg-slate-950 px-2.5 py-1.5 text-xs font-medium text-slate-900 dark:text-white focus:border-cyan-500 focus:outline-none focus-visible:ring-2 focus-visible:ring-cyan-500/60"
        >
          {hosts.map((h) => (
            <option key={h.id} value={h.id}>
              {h.name}
            </option>
          ))}
        </select>

        <button
          type="button"
          onClick={() => void handleGoHome()}
          disabled={homeLoading}
          title="Go to home directory (~)"
          aria-label="Go to home directory"
          className="inline-flex items-center justify-center min-h-[36px] min-w-[36px] md:min-h-0 md:min-w-0 rounded-lg border border-slate-300 dark:border-slate-700 bg-slate-200/60 dark:bg-slate-950 p-1.5 text-slate-700 dark:text-slate-300 hover:bg-slate-300/70 dark:hover:bg-slate-800 hover:text-cyan-700 dark:hover:text-cyan-300 disabled:opacity-50"
        >
          <Home className={`h-4 w-4 ${homeLoading ? "animate-pulse" : ""}`} aria-hidden="true" />
        </button>

        <button
          type="button"
          onClick={() => void navigateToRoot(parentDir(rootPath))}
          title={`Up to ${parentDir(rootPath)}`}
          aria-label="Go to parent directory"
          className="inline-flex items-center justify-center min-h-[36px] min-w-[36px] md:min-h-0 md:min-w-0 rounded-lg border border-slate-300 dark:border-slate-700 bg-slate-200/60 dark:bg-slate-950 p-1.5 text-slate-700 dark:text-slate-300 hover:bg-slate-300/70 dark:hover:bg-slate-800"
        >
          <ArrowUp className="h-4 w-4" aria-hidden="true" />
        </button>

        <form
          onSubmit={(e) => {
            e.preventDefault();
            void navigateToRoot(pathInput || "/");
          }}
          className="flex-1 min-w-[160px]"
        >
          <input
            aria-label="Current directory path"
            value={pathInput}
            onChange={(e) => setPathInput(e.target.value)}
            placeholder="/path/to/directory"
            className="w-full min-h-[36px] md:min-h-0 rounded-lg border border-slate-300 dark:border-slate-700 bg-slate-200/60 dark:bg-slate-950 px-3 py-1.5 font-mono text-xs text-slate-900 dark:text-slate-200 focus:border-cyan-500 focus:outline-none focus-visible:ring-2 focus-visible:ring-cyan-500/60"
          />
        </form>

        <button
          type="button"
          onClick={() => onOpenTerminal(hostId, selectedDirPath || rootPath)}
          title={`Open terminal in ${selectedDirPath || rootPath}`}
          aria-label={`Open terminal in ${selectedDirPath || rootPath}`}
          className="inline-flex items-center justify-center gap-1.5 min-h-[36px] min-w-[36px] md:min-h-0 md:min-w-0 rounded-lg border border-cyan-400/60 dark:border-cyan-500/30 bg-cyan-50 dark:bg-cyan-500/10 px-2.5 py-1.5 text-xs font-medium text-cyan-800 dark:text-cyan-300 hover:bg-cyan-100 dark:hover:bg-cyan-500/20"
        >
          <FluentTerminal className="h-3.5 w-3.5" aria-hidden="true" />
          <span className="hidden sm:inline">Terminal here</span>
        </button>

        <button
          type="button"
          onClick={() => void handleRefreshTree()}
          title="Refresh tree"
          aria-label="Refresh directory tree"
          className="inline-flex items-center justify-center min-h-[36px] min-w-[36px] md:min-h-0 md:min-w-0 rounded-lg border border-slate-300 dark:border-slate-700 bg-slate-200/60 dark:bg-slate-950 p-1.5 text-slate-700 dark:text-slate-300 hover:bg-slate-300/70 dark:hover:bg-slate-800"
        >
          <FluentSync
            className={`h-4 w-4 ${isRootLoading ? "animate-spin text-cyan-600 dark:text-cyan-400" : ""}`}
            aria-hidden="true"
          />
        </button>

        <button
          type="button"
          onClick={openNewFileModal}
          title={`New file in ${selectedDirPath || rootPath}`}
          aria-label="Create new file"
          className="inline-flex items-center justify-center min-h-[36px] min-w-[36px] md:min-h-0 md:min-w-0 rounded-lg border border-slate-300 dark:border-slate-700 bg-slate-200/60 dark:bg-slate-950 p-1.5 text-slate-700 dark:text-slate-300 hover:bg-slate-300/70 dark:hover:bg-slate-800 hover:text-cyan-700 dark:hover:text-cyan-300"
        >
          <FilePlus className="h-4 w-4" aria-hidden="true" />
        </button>

        <button
          type="button"
          onClick={openMkdirModal}
          title={`New folder in ${selectedDirPath || rootPath}`}
          aria-label="Create new folder"
          className="inline-flex items-center justify-center min-h-[36px] min-w-[36px] md:min-h-0 md:min-w-0 rounded-lg border border-slate-300 dark:border-slate-700 bg-slate-200/60 dark:bg-slate-950 p-1.5 text-slate-700 dark:text-slate-300 hover:bg-slate-300/70 dark:hover:bg-slate-800"
        >
          <FluentNewFolder className="h-4 w-4" aria-hidden="true" />
        </button>

        <button
          type="button"
          onClick={() => uploadInputRef.current?.click()}
          title={`Upload file to ${selectedDirPath || rootPath}`}
          aria-label="Upload file"
          className="inline-flex items-center justify-center min-h-[36px] min-w-[36px] md:min-h-0 md:min-w-0 rounded-lg border border-slate-300 dark:border-slate-700 bg-slate-200/60 dark:bg-slate-950 p-1.5 text-slate-700 dark:text-slate-300 hover:bg-slate-300/70 dark:hover:bg-slate-800"
        >
          <Upload className="h-4 w-4" aria-hidden="true" />
        </button>
        <input
          ref={uploadInputRef}
          type="file"
          className="hidden"
          onChange={(e) => void handleUpload(e)}
        />
      </div>

      {dirError && (
        <div className="border-b border-rose-300 dark:border-rose-900/50 bg-rose-50 dark:bg-rose-950/50 px-3 py-1.5 text-xs text-rose-700 dark:text-rose-300">
          {dirError}
        </div>
      )}

      {/* Main split pane */}
      <div className="flex-1 min-h-0 flex">
        {/* Expandable directory tree (hidden on mobile when full-screen editor is open) */}
        <div
          className={`w-full md:w-72 lg:w-80 border-r border-slate-300/90 dark:border-slate-800 bg-slate-200/60 dark:bg-slate-950 flex flex-col min-h-0 ${
            showMobileEditorPane ? "hidden md:flex" : "flex"
          }`}
        >
          {tabs.length > 0 && activeTab && (
            <button
              type="button"
              onClick={() => setMobileShowEditor(true)}
              className="md:hidden flex items-center justify-between gap-2 border-b border-cyan-300 dark:border-cyan-500/30 bg-cyan-50 dark:bg-cyan-500/10 px-3 py-2 text-xs text-cyan-800 dark:text-cyan-200 active:bg-cyan-100 dark:active:bg-cyan-500/20"
            >
              <span className="flex items-center gap-1.5 min-w-0">
                <SftpItemIcon name={activeTab.name} isDir={false} className="h-4 w-4 shrink-0" />
                <span className="truncate font-mono">{activeTab.name}</span>
                {tabs.length > 1 && (
                  <span className="rounded bg-cyan-200/70 dark:bg-cyan-500/20 px-1.5 py-0.5 text-[10px] shrink-0">
                    +{tabs.length - 1}
                  </span>
                )}
              </span>
              <span className="shrink-0 font-medium text-cyan-700 dark:text-cyan-300">
                Open editor →
              </span>
            </button>
          )}

          <div className="flex items-center justify-between gap-1 border-b border-slate-300/90 dark:border-slate-800/80 bg-slate-200/70 dark:bg-slate-900/40 px-3 py-1.5 text-[11px] text-slate-500 dark:text-slate-400">
            <span className="font-mono truncate" title={rootPath}>
              {rootPath}
            </span>
            <div className="flex items-center gap-1.5 shrink-0">
              <button
                type="button"
                onClick={() => void handleToggleBookmark()}
                title={
                  bookmarks.some((b) => b.path === normalizePathInput(rootPath))
                    ? "Remove bookmark"
                    : "Pin folder as bookmark"
                }
                aria-label="Toggle folder bookmark"
                className={`rounded p-0.5 transition ${
                  bookmarks.some((b) => b.path === normalizePathInput(rootPath))
                    ? "text-amber-600 dark:text-amber-400"
                    : "text-slate-400 hover:text-amber-600 dark:hover:text-amber-400"
                }`}
              >
                <Bookmark
                  className="h-3.5 w-3.5"
                  fill={
                    bookmarks.some((b) => b.path === normalizePathInput(rootPath))
                      ? "currentColor"
                      : "none"
                  }
                  aria-hidden="true"
                />
              </button>
              {rootPath !== "/" && (
                <button
                  type="button"
                  onClick={() => void navigateToRoot("/")}
                  className="inline-flex items-center justify-center rounded-md border border-slate-300 dark:border-slate-700 bg-slate-200/70 dark:bg-slate-900 px-2 py-0.5 font-mono text-[11px] font-medium text-slate-600 dark:text-slate-300 hover:border-cyan-500 hover:text-cyan-700 dark:hover:text-cyan-300 transition min-h-[26px]"
                  title="Jump to root /"
                  aria-label="Jump to root directory"
                >
                  Root /
                </button>
              )}
            </div>
          </div>

          {bookmarks.length > 0 && (
            <div className="flex flex-wrap items-center gap-1 border-b border-slate-300/80 dark:border-slate-800/80 bg-slate-100/80 dark:bg-slate-900/60 px-2.5 py-1.5">
              {bookmarks.map((bm) => (
                <span
                  key={bm.id}
                  className="inline-flex items-center gap-1 rounded-md border border-slate-300 dark:border-slate-700 bg-slate-200/70 dark:bg-slate-950 px-1.5 py-0.5 text-[10px] font-mono text-slate-700 dark:text-slate-300 max-w-full"
                >
                  <button
                    type="button"
                    onClick={() => void navigateToRoot(bm.path)}
                    title={bm.path}
                    className="truncate max-w-[140px] hover:text-cyan-700 dark:hover:text-cyan-300"
                  >
                    {bm.label}
                  </button>
                  <button
                    type="button"
                    onClick={() => void handleRemoveBookmark(bm)}
                    aria-label={`Remove bookmark ${bm.label}`}
                    className="text-slate-400 hover:text-rose-600 dark:hover:text-rose-400"
                  >
                    <FluentCancel className="h-2.5 w-2.5" aria-hidden="true" />
                  </button>
                </span>
              ))}
            </div>
          )}

          <div className="flex-1 overflow-y-auto">
            {isRootLoading && !(dirCache[rootPath]?.length) ? (
              <div className="flex items-center gap-2 p-4 text-xs text-slate-500 dark:text-slate-400">
                <Loader2 className="h-3.5 w-3.5 animate-spin text-cyan-600 dark:text-cyan-400" />
                Loading directory...
              </div>
            ) : (
              renderTreeBranch(rootPath, 0)
            )}
          </div>
        </div>

        {/* Multi-tab editor pane (full-screen sheet on mobile portrait, split pane on desktop) */}
        <div
          className={`flex-1 min-w-0 flex flex-col bg-slate-200/60 dark:bg-slate-950 ${
            showMobileEditorPane ? "flex" : "hidden md:flex"
          }`}
        >
          {/* Open file tabs strip */}
          {tabs.length > 0 && (
            <div className="flex items-center gap-0.5 overflow-x-auto border-b border-slate-300/90 dark:border-slate-800 bg-slate-100 dark:bg-slate-900/90 px-1.5 pt-1">
              {tabs.map((tab) => {
                const isActive = tab.id === activeTabId;
                const dirty = isTabDirty(tab);
                return (
                  <div
                    key={tab.id}
                    onClick={() => {
                      setActiveTabId(tab.id);
                      setMobileShowEditor(true);
                      setFileError(null);
                      setSaveMessage(null);
                    }}
                    title={`${tab.hostName}:${tab.path}`}
                    className={`group flex items-center gap-1.5 rounded-t-lg border-t border-x px-2.5 py-1.5 text-xs cursor-pointer shrink-0 max-w-[220px] transition-colors ${
                      isActive
                        ? "border-slate-300 dark:border-slate-700 bg-slate-200/60 dark:bg-slate-950 text-slate-900 dark:text-white"
                        : "border-transparent bg-transparent text-slate-500 dark:text-slate-400 hover:bg-slate-200/70 dark:hover:bg-slate-800/70 hover:text-slate-900 dark:hover:text-slate-200"
                    }`}
                  >
                    <SftpItemIcon name={tab.name} isDir={false} className="h-3.5 w-3.5 shrink-0" />
                    {(hasMultipleHostsInTabs || tab.hostId !== hostId) && (
                      <span className="rounded bg-slate-200 dark:bg-slate-800 px-1 py-0.2 text-[10px] text-cyan-800 dark:text-cyan-300 shrink-0">
                        {tab.hostName}
                      </span>
                    )}
                    <span className="truncate font-mono text-[11px]">{tab.name}</span>
                    {tab.isReadOnly && (
                      <FluentLock
                        className="h-2.5 w-2.5 text-amber-600 dark:text-amber-400 shrink-0"
                        aria-hidden="true"
                      />
                    )}
                    {dirty && (
                      <span
                        title="Unsaved changes"
                        className="text-[11px] leading-none text-amber-600 dark:text-amber-400 shrink-0"
                      >
                        ●
                      </span>
                    )}
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        closeTab(tab);
                      }}
                      title="Close tab"
                      aria-label={`Close ${tab.name}`}
                      className="rounded p-0.5 text-slate-500 hover:bg-slate-200 dark:hover:bg-slate-800 hover:text-slate-900 dark:hover:text-white shrink-0"
                    >
                      <FluentCancel className="h-3 w-3" aria-hidden="true" />
                    </button>
                  </div>
                );
              })}
            </div>
          )}

          {loadingFilePath && !activeTab ? (
            <div className="flex-1 flex flex-col">
              <div className="md:hidden flex items-center gap-2 border-b border-slate-300/90 dark:border-slate-800 bg-slate-200/70 dark:bg-slate-900/70 px-3 py-2">
                <button
                  type="button"
                  onClick={() => {
                    fileAbortRef.current?.abort();
                    setLoadingFilePath(null);
                    setMobileShowEditor(false);
                  }}
                  className="inline-flex items-center gap-1 rounded-lg border border-slate-300 dark:border-slate-700 bg-slate-100 dark:bg-slate-900 px-2.5 py-1 text-xs font-medium text-slate-700 dark:text-slate-200"
                >
                  <ArrowLeft className="h-3.5 w-3.5" />
                  Files
                </button>
                <span className="font-mono text-xs text-slate-700 dark:text-slate-300 truncate">
                  {loadingFilePath}
                </span>
              </div>
              <div className="flex-1 flex items-center justify-center gap-2 p-6 text-xs text-slate-500 dark:text-slate-400">
                <Loader2 className="h-4 w-4 animate-spin text-cyan-600 dark:text-cyan-400" />
                Opening {loadingFilePath}...
              </div>
            </div>
          ) : activeTab ? (
            <>
              {/* Active file action header */}
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-300/90 dark:border-slate-800 bg-slate-200/70 dark:bg-slate-900/60 px-2.5 md:px-3 py-2">
                <div className="flex items-center gap-2 min-w-0 flex-1">
                  <button
                    type="button"
                    onClick={() => setMobileShowEditor(false)}
                    title="Back to file tree"
                    className="md:hidden inline-flex items-center gap-1 min-h-[36px] rounded-lg border border-slate-300 dark:border-slate-700 bg-slate-100 dark:bg-slate-900 px-2.5 py-1 text-xs font-medium text-slate-700 dark:text-slate-200 shrink-0 active:bg-slate-200 dark:active:bg-slate-800"
                  >
                    <ArrowLeft className="h-3.5 w-3.5" />
                    Files
                  </button>
                  <span
                    className="font-mono text-xs text-slate-900 dark:text-white truncate"
                    title={activeTab.path}
                  >
                    {activeTab.path}
                  </span>
                  <span className="hidden sm:inline-block rounded bg-slate-200/80 dark:bg-slate-800/90 border border-slate-300 dark:border-slate-700/70 px-1.5 py-0.5 text-[10px] font-medium text-slate-700 dark:text-slate-300 shrink-0">
                    {activeLanguageLabel}
                  </span>
                  {activeTab.isReadOnly && (
                    <span
                      title={activeTab.readonlyReason ?? "Read-Only (root)"}
                      className="inline-flex items-center gap-1 rounded bg-amber-100 dark:bg-amber-500/20 border border-amber-300 dark:border-amber-500/30 px-2 py-0.5 text-[10px] font-medium text-amber-800 dark:text-amber-300 shrink-0"
                    >
                      <FluentLock className="h-3 w-3" aria-hidden="true" />
                      {activeTab.readonlyReason ?? "Read-Only (root)"}
                    </span>
                  )}
                  {activeTabDirty && (
                    <span className="rounded bg-amber-100 dark:bg-amber-500/20 px-1.5 py-0.5 text-[10px] font-medium text-amber-800 dark:text-amber-300 shrink-0">
                      modified
                    </span>
                  )}
                  {loadingFilePath && (
                    <Loader2 className="h-3.5 w-3.5 animate-spin text-cyan-600 dark:text-cyan-400 shrink-0" />
                  )}
                </div>

                <div className="flex items-center gap-1.5 overflow-x-auto no-scrollbar w-full md:w-auto">
                  <button
                    type="button"
                    onClick={() => setLineWrap((v) => !v)}
                    title={lineWrap ? "Disable line wrap" : "Wrap long lines"}
                    className={`shrink-0 inline-flex items-center justify-center gap-1 min-h-[36px] min-w-[36px] md:min-h-0 md:min-w-0 rounded-lg border px-2 py-1 text-xs transition ${
                      lineWrap
                        ? "border-cyan-400 bg-cyan-50 text-cyan-800 dark:border-cyan-500/40 dark:bg-cyan-500/15 dark:text-cyan-300"
                        : "border-slate-300 dark:border-slate-700 bg-slate-100 dark:bg-slate-900 text-slate-700 dark:text-slate-300 hover:bg-slate-200/80 dark:hover:bg-slate-800"
                    }`}
                  >
                    <WrapText className="h-3.5 w-3.5" aria-hidden="true" />
                    <span className="hidden lg:inline">Wrap</span>
                  </button>
                  <button
                    type="button"
                    onClick={() =>
                      onOpenTerminal(activeTab.hostId, parentDir(activeTab.path))
                    }
                    title={`Open terminal in ${parentDir(activeTab.path)}`}
                    aria-label={`Open terminal in ${parentDir(activeTab.path)}`}
                    className="shrink-0 inline-flex items-center justify-center gap-1 min-h-[36px] min-w-[36px] md:min-h-0 md:min-w-0 rounded-lg border border-slate-300 dark:border-slate-700 bg-slate-100 dark:bg-slate-900 px-2 py-1 text-xs text-cyan-700 dark:text-cyan-300 hover:bg-slate-200/80 dark:hover:bg-slate-800"
                  >
                    <FluentTerminal className="h-3.5 w-3.5" aria-hidden="true" />
                    <span className="hidden lg:inline">Terminal</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => void handleValidate()}
                    className="shrink-0 inline-flex items-center gap-1 min-h-[36px] md:min-h-0 rounded-lg border border-slate-300 dark:border-slate-700 bg-slate-100 dark:bg-slate-900 px-2.5 py-1 text-xs text-emerald-700 dark:text-emerald-300 hover:bg-slate-200/80 dark:hover:bg-slate-800"
                  >
                    <CheckCircle2 className="h-3.5 w-3.5" aria-hidden="true" />
                    Validate
                  </button>
                  <button
                    type="button"
                    onClick={() => void handleLoadBackups()}
                    disabled={loadingBackups}
                    className="shrink-0 inline-flex items-center gap-1 min-h-[36px] md:min-h-0 rounded-lg border border-slate-300 dark:border-slate-700 bg-slate-100 dark:bg-slate-900 px-2.5 py-1 text-xs text-slate-700 dark:text-slate-200 hover:bg-slate-200/80 dark:hover:bg-slate-800 disabled:opacity-50"
                  >
                    <History className="h-3.5 w-3.5" aria-hidden="true" />
                    {loadingBackups ? "Loading..." : "Backups"}
                  </button>
                  <button
                    type="button"
                    onClick={() => void handleRequestSave()}
                    disabled={!activeTabDirty || activeTab.isReadOnly}
                    title={
                      activeTab.isReadOnly
                        ? (activeTab.readonlyReason ?? "Read-Only (root)")
                        : "Review changes & save (Ctrl+S)"
                    }
                    className="shrink-0 ml-auto md:ml-0 inline-flex items-center gap-1 min-h-[36px] md:min-h-0 rounded-lg bg-cyan-600 px-3 py-1 text-xs font-medium text-white hover:bg-cyan-500 disabled:opacity-40 disabled:cursor-not-allowed"
                  >
                    <FluentSave className="h-3.5 w-3.5" aria-hidden="true" />
                    <span className="sm:hidden">Save</span>
                    <span className="hidden sm:inline">Review & Save</span>
                  </button>
                </div>
              </div>

              {activeTab.protectedReason && (
                <div className="flex items-center gap-2 border-b border-amber-300 dark:border-amber-900/50 bg-amber-50 dark:bg-amber-950/40 px-3 py-1.5 text-xs text-amber-800 dark:text-amber-300">
                  <FluentWarning className="h-4 w-4 shrink-0" aria-hidden="true" />
                  <span>Protected path: {activeTab.protectedReason}</span>
                </div>
              )}

              {fileError && (
                <div className="border-b border-rose-300 dark:border-rose-900/50 bg-rose-50 dark:bg-rose-950/50 px-3 py-1.5 text-xs text-rose-700 dark:text-rose-300">
                  {fileError}
                </div>
              )}

              {saveMessage && (
                <div className="border-b border-emerald-300 dark:border-emerald-900/50 bg-emerald-50 dark:bg-emerald-950/40 px-3 py-1.5 text-xs text-emerald-700 dark:text-emerald-300">
                  {saveMessage}
                </div>
              )}

              <div className="flex-1 min-h-0 overflow-auto">
                <CodeMirror
                  key={activeTab.id}
                  value={activeTab.content}
                  height="100%"
                  theme={resolvedTheme === "light" ? labopsLightTheme : labopsDarkTheme}
                  basicSetup={{ highlightSelectionMatches: false }}
                  extensions={editorExtensions}
                  editable={!activeTab.isReadOnly}
                  readOnly={activeTab.isReadOnly}
                  onChange={updateActiveTabContent}
                  className="h-full text-xs"
                />
              </div>
            </>
          ) : (
            <div className="flex-1 flex flex-col">
              {fileError && (
                <div className="md:hidden flex items-center gap-2 border-b border-slate-300/90 dark:border-slate-800 bg-slate-200/70 dark:bg-slate-900/70 px-3 py-2">
                  <button
                    type="button"
                    onClick={() => {
                      setFileError(null);
                      setMobileShowEditor(false);
                    }}
                    className="inline-flex items-center gap-1 rounded-lg border border-slate-300 dark:border-slate-700 bg-slate-100 dark:bg-slate-900 px-2.5 py-1 text-xs font-medium text-slate-700 dark:text-slate-200"
                  >
                    <ArrowLeft className="h-3.5 w-3.5" />
                    Files
                  </button>
                  <span className="text-xs text-rose-700 dark:text-rose-300 truncate">
                    Cannot open file
                  </span>
                </div>
              )}
              <div className="flex-1 flex flex-col items-center justify-center p-6 text-center text-slate-500">
                {fileError && (
                  <div className="mb-4 max-w-md rounded-xl border border-rose-300 dark:border-rose-900/50 bg-rose-50 dark:bg-rose-950/50 px-3 py-2 text-xs text-rose-700 dark:text-rose-300">
                    {fileError}
                  </div>
                )}
                <FilesIcon className="h-10 w-10 mb-2 opacity-60" active />
                <p className="text-sm text-slate-700 dark:text-slate-300">
                  Select a config or script from the tree
                </p>
                <p className="text-xs mt-1 max-w-md">
                  Open multiple files in tabs, press{" "}
                  <kbd className="rounded bg-slate-200 dark:bg-slate-800 px-1.5 py-0.5 text-slate-700 dark:text-slate-300">
                    Ctrl+S
                  </kbd>{" "}
                  for diff preview, and jump straight to a terminal in any directory.
                </p>
              </div>
            </div>
          )}
        </div>
      </div>

      {/* Diff Preview Modal */}
      <Modal
        open={diffModal !== null}
        title={
          diffModal ? (
            <div>
              <div>Review Changes</div>
              <div className="font-mono text-[11px] font-normal text-slate-500 dark:text-slate-400 truncate">
                {diffModal.diff.path}
              </div>
            </div>
          ) : null
        }
        onClose={closeDiffModal}
        maxWidthClass="max-w-2xl"
        footer={
          diffModal ? (
            <div className="w-full space-y-3">
              {diffModal.diff.protected_reason && (
                <label className="flex items-start gap-2 rounded-xl border border-amber-300 dark:border-amber-700/50 bg-amber-50 dark:bg-amber-950/40 p-3 text-xs text-amber-800 dark:text-amber-200 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={confirmProtected}
                    onChange={(e) => setConfirmProtected(e.target.checked)}
                    className="mt-0.5"
                  />
                  <span>
                    I confirm editing this protected system path (
                    {diffModal.diff.protected_reason}). An automatic backup will be saved first.
                  </span>
                </label>
              )}

              {saveError && (
                <div className="rounded-xl border border-rose-300 dark:border-rose-500/40 bg-rose-50 dark:bg-rose-950/60 px-3 py-2 text-xs text-rose-700 dark:text-rose-200">
                  {saveError}
                </div>
              )}

              <div className="flex justify-end gap-2">
                <button
                  type="button"
                  onClick={closeDiffModal}
                  className="rounded-lg border border-slate-300 dark:border-slate-700 px-3 py-1.5 text-xs text-slate-700 dark:text-slate-300 hover:bg-slate-200/80 dark:hover:bg-slate-800"
                >
                  Cancel
                </button>
                <button
                  type="button"
                  onClick={() => void handleConfirmSave()}
                  disabled={
                    saving ||
                    !diffModal.diff.has_changes ||
                    Boolean(diffModal.diff.protected_reason && !confirmProtected)
                  }
                  className="rounded-lg bg-cyan-600 px-4 py-1.5 text-xs font-medium text-white hover:bg-cyan-500 disabled:opacity-40"
                >
                  {saving ? "Saving..." : "Backup & Save"}
                </button>
              </div>
            </div>
          ) : undefined
        }
      >
        <div className="p-4 font-mono text-xs bg-slate-200/60 dark:bg-slate-950 min-h-[120px]">
          {diffModal?.diff.has_changes ? (
            diffModal.diff.diff.split("\n").map((line, i) => (
              <div
                key={i}
                className={
                  line.startsWith("+") && !line.startsWith("+++")
                    ? "bg-emerald-100/80 text-emerald-900 dark:bg-emerald-950/60 dark:text-emerald-300 whitespace-pre-wrap"
                    : line.startsWith("-") && !line.startsWith("---")
                      ? "bg-rose-100/80 text-rose-900 dark:bg-rose-950/60 dark:text-rose-300 whitespace-pre-wrap"
                      : "text-slate-600 dark:text-slate-400 whitespace-pre-wrap"
                }
              >
                {line || " "}
              </div>
            ))
          ) : (
            <p className="text-slate-500">No changes detected.</p>
          )}
        </div>
      </Modal>

      {/* Backups Modal */}
      <Modal
        open={backupsOpen && activeTab !== null}
        title={
          activeTab ? (
            <div>
              <div>File Backups</div>
              <div className="font-mono text-[11px] font-normal text-slate-500 dark:text-slate-400 truncate">
                {activeTab.path}
              </div>
            </div>
          ) : null
        }
        onClose={() => {
          if (rollingBackId !== null) return;
          setBackupsOpen(false);
          setBackupError(null);
          setConfirmProtectedRollback(false);
          setBackupDiffPreview(null);
        }}
        maxWidthClass="max-w-xl"
      >
        <div className="p-3 space-y-2">
          {activeTab?.protectedReason && backups.length > 0 && (
            <label className="flex items-start gap-2 rounded-xl border border-amber-300 dark:border-amber-700/50 bg-amber-50 dark:bg-amber-950/40 p-2.5 text-xs text-amber-800 dark:text-amber-200 cursor-pointer">
              <input
                type="checkbox"
                checked={confirmProtectedRollback}
                onChange={(e) => setConfirmProtectedRollback(e.target.checked)}
                className="mt-0.5"
              />
              <span>
                I confirm restoring this protected path ({activeTab.protectedReason}). Current
                content will be backed up first.
              </span>
            </label>
          )}
          {backupError && (
            <div className="rounded-xl border border-rose-300 dark:border-rose-500/40 bg-rose-50 dark:bg-rose-950/60 px-3 py-2 text-xs text-rose-700 dark:text-rose-200">
              {backupError}
            </div>
          )}
          {backups.length === 0 ? (
            <p className="text-xs text-slate-500 p-2">
              No backups yet for this file. Backups are created automatically on save.
            </p>
          ) : (
            backups.map((b) => {
              const isPreviewOpen = backupDiffPreview?.backupId === b.id;
              return (
                <div
                  key={b.id}
                  className="rounded-xl border border-slate-300/90 dark:border-slate-800 bg-slate-200/60 dark:bg-slate-950 overflow-hidden text-xs"
                >
                  <div className="flex items-center justify-between gap-2 px-3 py-2">
                    <div>
                      <div className="text-slate-900 dark:text-white font-medium" title={b.created_at}>
                        {formatUtcToLocal(b.created_at)}
                      </div>
                      <div className="text-slate-500 dark:text-slate-400">{b.size} bytes</div>
                    </div>
                    <div className="flex items-center gap-1.5">
                      <button
                        type="button"
                        onClick={() => void handlePreviewBackupDiff(b.id)}
                        disabled={loadingBackupDiffId === b.id}
                        className="inline-flex items-center gap-1 rounded-lg border border-slate-300 dark:border-slate-700 bg-slate-100 dark:bg-slate-900 px-2 py-1 text-xs text-slate-700 dark:text-slate-200 hover:bg-slate-200 dark:hover:bg-slate-800 disabled:opacity-40 transition"
                      >
                        <Eye className="h-3.5 w-3.5" aria-hidden="true" />
                        {loadingBackupDiffId === b.id ? "..." : isPreviewOpen ? "Hide" : "Diff"}
                      </button>
                      <button
                        type="button"
                        onClick={() => void handleRollback(b.id)}
                        disabled={
                          activeTab?.isReadOnly ||
                          rollingBackId === b.id ||
                          Boolean(activeTab?.protectedReason && !confirmProtectedRollback)
                        }
                        title={
                          activeTab?.isReadOnly
                            ? (activeTab.readonlyReason ?? "Read-Only (root)")
                            : "Restore this backup"
                        }
                        className="inline-flex items-center gap-1 rounded-lg bg-slate-200 dark:bg-slate-800 px-2.5 py-1 text-xs text-cyan-700 dark:text-cyan-300 hover:bg-cyan-600 hover:text-white disabled:opacity-40 disabled:cursor-not-allowed transition"
                      >
                        <FluentDebugRestart className="h-3.5 w-3.5" aria-hidden="true" />
                        {rollingBackId === b.id ? "Restoring..." : "Restore"}
                      </button>
                    </div>
                  </div>
                  {isPreviewOpen && backupDiffPreview && (
                    <div className="border-t border-slate-300/80 dark:border-slate-800 p-2.5 font-mono text-[11px] max-h-56 overflow-auto bg-slate-100 dark:bg-slate-900">
                      {backupDiffPreview.diff.has_changes ? (
                        backupDiffPreview.diff.diff.split("\n").map((line, i) => (
                          <div
                            key={i}
                            className={
                              line.startsWith("+") && !line.startsWith("+++")
                                ? "bg-emerald-100/80 text-emerald-900 dark:bg-emerald-950/60 dark:text-emerald-300 whitespace-pre-wrap"
                                : line.startsWith("-") && !line.startsWith("---")
                                  ? "bg-rose-100/80 text-rose-900 dark:bg-rose-950/60 dark:text-rose-300 whitespace-pre-wrap"
                                  : "text-slate-600 dark:text-slate-400 whitespace-pre-wrap"
                            }
                          >
                            {line || " "}
                          </div>
                        ))
                      ) : (
                        <span className="text-slate-500">Identical to current remote file.</span>
                      )}
                    </div>
                  )}
                </div>
              );
            })
          )}
        </div>
      </Modal>

      {/* New File / New Folder / Rename Modal */}
      <Modal
        open={pathModal !== null}
        title={
          pathModal?.mode === "mkdir"
            ? "New Folder"
            : pathModal?.mode === "newfile"
              ? "New File"
              : "Rename / Move"
        }
        onClose={() => {
          if (pathModal?.busy) return;
          setPathModal(null);
        }}
        maxWidthClass="max-w-md"
      >
        {pathModal && (
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void handleSubmitPathModal();
            }}
            className="p-4 space-y-3 text-xs"
          >
            <div className="text-slate-500 dark:text-slate-400 font-mono truncate">
              {pathModal.mode === "rename" ? pathModal.oldPath : `Inside ${pathModal.baseDir}`}
            </div>
            <input
              autoFocus
              value={pathModal.value}
              onChange={(e) =>
                setPathModal((prev) => (prev ? { ...prev, value: e.target.value } : null))
              }
              placeholder={
                pathModal.mode === "mkdir"
                  ? "folder-name"
                  : pathModal.mode === "newfile"
                    ? "docker-compose.yml"
                    : "new-name or /full/path"
              }
              required
              className="w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-slate-200/60 dark:bg-slate-950 px-3 py-2 font-mono text-xs text-slate-900 dark:text-white focus:border-cyan-500 focus:outline-none focus-visible:ring-2 focus-visible:ring-cyan-500/60"
            />
            {pathModal.error && (
              <div className="rounded-lg border border-rose-300 dark:border-rose-900/50 bg-rose-50 dark:bg-rose-950/50 px-2.5 py-1.5 text-rose-700 dark:text-rose-300">
                {pathModal.error}
              </div>
            )}
            <div className="flex justify-end gap-2">
              <button
                type="button"
                disabled={pathModal.busy}
                onClick={() => setPathModal(null)}
                className="rounded-lg border border-slate-300 dark:border-slate-700 px-3 py-1.5 text-slate-700 dark:text-slate-300 hover:bg-slate-200/80 dark:hover:bg-slate-800"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={pathModal.busy}
                className="rounded-lg bg-cyan-600 px-4 py-1.5 font-medium text-white hover:bg-cyan-500 disabled:opacity-50"
              >
                {pathModal.busy
                  ? "Working..."
                  : pathModal.mode === "rename"
                    ? "Rename"
                    : "Create"}
              </button>
            </div>
          </form>
        )}
      </Modal>

      <ConfirmDialog
        open={deleteTarget !== null}
        title="Delete item?"
        message={
          deleteTarget ? (
            <>
              Permanently delete{" "}
              <span className="font-mono font-semibold text-slate-900 dark:text-cyan-300">
                {deleteTarget.path}
              </span>
              ?
            </>
          ) : null
        }
        confirmLabel="Delete"
        variant="danger"
        busy={deleting}
        onCancel={() => setDeleteTarget(null)}
        onConfirm={() => {
          if (deleteTarget) void executeDelete(deleteTarget);
        }}
      />

      <ConfirmDialog
        open={closeDirtyTabTarget !== null}
        title="Discard unsaved changes?"
        message={
          closeDirtyTabTarget ? (
            <>
              Close{" "}
              <span className="font-mono font-semibold text-slate-900 dark:text-white">
                {closeDirtyTabTarget.name}
              </span>{" "}
              without saving your changes?
            </>
          ) : null
        }
        confirmLabel="Discard"
        variant="warning"
        onCancel={() => setCloseDirtyTabTarget(null)}
        onConfirm={() => {
          if (closeDirtyTabTarget) {
            removeTabNow(closeDirtyTabTarget);
            setCloseDirtyTabTarget(null);
          }
        }}
      />
    </div>
  );
}
