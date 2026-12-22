import path from "node:path";
import fs from "node:fs";
import { Db, nowIso, type Row } from "../db";
import { BlobStore } from "../blobstore";
import { HOST_MIGRATIONS } from "./schema";
import { randomId, randomSecret, secretHash, safeEqualHex, sha256 } from "../hash";
import { normalizeRelPath, pathKey, isUnder, parentOf, PathError } from "../paths";
import { SyncRules } from "../ignore";
import { threeWayMerge } from "../merge";
import { generateHostKeys, SecretStore } from "../identity";
import type {
  ProposedOp, CommittedOp, Entry, LockInfo, ConflictInfo, TaskInfo, AgentMessage, LeaseInfo, OpKind, Origin,
} from "../protocol";
import { DEFAULT_MAX_FILE_BYTES } from "../protocol";

export type Role = "owner" | "developer" | "viewer";

export interface ClientRecord {
  id: string;
  displayName: string;
  deviceId: string;
  role: Role;
  revoked: boolean;
  ackedRevision: number;
  lastSeen: string | null;
  createdAt: string;
}

export type CommitResult =
  | { status: "committed"; op: CommittedOp; prevHash: string | null }
  | { status: "idempotent"; revision: number; hash: string | null }
  | { status: "rejected"; code: string; message: string; conflict?: ConflictInfo; currentHash?: string | null; currentRevision?: number };

export const LEASE_TTL_MS = 30_000;

export class HostStore {
  readonly db: Db;
  readonly blobs: BlobStore;
  readonly secrets: SecretStore;
  readonly rules: SyncRules;
  maxFileBytes = DEFAULT_MAX_FILE_BYTES;
  private onAudit?: (kind: string, clientId: string | null, detail: unknown) => void;

  private constructor(public readonly dataDir: string) {
    this.db = new Db(path.join(dataDir, "host.db"), HOST_MIGRATIONS);
    this.blobs = new BlobStore(path.join(dataDir, "blobs"));
    this.secrets = new SecretStore(path.join(dataDir, "host-secrets.json"));
    this.rules = new SyncRules(null);
  }

  static open(dataDir: string, init?: { projectName: string; projectId?: string }): HostStore {
    fs.mkdirSync(dataDir, { recursive: true });
    const s = new HostStore(dataDir);
    const p = s.db.get("SELECT id FROM project");
    if (!p) {
      if (!init) throw new Error("Host database not initialized and no project info given");
      const keys = generateHostKeys();
      s.secrets.set("hostPrivateKey", keys.privateKey);
      s.db.run(
        "INSERT INTO project (id, name, epoch, head_revision, host_public_key, created_at) VALUES (?,?,?,?,?,?)",
        init.projectId ?? randomId("prj_"), init.projectName, randomId("ep_"), 0, keys.publicKey, nowIso(),
      );
    }
    return s;
  }

  setAuditListener(fn: (kind: string, clientId: string | null, detail: unknown) => void) {
    this.onAudit = fn;
  }

  close() {
    this.db.close();
  }

  project(): { id: string; name: string; epoch: string; headRevision: number; hostPublicKey: string; placeId: number | null; universeId: number | null } {
    const r = this.db.get<Row>("SELECT * FROM project")!;
    return {
      id: String(r.id), name: String(r.name), epoch: String(r.epoch), headRevision: Number(r.head_revision),
      hostPublicKey: String(r.host_public_key), placeId: r.place_id == null ? null : Number(r.place_id), universeId: r.universe_id == null ? null : Number(r.universe_id),
    };
  }
  hostPrivateKey(): string {
    const k = this.secrets.get("hostPrivateKey");
    if (!k) throw new Error("host private key missing");
    return k;
  }
  setPlace(placeId: number | null, universeId: number | null) {
    this.db.run("UPDATE project SET place_id=?, universe_id=?", placeId, universeId);
    this.audit("project.place", null, { placeId, universeId });
  }
  headRevision(): number {
    return Number(this.db.get<Row>("SELECT head_revision FROM project")!.head_revision);
  }

  audit(kind: string, clientId: string | null, detail: unknown) {
    this.db.run("INSERT INTO audit (ts, client_id, kind, detail) VALUES (?,?,?,?)", nowIso(), clientId, kind, JSON.stringify(detail ?? null));
    this.onAudit?.(kind, clientId, detail);
  }
  auditLog(limit = 200): Array<{ ts: string; clientId: string | null; kind: string; detail: unknown }> {
    return this.db.all<Row>("SELECT * FROM audit ORDER BY id DESC LIMIT ?", limit).map((r) => ({ ts: String(r.ts), clientId: r.client_id as string | null, kind: String(r.kind), detail: JSON.parse(String(r.detail ?? "null")) }));
  }

  createInvite(role: Exclude<Role, "owner">, ttlSeconds: number, maxUses: number, url: string | null): { inviteId: string; secret: string; expiresAt: string } {
    const inviteId = randomId("inv_");
    const secret = randomSecret(32);
    const expiresAt = new Date(Date.now() + ttlSeconds * 1000).toISOString();
    this.db.run("INSERT INTO invites (id, secret_hash, role, created_at, expires_at, max_uses, url) VALUES (?,?,?,?,?,?,?)", inviteId, secretHash(secret), role, nowIso(), expiresAt, maxUses, url);
    this.audit("invite.create", null, { inviteId, role, expiresAt, maxUses });
    return { inviteId, secret, expiresAt };
  }
  revokeInvite(inviteId: string) {
    this.db.run("UPDATE invites SET revoked=1 WHERE id=?", inviteId);
    this.audit("invite.revoke", null, { inviteId });
  }
  listInvites() {
    return this.db.all<Row>("SELECT id, role, created_at, expires_at, max_uses, uses, revoked FROM invites ORDER BY created_at DESC").map((r) => ({
      inviteId: String(r.id), role: String(r.role), createdAt: String(r.created_at), expiresAt: String(r.expires_at), maxUses: Number(r.max_uses), uses: Number(r.uses), revoked: !!r.revoked,
      active: !r.revoked && Number(r.uses) < Number(r.max_uses) && Date.parse(String(r.expires_at)) > Date.now(),
    }));
  }

