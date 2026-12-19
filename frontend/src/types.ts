export interface AuthUser {
  username: string;
  authenticated: boolean;
}

export type OsFamily = "linux" | "windows" | "macos" | "other";

export interface Host {
  id: number;
  name: string;
  hostname: string;
  port: number;
  username: string;
  description: string;
  os_family: OsFamily;
  has_docker: boolean;
  has_proxmox: boolean;
  has_gpio: boolean;
  created_at: string;
}

export interface HostInput {
  name: string;
  hostname: string;
  port: number;
  username: string;
  description: string;
  os_family: OsFamily;
  has_docker: boolean;
  has_proxmox: boolean;
  has_gpio: boolean;
  auto_probe?: boolean;
}

export interface HostDisk {
  mount: string;
  total_gb: number;
  used_gb: number;
  pct: number;
}

export interface ZfsPool {
  name: string;
  health: string;
  size: string;
  alloc: string;
  cap: string;
}

export interface HostGpu {
  name: string;
  temp_c: number;
  util_pct: number;
  mem_used_mb: number;
  mem_total_mb: number;
}

export type PowerAction = "sleep" | "reboot" | "shutdown";

export interface HostHealth {
  online: boolean;
  uptime_seconds?: number;
  load_1m?: number;
  load_5m?: number;
  load_15m?: number;
  cpu_cores?: number;
  cpu_pct?: number | null;
  mem_total_mb?: number;
  mem_used_mb?: number;
  disk_total_gb?: number;
  disk_used_gb?: number;
  disk_pct?: number;
  disks?: HostDisk[];
  zfs_pools?: ZfsPool[];
  gpus?: HostGpu[];
  temp_c?: number | null;
  error?: string;
}

export interface SshPublicKeyInfo {
  public_key: string;
  fingerprint: string;
  key_path: string;
}

export interface HostTestResult {
  ok: boolean;
  latency_ms: number | null;
  detail: string;
  hint: string;
}

export interface QuickCommand {
  id: number;
  label: string;
  command: string;
  host_filter: string;
  sort_order: number;
  created_at: string;
}

export interface QuickCommandInput {
  label: string;
  command: string;
  host_filter: string;
  sort_order: number;
}

export interface FileEntry {
  name: string;
  path: string;
  is_dir: boolean;
  size: number;
  mtime: number;
  permissions: string;
  writable?: boolean;
  readonly?: boolean;
  readonly_reason?: string | null;
}

export interface FileReadResponse {
  path: string;
  content: string;
  protected_reason: string | null;
  writable?: boolean;
  readonly?: boolean;
  readonly_reason?: string | null;
}

export interface DiffResponse {
  path: string;
  diff: string;
  has_changes: boolean;
  protected_reason: string | null;
}

export interface FileBackup {
  id: number;
  host_id: number;
  path: string;
  created_at: string;
  size: number;
}

export interface FileBookmark {
  id: number;
  host_id: number;
  path: string;
  label: string;
  created_at: string;
}

export interface ProtectedPath {
  id: number;
  path_prefix: string;
  reason: string;
}

export interface GpioPin {
  pin: number;
  name: string;
  bcm: number | null;
  category: string;
  alt_functions: string;
  label: string;
  note: string;
}

export interface GpioPinLiveState {
  mode: string;
  pull: string;
  level: string;
  detail: string;
}

export interface GpioLiveResponse {
  available: boolean;
  error?: string;
  states: Record<string, GpioPinLiveState>;
}

export interface DockerContainer {
  id: string;
  name: string;
  image: string;
  status: string;
  state: string;
  ports: string;
  compose_project?: string;
  compose_config_files?: string;
  compose_working_dir?: string;
  ui_url?: string;
}

export type ComposeAction = "pull_up" | "up" | "restart" | "down";

export interface ComposeStack {
  project: string;
  status: string;
  config_files: string[];
  working_dir: string;
  services_total: number;
  services_running: number;
  containers: string[];
}

export type ProxmoxGuestType = "qemu" | "lxc";
export type ProxmoxAction = "start" | "shutdown" | "stop" | "reboot";

export interface ProxmoxGuest {
  vmid: number;
  name: string;
  type: ProxmoxGuestType;
  status: string;
  cpus?: number | null;
  cpu_pct?: number | null;
  mem_used_mb?: number | null;
  mem_max_mb?: number | null;
  disk_used_gb?: number | null;
  disk_max_gb?: number | null;
  uptime_seconds?: number | null;
  template: boolean;
}

export interface ValidateResponse {
  valid: boolean;
  validator: string;
  message: string;
}

export interface TwoFactorSetup {
  secret: string;
  otpauth_uri: string;
}

export interface SystemdService {
  unit: string;
  load: string;
  active: string;
  sub: string;
  description: string;
}

export interface SystemdTimer {
  unit: string;
  activates: string;
  next_run: string;
  last_run: string;
}

export interface AptPackage {
  name: string;
  current_version: string;
  new_version: string;
  arch: string;
  security: boolean;
}

export interface SystemUpdates {
  available: boolean;
  manager: string;
  packages: AptPackage[];
  reboot_required: boolean;
  note: string;
}

export interface AuditEntry {
  id: number;
  username: string;
  action: string;
  target: string;
  detail: string;
  created_at: string;
}

export interface ApiToken {
  id: number;
  name: string;
  token_prefix: string;
  scope: string;
  created_at: string;
  last_used_at: string | null;
}

export interface ApiTokenCreated extends ApiToken {
  token: string;
}

export interface WolDevice {
  id: number;
  name: string;
  mac_address: string;
  ip_address: string;
  broadcast: string;
  port: number;
  relay_host_id: number | null;
  relay_host_name: string | null;
  host_id: number | null;
  host_name: string | null;
  description: string;
  last_wake_at: string | null;
  created_at: string;
}

export interface WolDeviceInput {
  name: string;
  mac_address: string;
  ip_address: string;
  broadcast: string;
  port: number;
  relay_host_id: number | null;
  host_id: number | null;
  description: string;
}

export interface WolWakeResult {
  ok: boolean;
  device_id: number;
  name: string;
  mac_address: string;
  relay_host_id: number;
  last_wake_at: string;
}

export interface WolProbeResult {
  device_id: number;
  online: boolean;
  method: string;
}
