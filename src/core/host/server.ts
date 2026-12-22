import http from "node:http";
import { EventEmitter } from "node:events";
import { WebSocketServer, WebSocket } from "ws";
import crypto from "node:crypto";
import { HostStore, type Role, type CommitResult } from "./store";
import {
  parseFrame, makeFrame, ProtocolError, MAX_FRAME_BYTES, PROTOCOL_VERSION, MIN_PROTOCOL_VERSION,
  CLIENT_TO_HOST_PREAUTH, CLIENT_TO_HOST_READ, CLIENT_TO_HOST_WRITE,
  type Frame, type MsgType, type PayloadOf, type PresenceInfo, type CommittedOp, type ProposedOp,
} from "../protocol";
import { signHello, helloSignedData } from "../identity";
import type { ComponentLogger } from "../log";
import { randomId } from "../hash";

interface Conn {
  ws: WebSocket;
  id: string;
  ip: string;
  authed: boolean;
  clientId: string | null;
  role: Role | null;
  ready: boolean;
  nonceSent: boolean;
  presence: Omit<PresenceInfo, "clientId" | "displayName" | "deviceId" | "role" | "online" | "lastSeen" | "ackedRevision"> | null;
  msgTimes: number[];
  authTimer: NodeJS.Timeout | null;
  lastSeen: number;
}

export interface HostServerOptions {
  port: number;
  bindAddress: string;
  authTimeoutMs?: number;
  heartbeatTimeoutMs?: number;
  maxMsgsPerSecond?: number;
}

export class HostServer extends EventEmitter {
  private http: http.Server | null = null;
  private wss: WebSocketServer | null = null;
  private conns = new Map<string, Conn>();
  private failedAuth = new Map<string, number[]>();
  private timers: NodeJS.Timeout[] = [];
  private presenceTimer: NodeJS.Timeout | null = null;
  port = 0;

  constructor(public readonly store: HostStore, private readonly opts: HostServerOptions, private readonly log: ComponentLogger) {
    super();
  }

  async start(): Promise<number> {
    this.http = http.createServer((req, res) => {
      if (req.url === "/health") {
        res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
        res.end(JSON.stringify({ service: "rojo-nexus", protocol: PROTOCOL_VERSION }));
        return;
      }
      res.writeHead(404, { "content-type": "text/plain" });
      res.end("not found");
    });
    this.wss = new WebSocketServer({ noServer: true, maxPayload: MAX_FRAME_BYTES, perMessageDeflate: { threshold: 4096 } });
    this.http.on("upgrade", (req, socket, head) => {
      const url = (req.url ?? "").split("?")[0];
      if (url !== "/nexus") {
        socket.write("HTTP/1.1 404 Not Found\r\n\r\n");
        socket.destroy();
        return;
      }
      const ip = this.clientIp(req);
      if (this.isBanned(ip)) {
        socket.write("HTTP/1.1 429 Too Many Requests\r\n\r\n");
        socket.destroy();
        return;
      }
      this.wss!.handleUpgrade(req, socket, head, (ws) => this.onConnection(ws, ip));
    });
    await new Promise<void>((resolve, reject) => {
      this.http!.once("error", reject);
      this.http!.listen(this.opts.port, this.opts.bindAddress, () => resolve());
    });
    const addr = this.http.address();
    this.port = typeof addr === "object" && addr ? addr.port : this.opts.port;
    this.timers.push(setInterval(() => this.housekeeping(), 5000));
    this.log.info("host gateway listening", { bind: this.opts.bindAddress, port: this.port });
    return this.port;
  }

  private stopped = false;

  async stop(): Promise<void> {
    this.stopped = true;
    for (const t of this.timers) clearInterval(t);
    this.timers = [];
    if (this.presenceTimer) clearTimeout(this.presenceTimer);
    this.presenceTimer = null;
    for (const c of this.conns.values()) {
      try {
        c.ws.send(makeFrame("DISCONNECT", { reason: "host shutting down" }));
        c.ws.close(1001, "host shutting down");
      } catch {
      }
    }
    this.conns.clear();
    await new Promise<void>((r) => (this.wss ? this.wss.close(() => r()) : r()));
    await new Promise<void>((r) => (this.http ? this.http.close(() => r()) : r()));
    this.http?.closeAllConnections?.();
  }

