import type {
  ApiToken,
  ApiTokenCreated,
  AuditEntry,
  AuthUser,
  ComposeAction,
  ComposeStack,
  DiffResponse,
  DockerContainer,
  FileBackup,
  FileBookmark,
  FileEntry,
  FileReadResponse,
  GpioLiveResponse,
  GpioPin,
  Host,
  HostHealth,
  HostInput,
  HostTestResult,
  PowerAction,
  ProtectedPath,
  ProxmoxAction,
  ProxmoxGuest,
  ProxmoxGuestType,
  QuickCommand,
  QuickCommandInput,
  SshPublicKeyInfo,
  SystemdService,
  SystemdTimer,
  SystemUpdates,
  TwoFactorSetup,
  ValidateResponse,
  WolDevice,
  WolDeviceInput,
  WolProbeResult,
  WolWakeResult,
} from "./types";

const MUTATING_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

let unauthorizedHandler: (() => void) | null = null;

export function setUnauthorizedHandler(handler: (() => void) | null): void {
  unauthorizedHandler = handler;
}

export function isAbortError(err: unknown): boolean {
  return (
    (err instanceof DOMException && err.name === "AbortError") ||
    (err instanceof Error && err.name === "AbortError")
  );
}

export class ApiError extends Error {
  status: number;
  totpRequired: boolean;

  constructor(message: string, status: number, totpRequired = false) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.totpRequired = totpRequired;
  }
}

function handleUnauthorizedIfNeeded(url: string, status: number): void {
  const path = url.split("?")[0];
  if (status === 401 && path !== "/api/auth/login" && path !== "/api/auth/me") {
    unauthorizedHandler?.();
  }
}

async function request<T>(url: string, init?: RequestInit): Promise<T> {
  const { headers: initHeaders, method, ...restInit } = init ?? {};
  const upperMethod = (method ?? "GET").toUpperCase();
  const headers = new Headers(initHeaders);

  if (!(restInit.body instanceof FormData) && !headers.has("Content-Type")) {
    headers.set("Content-Type", "application/json");
  }
  if (MUTATING_METHODS.has(upperMethod)) {
    headers.set("X-LabOps-CSRF", "1");
  }

  const res = await fetch(url, {
    credentials: "include",
    ...restInit,
    ...(method !== undefined ? { method: upperMethod } : {}),
    headers,
  });
  if (!res.ok) {
    handleUnauthorizedIfNeeded(url, res.status);
    let detail = `HTTP ${res.status}`;
    let totpRequired = false;
    try {
      const data = (await res.json()) as { detail?: string; totp_required?: boolean };
      if (data.detail) detail = data.detail;
      if (data.totp_required === true) totpRequired = true;
    } catch {
      // ignore non-JSON error bodies
    }
    throw new ApiError(detail, res.status, totpRequired);
  }
  return res.json() as Promise<T>;
}

export const apiMe = () => request<AuthUser>("/api/auth/me");

export const apiLogin = (username: string, password: string, totp_code = "") =>
  request<AuthUser>("/api/auth/login", {
    method: "POST",
    body: JSON.stringify({ username, password, totp_code }),
  });

export const api2FAStatus = (signal?: AbortSignal) =>
  request<{ enabled: boolean; recovery_codes_remaining?: number }>("/api/auth/2fa/status", {
    signal,
  });

export const api2FASetup = () =>
  request<TwoFactorSetup>("/api/auth/2fa/setup", { method: "POST" });

export const api2FAEnable = (code: string) =>
  request<{ enabled: boolean; recovery_codes?: string[] }>("/api/auth/2fa/enable", {
    method: "POST",
    body: JSON.stringify({ code }),
  });

export const api2FARegenerateRecovery = (code: string) =>
  request<{ recovery_codes: string[] }>("/api/auth/2fa/recovery-codes/regenerate", {
    method: "POST",
    body: JSON.stringify({ code }),
  });

export const api2FADisable = (code: string) =>
  request<{ enabled: boolean }>("/api/auth/2fa/disable", {
    method: "POST",
    body: JSON.stringify({ code }),
  });

export const apiRevokeAllSessions = () =>
  request<{ ok: boolean; session_epoch: number }>("/api/auth/sessions/revoke-all", {
    method: "POST",
  });

export const apiLogout = () =>
  request<{ ok: boolean }>("/api/auth/logout", { method: "POST" });

export const apiGetSshPublicKey = (signal?: AbortSignal) =>
  request<SshPublicKeyInfo>("/api/hosts/ssh-key", { signal });

export const apiTestHostConnection = (hostname: string, port: number, username: string) =>
  request<HostTestResult>("/api/hosts/test", {
    method: "POST",
    body: JSON.stringify({ hostname, port, username }),
  });

