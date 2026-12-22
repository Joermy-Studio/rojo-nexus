import fs from "node:fs";
import path from "node:path";
import { EventEmitter } from "node:events";
import { sha256, randomSecret, randomId, safeEqualStr } from "../hash";
import type { SyncEngine } from "../client/engine";
import { readDisk, atomicWrite } from "../client/fsops";
import {
  loadMapping, desiredInstances, fileForInstance, preferredExtension, SCRIPT_CLASSES, rootFor,
  type ProjectMapping, type DesiredInstance,
} from "./mapping";
import type { ComponentLogger } from "../log";
import type { PresenceInfo } from "../protocol";

export interface PluginSession {
  sessionId: string;
  token: string;
  placeId: number;
  gameId: number;
  placeName: string;
  studioSessionId: string;
  pluginVersion: string;
  mode: "edit" | "playtest";
  approved: boolean;
  lastSeen: number;
  createdAt: number;
}

export interface InventoryItem {
  path: string[];
  className: string;
  source?: string;
  duplicate?: boolean;
}

export interface StudioCommand {
  cmdId: string;
  type: "upsert" | "delete" | "ensureFolder" | "createInstance";
  path: string[];
  className: string;
  source?: string;
  replaceClass?: boolean;
  expectSourceHash?: string | null;
  generation: number;
  revision: number;
}

interface ShadowItem {
  className: string;
  hash: string | null;
  file: string | null;
}

export type StudioState =
  | "disconnected" | "pairing" | "unapproved" | "wrong_place" | "needs_link" | "needs_overlap_confirm"
  | "playtest_paused" | "writer" | "observer" | "writer_unavailable" | "initial_review" | "paused";

export function normalizeSource(text: string): string {
  let t = text.startsWith("﻿") ? text.slice(1) : text;
  t = t.replace(/\r\n/g, "\n");
  return t;
}
export function sourceHash(text: string): string {
  return sha256(normalizeSource(text));
}
const key = (p: string[]) => p.join("\u0001");
export const PLAYTEST_HOLD_MS = 15_000;
export const STUDIO_OP_CLASSES: ReadonlySet<string> = new Set(["Folder", "RemoteEvent", "RemoteFunction", "UnreliableRemoteEvent", "BindableEvent", "BindableFunction", "Configuration"]);
export const STUDIO_OP_SERVICES: ReadonlySet<string> = new Set(["ReplicatedStorage", "ServerScriptService", "ServerStorage", "Workspace", "StarterGui", "StarterPack", "StarterPlayer"]);

export class StudioBridge extends EventEmitter {
  private sessions = new Map<string, PluginSession>();
  private pendingPairs = new Map<string, { sessionId: string; info: Omit<PluginSession, "token" | "approved" | "lastSeen" | "createdAt" | "sessionId">; createdAt: number }>();
  private queue: StudioCommand[] = [];
  private inflightCmds = new Map<string, StudioCommand & { sentAt: number }>();
  private waiters: Array<(cmds: StudioCommand[]) => void> = [];
  private shadow = new Map<string, ShadowItem>();
  private lastInventory: Map<string, InventoryItem> | null = null;
  private leaseTimer: NodeJS.Timeout | null = null;
  private reconcileTimer: NodeJS.Timeout | null = null;
  private playtestTimer: NodeJS.Timeout | null = null;
  private mapping: ProjectMapping;
  private pendingStudioWrites = new Map<string, string>();
  conflicts = new Map<string, { path: string[]; file: string | null; className: string; reason: string; studioHash: string | null; fileHash: string | null }>();
  ambiguous: string[] = [];
  lastError: string | null = null;
  appliedRevision = 0;
  lastApplyAt: string | null = null;
  initialReview: { toStudio: number; toFiles: number; differ: number } | null = null;
  private initialApproved = false;
  private paused = false;
  manifest: unknown = null;

