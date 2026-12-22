import { EventEmitter } from "node:events";
import crypto from "node:crypto";
import WebSocket from "ws";
import {
  makeFrame, parseFrame, PROTOCOL_VERSION, MIN_PROTOCOL_VERSION, MAX_FRAME_BYTES,
  type Frame, type MsgType, type PayloadOf,
} from "../protocol";
import { verifyHello, helloSignedData } from "../identity";
import { resilientLookup } from "../netdns";
import type { ComponentLogger } from "../log";

export type ConnState =
  | "offline" | "connecting" | "authenticating" | "connected" | "reconnecting"
  | "auth_failed" | "host_unavailable" | "address_invalid" | "stopped";

export interface ConnCredentials {
  projectId: string;
  hostKey: string;
  deviceId: string;
  displayName: string;
  clientId?: string;
  token?: string;
  inviteId?: string;
  inviteSecret?: string;
}

interface Pending {
  resolve: (f: Frame) => void;
  reject: (e: Error) => void;
  timer: NodeJS.Timeout;
  types: Set<string> | null;
}

const HOST_TO_CLIENT = new Set<string>([
  "HELLO_HOST", "AUTH_SUCCESS", "AUTH_FAILURE", "OPERATION_BATCH", "SNAPSHOT_REQUIRED", "SNAPSHOT_RESPONSE", "BLOB_RESPONSE",
  "CHANGE_COMMITTED", "CHANGE_REJECTED", "HEARTBEAT_ACK", "LOCK_GRANTED", "LOCK_DENIED", "LOCKS_UPDATE", "CONFLICT_DETECTED",
  "CONFLICT_RESOLVED", "TASKS_UPDATE", "AGENT_MESSAGE", "PRESENCE", "STUDIO_LEASE", "STUDIO_MANIFEST", "STATE", "HISTORY",
  "SNAPSHOTS", "OK", "ERROR", "DISCONNECT",
]);

export class Connection extends EventEmitter {
  private ws: WebSocket | null = null;
  private pending = new Map<string, Pending>();
  private attempt = 0;
  private retryTimer: NodeJS.Timeout | null = null;
  private hbTimer: NodeJS.Timeout | null = null;
  private lastAck = 0;
  private stopped = true;
  state: ConnState = "offline";
  latencyMs: number | null = null;
  lastError: string | null = null;
  lastConnectedAt: string | null = null;
  sessionId: string | null = null;
  role: "owner" | "developer" | "viewer" | null = null;
  headRevisionAtAuth = 0;
  epoch: string | null = null;
  private urls: string[];
  private urlIdx = 0;

  constructor(public url: string, private creds: ConnCredentials, private readonly log: ComponentLogger, private readonly appVersion = "0.1.0") {
    super();
    this.urls = [url];
  }

  setUrl(url: string) {
    this.urls = [url];
    this.urlIdx = 0;
    this.url = url;
    this.attempt = 0;
    if (!this.stopped) this.reconnectNow();
  }

  setUrls(list: string[]) {
    const urls = [...new Set(list.filter((u) => !!u))];
    if (!urls.length) return;
    if (urls.length === this.urls.length && urls.every((u, i) => u === this.urls[i])) return;
    this.urls = urls;
    const keep = urls.indexOf(this.url);
    this.urlIdx = keep >= 0 ? keep : 0;
    if (keep >= 0 && (this.state === "connected" || this.state === "authenticating")) return;
    this.url = urls[this.urlIdx];
    this.attempt = 0;
    if (!this.stopped) this.reconnectNow();
  }

  addresses(): string[] {
    return [...this.urls];
  }

  private rotateUrl() {
    if (this.urls.length < 2) return;
    this.urlIdx = (this.urlIdx + 1) % this.urls.length;
    this.url = this.urls[this.urlIdx];
  }

  start() {
    this.stopped = false;
    this.open();
  }