export const apiListHosts = () => request<Host[]>("/api/hosts");

export const apiCreateHost = (host: HostInput) =>
  request<Host>("/api/hosts", {
    method: "POST",
    body: JSON.stringify(host),
  });

export const apiUpdateHost = (id: number, host: HostInput) =>
  request<Host>(`/api/hosts/${id}`, {
    method: "PUT",
    body: JSON.stringify(host),
  });

export const apiProbeHost = (id: number) =>
  request<Host>(`/api/hosts/${id}/probe`, { method: "POST" });

export const apiTrustHostKey = (id: number) =>
  request<{ ok: boolean; host_id: number; fingerprint: string; algorithm: string }>(
    `/api/hosts/${id}/trust-key`,
    { method: "POST" }
  );

export const apiRemoveKnownHost = (id: number) =>
  request<{ ok: boolean; host_id: number; removed: boolean }>(
    `/api/hosts/${id}/known-host`,
    { method: "DELETE" }
  );

export const apiDeleteHost = (id: number) =>
  request<{ ok: boolean }>(`/api/hosts/${id}`, { method: "DELETE" });

export const apiGetHostHealth = (id: number, signal?: AbortSignal) =>
  request<HostHealth>(`/api/hosts/${id}/health`, { signal });

export const apiHostPowerAction = (id: number, action: PowerAction) =>
  request<{ ok: boolean; host_id: number; action: PowerAction }>(
    `/api/hosts/${id}/power/${action}`,
    { method: "POST" }
  );

export const apiListCommands = () => request<QuickCommand[]>("/api/commands");

export const apiCreateCommand = (cmd: QuickCommandInput) =>
  request<QuickCommand>("/api/commands", {
    method: "POST",
    body: JSON.stringify(cmd),
  });

export const apiUpdateCommand = (id: number, cmd: QuickCommandInput) =>
  request<QuickCommand>(`/api/commands/${id}`, {
    method: "PUT",
    body: JSON.stringify(cmd),
  });

export const apiDeleteCommand = (id: number) =>
  request<{ ok: boolean }>(`/api/commands/${id}`, { method: "DELETE" });

export const apiGetHomeDir = (hostId: number, signal?: AbortSignal) =>
  request<{ path: string }>(`/api/files/${hostId}/home`, { signal });

export const apiListFiles = (hostId: number, path: string, signal?: AbortSignal) =>
  request<FileEntry[]>(`/api/files/${hostId}/list?path=${encodeURIComponent(path)}`, { signal });

export const apiReadFile = (hostId: number, path: string, signal?: AbortSignal) =>
  request<FileReadResponse>(`/api/files/${hostId}/read?path=${encodeURIComponent(path)}`, {
    signal,
  });

export const apiPreviewDiff = (hostId: number, path: string, content: string) =>
  request<DiffResponse>(`/api/files/${hostId}/diff`, {
    method: "POST",
    body: JSON.stringify({ path, content }),
  });

export const apiWriteFile = (
  hostId: number,
  path: string,
  content: string,
  confirmProtected: boolean
) =>
  request<{ ok: boolean; path: string }>(`/api/files/${hostId}/write`, {
    method: "PUT",
    body: JSON.stringify({ path, content, confirm_protected: confirmProtected }),
  });

export const apiListBackups = (hostId: number, path: string, signal?: AbortSignal) =>
  request<FileBackup[]>(`/api/files/${hostId}/backups?path=${encodeURIComponent(path)}`, {
    signal,
  });

export const apiPreviewBackupDiff = (hostId: number, backupId: number, signal?: AbortSignal) =>
  request<DiffResponse>(`/api/files/${hostId}/backups/${backupId}/diff`, { signal });

export const apiRollbackBackup = (
  hostId: number,
  backupId: number,
  confirmProtected = false
) =>
  request<{ ok: boolean; path: string; content: string }>(
    `/api/files/${hostId}/rollback/${backupId}${confirmProtected ? "?confirm_protected=true" : ""}`,
    { method: "POST" }
  );

export const apiCreateDir = (hostId: number, path: string) =>
  request<{ ok: boolean; path: string }>(`/api/files/${hostId}/mkdir`, {
    method: "POST",
    body: JSON.stringify({ path }),
  });

export const apiCreateFile = (hostId: number, path: string, content = "") =>
  request<{ ok: boolean; path: string }>(`/api/files/${hostId}/create`, {
    method: "POST",
    body: JSON.stringify({ path, content }),
  });

export const apiRenamePath = (hostId: number, oldPath: string, newPath: string) =>
  request<{ ok: boolean; old_path: string; new_path: string }>(`/api/files/${hostId}/rename`, {
    method: "POST",
    body: JSON.stringify({ old_path: oldPath, new_path: newPath }),
  });

