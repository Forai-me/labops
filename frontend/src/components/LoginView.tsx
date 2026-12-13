import { FormEvent, useEffect, useRef, useState } from "react";
import { FluentLock } from "@react-symbols/icons/fluent";
import { ShieldCheck } from "lucide-react";
import { ApiError, apiLogin } from "../api";
import type { AuthUser } from "../types";

interface LoginViewProps {
  onSuccess: (user: AuthUser) => void;
}

export function LoginView({ onSuccess }: LoginViewProps) {
  const [username, setUsername] = useState("admin");
  const [password, setPassword] = useState("");
  const [totpCode, setTotpCode] = useState("");
  const [needs2FA, setNeeds2FA] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const totpInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (needs2FA) {
      totpInputRef.current?.focus();
    }
  }, [needs2FA]);

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    setError(null);
    setLoading(true);
    try {
      const user = await apiLogin(username, password, totpCode);
      onSuccess(user);
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Login failed";
      if (err instanceof ApiError && err.totpRequired) {
        const firstPrompt = !needs2FA && !totpCode.trim();
        setNeeds2FA(true);
        setError(firstPrompt ? null : msg);
      } else {
        setError(msg);
      }
    } finally {
      setLoading(false);
    }
  }

  return (
    <div className="min-h-[100dvh] flex items-center justify-center p-4 bg-slate-200 dark:bg-slate-950 overflow-y-auto">
      <div className="w-full max-w-sm rounded-2xl border border-slate-300 dark:border-slate-800 bg-slate-100 dark:bg-slate-900 p-6 shadow-xl">
        <div className="flex items-center gap-3">
          <img
            src="/logo.png"
            alt="LabOps"
            className="h-11 w-11 rounded-xl ring-1 ring-slate-200 dark:ring-slate-700/80 shadow-md"
          />
          <div>
            <h1 className="text-xl font-bold text-slate-900 dark:text-white">LabOps</h1>
            <p className="text-xs text-slate-500 dark:text-slate-400">Homelab Console</p>
          </div>
        </div>

        <form onSubmit={handleSubmit} className="mt-6 space-y-4">
          <div>
            <label
              htmlFor="login-username"
              className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5"
            >
              Username
            </label>
            <input
              id="login-username"
              type="text"
              value={username}
              onChange={(e) => setUsername(e.target.value)}
              autoComplete="username"
              required
              className="w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 px-3 py-2.5 text-sm text-slate-900 dark:text-white focus:border-cyan-500 focus:outline-none focus-visible:ring-2 focus-visible:ring-cyan-500/60"
            />
          </div>

          <div>
            <label
              htmlFor="login-password"
              className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5"
            >
              Password
            </label>
            <input
              id="login-password"
              type="password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              autoComplete="current-password"
              required
              className="w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 px-3 py-2.5 text-sm text-slate-900 dark:text-white focus:border-cyan-500 focus:outline-none focus-visible:ring-2 focus-visible:ring-cyan-500/60"
            />
          </div>

          {needs2FA && (
            <div>
              <label
                htmlFor="login-totp"
                className="flex items-center gap-1.5 text-xs font-medium text-cyan-700 dark:text-cyan-300 mb-1.5"
              >
                <ShieldCheck className="h-3.5 w-3.5" aria-hidden="true" />
                2FA Code (Authenticator)
              </label>
              <input
                id="login-totp"
                ref={totpInputRef}
                type="text"
                inputMode="numeric"
                autoComplete="one-time-code"
                placeholder="123456"
                value={totpCode}
                onChange={(e) => setTotpCode(e.target.value)}
                required
                className="w-full rounded-lg border border-cyan-500/70 dark:border-cyan-600/60 bg-slate-50 dark:bg-slate-950 px-3 py-2.5 font-mono text-sm text-slate-900 dark:text-white focus:border-cyan-500 dark:focus:border-cyan-400 focus:outline-none focus-visible:ring-2 focus-visible:ring-cyan-500/60"
              />
            </div>
          )}

          {error && (
            <div className="rounded-lg border border-rose-300 dark:border-rose-500/30 bg-rose-50 dark:bg-rose-950/50 px-3 py-2 text-xs text-rose-700 dark:text-rose-300">
              {error}
            </div>
          )}

          <button
            type="submit"
            disabled={loading}
            className="w-full inline-flex items-center justify-center gap-2 rounded-lg bg-cyan-600 px-4 py-2.5 text-sm font-medium text-white hover:bg-cyan-500 disabled:opacity-50 transition"
          >
            <FluentLock className="h-4 w-4" aria-hidden="true" />
            {loading ? "Signing in..." : "Sign in"}
          </button>
        </form>
      </div>
    </div>
  );
}
