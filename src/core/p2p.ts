import net from "node:net";
import crypto from "node:crypto";
import { EventEmitter } from "node:events";
import DHT, { type DhtServer, type DhtSocket, type KeyPair } from "hyperdht";
import type { ComponentLogger } from "./log";

export interface P2PInfo {
  key: string;
  secret: string;
}

export type P2PState = "stopped" | "starting" | "listening" | "idle" | "connecting" | "connected" | "failed";

const PLACEHOLDER_HOST = "p2p.invalid";
export const P2P_PLACEHOLDER_URL = `ws://${PLACEHOLDER_HOST}/nexus`;
const REPUBLISH_MS = 10 * 60_000;
const RETRY_MS = 2 * 60_000;
const WAKE_CHECK_MS = 30_000;
const WAKE_GAP_MS = 90_000;

export function isPlaceholderUrl(url: string | null | undefined): boolean {
  if (!url) return false;
  try {
    return new URL(url).hostname === PLACEHOLDER_HOST;
  } catch {
    return false;
  }
}

export function dhtBootstrap(): string[] | undefined {
  const env = process.env.NEXUS_DHT_BOOTSTRAP;
  if (!env) return undefined;
  const list = env.split(",").map((s) => s.trim()).filter(Boolean);
  return list.length ? list : undefined;
}

export function newP2PSeed(): string {
  return crypto.randomBytes(32).toString("base64url");
}

export function p2pKeyPair(seed: string): KeyPair {
  const raw = Buffer.from(seed, "base64url");
  if (raw.length !== 32) throw new Error("p2p seed must be 32 bytes");
  return DHT.keyPair(raw);
}

export function isP2PInfo(x: unknown): x is P2PInfo {
  if (!x || typeof x !== "object") return false;
  const o = x as Record<string, unknown>;
  return typeof o.key === "string" && /^[0-9a-f]{64}$/.test(o.key) && typeof o.secret === "string" && Buffer.from(o.secret, "base64url").length === 32;
}

function recordKey(secret: string): Buffer {
  return crypto.createHash("sha256").update("rojo-nexus/p2p-address/v1\0").update(Buffer.from(secret, "base64url")).digest();
}

export function sealAddress(secret: string, url: string, ts = Date.now()): Buffer {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv("aes-256-gcm", recordKey(secret), iv);
  const body = Buffer.concat([c.update(JSON.stringify({ v: 1, url, ts }), "utf8"), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), body]);
}

export function openAddress(secret: string, box: Buffer): { url: string; ts: number } | null {
  try {
    if (box.length < 29) return null;
    const d = crypto.createDecipheriv("aes-256-gcm", recordKey(secret), box.subarray(0, 12));
    d.setAuthTag(box.subarray(12, 28));
    const j = JSON.parse(Buffer.concat([d.update(box.subarray(28)), d.final()]).toString("utf8")) as { v?: number; url?: unknown; ts?: unknown };
    if (j.v !== 1 || typeof j.url !== "string" || typeof j.ts !== "number") return null;
    const u = new URL(j.url);
    if (!["ws:", "wss:"].includes(u.protocol) || u.username || u.password || u.search) return null;
    return { url: j.url, ts: j.ts };
  } catch {
    return null;
  }
}

function link(a: net.Socket, b: DhtSocket, done: (err: Error | null) => void) {
  let finished = false;
  const finish = (err: Error | null) => {
    if (finished) return;
    finished = true;
    a.destroy();
    b.destroy();
    done(err);
  };
  a.on("data", (d: Buffer) => {
    if (!b.write(d)) a.pause();
  });
  b.on("drain", () => a.resume());
  b.on("data", (d: Buffer) => {
    if (!a.write(d)) b.pause();
  });
  a.on("drain", () => b.resume());
  a.on("end", () => b.end());
  b.on("end", () => a.end());
  a.on("error", (e: Error) => finish(e));
  b.on("error", (e: Error) => finish(e));
  a.on("close", () => finish(null));
  b.on("close", () => finish(null));
}

