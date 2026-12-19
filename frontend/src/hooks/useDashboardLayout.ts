import { useCallback, useState } from "react";

export type DashboardLayoutMode = "hero" | "compact";

const LAYOUT_KEY = "labops.dashboardLayout";
const FEATURED_HOST_KEY = "labops.featuredHostId";

export function readDashboardLayout(): DashboardLayoutMode {
  try {
    const raw = window.localStorage.getItem(LAYOUT_KEY);
    if (raw === "compact" || raw === "hero") return raw;
  } catch {
    // ignore storage errors
  }
  return "hero";
}

export function readFeaturedHostId(): number | null {
  try {
    const raw = window.localStorage.getItem(FEATURED_HOST_KEY);
    if (!raw || raw === "auto") return null;
    const parsed = Number(raw);
    if (Number.isInteger(parsed) && parsed > 0) return parsed;
  } catch {
    // ignore storage errors
  }
  return null;
}

export function useDashboardLayout(): {
  layout: DashboardLayoutMode;
  featuredHostId: number | null;
  setLayout: (next: DashboardLayoutMode) => void;
  setFeaturedHostId: (next: number | null) => void;
} {
  const [layout, setLayoutState] = useState<DashboardLayoutMode>(() => readDashboardLayout());
  const [featuredHostId, setFeaturedHostIdState] = useState<number | null>(() =>
    readFeaturedHostId()
  );

  const setLayout = useCallback((next: DashboardLayoutMode) => {
    setLayoutState(next);
    try {
      window.localStorage.setItem(LAYOUT_KEY, next);
    } catch {
      // ignore storage errors
    }
  }, []);

  const setFeaturedHostId = useCallback((next: number | null) => {
    setFeaturedHostIdState(next);
    try {
      window.localStorage.setItem(FEATURED_HOST_KEY, next === null ? "auto" : String(next));
    } catch {
      // ignore storage errors
    }
  }, []);

  return { layout, featuredHostId, setLayout, setFeaturedHostId };
}
