import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { EventEmitter } from "node:events";
import chokidar, { type FSWatcher } from "chokidar";
import { ClientStore, type ShadowEntry, type LocalConflict } from "./store";
import { Connection, type ConnCredentials, type ConnState } from "./connection";
import { readDisk, atomicWrite, deleteFile, renameFile, makeDir, removeDirIfEmpty, walk, cleanupTemp, type DiskState } from "./fsops";
import { SyncRules } from "../ignore";
import { normalizeRelPath, pathKey, toRel, parentOf, isUnder } from "../paths";
import { sha256, randomId } from "../hash";
import type { ComponentLogger } from "../log";
import type {
  CommittedOp, ProposedOp, PayloadOf, Frame, LockInfo, TaskInfo, PresenceInfo, LeaseInfo, AgentMessage, ConflictInfo, Origin, Entry,
} from "../protocol";

export interface EngineOptions {
  root: string;
  dataDir: string;
  url: string;
  creds: ConnCredentials;
  log: ComponentLogger;
  rules?: SyncRules;
  debounceMs?: number;
  scanIntervalMs?: number;
  guardMinDeletes?: number;
  guardRatio?: number;
  requireJoinReview?: boolean;
  maxFileBytes?: number;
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

export type EngineState =
  | ConnState | "syncing" | "join_review" | "paused" | "guard_hold" | "root_missing" | "synchronized";

type PlannedOp =
  | { t: "put"; rel: string; disk: DiskState; base: ShadowEntry | null }
  | { t: "delete"; rel: string; base: ShadowEntry }
  | { t: "rename"; from: string; to: string; base: ShadowEntry; disk: DiskState }
  | { t: "mkdir"; rel: string }
  | { t: "rmdir"; rel: string; base: ShadowEntry };

export class SyncEngine extends EventEmitter {
  readonly store: ClientStore;
  readonly conn: Connection;
  readonly rules: SyncRules;
  readonly root: string;
  private watcher: FSWatcher | null = null;
  private dirty = new Set<string>();
  private flushTimer: NodeJS.Timeout | null = null;
  private firstDirtyAt = 0;
  private scanTimer: NodeJS.Timeout | null = null;
  private presenceTimer: NodeJS.Timeout | null = null;
  private ackTimer: NodeJS.Timeout | null = null;
  private chain: Promise<unknown> = Promise.resolve();
  private inflight = new Map<string, string>();
  private noRename = new Set<string>();
  private caughtUp = false;
  private resuming = false;
  private stopped = true;
  private userPaused = false;
  private rootMissing = false;
  private pendingResync = false;
  joinPlan: JoinPlan | null = null;
  private joinResolve: ((ok: boolean) => void) | null = null;
  guard: { deletes: string[]; createdAt: string; backupDir: string } | null = null;
  private guardApproved = new Set<string>();
  private expected = new Map<string, { hash: string | null; origin: Origin; until: number }>();
  headRevision = 0;
  lastSyncAt: string | null = null;
  locks: LockInfo[] = [];
  tasks: TaskInfo[] = [];
  developers: PresenceInfo[] = [];
  lease: LeaseInfo = { holderClientId: null, holderName: null, generation: 0, expiresAt: null };
  messages: AgentMessage[] = [];
  hostConflicts: ConflictInfo[] = [];
  studioPresence: PresenceInfo["studio"] = null;
  agentPresence: PresenceInfo["agent"] = null;
  private opts: Required<Omit<EngineOptions, "rules" | "creds" | "log" | "url" | "root" | "dataDir">>;

  constructor(private readonly o: EngineOptions) {
    super();
    this.root = o.root;
    this.rules = o.rules ?? new SyncRules(o.root);
    this.store = new ClientStore(o.dataDir);
    this.conn = new Connection(o.url, o.creds, o.log);
    this.opts = {
      debounceMs: o.debounceMs ?? 120,
      scanIntervalMs: o.scanIntervalMs ?? 30_000,
      guardMinDeletes: o.guardMinDeletes ?? 20,
      guardRatio: o.guardRatio ?? 0.3,
      requireJoinReview: o.requireJoinReview ?? true,
      maxFileBytes: o.maxFileBytes ?? 8 * 1024 * 1024,
    };
    this.headRevision = this.store.lastRevision();
    this.conn.on("state", (s: ConnState) => {
      if (s !== "connected") this.caughtUp = false;
      this.emitStatus();
    });
    this.conn.on("authenticated", () => this.serial(() => this.onAuthenticated()));
    this.conn.on("frame", (f: Frame) => this.onFrame(f));
    this.conn.on("credentials", (c) => this.emit("credentials", c));
    this.conn.on("fatal", (msg) => {
      this.activity("connection.fatal", null, null, null, { message: msg });
      this.emitStatus();
    });
  }

  private get log() {
    return this.o.log;
  }

  private serial<T>(fn: () => Promise<T> | T): Promise<T> {
    const guarded = () => (this.stopped ? (undefined as T) : fn());
    const next = this.chain.then(guarded, guarded);
    this.chain = next.catch((e) => this.log.error("engine task failed", { err: e }));
    return next;
  }

  async start(): Promise<void> {
    this.stopped = false;
    if (!fs.existsSync(this.root)) {
      this.rootMissing = true;
      this.log.error("project root missing", { root: this.root });
    } else {
      const n = await cleanupTemp(this.root);
      if (n) this.log.info("removed stale temp files", { n });
      await this.startWatcher();
    }
    this.scanTimer = setInterval(() => void this.periodicScan(), this.opts.scanIntervalMs);
    this.presenceTimer = setInterval(() => this.sendPresence(), 5000);
    this.conn.start();
    this.emitStatus();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    for (const t of [this.flushTimer, this.ackTimer, this.statusTimer]) if (t) clearTimeout(t);
    this.statusTimer = null;
    for (const t of [this.scanTimer, this.presenceTimer]) if (t) clearInterval(t);
    this.flushTimer = this.ackTimer = this.scanTimer = this.presenceTimer = null;
    if (this.watcher) await this.watcher.close();
    this.watcher = null;
    this.conn.stop();
    await this.chain.catch(() => undefined);
    this.store.close();
  }

  private async startWatcher() {
    this.watcher = chokidar.watch(this.root, {
      ignoreInitial: true,
      followSymlinks: false,
      persistent: true,
      ignored: (abs: string, stats?: fs.Stats) => {
        const rel = toRel(this.root, abs);
        if (!rel) return false;
        const base = path.basename(abs);
        if (base.startsWith(".nexus-tmp-")) return true;
        if (stats) return this.rules.isIgnored(rel, stats.isDirectory());
        return this.rules.isIgnored(rel, true) && this.rules.isSecurityIgnored(rel, true);
      },
    });
    this.watcher.on("all", (event, abs) => {
      const rel = toRel(this.root, abs);
      if (!rel) {
        if (event === "unlinkDir" && path.resolve(abs) === path.resolve(this.root)) this.onRootMissing();
        return;
      }
      if (rel === ".nexusignore") this.rules.reloadNexusIgnore();
      this.markDirty(rel);
      if (event === "unlinkDir") for (const s of this.store.allShadow()) if (isUnder(s.path, rel)) this.markDirty(s.path);
      if (event === "addDir") void this.markTreeDirty(rel);
    });
    this.watcher.on("error", (e) => this.log.warn("watcher error", { err: e }));
    await new Promise<void>((r) => this.watcher!.once("ready", () => r()));
  }