  private clientIp(req: http.IncomingMessage): string {
    const cf = req.headers["cf-connecting-ip"];
    if (typeof cf === "string" && cf.length < 60) return cf;
    return req.socket.remoteAddress ?? "unknown";
  }

  private isBanned(ip: string): boolean {
    const now = Date.now();
    const arr = (this.failedAuth.get(ip) ?? []).filter((t) => now - t < 15 * 60_000);
    this.failedAuth.set(ip, arr);
    return arr.length >= 10;
  }
  private noteFailedAuth(ip: string) {
    const arr = this.failedAuth.get(ip) ?? [];
    arr.push(Date.now());
    this.failedAuth.set(ip, arr);
    this.store.audit("security.auth_failed", null, { ip });
  }

  private onConnection(ws: WebSocket, ip: string) {
    const conn: Conn = {
      ws, id: randomId("con_"), ip, authed: false, clientId: null, role: null, ready: false, nonceSent: false,
      presence: null, msgTimes: [], authTimer: null, lastSeen: Date.now(),
    };
    conn.authTimer = setTimeout(() => {
      if (!conn.authed) {
        this.send(conn, "ERROR", { code: "AUTH_TIMEOUT", message: "authentication timeout" });
        ws.close(4001, "auth timeout");
      }
    }, this.opts.authTimeoutMs ?? 10_000);
    this.conns.set(conn.id, conn);
    ws.on("message", (data, isBinary) => {
      if (isBinary) return this.fail(conn, "BINARY_NOT_SUPPORTED", "binary frames are not supported", true);
      void this.onMessage(conn, data as Buffer).catch((e) => {
        this.log.error("message handler error", { err: e });
        this.send(conn, "ERROR", { code: "INTERNAL", message: "internal host error" });
      });
    });
    ws.on("close", () => {
      if (conn.authTimer) clearTimeout(conn.authTimer);
      this.conns.delete(conn.id);
      if (conn.clientId && !this.stopped) {
        this.log.info("client disconnected", { clientId: conn.clientId });
        this.emit("presence");
        this.schedulePresence();
      }
    });
    ws.on("error", (e) => this.log.warn("socket error", { err: e }));
  }

  private rateLimited(conn: Conn): boolean {
    const now = Date.now();
    conn.msgTimes = conn.msgTimes.filter((t) => now - t < 1000);
    conn.msgTimes.push(now);
    return conn.msgTimes.length > (this.opts.maxMsgsPerSecond ?? 400);
  }

  private fail(conn: Conn, code: string, message: string, close = false) {
    this.send(conn, "ERROR", { code, message });
    if (close) conn.ws.close(4002, code);
  }

  send<T extends MsgType>(conn: Conn, t: T, p: PayloadOf<T>, re?: string) {
    if (conn.ws.readyState !== WebSocket.OPEN) return;
    conn.ws.send(makeFrame(t, p, undefined, re));
  }