  stop() {
    this.stopped = true;
    if (this.retryTimer) clearTimeout(this.retryTimer);
    if (this.hbTimer) clearInterval(this.hbTimer);
    this.retryTimer = null;
    this.hbTimer = null;
    if (this.ws) {
      try {
        if (this.ws.readyState === WebSocket.OPEN) this.ws.send(makeFrame("DISCONNECT", { reason: "client stopped" }));
        this.ws.close(1000);
      } catch {
      }
      this.ws.removeAllListeners();
      this.ws.on("error", () => undefined);
      this.ws = null;
    }
    this.failPending(new Error("connection stopped"));
    this.setState("stopped");
  }

  reconnectNow() {
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = null;
    if (this.ws) {
      this.ws.removeAllListeners();
      this.ws.on("error", () => undefined);
      try {
        this.ws.terminate();
      } catch {
      }
      this.ws = null;
    }
    this.open();
  }

  private setState(s: ConnState) {
    if (this.state === s) return;
    this.state = s;
    this.emit("state", s);
  }

  private scheduleRetry(state: ConnState, rotate = false) {
    if (this.stopped) return;
    if (rotate) this.rotateUrl();
    this.setState(state);
    const cap = this.attempt < 20 ? 10_000 : 30_000;
    const base = Math.min(cap, 500 * 2 ** Math.min(this.attempt, 6));
    const delay = Math.round(base * (0.5 + Math.random()));
    this.attempt++;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      this.open();
    }, delay);
  }

  private open() {
    if (this.stopped) return;
    this.setState(this.attempt === 0 ? "connecting" : "reconnecting");
    let ws: WebSocket;
    try {
      ws = new WebSocket(this.url, { maxPayload: MAX_FRAME_BYTES, handshakeTimeout: 15_000, perMessageDeflate: { threshold: 4096 }, lookup: resilientLookup });
    } catch (e) {
      this.lastError = (e as Error).message;
      this.setState("address_invalid");
      return;
    }
    this.ws = ws;
    const clientNonce = crypto.randomBytes(24).toString("base64url");
    let authed = false;
    ws.on("open", async () => {
      this.setState("authenticating");
      try {
        const hello = await this.request("HELLO", { protocolVersion: PROTOCOL_VERSION, minProtocolVersion: MIN_PROTOCOL_VERSION, clientNonce, appVersion: this.appVersion }, ["HELLO_HOST", "ERROR"], 15_000);
        if (hello.t !== "HELLO_HOST") throw new Error(`host refused hello: ${(hello.p as { message?: string }).message}`);
        const h = hello.p as PayloadOf<"HELLO_HOST">;
        if (h.projectId !== this.creds.projectId) throw Object.assign(new Error("host serves a different project"), { fatal: true });
        if (h.hostPublicKey !== this.creds.hostKey) throw Object.assign(new Error("host identity key does not match the invite (possible impostor)"), { fatal: true });
        if (!verifyHello(this.creds.hostKey, helloSignedData(clientNonce, h.hostNonce, h.projectId), h.signature)) throw Object.assign(new Error("host signature invalid"), { fatal: true });
        const auth = this.creds.token && this.creds.clientId
          ? { mode: "token" as const, clientId: this.creds.clientId, token: this.creds.token }
          : { mode: "invite" as const, inviteId: this.creds.inviteId, inviteSecret: this.creds.inviteSecret };
        const res = await this.request("AUTHENTICATE", { ...auth, deviceId: this.creds.deviceId, displayName: this.creds.displayName, projectId: this.creds.projectId }, ["AUTH_SUCCESS", "AUTH_FAILURE", "ERROR"], 15_000);
        if (res.t !== "AUTH_SUCCESS") {
          const p = res.p as PayloadOf<"AUTH_FAILURE">;
          throw Object.assign(new Error(`${p.code}: ${p.message}`), { fatal: true, code: p.code });
        }
        const ok = res.p as PayloadOf<"AUTH_SUCCESS">;
        if (ok.token) {
          this.creds.clientId = ok.clientId;
          this.creds.token = ok.token;
          delete this.creds.inviteSecret;
          this.emit("credentials", { clientId: ok.clientId, token: ok.token });
        }
        authed = true;
        this.attempt = 0;
        this.sessionId = ok.sessionId;
        this.role = ok.role;
        this.headRevisionAtAuth = ok.headRevision;
        this.epoch = ok.epoch;
        this.lastConnectedAt = new Date().toISOString();
        this.lastError = null;
        this.lastAck = Date.now();
        this.startHeartbeat();
        this.setState("connected");
        this.emit("authenticated", ok);
      } catch (e) {
        const err = e as Error & { fatal?: boolean };
        this.lastError = err.message;
        this.log.warn("handshake failed", { err: err.message });
        ws.removeAllListeners();
        ws.on("error", () => undefined);
        try {
          ws.terminate();
        } catch {
        }
        this.ws = null;
        if (err.fatal) {
          this.setState("auth_failed");
          this.emit("fatal", err.message);
        } else this.scheduleRetry("reconnecting", true);
      }
    });
    ws.on("message", (data, isBinary) => {
      if (isBinary) return;
      let f: Frame;
      try {
        f = parseFrame(data as Buffer, HOST_TO_CLIENT);
      } catch (e) {
        this.log.warn("invalid frame from host", { err: (e as Error).message });
        return;
      }
      if (f.t === "HEARTBEAT_ACK") {
        this.lastAck = Date.now();
        this.latencyMs = Date.now() - (f.p as PayloadOf<"HEARTBEAT_ACK">).sentAt;
      }
      if (f.re && this.pending.has(f.re)) {
        const pd = this.pending.get(f.re)!;
        if (!pd.types || pd.types.has(f.t)) {
          clearTimeout(pd.timer);
          this.pending.delete(f.re);
          pd.resolve(f);
          if (f.t !== "CHANGE_COMMITTED" && f.t !== "OPERATION_BATCH" && f.t !== "CHANGE_REJECTED") return;
        }
      }
      if (authed) this.emit("frame", f);
    });
    ws.on("close", (code, reason) => {
      if (this.ws !== ws) return;
      this.ws = null;
      if (this.hbTimer) clearInterval(this.hbTimer);
      this.hbTimer = null;
      this.failPending(new Error("connection closed"));
      const r = reason.toString();
      if (code === 4006 || code === 4003) {
        this.lastError = r || "removed by host";
        this.setState("auth_failed");
        this.emit("fatal", this.lastError);
        return;
      }
      if (authed) this.emit("disconnected", { code, reason: r });
      this.scheduleRetry(authed ? "reconnecting" : "host_unavailable", !authed);
    });
    ws.on("error", (e: NodeJS.ErrnoException) => {
      this.lastError = e.message;
      if (e.code === "ENOTFOUND" || /404|530|1033/.test(e.message)) this.lastError = `${e.message} (tunnel address may have changed; ask the host for the new address)`;
      this.log.debug("socket error", { err: e.message });
    });
  }

  private startHeartbeat() {
    if (this.hbTimer) clearInterval(this.hbTimer);
    this.hbTimer = setInterval(() => {
      if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
      if (Date.now() - this.lastAck > 30_000) {
        this.log.warn("heartbeat timeout, reconnecting");
        this.ws.terminate();
        return;
      }
      this.ws.send(makeFrame("HEARTBEAT", { sentAt: Date.now() }));
    }, 10_000);
  }

  private failPending(err: Error) {
    for (const [id, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(err);
      this.pending.delete(id);
    }
  }

  isOpen(): boolean {
    return !!this.ws && this.ws.readyState === WebSocket.OPEN && this.state === "connected";
  }

  bufferedAmount(): number {
    return this.ws?.bufferedAmount ?? 0;
  }

  send<T extends MsgType>(t: T, p: PayloadOf<T>, id?: string): boolean {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return false;
    this.ws.send(makeFrame(t, p, id));
    return true;
  }

  request<T extends MsgType>(t: T, p: PayloadOf<T>, types: string[] | null = null, timeoutMs = 30_000): Promise<Frame> {
    return new Promise((resolve, reject) => {
      if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return reject(new Error("not connected"));
      const id = crypto.randomUUID();
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`request ${t} timed out`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer, types: types ? new Set(types) : null });
      this.ws.send(makeFrame(t, p, id));
    });
  }
}