  redeemInvite(inviteId: string, secret: string, deviceId: string, displayName: string): { ok: true; client: ClientRecord; token: string } | { ok: false; code: string; message: string } {
    const inv = this.db.get<Row>("SELECT * FROM invites WHERE id=?", inviteId);
    const ok = inv ? safeEqualHex(String(inv.secret_hash), secretHash(secret)) : safeEqualHex(secretHash("x"), secretHash("y"));
    if (!inv || !ok) return { ok: false, code: "INVALID_INVITE", message: "Invite is unknown or the secret is wrong" };
    if (inv.revoked) return { ok: false, code: "INVITE_REVOKED", message: "Invite was revoked by the host" };
    if (Date.parse(String(inv.expires_at)) < Date.now()) return { ok: false, code: "INVITE_EXPIRED", message: "Invite has expired; ask the host for a new one" };
    if (Number(inv.uses) >= Number(inv.max_uses)) return { ok: false, code: "INVITE_USED", message: "Invite was already used" };
    const token = randomSecret(32);
    const clientId = randomId("cli_");
    this.db.tx(() => {
      this.db.run("UPDATE invites SET uses = uses + 1 WHERE id=?", inviteId);
      this.db.run(
        "INSERT INTO clients (id, display_name, device_id, role, token_hash, created_at, invite_id) VALUES (?,?,?,?,?,?,?)",
        clientId, displayName, deviceId, String(inv.role), secretHash(token), nowIso(), inviteId,
      );
    });
    this.audit("client.join", clientId, { displayName, deviceId, inviteId });
    return { ok: true, client: this.client(clientId)!, token };
  }

  ensureOwner(deviceId: string, displayName: string): { client: ClientRecord; token: string } {
    const existing = this.db.get<Row>("SELECT id FROM clients WHERE role='owner' AND device_id=? AND revoked=0", deviceId);
    const token = randomSecret(32);
    if (existing) {
      this.db.run("UPDATE clients SET token_hash=?, display_name=? WHERE id=?", secretHash(token), displayName, String(existing.id));
      return { client: this.client(String(existing.id))!, token };
    }
    const id = randomId("cli_");
    this.db.run("INSERT INTO clients (id, display_name, device_id, role, token_hash, created_at) VALUES (?,?,?,?,?,?)", id, displayName, deviceId, "owner", secretHash(token), nowIso());
    return { client: this.client(id)!, token };
  }

  authToken(clientId: string, token: string): { ok: true; client: ClientRecord } | { ok: false; code: string; message: string } {
    const r = this.db.get<Row>("SELECT * FROM clients WHERE id=?", clientId);
    const ok = r ? safeEqualHex(String(r.token_hash), secretHash(token)) : safeEqualHex(secretHash("x"), secretHash("y"));
    if (!r || !ok) return { ok: false, code: "INVALID_TOKEN", message: "Unknown client or wrong token" };
    if (r.revoked) return { ok: false, code: "CLIENT_REVOKED", message: "This client was removed by the host" };
    return { ok: true, client: this.client(clientId)! };
  }

  client(id: string): ClientRecord | null {
    const r = this.db.get<Row>("SELECT * FROM clients WHERE id=?", id);
    if (!r) return null;
    return {
      id: String(r.id), displayName: String(r.display_name), deviceId: String(r.device_id), role: String(r.role) as Role,
      revoked: !!r.revoked, ackedRevision: Number(r.acked_revision), lastSeen: (r.last_seen as string) ?? null, createdAt: String(r.created_at),
    };
  }
  clients(): ClientRecord[] {
    return this.db.all<Row>("SELECT id FROM clients ORDER BY created_at").map((r) => this.client(String(r.id))!);
  }
  revokeClient(id: string) {
    this.db.tx(() => {
      this.db.run("UPDATE clients SET revoked=1 WHERE id=? AND role!='owner'", id);
      this.db.run("DELETE FROM locks WHERE owner_client_id=?", id);
      this.db.run("UPDATE studio_lease SET holder_client_id=NULL, expires_at=NULL WHERE holder_client_id=?", id);
    });
    this.audit("client.revoke", id, {});
  }
  touchClient(id: string, ackedRevision?: number) {
    if (ackedRevision !== undefined) this.db.run("UPDATE clients SET last_seen=?, acked_revision=MAX(acked_revision, ?) WHERE id=?", nowIso(), ackedRevision, id);
    else this.db.run("UPDATE clients SET last_seen=? WHERE id=?", nowIso(), id);
  }

  entry(rel: string): Entry | null {
    const r = this.db.get<Row>("SELECT * FROM entries WHERE path_key=?", pathKey(rel));
    return r ? rowToEntry(r) : null;
  }
  entries(): Entry[] {
    return this.db.all<Row>("SELECT * FROM entries ORDER BY path").map(rowToEntry);
  }
  fileCount(): number {
    return Number(this.db.get<Row>("SELECT COUNT(*) c FROM entries WHERE kind='file'")!.c);
  }