  private async onMessage(conn: Conn, data: Buffer) {
    conn.lastSeen = Date.now();
    if (this.rateLimited(conn)) {
      this.store.audit("security.flood", conn.clientId, { ip: conn.ip });
      return this.fail(conn, "RATE_LIMITED", "too many messages", true);
    }
    const allowed = !conn.authed ? CLIENT_TO_HOST_PREAUTH : conn.role === "viewer" ? CLIENT_TO_HOST_READ : CLIENT_TO_HOST_WRITE;
    let f: Frame;
    try {
      f = parseFrame(data, allowed);
    } catch (e) {
      const pe = e as ProtocolError;
      this.store.audit("security.bad_frame", conn.clientId, { code: pe.code, ip: conn.ip });
      return this.fail(conn, pe.code ?? "BAD_FRAME", pe.message, !conn.authed);
    }
    switch (f.t) {
      case "HELLO":
        return this.onHello(conn, f as Frame<"HELLO">);
      case "AUTHENTICATE":
        return this.onAuth(conn, f as Frame<"AUTHENTICATE">);
      case "HEARTBEAT":
        if (conn.clientId) this.store.touchClient(conn.clientId);
        return this.send(conn, "HEARTBEAT_ACK", { sentAt: (f.p as PayloadOf<"HEARTBEAT">).sentAt, hostTime: Date.now() }, f.id);
      case "DISCONNECT":
        conn.ws.close(1000, "client disconnect");
        return;
    }
    if (!conn.authed || !conn.clientId) return this.fail(conn, "NOT_AUTHENTICATED", "authenticate first", true);
    const cid = conn.clientId;
    switch (f.t) {
      case "RESUME_SESSION":
        return this.onResume(conn, f as Frame<"RESUME_SESSION">);
      case "SNAPSHOT_REQUEST": {
        const p = this.store.project();
        return this.send(conn, "SNAPSHOT_RESPONSE", { revision: p.headRevision, entries: this.store.entries(), epoch: p.epoch }, f.id);
      }
      case "BLOB_REQUEST": {
        const blobs: Array<{ hash: string; content: string }> = [];
        const missing: string[] = [];
        let bytes = 0;
        for (const h of (f.p as PayloadOf<"BLOB_REQUEST">).hashes) {
          const b = bytes < 12 * 1024 * 1024 ? this.store.blobs.getVerified(h) : null;
          if (!b) {
            missing.push(h);
            continue;
          }
          bytes += b.length;
          blobs.push({ hash: h, content: b.toString("base64") });
        }
        return this.send(conn, "BLOB_RESPONSE", { blobs, missing }, f.id);
      }
      case "CHANGE_PROPOSAL":
        return this.handleProposal(conn, (f.p as PayloadOf<"CHANGE_PROPOSAL">).op, f.id);
      case "OPERATION_BATCH_PROPOSAL":
        for (const op of (f.p as PayloadOf<"OPERATION_BATCH_PROPOSAL">).ops) this.handleProposal(conn, op, f.id);
        return;
      case "ACK":
        this.store.touchClient(cid, (f.p as PayloadOf<"ACK">).revision);
        this.schedulePresence();
        return;
      case "LOCK_REQUEST": {
        const p = f.p as PayloadOf<"LOCK_REQUEST">;
        let r;
        try {
          r = this.store.requestLock(cid, p.path, p.scope, p.ttlSeconds, p.label, p.taskId ?? null, p.renewLockId);
        } catch (e) {
          return this.send(conn, "LOCK_DENIED", { path: p.path, reason: (e as Error).message }, f.id);
        }
        if (r.ok) {
          this.send(conn, "LOCK_GRANTED", { lock: r.lock }, f.id);
          this.broadcastLocks();
        } else this.send(conn, "LOCK_DENIED", { path: p.path, reason: r.reason, heldBy: r.heldBy }, f.id);
        return;
      }
      case "LOCK_RELEASE": {
        const ok = this.store.releaseLock(cid, (f.p as PayloadOf<"LOCK_RELEASE">).lockId, conn.role === "owner");
        this.send(conn, "OK", { released: ok }, f.id);
        if (ok) this.broadcastLocks();
        return;
      }
      case "CONFLICT_RESOLVE": {
        const p = f.p as PayloadOf<"CONFLICT_RESOLVE">;
        const c = this.store.conflict(p.conflictId);
        if (!c) return this.send(conn, "ERROR", { code: "NOT_FOUND", message: "unknown conflict" }, f.id);
        if (c.proposerClientId !== cid && conn.role !== "owner") return this.send(conn, "ERROR", { code: "FORBIDDEN", message: "only the proposer or the host can resolve" }, f.id);
        const r = this.store.resolveConflict(cid, p.conflictId, p.resolution);
        this.send(conn, "OK", { resolved: !!r }, f.id);
        if (r) this.broadcast("CONFLICT_RESOLVED", { conflictId: r.conflictId, resolution: p.resolution, path: r.path });
        return;
      }
      case "TASK_CREATE": {
        try {
          const t = this.store.createTask(cid, f.p as PayloadOf<"TASK_CREATE">);
          this.send(conn, "OK", { task: t }, f.id);
          this.broadcast("TASKS_UPDATE", { tasks: this.store.tasks() });
        } catch (e) {
          this.send(conn, "ERROR", { code: "TASK_ERROR", message: (e as Error).message }, f.id);
        }
        return;
      }
      case "TASK_UPDATE": {
        try {
          const t = this.store.updateTask(cid, f.p as PayloadOf<"TASK_UPDATE">);
          this.send(conn, "OK", { task: t }, f.id);
          this.broadcast("TASKS_UPDATE", { tasks: this.store.tasks() });
        } catch (e) {
          this.send(conn, "ERROR", { code: "TASK_ERROR", message: (e as Error).message }, f.id);
        }
        return;
      }
      case "AGENT_MESSAGE_SEND": {
        const p = f.p as PayloadOf<"AGENT_MESSAGE_SEND">;
        const m = this.store.addMessage(cid, p.fromLabel, p.toLabel, p.body);
        this.send(conn, "OK", { message: m }, f.id);
        this.broadcast("AGENT_MESSAGE", { message: m });
        return;
      }
      case "PRESENCE_UPDATE": {
        const p = f.p as PayloadOf<"PRESENCE_UPDATE">;
        conn.presence = { pendingOps: p.pendingOps, studio: p.studio, agent: p.agent, latencyMs: p.latencyMs };
        this.schedulePresence();
        return;
      }
      case "STUDIO_LEASE_REQUEST": {
        const before = this.store.lease();
        if (conn.role !== "owner") {
          this.send(conn, "STUDIO_LEASE", { lease: before }, f.id);
          return;
        }
        const r = this.store.requestLease(cid);
        this.send(conn, "STUDIO_LEASE", { lease: r.lease }, f.id);
        if (before.holderClientId !== r.lease.holderClientId || before.generation !== r.lease.generation) this.broadcast("STUDIO_LEASE", { lease: r.lease });
        return;
      }
      case "STUDIO_LEASE_RELEASE": {
        this.store.releaseLease(cid, (f.p as PayloadOf<"STUDIO_LEASE_RELEASE">).generation);
        this.send(conn, "OK", {}, f.id);
        this.broadcast("STUDIO_LEASE", { lease: this.store.lease() });
        return;
      }
      case "STUDIO_MANIFEST_PUBLISH": {
        const p = f.p as PayloadOf<"STUDIO_MANIFEST_PUBLISH">;
        try {
          this.store.setManifest(cid, p.placeId, p.manifest);
          this.send(conn, "OK", {}, f.id);
        } catch (e) {
          this.send(conn, "ERROR", { code: "TOO_LARGE", message: (e as Error).message }, f.id);
        }
        return;
      }
      case "STUDIO_MANIFEST_REQUEST":
        return this.send(conn, "STUDIO_MANIFEST", this.store.manifest(), f.id);
      case "STATE_REQUEST":
        return this.send(conn, "STATE", this.stateSnapshot(), f.id);
      case "HISTORY_REQUEST": {
        const p = f.p as PayloadOf<"HISTORY_REQUEST">;
        return this.send(conn, "HISTORY", { ops: this.store.history(p) }, f.id);
      }
      case "SNAPSHOT_CREATE": {
        const s = this.store.createSnapshot((f.p as PayloadOf<"SNAPSHOT_CREATE">).label || "manual", this.store.client(cid)?.displayName ?? cid);
        return this.send(conn, "OK", { snapshot: s }, f.id);
      }
      case "SNAPSHOT_LIST":
        return this.send(conn, "SNAPSHOTS", { snapshots: this.store.snapshots() }, f.id);
      default:
        return this.fail(conn, "UNSUPPORTED", `unsupported message ${f.t}`);
    }
  }

