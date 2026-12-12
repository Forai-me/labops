import { FormEvent, useEffect, useState } from "react";
import { Check, Copy, ShieldCheck } from "lucide-react";
import QRCode from "qrcode";
import {
  api2FADisable,
  api2FAEnable,
  api2FASetup,
  api2FAStatus,
  isAbortError,
} from "../../api";
import type { TwoFactorSetup } from "../../types";
import { copyToClipboard, INPUT_CLS } from "./shared";

export function SecurityTab() {
  const [tfaEnabled, setTfaEnabled] = useState(false);
  const [tfaSetup, setTfaSetup] = useState<TwoFactorSetup | null>(null);
  const [qrDataUrl, setQrDataUrl] = useState<string | null>(null);
  const [copiedSecret, setCopiedSecret] = useState(false);
  const [tfaCode, setTfaCode] = useState("");
  const [tfaMessage, setTfaMessage] = useState<string | null>(null);
  const [tfaError, setTfaError] = useState<string | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    api2FAStatus(controller.signal)
      .then((res) => {
        if (!controller.signal.aborted) setTfaEnabled(res.enabled);
      })
      .catch((err) => {
        if (isAbortError(err) || controller.signal.aborted) return;
        setTfaError(err instanceof Error ? err.message : "Failed to load 2FA status");
      });
    return () => controller.abort();
  }, []);

  useEffect(() => {
    let cancelled = false;
    if (!tfaSetup?.otpauth_uri) {
      setQrDataUrl(null);
      return;
    }
    QRCode.toDataURL(tfaSetup.otpauth_uri, {
      width: 200,
      margin: 2,
      errorCorrectionLevel: "M",
      color: { dark: "#0f172a", light: "#ffffff" },
    })
      .then((url) => {
        if (!cancelled) setQrDataUrl(url);
      })
      .catch(() => {
        if (!cancelled) setQrDataUrl(null);
      });
    return () => {
      cancelled = true;
    };
  }, [tfaSetup]);

  async function handleStart2FA() {
    setTfaMessage(null);
    setTfaError(null);
    setCopiedSecret(false);
    try {
      const setup = await api2FASetup();
      setTfaSetup(setup);
    } catch (err) {
      setTfaError(err instanceof Error ? err.message : "Failed to start 2FA setup");
    }
  }

  async function handleCopySecret() {
    if (!tfaSetup?.secret) return;
    const ok = await copyToClipboard(tfaSetup.secret);
    if (ok) {
      setCopiedSecret(true);
      window.setTimeout(() => setCopiedSecret(false), 2000);
    }
  }

  async function handleEnable2FA(e: FormEvent) {
    e.preventDefault();
    setTfaMessage(null);
    setTfaError(null);
    try {
      await api2FAEnable(tfaCode);
      setTfaEnabled(true);
      setTfaSetup(null);
      setTfaCode("");
      setTfaMessage("Two-factor authentication is now enabled.");
    } catch (err) {
      setTfaError(err instanceof Error ? err.message : "Invalid code");
    }
  }

  async function handleDisable2FA(e: FormEvent) {
    e.preventDefault();
    setTfaMessage(null);
    setTfaError(null);
    try {
      await api2FADisable(tfaCode);
      setTfaEnabled(false);
      setTfaCode("");
      setTfaMessage("Two-factor authentication has been disabled.");
    } catch (err) {
      setTfaError(err instanceof Error ? err.message : "Invalid code");
    }
  }

  return (
    <section className="max-w-2xl rounded-2xl border border-slate-300/90 dark:border-slate-800 bg-slate-100 dark:bg-slate-900 p-5 space-y-4 shadow-sm dark:shadow-none">
      <div className="flex items-center justify-between gap-2">
        <div>
          <h2 className="text-base font-semibold text-slate-900 dark:text-white flex items-center gap-2">
            <ShieldCheck className="h-4 w-4 text-emerald-600 dark:text-emerald-400" aria-hidden="true" />
            Two-Factor Authentication (TOTP)
          </h2>
          <p className="text-xs text-slate-500 dark:text-slate-400">
            Scan the QR code locally generated in your browser with Google Authenticator, Aegis,
            1Password, or Bitwarden.
          </p>
        </div>
        <span
          className={`rounded-full px-2.5 py-0.5 text-xs font-medium shrink-0 ${
            tfaEnabled
              ? "bg-emerald-100 text-emerald-700 dark:bg-emerald-950 dark:text-emerald-400"
              : "bg-slate-200/80 text-slate-600 dark:bg-slate-800 dark:text-slate-400"
          }`}
        >
          {tfaEnabled ? "Enabled" : "Disabled"}
        </span>
      </div>

      {tfaMessage && (
        <div className="rounded-xl border border-cyan-300 dark:border-cyan-800/60 bg-cyan-50 dark:bg-cyan-950/40 px-3 py-2 text-xs text-cyan-800 dark:text-cyan-300">
          {tfaMessage}
        </div>
      )}
      {tfaError && (
        <div className="rounded-xl border border-rose-300 dark:border-rose-900/50 bg-rose-50 dark:bg-rose-950/50 px-3 py-2 text-xs text-rose-700 dark:text-rose-300">
          {tfaError}
        </div>
      )}

      {!tfaEnabled && !tfaSetup && (
        <button
          type="button"
          onClick={() => void handleStart2FA()}
          className="rounded-lg bg-cyan-600 px-3.5 py-2 text-xs font-medium text-white hover:bg-cyan-500 transition"
        >
          Set up TOTP 2FA
        </button>
      )}

      {!tfaEnabled && tfaSetup && (
        <form onSubmit={(e) => void handleEnable2FA(e)} className="space-y-4 text-xs">
          <div className="flex flex-col sm:flex-row items-center sm:items-start gap-4 rounded-xl border border-slate-300/90 dark:border-slate-800 bg-slate-200/60 dark:bg-slate-950 p-4">
            {qrDataUrl && (
              <div className="rounded-xl bg-white p-2.5 ring-1 ring-slate-300 shadow-sm shrink-0">
                <img
                  src={qrDataUrl}
                  alt="TOTP 2FA QR Code"
                  className="h-44 w-44 block"
                />
              </div>
            )}
            <div className="space-y-2.5 min-w-0 flex-1 w-full">
              <div className="text-slate-600 dark:text-slate-300 font-medium">
                1. Scan this QR code in your authenticator app, or copy the setup key manually:
              </div>
              <div className="flex items-center gap-2">
                <code className="flex-1 rounded-lg border border-slate-300/90 dark:border-slate-800 bg-slate-100 dark:bg-slate-900 px-3 py-2 font-mono text-xs text-amber-700 dark:text-amber-300 break-all select-all">
                  {tfaSetup.secret}
                </code>
                <button
                  type="button"
                  onClick={() => void handleCopySecret()}
                  className="shrink-0 inline-flex items-center gap-1 rounded-lg border border-slate-300 dark:border-slate-700 bg-slate-200/80 dark:bg-slate-800 px-2.5 py-2 text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-300/70 dark:hover:bg-slate-700 transition"
                >
                  {copiedSecret ? (
                    <>
                      <Check className="h-3.5 w-3.5 text-emerald-500" aria-hidden="true" />
                      Copied
                    </>
                  ) : (
                    <>
                      <Copy className="h-3.5 w-3.5" aria-hidden="true" />
                      Copy
                    </>
                  )}
                </button>
              </div>
              <p className="text-[11px] text-slate-500">
                Generated completely offline in your browser from the server provisioning URI.
              </p>
            </div>
          </div>

          <div className="flex flex-wrap gap-2">
            <input
              type="text"
              inputMode="numeric"
              autoComplete="one-time-code"
              aria-label="6-digit verification code"
              placeholder="Enter 6-digit verification code"
              value={tfaCode}
              onChange={(e) => setTfaCode(e.target.value)}
              required
              className={`flex-1 min-w-[180px] font-mono ${INPUT_CLS}`}
            />
            <button
              type="submit"
              className="rounded-lg bg-emerald-600 px-4 py-2 font-medium text-white hover:bg-emerald-500 transition"
            >
              Verify & Enable
            </button>
            <button
              type="button"
              onClick={() => {
                setTfaSetup(null);
                setTfaCode("");
                setTfaError(null);
              }}
              className="rounded-lg border border-slate-300 dark:border-slate-700 px-3 py-2 text-slate-700 dark:text-slate-300 hover:bg-slate-200/80 dark:hover:bg-slate-800 transition"
            >
              Cancel
            </button>
          </div>
        </form>
      )}

      {tfaEnabled && (
        <form onSubmit={(e) => void handleDisable2FA(e)} className="flex flex-wrap gap-2 text-xs max-w-md">
          <input
            type="text"
            inputMode="numeric"
            autoComplete="one-time-code"
            aria-label="Current 6-digit 2FA code"
            placeholder="Current 6-digit code"
            value={tfaCode}
            onChange={(e) => setTfaCode(e.target.value)}
            required
            className={`flex-1 min-w-[160px] font-mono ${INPUT_CLS}`}
          />
          <button
            type="submit"
            className="rounded-lg bg-rose-600 px-3.5 py-2 font-medium text-white hover:bg-rose-500 transition"
          >
            Disable 2FA
          </button>
        </form>
      )}
    </section>
  );
}
