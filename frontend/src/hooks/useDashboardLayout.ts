import { useCallback, useState } from "react";

export type DashboardLayoutMode = "hero" | "compact";

const STORAGE_KEY = "labops.dashboardLayout";

export function readDashboardLayout(): DashboardLayoutMode {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (raw === "compact" || raw === "hero") return raw;
  } catch {
    // ignore storage errors
  }
  return "hero";
}

export function useDashboardLayout(): {
  layout: DashboardLayoutMode;
  setLayout: (next: DashboardLayoutMode) => void;
} {
  const [layout, setLayoutState] = useState<DashboardLayoutMode>(() => readDashboardLayout());

  const setLayout = useCallback((next: DashboardLayoutMode) => {
    setLayoutState(next);
    try {
      window.localStorage.setItem(STORAGE_KEY, next);
    } catch {
      // ignore storage errors
    }
  }, []);

  return { layout, setLayout };
}