  private onHello(conn: Conn, f: Frame<"HELLO">) {
    const p = f.p;
    if (p.protocolVersion < MIN_PROTOCOL_VERSION || p.minProtocolVersion > PROTOCOL_VERSION) {
      this.fail(conn, "PROTOCOL_MISMATCH", `host speaks protocol ${PROTOCOL_VERSION}, client ${p.protocolVersion}`, true);
      return;
    }
    const proj = this.store.project();
    const hostNonce = crypto.randomBytes(16).toString("base64url");
    const sig = signHello(this.store.hostPrivateKey(), helloSignedData(p.clientNonce, hostNonce, proj.id));
    conn.nonceSent = true;
    this.send(conn, "HELLO_HOST", { protocolVersion: PROTOCOL_VERSION, hostNonce, projectId: proj.id, projectName: proj.name, hostPublicKey: proj.hostPublicKey, signature: sig, epoch: proj.epoch }, f.id);
  }

  private onAuth(conn: Conn, f: Frame<"AUTHENTICATE">) {
    const p = f.p;
    const proj = this.store.project();
    if (!conn.nonceSent) return this.fail(conn, "HELLO_REQUIRED", "send HELLO first", true);
    if (p.projectId !== proj.id) {
      this.noteFailedAuth(conn.ip);
      this.send(conn, "AUTH_FAILURE", { code: "WRONG_PROJECT", message: "this host serves a different project" }, f.id);
      return conn.ws.close(4003, "wrong project");
    }
    let result: { ok: true; clientId: string; role: Role; token?: string } | { ok: false; code: string; message: string };
    if (p.mode === "invite" && p.inviteId && p.inviteSecret) {
      const r = this.store.redeemInvite(p.inviteId, p.inviteSecret, p.deviceId, p.displayName);
      result = r.ok ? { ok: true, clientId: r.client.id, role: r.client.role, token: r.token } : r;
    } else if (p.mode === "token" && p.clientId && p.token) {
      const r = this.store.authToken(p.clientId, p.token);
      result = r.ok ? { ok: true, clientId: r.client.id, role: r.client.role } : r;
    } else result = { ok: false, code: "BAD_AUTH", message: "missing credentials" };
    if (!result.ok) {
      this.noteFailedAuth(conn.ip);
      this.send(conn, "AUTH_FAILURE", { code: result.code, message: result.message }, f.id);
      setTimeout(() => conn.ws.close(4004, "auth failed"), 50);
      return;
    }
    for (const c of this.conns.values()) if (c !== conn && c.clientId === result.clientId) c.ws.close(4005, "replaced by newer connection");
    conn.authed = true;
    conn.clientId = result.clientId;
    conn.role = result.role;
    if (conn.authTimer) clearTimeout(conn.authTimer);
    this.store.touchClient(result.clientId);
    this.send(conn, "AUTH_SUCCESS", { clientId: result.clientId, token: result.token, role: result.role, headRevision: proj.headRevision, epoch: proj.epoch, sessionId: conn.id }, f.id);
    this.log.info("client authenticated", { clientId: result.clientId, role: result.role, viaInvite: p.mode === "invite" });
    this.emit("presence");
    this.schedulePresence();
  }