export const apiListBookmarks = (hostId: number, signal?: AbortSignal) =>
  request<FileBookmark[]>(`/api/files/${hostId}/bookmarks`, { signal });

export const apiCreateBookmark = (hostId: number, path: string, label = "") =>
  request<FileBookmark>(`/api/files/${hostId}/bookmarks`, {
    method: "POST",
    body: JSON.stringify({ path, label }),
  });

export const apiDeleteBookmark = (hostId: number, bookmarkId: number) =>
  request<{ ok: boolean }>(`/api/files/${hostId}/bookmarks/${bookmarkId}`, {
    method: "DELETE",
  });

export const apiDeleteFile = (hostId: number, path: string) =>
  request<{ ok: boolean; path: string }>(
    `/api/files/${hostId}/delete?path=${encodeURIComponent(path)}`,
    { method: "DELETE" }
  );

export async function apiUploadFile(hostId: number, dirPath: string, file: File) {
  const form = new FormData();
  form.append("file", file);
  const url = `/api/files/${hostId}/upload?dir_path=${encodeURIComponent(dirPath)}`;
  const res = await fetch(url, {
    method: "POST",
    credentials: "include",
    headers: {
      "X-LabOps-CSRF": "1",
    },
    body: form,
  });
  if (!res.ok) {
    handleUnauthorizedIfNeeded(url, res.status);
    const body = (await res.json().catch(() => ({}))) as { detail?: string };
    throw new Error(body.detail ?? `Upload failed (${res.status})`);
  }
  return res.json() as Promise<{ ok: boolean; path: string; size: number }>;
}

export const apiListProtectedPaths = (signal?: AbortSignal) =>
  request<ProtectedPath[]>("/api/files/protected-paths", { signal });

export const apiAddProtectedPath = (path_prefix: string, reason: string) =>
  request<ProtectedPath>("/api/files/protected-paths", {
    method: "POST",
    body: JSON.stringify({ path_prefix, reason }),
  });

export const apiUpdateProtectedPath = (id: number, path_prefix: string, reason: string) =>
  request<ProtectedPath>(`/api/files/protected-paths/${id}`, {
    method: "PUT",
    body: JSON.stringify({ path_prefix, reason }),
  });

export const apiRemoveProtectedPath = (id: number) =>
  request<{ ok: boolean }>(`/api/files/protected-paths/${id}`, { method: "DELETE" });

export const apiListGpioPins = (hostId: number, signal?: AbortSignal) =>
  request<GpioPin[]>(`/api/gpio/${hostId}/pins`, { signal });

export const apiUpdateGpioPin = (
  hostId: number,
  pinNumber: number,
  label: string,
  note: string
) =>
  request<GpioPin>(`/api/gpio/${hostId}/pins/${pinNumber}`, {
    method: "PUT",
    body: JSON.stringify({ label, note }),
  });

export const apiReadLiveGpio = (hostId: number, signal?: AbortSignal) =>
  request<GpioLiveResponse>(`/api/gpio/live/${hostId}`, { signal });

export const apiValidateConfig = (hostId: number, path: string, content: string) =>
  request<ValidateResponse>(`/api/files/${hostId}/validate`, {
    method: "POST",
    body: JSON.stringify({ path, content }),
  });

export const apiListContainers = (hostId: number, signal?: AbortSignal) =>
  request<DockerContainer[]>(`/api/docker/${hostId}/containers`, { signal });

export const apiContainerAction = (
  hostId: number,
  containerRef: string,
  action: "start" | "stop" | "restart"
) =>
  request<{ ok: boolean }>(`/api/docker/${hostId}/containers/${containerRef}/${action}`, {
    method: "POST",
  });

export const apiContainerLogs = (
  hostId: number,
  containerRef: string,
  tail = 200,
  signal?: AbortSignal
) =>
  request<{ container: string; logs: string }>(
    `/api/docker/${hostId}/containers/${containerRef}/logs?tail=${tail}`,
    { signal }
  );

export const apiListComposeStacks = (hostId: number, signal?: AbortSignal) =>
  request<ComposeStack[]>(`/api/docker/${hostId}/stacks`, { signal });