  expireLocks(): number {
    return this.db.run("DELETE FROM locks WHERE expires_at < ?", nowIso()).changes;
  }
  locks(): LockInfo[] {
    this.expireLocks();
    return this.db.all<Row>("SELECT l.*, c.display_name FROM locks l JOIN clients c ON c.id=l.owner_client_id ORDER BY l.created_at").map(rowToLock);
  }
  blockingLock(rel: string, clientId: string): LockInfo | null {
    for (const l of this.locks()) {
      if (l.ownerClientId === clientId) continue;
      if (l.scope === "file" && pathKey(l.path) === pathKey(rel)) return l;
      if (l.scope === "dir" && isUnder(rel, l.path)) return l;
    }
    return null;
  }
  requestLock(clientId: string, relIn: string, scope: "file" | "dir", ttlSeconds: number, label: string, taskId: string | null, renewLockId?: string): { ok: true; lock: LockInfo } | { ok: false; reason: string; heldBy?: LockInfo } {
    const rel = normalizeRelPath(relIn);
    this.expireLocks();
    const expires = new Date(Date.now() + ttlSeconds * 1000).toISOString();
    if (renewLockId) {
      const r = this.db.get<Row>("SELECT * FROM locks WHERE id=? AND owner_client_id=?", renewLockId, clientId);
      if (!r) return { ok: false, reason: "Lock not found or expired; request it again" };
      this.db.run("UPDATE locks SET expires_at=? WHERE id=?", expires, renewLockId);
      return { ok: true, lock: this.locks().find((l) => l.lockId === renewLockId)! };
    }
    for (const l of this.locks()) {
      if (l.ownerClientId === clientId && l.ownerLabel === label) continue;
      const overlap =
        (l.scope === "dir" && isUnder(rel, l.path)) ||
        (scope === "dir" && isUnder(l.path, rel)) ||
        pathKey(l.path) === pathKey(rel);
      if (overlap) return { ok: false, reason: `Locked by ${l.ownerName} (${l.ownerLabel}) until ${l.expiresAt}`, heldBy: l };
    }
    const id = randomId("lck_");
    this.db.run("INSERT INTO locks (id, path_key, path, scope, owner_client_id, owner_label, task_id, created_at, expires_at) VALUES (?,?,?,?,?,?,?,?,?)", id, pathKey(rel), rel, scope, clientId, label, taskId, nowIso(), expires);
    this.audit("lock.grant", clientId, { lockId: id, path: rel, scope, label });
    return { ok: true, lock: this.locks().find((l) => l.lockId === id)! };
  }
  releaseLock(clientId: string, lockId: string, override = false): boolean {
    const n = override ? this.db.run("DELETE FROM locks WHERE id=?", lockId).changes : this.db.run("DELETE FROM locks WHERE id=? AND owner_client_id=?", lockId, clientId).changes;
    if (n) this.audit(override ? "lock.override" : "lock.release", clientId, { lockId });
    return n > 0;
  }

  conflicts(status: "open" | "all" = "open"): ConflictInfo[] {
    const rows = status === "open"
      ? this.db.all<Row>("SELECT x.*, c.display_name FROM conflicts x JOIN clients c ON c.id=x.proposer_client_id WHERE x.status='open' ORDER BY x.created_at")
      : this.db.all<Row>("SELECT x.*, c.display_name FROM conflicts x JOIN clients c ON c.id=x.proposer_client_id ORDER BY x.created_at DESC LIMIT 500");
    return rows.map(rowToConflict);
  }
  conflict(id: string): ConflictInfo | null {
    const r = this.db.get<Row>("SELECT x.*, c.display_name FROM conflicts x JOIN clients c ON c.id=x.proposer_client_id WHERE x.id=?", id);
    return r ? rowToConflict(r) : null;
  }
  resolveConflict(clientId: string, conflictId: string, resolution: string): ConflictInfo | null {
    const c = this.conflict(conflictId);
    if (!c || c.status !== "open") return null;
    this.db.run("UPDATE conflicts SET status='resolved', resolution=?, resolved_at=? WHERE id=?", resolution, nowIso(), conflictId);
    this.audit("conflict.resolve", clientId, { conflictId, resolution, path: c.path });
    return this.conflict(conflictId);
  }
  private createConflict(clientId: string, rel: string, type: string, reason: string, op: ProposedOp, cur: Entry | null): ConflictInfo {
    const existing = this.db.get<Row>("SELECT id FROM conflicts WHERE status='open' AND proposer_client_id=? AND lower(path)=?", clientId, pathKey(rel));
    const head = this.headRevision();
    if (existing) {
      this.db.run("UPDATE conflicts SET type=?, reason=?, base_hash=?, proposed_hash=?, current_hash=?, base_revision=?, current_revision=? WHERE id=?",
        type, reason, op.baseHash, op.contentHash, cur?.hash ?? null, op.baseRevision, cur?.revision ?? head, String(existing.id));
      return this.conflict(String(existing.id))!;
    }
    const id = randomId("cfl_");
    this.db.run(
      "INSERT INTO conflicts (id, path, type, reason, base_hash, proposed_hash, current_hash, base_revision, current_revision, proposer_client_id, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)",
      id, rel, type, reason, op.baseHash, op.contentHash, cur?.hash ?? null, op.baseRevision, cur?.revision ?? head, clientId, nowIso(),
    );
    this.audit("conflict.detect", clientId, { conflictId: id, path: rel, type });
    return this.conflict(id)!;
  }

