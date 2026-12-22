import { z } from "zod";

export const PROTOCOL_VERSION = 1;
export const MIN_PROTOCOL_VERSION = 1;

export const MAX_FRAME_BYTES = 24 * 1024 * 1024;
export const DEFAULT_MAX_FILE_BYTES = 8 * 1024 * 1024;

const hash = z.string().regex(/^[0-9a-f]{64}$/);
const relPath = z.string().min(1).max(400);
const id = z.string().min(8).max(100).regex(/^[A-Za-z0-9_.:-]+$/);
const label = z.string().max(120);

export const OpKind = z.enum([
  "FILE_CREATE",
  "FILE_MODIFY",
  "FILE_DELETE",
  "FILE_RENAME",
  "FILE_MOVE",
  "DIRECTORY_CREATE",
  "DIRECTORY_DELETE",
]);
export type OpKind = z.infer<typeof OpKind>;

export const Origin = z.enum(["filesystem", "studio", "merge", "restore", "resolution", "mcp", "join"]);
export type Origin = z.infer<typeof Origin>;

export const ProposedOp = z.object({
  operationId: id,
  kind: OpKind,
  path: relPath,
  newPath: relPath.optional(),
  baseRevision: z.number().int().min(0),
  baseHash: hash.nullable(),
  contentHash: hash.nullable(),
  content: z.string().max(MAX_FRAME_BYTES).optional(),
  origin: Origin,
  timestamp: z.string().max(40),
  resolvesConflictId: id.optional(),
});
export type ProposedOp = z.infer<typeof ProposedOp>;

export const CommittedOp = z.object({
  revision: z.number().int().min(1),
  operationId: id,
  clientId: id,
  clientName: label,
  kind: OpKind,
  path: relPath,
  newPath: relPath.optional(),
  hash: hash.nullable(),
  size: z.number().int().min(0),
  origin: Origin,
  hostTime: z.string(),
  merged: z.boolean().optional(),
  content: z.string().optional(),
});
export type CommittedOp = z.infer<typeof CommittedOp>;

export const EntrySchema = z.object({
  path: relPath,
  kind: z.enum(["file", "dir"]),
  hash: hash.nullable(),
  size: z.number().int().min(0),
  revision: z.number().int().min(0),
});
export type Entry = z.infer<typeof EntrySchema>;

export const LockSchema = z.object({
  lockId: id,
  path: relPath,
  scope: z.enum(["file", "dir"]),
  ownerClientId: id,
  ownerName: label,
  ownerLabel: label,
  taskId: id.nullable(),
  expiresAt: z.string(),
  createdAt: z.string(),
});
export type LockInfo = z.infer<typeof LockSchema>;

export const TaskSchema = z.object({
  taskId: id,
  title: z.string().min(1).max(200),
  description: z.string().max(4000),
  feature: z.string().max(120),
  status: z.enum(["open", "claimed", "in_progress", "blocked", "done", "released"]),
  ownerClientId: id.nullable(),
  ownerLabel: label.nullable(),
  files: z.array(relPath).max(200),
  dependsOn: z.array(id).max(50),
  createdBy: label,
  createdAt: z.string(),
  updatedAt: z.string(),
  notes: z.string().max(4000),
});
export type TaskInfo = z.infer<typeof TaskSchema>;

export const ConflictSchema = z.object({
  conflictId: id,
  path: relPath,
  type: z.string().max(40),
  reason: z.string().max(500),
  baseHash: hash.nullable(),
  proposedHash: hash.nullable(),
  currentHash: hash.nullable(),
  baseRevision: z.number().int(),
  currentRevision: z.number().int(),
  proposerClientId: id,
  proposerName: label,
  status: z.enum(["open", "resolved"]),
  resolution: z.string().max(40).nullable(),
  createdAt: z.string(),
});
export type ConflictInfo = z.infer<typeof ConflictSchema>;

