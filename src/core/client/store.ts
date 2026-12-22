import path from "node:path";
import { Db, nowIso, type Row, type Migration } from "../db";
import { BlobStore } from "../blobstore";
import { pathKey } from "../paths";
import type { ProposedOp } from "../protocol";

const CLIENT_MIGRATIONS: Migration[] = [
  {
    version: 1,
    sql: `
CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE shadow (path_key TEXT PRIMARY KEY, path TEXT NOT NULL, kind TEXT NOT NULL, hash TEXT, revision INTEGER NOT NULL);
CREATE TABLE remote (path_key TEXT PRIMARY KEY, path TEXT NOT NULL, kind TEXT NOT NULL, hash TEXT, revision INTEGER NOT NULL);
CREATE TABLE outbox (op_id TEXT PRIMARY KEY, path_key TEXT NOT NULL, new_path_key TEXT, op TEXT NOT NULL, created_at TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0);
CREATE TABLE conflicts (
  id TEXT PRIMARY KEY, path_key TEXT NOT NULL, path TEXT NOT NULL, type TEXT NOT NULL, reason TEXT NOT NULL,
  base_hash TEXT, local_hash TEXT, remote_hash TEXT, remote_revision INTEGER, status TEXT NOT NULL DEFAULT 'open',
  resolution TEXT, created_at TEXT NOT NULL, resolved_at TEXT
);
CREATE INDEX conflicts_path ON conflicts(path_key, status);
CREATE TABLE blocked (path_key TEXT PRIMARY KEY, path TEXT NOT NULL, code TEXT NOT NULL, reason TEXT NOT NULL, local_hash TEXT, created_at TEXT NOT NULL);
CREATE TABLE scan_cache (path_key TEXT PRIMARY KEY, mtime_ms REAL NOT NULL, size INTEGER NOT NULL, hash TEXT NOT NULL);
CREATE TABLE activity (id INTEGER PRIMARY KEY AUTOINCREMENT, ts TEXT NOT NULL, kind TEXT NOT NULL, path TEXT, revision INTEGER, actor TEXT, detail TEXT);
CREATE INDEX activity_ts ON activity(ts);
`,
  },
];

export interface ShadowEntry {
  path: string;
  kind: "file" | "dir";
  hash: string | null;
  revision: number;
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

export interface ActivityItem {
  id: number;
  ts: string;
  kind: string;
  path: string | null;
  revision: number | null;
  actor: string | null;
  detail: unknown;
}

export class ClientStore {
  readonly db: Db;
  readonly blobs: BlobStore;
  constructor(public readonly dataDir: string) {
    this.db = new Db(path.join(dataDir, "client.db"), CLIENT_MIGRATIONS, "NORMAL");
    this.blobs = new BlobStore(path.join(dataDir, "blobs"), false);
  }
  close() {
    this.db.close();
  }

  getMeta(key: string): string | null {
    return (this.db.get<Row>("SELECT value FROM meta WHERE key=?", key)?.value as string) ?? null;
  }
  setMeta(key: string, value: string | number | null) {
    if (value === null) this.db.run("DELETE FROM meta WHERE key=?", key);
    else this.db.run("INSERT INTO meta (key, value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value", key, String(value));
  }
  lastRevision(): number {
    return Number(this.getMeta("lastRevision") ?? 0);
  }