  commit(clientId: string, op: ProposedOp): CommitResult {
    const prior = this.db.get<Row>("SELECT result FROM op_results WHERE op_id=?", op.operationId);
    if (prior) {
      const res = JSON.parse(String(prior.result)) as CommitResult;
      if (res.status === "committed") {
        const row = this.db.get<Row>("SELECT * FROM ops WHERE op_id=?", op.operationId);
        if (row) return { status: "committed", op: this.rowToCommitted(row), prevHash: (row.prev_hash as string) ?? null };
      }
      return res;
    }
    const client = this.client(clientId);
    if (!client || client.revoked) return this.remember(op, clientId, { status: "rejected", code: "FORBIDDEN", message: "unknown or revoked client" });
    if (client.role === "viewer") return this.remember(op, clientId, { status: "rejected", code: "FORBIDDEN", message: "viewer role cannot change files" });

    let rel: string;
    let newRel: string | undefined;
    try {
      rel = normalizeRelPath(op.path);
      if (rel !== op.path) throw new PathError("NOT_NORMALIZED", "path must be normalized");
      if (op.newPath !== undefined) {
        newRel = normalizeRelPath(op.newPath);
        if (newRel !== op.newPath) throw new PathError("NOT_NORMALIZED", "newPath must be normalized");
      }
    } catch (e) {
      return this.remember(op, clientId, { status: "rejected", code: "INVALID_PATH", message: (e as Error).message });
    }
    const isDirOp = op.kind === "DIRECTORY_CREATE" || op.kind === "DIRECTORY_DELETE";
    for (const p of [rel, newRel].filter(Boolean) as string[]) {
      if (this.rules.isSecurityIgnored(p, isDirOp)) return this.remember(op, clientId, { status: "rejected", code: "IGNORED_PATH", message: "path matches a security exclusion" });
    }
    for (const p of [rel, newRel].filter(Boolean) as string[]) {
      const l = this.blockingLock(p, clientId);
      if (l) return { status: "rejected", code: "LOCKED", message: `${p} is locked by ${l.ownerName} (${l.ownerLabel})` };
    }

    let content: Buffer | null = null;
    if (op.kind === "FILE_CREATE" || op.kind === "FILE_MODIFY") {
      if (op.content === undefined || !op.contentHash) return this.remember(op, clientId, { status: "rejected", code: "BAD_PAYLOAD", message: "content and contentHash required" });
      content = Buffer.from(op.content, "base64");
      if (content.length > this.maxFileBytes) return this.remember(op, clientId, { status: "rejected", code: "TOO_LARGE", message: `file is ${content.length} bytes, limit ${this.maxFileBytes}` });
      if (sha256(content) !== op.contentHash) return this.remember(op, clientId, { status: "rejected", code: "HASH_MISMATCH", message: "content hash mismatch" });
      this.blobs.put(content, op.contentHash);
    }

    const cur = this.entry(rel);
    switch (op.kind) {
      case "FILE_CREATE":
      case "FILE_MODIFY": {
        if (cur && cur.path !== rel) {
          const c = this.createConflict(clientId, rel, "case-collision", `"${rel}" differs only by letter case from existing "${cur.path}"`, op, cur);
          return this.remember(op, clientId, { status: "rejected", code: "CASE_COLLISION", message: c.reason, conflict: c, currentHash: cur.hash, currentRevision: cur.revision });
        }
        if (cur && cur.kind === "dir") {
          const c = this.createConflict(clientId, rel, "file-dir", `"${rel}" is a directory on the host`, op, cur);
          return this.remember(op, clientId, { status: "rejected", code: "CONFLICT", message: c.reason, conflict: c, currentHash: null, currentRevision: cur.revision });
        }
        const parentFile = this.parentFileBlocking(rel);
        if (parentFile) {
          const c = this.createConflict(clientId, rel, "file-dir", `parent "${parentFile}" is a file on the host`, op, cur);
          return this.remember(op, clientId, { status: "rejected", code: "CONFLICT", message: c.reason, conflict: c });
        }
        const curHash = cur?.hash ?? null;
        if (curHash === op.contentHash) {
          if (op.resolvesConflictId) this.resolveConflict(clientId, op.resolvesConflictId, "converged");
          return this.remember(op, clientId, { status: "idempotent", revision: cur!.revision, hash: curHash });
        }
        if (curHash === op.baseHash) {
          return this.applyCommit(clientId, client.displayName, op, rel, undefined, content!, false, curHash);
        }
        if (op.baseHash && curHash) {
          const base = this.blobs.getVerified(op.baseHash);
          const theirs = this.blobs.getVerified(curHash);
          if (base && theirs) {
            const m = threeWayMerge(base, content!, theirs, rel);
            if (m.clean && m.content) {
              const mergedHash = this.blobs.put(m.content);
              const mergedOp: ProposedOp = { ...op, contentHash: mergedHash, content: undefined, origin: "merge" };
              return this.applyCommit(clientId, client.displayName, mergedOp, rel, undefined, m.content, true, curHash);
            }
            const c = this.createConflict(clientId, rel, "modify-modify", `Concurrent edits overlap (${m.reason})`, op, cur);
            return this.remember(op, clientId, { status: "rejected", code: "CONFLICT", message: c.reason, conflict: c, currentHash: curHash, currentRevision: cur?.revision });
          }
        }
        const type = curHash === null ? "modify-delete" : op.baseHash === null ? "create-create" : "modify-modify";
        const reason = type === "modify-delete" ? "File was deleted on the host while it was modified locally"
          : type === "create-create" ? "File was created independently on both sides with different content"
          : "Base version unavailable for merge";
        const c = this.createConflict(clientId, rel, type, reason, op, cur);
        return this.remember(op, clientId, { status: "rejected", code: "CONFLICT", message: reason, conflict: c, currentHash: curHash, currentRevision: cur?.revision });
      }
      case "FILE_DELETE": {
        if (!cur) return this.remember(op, clientId, { status: "idempotent", revision: this.headRevision(), hash: null });
        if (cur.kind !== "file") return this.remember(op, clientId, { status: "rejected", code: "CONFLICT", message: "path is a directory on the host" });
        if (cur.hash === op.baseHash) return this.applyCommit(clientId, client.displayName, op, cur.path, undefined, null, false, cur.hash);
        const c = this.createConflict(clientId, cur.path, "delete-modify", "File was modified on the host after the local copy was deleted", op, cur);
        return this.remember(op, clientId, { status: "rejected", code: "CONFLICT", message: c.reason, conflict: c, currentHash: cur.hash, currentRevision: cur.revision });
      }
      case "FILE_RENAME":
      case "FILE_MOVE": {
        if (!newRel) return this.remember(op, clientId, { status: "rejected", code: "BAD_PAYLOAD", message: "newPath required" });
        const target = this.entry(newRel);
        const caseOnly = pathKey(rel) === pathKey(newRel);
        if (!cur || cur.kind !== "file" || cur.hash !== op.baseHash) {
          return this.remember(op, clientId, { status: "rejected", code: "BASE_MISMATCH", message: "source changed on host; send create/delete instead", currentHash: cur?.hash ?? null, currentRevision: cur?.revision });
        }
        if (target && !caseOnly) return this.remember(op, clientId, { status: "rejected", code: "BASE_MISMATCH", message: "target exists on host", currentHash: target.hash, currentRevision: target.revision });
        if (this.parentFileBlocking(newRel)) return this.remember(op, clientId, { status: "rejected", code: "BASE_MISMATCH", message: "target parent is a file" });
        return this.applyCommit(clientId, client.displayName, { ...op, contentHash: cur.hash }, cur.path, newRel, null, false, cur.hash);
      }
      case "DIRECTORY_CREATE": {
        if (cur?.kind === "dir") return this.remember(op, clientId, { status: "idempotent", revision: cur.revision, hash: null });
        if (cur?.kind === "file") return this.remember(op, clientId, { status: "rejected", code: "CONFLICT", message: "a file with this name exists on the host" });
        if (this.parentFileBlocking(rel)) return this.remember(op, clientId, { status: "rejected", code: "CONFLICT", message: "parent is a file on the host" });
        return this.applyCommit(clientId, client.displayName, op, rel, undefined, null, false, null);
      }
      case "DIRECTORY_DELETE": {
        if (!cur) return this.remember(op, clientId, { status: "idempotent", revision: this.headRevision(), hash: null });
        if (cur.kind !== "dir") return this.remember(op, clientId, { status: "rejected", code: "CONFLICT", message: "path is a file on the host" });
        const child = this.db.get<Row>("SELECT path FROM entries WHERE path_key LIKE ? ESCAPE '\\' LIMIT 1", likePrefix(pathKey(cur.path)));
        if (child) return { status: "rejected", code: "DIR_NOT_EMPTY", message: `directory still contains ${String(child.path)} on the host` };
        return this.applyCommit(clientId, client.displayName, op, cur.path, undefined, null, false, null);
      }
    }
  }