export const PresenceSchema = z.object({
  clientId: id,
  displayName: label,
  deviceId: z.string().max(100),
  role: z.enum(["owner", "developer", "viewer"]),
  online: z.boolean(),
  lastSeen: z.string().nullable(),
  ackedRevision: z.number().int(),
  pendingOps: z.number().int(),
  studio: z
    .object({
      connected: z.boolean(),
      placeId: z.number().nullable(),
      mode: z.string().max(40),
      appliedRevision: z.number().int(),
      role: z.enum(["writer", "observer", "none"]),
      pendingApply: z.number().int(),
    })
    .nullable(),
  agent: z.object({ name: label, status: z.string().max(200), updatedAt: z.string() }).nullable(),
  latencyMs: z.number().nullable(),
});
export type PresenceInfo = z.infer<typeof PresenceSchema>;

export const LeaseSchema = z.object({
  holderClientId: id.nullable(),
  holderName: label.nullable(),
  generation: z.number().int(),
  expiresAt: z.string().nullable(),
});
export type LeaseInfo = z.infer<typeof LeaseSchema>;

export const MessageSchema = z.object({
  messageId: id,
  fromClientId: id,
  fromLabel: label,
  toLabel: label.nullable(),
  body: z.string().max(8000),
  createdAt: z.string(),
});
export type AgentMessage = z.infer<typeof MessageSchema>;

