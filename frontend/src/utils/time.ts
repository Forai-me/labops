const NAIVE_SQLITE_OR_ISO_RE = /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}(\.\d+)?$/;

/**
 * Convert a UTC ISO-8601 (`Z` / offset) or legacy SQLite UTC timestamp
 * (`YYYY-MM-DD HH:MM:SS`) into the browser's local date/time string.
 */
export function formatUtcToLocal(
  value: string | null | undefined,
  options?: Intl.DateTimeFormatOptions
): string {
  if (!value) return "—";
  const trimmed = value.trim();
  if (!trimmed) return "—";

  const normalized = NAIVE_SQLITE_OR_ISO_RE.test(trimmed)
    ? `${trimmed.replace(" ", "T")}Z`
    : trimmed;

  const date = new Date(normalized);
  if (Number.isNaN(date.getTime())) {
    return trimmed;
  }
  return date.toLocaleString(undefined, options);
}
