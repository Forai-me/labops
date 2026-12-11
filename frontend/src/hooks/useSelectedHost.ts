import { useCallback, useEffect, useMemo, useState } from "react";
import type { Host } from "../types";

const STORAGE_KEY = "labops.selectedHostId";

function readStoredHostId(): number {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return 0;
    const parsed = Number(raw);
    return Number.isInteger(parsed) && parsed > 0 ? parsed : 0;
  } catch {
    return 0;
  }
}

function writeStoredHostId(hostId: number): void {
  try {
    if (hostId > 0) {
      window.localStorage.setItem(STORAGE_KEY, String(hostId));
    } else {
      window.localStorage.removeItem(STORAGE_KEY);
    }
  } catch {
    // Ignore storage access failures in restricted browser modes
  }
}

export function useSelectedHost(hosts: Host[]) {
  const [storedId, setStoredId] = useState<number>(() => readStoredHostId());

  const selectedHostId = useMemo(() => {
    if (hosts.length === 0) return 0;
    if (hosts.some((h) => h.id === storedId)) return storedId;
    return hosts[0].id;
  }, [hosts, storedId]);

  const selectedHost = useMemo(
    () => hosts.find((h) => h.id === selectedHostId) ?? null,
    [hosts, selectedHostId]
  );

  useEffect(() => {
    if (selectedHostId !== storedId && (hosts.length > 0 || storedId !== 0)) {
      setStoredId(selectedHostId);
      if (selectedHostId > 0) {
        writeStoredHostId(selectedHostId);
      }
    }
  }, [hosts.length, selectedHostId, storedId]);

  const setSelectedHostId = useCallback((hostId: number) => {
    setStoredId(hostId);
    writeStoredHostId(hostId);
  }, []);

  return { selectedHostId, setSelectedHostId, selectedHost };
}