export class P2PHost extends EventEmitter {
  private node: DHT | null = null;
  private server: DhtServer | null = null;
  private readonly keyPair: KeyPair;
  private readonly sockets = new Set<DhtSocket>();
  private publishTimer: NodeJS.Timeout | null = null;
  private retryTimer: NodeJS.Timeout | null = null;
  private wakeTimer: NodeJS.Timeout | null = null;
  private stopped = false;
  private lastUrl: string | null = null;
  private lastUrlAt = 0;
  state: P2PState = "stopped";
  lastError: string | null = null;
  connections = 0;
  totalConnections = 0;
  lastPublishAt: string | null = null;

  constructor(seed: string, private readonly secret: string, private readonly targetPort: number, private readonly log: ComponentLogger) {
    super();
    this.keyPair = p2pKeyPair(seed);
  }

  get publicKey(): string {
    return this.keyPair.publicKey.toString("hex");
  }

  info(): P2PInfo {
    return { key: this.publicKey, secret: this.secret };
  }

  async start(): Promise<void> {
    this.stopped = false;
    this.state = "starting";
    this.emit("state", this.state);
    try {
      this.node = new DHT({ bootstrap: dhtBootstrap() });
      this.server = this.node.createServer({}, (socket) => this.onConnection(socket));
      await this.server.listen(this.keyPair);
      if (this.stopped) return;
      this.state = "listening";
      this.lastError = null;
      this.log.info("p2p listening", { key: this.publicKey.slice(0, 12) });
    } catch (e) {
      this.state = "failed";
      this.lastError = (e as Error).message;
      const node = this.node;
      this.node = null;
      this.server = null;
      await node?.destroy({ force: true }).catch(() => undefined);
      if (!this.stopped) {
        this.retryTimer = setTimeout(() => {
          this.retryTimer = null;
          this.start().catch(() => undefined);
        }, RETRY_MS);
      }
      this.emit("state", this.state);
      throw e;
    }
    if (this.publishTimer) clearInterval(this.publishTimer);
    this.publishTimer = setInterval(() => {
      if (this.lastUrl) this.publishAddress(this.lastUrl).catch((e) => this.log.warn("p2p address refresh failed", { err: (e as Error).message }));
    }, REPUBLISH_MS);
    if (this.lastUrl) this.publishAddress(this.lastUrl).catch((e) => this.log.warn("p2p address record not published", { err: (e as Error).message }));
    this.watchWake();
    this.emit("state", this.state);
  }

  private watchWake() {
    if (this.wakeTimer) clearInterval(this.wakeTimer);
    let last = Date.now();
    this.wakeTimer = setInterval(() => {
      const now = Date.now();
      const slept = now - last > WAKE_GAP_MS;
      last = now;
      if (!slept || this.stopped || !this.server) return;
      this.log.info("p2p: woke from standby; announcing again");
      try {
        this.server.refresh();
      } catch {
      }
      if (this.lastUrl) this.publishAddress(this.lastUrl).catch((e) => this.log.warn("p2p address refresh failed", { err: (e as Error).message }));
    }, WAKE_CHECK_MS);
    this.wakeTimer.unref?.();
  }

  private onConnection(socket: DhtSocket) {
    this.connections++;
    this.totalConnections++;
    this.sockets.add(socket);
    this.log.info("p2p peer connected", { connections: this.connections });
    this.emit("state", this.state);
    const tcp = net.connect(this.targetPort, "127.0.0.1");
    link(tcp, socket, (err) => {
      this.sockets.delete(socket);
      this.connections = Math.max(0, this.connections - 1);
      if (err) this.log.debug("p2p peer stream ended with error", { err: err.message });
      this.emit("state", this.state);
    });
  }

  async publishAddress(url: string): Promise<void> {
    if (url !== this.lastUrl) {
      this.lastUrl = url;
      this.lastUrlAt = Date.now();
    }
    if (!this.node || this.state !== "listening" || isPlaceholderUrl(url)) return;
    await this.node.mutablePut(this.keyPair, sealAddress(this.secret, url, this.lastUrlAt), { seq: Math.floor(Date.now() / 1000) });
    this.lastPublishAt = new Date().toISOString();
    this.log.info("p2p address record published");
    this.emit("state", this.state);
  }

