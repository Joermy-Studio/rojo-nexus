export interface NexusEvent {
  type: string;
  payload: any;
}

export interface NexusBridge {
  invoke(method: string, params?: object): Promise<any>;
  on(cb: (e: NexusEvent) => void): () => void;
}

declare global {
  interface Window {
    nexus?: NexusBridge;
  }
}

export function hasBridge(): boolean {
  return typeof window !== "undefined" && !!window.nexus;
}

export function call<T = unknown>(method: string, params?: Record<string, unknown>): Promise<T> {
  if (!window.nexus) return Promise.reject(new Error("Backend bridge not available (window.nexus is missing)"));
  return window.nexus.invoke(method, params ?? {}) as Promise<T>;
}

export function errMsg(e: unknown): string {
  if (e instanceof Error) return e.message;
  if (typeof e === "string") return e;
  try {
    return JSON.stringify(e);
  } catch {
    return String(e);
  }
}

export type NetworkMode = "quick" | "p2p" | "lan" | "localhost" | "manual";
export type LogLevel = "debug" | "info" | "warn" | "error";

export interface UiPrefs {
  minimizeToTray: boolean;
  theme: "dark" | "light";
  firstRunDone: boolean;
}

export interface Settings {
  displayName: string;
  deviceId: string;
  cloudflaredPath: string | null;
  localApiPort: number;
  hostPort: number;
  autoRestore: boolean;
  lastProjectId: string | null;
  logLevel: LogLevel;
  notifications: { conflicts: boolean; hostDown: boolean; studio: boolean; tasks: boolean };
  autoApproveStudioPairing: boolean;
}

export interface AppInfo {
  version: string;
  dataDir: string;
  safeStorage: boolean;
  platform: string;
}

export interface ProjectConfig {
  projectId: string;
  name: string;
  root: string;
  mode: "host" | "client";
  network: { mode: NetworkMode; bindAddress: string; port: number; publicUrl: string | null };
  url: string | null;
  hostKey: string;
  clientId: string | null;
  linkedPlaceId: number | null;
  overlapConfirmed: boolean;
  createdAt: string;
  lastOpenedAt: string;
}

export interface SessionInfo {
  project: ProjectConfig;
  isHost: boolean;
  publicUrl: string | null;
  localApiPort: number | null;
}

export interface TunnelInfo {
  mode: NetworkMode | null;
  state: "stopped" | "starting" | "running" | "restarting" | "failed" | "not_used" | "none" | string;
  httpsUrl: string | null;
  wssUrl: string | null;
  lastError: string | null;
  startedAt: string | null;
  lastHealthyAt?: string | null;
  recycles?: number;
  lastRecycleReason?: string | null;
  p2p: P2PStatus | null;
}

export interface P2PStatus {
  state: string;
  key: string;
  connections?: number;
  totalConnections?: number;
  lastPublishAt?: string | null;
  active?: number;
  lastConnectedAt?: string | null;
  lastLookupAt?: string | null;
  lastError: string | null;
}

export interface InviteInspect {
  projectId: string;
  projectName: string;
  url: string;
  expiresAt: string;
  expired: boolean;
  hostFingerprint: string;
}

export interface InviteCreated {
  code: string;
  inviteId: string;
  expiresAt: string;
}

export interface InviteRow {
  inviteId: string;
  role: string;
  createdAt: string;
  expiresAt: string;
  maxUses: number;
  uses: number;
  revoked: boolean;
  active: boolean;
}

export type SyncState =
  | "synchronized" | "syncing" | "offline" | "connecting" | "authenticating" | "reconnecting" | "connected"
  | "auth_failed" | "host_unavailable" | "address_invalid" | "paused" | "join_review" | "guard_hold" | "root_missing" | "stopped";

export interface SyncStatus {
  state: SyncState;
  connection: string;
  connectionError: string | null;
  url: string;
  role: "owner" | "developer" | "viewer" | null;
  root: string;
  lastRevision: number;
  headRevision: number;
  caughtUp: boolean;
  dirty: number;
  inflight: number;
  outbox: number;
  conflicts: number;
  blocked: number;
  guard: { deletes: number; createdAt: string } | null;
  joinPlan: { download: number; differ: number; localOnly: number; identical: number } | null;
  lastSyncAt: string | null;
  latencyMs: number | null;
  lastConnectedAt: string | null;
  paused: boolean;
}

export interface JoinPlan {
  hostRevision: number;
  download: string[];
  identical: string[];
  differ: string[];
  localOnly: string[];
  localFileCount: number;
  needsConfirmation: boolean;
}

export interface GuardDetail {
  deletes: string[];
  createdAt: string;
  backupDir: string;
}

export interface ActivityItem {
  id: number;
  ts: string;
  kind: string;
  path: string | null;
  revision: number | null;
  actor: string | null;
  detail: any;
}

export type OpKind = "FILE_CREATE" | "FILE_MODIFY" | "FILE_DELETE" | "FILE_RENAME" | "FILE_MOVE" | "DIRECTORY_CREATE" | "DIRECTORY_DELETE";

export interface CommittedOp {
  revision: number;
  operationId: string;
  clientId: string;
  clientName: string;
  kind: OpKind;
  path: string;
  newPath?: string;
  hash: string | null;
  size: number;
  origin: string;
  hostTime: string;
  merged?: boolean;
}

export interface LockInfo {
  lockId: string;
  path: string;
  scope: "file" | "dir";
  ownerClientId: string;
  ownerName: string;
  ownerLabel: string;
  taskId: string | null;
  expiresAt: string;
  createdAt: string;
}