  constructor(
    private readonly engine: SyncEngine,
    private readonly dataDir: string,
    private readonly log: ComponentLogger,
    private readonly settings: {
      linkedPlaceId: () => number | null;
      setLinkedPlaceId: (id: number) => void;
      overlapConfirmed: () => boolean;
      autoApprovePairing?: boolean;
    },
  ) {
    super();
    this.mapping = loadMapping(engine.root);
    this.ambiguous = [];
    this.loadShadow();
    this.loadSessions();
    engine.on("applied", (op: { path: string; newPath?: string }) => {
      if ([op.path, op.newPath].some((p) => p && /\.project\.json$/i.test(p))) {
        this.mapping = loadMapping(engine.root);
        this.lastInventory = null;
        this.log.info("project mapping reloaded", { source: this.mapping.source, roots: this.mapping.roots.length });
      }
      this.scheduleReconcile();
    });
    engine.on("lease", () => this.emitStatus());
    this.leaseTimer = setInterval(() => void this.tickLease(), 10_000);
  }

  dispose() {
    if (this.leaseTimer) clearInterval(this.leaseTimer);
    if (this.reconcileTimer) clearTimeout(this.reconcileTimer);
    if (this.playtestTimer) clearTimeout(this.playtestTimer);
    if (this.statusTimer) clearTimeout(this.statusTimer);
    this.statusTimer = null;
    this.disposed = true;
    for (const w of this.waiters) w([]);
    this.waiters = [];
    void this.engine.releaseStudioLease();
  }

  private shadowFile() {
    const pid = this.settings.linkedPlaceId() ?? 0;
    return path.join(this.dataDir, `studio-shadow-${pid}.json`);
  }
  private loadShadow() {
    try {
      const j = JSON.parse(fs.readFileSync(this.shadowFile(), "utf8")) as { items: Array<[string, ShadowItem]>; appliedRevision: number; initialApproved?: boolean };
      this.shadow = new Map(j.items);
      this.appliedRevision = j.appliedRevision ?? 0;
      this.initialApproved = !!j.initialApproved;
    } catch {
      this.shadow = new Map();
    }
  }
  private saveShadow() {
    fs.mkdirSync(this.dataDir, { recursive: true });
    const tmp = this.shadowFile() + ".tmp";
    fs.writeFileSync(tmp, JSON.stringify({ items: [...this.shadow.entries()], appliedRevision: this.appliedRevision, initialApproved: this.initialApproved }));
    fs.renameSync(tmp, this.shadowFile());
  }

  private sessionsFile() {
    return path.join(this.dataDir, "plugin-sessions.json");
  }
  private loadSessions() {
    try {
      const list = JSON.parse(fs.readFileSync(this.sessionsFile(), "utf8")) as Array<Omit<PluginSession, "token"> & { tokenHash: string }>;
      for (const s of list) this.sessions.set(s.sessionId, { ...s, token: "", lastSeen: 0, approved: true, tokenHash: s.tokenHash } as PluginSession & { tokenHash: string });
    } catch {
    }
  }
  private saveSessions() {
    fs.mkdirSync(this.dataDir, { recursive: true });
    const list = [...this.sessions.values()].map((s) => {
      const { token, ...rest } = s as PluginSession & { tokenHash?: string };
      return { ...rest, tokenHash: (s as PluginSession & { tokenHash?: string }).tokenHash ?? sha256("nexus-plugin:" + token) };
    });
    fs.writeFileSync(this.sessionsFile(), JSON.stringify(list, null, 2));
  }

  reloadMapping() {
    this.mapping = loadMapping(this.engine.root);
    this.scheduleReconcile();
    return this.mapping;
  }
  getMapping() {
    return this.mapping;
  }