  private getEntry(table: "shadow" | "remote", rel: string): ShadowEntry | null {
    const r = this.db.get<Row>(`SELECT * FROM ${table} WHERE path_key=?`, pathKey(rel));
    return r ? { path: String(r.path), kind: String(r.kind) as "file" | "dir", hash: (r.hash as string) ?? null, revision: Number(r.revision) } : null;
  }
  shadow(rel: string) {
    return this.getEntry("shadow", rel);
  }
  remote(rel: string) {
    return this.getEntry("remote", rel);
  }
  setShadow(e: ShadowEntry) {
    this.db.run("INSERT INTO shadow (path_key, path, kind, hash, revision) VALUES (?,?,?,?,?) ON CONFLICT(path_key) DO UPDATE SET path=excluded.path, kind=excluded.kind, hash=excluded.hash, revision=excluded.revision", pathKey(e.path), e.path, e.kind, e.hash, e.revision);
  }
  setRemote(e: ShadowEntry) {
    this.db.run("INSERT INTO remote (path_key, path, kind, hash, revision) VALUES (?,?,?,?,?) ON CONFLICT(path_key) DO UPDATE SET path=excluded.path, kind=excluded.kind, hash=excluded.hash, revision=excluded.revision", pathKey(e.path), e.path, e.kind, e.hash, e.revision);
  }
  delShadow(rel: string) {
    this.db.run("DELETE FROM shadow WHERE path_key=?", pathKey(rel));
  }
  delRemote(rel: string) {
    this.db.run("DELETE FROM remote WHERE path_key=?", pathKey(rel));
  }
  allShadow(): ShadowEntry[] {
    return this.db.all<Row>("SELECT * FROM shadow ORDER BY path").map((r) => ({ path: String(r.path), kind: String(r.kind) as "file" | "dir", hash: (r.hash as string) ?? null, revision: Number(r.revision) }));
  }
  shadowFileCount(): number {
    return Number(this.db.get<Row>("SELECT COUNT(*) c FROM shadow WHERE kind='file'")!.c);
  }
  allRemote(): ShadowEntry[] {
    return this.db.all<Row>("SELECT * FROM remote ORDER BY path").map((r) => ({ path: String(r.path), kind: String(r.kind) as "file" | "dir", hash: (r.hash as string) ?? null, revision: Number(r.revision) }));
  }
  replaceRemote(entries: ShadowEntry[]) {
    this.db.tx(() => {
      this.db.run("DELETE FROM remote");
      for (const e of entries) this.setRemote(e);
    });
  }

  addOutbox(op: ProposedOp) {
    this.db.run("INSERT OR REPLACE INTO outbox (op_id, path_key, new_path_key, op, created_at) VALUES (?,?,?,?,?)", op.operationId, pathKey(op.path), op.newPath ? pathKey(op.newPath) : null, JSON.stringify({ ...op, content: undefined }), nowIso());
  }
  outbox(): ProposedOp[] {
    return this.db.all<Row>("SELECT op FROM outbox ORDER BY created_at").map((r) => JSON.parse(String(r.op)));
  }
  outboxOp(opId: string): ProposedOp | null {
    const r = this.db.get<Row>("SELECT op FROM outbox WHERE op_id=?", opId);
    return r ? JSON.parse(String(r.op)) : null;
  }
  removeOutbox(opId: string) {
    this.db.run("DELETE FROM outbox WHERE op_id=?", opId);
  }
  outboxCount(): number {
    return Number(this.db.get<Row>("SELECT COUNT(*) c FROM outbox")!.c);
  }
  bumpAttempts(opId: string) {
    this.db.run("UPDATE outbox SET attempts=attempts+1 WHERE op_id=?", opId);
  }

  openConflictFor(rel: string): LocalConflict | null {
    const r = this.db.get<Row>("SELECT * FROM conflicts WHERE path_key=? AND status='open' ORDER BY created_at DESC LIMIT 1", pathKey(rel));
    return r ? rowToConflict(r) : null;
  }
  upsertConflict(c: Omit<LocalConflict, "status" | "resolution" | "createdAt">) {
    this.db.run(
      "INSERT INTO conflicts (id, path_key, path, type, reason, base_hash, local_hash, remote_hash, remote_revision, created_at) VALUES (?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET type=excluded.type, reason=excluded.reason, base_hash=excluded.base_hash, local_hash=excluded.local_hash, remote_hash=excluded.remote_hash, remote_revision=excluded.remote_revision, status='open'",
      c.id, pathKey(c.path), c.path, c.type, c.reason, c.baseHash, c.localHash, c.remoteHash, c.remoteRevision, nowIso(),
    );
  }
  resolveConflict(id: string, resolution: string) {
    this.db.run("UPDATE conflicts SET status='resolved', resolution=?, resolved_at=? WHERE id=?", resolution, nowIso(), id);
  }
  conflicts(status: "open" | "all" = "open"): LocalConflict[] {
    const rows = status === "open" ? this.db.all<Row>("SELECT * FROM conflicts WHERE status='open' ORDER BY created_at") : this.db.all<Row>("SELECT * FROM conflicts ORDER BY created_at DESC LIMIT 500");
    return rows.map(rowToConflict);
  }
  conflict(id: string): LocalConflict | null {
    const r = this.db.get<Row>("SELECT * FROM conflicts WHERE id=?", id);
    return r ? rowToConflict(r) : null;
  }

