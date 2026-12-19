import type { HostInput } from "../../types";

export type SettingsSubTab =
  | "hosts"
  | "wol"
  | "security"
  | "commands"
  | "protected"
  | "appearance"
  | "audit";

export const EMPTY_HOST_FORM: HostInput = {
  name: "",
  hostname: "",
  port: 22,
  username: "user",
  description: "",
  os_family: "linux",
  has_docker: false,
  has_proxmox: false,
  has_gpio: false,
  auto_probe: true,
};

export const INPUT_CLS =
  "rounded-lg border border-slate-300 dark:border-slate-700 bg-slate-200/60 dark:bg-slate-950 px-3 py-2 text-xs text-slate-900 dark:text-white focus:border-cyan-500 focus:outline-none focus-visible:ring-2 focus-visible:ring-cyan-500/60";

export function copyToClipboard(text: string): Promise<boolean> {
  if (window.isSecureContext && navigator.clipboard?.writeText) {
    return navigator.clipboard
      .writeText(text)
      .then(() => true)
      .catch(() => false);
  }
  const textarea = document.createElement("textarea");
  textarea.value = text;
  textarea.setAttribute("readonly", "");
  textarea.style.position = "fixed";
  textarea.style.opacity = "0";
  document.body.appendChild(textarea);
  textarea.select();
  let ok = false;
  try {
    ok = document.execCommand("copy");
  } catch {
    ok = false;
  } finally {
    document.body.removeChild(textarea);
  }
  return Promise.resolve(ok);
}