  requestPair(info: { placeId: number; gameId: number; placeName: string; studioSessionId: string; pluginVersion: string; mode: "edit" | "playtest" }): { pairId: string } {
    const pairId = randomId("pair_");
    this.pendingPairs.set(pairId, { sessionId: randomId("sps_"), info, createdAt: Date.now() });
    for (const [k, v] of this.pendingPairs) if (Date.now() - v.createdAt > 10 * 60_000) this.pendingPairs.delete(k);
    this.log.info("studio plugin requests pairing", { placeId: info.placeId, placeName: info.placeName });
    this.emit("pairRequest", { pairId, ...info });
    if (this.settings.autoApprovePairing) this.approvePair(pairId);
    this.emitStatus();
    return { pairId };
  }
  pendingPairRequests() {
    return [...this.pendingPairs.entries()].map(([pairId, v]) => ({ pairId, ...v.info, createdAt: new Date(v.createdAt).toISOString() }));
  }
  approvePair(pairId: string): boolean {
    const p = this.pendingPairs.get(pairId);
    if (!p) return false;
    const token = randomSecret(32);
    this.sessions.set(p.sessionId, { ...p.info, sessionId: p.sessionId, token, approved: true, lastSeen: Date.now(), createdAt: Date.now(), tokenHash: sha256("nexus-plugin:" + token) } as PluginSession & { tokenHash: string });
    (p as unknown as { token: string }).token = token;
    this.saveSessions();
    this.log.info("studio plugin pairing approved", { placeId: p.info.placeId });
    this.emitStatus();
    return true;
  }
  denyPair(pairId: string) {
    this.pendingPairs.delete(pairId);
  }
  pairStatus(pairId: string): { status: "pending" | "approved" | "unknown"; token?: string; sessionId?: string } {
    const p = this.pendingPairs.get(pairId) as (typeof this.pendingPairs extends Map<string, infer V> ? V : never) & { token?: string };
    if (!p) return { status: "unknown" };
    if (p.token) {
      this.pendingPairs.delete(pairId);
      return { status: "approved", token: p.token, sessionId: p.sessionId };
    }
    return { status: "pending" };
  }
  authenticate(sessionId: string, token: string): PluginSession | null {
    const s = this.sessions.get(sessionId) as (PluginSession & { tokenHash?: string }) | undefined;
    if (!s || !token) return null;
    const ok = s.tokenHash ? safeEqualStr(s.tokenHash, sha256("nexus-plugin:" + token)) : safeEqualStr(s.token, token);
    if (!ok) return null;
    s.lastSeen = Date.now();
    return s;
  }
  revokeSessions() {
    this.sessions.clear();
    this.saveSessions();
    this.emitStatus();
  }

  private activeSession(): PluginSession | null {
    let best: PluginSession | null = null;
    for (const s of this.sessions.values()) {
      if (Date.now() - s.lastSeen > 40_000) continue;
      if (!best || s.lastSeen > best.lastSeen) best = s;
    }
    return best;
  }

  state(): StudioState {
    if (this.pendingPairs.size && !this.activeSession()) return "pairing";
    const s = this.activeSession();
    if (!s) return "disconnected";
    if (this.paused) return "paused";
    const linked = this.settings.linkedPlaceId();
    if (linked === null) return "needs_link";
    if (linked !== s.placeId) return "wrong_place";
    if (!this.settings.overlapConfirmed()) return "needs_overlap_confirm";
    if (this.anyPlaytest()) return "playtest_paused";
    if (this.initialReview && !this.initialApproved) return "initial_review";
    if (this.isWriter()) return "writer";
    if (this.engine.lease.holderClientId) return "observer";
    return "writer_unavailable";
  }
  private anyPlaytest(): boolean {
    for (const s of this.sessions.values()) {
      const seen = (s as PluginSession & { playtestSeen?: number }).playtestSeen ?? 0;
      if (Date.now() - seen < PLAYTEST_HOLD_MS) return true;
    }
    return false;
  }
  isWriter(): boolean {
    const l = this.engine.lease;
    return !!l.holderClientId && l.holderClientId === this.engine.myClientId() && !!l.expiresAt && Date.parse(l.expiresAt) > Date.now() + 3000;
  }
  linkPlace(placeId: number) {
    this.settings.setLinkedPlaceId(placeId);
    this.loadShadow();
    this.emitStatus();
    this.scheduleReconcile();
  }
  setPaused(p: boolean) {
    this.paused = p;
    this.emitStatus();
    if (!p) this.scheduleReconcile();
  }
  approveInitial() {
    this.initialApproved = true;
    this.initialReview = null;
    this.saveShadow();
    this.scheduleReconcile();
  }