  private parentFileBlocking(rel: string): string | null {
    let p = parentOf(rel);
    while (p) {
      const e = this.entry(p);
      if (e && e.kind === "file") return e.path;
      p = parentOf(p);
    }
    return null;
  }

  private applyCommit(clientId: string, clientName: string, op: ProposedOp, rel: string, newRel: string | undefined, content: Buffer | null, merged: boolean, prevHash: string | null): CommitResult {
    const hostTs = nowIso();
    let committed!: CommittedOp;
    this.db.tx(() => {
      const rev = this.headRevision() + 1;
      const size = content ? content.length : 0;
      switch (op.kind) {
        case "FILE_CREATE":
        case "FILE_MODIFY":
          this.ensureParents(rel, rev, clientId);
          this.db.run(
            "INSERT INTO entries (path_key, path, kind, hash, size, revision, updated_by) VALUES (?,?,?,?,?,?,?) ON CONFLICT(path_key) DO UPDATE SET path=excluded.path, kind='file', hash=excluded.hash, size=excluded.size, revision=excluded.revision, updated_by=excluded.updated_by",
            pathKey(rel), rel, "file", op.contentHash, size, rev, clientId,
          );
          break;
        case "FILE_DELETE":
        case "DIRECTORY_DELETE":
          this.db.run("DELETE FROM entries WHERE path_key=?", pathKey(rel));
          break;
        case "FILE_RENAME":
        case "FILE_MOVE": {
          const src = this.entry(rel)!;
          this.db.run("DELETE FROM entries WHERE path_key=?", pathKey(rel));
          this.ensureParents(newRel!, rev, clientId);
          this.db.run("INSERT INTO entries (path_key, path, kind, hash, size, revision, updated_by) VALUES (?,?,?,?,?,?,?)", pathKey(newRel!), newRel!, "file", src.hash, src.size, rev, clientId);
          break;
        }
        case "DIRECTORY_CREATE":
          this.ensureParents(rel, rev, clientId);
          this.db.run("INSERT INTO entries (path_key, path, kind, hash, size, revision, updated_by) VALUES (?,?,?,?,?,?,?) ON CONFLICT(path_key) DO NOTHING", pathKey(rel), rel, "dir", null, 0, rev, clientId);
          break;
      }
      const sizeFinal = op.kind === "FILE_RENAME" || op.kind === "FILE_MOVE" ? this.entry(newRel!)!.size : size;
      this.db.run(
        "INSERT INTO ops (revision, op_id, client_id, kind, path, new_path, base_revision, base_hash, hash, prev_hash, size, origin, client_ts, host_ts, merged) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
        rev, op.operationId, clientId, op.kind, rel, newRel ?? null, op.baseRevision, op.baseHash, op.contentHash, prevHash, sizeFinal, op.origin, op.timestamp, hostTs, merged ? 1 : 0,
      );
      this.db.run("UPDATE project SET head_revision=?", rev);
      committed = {
        revision: rev, operationId: op.operationId, clientId, clientName, kind: op.kind, path: rel, newPath: newRel,
        hash: op.contentHash, size: sizeFinal, origin: op.origin, hostTime: hostTs, merged,
      };
      const res: CommitResult = { status: "committed", op: committed, prevHash };
      this.db.run("INSERT INTO op_results (op_id, client_id, result, created_at) VALUES (?,?,?,?)", op.operationId, clientId, JSON.stringify(res), hostTs);
      if (op.resolvesConflictId) {
        this.db.run("UPDATE conflicts SET status='resolved', resolution=?, resolved_at=? WHERE id=? AND status='open'", "committed", hostTs, op.resolvesConflictId);
      }
    });
    return { status: "committed", op: committed, prevHash };
  }