  private async markTreeDirty(rel: string) {
    try {
      const items: string[] = [];
      await walk(this.root, this.rules, (i) => items.push(i.rel), rel);
      for (const i of items) this.markDirty(i);
    } catch {
    }
  }

  private onRootMissing() {
    this.rootMissing = true;
    this.activity("root.missing", null, null, null, { root: this.root });
    this.emitStatus();
  }

  markDirty(rel: string) {
    let norm: string;
    try {
      norm = normalizeRelPath(rel);
    } catch {
      return;
    }
    if (this.dirty.size === 0) this.firstDirtyAt = Date.now();
    this.dirty.add(norm);
    if (this.flushTimer) clearTimeout(this.flushTimer);
    const waited = Date.now() - this.firstDirtyAt;
    const delay = waited > 1000 ? 0 : this.opts.debounceMs;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null;
      void this.flush();
    }, delay);
    this.emitStatus();
  }

  private flush() {
    return this.serial(async () => {
      if (!fs.existsSync(this.root)) {
        this.onRootMissing();
        return;
      }
      if (this.rootMissing) {
        this.rootMissing = false;
        this.activity("root.restored", null, null, null, {});
      }
      if (!this.canPropose()) {
        this.emitStatus();
        return;
      }
      const paths = [...this.dirty];
      this.dirty.clear();
      await this.reconcile(paths);
      this.emitStatus();
    });
  }

  private canPropose(): boolean {
    return !this.stopped && this.conn.isOpen() && this.caughtUp && !this.userPaused && !this.rootMissing && !this.joinPlan && this.conn.role !== "viewer";
  }

  private lastScanMs = 0;
  private lastScanAt = 0;

  private async periodicScan(force = false) {
    if (this.stopped || this.rootMissing) return;
    if (!force && (this.inflight.size > 0 || this.dirty.size > 0 || Date.now() - this.lastScanAt < this.lastScanMs * 10)) return;
    await this.serial(async () => {
      if (!fs.existsSync(this.root)) return this.onRootMissing();
      const t = Date.now();
      const d = await this.scanDirty();
      this.lastScanMs = Date.now() - t;
      this.lastScanAt = Date.now();
      for (const p of d) this.dirty.add(p);
    });
    if (this.dirty.size) void this.flush();
  }

  async scanDirty(): Promise<string[]> {
    const seen = new Set<string>();
    const out: string[] = [];
    const files: Array<{ rel: string; size: number; mtimeMs: number }> = [];
    await walk(this.root, this.rules, (i) => {
      seen.add(pathKey(i.rel));
      if (i.kind === "dir") {
        const s = this.store.shadow(i.rel);
        if (!s || s.kind !== "dir") out.push(i.rel);
      } else files.push(i);
    });
    for (const f of files) {
      const s = this.store.shadow(f.rel);
      const c = this.store.cached(f.rel);
      let h: string | null = null;
      if (c && c.mtimeMs === f.mtimeMs && c.size === f.size) h = c.hash;
      else {
        try {
          const d = await readDisk(this.root, f.rel);
          if (d.kind === "file" && d.hash) {
            h = d.hash;
            this.store.setCached(f.rel, d.mtimeMs, d.size, d.hash);
          }
        } catch {
          continue;
        }
      }
      if (!s || s.kind !== "file" || s.hash !== h) out.push(f.rel);
    }
    for (const s of this.store.allShadow()) {
      if (seen.has(pathKey(s.path))) continue;
      if (this.rules.isIgnored(s.path, s.kind === "dir")) continue;
      out.push(s.path);
    }
    return out;
  }

  private async onAuthenticated() {
    this.caughtUp = false;
    this.activity("connection.up", null, null, null, { role: this.conn.role });
    const epoch = this.store.getMeta("epoch");
    const last = this.store.lastRevision();
    const firstJoin = !epoch || this.store.getMeta("joined") !== "1";
    if (firstJoin || epoch !== this.conn.epoch) {
      await this.snapshotSync(firstJoin);
      return;
    }
    this.resuming = true;
    this.conn.send("RESUME_SESSION", { lastRevision: last, epoch: epoch! }, randomId("rs_"));
  }

  private async snapshotSync(firstJoin: boolean) {
    let snap: PayloadOf<"SNAPSHOT_RESPONSE">;
    try {
      const f = await this.conn.request("SNAPSHOT_REQUEST", {}, ["SNAPSHOT_RESPONSE"], 120_000);
      snap = f.p as PayloadOf<"SNAPSHOT_RESPONSE">;
    } catch (e) {
      this.log.warn("snapshot request failed", { err: (e as Error).message });
      return;
    }
    const plan = await this.computeJoinPlan(snap.entries, snap.revision);
    if (firstJoin && plan.needsConfirmation && this.opts.requireJoinReview) {
      this.joinPlan = plan;
      this.activity("join.review", null, snap.revision, null, { download: plan.download.length, differ: plan.differ.length, localOnly: plan.localOnly.length });
      this.emit("joinPlan", plan);
      this.emitStatus();
      const ok = await new Promise<boolean>((r) => (this.joinResolve = r));
      this.joinResolve = null;
      if (!ok) {
        this.joinPlan = null;
        this.userPaused = true;
        this.activity("join.declined", null, null, null, {});
        this.emitStatus();
        return;
      }
      await this.backupLocal("before-initial-join");
      this.joinPlan = null;
    }
    await this.applySnapshot(snap.entries, snap.revision, snap.epoch);
    this.store.setMeta("joined", "1");
    this.activity(firstJoin ? "join.complete" : "resync.complete", null, snap.revision, null, plan);
    this.resuming = true;
    this.conn.send("RESUME_SESSION", { lastRevision: snap.revision, epoch: snap.epoch }, randomId("rs_"));
  }

  async computeJoinPlan(entries: Entry[], revision: number): Promise<JoinPlan> {
    const plan: JoinPlan = { hostRevision: revision, download: [], identical: [], differ: [], localOnly: [], localFileCount: 0, needsConfirmation: false };
    const remoteKeys = new Map(entries.map((e) => [pathKey(e.path), e]));
    const local: Array<{ rel: string; kind: "file" | "dir" }> = [];
    if (fs.existsSync(this.root)) await walk(this.root, this.rules, (i) => local.push({ rel: i.rel, kind: i.kind }));
    const localKeys = new Set(local.map((l) => pathKey(l.rel)));
    for (const l of local) {
      if (l.kind !== "file") continue;
      plan.localFileCount++;
      const r = remoteKeys.get(pathKey(l.rel));
      if (!r) plan.localOnly.push(l.rel);
      else {
        const d = await readDisk(this.root, l.rel);
        if (d.hash === r.hash) plan.identical.push(l.rel);
        else plan.differ.push(l.rel);
      }
    }
    for (const e of entries) if (e.kind === "file" && !localKeys.has(pathKey(e.path))) plan.download.push(e.path);
    plan.needsConfirmation = plan.differ.length > 0 || plan.localOnly.length > 0;
    return plan;
  }

  confirmJoin(accept: boolean) {
    if (this.joinResolve) this.joinResolve(accept);
  }

  private async applySnapshot(entries: Entry[], revision: number, epoch: string) {
    const need = entries.filter((e) => e.kind === "file" && e.hash && !this.store.blobs.has(e.hash)).map((e) => e.hash!) as string[];
    await this.fetchBlobs([...new Set(need)]);
    const remoteKeys = new Set(entries.map((e) => pathKey(e.path)));
    const dirs = entries.filter((e) => e.kind === "dir").sort((a, b) => a.path.length - b.path.length);
    for (const e of dirs) {
      const d = await readDisk(this.root, e.path, false).catch(() => null);
      if (d && d.kind === "absent") await makeDir(this.root, e.path).catch(() => undefined);
      if (d && (d.kind === "absent" || d.kind === "dir")) this.store.setShadow({ path: e.path, kind: "dir", hash: null, revision: e.revision });
    }
    for (const e of entries) {
      if (e.kind !== "file") continue;
      await this.applyRemoteFile(e.path, e.hash!, e.revision, null);
    }
    for (const s of this.store.allShadow().sort((a, b) => b.path.length - a.path.length)) {
      if (remoteKeys.has(pathKey(s.path))) continue;
      await this.applyRemoteDelete(s.path, s.kind);
    }
    this.store.db.tx(() => {
      this.store.replaceRemote(entries.map((e) => ({ path: e.path, kind: e.kind, hash: e.hash, revision: e.revision })));
      this.store.setMeta("epoch", epoch);
      this.store.setMeta("lastRevision", revision);
    });
    this.headRevision = Math.max(this.headRevision, revision);
    for (const p of await this.scanDirty()) this.dirty.add(p);
  }

  private async fetchBlobs(hashes: string[]) {
    for (let i = 0; i < hashes.length; i += 64) {
      const chunk = hashes.slice(i, i + 64);
      const f = await this.conn.request("BLOB_REQUEST", { hashes: chunk }, ["BLOB_RESPONSE"], 120_000);
      const p = f.p as PayloadOf<"BLOB_RESPONSE">;
      for (const b of p.blobs) this.store.blobs.put(Buffer.from(b.content, "base64"), b.hash);
      const stillMissing = p.missing.filter((h) => !this.store.blobs.has(h));
      for (const h of stillMissing) {
        const g = await this.conn.request("BLOB_REQUEST", { hashes: [h] }, ["BLOB_RESPONSE"], 120_000);
        for (const b of (g.p as PayloadOf<"BLOB_RESPONSE">).blobs) this.store.blobs.put(Buffer.from(b.content, "base64"), b.hash);
      }
    }
  }

  private onFrame(f: Frame) {
    switch (f.t) {
      case "OPERATION_BATCH": {
        const p = f.p as PayloadOf<"OPERATION_BATCH">;
        void this.serial(async () => {
          for (const op of p.ops) await this.applyCommitted(op);
          this.headRevision = Math.max(this.headRevision, p.headRevision);
          if (p.complete && this.resuming) {
            this.resuming = false;
            this.caughtUp = true;
            this.lastSyncAt = new Date().toISOString();
            await this.afterCatchUp();
          }
          this.emitStatus();
        });
        return;
      }
      case "SNAPSHOT_REQUIRED":
        void this.serial(async () => {
          this.resuming = false;
          await this.snapshotSync(false);
        });
        return;
      case "CHANGE_COMMITTED": {
        const op = (f.p as PayloadOf<"CHANGE_COMMITTED">).op;
        void this.serial(async () => {
          this.headRevision = Math.max(this.headRevision, op.revision);
          if (!this.caughtUp) return;
          await this.applyCommitted(op);
          this.emitStatus();
        });
        return;
      }
      case "CHANGE_REJECTED":
        void this.serial(() => this.onRejected(f.p as PayloadOf<"CHANGE_REJECTED">));
        return;
      case "OK": {
        const p = f.p as { operationId?: string; status?: string; revision?: number; hash?: string | null };
        if (p.operationId && p.status === "idempotent") void this.serial(() => this.onIdempotent(p.operationId!, p.revision ?? 0, p.hash ?? null));
        return;
      }
      case "LOCKS_UPDATE":
        this.locks = (f.p as PayloadOf<"LOCKS_UPDATE">).locks;
        this.emit("locks", this.locks);
        void this.serial(() => this.retryLockBlocked());
        return;
      case "TASKS_UPDATE":
        this.tasks = (f.p as PayloadOf<"TASKS_UPDATE">).tasks;
        this.emit("tasks", this.tasks);
        return;
      case "PRESENCE":
        this.developers = (f.p as PayloadOf<"PRESENCE">).developers;
        this.emit("presence", this.developers);
        return;
      case "STUDIO_LEASE":
        this.lease = (f.p as PayloadOf<"STUDIO_LEASE">).lease;
        this.emit("lease", this.lease);
        return;
      case "AGENT_MESSAGE":
        this.messages.push((f.p as PayloadOf<"AGENT_MESSAGE">).message);
        if (this.messages.length > 200) this.messages.shift();
        this.emit("message", (f.p as PayloadOf<"AGENT_MESSAGE">).message);
        return;
      case "CONFLICT_DETECTED": {
        const c = (f.p as PayloadOf<"CONFLICT_DETECTED">).conflict;
        this.hostConflicts = [...this.hostConflicts.filter((x) => x.conflictId !== c.conflictId), c];
        this.emit("hostConflicts", this.hostConflicts);
        return;
      }
      case "CONFLICT_RESOLVED": {
        const p = f.p as PayloadOf<"CONFLICT_RESOLVED">;
        this.hostConflicts = this.hostConflicts.filter((x) => x.conflictId !== p.conflictId);
        this.emit("hostConflicts", this.hostConflicts);
        return;
      }
      case "DISCONNECT":
        this.activity("connection.host_disconnect", null, null, null, f.p);
        return;
      case "ERROR":
        this.log.warn("host error", f.p);
        return;
    }
  }

  private async afterCatchUp() {
    this.activity("sync.caught_up", null, this.store.lastRevision(), null, {});
    await this.refreshState();
    for (const op of this.store.outbox()) {
      const content = op.contentHash && (op.kind === "FILE_CREATE" || op.kind === "FILE_MODIFY") ? this.store.blobs.get(op.contentHash) : null;
      if ((op.kind === "FILE_CREATE" || op.kind === "FILE_MODIFY") && !content) {
        this.store.removeOutbox(op.operationId);
        this.dirty.add(op.path);
        continue;
      }
      this.inflight.set(pathKey(op.path), op.operationId);
      if (op.newPath) this.inflight.set(pathKey(op.newPath), op.operationId);
      this.store.bumpAttempts(op.operationId);
      this.conn.send("CHANGE_PROPOSAL", { op: content ? { ...op, content: content.toString("base64") } : op }, op.operationId);
    }
    for (const p of await this.scanDirty()) this.dirty.add(p);
    this.sendPresence();
    if (this.dirty.size) setImmediate(() => void this.flush());
  }

  async refreshState() {
    try {
      const f = await this.conn.request("STATE_REQUEST", {}, ["STATE"], 30_000);
      const s = f.p as PayloadOf<"STATE">;
      this.locks = s.locks;
      this.tasks = s.tasks;
      this.developers = s.developers;
      this.lease = s.lease;
      this.messages = s.messages;
      this.hostConflicts = s.conflicts;
      this.headRevision = Math.max(this.headRevision, s.headRevision);
      this.emit("locks", this.locks);
      this.emit("tasks", this.tasks);
      this.emit("presence", this.developers);
      this.emit("lease", this.lease);
      this.emit("hostConflicts", this.hostConflicts);
    } catch (e) {
      this.log.warn("state refresh failed", { err: (e as Error).message });
    }
  }

  private isOwn(op: CommittedOp): boolean {
    return !!this.store.outboxOp(op.operationId);
  }

  private async applyCommitted(op: CommittedOp) {
    const last = this.store.lastRevision();
    if (op.revision <= last) return;
    if (op.revision !== last + 1) {
      if (!this.resuming) {
        this.log.warn("revision gap, resuming", { have: last, got: op.revision });
        this.resuming = true;
        this.caughtUp = false;
        this.conn.send("RESUME_SESSION", { lastRevision: last, epoch: this.store.getMeta("epoch") ?? "" }, randomId("rs_"));
      }
      return;
    }
    const own = this.isOwn(op);
    const ownOp = own ? this.store.outboxOp(op.operationId) : null;
    try {
      switch (op.kind) {
        case "FILE_CREATE":
        case "FILE_MODIFY": {
          let content: Buffer | null = op.content ? Buffer.from(op.content, "base64") : op.hash ? this.store.blobs.get(op.hash) : null;
          if (!content && op.hash) {
            await this.fetchBlobs([op.hash]);
            content = this.store.blobs.get(op.hash);
          }
          if (!content || sha256(content) !== op.hash) throw new Error(`content for revision ${op.revision} missing or corrupt`);
          this.store.blobs.put(content, op.hash);
          if (own && ownOp) {
            const disk = await readDisk(this.root, op.path).catch(() => null);
            if (!op.merged || (disk && disk.hash === op.hash)) {
              this.store.setShadow({ path: op.path, kind: "file", hash: op.hash, revision: op.revision });
            } else if (disk && disk.kind === "file" && disk.hash === ownOp.contentHash) {
              await this.writeTracked(op.path, content, op.hash!, disk.hash, op.revision);
            } else {
              if (ownOp.baseHash) this.store.setShadow({ path: op.path, kind: "file", hash: ownOp.baseHash, revision: ownOp.baseRevision });
              else this.store.delShadow(op.path);
            }
          } else {
            await this.applyRemoteFile(op.path, op.hash!, op.revision, content);
          }
          this.store.setRemote({ path: op.path, kind: "file", hash: op.hash, revision: op.revision });
          this.ensureRemoteParents(op.path, op.revision);
          break;
        }
        case "FILE_DELETE":
        case "DIRECTORY_DELETE": {
          const kind = op.kind === "FILE_DELETE" ? "file" : "dir";
          if (own) this.store.delShadow(op.path);
          else await this.applyRemoteDelete(op.path, kind);
          this.store.delRemote(op.path);
          break;
        }
        case "FILE_RENAME":
        case "FILE_MOVE": {
          const to = op.newPath!;
          if (own) {
            this.store.delShadow(op.path);
            this.store.setShadow({ path: to, kind: "file", hash: op.hash, revision: op.revision });
          } else {
            const src = this.store.shadow(op.path);
            const disk = await readDisk(this.root, op.path).catch(() => null);
            const dst = await readDisk(this.root, to, false).catch(() => null);
            const fast = src && disk && disk.kind === "file" && disk.hash === src.hash && src.hash === op.hash && dst && (dst.kind === "absent" || pathKey(op.path) === pathKey(to));
            if (fast && (await renameFile(this.root, op.path, to, op.hash!))) {
              this.store.delShadow(op.path);
              this.store.setShadow({ path: to, kind: "file", hash: op.hash, revision: op.revision });
            } else {
              let content = op.hash ? this.store.blobs.get(op.hash) : null;
              if (!content && op.hash) {
                await this.fetchBlobs([op.hash]);
                content = this.store.blobs.get(op.hash);
              }
              if (!content) throw new Error("rename content unavailable");
              await this.applyRemoteFile(to, op.hash!, op.revision, content);
              await this.applyRemoteDelete(op.path, "file", src?.hash ?? op.hash);
            }
          }
          this.store.delRemote(op.path);
          this.store.setRemote({ path: to, kind: "file", hash: op.hash, revision: op.revision });
          this.ensureRemoteParents(to, op.revision);
          break;
        }
        case "DIRECTORY_CREATE": {
          const d = await readDisk(this.root, op.path, false).catch(() => null);
          if (d && d.kind === "absent") await makeDir(this.root, op.path);
          if (d && (d.kind === "absent" || d.kind === "dir")) this.store.setShadow({ path: op.path, kind: "dir", hash: null, revision: op.revision });
          this.store.setRemote({ path: op.path, kind: "dir", hash: null, revision: op.revision });
          this.ensureRemoteParents(op.path, op.revision);
          break;
        }
      }
    } catch (e) {
      this.log.error("failed to apply committed op", { rev: op.revision, path: op.path, err: e });
      this.activity("apply.error", op.path, op.revision, op.clientName, { message: (e as Error).message });
    }
    if (own) {
      this.store.removeOutbox(op.operationId);
      this.inflight.delete(pathKey(op.path));
      if (op.newPath) this.inflight.delete(pathKey(op.newPath));
      this.dirty.add(op.path);
      if (op.newPath) this.dirty.add(op.newPath);
    }
    this.store.setMeta("lastRevision", op.revision);
    this.lastSyncAt = new Date().toISOString();
    this.activity(own ? "commit.own" : "commit.remote", op.newPath ?? op.path, op.revision, op.clientName, { kind: op.kind, merged: !!op.merged, origin: op.origin });
    this.emit("applied", op);
    this.scheduleAck();
    if (own && this.dirty.size) setImmediate(() => void this.flush());
  }

  private ensureRemoteParents(rel: string, rev: number) {
    let p = parentOf(rel);
    while (p) {
      if (this.store.remote(p)) break;
      this.store.setRemote({ path: p, kind: "dir", hash: null, revision: rev });
      if (!this.store.shadow(p)) this.store.setShadow({ path: p, kind: "dir", hash: null, revision: rev });
      p = parentOf(p);
    }
  }

  private async applyRemoteFile(rel: string, hash: string, revision: number, content: Buffer | null) {
    const s = this.store.shadow(rel);
    let disk: DiskState;
    try {
      disk = await readDisk(this.root, rel);
    } catch (e) {
      this.log.warn("cannot read local path", { rel, err: (e as Error).message });
      return;
    }
    if (disk.kind === "file" && disk.hash === hash) {
      this.store.setShadow({ path: rel, kind: "file", hash, revision });
      return;
    }
    const clean = (disk.kind === "absent" && (!s || s.kind === "file")) || (disk.kind === "file" && s?.kind === "file" && s.hash === disk.hash);
    if (!clean) {
      this.log.info("local edits kept; remote version recorded", { rel, revision });
      this.activity("remote.deferred", rel, revision, null, { reason: "local file has unsynced changes" });
      return;
    }
    const body = content ?? this.store.blobs.get(hash);
    if (!body) throw new Error(`missing blob for ${rel}`);
    await this.writeTracked(rel, body, hash, disk.kind === "absent" ? null : disk.hash, revision);
  }

  private async writeTracked(rel: string, content: Buffer, hash: string, expectHash: string | null, revision: number) {
    if (!this.rules.isSecurityIgnored(rel, false)) {
      this.store.setShadow({ path: rel, kind: "file", hash, revision });
      const ok = await atomicWrite(this.root, rel, content, expectHash);
      if (!ok) {
        if (expectHash) this.store.setShadow({ path: rel, kind: "file", hash: expectHash, revision: revision - 1 });
        else this.store.delShadow(rel);
        this.dirty.add(rel);
        return;
      }
      const st = await fsp.stat(path.join(this.root, ...rel.split("/"))).catch(() => null);
      if (st) this.store.setCached(rel, st.mtimeMs, st.size, hash);
      this.emit("fileWritten", { path: rel, hash });
    }
  }

  private async applyRemoteDelete(rel: string, kind: "file" | "dir", baseHash?: string | null) {
    const s = this.store.shadow(rel);
    if (kind === "dir") {
      const ok = await removeDirIfEmpty(this.root, rel).catch(() => false);
      if (ok) this.store.delShadow(rel);
      else this.dirty.add(rel);
      return;
    }
    const disk = await readDisk(this.root, rel).catch(() => null);
    if (!disk || disk.kind === "absent") {
      this.store.delShadow(rel);
      return;
    }
    const expect = s?.hash ?? baseHash ?? null;
    if (disk.kind === "file" && disk.hash === expect && disk.content) {
      this.store.blobs.put(disk.content, disk.hash);
      if (await deleteFile(this.root, rel, disk.hash!)) {
        this.store.delShadow(rel);
        this.store.dropCached(rel);
        this.emit("fileWritten", { path: rel, hash: null });
        return;
      }
    }
    this.activity("remote.deferred", rel, null, null, { reason: "remote delete kept back: local file has unsynced changes" });
    this.dirty.add(rel);
  }

  private scheduleAck() {
    if (this.ackTimer) return;
    this.ackTimer = setTimeout(() => {
      this.ackTimer = null;
      this.conn.send("ACK", { revision: this.store.lastRevision() });
    }, 300);
  }

  private async reconcile(paths: string[]) {
    const planned: PlannedOp[] = [];
    const byKey = new Map<string, string>();
    for (const p of paths) byKey.set(pathKey(p), p);
    for (const rel of byKey.values()) {
      const key = pathKey(rel);
      if (this.inflight.has(key)) continue;
      if (this.rules.isIgnored(rel, false) && this.rules.isIgnored(rel, true)) continue;
      if (this.store.openConflictFor(rel)) continue;
      let disk: DiskState;
      try {
        disk = await readDisk(this.root, rel, true, !this.store.shadow(rel));
      } catch (e) {
        this.log.debug("read failed, retry later", { rel, err: (e as Error).message });
        this.dirty.add(rel);
        continue;
      }
      if (disk.kind === "other") continue;
      if (disk.kind === "file" && this.rules.isIgnored(rel, false)) continue;
      if (disk.kind === "dir" && this.rules.isIgnored(rel, true)) continue;
      const blocked = this.store.blocked(rel);
      if (blocked) {
        const curHash = disk.kind === "file" ? disk.hash : null;
        if (blocked.code === "LOCKED" && this.lockBlocks(rel)) continue;
        if (blocked.code !== "LOCKED" && blocked.localHash === curHash) continue;
        this.store.unblock(rel);
      }
      const s = this.store.shadow(rel);
      const relOnDisk = disk.actualPath ?? rel;
      if (disk.kind === "file") {
        if (s && s.kind === "file" && s.hash === disk.hash) continue;
        if (disk.size > this.opts.maxFileBytes) {
          this.store.setBlocked(rel, "TOO_LARGE", `file is ${disk.size} bytes (limit ${this.opts.maxFileBytes})`, disk.hash);
          continue;
        }
        planned.push({ t: "put", rel: s ? s.path : relOnDisk, disk, base: s && s.kind === "file" ? s : null });
      } else if (disk.kind === "dir") {
        if (s && s.kind === "dir") continue;
        planned.push({ t: "mkdir", rel: relOnDisk });
      } else {
        if (!s) continue;
        if (s.kind === "file") planned.push({ t: "delete", rel: s.path, base: s });
        else planned.push({ t: "rmdir", rel: s.path, base: s });
      }
    }
    const deletes = planned.filter((p): p is Extract<PlannedOp, { t: "delete" }> => p.t === "delete");
    const creates = planned.filter((p): p is Extract<PlannedOp, { t: "put" }> => p.t === "put" && !p.base);
    const used = new Set<PlannedOp>();
    const renames: PlannedOp[] = [];
    for (const d of deletes) {
      if (this.noRename.has(pathKey(d.rel))) continue;
      const c = creates.find((c) => !used.has(c) && c.disk.hash === d.base.hash && !this.noRename.has(pathKey(c.rel)));
      if (!c) continue;
      used.add(c);
      used.add(d);
      renames.push({ t: "rename", from: d.rel, to: c.rel, base: d.base, disk: c.disk });
    }
    this.noRename.clear();
    const rest = planned.filter((p) => !used.has(p));
    const fileDeletes = rest.filter((p) => p.t === "delete").map((p) => (p as { rel: string }).rel).filter((r) => !this.guardApproved.has(pathKey(r)));
    if (fileDeletes.length >= this.opts.guardMinDeletes && fileDeletes.length > this.store.shadowFileCount() * this.opts.guardRatio) {
      await this.holdForGuard(fileDeletes);
      const held = new Set(fileDeletes.map(pathKey));
      for (let i = rest.length - 1; i >= 0; i--) {
        const p = rest[i]!;
        if ((p.t === "delete" && held.has(pathKey(p.rel))) || p.t === "rmdir") rest.splice(i, 1);
      }
    }
    for (const r of fileDeletes) this.guardApproved.delete(pathKey(r));
    const order = (p: PlannedOp) => (p.t === "mkdir" ? 0 : p.t === "rename" ? 1 : p.t === "put" ? 2 : p.t === "delete" ? 3 : 4);
    const all = [...renames, ...rest].sort((a, b) => {
      const d = order(a) - order(b);
      if (d) return d;
      const la = "rel" in a ? a.rel.length : a.from.length;
      const lb = "rel" in b ? b.rel.length : b.from.length;
      return a.t === "rmdir" ? lb - la : la - lb;
    });
    for (const p of all) this.propose(p);
  }

  private lockBlocks(rel: string): boolean {
    const me = this.conn["creds"].clientId as string | undefined;
    return this.locks.some((l) => l.ownerClientId !== me && Date.parse(l.expiresAt) > Date.now() && ((l.scope === "file" && pathKey(l.path) === pathKey(rel)) || (l.scope === "dir" && isUnder(rel, l.path))));
  }

  private async retryLockBlocked() {
    for (const b of this.store.allBlocked()) {
      if (b.code !== "LOCKED") continue;
      if (!this.lockBlocks(b.path)) {
        this.store.unblock(b.path);
        this.dirty.add(b.path);
        this.activity("lock.unblocked", b.path, null, null, {});
      }
    }
    if (this.dirty.size) setImmediate(() => void this.flush());
  }

  private originFor(rel: string, hash: string | null): Origin {
    const e = this.expected.get(pathKey(rel));
    if (e && e.until > Date.now() && e.hash === hash) {
      this.expected.delete(pathKey(rel));
      return e.origin;
    }
    return "filesystem";
  }

  expectOrigin(rel: string, hash: string | null, origin: Origin) {
    this.expected.set(pathKey(rel), { hash, origin, until: Date.now() + 30_000 });
  }

  private propose(p: PlannedOp) {
    const ts = new Date().toISOString();
    let op: ProposedOp;
    let content: Buffer | undefined;
    switch (p.t) {
      case "put":
        content = p.disk.content!;
        this.store.blobs.put(content, p.disk.hash);
        op = {
          operationId: randomId("op_"), kind: p.base ? "FILE_MODIFY" : "FILE_CREATE", path: p.rel, baseRevision: p.base?.revision ?? 0,
          baseHash: p.base?.hash ?? null, contentHash: p.disk.hash, origin: this.originFor(p.rel, p.disk.hash), timestamp: ts,
        };
        break;
      case "delete":
        op = { operationId: randomId("op_"), kind: "FILE_DELETE", path: p.rel, baseRevision: p.base.revision, baseHash: p.base.hash, contentHash: null, origin: this.originFor(p.rel, null), timestamp: ts };
        break;
      case "rename":
        op = {
          operationId: randomId("op_"), kind: parentOf(p.from) === parentOf(p.to) ? "FILE_RENAME" : "FILE_MOVE", path: p.from, newPath: p.to,
          baseRevision: p.base.revision, baseHash: p.base.hash, contentHash: p.base.hash, origin: "filesystem", timestamp: ts,
        };
        break;
      case "mkdir":
        op = { operationId: randomId("op_"), kind: "DIRECTORY_CREATE", path: p.rel, baseRevision: 0, baseHash: null, contentHash: null, origin: "filesystem", timestamp: ts };
        break;
      case "rmdir":
        op = { operationId: randomId("op_"), kind: "DIRECTORY_DELETE", path: p.rel, baseRevision: p.base.revision, baseHash: null, contentHash: null, origin: "filesystem", timestamp: ts };
        break;
    }
    const conflict = this.store.openConflictFor(op.path);
    if (conflict) return;
    this.store.addOutbox(op);
    this.inflight.set(pathKey(op.path), op.operationId);
    if (op.newPath) this.inflight.set(pathKey(op.newPath), op.operationId);
    this.activity("local." + op.kind.toLowerCase(), op.newPath ?? op.path, null, "local", { operationId: op.operationId, origin: op.origin });
    this.conn.send("CHANGE_PROPOSAL", { op: content ? { ...op, content: content.toString("base64") } : op }, op.operationId);
  }

  private proposeResolution(rel: string, content: Buffer, remoteHash: string | null, remoteRevision: number, conflictId: string) {
    const h = this.store.blobs.put(content);
    const op: ProposedOp = {
      operationId: randomId("op_"), kind: remoteHash ? "FILE_MODIFY" : "FILE_CREATE", path: rel, baseRevision: remoteRevision, baseHash: remoteHash,
      contentHash: h, origin: "resolution", timestamp: new Date().toISOString(), resolvesConflictId: conflictId,
    };
    this.store.addOutbox(op);
    this.inflight.set(pathKey(rel), op.operationId);
    this.conn.send("CHANGE_PROPOSAL", { op: { ...op, content: content.toString("base64") } }, op.operationId);
  }

  private async onIdempotent(opId: string, revision: number, hash: string | null) {
    const op = this.store.outboxOp(opId);
    if (!op) return;
    this.store.removeOutbox(opId);
    this.inflight.delete(pathKey(op.path));
    if (op.newPath) this.inflight.delete(pathKey(op.newPath));
    if (op.kind === "FILE_DELETE" || op.kind === "DIRECTORY_DELETE") this.store.delShadow(op.path);
    else if (op.kind === "DIRECTORY_CREATE") this.store.setShadow({ path: op.path, kind: "dir", hash: null, revision });
    else if (hash) this.store.setShadow({ path: op.newPath ?? op.path, kind: "file", hash, revision });
    if (op.resolvesConflictId) this.resolveLocalByHost(op.resolvesConflictId, "converged");
    this.dirty.add(op.path);
    setImmediate(() => void this.flush());
  }

  private async onRejected(p: PayloadOf<"CHANGE_REJECTED">) {
    const op = this.store.outboxOp(p.operationId);
    if (!op) return;
    this.store.removeOutbox(p.operationId);
    this.inflight.delete(pathKey(op.path));
    if (op.newPath) this.inflight.delete(pathKey(op.newPath));
    const rel = op.newPath ?? op.path;
    this.activity("rejected", rel, null, null, { code: p.code, message: p.message });
    switch (p.code) {
      case "LOCKED":
        this.store.setBlocked(op.path, "LOCKED", p.message, op.contentHash);
        this.emit("blocked", { path: op.path, reason: p.message });
        break;
      case "CONFLICT":
      case "CASE_COLLISION": {
        const c = p.conflict;
        const id = c?.conflictId ?? randomId("lcf_");
        this.store.upsertConflict({
          id, path: op.path, type: c?.type ?? p.code.toLowerCase(), reason: p.message, baseHash: op.baseHash, localHash: op.contentHash,
          remoteHash: p.currentHash ?? c?.currentHash ?? null, remoteRevision: p.currentRevision ?? c?.currentRevision ?? null,
        });
        const rh = p.currentHash ?? c?.currentHash;
        if (rh && !this.store.blobs.has(rh)) await this.fetchBlobs([rh]).catch(() => undefined);
        if (op.baseHash && !this.store.blobs.has(op.baseHash)) await this.fetchBlobs([op.baseHash]).catch(() => undefined);
        this.emit("conflict", this.store.conflict(id));
        break;
      }
      case "BASE_MISMATCH":
        this.noRename.add(pathKey(op.path));
        if (op.newPath) this.noRename.add(pathKey(op.newPath));
        this.dirty.add(op.path);
        if (op.newPath) this.dirty.add(op.newPath);
        setImmediate(() => void this.flush());
        break;
      case "DIR_NOT_EMPTY":
        break;
      default:
        this.store.setBlocked(op.path, p.code, p.message, op.contentHash);
        this.emit("blocked", { path: op.path, reason: p.message });
    }
    this.emitStatus();
  }

  conflictDetails(id: string) {
    const c = this.store.conflict(id);
    if (!c) return null;
    const read = (h: string | null) => (h ? this.store.blobs.get(h)?.toString("utf8") ?? null : null);
    let localNow: string | null = null;
    try {
      localNow = fs.readFileSync(path.join(this.root, ...c.path.split("/")), "utf8");
    } catch {
      localNow = null;
    }
    return { ...c, base: read(c.baseHash), local: localNow ?? read(c.localHash), remote: read(c.remoteHash) };
  }

  async resolveConflict(id: string, choice: "local" | "remote" | "manual", manualContent?: string): Promise<void> {
    return this.serial(async () => {
      const c = this.store.conflict(id);
      if (!c || c.status !== "open") throw new Error("conflict not open");
      const rel = c.path;
      const remote = this.store.remote(rel);
      const remoteHash = remote?.kind === "file" ? remote.hash : null;
      const remoteRev = remote?.revision ?? this.store.lastRevision();
      await this.backupFile(rel, "before-conflict-resolution");
      if (choice === "remote") {
        if (remoteHash) {
          let body = this.store.blobs.get(remoteHash);
          if (!body) {
            await this.fetchBlobs([remoteHash]);
            body = this.store.blobs.get(remoteHash);
          }
          if (!body) throw new Error("remote content unavailable");
          const disk = await readDisk(this.root, rel);
          this.store.setShadow({ path: rel, kind: "file", hash: remoteHash, revision: remoteRev });
          await atomicWrite(this.root, rel, body, disk.kind === "file" ? disk.hash : null);
        } else {
          const disk = await readDisk(this.root, rel);
          if (disk.kind === "file" && disk.hash) {
            this.store.blobs.put(disk.content!, disk.hash);
            await deleteFile(this.root, rel, disk.hash);
          }
          this.store.delShadow(rel);
        }
        this.store.resolveConflict(id, "remote");
        if (this.conn.isOpen()) this.conn.send("CONFLICT_RESOLVE", { conflictId: id, resolution: "remote" });
      } else {
        let content: Buffer;
        if (choice === "manual") {
          if (manualContent === undefined) {
            const disk = await readDisk(this.root, rel);
            if (disk.kind !== "file") throw new Error("no local file to use as manual resolution");
            content = disk.content!;
          } else {
            content = Buffer.from(manualContent, "utf8");
            const disk = await readDisk(this.root, rel);
            await atomicWrite(this.root, rel, content, disk.kind === "file" ? disk.hash : null);
          }
        } else {
          const disk = await readDisk(this.root, rel);
          if (disk.kind === "file") content = disk.content!;
          else if (c.localHash) content = this.store.blobs.get(c.localHash) ?? Buffer.alloc(0);
          else throw new Error("local version unavailable");
          if (disk.kind !== "file") await atomicWrite(this.root, rel, content, null);
        }
        this.store.resolveConflict(id, choice);
        this.proposeResolution(rel, content, remoteHash, remoteRev, id);
      }
      this.activity("conflict.resolved", rel, null, "local", { choice });
      this.emit("conflictResolved", { id, choice });
      this.emitStatus();
    });
  }

  private resolveLocalByHost(id: string, how: string) {
    const c = this.store.conflict(id);
    if (c && c.status === "open") this.store.resolveConflict(id, how);
  }

  exportConflict(id: string, destDir: string): string[] {
    const d = this.conflictDetails(id);
    if (!d) throw new Error("unknown conflict");
    fs.mkdirSync(destDir, { recursive: true });
    const base = path.basename(d.path);
    const out: string[] = [];
    for (const [suffix, text] of [["base", d.base], ["local", d.local], ["remote", d.remote]] as const) {
      if (text === null) continue;
      const f = path.join(destDir, `${base}.${suffix}`);
      fs.writeFileSync(f, text);
      out.push(f);
    }
    fs.writeFileSync(path.join(destDir, `${base}.conflict.json`), JSON.stringify({ ...d, base: undefined, local: undefined, remote: undefined }, null, 2));
    return out;
  }

  private async holdForGuard(deletes: string[]) {
    if (this.guard) {
      const merged = new Set([...this.guard.deletes, ...deletes]);
      this.guard.deletes = [...merged];
      this.emitStatus();
      return;
    }
    const backupDir = await this.backupShadow("before-mass-delete");
    this.guard = { deletes, createdAt: new Date().toISOString(), backupDir };
    this.activity("guard.hold", null, null, null, { deletes: deletes.length, backupDir });
    this.emit("guard", this.guard);
    this.emitStatus();
  }

  async resolveGuard(approve: boolean): Promise<void> {
    return this.serial(async () => {
      const g = this.guard;
      if (!g) return;
      this.guard = null;
      if (approve) {
        for (const r of g.deletes) {
          this.guardApproved.add(pathKey(r));
          this.dirty.add(r);
        }
        this.activity("guard.approved", null, null, null, { deletes: g.deletes.length });
      } else {
        let restored = 0;
        for (const r of g.deletes) {
          const s = this.store.shadow(r);
          if (!s?.hash) continue;
          const body = this.store.blobs.get(s.hash);
          if (body && (await atomicWrite(this.root, r, body, null).catch(() => false))) restored++;
        }
        this.activity("guard.restored", null, null, null, { restored });
      }
      setImmediate(() => void this.flush());
      this.emitStatus();
    });
  }

  private backupsDir() {
    return path.join(this.o.dataDir, "backups");
  }

  async backupLocal(reason: string): Promise<string> {
    const dir = path.join(this.backupsDir(), `${new Date().toISOString().replace(/[:.]/g, "-")}-${reason}`);
    fs.mkdirSync(dir, { recursive: true });
    let n = 0;
    if (fs.existsSync(this.root))
      await walk(this.root, this.rules, (i) => {
        if (i.kind !== "file") return;
        const dst = path.join(dir, "files", ...i.rel.split("/"));
        fs.mkdirSync(path.dirname(dst), { recursive: true });
        try {
          fs.copyFileSync(path.join(this.root, ...i.rel.split("/")), dst);
          n++;
        } catch {
        }
      });
    fs.writeFileSync(path.join(dir, "backup.json"), JSON.stringify({ reason, createdAt: new Date().toISOString(), root: this.root, files: n }, null, 2));
    this.activity("backup.local", null, null, null, { dir, files: n, reason });
    return dir;
  }

  private async backupShadow(reason: string): Promise<string> {
    const dir = path.join(this.backupsDir(), `${new Date().toISOString().replace(/[:.]/g, "-")}-${reason}`);
    fs.mkdirSync(dir, { recursive: true });
    const entries = this.store.allShadow();
    for (const e of entries) {
      if (e.kind !== "file" || !e.hash || this.store.blobs.has(e.hash)) continue;
      const disk = await readDisk(this.root, e.path).catch(() => null);
      if (disk?.content && disk.hash === e.hash) this.store.blobs.put(disk.content, e.hash);
    }
    fs.writeFileSync(path.join(dir, "manifest.json"), JSON.stringify({ reason, createdAt: new Date().toISOString(), entries }, null, 2));
    return dir;
  }

  private async backupFile(rel: string, reason: string) {
    const disk = await readDisk(this.root, rel).catch(() => null);
    if (!disk?.content || !disk.hash) return;
    this.store.blobs.put(disk.content, disk.hash);
    this.activity("backup.file", rel, null, null, { hash: disk.hash, reason });
  }

  listBackups() {
    const dir = this.backupsDir();
    if (!fs.existsSync(dir)) return [];
    return fs.readdirSync(dir).sort().reverse().map((name) => {
      const p = path.join(dir, name);
      let meta: unknown = null;
      for (const f of ["backup.json", "manifest.json"]) {
        try {
          const j = JSON.parse(fs.readFileSync(path.join(p, f), "utf8"));
          meta = { reason: j.reason, createdAt: j.createdAt, files: j.files ?? j.entries?.length };
          break;
        } catch {
        }
      }
      return { name, path: p, meta };
    });
  }

  pause(on: boolean) {
    this.userPaused = on;
    this.activity(on ? "sync.paused" : "sync.resumed", null, null, "local", {});
    if (!on && this.store.getMeta("joined") !== "1" && this.conn.state === "connected") this.conn.reconnectNow();
    else if (!on) void this.periodicScan(true);
    this.emitStatus();
  }

  localPending(): string[] {
    return [...this.dirty];
  }

  state(): EngineState {
    if (this.rootMissing) return "root_missing";
    if (this.joinPlan) return "join_review";
    if (this.userPaused) return "paused";
    if (this.guard) return "guard_hold";
    const cs = this.conn.state;
    if (cs !== "connected") return cs;
    if (!this.caughtUp) return "syncing";
    if (this.dirty.size || this.inflight.size) return "syncing";
    return "synchronized";
  }

  status() {
    return {
      state: this.state(),
      connection: this.conn.state,
      connectionError: this.conn.lastError,
      url: this.conn.url,
      role: this.conn.role,
      root: this.root,
      lastRevision: this.store.lastRevision(),
      headRevision: this.headRevision,
      caughtUp: this.caughtUp,
      dirty: this.dirty.size,
      inflight: this.inflight.size,
      outbox: this.store.outboxCount(),
      conflicts: this.store.conflicts("open").length,
      blocked: this.store.allBlocked().length,
      guard: this.guard ? { deletes: this.guard.deletes.length, createdAt: this.guard.createdAt } : null,
      joinPlan: this.joinPlan ? { download: this.joinPlan.download.length, differ: this.joinPlan.differ.length, localOnly: this.joinPlan.localOnly.length, identical: this.joinPlan.identical.length } : null,
      lastSyncAt: this.lastSyncAt,
      latencyMs: this.conn.latencyMs,
      lastConnectedAt: this.conn.lastConnectedAt,
      paused: this.userPaused,
    };
  }

  private statusTimer: NodeJS.Timeout | null = null;
  private emitStatus() {
    if (this.statusTimer || this.stopped) return;
    this.statusTimer = setTimeout(() => {
      this.statusTimer = null;
      this.emit("status", this.status());
    }, 50);
  }

  sendPresence() {
    if (!this.conn.isOpen()) return;
    this.conn.send("PRESENCE_UPDATE", {
      pendingOps: this.dirty.size + this.inflight.size,
      studio: this.studioPresence,
      agent: this.agentPresence,
      latencyMs: this.conn.latencyMs,
    });
  }

  activity(kind: string, p: string | null, revision: number | null, actor: string | null, detail?: unknown) {
    try {
      const item = this.store.addActivity(kind, p, revision, actor, detail);
      this.emit("activity", item);
    } catch {
    }
  }

  async requestLock(rel: string, scope: "file" | "dir", ttlSeconds: number, label: string, taskId: string | null = null, renewLockId?: string) {
    const f = await this.conn.request("LOCK_REQUEST", { path: normalizeRelPath(rel), scope, ttlSeconds, label, taskId, renewLockId }, ["LOCK_GRANTED", "LOCK_DENIED", "ERROR"]);
    return f.t === "LOCK_GRANTED" ? { granted: true, lock: (f.p as PayloadOf<"LOCK_GRANTED">).lock } : { granted: false, ...(f.p as object) };
  }
  async releaseLock(lockId: string) {
    const f = await this.conn.request("LOCK_RELEASE", { lockId }, ["OK", "ERROR"]);
    return f.p;
  }
  async createTask(t: PayloadOf<"TASK_CREATE">) {
    const f = await this.conn.request("TASK_CREATE", t, ["OK", "ERROR"]);
    if (f.t === "ERROR") throw new Error((f.p as { message: string }).message);
    return (f.p as { task: TaskInfo }).task;
  }
  async updateTask(u: PayloadOf<"TASK_UPDATE">) {
    const f = await this.conn.request("TASK_UPDATE", u, ["OK", "ERROR"]);
    if (f.t === "ERROR") throw new Error((f.p as { message: string }).message);
    return (f.p as { task: TaskInfo }).task;
  }
  async sendMessage(fromLabel: string, toLabel: string | null, body: string) {
    const f = await this.conn.request("AGENT_MESSAGE_SEND", { fromLabel, toLabel, body }, ["OK", "ERROR"]);
    return (f.p as { message: AgentMessage }).message;
  }
  async history(opts: { path?: string; limit: number; beforeRevision?: number }) {
    const f = await this.conn.request("HISTORY_REQUEST", opts, ["HISTORY"]);
    return (f.p as PayloadOf<"HISTORY">).ops;
  }
  async createSnapshot(label: string) {
    const f = await this.conn.request("SNAPSHOT_CREATE", { label }, ["OK", "ERROR"]);
    return f.p;
  }
  async listSnapshots() {
    const f = await this.conn.request("SNAPSHOT_LIST", {}, ["SNAPSHOTS"]);
    return (f.p as PayloadOf<"SNAPSHOTS">).snapshots;
  }
  async studioLease(renew: boolean) {
    const f = await this.conn.request("STUDIO_LEASE_REQUEST", { renewGeneration: renew ? this.lease.generation : undefined }, ["STUDIO_LEASE"], 10_000);
    this.lease = (f.p as PayloadOf<"STUDIO_LEASE">).lease;
    return this.lease;
  }
  async releaseStudioLease() {
    if (!this.conn.isOpen()) return;
    await this.conn.request("STUDIO_LEASE_RELEASE", { generation: this.lease.generation }, ["OK"], 10_000).catch(() => undefined);
  }
  async publishManifest(placeId: number | null, manifest: unknown) {
    if (!this.conn.isOpen()) return;
    await this.conn.request("STUDIO_MANIFEST_PUBLISH", { placeId, manifest }, ["OK", "ERROR"], 30_000).catch(() => undefined);
  }
  async getManifest() {
    const f = await this.conn.request("STUDIO_MANIFEST_REQUEST", {}, ["STUDIO_MANIFEST"]);
    return f.p as PayloadOf<"STUDIO_MANIFEST">;
  }
  myClientId(): string | null {
    return (this.conn["creds"] as ConnCredentials).clientId ?? null;
  }
  getContentByHash(h: string): Buffer | null {
    return this.store.blobs.get(h);
  }
  async fetchContent(h: string): Promise<Buffer | null> {
    if (!this.store.blobs.has(h) && this.conn.isOpen()) await this.fetchBlobs([h]).catch(() => undefined);
    return this.store.blobs.get(h);
  }
  openConflicts(): LocalConflict[] {
    return this.store.conflicts("open");
  }
}