  status() {
    const s = this.activeSession();
    return {
      state: this.state(),
      connected: !!s,
      placeId: s?.placeId ?? null,
      placeName: s?.placeName ?? null,
      mode: s?.mode ?? null,
      linkedPlaceId: this.settings.linkedPlaceId(),
      role: this.isWriter() ? "writer" : s ? "observer" : "none",
      lease: this.engine.lease,
      appliedRevision: this.appliedRevision,
      headRevision: this.engine.store.lastRevision(),
      pendingCommands: this.queue.length + this.inflightCmds.size,
      conflicts: [...this.conflicts.values()],
      ambiguous: this.ambiguous,
      mappingWarnings: this.mapping.warnings,
      mappingSource: this.mapping.source,
      roots: this.mapping.roots.map((r) => ({ instancePath: r.instancePath, isFile: r.isFile })),
      projectName: this.engine.root.split(/[\\/]/).pop() ?? "",
      initialReview: this.initialReview,
      pendingPairs: this.pendingPairRequests(),
      lastError: this.lastError,
      lastApplyAt: this.lastApplyAt,
      overlapConfirmed: this.settings.overlapConfirmed(),
    };
  }

  presence(): PresenceInfo["studio"] {
    const s = this.activeSession();
    if (!s) return null;
    return {
      connected: true, placeId: s.placeId, mode: s.mode, appliedRevision: this.appliedRevision,
      role: this.isWriter() ? "writer" : "observer", pendingApply: this.queue.length + this.inflightCmds.size,
    };
  }

  private statusTimer: NodeJS.Timeout | null = null;
  private disposed = false;
  private emitStatus() {
    if (this.statusTimer || this.disposed) return;
    this.statusTimer = setTimeout(() => {
      this.statusTimer = null;
      this.engine.studioPresence = this.presence();
      this.emit("status", this.status());
    }, 50);
  }

  private async tickLease() {
    const st = this.state();
    const s = this.activeSession();
    const eligible = s && s.mode === "edit" && this.settings.linkedPlaceId() === s.placeId && this.settings.overlapConfirmed() && !this.paused;
    try {
      if (eligible && this.engine.conn.isOpen()) {
        const before = this.isWriter();
        await this.engine.studioLease(true);
        if (!before && this.isWriter()) {
          this.log.info("became studio writer", { generation: this.engine.lease.generation });
          this.scheduleReconcile();
        }
      } else if (this.isWriter() && (!s || st === "wrong_place")) {
        await this.engine.releaseStudioLease();
      }
    } catch (e) {
      this.lastError = `lease: ${(e as Error).message}`;
    }
    for (const [id, c] of this.inflightCmds) if (Date.now() - c.sentAt > 60_000) this.inflightCmds.delete(id);
    this.emitStatus();
  }

  heartbeat(sess: PluginSession, info: { mode: "edit" | "playtest"; placeId: number; gameId: number; placeName: string }) {
    if (info.mode === "playtest") {
      (sess as PluginSession & { playtestSeen?: number }).playtestSeen = Date.now();
      this.armPlaytestEnd();
      this.emitStatus();
      return { needInventory: false };
    }
    const changedPlace = sess.placeId !== info.placeId;
    sess.mode = info.mode;
    sess.placeId = info.placeId;
    sess.gameId = info.gameId;
    sess.placeName = info.placeName;
    sess.lastSeen = Date.now();
    if (changedPlace) {
      this.log.warn("studio place changed; writes stop until confirmed", { placeId: info.placeId });
      this.queue = [];
      this.inflightCmds.clear();
      this.lastInventory = null;
    }
    this.emitStatus();
    if (this.lastInventory === null) return { needInventory: true };
    return { needInventory: false };
  }