  setBlocked(rel: string, code: string, reason: string, localHash: string | null) {
    this.db.run("INSERT INTO blocked (path_key, path, code, reason, local_hash, created_at) VALUES (?,?,?,?,?,?) ON CONFLICT(path_key) DO UPDATE SET code=excluded.code, reason=excluded.reason, local_hash=excluded.local_hash", pathKey(rel), rel, code, reason, localHash, nowIso());
  }
  blocked(rel: string): { code: string; reason: string; localHash: string | null } | null {
    const r = this.db.get<Row>("SELECT * FROM blocked WHERE path_key=?", pathKey(rel));
    return r ? { code: String(r.code), reason: String(r.reason), localHash: (r.local_hash as string) ?? null } : null;
  }
  allBlocked(): Array<{ path: string; code: string; reason: string; localHash: string | null }> {
    return this.db.all<Row>("SELECT * FROM blocked ORDER BY created_at").map((r) => ({ path: String(r.path), code: String(r.code), reason: String(r.reason), localHash: (r.local_hash as string) ?? null }));
  }
  unblock(rel: string) {
    this.db.run("DELETE FROM blocked WHERE path_key=?", pathKey(rel));
  }

  cached(rel: string): { mtimeMs: number; size: number; hash: string } | null {
    const r = this.db.get<Row>("SELECT * FROM scan_cache WHERE path_key=?", pathKey(rel));
    return r ? { mtimeMs: Number(r.mtime_ms), size: Number(r.size), hash: String(r.hash) } : null;
  }
  setCached(rel: string, mtimeMs: number, size: number, hash: string) {
    this.db.run("INSERT INTO scan_cache (path_key, mtime_ms, size, hash) VALUES (?,?,?,?) ON CONFLICT(path_key) DO UPDATE SET mtime_ms=excluded.mtime_ms, size=excluded.size, hash=excluded.hash", pathKey(rel), mtimeMs, size, hash);
  }
  dropCached(rel: string) {
    this.db.run("DELETE FROM scan_cache WHERE path_key=?", pathKey(rel));
  }

  addActivity(kind: string, p: string | null, revision: number | null, actor: string | null, detail?: unknown): ActivityItem {
    const ts = nowIso();
    const r = this.db.run("INSERT INTO activity (ts, kind, path, revision, actor, detail) VALUES (?,?,?,?,?,?)", ts, kind, p, revision, actor, detail === undefined ? null : JSON.stringify(detail));
    return { id: r.lastInsertRowid, ts, kind, path: p, revision, actor, detail: detail ?? null };
  }
  activity(opts: { limit?: number; kind?: string; path?: string; actor?: string; since?: string } = {}): ActivityItem[] {
    const where: string[] = [];
    const params: (string | number)[] = [];
    if (opts.kind) {
      where.push("kind LIKE ?");
      params.push(opts.kind + "%");
    }
    if (opts.path) {
      where.push("lower(path) LIKE ?");
      params.push("%" + opts.path.toLowerCase() + "%");
    }
    if (opts.actor) {
      where.push("actor = ?");
      params.push(opts.actor);
    }
    if (opts.since) {
      where.push("ts >= ?");
      params.push(opts.since);
    }
    const sql = `SELECT * FROM activity ${where.length ? "WHERE " + where.join(" AND ") : ""} ORDER BY id DESC LIMIT ?`;
    params.push(opts.limit ?? 200);
    return this.db.all<Row>(sql, ...params).map((r) => ({ id: Number(r.id), ts: String(r.ts), kind: String(r.kind), path: (r.path as string) ?? null, revision: r.revision == null ? null : Number(r.revision), actor: (r.actor as string) ?? null, detail: r.detail ? JSON.parse(String(r.detail)) : null }));
  }
  pruneActivity(keep = 20000) {
    this.db.run("DELETE FROM activity WHERE id < (SELECT MAX(id) - ? FROM activity)", keep);
  }
}

function rowToConflict(r: Row): LocalConflict {
  return {
    id: String(r.id), path: String(r.path), type: String(r.type), reason: String(r.reason), baseHash: (r.base_hash as string) ?? null,
    localHash: (r.local_hash as string) ?? null, remoteHash: (r.remote_hash as string) ?? null, remoteRevision: r.remote_revision == null ? null : Number(r.remote_revision),
    status: String(r.status) as "open" | "resolved", resolution: (r.resolution as string) ?? null, createdAt: String(r.created_at),
  };
}