export async function apiRunComposeStackAction(
  hostId: number,
  project: string,
  configFiles: string | string[],
  action: ComposeAction,
  onChunk: (chunk: string) => void,
  signal?: AbortSignal
): Promise<void> {
  const url = `/api/docker/${hostId}/stacks/action`;
  const files = Array.isArray(configFiles) ? configFiles : [configFiles];
  const res = await fetch(url, {
    method: "POST",
    credentials: "include",
    headers: {
      "Content-Type": "application/json",
      "X-LabOps-CSRF": "1",
    },
    body: JSON.stringify({
      project,
      config_file: files[0] ?? "",
      config_files: files,
      action,
    }),
    signal,
  });

  if (!res.ok) {
    handleUnauthorizedIfNeeded(url, res.status);
    let detail = `HTTP ${res.status}`;
    try {
      const data = (await res.json()) as { detail?: string };
      if (data.detail) detail = data.detail;
    } catch {
      // ignore non-JSON errors
    }
    throw new ApiError(detail, res.status);
  }

  if (!res.body) {
    const text = await res.text();
    if (text) onChunk(text);
    return;
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) {
      onChunk(decoder.decode(value, { stream: true }));
    }
  }
  const tail = decoder.decode();
  if (tail) onChunk(tail);
}

export const apiListProxmoxGuests = (hostId: number, signal?: AbortSignal) =>
  request<ProxmoxGuest[]>(`/api/proxmox/${hostId}/guests`, { signal });

export const apiProxmoxGuestAction = (
  hostId: number,
  guestType: ProxmoxGuestType,
  vmid: number,
  action: ProxmoxAction
) =>
  request<{ ok: boolean }>(`/api/proxmox/${hostId}/guests/${guestType}/${vmid}/${action}`, {
    method: "POST",
  });
export const apiListServices = (hostId: number, signal?: AbortSignal) =>
  request<SystemdService[]>(`/api/system/${hostId}/services`, { signal });

export const apiServiceAction = (
  hostId: number,
  unit: string,
  action: "start" | "stop" | "restart"
) =>
  request<{ ok: boolean }>(`/api/system/${hostId}/services/${encodeURIComponent(unit)}/${action}`, {
    method: "POST",
  });

export const apiServiceLogs = (
  hostId: number,
  unit: string,
  lines = 100,
  signal?: AbortSignal
) =>
  request<{ unit: string; logs: string }>(
    `/api/system/${hostId}/services/${encodeURIComponent(unit)}/logs?lines=${lines}`,
    { signal }
  );

export const apiListTimers = (hostId: number, signal?: AbortSignal) =>
  request<SystemdTimer[]>(`/api/system/${hostId}/timers`, { signal });

export const apiReadCron = (hostId: number, signal?: AbortSignal) =>
  request<{ content: string }>(`/api/system/${hostId}/cron`, { signal });

export const apiListAptUpdates = (hostId: number, signal?: AbortSignal) =>
  request<SystemUpdates>(`/api/system/${hostId}/updates`, { signal });

export const apiRefreshAptUpdates = (hostId: number) =>
  request<SystemUpdates>(`/api/system/${hostId}/updates/refresh`, { method: "POST" });

export const apiListAuditLogs = (limit = 100, signal?: AbortSignal) =>
  request<AuditEntry[]>(`/api/audit?limit=${limit}`, { signal });

export const apiListTokens = (signal?: AbortSignal) =>
  request<ApiToken[]>("/api/tokens", { signal });

export const apiCreateToken = (name: string) =>
  request<ApiTokenCreated>("/api/tokens", {
    method: "POST",
    body: JSON.stringify({ name }),
  });

export const apiRevokeToken = (id: number) =>
  request<{ ok: boolean; id: number }>(`/api/tokens/${id}`, { method: "DELETE" });

export const apiListWolDevices = (signal?: AbortSignal) =>
  request<WolDevice[]>("/api/wol", { signal });

export const apiCreateWolDevice = (device: WolDeviceInput) =>
  request<WolDevice>("/api/wol", {
    method: "POST",
    body: JSON.stringify(device),
  });

export const apiUpdateWolDevice = (id: number, device: WolDeviceInput) =>
  request<WolDevice>(`/api/wol/${id}`, {
    method: "PUT",
    body: JSON.stringify(device),
  });

export const apiDeleteWolDevice = (id: number) =>
  request<{ ok: boolean; id: number }>(`/api/wol/${id}`, { method: "DELETE" });

export const apiLookupWolMac = (relayHostId: number, ipAddress: string) =>
  request<{ ip_address: string; mac_address: string | null }>("/api/wol/lookup-mac", {
    method: "POST",
    body: JSON.stringify({ relay_host_id: relayHostId, ip_address: ipAddress }),
  });

export const apiWakeWolDevice = (id: number) =>
  request<WolWakeResult>(`/api/wol/${id}/wake`, { method: "POST" });

export const apiProbeWolDevice = (id: number, signal?: AbortSignal) =>
  request<WolProbeResult>(`/api/wol/${id}/probe`, { method: "POST", signal });