  poll(sess: PluginSession, timeoutMs = 25_000): Promise<{ role: string; generation: number; commands: StudioCommand[]; needInventory: boolean }> {
    sess.lastSeen = Date.now();
    const build = (cmds: StudioCommand[]) => ({ role: this.isWriter() ? "writer" : "observer", generation: this.engine.lease.generation, commands: cmds, needInventory: this.lastInventory === null });
    const ready = this.takeCommands();
    if (ready.length || this.lastInventory === null) return Promise.resolve(build(ready));
    return new Promise((resolve) => {
      const w = (cmds: StudioCommand[]) => {
        clearTimeout(t);
        resolve(build(cmds));
      };
      const t = setTimeout(() => {
        this.waiters = this.waiters.filter((x) => x !== w);
        resolve(build([]));
      }, timeoutMs);
      this.waiters.push(w);
    });
  }

  private takeCommands(): StudioCommand[] {
    if (!this.isWriter() || this.state() !== "writer") return [];
    const out = this.queue.splice(0, 50);
    for (const c of out) this.inflightCmds.set(c.cmdId, { ...c, sentAt: Date.now() });
    return out;
  }

  private wake() {
    const cmds = this.takeCommands();
    if (!cmds.length) return;
    const w = this.waiters.shift();
    if (w) w(cmds);
    else {
      for (const c of cmds) this.inflightCmds.delete(c.cmdId);
      this.queue.unshift(...cmds);
    }
  }

  async receiveInventory(sess: PluginSession, items: InventoryItem[]) {
    sess.lastSeen = Date.now();
    const inv = new Map<string, InventoryItem>();
    const dups: string[] = [];
    for (const it of items) {
      if (!Array.isArray(it.path) || it.path.length === 0 || it.path.length > 40) continue;
      if (it.duplicate) {
        dups.push(it.path.join("."));
        continue;
      }
      inv.set(key(it.path), it);
    }
    this.lastInventory = inv;
    this.ambiguous = dups.map((d) => `${d}: several Studio instances with this name; not synced`);
    await this.reconcile();
  }

  async receiveChange(sess: PluginSession, item: InventoryItem & { removed?: boolean }) {
    sess.lastSeen = Date.now();
    if (!this.lastInventory) return;
    if (item.removed) this.lastInventory.delete(key(item.path));
    else this.lastInventory.set(key(item.path), item);
    this.scheduleReconcile(100);
  }

  async receiveResult(sess: PluginSession, r: { cmdId: string; ok: boolean; error?: string; source?: string; className?: string }) {
    sess.lastSeen = Date.now();
    const c = this.inflightCmds.get(r.cmdId);
    if (!c) return;
    this.inflightCmds.delete(r.cmdId);
    const k = key(c.path);
    if (r.ok) {
      if (c.type === "delete") {
        this.shadow.delete(k);
        this.lastInventory?.delete(k);
      } else {
        const h = c.source !== undefined ? sourceHash(c.source) : null;
        this.shadow.set(k, { className: c.className, hash: h, file: this.shadow.get(k)?.file ?? null });
        this.lastInventory?.set(k, { path: c.path, className: c.className, source: c.source });
      }
      this.appliedRevision = Math.max(this.appliedRevision, c.revision);
      this.lastApplyAt = new Date().toISOString();
      this.engine.activity("studio.applied", c.path.join("."), c.revision, "studio", { type: c.type });
      this.emit("applied", c);
    } else {
      this.lastError = `${c.path.join(".")}: ${r.error}`;
      this.engine.activity("studio.apply_failed", c.path.join("."), c.revision, "studio", { error: r.error });
      if (r.source !== undefined && this.lastInventory) this.lastInventory.set(k, { path: c.path, className: r.className ?? c.className, source: r.source });
    }
    this.saveShadow();
    if (this.queue.length === 0 && this.inflightCmds.size === 0) this.scheduleReconcile(200);
    this.emitStatus();
  }