export const Payloads = {
  HELLO: z.object({ protocolVersion: z.number().int(), minProtocolVersion: z.number().int(), clientNonce: z.string().min(16).max(100), appVersion: z.string().max(40) }),
  AUTHENTICATE: z.object({
    mode: z.enum(["invite", "token"]),
    inviteId: id.optional(),
    inviteSecret: z.string().max(200).optional(),
    clientId: id.optional(),
    token: z.string().max(200).optional(),
    deviceId: z.string().min(8).max(100),
    displayName: z.string().min(1).max(60),
    projectId: id,
  }),
  RESUME_SESSION: z.object({ lastRevision: z.number().int().min(0), epoch: z.string().max(100) }),
  SNAPSHOT_REQUEST: z.object({}),
  BLOB_REQUEST: z.object({ hashes: z.array(hash).min(1).max(256) }),
  CHANGE_PROPOSAL: z.object({ op: ProposedOp }),
  OPERATION_BATCH_PROPOSAL: z.object({ ops: z.array(ProposedOp).min(1).max(500) }),
  ACK: z.object({ revision: z.number().int().min(0) }),
  HEARTBEAT: z.object({ sentAt: z.number() }),
  LOCK_REQUEST: z.object({ path: relPath, scope: z.enum(["file", "dir"]), ttlSeconds: z.number().int().min(10).max(24 * 3600), label: label, taskId: id.nullable().optional(), renewLockId: id.optional() }),
  LOCK_RELEASE: z.object({ lockId: id }),
  CONFLICT_RESOLVE: z.object({ conflictId: id, resolution: z.enum(["remote", "dismiss"]) }),
  TASK_CREATE: z.object({ title: z.string().min(1).max(200), description: z.string().max(4000).default(""), feature: z.string().max(120).default(""), files: z.array(relPath).max(200).default([]), dependsOn: z.array(id).max(50).default([]), createdBy: label }),
  TASK_UPDATE: z.object({ taskId: id, status: TaskSchema.shape.status.optional(), ownerLabel: label.nullable().optional(), claim: z.boolean().optional(), notes: z.string().max(4000).optional(), files: z.array(relPath).max(200).optional(), title: z.string().min(1).max(200).optional(), description: z.string().max(4000).optional() }),
  AGENT_MESSAGE_SEND: z.object({ fromLabel: label, toLabel: label.nullable(), body: z.string().min(1).max(8000) }),
  PRESENCE_UPDATE: z.object({ pendingOps: z.number().int().min(0), studio: PresenceSchema.shape.studio, agent: PresenceSchema.shape.agent, latencyMs: z.number().nullable() }),
  STUDIO_LEASE_REQUEST: z.object({ renewGeneration: z.number().int().optional() }),
  STUDIO_LEASE_RELEASE: z.object({ generation: z.number().int() }),
  STUDIO_MANIFEST_PUBLISH: z.object({ placeId: z.number().nullable(), manifest: z.unknown() }),
  STUDIO_MANIFEST_REQUEST: z.object({}),
  STATE_REQUEST: z.object({}),
  HISTORY_REQUEST: z.object({ path: relPath.optional(), limit: z.number().int().min(1).max(500), beforeRevision: z.number().int().optional() }),
  SNAPSHOT_CREATE: z.object({ label: z.string().max(120) }),
  SNAPSHOT_LIST: z.object({}),
  DISCONNECT: z.object({ reason: z.string().max(200) }),

  HELLO_HOST: z.object({ protocolVersion: z.number().int(), hostNonce: z.string(), projectId: id, projectName: z.string(), hostPublicKey: z.string(), signature: z.string(), epoch: z.string() }),
  AUTH_SUCCESS: z.object({ clientId: id, token: z.string().optional(), role: z.enum(["owner", "developer", "viewer"]), headRevision: z.number().int(), epoch: z.string(), sessionId: id }),
  AUTH_FAILURE: z.object({ code: z.string(), message: z.string() }),
  OPERATION_BATCH: z.object({ ops: z.array(CommittedOp), headRevision: z.number().int(), complete: z.boolean() }),
  SNAPSHOT_REQUIRED: z.object({ reason: z.string() }),
  SNAPSHOT_RESPONSE: z.object({ revision: z.number().int(), entries: z.array(EntrySchema), epoch: z.string() }),
  BLOB_RESPONSE: z.object({ blobs: z.array(z.object({ hash, content: z.string() })), missing: z.array(hash) }),
  CHANGE_COMMITTED: z.object({ op: CommittedOp }),
  CHANGE_REJECTED: z.object({ operationId: id, code: z.string(), message: z.string(), conflict: ConflictSchema.optional(), currentHash: hash.nullable().optional(), currentRevision: z.number().int().optional() }),
  HEARTBEAT_ACK: z.object({ sentAt: z.number(), hostTime: z.number() }),
  LOCK_GRANTED: z.object({ lock: LockSchema }),
  LOCK_DENIED: z.object({ path: relPath, reason: z.string(), heldBy: LockSchema.optional() }),
  LOCKS_UPDATE: z.object({ locks: z.array(LockSchema) }),
  CONFLICT_DETECTED: z.object({ conflict: ConflictSchema }),
  CONFLICT_RESOLVED: z.object({ conflictId: id, resolution: z.string(), path: relPath }),
  TASKS_UPDATE: z.object({ tasks: z.array(TaskSchema) }),
  AGENT_MESSAGE: z.object({ message: MessageSchema }),
  PRESENCE: z.object({ developers: z.array(PresenceSchema) }),
  STUDIO_LEASE: z.object({ lease: LeaseSchema }),
  STUDIO_MANIFEST: z.object({ placeId: z.number().nullable(), manifest: z.unknown(), fromClientId: id.nullable(), updatedAt: z.string().nullable() }),
  STATE: z.object({ headRevision: z.number().int(), locks: z.array(LockSchema), tasks: z.array(TaskSchema), conflicts: z.array(ConflictSchema), developers: z.array(PresenceSchema), lease: LeaseSchema, messages: z.array(MessageSchema) }),
  HISTORY: z.object({ ops: z.array(CommittedOp) }),
  SNAPSHOTS: z.object({ snapshots: z.array(z.object({ snapshotId: id, revision: z.number().int(), label: z.string(), createdAt: z.string(), createdBy: z.string(), fileCount: z.number().int() })) }),
  OK: z.object({}).passthrough(),
  ERROR: z.object({ code: z.string(), message: z.string() }),
} as const;

export type MsgType = keyof typeof Payloads;
export type PayloadOf<T extends MsgType> = z.infer<(typeof Payloads)[T]>;

export const Envelope = z.object({
  v: z.literal(PROTOCOL_VERSION),
  t: z.string().max(40),
  id: z.string().max(100).optional(),
  re: z.string().max(100).optional(),
  p: z.unknown(),
});

