import { useEffect, useId, useRef, type ReactNode } from "react";
import { FluentCancel } from "@react-symbols/icons/fluent";

const FOCUSABLE_SELECTOR =
  'a[href], button:not([disabled]), textarea:not([disabled]), input:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])';

interface ModalProps {
  open: boolean;
  title: ReactNode;
  onClose: () => void;
  maxWidthClass?: string;
  footer?: ReactNode;
  children: ReactNode;
}

/** Shared accessible modal dialog with Escape-to-close, focus trap, and backdrop dismissal. */
export function Modal({
  open,
  title,
  onClose,
  maxWidthClass = "max-w-lg",
  footer,
  children,
}: ModalProps) {
  const titleId = useId();
  const panelRef = useRef<HTMLDivElement | null>(null);
  const onCloseRef = useRef(onClose);
  useEffect(() => {
    onCloseRef.current = onClose;
  }, [onClose]);

  useEffect(() => {
    if (!open) return;

    const previouslyFocused = document.activeElement as HTMLElement | null;
    const panel = panelRef.current;

    const rafId = window.requestAnimationFrame(() => {
      if (!panel) return;
      const autoFocused = panel.querySelector<HTMLElement>("[autofocus]");
      if (autoFocused) {
        autoFocused.focus();
      } else {
        panel.focus();
      }
    });

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        onCloseRef.current();
        return;
      }

      if (event.key === "Tab" && panel) {
        const focusables = Array.from(
          panel.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)
        ).filter((el) => el.offsetParent !== null);

        if (focusables.length === 0) {
          event.preventDefault();
          panel.focus();
          return;
        }

        const first = focusables[0];
        const last = focusables[focusables.length - 1];
        const active = document.activeElement as HTMLElement | null;

        if (event.shiftKey) {
          if (!active || active === first || !panel.contains(active)) {
            event.preventDefault();
            last.focus();
          }
        } else if (!active || active === last || !panel.contains(active)) {
          event.preventDefault();
          first.focus();
        }
      }
    };

    window.addEventListener("keydown", handleKeyDown);
    return () => {
      window.cancelAnimationFrame(rafId);
      window.removeEventListener("keydown", handleKeyDown);
      if (previouslyFocused && document.contains(previouslyFocused)) {
        previouslyFocused.focus();
      }
    };
  }, [open]);

  if (!open) return null;

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby={titleId}
      onClick={onClose}
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/60 dark:bg-black/75 p-4 backdrop-blur-[2px]"
    >
      <div
        ref={panelRef}
        tabIndex={-1}
        onClick={(e) => e.stopPropagation()}
        className={`w-full ${maxWidthClass} rounded-2xl border border-slate-300 dark:border-slate-700 bg-slate-100 dark:bg-slate-900 shadow-2xl flex flex-col max-h-[85vh] overflow-hidden outline-none`}
      >
        <div className="flex items-center justify-between gap-2 border-b border-slate-300/80 dark:border-slate-800 px-4 py-3 shrink-0">
          <div
            id={titleId}
            className="text-sm font-semibold text-slate-900 dark:text-white min-w-0 truncate"
          >
            {title}
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close modal"
            className="rounded-lg p-1 text-slate-500 hover:bg-slate-200 hover:text-slate-900 dark:text-slate-400 dark:hover:bg-slate-800 dark:hover:text-white transition"
          >
            <FluentCancel className="h-4 w-4" aria-hidden="true" />
          </button>
        </div>

        <div className="flex-1 min-h-0 overflow-auto">{children}</div>

        {footer && (
          <div className="flex items-center justify-end gap-2 border-t border-slate-300/80 dark:border-slate-800 px-4 py-3 shrink-0 bg-slate-200/70 dark:bg-slate-900/80">
            {footer}
          </div>
        )}
      </div>
    </div>
  );
}

interface LogViewerModalProps {
  open: boolean;
  title: ReactNode;
  logs: string;
  onClose: () => void;
}

/** Shared log viewer modal that closes on Escape and auto-scrolls to the newest lines. */
export function LogViewerModal({ open, title, logs, onClose }: LogViewerModalProps) {
  const preRef = useRef<HTMLPreElement | null>(null);

  useEffect(() => {
    if (!open) return;
    const rafId = window.requestAnimationFrame(() => {
      if (preRef.current) {
        preRef.current.scrollTop = preRef.current.scrollHeight;
      }
    });
    return () => window.cancelAnimationFrame(rafId);
  }, [open, logs]);

  return (
    <Modal open={open} title={title} onClose={onClose} maxWidthClass="max-w-3xl">
      <pre
        ref={preRef}
        className="h-full max-h-[72vh] overflow-auto p-4 font-mono text-xs text-slate-800 bg-slate-200/60 dark:text-slate-200 dark:bg-slate-950 whitespace-pre-wrap break-words"
      >
        {logs}
      </pre>
    </Modal>
  );
}

interface ConfirmDialogProps {
  open: boolean;
  title: string;
  message: ReactNode;
  confirmLabel?: string;
  cancelLabel?: string;
  variant?: "danger" | "warning" | "primary";
  busy?: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}

/** Shared confirmation modal for destructive or disruptive operator actions. */
export function ConfirmDialog({
  open,
  title,
  message,
  confirmLabel = "Confirm",
  cancelLabel = "Cancel",
  variant = "danger",
  busy = false,
  onConfirm,
  onCancel,
}: ConfirmDialogProps) {
  const confirmCls =
    variant === "danger"
      ? "bg-rose-600 hover:bg-rose-500 text-white"
      : variant === "warning"
        ? "bg-amber-600 hover:bg-amber-500 text-white"
        : "bg-cyan-600 hover:bg-cyan-500 text-white";

  return (
    <Modal
      open={open}
      title={title}
      onClose={busy ? () => {} : onCancel}
      maxWidthClass="max-w-md"
      footer={
        <>
          <button
            type="button"
            disabled={busy}
            onClick={onCancel}
            className="rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 px-3 py-1.5 text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-700 disabled:opacity-50 transition"
          >
            {cancelLabel}
          </button>
          <button
            type="button"
            disabled={busy}
            onClick={onConfirm}
            className={`rounded-lg px-3.5 py-1.5 text-xs font-medium disabled:opacity-50 transition ${confirmCls}`}
          >
            {busy ? "Working..." : confirmLabel}
          </button>
        </>
      }
    >
      <div className="p-4 text-xs leading-relaxed text-slate-600 dark:text-slate-300">
        {message}
      </div>
    </Modal>
  );
}