export type TaskStatus = "open" | "claimed" | "in_progress" | "blocked" | "done" | "released";

export interface TaskInfo {
  taskId: string;
  title: string;
  description: string;
  feature: string;
  status: TaskStatus;
  ownerClientId: string | null;
  ownerLabel: string | null;
  files: string[];
  dependsOn: string[];
  createdBy: string;
  createdAt: string;
  updatedAt: string;
  notes: string;
}

export interface ConflictInfo {
  conflictId: string;
  path: string;
  type: string;
  reason: string;
  baseHash: string | null;
  proposedHash: string | null;
  currentHash: string | null;
  baseRevision: number;
  currentRevision: number;
  proposerClientId: string;
  proposerName: string;
  status: "open" | "resolved";
  resolution: string | null;
  createdAt: string;
}

export interface LocalConflict {
  id: string;
  path: string;
  type: string;
  reason: string;
  baseHash: string | null;
  localHash: string | null;
  remoteHash: string | null;
  remoteRevision: number | null;
  status: "open" | "resolved";
  resolution: string | null;
  createdAt: string;
}

export interface ConflictDetails extends LocalConflict {
  base: string | null;
  local: string | null;
  remote: string | null;
  diffLocalRemote: Array<{ op: " " | "-" | "+"; text: string }> | null;
}

export interface PresenceInfo {
  clientId: string;
  displayName: string;
  deviceId: string;
  role: "owner" | "developer" | "viewer";
  online: boolean;
  lastSeen: string | null;
  ackedRevision: number;
  pendingOps: number;
  studio: { connected: boolean; placeId: number | null; mode: string; appliedRevision: number; role: "writer" | "observer" | "none"; pendingApply: number } | null;
  agent: { name: string; status: string; updatedAt: string } | null;
  latencyMs: number | null;
}

export interface LeaseInfo {
  holderClientId: string | null;
  holderName: string | null;
  generation: number;
  expiresAt: string | null;
}

export interface AgentMessage {
  messageId: string;
  fromClientId: string;
  fromLabel: string;
  toLabel: string | null;
  body: string;
  createdAt: string;
}

export interface FileRow {
  path: string;
  kind: string;
  hash: string | null;
  revision: number;
  state: "synced" | "local_pending" | "remote_pending" | "conflict" | "local_only" | string;
  lockedBy: string | null;
}

export interface SnapshotInfo {
  snapshotId: string;
  revision: number;
  label: string;
  createdAt: string;
  createdBy: string;
  fileCount: number;
}

export interface BackupRow {
  name: string;
  path: string;
  meta: { reason?: string; createdAt?: string; files?: number } | null;
}

export interface RestoreRequest {
  requestId: string;
  kind: "file" | "snapshot";
  path?: string;
  revision?: number;
  snapshotId?: string;
  requestedBy: string;
  createdAt: string;
}

export interface ConnectivityResult {
  check: string;
  ok: boolean;
  detail: string;
  fix?: string;
}

export type StudioState =
  | "disconnected" | "pairing" | "unapproved" | "wrong_place" | "needs_link" | "needs_overlap_confirm"
  | "playtest_paused" | "writer" | "observer" | "writer_unavailable" | "initial_review" | "paused";

export interface StudioConflict {
  path: string[];
  file: string | null;
  className: string;
  reason: string;
  studioHash: string | null;
  fileHash: string | null;
}

export interface PairRequest {
  pairId: string;
  placeId: number;
  gameId: number;
  placeName: string;
  studioSessionId: string;
  pluginVersion: string;
  mode: "edit" | "playtest";
  createdAt: string;
}

export interface StudioStatus {
  state: StudioState;
  connected: boolean;
  placeId: number | null;
  placeName: string | null;
  mode: "edit" | "playtest" | null;
  linkedPlaceId: number | null;
  role: "writer" | "observer" | "none";
  lease: LeaseInfo;
  appliedRevision: number;
  headRevision: number;
  pendingCommands: number;
  conflicts: StudioConflict[];
  ambiguous: string[];
  mappingWarnings: string[];
  mappingSource: string;
  roots: Array<{ instancePath: string[]; isFile: boolean }>;
  projectName: string;
  initialReview: { toStudio: number; toFiles: number; differ: number } | null;
  pendingPairs: PairRequest[];
  lastError: string | null;
  lastApplyAt: string | null;
  overlapConfirmed: boolean;
}

export interface StudioMapping {
  mapping: {
    source: string;
    name: string;
    roots: Array<{ instancePath: string[]; fsPath: string; isFile: boolean; className: string | null }>;
    warnings: string[];
  };
  scripts: Array<{ instance: string; className: string; file: string | null }>;
  ambiguous: string[];
}

export interface Status {
  app: { version: string; dataDir: string; pid: number; memoryMb: number; displayName: string };
  session: SessionInfo | null;
  sync: SyncStatus | null;
  tunnel: TunnelInfo;
  host: { headRevision: number; files: number; connections: number; lastSnapshotAt: string | null; blobs: unknown } | null;
  developers: PresenceInfo[];
  locks: LockInfo[];
  tasks: TaskInfo[];
  conflicts: number;
  hostConflicts: number;
  lease: LeaseInfo | null;
  studio: StudioStatus | null;
  mcp: { lastCallAt: string | null; localApiPort: number | null };
  lastBackup: { reason?: string; createdAt?: string; files?: number } | null;
  restoreRequests: RestoreRequest[];
}

export interface AuditEvent {
  kind: string;
  clientId: string | null;
  detail: unknown;
  ts: string;
}

export interface NotifyEvent {
  kind: string;
  title: string;
  body: string;
}