export interface Frame<T extends MsgType = MsgType> {
  v: number;
  t: T;
  id?: string;
  re?: string;
  p: PayloadOf<T>;
}

export class ProtocolError extends Error {
  constructor(public readonly code: string, message: string) {
    super(message);
  }
}

export function parseFrame(raw: string | Buffer, allowed?: ReadonlySet<string>): Frame {
  const text = typeof raw === "string" ? raw : raw.toString("utf8");
  if (Buffer.byteLength(text) > MAX_FRAME_BYTES) throw new ProtocolError("FRAME_TOO_LARGE", "frame too large");
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    throw new ProtocolError("BAD_JSON", "invalid JSON");
  }
  const env = Envelope.safeParse(json);
  if (!env.success) throw new ProtocolError("BAD_ENVELOPE", "invalid envelope or protocol version");
  const t = env.data.t as MsgType;
  if (!(t in Payloads)) throw new ProtocolError("UNKNOWN_TYPE", `unknown message type`);
  if (allowed && !allowed.has(t)) throw new ProtocolError("TYPE_NOT_ALLOWED", `message type ${t} not allowed here`);
  const schema = Payloads[t] as z.ZodTypeAny;
  const p = schema.safeParse(env.data.p ?? {});
  if (!p.success) throw new ProtocolError("BAD_PAYLOAD", `invalid payload for ${t}: ${p.error.issues[0]?.path.join(".")} ${p.error.issues[0]?.message}`);
  return { v: env.data.v, t, id: env.data.id, re: env.data.re, p: p.data } as Frame;
}

export function makeFrame<T extends MsgType>(t: T, p: PayloadOf<T>, id?: string, re?: string): string {
  const f: Record<string, unknown> = { v: PROTOCOL_VERSION, t, p };
  if (id) f.id = id;
  if (re) f.re = re;
  return JSON.stringify(f);
}

export const CLIENT_TO_HOST_PREAUTH = new Set<string>(["HELLO", "AUTHENTICATE", "HEARTBEAT", "DISCONNECT"]);
export const CLIENT_TO_HOST_READ = new Set<string>([
  "HELLO", "AUTHENTICATE", "RESUME_SESSION", "SNAPSHOT_REQUEST", "BLOB_REQUEST", "ACK", "HEARTBEAT",
  "PRESENCE_UPDATE", "STUDIO_MANIFEST_REQUEST", "STATE_REQUEST", "HISTORY_REQUEST", "SNAPSHOT_LIST", "DISCONNECT",
  "AGENT_MESSAGE_SEND",
]);
export const CLIENT_TO_HOST_WRITE = new Set<string>([
  ...CLIENT_TO_HOST_READ,
  "CHANGE_PROPOSAL", "OPERATION_BATCH_PROPOSAL", "LOCK_REQUEST", "LOCK_RELEASE", "CONFLICT_RESOLVE",
  "TASK_CREATE", "TASK_UPDATE", "STUDIO_LEASE_REQUEST", "STUDIO_LEASE_RELEASE", "STUDIO_MANIFEST_PUBLISH",
  "SNAPSHOT_CREATE",
]);

export const ERROR_CODES = {
  BASE_MISMATCH: "Proposal base does not match the current host revision",
  CONFLICT: "Concurrent change could not be merged automatically",
  LOCKED: "Path is locked by another developer or agent",
  INVALID_PATH: "Path is invalid or outside the project",
  IGNORED_PATH: "Path matches a security exclusion",
  TOO_LARGE: "File exceeds the configured size limit",
  HASH_MISMATCH: "Content hash does not match transmitted content",
  FORBIDDEN: "Role does not allow this operation",
  CASE_COLLISION: "Another path differs only by letter case",
  NOT_FOUND: "Path does not exist on the host",
  DIR_NOT_EMPTY: "Directory still contains entries on the host",
  RATE_LIMITED: "Too many requests",
  DUPLICATE: "Operation already processed",
} as const;