  receiveManifest(sess: PluginSession, manifest: unknown) {
    sess.lastSeen = Date.now();
    this.manifest = manifest;
    if (this.isWriter()) void this.engine.publishManifest(sess.placeId, manifest);
    this.emit("manifest", manifest);
  }

  private armPlaytestEnd() {
    if (this.playtestTimer) clearTimeout(this.playtestTimer);
    this.playtestTimer = setTimeout(() => {
      this.playtestTimer = null;
      if (this.anyPlaytest()) {
        this.armPlaytestEnd();
        return;
      }
      this.log.info("playtest ended; studio writes resume");
      this.emitStatus();
      this.scheduleReconcile();
    }, PLAYTEST_HOLD_MS + 100);
  }

  scheduleReconcile(delay = 300) {
    if (this.reconcileTimer) clearTimeout(this.reconcileTimer);
    this.reconcileTimer = setTimeout(() => {
      this.reconcileTimer = null;
      void this.reconcile().catch((e) => this.log.error("studio reconcile failed", { err: e }));
    }, delay);
  }

  private async desired(): Promise<{ items: Map<string, DesiredInstance & { hash: string | null; source: string | null; revision: number }>; ambiguous: string[] }> {
    const remote = this.engine.store.allRemote();
    const files = remote.filter((e) => e.kind === "file").map((e) => e.path);
    const dirs = remote.filter((e) => e.kind === "dir").map((e) => e.path);
    const { instances, ambiguous } = desiredInstances(this.mapping, files, dirs);
    const byFile = new Map(remote.map((e) => [e.path, e]));
    const out = new Map<string, DesiredInstance & { hash: string | null; source: string | null; revision: number }>();
    for (const d of instances) {
      if (d.className === "Folder") {
        out.set(key(d.instancePath), { ...d, hash: null, source: null, revision: byFile.get(d.dir!)?.revision ?? 0 });
        continue;
      }
      const e = byFile.get(d.file!);
      if (!e?.hash) continue;
      const buf = await this.engine.fetchContent(e.hash);
      if (!buf) continue;
      const src = normalizeSource(buf.toString("utf8"));
      out.set(key(d.instancePath), { ...d, hash: sha256(src), source: src, revision: e.revision });
    }
    return { items: out, ambiguous };
  }