  private ensureParents(rel: string, rev: number, clientId: string) {
    let p = parentOf(rel);
    const toAdd: string[] = [];
    while (p) {
      if (this.entry(p)) break;
      toAdd.push(p);
      p = parentOf(p);
    }
    for (const d of toAdd) this.db.run("INSERT INTO entries (path_key, path, kind, hash, size, revision, updated_by) VALUES (?,?,?,?,?,?,?) ON CONFLICT(path_key) DO NOTHING", pathKey(d), d, "dir", null, 0, rev, clientId);
  }

  private remember(op: ProposedOp, clientId: string, res: CommitResult): CommitResult {
    try {
      this.db.run("INSERT OR IGNORE INTO op_results (op_id, client_id, result, created_at) VALUES (?,?,?,?)", op.operationId, clientId, JSON.stringify(res), nowIso());
    } catch {
    }
    return res;
  }

  rowToCommitted(r: Row): CommittedOp {
    const name = this.db.get<Row>("SELECT display_name FROM clients WHERE id=?", String(r.client_id));
    return {
      revision: Number(r.revision), operationId: String(r.op_id), clientId: String(r.client_id), clientName: String(name?.display_name ?? "?"),
      kind: String(r.kind) as OpKind, path: String(r.path), newPath: (r.new_path as string) ?? undefined, hash: (r.hash as string) ?? null,
      size: Number(r.size), origin: String(r.origin) as Origin, hostTime: String(r.host_ts), merged: !!r.merged,
    };
  }
  opsSince(rev: number, limit = 200): CommittedOp[] {
    return this.db.all<Row>("SELECT * FROM ops WHERE revision > ? ORDER BY revision LIMIT ?", rev, limit).map((r) => this.rowToCommitted(r));
  }
  minRevisionInLog(): number {
    return Number(this.db.get<Row>("SELECT MIN(revision) m FROM ops")?.m ?? 0);
  }
  history(opts: { path?: string; limit: number; beforeRevision?: number }): CommittedOp[] {
    const before = opts.beforeRevision ?? Number.MAX_SAFE_INTEGER;
    const rows = opts.path
      ? this.db.all<Row>("SELECT * FROM ops WHERE (lower(path)=? OR lower(new_path)=?) AND revision < ? ORDER BY revision DESC LIMIT ?", pathKey(opts.path), pathKey(opts.path), before, opts.limit)
      : this.db.all<Row>("SELECT * FROM ops WHERE revision < ? ORDER BY revision DESC LIMIT ?", before, opts.limit);
    return rows.map((r) => this.rowToCommitted(r));
  }

