import { FormEvent, useCallback, useEffect, useRef, useState } from "react";
import { FluentAdd, FluentTrash } from "@react-symbols/icons/fluent";
import { Check, Copy, KeyRound, LogOut, RefreshCw, ShieldCheck } from "lucide-react";
import QRCode from "qrcode";
import {
  api2FADisable,
  api2FAEnable,
  api2FARegenerateRecovery,
  api2FASetup,
  api2FAStatus,
  apiCreateToken,
  apiListTokens,
  apiRevokeAllSessions,
  apiRevokeToken,
  isAbortError,
} from "../../api";
import type { ApiToken, ApiTokenCreated, TwoFactorSetup } from "../../types";
import { formatUtcToLocal } from "../../utils/time";
import { ConfirmDialog } from "../Modal";
import { copyToClipboard, INPUT_CLS } from "./shared";

export function SecurityTab() {
  // --- 2FA state ---
  const [tfaEnabled, setTfaEnabled] = useState(false);
  const [recoveryRemaining, setRecoveryRemaining] = useState<number>(0);
  const [recoveryCodes, setRecoveryCodes] = useState<string[] | null>(null);
  const [copiedRecovery, setCopiedRecovery] = useState(false);
  const [tfaSetup, setTfaSetup] = useState<TwoFactorSetup | null>(null);
  const [qrDataUrl, setQrDataUrl] = useState<string | null>(null);
  const [copiedSecret, setCopiedSecret] = useState(false);
  const [tfaCode, setTfaCode] = useState("");
  const [tfaMessage, setTfaMessage] = useState<string | null>(null);
  const [tfaError, setTfaError] = useState<string | null>(null);
  const [confirmRevokeSessions, setConfirmRevokeSessions] = useState(false);
  const [revokingSessions, setRevokingSessions] = useState(false);
  const [sessionsMessage, setSessionsMessage] = useState<string | null>(null);

  // --- Read-only API Tokens (Homepage /api/summary) state ---
  const [tokens, setTokens] = useState<ApiToken[]>([]);
  const [loadingTokens, setLoadingTokens] = useState(false);
  const [tokenName, setTokenName] = useState("");
  const [creatingToken, setCreatingToken] = useState(false);
  const [createdToken, setCreatedToken] = useState<ApiTokenCreated | null>(null);
  const [copiedToken, setCopiedToken] = useState(false);
  const [copiedSnippet, setCopiedSnippet] = useState(false);
  const [tokenError, setTokenError] = useState<string | null>(null);
  const [revokeTarget, setRevokeTarget] = useState<ApiToken | null>(null);
  const tokensAbortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    api2FAStatus(controller.signal)
      .then((res) => {
        if (!controller.signal.aborted) {
          setTfaEnabled(res.enabled);
          setRecoveryRemaining(res.recovery_codes_remaining ?? 0);
        }
      })
      .catch((err) => {
        if (isAbortError(err) || controller.signal.aborted) return;
        setTfaError(err instanceof Error ? err.message : "Failed to load 2FA status");
      });
    return () => controller.abort();
  }, []);

  const loadTokens = useCallback(async () => {
    tokensAbortRef.current?.abort();
    const controller = new AbortController();
    tokensAbortRef.current = controller;
    setLoadingTokens(true);
    setTokenError(null);
    try {
      const list = await apiListTokens(controller.signal);
      if (!controller.signal.aborted) setTokens(list);
    } catch (err) {
      if (isAbortError(err) || controller.signal.aborted) return;
      setTokenError(err instanceof Error ? err.message : "Failed to load API tokens");
    } finally {
      if (tokensAbortRef.current === controller) setLoadingTokens(false);
    }
  }, []);

  useEffect(() => {
    void loadTokens();
    return () => tokensAbortRef.current?.abort();
  }, [loadTokens]);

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
      const res = await api2FAEnable(tfaCode);
      setTfaEnabled(true);
      setTfaSetup(null);
      setTfaCode("");
      if (res.recovery_codes && res.recovery_codes.length > 0) {
        setRecoveryCodes(res.recovery_codes);
        setRecoveryRemaining(res.recovery_codes.length);
      }
      setTfaMessage("Two-factor authentication is now enabled. Save your recovery codes below.");
    } catch (err) {
      setTfaError(err instanceof Error ? err.message : "Invalid code");
    }
  }

  async function handleRegenerateRecovery() {
    if (!tfaCode.trim()) return;
    setTfaMessage(null);
    setTfaError(null);
    try {
      const res = await api2FARegenerateRecovery(tfaCode);
      setRecoveryCodes(res.recovery_codes);
      setRecoveryRemaining(res.recovery_codes.length);
      setTfaCode("");
      setTfaMessage("Generated 8 fresh recovery codes (previous codes are invalidated).");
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
      setRecoveryCodes(null);
      setRecoveryRemaining(0);
      setTfaCode("");
      setTfaMessage("Two-factor authentication has been disabled.");
    } catch (err) {
      setTfaError(err instanceof Error ? err.message : "Invalid code");
    }
  }

  async function handleRevokeAllSessions() {
    setRevokingSessions(true);
    setSessionsMessage(null);
    try {
      await apiRevokeAllSessions();
      setConfirmRevokeSessions(false);
      setSessionsMessage("Signed out all other active sessions. Your current session remains active.");
    } catch (err) {
      setTfaError(err instanceof Error ? err.message : "Failed to revoke sessions");
      setConfirmRevokeSessions(false);
    } finally {
      setRevokingSessions(false);
    }
  }

  async function handleCreateToken(e: FormEvent) {
    e.preventDefault();
    if (!tokenName.trim()) return;
    setCreatingToken(true);
    setTokenError(null);
    setCopiedToken(false);
    try {
      const created = await apiCreateToken(tokenName.trim());
      setCreatedToken(created);
      setTokenName("");
      await loadTokens();
    } catch (err) {
      setTokenError(err instanceof Error ? err.message : "Failed to create API token");
    } finally {
      setCreatingToken(false);
    }
  }

  async function confirmRevokeToken() {
    if (!revokeTarget) return;
    const target = revokeTarget;
    setRevokeTarget(null);
    setTokenError(null);
    try {
      await apiRevokeToken(target.id);
      if (createdToken?.id === target.id) setCreatedToken(null);
      await loadTokens();
    } catch (err) {
      setTokenError(err instanceof Error ? err.message : "Failed to revoke token");
    }
  }

  const origin =
    typeof window !== "undefined" ? window.location.origin : "https://labops.example.com";
  const homepageSnippet = `- LabOps:
    icon: ${origin}/logo-transparent.png
    href: ${origin}
    widget:
      type: customapi
      url: ${origin}/api/summary # or http://labops:8000/api/summary on a shared Docker network
      headers:
        Authorization: Bearer ${createdToken?.token ?? "<YOUR_LABOPS_TOKEN>"}
      mappings:
        - field: hosts_online
          label: Nodes Online
        - field: containers_running
          label: Containers
        - field: max_temp_c
          label: Max Temp
          suffix: "°C"`;

  return (
    <div className="space-y-5 max-w-2xl">
      {/* ================= TOTP 2FA CARD ================= */}
      <section className="rounded-2xl border border-slate-300/90 dark:border-slate-800 bg-slate-100 dark:bg-slate-900 p-5 space-y-4 shadow-sm dark:shadow-none">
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

        {recoveryCodes && recoveryCodes.length > 0 && (
          <div className="rounded-xl border border-amber-300 dark:border-amber-700/60 bg-amber-50 dark:bg-amber-950/35 p-3.5 space-y-2.5 text-xs">
            <div className="flex items-center justify-between gap-2">
              <span className="font-semibold text-amber-900 dark:text-amber-200">
                Single-Use Recovery Codes (save now — shown once)
              </span>
              <button
                type="button"
                onClick={async () => {
                  const ok = await copyToClipboard(recoveryCodes.join("\n"));
                  if (ok) {
                    setCopiedRecovery(true);
                    window.setTimeout(() => setCopiedRecovery(false), 2000);
                  }
                }}
                className="inline-flex items-center gap-1 rounded-lg border border-amber-400/60 dark:border-amber-700 bg-white/80 dark:bg-slate-900 px-2 py-1 text-[11px] font-medium text-amber-900 dark:text-amber-200"
              >
                {copiedRecovery ? (
                  <Check className="h-3 w-3 text-emerald-500" aria-hidden="true" />
                ) : (
                  <Copy className="h-3 w-3" aria-hidden="true" />
                )}
                {copiedRecovery ? "Copied" : "Copy All"}
              </button>
            </div>
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-1.5 font-mono text-[11px]">
              {recoveryCodes.map((code) => (
                <code
                  key={code}
                  className="rounded border border-amber-300/70 dark:border-amber-800/70 bg-white dark:bg-slate-950 px-2 py-1 text-center text-slate-900 dark:text-amber-200 select-all"
                >
                  {code}
                </code>
              ))}
            </div>
          </div>
        )}

        {tfaEnabled && (
          <div className="space-y-3">
            <div className="text-[11px] text-slate-500 dark:text-slate-400">
              Recovery codes remaining:{" "}
              <span className="font-semibold text-slate-900 dark:text-white">
                {recoveryRemaining}
              </span>
            </div>
            <form
              onSubmit={(e) => void handleDisable2FA(e)}
              className="flex flex-wrap gap-2 text-xs"
            >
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
                type="button"
                disabled={!tfaCode.trim()}
                onClick={() => void handleRegenerateRecovery()}
                className="inline-flex items-center gap-1 rounded-lg border border-slate-300 dark:border-slate-700 bg-slate-200/80 dark:bg-slate-800 px-3 py-2 font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-300/80 dark:hover:bg-slate-700 disabled:opacity-40 transition"
              >
                <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
                New Recovery Codes
              </button>
              <button
                type="submit"
                className="rounded-lg bg-rose-600 px-3.5 py-2 font-medium text-white hover:bg-rose-500 transition"
              >
                Disable 2FA
              </button>
            </form>
          </div>
        )}
      </section>

      {/* ================= ACTIVE SESSIONS CARD ================= */}
      <section className="rounded-2xl border border-slate-300/90 dark:border-slate-800 bg-slate-100 dark:bg-slate-900 p-5 space-y-3 shadow-sm dark:shadow-none">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="text-base font-semibold text-slate-900 dark:text-white flex items-center gap-2">
              <LogOut className="h-4 w-4 text-amber-600 dark:text-amber-400" aria-hidden="true" />
              Active Sessions
            </h2>
            <p className="text-xs text-slate-500 dark:text-slate-400">
              Immediately invalidate all other browser sessions across phones and laptops.
            </p>
          </div>
          <button
            type="button"
            onClick={() => setConfirmRevokeSessions(true)}
            className="rounded-lg border border-rose-300 dark:border-rose-800/70 bg-rose-50 dark:bg-rose-950/40 px-3 py-1.5 text-xs font-medium text-rose-700 dark:text-rose-300 hover:bg-rose-100 dark:hover:bg-rose-900/50 transition"
          >
            Sign Out All Other Sessions
          </button>
        </div>
        {sessionsMessage && (
          <div className="rounded-xl border border-cyan-300 dark:border-cyan-800/60 bg-cyan-50 dark:bg-cyan-950/40 px-3 py-2 text-xs text-cyan-800 dark:text-cyan-300">
            {sessionsMessage}
          </div>
        )}
      </section>

      {/* ================= API TOKENS (HOMEPAGE) CARD ================= */}
      <section className="rounded-2xl border border-slate-300/90 dark:border-slate-800 bg-slate-100 dark:bg-slate-900 p-5 space-y-4 shadow-sm dark:shadow-none">
        <div>
          <h2 className="text-base font-semibold text-slate-900 dark:text-white flex items-center gap-2">
            <KeyRound className="h-4 w-4 text-cyan-600 dark:text-cyan-400" aria-hidden="true" />
            Read-Only API Tokens (Homepage)
          </h2>
          <p className="text-xs text-slate-500 dark:text-slate-400">
            Create Bearer tokens strictly scoped to{" "}
            <code className="font-mono text-slate-700 dark:text-slate-300">GET /api/summary</code>{" "}
            for Homepage <code className="font-mono">customapi</code> widgets without requiring 2FA
            sessions.
          </p>
        </div>

        <form onSubmit={(e) => void handleCreateToken(e)} className="flex flex-wrap gap-2 text-xs">
          <input
            aria-label="API token name"
            placeholder="Token name (e.g. Homepage Widget)"
            value={tokenName}
            onChange={(e) => setTokenName(e.target.value)}
            required
            maxLength={64}
            className={`flex-1 min-w-[200px] ${INPUT_CLS}`}
          />
          <button
            type="submit"
            disabled={creatingToken}
            className="inline-flex items-center gap-1.5 rounded-lg bg-cyan-600 px-3.5 py-2 font-medium text-white hover:bg-cyan-500 disabled:opacity-50 transition"
          >
            <FluentAdd className="h-3.5 w-3.5" aria-hidden="true" />
            {creatingToken ? "Creating..." : "Create Token"}
          </button>
        </form>

        {tokenError && (
          <div className="rounded-xl border border-rose-300 dark:border-rose-900/50 bg-rose-50 dark:bg-rose-950/50 px-3 py-2 text-xs text-rose-700 dark:text-rose-300">
            {tokenError}
          </div>
        )}

        {createdToken && (
          <div className="rounded-xl border border-emerald-300 dark:border-emerald-800/60 bg-emerald-50 dark:bg-emerald-950/35 p-3.5 space-y-2 text-xs">
            <div className="font-semibold text-emerald-800 dark:text-emerald-300">
              Token created: {createdToken.name}
            </div>
            <p className="text-[11px] text-emerald-700 dark:text-emerald-400">
              Copy this token now — it is shown once and stored only as a SHA-256 hash.
            </p>
            <div className="flex items-center gap-2">
              <code className="flex-1 rounded-lg border border-emerald-300/80 dark:border-emerald-800 bg-slate-100 dark:bg-slate-950 px-3 py-2 font-mono text-xs text-slate-900 dark:text-emerald-200 break-all select-all">
                {createdToken.token}
              </code>
              <button
                type="button"
                onClick={async () => {
                  const ok = await copyToClipboard(createdToken.token);
                  if (ok) {
                    setCopiedToken(true);
                    window.setTimeout(() => setCopiedToken(false), 2000);
                  }
                }}
                className="shrink-0 inline-flex items-center gap-1 rounded-lg border border-slate-300 dark:border-slate-700 bg-slate-200/80 dark:bg-slate-800 px-2.5 py-2 text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-300/70 dark:hover:bg-slate-700 transition"
              >
                {copiedToken ? (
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
          </div>
        )}

        {loadingTokens && tokens.length === 0 ? (
          <p className="text-xs text-slate-500">Loading tokens...</p>
        ) : tokens.length === 0 ? (
          <p className="text-xs text-slate-500 dark:text-slate-400">
            No read-only API tokens created yet.
          </p>
        ) : (
          <div className="space-y-2">
            {tokens.map((t) => (
              <div
                key={t.id}
                className="flex items-center justify-between gap-2 rounded-xl border border-slate-300/90 dark:border-slate-800 bg-slate-200/60 dark:bg-slate-950 px-3 py-2.5 text-xs"
              >
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-semibold text-slate-900 dark:text-white">{t.name}</span>
                    <code className="rounded bg-slate-200 dark:bg-slate-800 px-1.5 py-0.5 font-mono text-[10px] text-slate-700 dark:text-slate-300">
                      {t.token_prefix}…
                    </code>
                    <span className="rounded bg-cyan-100 dark:bg-cyan-950 px-1.5 py-0.5 font-mono text-[10px] text-cyan-800 dark:text-cyan-300">
                      {t.scope}
                    </span>
                  </div>
                  <div className="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5">
                    Created {formatUtcToLocal(t.created_at)} ·{" "}
                    {t.last_used_at
                      ? `Last used ${formatUtcToLocal(t.last_used_at)}`
                      : "Never used"}
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => setRevokeTarget(t)}
                  title="Revoke token"
                  aria-label={`Revoke token ${t.name}`}
                  className="shrink-0 rounded-lg p-1.5 text-slate-500 hover:bg-rose-100 hover:text-rose-700 dark:text-slate-400 dark:hover:bg-rose-950 dark:hover:text-rose-400 transition"
                >
                  <FluentTrash className="h-3.5 w-3.5" aria-hidden="true" />
                </button>
              </div>
            ))}
          </div>
        )}

        <details className="rounded-xl border border-slate-300/90 dark:border-slate-800 bg-slate-200/60 dark:bg-slate-950 px-3.5 py-2.5 text-xs">
          <summary className="cursor-pointer font-medium text-slate-700 dark:text-slate-200 select-none">
            Homepage <code className="font-mono">services.yaml</code> example
          </summary>
          <div className="mt-2.5 space-y-2">
            <pre className="rounded-lg border border-slate-300/80 dark:border-slate-800 bg-slate-100 dark:bg-slate-900 p-3 font-mono text-[11px] text-slate-800 dark:text-slate-200 overflow-x-auto">
              {homepageSnippet}
            </pre>
            <button
              type="button"
              onClick={async () => {
                const ok = await copyToClipboard(homepageSnippet);
                if (ok) {
                  setCopiedSnippet(true);
                  window.setTimeout(() => setCopiedSnippet(false), 2000);
                }
              }}
              className="inline-flex items-center gap-1 rounded-lg border border-slate-300 dark:border-slate-700 bg-slate-100 dark:bg-slate-900 px-2.5 py-1 text-[11px] font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-200/80 dark:hover:bg-slate-800 transition"
            >
              {copiedSnippet ? (
                <>
                  <Check className="h-3 w-3 text-emerald-500" aria-hidden="true" />
                  Snippet copied
                </>
              ) : (
                <>
                  <Copy className="h-3 w-3" aria-hidden="true" />
                  Copy YAML snippet
                </>
              )}
            </button>
          </div>
        </details>
      </section>

      <ConfirmDialog
        open={confirmRevokeSessions}
        title="Sign out all other sessions?"
        message="All other signed-in browsers and devices will be logged out immediately. Your current browser stays signed in."
        confirmLabel="Sign Out Others"
        variant="warning"
        busy={revokingSessions}
        onCancel={() => setConfirmRevokeSessions(false)}
        onConfirm={() => void handleRevokeAllSessions()}
      />

      <ConfirmDialog
        open={revokeTarget !== null}
        title="Revoke API token?"
        message={
          revokeTarget ? (
            <>
              Revoke read-only token{" "}
              <span className="font-semibold text-slate-900 dark:text-white">
                {revokeTarget.name}
              </span>{" "}
              (<span className="font-mono">{revokeTarget.token_prefix}…</span>)? Any Homepage
              widget using it will immediately receive HTTP 401.
            </>
          ) : null
        }
        confirmLabel="Revoke Token"
        variant="danger"
        onCancel={() => setRevokeTarget(null)}
        onConfirm={() => void confirmRevokeToken()}
      />
    </div>
  );
}