  async reconcile() {
    const inv = this.lastInventory;
    if (!inv) return;
    const st = this.state();
    const { items: desired, ambiguous } = await this.desired();
    this.ambiguous = [...ambiguous, ...this.ambiguous.filter((a) => a.includes("several Studio instances"))];
    const studioScripts = new Map<string, InventoryItem>();
    for (const [k, it] of inv) if (SCRIPT_CLASSES.has(it.className) || it.className === "Folder") studioScripts.set(k, it);

    if (!this.initialApproved && this.shadow.size === 0) {
      let toStudio = 0;
      let toFiles = 0;
      let differ = 0;
      let same = 0;
      for (const [k, d] of desired) {
        if (d.className === "Folder") continue;
        const s = studioScripts.get(k);
        if (!s) toStudio++;
        else if (sourceHash(s.source ?? "") === d.hash) same++;
        else differ++;
      }
      for (const [k, s] of studioScripts) if (SCRIPT_CLASSES.has(s.className) && !desired.has(k)) toFiles++;
      if (toFiles + differ > 0) {
        this.initialReview = { toStudio, toFiles, differ };
        this.emitStatus();
        if (st !== "initial_review") this.emit("initialReview", this.initialReview);
        return;
      }
      this.initialApproved = true;
      this.initialReview = null;
    }
    if (st !== "writer" && st !== "initial_review") {
      this.emitStatus();
      return;
    }
    const cmds: StudioCommand[] = [];
    const queued = new Set([...this.queue.map((c) => key(c.path)), ...[...this.inflightCmds.values()].map((c) => key(c.path))]);
    const gen = this.engine.lease.generation;
    const ext = preferredExtension(this.engine.store.allRemote().map((e) => e.path));
    const studioWrites: Array<{ file: string; source: string; k: string; className: string; path: string[] }> = [];
    const studioDeletes: Array<{ file: string; k: string }> = [];
    const keys = new Set([...desired.keys(), ...studioScripts.keys(), ...this.shadow.keys()]);
    for (const k of keys) {
      if (queued.has(k)) continue;
      const d = desired.get(k);
      const s = studioScripts.get(k);
      const sh = this.shadow.get(k);
      const pathArr = (d?.instancePath ?? s?.path ?? k.split("\u0001")) as string[];
      if (!rootFor(this.mapping, pathArr)) continue;
      if ((d && d.className === "Folder") || (!d && s?.className === "Folder")) {
        if (d && !s) cmds.push({ cmdId: randomId("cmd_"), type: "ensureFolder", path: pathArr, className: "Folder", generation: gen, revision: d.revision });
        if (d && s) this.shadow.set(k, { className: "Folder", hash: null, file: d.dir });
        continue;
      }
      const sHash = s ? sourceHash(s.source ?? "") : null;
      const dHash = d?.hash ?? null;
      const shHash = sh?.hash ?? null;
      const classMismatch = d && s && d.className !== s.className;
      if (dHash === sHash && !classMismatch) {
        if (d) this.shadow.set(k, { className: d.className, hash: dHash, file: d.file });
        else if (!s) this.shadow.delete(k);
        this.conflicts.delete(k);
        continue;
      }
      const studioChanged = sHash !== shHash || (s && sh && s.className !== sh.className) || (!!s !== !!sh);
      const filesChanged = dHash !== shHash || (d && sh && d.className !== sh.className) || (!!d !== !!sh);
      if (filesChanged && !studioChanged) {
        if (d) cmds.push({ cmdId: randomId("cmd_"), type: "upsert", path: pathArr, className: d.className, source: d.source!, replaceClass: !!classMismatch, expectSourceHash: sHash, generation: gen, revision: d.revision });
        else if (s) cmds.push({ cmdId: randomId("cmd_"), type: "delete", path: pathArr, className: s.className, expectSourceHash: sHash, generation: gen, revision: this.engine.store.lastRevision() });
      } else if (studioChanged && !filesChanged) {
        if (s) {
          const hasChildren = [...studioScripts.values()].some((x) => x.path.length === pathArr.length + 1 && x.path.slice(0, -1).join("\u0001") === k && SCRIPT_CLASSES.has(x.className));
          const file = d?.file ?? sh?.file ?? fileForInstance(this.mapping, pathArr, s.className, ext, hasChildren);
          if (file) studioWrites.push({ file, source: s.source ?? "", k, className: s.className, path: pathArr });
        } else if (sh?.file) studioDeletes.push({ file: sh.file, k });
      } else {
        this.conflicts.set(k, { path: pathArr, file: d?.file ?? sh?.file ?? null, className: d?.className ?? s?.className ?? sh?.className ?? "ModuleScript", reason: "changed both in Studio and in files since the last sync", studioHash: sHash, fileHash: dHash });
      }
    }
    for (const w of studioWrites) {
      const existing = await readDisk(this.engine.root, w.file).catch(() => null);
      let text = w.source;
      if (existing?.kind === "file" && existing.content && existing.content.includes(Buffer.from("\r\n"))) text = text.replace(/\n/g, "\r\n");
      const buf = Buffer.from(text, "utf8");
      const h = sha256(buf);
      if (this.pendingStudioWrites.get(w.file) === h) continue;
      const localShadow = this.engine.store.shadow(w.file);
      const expect = existing?.kind === "file" ? existing.hash : null;
      if (existing?.kind === "file" && localShadow && existing.hash !== localShadow.hash) {
        this.conflicts.set(w.k, { path: w.path, file: w.file, className: w.className, reason: "Studio change but the local file has unsynced edits", studioHash: sourceHash(w.source), fileHash: existing.hash });
        continue;
      }
      this.engine.expectOrigin(w.file, h, "studio");
      if (await atomicWrite(this.engine.root, w.file, buf, expect)) {
        this.pendingStudioWrites.set(w.file, h);
        this.shadow.set(w.k, { className: w.className, hash: sourceHash(w.source), file: w.file });
        this.engine.markDirty(w.file);
        this.engine.activity("studio.to_file", w.file, null, "studio", {});
      }
    }
    const shadowFileCount = [...this.shadow.values()].filter((x) => x.file).length;
    if (studioDeletes.length >= 10 && studioDeletes.length > shadowFileCount * 0.3) {
      this.lastError = `Studio removed ${studioDeletes.length} mapped scripts; not deleting files automatically. Check Studio, then use "Resync from files".`;
      this.engine.activity("studio.guard", null, null, "studio", { deletes: studioDeletes.length });
    } else {
      for (const del of studioDeletes) {
        const existing = await readDisk(this.engine.root, del.file).catch(() => null);
        const localShadow = this.engine.store.shadow(del.file);
        if (existing?.kind === "file" && localShadow?.hash === existing.hash) {
          this.engine.store.blobs.put(existing.content!, existing.hash!);
          this.engine.expectOrigin(del.file, null, "studio");
          fs.rmSync(path.join(this.engine.root, ...del.file.split("/")), { force: true });
          this.shadow.delete(del.k);
          this.engine.markDirty(del.file);
          this.engine.activity("studio.delete_file", del.file, null, "studio", {});
        }
      }
    }
    for (const [f, h] of this.pendingStudioWrites) {
      const r = this.engine.store.remote(f);
      if (r?.hash === h) this.pendingStudioWrites.delete(f);
    }
    cmds.sort((a, b) => {
      const o = (c: StudioCommand) => (c.type === "ensureFolder" ? 0 : c.type === "upsert" ? 1 : 2);
      return o(a) - o(b) || (a.type === "delete" ? b.path.length - a.path.length : a.path.length - b.path.length);
    });
    this.queue.push(...cmds);
    if (cmds.length === 0 && this.inflightCmds.size === 0 && this.queue.length === 0) {
      this.appliedRevision = this.engine.store.lastRevision();
    }
    this.saveShadow();
    this.wake();
    this.emitStatus();
  }