  tasks(): TaskInfo[] {
    return this.db.all<Row>("SELECT * FROM tasks ORDER BY created_at").map((r) => ({
      taskId: String(r.id), title: String(r.title), description: String(r.description), feature: String(r.feature),
      status: String(r.status) as TaskInfo["status"], ownerClientId: (r.owner_client_id as string) ?? null, ownerLabel: (r.owner_label as string) ?? null,
      files: JSON.parse(String(r.files)), dependsOn: this.db.all<Row>("SELECT depends_on FROM task_deps WHERE task_id=?", String(r.id)).map((d) => String(d.depends_on)),
      createdBy: String(r.created_by), createdAt: String(r.created_at), updatedAt: String(r.updated_at), notes: String(r.notes),
    }));
  }
  createTask(clientId: string, t: { title: string; description: string; feature: string; files: string[]; dependsOn: string[]; createdBy: string }): TaskInfo {
    const id = randomId("tsk_");
    const files = t.files.map((f) => normalizeRelPath(f));
    this.db.tx(() => {
      this.db.run("INSERT INTO tasks (id, title, description, feature, status, files, created_by, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?)", id, t.title, t.description, t.feature, "open", JSON.stringify(files), t.createdBy, nowIso(), nowIso());
      for (const d of t.dependsOn) {
        if (!this.db.get("SELECT id FROM tasks WHERE id=?", d)) throw new Error(`unknown dependency ${d}`);
        this.db.run("INSERT INTO task_deps (task_id, depends_on) VALUES (?,?)", id, d);
      }
    });
    this.audit("task.create", clientId, { taskId: id, title: t.title });
    return this.tasks().find((x) => x.taskId === id)!;
  }
  updateTask(clientId: string, u: { taskId: string; status?: TaskInfo["status"]; ownerLabel?: string | null; claim?: boolean; notes?: string; files?: string[]; title?: string; description?: string }): TaskInfo {
    const t = this.tasks().find((x) => x.taskId === u.taskId);
    if (!t) throw new Error("unknown task");
    const client = this.client(clientId)!;
    if (t.ownerClientId && t.ownerClientId !== clientId && client.role !== "owner" && (u.claim || u.status)) {
      if (!(u.status === undefined && u.notes !== undefined)) throw new Error(`task is owned by ${t.ownerLabel}`);
    }
    this.db.tx(() => {
      if (u.claim) this.db.run("UPDATE tasks SET owner_client_id=?, owner_label=?, status=CASE WHEN status='open' OR status='released' THEN 'claimed' ELSE status END WHERE id=?", clientId, u.ownerLabel ?? client.displayName, u.taskId);
      if (u.status) {
        if (u.status === "released") this.db.run("UPDATE tasks SET status='open', owner_client_id=NULL, owner_label=NULL WHERE id=?", u.taskId);
        else this.db.run("UPDATE tasks SET status=? WHERE id=?", u.status, u.taskId);
      }
      if (u.notes !== undefined) this.db.run("UPDATE tasks SET notes=? WHERE id=?", u.notes, u.taskId);
      if (u.files) this.db.run("UPDATE tasks SET files=? WHERE id=?", JSON.stringify(u.files.map((f) => normalizeRelPath(f))), u.taskId);
      if (u.title) this.db.run("UPDATE tasks SET title=? WHERE id=?", u.title, u.taskId);
      if (u.description !== undefined) this.db.run("UPDATE tasks SET description=? WHERE id=?", u.description, u.taskId);
      this.db.run("UPDATE tasks SET updated_at=? WHERE id=?", nowIso(), u.taskId);
    });
    this.audit("task.update", clientId, u);
    return this.tasks().find((x) => x.taskId === u.taskId)!;
  }
  addMessage(clientId: string, fromLabel: string, toLabel: string | null, body: string): AgentMessage {
    const id = randomId("msg_");
    const created = nowIso();
    this.db.run("INSERT INTO messages (id, from_client_id, from_label, to_label, body, created_at) VALUES (?,?,?,?,?,?)", id, clientId, fromLabel, toLabel, body, created);
    return { messageId: id, fromClientId: clientId, fromLabel, toLabel, body, createdAt: created };
  }
  messages(limit = 100): AgentMessage[] {
    return this.db.all<Row>("SELECT * FROM messages ORDER BY created_at DESC LIMIT ?", limit).reverse().map((r) => ({
      messageId: String(r.id), fromClientId: String(r.from_client_id), fromLabel: String(r.from_label), toLabel: (r.to_label as string) ?? null, body: String(r.body), createdAt: String(r.created_at),
    }));
  }

  lease(): LeaseInfo {
    const r = this.db.get<Row>("SELECT l.*, c.display_name FROM studio_lease l LEFT JOIN clients c ON c.id=l.holder_client_id WHERE l.id=1")!;
    const expired = !r.expires_at || Date.parse(String(r.expires_at)) < Date.now();
    return {
      holderClientId: expired ? null : ((r.holder_client_id as string) ?? null),
      holderName: expired ? null : ((r.display_name as string) ?? null),
      generation: Number(r.generation),
      expiresAt: expired ? null : String(r.expires_at),
    };
  }
  requestLease(clientId: string): { ok: boolean; lease: LeaseInfo } {
    return this.db.tx(() => {
      const r = this.db.get<Row>("SELECT * FROM studio_lease WHERE id=1")!;
      const active = r.expires_at && Date.parse(String(r.expires_at)) >= Date.now() && r.holder_client_id;
      const expires = new Date(Date.now() + LEASE_TTL_MS).toISOString();
      if (active && r.holder_client_id !== clientId) return { ok: false, lease: this.lease() };
      if (!r.holder_client_id && r.expires_at && Date.parse(String(r.expires_at)) >= Date.now()) return { ok: false, lease: this.lease() };
      if (active && r.holder_client_id === clientId) {
        this.db.run("UPDATE studio_lease SET expires_at=? WHERE id=1", expires);
      } else {
        this.db.run("UPDATE studio_lease SET holder_client_id=?, generation=generation+1, expires_at=? WHERE id=1", clientId, expires);
        this.audit("studio.lease.grant", clientId, { generation: Number(r.generation) + 1 });
      }
      return { ok: true, lease: this.lease() };
    });
  }
  releaseLease(clientId: string, generation: number, force = false): boolean {
    const r = this.db.get<Row>("SELECT * FROM studio_lease WHERE id=1")!;
    if (!force && (r.holder_client_id !== clientId || Number(r.generation) !== generation)) return false;
    if (force) this.db.run("UPDATE studio_lease SET holder_client_id=NULL WHERE id=1");
    else this.db.run("UPDATE studio_lease SET holder_client_id=NULL, expires_at=NULL WHERE id=1");
    this.audit(force ? "studio.lease.revoke" : "studio.lease.release", clientId, { generation });
    return true;
  }
  leaseBlockedUntil(): number {
    const r = this.db.get<Row>("SELECT * FROM studio_lease WHERE id=1")!;
    return r.expires_at ? Date.parse(String(r.expires_at)) : 0;
  }
  setManifest(clientId: string, placeId: number | null, manifest: unknown) {
    const json = JSON.stringify(manifest);
    if (json.length > 4 * 1024 * 1024) throw new Error("manifest too large");
    this.db.run("UPDATE studio_manifest SET client_id=?, place_id=?, json=?, updated_at=? WHERE id=1", clientId, placeId, json, nowIso());
  }
  manifest(): { placeId: number | null; manifest: unknown; fromClientId: string | null; updatedAt: string | null } {
    const r = this.db.get<Row>("SELECT * FROM studio_manifest WHERE id=1")!;
    return { placeId: r.place_id == null ? null : Number(r.place_id), manifest: r.json ? JSON.parse(String(r.json)) : null, fromClientId: (r.client_id as string) ?? null, updatedAt: (r.updated_at as string) ?? null };
  }