  private async onResume(conn: Conn, f: Frame<"RESUME_SESSION">) {
    const proj = this.store.project();
    const p = f.p;
    if (p.epoch !== proj.epoch || p.lastRevision > proj.headRevision || (p.lastRevision > 0 && p.lastRevision < this.store.minRevisionInLog() - 1)) {
      this.send(conn, "SNAPSHOT_REQUIRED", { reason: p.epoch !== proj.epoch ? "project epoch changed" : "revision not in log" }, f.id);
      return;
    }
    let from = p.lastRevision;
    for (;;) {
      const ops = this.store.opsSince(from, 200);
      const head = this.store.headRevision();
      if (ops.length === 0) {
        conn.ready = true;
        this.send(conn, "OPERATION_BATCH", { ops: [], headRevision: head, complete: true }, f.id);
        break;
      }
      const withContent: CommittedOp[] = [];
      let bytes = 0;
      for (const op of ops) {
        if (bytes > 8 * 1024 * 1024) break;
        withContent.push(this.withContent(op));
        bytes += op.size;
      }
      from = withContent[withContent.length - 1]!.revision;
      this.send(conn, "OPERATION_BATCH", { ops: withContent, headRevision: head, complete: false }, f.id);
      while (conn.ws.readyState === WebSocket.OPEN && conn.ws.bufferedAmount > 16 * 1024 * 1024) await new Promise((r) => setTimeout(r, 20));
      if (conn.ws.readyState !== WebSocket.OPEN) return;
    }
  }

  private withContent(op: CommittedOp): CommittedOp {
    if ((op.kind === "FILE_CREATE" || op.kind === "FILE_MODIFY") && op.hash) {
      const b = this.store.blobs.getVerified(op.hash);
      if (b) return { ...op, content: b.toString("base64") };
    }
    return op;
  }