  addressSince(url: string | null): number | undefined {
    return url && url === this.lastUrl ? this.lastUrlAt : undefined;
  }

  status() {
    return { state: this.state, key: this.publicKey, connections: this.connections, totalConnections: this.totalConnections, lastPublishAt: this.lastPublishAt, lastError: this.lastError };
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = null;
    if (this.publishTimer) clearInterval(this.publishTimer);
    this.publishTimer = null;
    if (this.wakeTimer) clearInterval(this.wakeTimer);
    this.wakeTimer = null;
    for (const s of this.sockets) s.destroy();
    this.sockets.clear();
    try {
      await this.server?.close();
    } catch {
    }
    try {
      await this.node?.destroy({ force: true });
    } catch {
    }
    this.server = null;
    this.node = null;
    this.state = "stopped";
    this.emit("state", this.state);
  }
}

export class P2PForwarder extends EventEmitter {
  private node: DHT | null = null;
  private server: net.Server | null = null;
  private readonly hostKey: Buffer;
  private readonly locals = new Set<net.Socket>();
  port = 0;
  state: P2PState = "stopped";
  lastError: string | null = null;
  lastConnectedAt: string | null = null;
  lastLookupAt: string | null = null;
  active = 0;

  constructor(readonly info: P2PInfo, private readonly log: ComponentLogger) {
    super();
    if (!isP2PInfo(info)) throw new Error("invalid p2p info");
    this.hostKey = Buffer.from(info.key, "hex");
  }

  get localUrl(): string {
    return `ws://127.0.0.1:${this.port}/nexus`;
  }

  async start(): Promise<number> {
    this.node = new DHT({ bootstrap: dhtBootstrap() });
    const server = net.createServer((tcp) => this.onLocal(tcp));
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => resolve());
    });
    this.server = server;
    this.port = (server.address() as net.AddressInfo).port;
    this.state = "idle";
    this.emit("state", this.state);
    return this.port;
  }

  private onLocal(tcp: net.Socket) {
    if (!this.node) {
      tcp.destroy();
      return;
    }
    this.active++;
    this.locals.add(tcp);
    if (this.state !== "connected") this.setState("connecting");
    const socket = this.node.connect(this.hostKey);
    let opened = false;
    socket.on("open", () => {
      opened = true;
      this.lastConnectedAt = new Date().toISOString();
      this.lastError = null;
      this.log.info("p2p connected to host");
      this.setState("connected");
    });
    link(tcp, socket, (err) => {
      this.locals.delete(tcp);
      this.active = Math.max(0, this.active - 1);
      if (err && !opened) {
        this.lastError = err.message;
        this.log.info("p2p connection to host failed", { err: err.message });
        this.setState("failed");
      } else if (this.active === 0) this.setState("idle");
    });
  }

  private setState(s: P2PState) {
    if (this.state === s) return;
    this.state = s;
    this.emit("state", s);
  }

  async lookupAddress(): Promise<{ url: string; ts: number } | null> {
    if (!this.node) return null;
    this.lastLookupAt = new Date().toISOString();
    const res = await this.node.mutableGet(this.hostKey, { latest: true });
    if (!res?.value) return null;
    return openAddress(this.info.secret, res.value);
  }

  status() {
    return { state: this.state, key: this.info.key, localPort: this.port, active: this.active, lastConnectedAt: this.lastConnectedAt, lastLookupAt: this.lastLookupAt, lastError: this.lastError };
  }

  async stop(): Promise<void> {
    for (const s of this.locals) s.destroy();
    this.locals.clear();
    await new Promise<void>((resolve) => (this.server ? this.server.close(() => resolve()) : resolve()));
    this.server = null;
    try {
      await this.node?.destroy({ force: true });
    } catch {
    }
    this.node = null;
    this.state = "stopped";
    this.emit("state", this.state);
  }
}