  createSnapshot(label: string, createdBy: string): { snapshotId: string; revision: number; fileCount: number } {
    const entries = this.entries();
    const manifest = Buffer.from(JSON.stringify({ format: "rojo-nexus-snapshot-1", projectId: this.project().id, revision: this.headRevision(), entries }));
    const mh = this.blobs.put(manifest);
    const id = randomId("snp_");
    const files = entries.filter((e) => e.kind === "file").length;
    this.db.run("INSERT INTO snapshots (id, revision, label, manifest_hash, file_count, created_at, created_by) VALUES (?,?,?,?,?,?,?)", id, this.headRevision(), label, mh, files, nowIso(), createdBy);
    this.audit("snapshot.create", null, { snapshotId: id, label });
    return { snapshotId: id, revision: this.headRevision(), fileCount: files };
  }
  snapshots() {
    return this.db.all<Row>("SELECT * FROM snapshots ORDER BY created_at DESC").map((r) => ({
      snapshotId: String(r.id), revision: Number(r.revision), label: String(r.label), createdAt: String(r.created_at), createdBy: String(r.created_by), fileCount: Number(r.file_count),
    }));
  }
  snapshotEntries(snapshotId: string): Entry[] {
    const r = this.db.get<Row>("SELECT manifest_hash FROM snapshots WHERE id=?", snapshotId);
    if (!r) throw new Error("unknown snapshot");
    const b = this.blobs.getVerified(String(r.manifest_hash));
    if (!b) throw new Error("snapshot manifest missing or corrupt");
    return (JSON.parse(b.toString("utf8")) as { entries: Entry[] }).entries;
  }
  lastSnapshotAt(): string | null {
    return (this.db.get<Row>("SELECT MAX(created_at) m FROM snapshots")?.m as string) ?? null;
  }

  gcBlobs(retentionDays: number): { removed: number; kept: number } {
    const keep = new Set<string>();
    for (const r of this.db.all<Row>("SELECT hash FROM entries WHERE hash IS NOT NULL")) keep.add(String(r.hash));
    for (const r of this.db.all<Row>("SELECT manifest_hash FROM snapshots")) {
      keep.add(String(r.manifest_hash));
      try {
        for (const e of this.snapshotEntries(String(this.db.get<Row>("SELECT id FROM snapshots WHERE manifest_hash=?", String(r.manifest_hash))!.id))) if (e.hash) keep.add(e.hash);
      } catch {
      }
    }
    for (const r of this.db.all<Row>("SELECT base_hash, proposed_hash, current_hash FROM conflicts WHERE status='open'")) for (const h of [r.base_hash, r.proposed_hash, r.current_hash]) if (h) keep.add(String(h));
    const cutoff = new Date(Date.now() - retentionDays * 86400_000).toISOString();
    for (const r of this.db.all<Row>("SELECT hash, prev_hash, base_hash FROM ops WHERE host_ts >= ?", cutoff)) for (const h of [r.hash, r.prev_hash, r.base_hash]) if (h) keep.add(String(h));
    let removed = 0;
    let kept = 0;
    for (const h of this.blobs.list()) {
      if (keep.has(h)) kept++;
      else {
        this.blobs.remove(h);
        removed++;
      }
    }
    this.audit("blobs.gc", null, { removed, kept, retentionDays });
    return { removed, kept };
  }
}

function likePrefix(key: string): string {
  return key.replace(/[\\%_]/g, (m) => "\\" + m) + "/%";
}

function rowToEntry(r: Row): Entry {
  return { path: String(r.path), kind: String(r.kind) as "file" | "dir", hash: (r.hash as string) ?? null, size: Number(r.size), revision: Number(r.revision) };
}
function rowToLock(r: Row): LockInfo {
  return {
    lockId: String(r.id), path: String(r.path), scope: String(r.scope) as "file" | "dir", ownerClientId: String(r.owner_client_id), ownerName: String(r.display_name ?? "?"),
    ownerLabel: String(r.owner_label), taskId: (r.task_id as string) ?? null, expiresAt: String(r.expires_at), createdAt: String(r.created_at),
  };
}
function rowToConflict(r: Row): ConflictInfo {
  return {
    conflictId: String(r.id), path: String(r.path), type: String(r.type), reason: String(r.reason), baseHash: (r.base_hash as string) ?? null,
    proposedHash: (r.proposed_hash as string) ?? null, currentHash: (r.current_hash as string) ?? null, baseRevision: Number(r.base_revision),
    currentRevision: Number(r.current_revision), proposerClientId: String(r.proposer_client_id), proposerName: String(r.display_name ?? "?"),
    status: String(r.status) as "open" | "resolved", resolution: (r.resolution as string) ?? null, createdAt: String(r.created_at),
  };
}