  handleProposal(conn: Conn | null, op: ProposedOp, reqId?: string, asClientId?: string): CommitResult {
    const cid = conn?.clientId ?? asClientId!;
    const res = this.store.commit(cid, op);
    if (res.status === "committed") {
      this.log.debug("committed", { rev: res.op.revision, kind: res.op.kind, path: res.op.path });
      const full = this.withContent(res.op);
      for (const c of this.conns.values()) {
        if (!c.ready) continue;
        const isSender = c === conn;
        const payload = isSender && !res.op.merged ? res.op : full;
        this.send(c, "CHANGE_COMMITTED", { op: payload }, isSender ? reqId : undefined);
      }
      this.emit("committed", res.op);
    } else if (res.status === "idempotent") {
      if (conn) this.send(conn, "OK", { operationId: op.operationId, status: "idempotent", revision: res.revision, hash: res.hash }, reqId);
    } else {
      if (conn) this.send(conn, "CHANGE_REJECTED", { operationId: op.operationId, code: res.code, message: res.message, conflict: res.conflict, currentHash: res.currentHash, currentRevision: res.currentRevision }, reqId);
      if (res.conflict) {
        this.broadcast("CONFLICT_DETECTED", { conflict: res.conflict });
        this.emit("conflict", res.conflict);
      }
    }
    return res;
  }

  broadcast<T extends MsgType>(t: T, p: PayloadOf<T>) {
    const frame = makeFrame(t, p);
    for (const c of this.conns.values()) if (c.authed && c.ws.readyState === WebSocket.OPEN) c.ws.send(frame);
  }

  broadcastLocks() {
    this.broadcast("LOCKS_UPDATE", { locks: this.store.locks() });
    this.emit("locks");
  }

  presence(): PresenceInfo[] {
    const online = new Map<string, Conn>();
    for (const c of this.conns.values()) if (c.authed && c.clientId) online.set(c.clientId, c);
    return this.store.clients().filter((c) => !c.revoked).map((c) => {
      const conn = online.get(c.id);
      return {
        clientId: c.id, displayName: c.displayName, deviceId: c.deviceId, role: c.role, online: !!conn, lastSeen: c.lastSeen,
        ackedRevision: c.ackedRevision, pendingOps: conn?.presence?.pendingOps ?? 0, studio: conn?.presence?.studio ?? null,
        agent: conn?.presence?.agent ?? null, latencyMs: conn?.presence?.latencyMs ?? null,
      };
    });
  }

  private schedulePresence() {
    if (this.presenceTimer || this.stopped) return;
    this.presenceTimer = setTimeout(() => {
      this.presenceTimer = null;
      this.broadcast("PRESENCE", { developers: this.presence() });
      this.emit("presence");
    }, 250);
  }

  stateSnapshot(): PayloadOf<"STATE"> {
    return {
      headRevision: this.store.headRevision(), locks: this.store.locks(), tasks: this.store.tasks(), conflicts: this.store.conflicts("open"),
      developers: this.presence(), lease: this.store.lease(), messages: this.store.messages(50),
    };
  }

  private housekeeping() {
    if (this.store.expireLocks() > 0) this.broadcastLocks();
    const timeout = this.opts.heartbeatTimeoutMs ?? 45_000;
    for (const c of this.conns.values()) {
      if (Date.now() - c.lastSeen > timeout) {
        this.log.warn("closing stale connection", { clientId: c.clientId });
        c.ws.terminate();
      }
    }
  }

  kick(clientId: string) {
    this.store.revokeClient(clientId);
    for (const c of this.conns.values()) if (c.clientId === clientId) {
      this.send(c, "DISCONNECT", { reason: "removed by host" });
      c.ws.close(4006, "removed by host");
    }
    this.broadcastLocks();
    this.broadcast("STUDIO_LEASE", { lease: this.store.lease() });
    this.schedulePresence();
  }
  overrideLock(ownerClientId: string, lockId: string) {
    this.store.releaseLock(ownerClientId, lockId, true);
    this.broadcastLocks();
  }
  revokeLease(byClientId: string) {
    const l = this.store.lease();
    this.store.releaseLease(byClientId, l.generation, true);
    this.broadcast("STUDIO_LEASE", { lease: this.store.lease() });
  }
  connectionCount(): number {
    return [...this.conns.values()].filter((c) => c.authed).length;
  }
}