  async resolveConflict(instanceKey: string, choose: "studio" | "files") {
    const c = this.conflicts.get(instanceKey);
    if (!c) throw new Error("unknown studio conflict");
    this.conflicts.delete(instanceKey);
    if (choose === "files") this.shadow.set(instanceKey, { className: c.className, hash: c.studioHash, file: c.file });
    else this.shadow.set(instanceKey, { className: c.className, hash: c.fileHash, file: c.file });
    this.saveShadow();
    await this.reconcile();
  }

  requestInventory() {
    this.lastInventory = null;
    const w = this.waiters.shift();
    if (w) w([]);
  }

  queueOperation(op: { path: string[]; className: string }): string {
    if (this.state() !== "writer") throw new Error(`Studio operation refused: this client is not the active Studio writer (state ${this.state()})`);
    if (!STUDIO_OP_CLASSES.has(op.className)) throw new Error(`class ${op.className} is not in the allowlist (${[...STUDIO_OP_CLASSES].join(", ")})`);
    if (!Array.isArray(op.path) || op.path.length < 2 || op.path.length > 30) throw new Error("path must name a service and at least one child");
    // eslint-disable-next-line no-control-regex
    for (const seg of op.path) if (typeof seg !== "string" || !seg || seg.length > 100 || /[\x00-\x1f]/.test(seg)) throw new Error("invalid path segment");
    if (!STUDIO_OP_SERVICES.has(op.path[0]!)) throw new Error(`service ${op.path[0]} is not allowed`);
    const cmdId = randomId("cmd_");
    this.queue.push({ cmdId, type: op.className === "Folder" ? "ensureFolder" : "createInstance", path: op.path, className: op.className, generation: this.engine.lease.generation, revision: this.engine.store.lastRevision() });
    this.engine.activity("studio.operation", op.path.join("."), null, "mcp", { className: op.className });
    this.wake();
    return cmdId;
  }
}
