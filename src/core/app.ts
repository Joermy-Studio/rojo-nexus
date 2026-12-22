import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";
import { execFileSync } from "node:child_process";
import { Logger, type ComponentLogger, type LogLevel } from "./log";
import { HostStore } from "./host/store";
import { HostServer } from "./host/server";
import { SyncEngine } from "./client/engine";
import { StudioBridge } from "./studio/bridge";
import { LocalApi, type ControlScope } from "./local-api";
import { QuickTunnel, findCloudflared, downloadCloudflared, probeHealth, cloudflaredVersion } from "./tunnel";
import { SecretStore, encodeInvite, decodeInvite, encodeAddress, decodeAddress, httpsToWss, keyFingerprint } from "./identity";
import { canonicalRoot, normalizeRelPath, pathKey, isUnder } from "./paths";
import { P2PHost, P2PForwarder, newP2PSeed, isP2PInfo, isPlaceholderUrl, P2P_PLACEHOLDER_URL, type P2PInfo } from "./p2p";
import { randomId, randomSecret, sha256 } from "./hash";
import { readDisk, atomicWrite } from "./client/fsops";
import { lineDiff } from "./merge";
import { SyncRules } from "./ignore";
import { desiredInstances, loadMapping } from "./studio/mapping";
import type { ProposedOp } from "./protocol";

export const APP_VERSION = "0.1.0";

export type NetworkMode = "quick" | "p2p" | "lan" | "localhost" | "manual";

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
  allowExtensions: string[];
  maxFileMb: number;
  p2p: boolean;
}

export interface ProjectConfig {
  projectId: string;
  name: string;
  root: string;
  mode: "host" | "client";
  network: { mode: NetworkMode; bindAddress: string; port: number; publicUrl: string | null };
  url: string | null;
  urlTs?: number;
  p2p?: P2PInfo | null;
  hostKey: string;
  clientId: string | null;
  linkedPlaceId: number | null;
  overlapConfirmed: boolean;
  createdAt: string;
  lastOpenedAt: string;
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

const TUNNEL_SETUP_RETRY_MS = 60_000;

function defaultDataDir(): string {
  return path.join(process.env.APPDATA ?? path.join(os.homedir(), "AppData", "Roaming"), "RojoNexus");
}

export class NexusApp extends EventEmitter {
  readonly dataDir: string;
  readonly logger: Logger;
  readonly log: ComponentLogger;
  readonly secrets: SecretStore;
  settings: Settings;
  project: ProjectConfig | null = null;
  hostStore: HostStore | null = null;
  hostServer: HostServer | null = null;
  tunnel: QuickTunnel | null = null;
  private tunnelRetryTimer: NodeJS.Timeout | null = null;
  p2pHost: P2PHost | null = null;
  p2pForwarder: P2PForwarder | null = null;
  private p2pTimer: NodeJS.Timeout | null = null;
  private p2pLookupAt = 0;
  private p2pLookupBusy = false;
  engine: SyncEngine | null = null;
  bridge: StudioBridge | null = null;
  localApi: LocalApi | null = null;
  publicUrl: string | null = null;
  restoreRequests: RestoreRequest[] = [];
  private agentToken = randomSecret(24);
  private adminToken = randomSecret(24);
  private instanceFile: string | null = null;
  private snapshotTimer: NodeJS.Timeout | null = null;
  lastMcpCallAt: string | null = null;
  agentStatus = new Map<string, { name: string; status: string; updatedAt: string }>();

  constructor(opts: { dataDir?: string; logLevel?: LogLevel; echo?: boolean } = {}) {
    super();
    this.dataDir = opts.dataDir ?? process.env.NEXUS_DATA_DIR ?? defaultDataDir();
    fs.mkdirSync(this.dataDir, { recursive: true });
    this.settings = this.loadSettings();
    this.logger = new Logger(path.join(this.dataDir, "logs", "nexus.log"), opts.logLevel ?? this.settings.logLevel, 5 * 1024 * 1024, 5, !!opts.echo);
    this.log = this.logger.child("app");
    this.secrets = new SecretStore(path.join(this.dataDir, "secrets.json"));
  }

  private loadSettings(): Settings {
    const f = path.join(this.dataDir, "settings.json");
    let s: Partial<Settings> = {};
    try {
      s = JSON.parse(fs.readFileSync(f, "utf8"));
    } catch {
    }
    const merged: Settings = {
      displayName: s.displayName ?? os.userInfo().username,
      deviceId: s.deviceId ?? randomId("dev_"),
      cloudflaredPath: s.cloudflaredPath ?? null,
      localApiPort: s.localApiPort ?? 38766,
      hostPort: s.hostPort ?? 38765,
      autoRestore: s.autoRestore ?? true,
      lastProjectId: s.lastProjectId ?? null,
      logLevel: s.logLevel ?? "info",
      notifications: s.notifications ?? { conflicts: true, hostDown: true, studio: true, tasks: false },
      autoApproveStudioPairing: s.autoApproveStudioPairing ?? false,
      allowExtensions: Array.isArray(s.allowExtensions) ? s.allowExtensions.filter((e) => typeof e === "string" && /^\.[a-z0-9]{1,10}$/i.test(e)) : [],
      maxFileMb: typeof s.maxFileMb === "number" && s.maxFileMb > 0 && s.maxFileMb <= 20 ? s.maxFileMb : 8,
      p2p: typeof s.p2p === "boolean" ? s.p2p : true,
    };
    fs.writeFileSync(f, JSON.stringify(merged, null, 2));
    return merged;
  }
  saveSettings(patch: Partial<Settings>) {
    this.settings = { ...this.settings, ...patch };
    fs.writeFileSync(path.join(this.dataDir, "settings.json"), JSON.stringify(this.settings, null, 2));
    this.emit("settings", this.settings);
  }
  private projectDir(id: string) {
    return path.join(this.dataDir, "projects", id);
  }
  listProjects(): ProjectConfig[] {
    const dir = path.join(this.dataDir, "projects");
    if (!fs.existsSync(dir)) return [];
    const out: ProjectConfig[] = [];
    for (const d of fs.readdirSync(dir)) {
      try {
        out.push(JSON.parse(fs.readFileSync(path.join(dir, d, "project.json"), "utf8")));
      } catch {
      }
    }
    return out.sort((a, b) => b.lastOpenedAt.localeCompare(a.lastOpenedAt));
  }
  private saveProject(p: ProjectConfig) {
    fs.mkdirSync(this.projectDir(p.projectId), { recursive: true });
    const f = path.join(this.projectDir(p.projectId), "project.json");
    fs.writeFileSync(f + ".tmp", JSON.stringify(p, null, 2));
    fs.renameSync(f + ".tmp", f);
    if (this.project?.projectId === p.projectId) this.project = p;
  }
  updateProject(patch: Partial<ProjectConfig>) {
    if (!this.project) throw new Error("no active project");
    this.saveProject({ ...this.project, ...patch });
    this.emit("project", this.project);
  }
  forgetProject(projectId: string) {
    if (this.project?.projectId === projectId) throw new Error("stop the session first");
    const dir = this.projectDir(projectId);
    const archive = path.join(this.dataDir, "archived-projects", `${projectId}-${Date.now()}`);
    fs.mkdirSync(path.dirname(archive), { recursive: true });
    fs.renameSync(dir, archive);
    return archive;
  }

  async hostProject(opts: { root: string; name?: string; projectId?: string; network?: NetworkMode; bindAddress?: string; port?: number; publicUrl?: string | null }): Promise<ProjectConfig> {
    await this.stopSession();
    const root = canonicalRoot(opts.root);
    if (!fs.existsSync(root)) fs.mkdirSync(root, { recursive: true });
    if (!fs.statSync(root).isDirectory()) throw new Error("project root is not a directory");
    let existing = opts.projectId ? this.listProjects().find((p) => p.projectId === opts.projectId) : this.listProjects().find((p) => p.mode === "host" && pathKey(p.root) === pathKey(root));
    const projectId = existing?.projectId ?? randomId("prj_");
    const hostDir = path.join(this.projectDir(projectId), "host");
    const store = HostStore.open(hostDir, { projectName: opts.name ?? existing?.name ?? path.basename(root), projectId });
    const proj = store.project();
    const network = existing?.network ?? { mode: opts.network ?? "quick", bindAddress: opts.bindAddress ?? "127.0.0.1", port: opts.port ?? this.settings.hostPort, publicUrl: opts.publicUrl ?? null };
    if (opts.network) network.mode = opts.network;
    if (opts.bindAddress) network.bindAddress = opts.bindAddress;
    if (opts.port !== undefined) network.port = opts.port;
    if (opts.publicUrl !== undefined) network.publicUrl = opts.publicUrl;
    if ((network.mode === "lan") && network.bindAddress === "127.0.0.1") network.bindAddress = "0.0.0.0";
    const cfg: ProjectConfig = {
      projectId, name: proj.name, root, mode: "host", network, url: null, hostKey: proj.hostPublicKey, clientId: existing?.clientId ?? null,
      linkedPlaceId: existing?.linkedPlaceId ?? proj.placeId, overlapConfirmed: existing?.overlapConfirmed ?? false,
      createdAt: existing?.createdAt ?? new Date().toISOString(), lastOpenedAt: new Date().toISOString(),
    };
    this.saveProject(cfg);
    this.project = cfg;
    this.hostStore = store;
    store.maxFileBytes = this.settings.maxFileMb * 1024 * 1024;
    store.setAuditListener((kind, clientId, detail) => this.emit("audit", { kind, clientId, detail, ts: new Date().toISOString() }));
    this.hostServer = new HostServer(store, { port: network.port, bindAddress: network.bindAddress }, this.logger.child("host"));
    let port: number;
    try {
      port = await this.hostServer.start();
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "EADDRINUSE" && opts.port === undefined) {
        this.hostServer = new HostServer(store, { port: 0, bindAddress: network.bindAddress }, this.logger.child("host"));
        port = await this.hostServer.start();
        this.log.warn("configured host port busy, using a free port", { port });
      } else throw e;
    }
    this.hostServer.on("conflict", (c) => this.emit("notify", { kind: "conflict", title: "Conflict detected", body: `${c.path}: ${c.reason}` }));
    this.hostServer.on("presence", () => this.emit("presence"));
    const owner = store.ensureOwner(this.settings.deviceId, this.settings.displayName);
    cfg.clientId = owner.client.id;
    this.saveProject(cfg);
    await this.startEngine(cfg, `ws://127.0.0.1:${port}/nexus`, { clientId: owner.client.id, token: owner.token }, false);
    await this.startLocalApi();
    this.saveSettings({ lastProjectId: projectId });
    if (network.mode === "p2p" || (this.settings.p2p && network.mode !== "localhost")) this.startP2PHost(projectId, port);
    if (network.mode === "quick") await this.startTunnel(port).catch((e) => this.onTunnelStartError(port, e as Error));
    else if (network.mode === "p2p") this.publicUrl = P2P_PLACEHOLDER_URL;
    else if (network.mode === "manual" && network.publicUrl) this.publicUrl = network.publicUrl;
    else if (network.mode === "lan") this.publicUrl = `ws://${lanAddress() ?? "127.0.0.1"}:${port}/nexus`;
    else this.publicUrl = `ws://127.0.0.1:${port}/nexus`;
    if (network.mode !== "quick" && this.publicUrl) this.publishP2PAddress(this.publicUrl);
    this.snapshotTimer = setInterval(() => this.autoSnapshot(), 30 * 60_000);
    this.writeInstanceFile();
    this.emit("session", this.sessionInfo());
    this.log.info("hosting project", { projectId, root, network: network.mode, port });
    return cfg;
  }

  async ensureCloudflared(): Promise<string> {
    const found = findCloudflared(this.dataDir, this.settings.cloudflaredPath);
    if (found) return found;
    this.emit("notify", { kind: "info", title: "Downloading cloudflared", body: "Official Cloudflare release from GitHub, signature checked" });
    const r = await downloadCloudflared(path.join(this.dataDir, "bin"), this.logger.child("tunnel"));
    return r.path;
  }

  private async startTunnel(port: number) {
    const exe = await this.ensureCloudflared();
    this.tunnel = new QuickTunnel(exe, port, path.join(this.dataDir, "tunnel"), this.logger.child("tunnel"));
    this.tunnel.on("url", (u: string) => {
      const changed = this.publicUrl !== null && this.publicUrl !== httpsToWss(u);
      this.publicUrl = httpsToWss(u);
      this.publishP2PAddress(this.publicUrl);
      this.emit("tunnel", this.tunnelInfo());
      if (changed) {
        this.emit("notify", {
          kind: "tunnel",
          title: "Tunnel address changed",
          body: "Developers with v5 or newer pick it up by themselves (direct P2P or the address record). Older versions need the new address code.",
        });
        this.hostStore?.audit("tunnel.address_changed", null, {});
      }
    });
    this.tunnel.on("state", () => this.emit("tunnel", this.tunnelInfo()));
    this.tunnel.on("down", () => this.emit("notify", { kind: "hostDown", title: "Tunnel interrupted", body: "Restarting cloudflared; the address will change." }));
    const url = await this.tunnel.start();
    const tunnel = this.tunnel;
    void (async () => {
      const t0 = Date.now();
      while (Date.now() - t0 < 180_000 && this.tunnel === tunnel && tunnel.url === url) {
        if (await probeHealth(url, 5000)) {
          this.log.info("tunnel reachable", { ms: Date.now() - t0 });
          return;
        }
        await new Promise((r) => setTimeout(r, 3000));
      }
      if (this.tunnel === tunnel && tunnel.url === url) this.log.warn("tunnel registered but /health not reachable after 180 s");
    })();
  }

  private startP2PHost(projectId: string, port: number) {
    let keys: { seed: string; secret: string } | null = null;
    try {
      const stored = this.secrets.get(`p2p:${projectId}`);
      if (stored) keys = JSON.parse(stored) as { seed: string; secret: string };
    } catch {
      keys = null;
    }
    if (!keys?.seed || !keys?.secret) {
      keys = { seed: newP2PSeed(), secret: newP2PSeed() };
      this.secrets.set(`p2p:${projectId}`, JSON.stringify(keys));
    }
    const host = new P2PHost(keys.seed, keys.secret, port, this.logger.child("p2p"));
    host.on("state", () => this.emit("tunnel", this.tunnelInfo()));
    this.p2pHost = host;
    if (this.publicUrl) host.publishAddress(this.publicUrl).catch(() => undefined);
    host.start().catch((e) => this.log.warn("p2p host could not start; retrying in the background", { err: (e as Error).message }));
  }

  private publishP2PAddress(url: string) {
    this.p2pHost?.publishAddress(url).catch((e) => this.log.warn("p2p address record not published", { err: (e as Error).message }));
  }

  private async clientAddresses(cfg: ProjectConfig): Promise<string[]> {
    await this.stopP2PClient();
    const urls: string[] = [];
    if (cfg.p2p && isP2PInfo(cfg.p2p) && (this.settings.p2p || isPlaceholderUrl(cfg.url))) {
      const fwd = new P2PForwarder(cfg.p2p, this.logger.child("p2p"));
      try {
        await fwd.start();
        fwd.on("state", () => this.emit("tunnel", this.tunnelInfo()));
        this.p2pForwarder = fwd;
        urls.push(fwd.localUrl);
      } catch (e) {
        this.log.warn("p2p forwarder could not start", { err: (e as Error).message });
        await fwd.stop().catch(() => undefined);
      }
    }
    if (cfg.url && !isPlaceholderUrl(cfg.url)) urls.push(cfg.url);
    if (!urls.length && cfg.url) urls.push(cfg.url);
    return urls;
  }

  private startAutoAddress() {
    if (this.p2pTimer) clearInterval(this.p2pTimer);
    this.p2pLookupAt = 0;
    this.p2pTimer = setInterval(() => void this.autoAddress(), 15_000);
  }

  async autoAddress(): Promise<string | null> {
    const fwd = this.p2pForwarder;
    const e = this.engine;
    const p = this.project;
    if (!fwd || !e || !p || p.mode !== "client" || this.p2pLookupBusy) return null;
    if (e.conn.state === "connected" && Date.now() - this.p2pLookupAt < 10 * 60_000) return null;
    this.p2pLookupBusy = true;
    this.p2pLookupAt = Date.now();
    try {
      const rec = await fwd.lookupAddress();
      if (!rec || isPlaceholderUrl(rec.url) || rec.url === this.project?.url || this.project?.projectId !== p.projectId) return null;
      if (rec.ts <= (this.project?.urlTs ?? 0)) return null;
      const url = rec.url;
      this.updateProject({ url, urlTs: rec.ts });
      e.conn.setUrls([fwd.localUrl, url]);
      this.log.info("host address updated from the p2p record");
      this.emit("notify", { kind: "info", title: "Host address updated", body: "Rojo Nexus found the host's new address by itself." });
      return url;
    } catch (err) {
      this.log.debug("p2p address lookup failed", { err: (err as Error).message });
      return null;
    } finally {
      this.p2pLookupBusy = false;
    }
  }

  private async stopP2PClient() {
    if (this.p2pTimer) clearInterval(this.p2pTimer);
    this.p2pTimer = null;
    const f = this.p2pForwarder;
    this.p2pForwarder = null;
    if (f) await f.stop().catch(() => undefined);
  }

  private onTunnelStartError(port: number, e: Error) {
    this.log.error("tunnel failed to start", { err: e.message });
    if (this.tunnel) return;
    if (this.tunnelRetryTimer) clearTimeout(this.tunnelRetryTimer);
    this.tunnelRetryTimer = setTimeout(() => {
      this.tunnelRetryTimer = null;
      if (!this.hostServer || this.hostServer.port !== port || this.tunnel || this.project?.network.mode !== "quick") return;
      this.startTunnel(port).catch((err) => this.onTunnelStartError(port, err as Error));
    }, TUNNEL_SETUP_RETRY_MS);
    this.tunnelRetryTimer.unref?.();
  }

  async restartTunnel() {
    if (!this.hostServer) throw new Error("not hosting");
    await this.tunnel?.stop();
    this.tunnel = null;
    await this.startTunnel(this.hostServer.port);
    return this.tunnelInfo();
  }

  tunnelInfo() {
    return {
      mode: this.project?.network.mode ?? null,
      state: this.tunnel?.state ?? (this.hostServer ? "not_used" : "none"),
      httpsUrl: this.tunnel?.url ?? null,
      wssUrl: this.publicUrl,
      lastError: this.tunnel?.lastError ?? null,
      startedAt: this.tunnel?.startedAt ?? null,
      lastHealthyAt: this.tunnel?.lastHealthyAt ?? null,
      recycles: this.tunnel?.recycles ?? 0,
      lastRecycleReason: this.tunnel?.lastRecycleReason ?? null,
      p2p: this.p2pHost?.status() ?? this.p2pForwarder?.status() ?? null,
    };
  }

  createInvite(opts: { role?: "developer" | "viewer"; ttlMinutes?: number; maxUses?: number } = {}): { code: string; inviteId: string; expiresAt: string } {
    if (!this.hostStore || !this.project) throw new Error("only the host can create invites");
    if (!this.publicUrl) throw new Error("no public address yet (tunnel not running)");
    const inv = this.hostStore.createInvite(opts.role ?? "developer", (opts.ttlMinutes ?? 60) * 60, opts.maxUses ?? 1, this.publicUrl);
    const p = this.hostStore.project();
    const code = encodeInvite({ v: 1, url: this.publicUrl, projectId: p.id, projectName: p.name, inviteId: inv.inviteId, secret: inv.secret, expiresAt: inv.expiresAt, hostKey: p.hostPublicKey, p2p: this.p2pHost?.info(), urlTs: this.p2pHost?.addressSince(this.publicUrl) });
    return { code, inviteId: inv.inviteId, expiresAt: inv.expiresAt };
  }

  addressCode(): string {
    if (!this.hostStore || !this.publicUrl) throw new Error("not hosting or no public address");
    const p = this.hostStore.project();
    return encodeAddress({ v: 1, url: this.publicUrl, projectId: p.id, hostKey: p.hostPublicKey, p2p: this.p2pHost?.info(), urlTs: this.p2pHost?.addressSince(this.publicUrl) });
  }

  inspectInvite(code: string) {
    const d = decodeInvite(code);
    return { projectId: d.projectId, projectName: d.projectName, url: d.url, expiresAt: d.expiresAt, expired: Date.parse(d.expiresAt) < Date.now(), hostFingerprint: keyFingerprint(d.hostKey) };
  }

  async joinProject(opts: { inviteCode: string; root: string; requireReview?: boolean }): Promise<ProjectConfig> {
    const d = decodeInvite(opts.inviteCode);
    if (Date.parse(d.expiresAt) < Date.now()) throw new Error("invite expired; ask the host for a new one");
    await this.stopSession();
    const root = canonicalRoot(opts.root);
    fs.mkdirSync(root, { recursive: true });
    const cfg: ProjectConfig = {
      projectId: d.projectId, name: d.projectName, root, mode: "client", network: { mode: "manual", bindAddress: "127.0.0.1", port: 0, publicUrl: null },
      url: d.url, urlTs: d.urlTs ?? 0, p2p: d.p2p ?? null, hostKey: d.hostKey, clientId: null, linkedPlaceId: null, overlapConfirmed: false, createdAt: new Date().toISOString(), lastOpenedAt: new Date().toISOString(),
    };
    const prev = this.listProjects().find((p) => p.projectId === d.projectId);
    if (prev) {
      cfg.linkedPlaceId = prev.linkedPlaceId;
      cfg.overlapConfirmed = prev.overlapConfirmed;
      cfg.createdAt = prev.createdAt;
    }
    this.saveProject(cfg);
    this.project = cfg;
    const urls = await this.clientAddresses(cfg);
    await this.startEngine(cfg, urls[0] ?? d.url, { inviteId: d.inviteId, inviteSecret: d.secret }, opts.requireReview ?? true, urls);
    this.startAutoAddress();
    await this.startLocalApi();
    this.saveSettings({ lastProjectId: cfg.projectId });
    this.writeInstanceFile();
    this.emit("session", this.sessionInfo());
    return cfg;
  }

  async openProject(projectId: string): Promise<ProjectConfig> {
    const p = this.listProjects().find((x) => x.projectId === projectId);
    if (!p) throw new Error("unknown project");
    if (p.mode === "host") return this.hostProject({ root: p.root, projectId: p.projectId });
    await this.stopSession();
    const token = this.secrets.get(`client-token:${p.projectId}`);
    if (!token || !p.clientId) throw new Error("no stored credentials for this project; join again with a new invite");
    p.lastOpenedAt = new Date().toISOString();
    this.saveProject(p);
    this.project = p;
    const urls = await this.clientAddresses(p);
    await this.startEngine(p, urls[0] ?? p.url!, { clientId: p.clientId, token }, true, urls);
    this.startAutoAddress();
    await this.startLocalApi();
    this.saveSettings({ lastProjectId: p.projectId });
    this.writeInstanceFile();
    this.emit("session", this.sessionInfo());
    return p;
  }

  async restoreLastSession(): Promise<boolean> {
    if (!this.settings.autoRestore || !this.settings.lastProjectId) return false;
    try {
      await this.openProject(this.settings.lastProjectId);
      return true;
    } catch (e) {
      this.log.warn("could not restore last session", { err: (e as Error).message });
      return false;
    }
  }

  async updateHostAddress(codeOrUrl: string): Promise<string> {
    if (!this.project || this.project.mode !== "client" || !this.engine) throw new Error("no active client project");
    let url: string;
    let urlTs = Date.now();
    let p2p: P2PInfo | null = this.project.p2p ?? null;
    if (codeOrUrl.startsWith("nexusaddr1.")) {
      const a = decodeAddress(codeOrUrl);
      if (a.projectId !== this.project.projectId) throw new Error("address code is for a different project");
      if (a.hostKey !== this.project.hostKey) throw new Error("address code has a different host identity; ask the host for a new invite");
      url = a.url;
      urlTs = a.urlTs ?? 0;
      if (a.p2p) p2p = a.p2p;
    } else {
      const u = new URL(codeOrUrl.trim());
      if (u.protocol === "https:" || u.protocol === "http:") url = httpsToWss(u.toString());
      else if (u.protocol === "wss:" || u.protocol === "ws:") url = u.toString();
      else throw new Error("address must be ws://, wss:// or https://");
    }
    const p2pChanged = !!p2p && (p2p.key !== this.project.p2p?.key || p2p.secret !== this.project.p2p?.secret || !this.p2pForwarder);
    this.updateProject({ url, urlTs, p2p });
    if (p2pChanged) {
      const urls = await this.clientAddresses(this.project);
      this.engine?.conn.setUrls(urls);
      this.startAutoAddress();
    } else this.engine.conn.setUrls(this.p2pForwarder ? [this.p2pForwarder.localUrl, url] : [url]);
    this.log.info("host address updated", { p2p: !!p2p });
    return url;
  }

  private async startEngine(cfg: ProjectConfig, url: string, creds: { clientId?: string; token?: string; inviteId?: string; inviteSecret?: string }, requireReview: boolean, addresses?: string[]) {
    const clientDir = path.join(this.projectDir(cfg.projectId), "client");
    this.engine = new SyncEngine({
      root: cfg.root, dataDir: clientDir, url, log: this.logger.child("sync"), requireJoinReview: requireReview,
      rules: new SyncRules(cfg.root, { allowExtensions: this.settings.allowExtensions }),
      maxFileBytes: this.settings.maxFileMb * 1024 * 1024,
      creds: { projectId: cfg.projectId, hostKey: cfg.hostKey, deviceId: this.settings.deviceId, displayName: this.settings.displayName, ...creds },
    });
    this.engine.on("credentials", (c: { clientId: string; token: string }) => {
      this.secrets.set(`client-token:${cfg.projectId}`, c.token);
      this.updateProject({ clientId: c.clientId });
    });
    for (const ev of ["status", "activity", "conflict", "conflictResolved", "locks", "tasks", "presence", "lease", "message", "guard", "joinPlan", "hostConflicts", "blocked"]) {
      this.engine.on(ev, (x) => this.emit(`engine:${ev}`, x));
    }
    this.engine.on("conflict", (c) => this.emit("notify", { kind: "conflict", title: "Conflict", body: c?.path ?? "" }));
    this.engine.on("guard", (g) => this.emit("notify", { kind: "guard", title: "Mass delete held back", body: `${g.deletes.length} deletions wait for confirmation` }));
    this.engine.conn.on("state", (s: string) => {
      if (s === "reconnecting" || s === "host_unavailable") this.emit("notify", { kind: "hostDown", title: "Host unreachable", body: "Working offline; changes are queued locally." });
    });
    this.bridge = new StudioBridge(this.engine, path.join(this.projectDir(cfg.projectId), "studio"), this.logger.child("studio"), {
      linkedPlaceId: () => this.project?.linkedPlaceId ?? null,
      setLinkedPlaceId: (id) => {
        this.updateProject({ linkedPlaceId: id });
        this.hostStore?.setPlace(id, null);
      },
      overlapConfirmed: () => this.project?.overlapConfirmed ?? false,
      autoApprovePairing: this.settings.autoApproveStudioPairing,
    });
    this.bridge.on("status", (s) => this.emit("studio", s));
    this.bridge.on("pairRequest", (r) => this.emit("notify", { kind: "studio", title: "Roblox Studio wants to connect", body: `${r.placeName} (${r.placeId})` }));
    if (addresses && addresses.length > 1) this.engine.conn.setUrls(addresses);
    await this.engine.start();
  }

  private async startLocalApi() {
    if (!this.localApi) {
      this.localApi = new LocalApi({ port: this.settings.localApiPort, agentToken: this.agentToken, adminToken: this.adminToken }, (m, p, s) => this.control(m, p, s), this.logger.child("local-api"));
      try {
        await this.localApi.start();
      } catch (e) {
        this.log.error("local API port busy; Studio plugin and MCP unavailable", { port: this.settings.localApiPort, err: (e as Error).message });
        this.localApi = null;
        return;
      }
    }
    this.localApi.bridge = this.bridge;
  }

  private writeInstanceFile() {
    const dir = path.join(this.dataDir, "instances");
    fs.mkdirSync(dir, { recursive: true });
    for (const f of fs.readdirSync(dir)) {
      const pid = Number(f.split(".")[0]);
      if (pid && pid !== process.pid && !processAlive(pid)) fs.rmSync(path.join(dir, f), { force: true });
    }
    this.instanceFile = path.join(dir, `${process.pid}.json`);
    fs.writeFileSync(this.instanceFile, JSON.stringify({ pid: process.pid, port: this.localApi?.port ?? null, projectId: this.project?.projectId, projectName: this.project?.name, root: this.project?.root, agentToken: this.agentToken, startedAt: new Date().toISOString() }, null, 2));
    fs.writeFileSync(path.join(dir, `${process.pid}.admin.json`), JSON.stringify({ pid: process.pid, port: this.localApi?.port ?? null, adminToken: this.adminToken }, null, 2));
  }

  async stopSession() {
    if (this.snapshotTimer) clearInterval(this.snapshotTimer);
    this.snapshotTimer = null;
    this.bridge?.dispose();
    if (this.localApi) this.localApi.bridge = null;
    this.bridge = null;
    if (this.engine) await this.engine.stop();
    this.engine = null;
    await this.stopP2PClient();
    if (this.p2pHost) await this.p2pHost.stop().catch(() => undefined);
    this.p2pHost = null;
    if (this.tunnelRetryTimer) clearTimeout(this.tunnelRetryTimer);
    this.tunnelRetryTimer = null;
    if (this.tunnel) await this.tunnel.stop();
    this.tunnel = null;
    if (this.hostServer) await this.hostServer.stop();
    this.hostServer = null;
    this.hostStore?.close();
    this.hostStore = null;
    this.publicUrl = null;
    this.project = null;
    this.emit("session", null);
  }

  async shutdown() {
    await this.stopSession();
    await this.localApi?.stop();
    this.localApi = null;
    if (this.instanceFile) {
      fs.rmSync(this.instanceFile, { force: true });
      fs.rmSync(this.instanceFile.replace(/\.json$/, ".admin.json"), { force: true });
    }
    await this.logger.close();
  }

  private autoSnapshot() {
    if (!this.hostStore) return;
    const last = this.hostStore.snapshots()[0];
    if (last && last.revision === this.hostStore.headRevision()) return;
    this.hostStore.createSnapshot("automatic", "host");
  }

  sessionInfo() {
    if (!this.project) return null;
    return { project: this.project, isHost: !!this.hostServer, publicUrl: this.publicUrl, localApiPort: this.localApi?.port ?? null };
  }

  status() {
    const e = this.engine;
    const hs = this.hostStore;
    return {
      app: { version: APP_VERSION, dataDir: this.dataDir, pid: process.pid, memoryMb: Math.round(process.memoryUsage().rss / 1048576), displayName: this.settings.displayName },
      session: this.sessionInfo(),
      sync: e?.status() ?? null,
      tunnel: this.tunnelInfo(),
      host: hs ? { headRevision: hs.headRevision(), files: hs.fileCount(), connections: this.hostServer?.connectionCount() ?? 0, lastSnapshotAt: hs.lastSnapshotAt(), blobs: hs.blobs.stats() } : null,
      developers: hs && this.hostServer ? this.hostServer.presence() : e?.developers ?? [],
      locks: e?.locks ?? [],
      tasks: (e?.tasks ?? []).filter((t) => t.status !== "done"),
      conflicts: e?.openConflicts().length ?? 0,
      hostConflicts: e?.hostConflicts.length ?? 0,
      lease: e?.lease ?? null,
      studio: this.bridge?.status() ?? null,
      mcp: { lastCallAt: this.lastMcpCallAt, localApiPort: this.localApi?.port ?? null },
      lastBackup: e?.listBackups()[0]?.meta ?? null,
      restoreRequests: this.restoreRequests,
    };
  }

  async fileList(): Promise<Array<{ path: string; kind: string; hash: string | null; revision: number; state: string; lockedBy: string | null }>> {
    const e = this.requireEngine();
    const remote = e.store.allRemote();
    const local = new Map(e.store.allShadow().map((s) => [pathKey(s.path), s]));
    const pending = new Set(e.localPending().map(pathKey));
    const conflicts = new Set(e.openConflicts().map((c) => pathKey(c.path)));
    const out = remote.map((r) => {
      const s = local.get(pathKey(r.path));
      const lock = e.locks.find((l) => (l.scope === "file" && pathKey(l.path) === pathKey(r.path)) || (l.scope === "dir" && isUnder(r.path, l.path)));
      const state = conflicts.has(pathKey(r.path)) ? "conflict" : pending.has(pathKey(r.path)) ? "local_pending" : s?.hash === r.hash ? "synced" : "remote_pending";
      return { path: r.path, kind: r.kind, hash: r.hash, revision: r.revision, state, lockedBy: lock ? `${lock.ownerName} (${lock.ownerLabel})` : null };
    });
    for (const s of local.values()) if (!remote.find((r) => pathKey(r.path) === pathKey(s.path))) out.push({ path: s.path, kind: s.kind, hash: s.hash, revision: s.revision, state: "local_only", lockedBy: null });
    return out.sort((a, b) => a.path.localeCompare(b.path));
  }

  private requireEngine(): SyncEngine {
    if (!this.engine) throw new Error("no active project session");
    return this.engine;
  }

  async restoreFile(rel: string, revision: number): Promise<{ path: string; revision: number }> {
    const e = this.requireEngine();
    const norm = normalizeRelPath(rel);
    const hist = await e.history({ path: norm, limit: 500 });
    const op = hist.find((o) => o.revision === revision);
    if (!op || !op.hash) throw new Error(`no content of ${norm} at revision ${revision}`);
    const content = await e.fetchContent(op.hash);
    if (!content) throw new Error("content not available");
    await e.backupLocal("before-restore");
    const target = op.newPath && pathKey(op.newPath) === pathKey(norm) ? op.newPath : norm;
    const disk = await readDisk(e.root, target);
    await atomicWrite(e.root, target, content, disk.kind === "file" ? disk.hash : null);
    e.markDirty(target);
    e.activity("restore.file", target, revision, "local", {});
    return { path: target, revision };
  }

  previewRestore(snapshotId: string) {
    if (!this.hostStore) throw new Error("project restore runs on the host");
    const target = this.hostStore.snapshotEntries(snapshotId).filter((x) => x.kind === "file");
    const current = this.hostStore.entries().filter((x) => x.kind === "file");
    const cur = new Map(current.map((c) => [pathKey(c.path), c]));
    const tgt = new Map(target.map((c) => [pathKey(c.path), c]));
    const restore = target.filter((t) => cur.get(pathKey(t.path))?.hash !== t.hash).map((t) => ({ path: t.path, action: cur.has(pathKey(t.path)) ? "modify" : "create" }));
    const remove = current.filter((c) => !tgt.has(pathKey(c.path))).map((c) => ({ path: c.path, action: "delete" }));
    return { snapshotId, changes: [...restore, ...remove] };
  }

  executeRestore(snapshotId: string) {
    if (!this.hostStore || !this.hostServer || !this.project?.clientId) throw new Error("project restore runs on the host");
    const plan = this.previewRestore(snapshotId);
    const safety = this.hostStore.createSnapshot(`before restore of ${snapshotId}`, "host");
    const target = new Map(this.hostStore.snapshotEntries(snapshotId).map((x) => [pathKey(x.path), x]));
    let applied = 0;
    const failed: string[] = [];
    for (const ch of plan.changes) {
      const cur = this.hostStore.entry(ch.path);
      const t = target.get(pathKey(ch.path));
      let op: ProposedOp;
      if (ch.action === "delete") {
        op = { operationId: randomId("op_"), kind: "FILE_DELETE", path: cur!.path, baseRevision: cur!.revision, baseHash: cur!.hash, contentHash: null, origin: "restore", timestamp: new Date().toISOString() };
      } else {
        const body = this.hostStore.blobs.getVerified(t!.hash!);
        if (!body) {
          failed.push(ch.path);
          continue;
        }
        op = { operationId: randomId("op_"), kind: cur ? "FILE_MODIFY" : "FILE_CREATE", path: cur?.path ?? t!.path, baseRevision: cur?.revision ?? 0, baseHash: cur?.hash ?? null, contentHash: t!.hash, content: body.toString("base64"), origin: "restore", timestamp: new Date().toISOString() };
      }
      const r = this.hostServer.handleProposal(null, op, undefined, this.project.clientId);
      if (r.status === "committed" || r.status === "idempotent") applied++;
      else failed.push(`${ch.path}: ${r.status === "rejected" ? r.code : ""}`);
    }
    this.hostStore.audit("snapshot.restore", this.project.clientId, { snapshotId, applied, failed: failed.length, safetySnapshot: safety.snapshotId });
    return { applied, failed, safetySnapshot: safety.snapshotId };
  }

  exportSnapshot(snapshotId: string, dest: string) {
    if (!this.hostStore) throw new Error("snapshot export runs on the host");
    const entries = this.hostStore.snapshotEntries(snapshotId);
    const files: Record<string, string> = {};
    for (const e of entries) if (e.kind === "file" && e.hash) files[e.path] = this.hostStore.blobs.getVerified(e.hash)?.toString("base64") ?? "";
    const p = this.hostStore.project();
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, JSON.stringify({ format: "rojo-nexus-snapshot-export-1", projectId: p.id, projectName: p.name, snapshotId, entries, files, exportedAt: new Date().toISOString() }));
    return dest;
  }

  importSnapshot(file: string) {
    if (!this.hostStore) throw new Error("snapshot import runs on the host");
    const j = JSON.parse(fs.readFileSync(file, "utf8")) as { format: string; entries: Array<{ path: string; kind: "file" | "dir"; hash: string | null; size: number; revision: number }>; files: Record<string, string> };
    if (j.format !== "rojo-nexus-snapshot-export-1") throw new Error("not a Rojo Nexus snapshot export");
    for (const e of j.entries) {
      normalizeRelPath(e.path);
      if (e.kind === "file" && e.hash) this.hostStore.blobs.put(Buffer.from(j.files[e.path] ?? "", "base64"), e.hash);
    }
    const manifest = Buffer.from(JSON.stringify({ format: "rojo-nexus-snapshot-1", projectId: this.hostStore.project().id, revision: this.hostStore.headRevision(), entries: j.entries }));
    const mh = this.hostStore.blobs.put(manifest);
    const id = randomId("snp_");
    this.hostStore.db.run("INSERT INTO snapshots (id, revision, label, manifest_hash, file_count, created_at, created_by) VALUES (?,?,?,?,?,?,?)", id, this.hostStore.headRevision(), `imported ${path.basename(file)}`, mh, j.entries.filter((e) => e.kind === "file").length, new Date().toISOString(), "import");
    return { snapshotId: id };
  }

  async connectivityTest() {
    const results: Array<{ check: string; ok: boolean; detail: string; fix?: string }> = [];
    const e = this.engine;
    results.push({ check: "project folder", ok: !!this.project && fs.existsSync(this.project.root), detail: this.project?.root ?? "no project", fix: "Choose an existing project folder" });
    if (this.project) {
      try {
        const probe = path.join(this.project.root, `.nexus-tmp-probe-${process.pid}`);
        fs.writeFileSync(probe, "x");
        fs.rmSync(probe);
        results.push({ check: "folder writable", ok: true, detail: "write test ok" });
      } catch (err) {
        results.push({ check: "folder writable", ok: false, detail: (err as Error).message, fix: "Check folder permissions or antivirus controlled-folder access" });
      }
    }
    if (this.hostServer) {
      const ok = await fetchJson(`http://127.0.0.1:${this.hostServer.port}/health`).then((j) => (j as { service?: string })?.service === "rojo-nexus").catch(() => false);
      results.push({ check: "local host gateway", ok, detail: `127.0.0.1:${this.hostServer.port}`, fix: "Restart the session; check that no other program uses the port" });
      if (this.tunnel?.url) {
        const ok2 = await probeHealth(this.tunnel.url);
        results.push({ check: "cloudflare tunnel", ok: ok2, detail: this.tunnel.url, fix: "Restart the tunnel (Network page); quick tunnels have no uptime guarantee" });
      } else if (this.project?.network.mode === "quick") results.push({ check: "cloudflare tunnel", ok: false, detail: this.tunnel?.lastError ?? "not running", fix: "Restart the tunnel; check internet access and that cloudflared is not blocked by a firewall" });
      if (this.p2pHost) {
        const s = this.p2pHost.status();
        results.push({ check: "p2p direct route", ok: s.state === "listening", detail: `${s.state}, ${s.connections} peer(s)${s.lastPublishAt ? `, address record ${s.lastPublishAt}` : ""}${s.lastError ? `: ${s.lastError}` : ""}`, fix: "Check internet access; UDP must not be blocked by a firewall" });
      }
    }
    if (this.p2pForwarder) {
      const s = this.p2pForwarder.status();
      results.push({ check: "p2p direct route", ok: s.state === "connected" || !!s.lastConnectedAt, detail: `${s.state}${s.lastConnectedAt ? `, last connected ${s.lastConnectedAt}` : ""}${s.lastError ? `: ${s.lastError}` : ""}`, fix: "Direct connection not possible on this network; the Cloudflare address is used instead" });
    }
    results.push({ check: "websocket + authentication", ok: e?.conn.state === "connected", detail: e ? `${e.conn.state}${e.conn.lastError ? ": " + e.conn.lastError : ""}` : "no session", fix: e?.conn.state === "auth_failed" ? "Ask the host for a new invite" : "Check the host address (Network page) and that the host is online" });
    results.push({ check: "project access", ok: !!e && e.status().caughtUp, detail: e ? `revision ${e.status().lastRevision}/${e.status().headRevision}` : "-" });
    const st = this.bridge?.status();
    results.push({ check: "roblox studio plugin", ok: !!st?.connected, detail: st ? st.state : "no session", fix: "Install the plugin (Roblox Studio page), open the linked place and press Connect in the Nexus widget" });
    results.push({ check: "local API (plugin + MCP)", ok: !!this.localApi, detail: this.localApi ? `127.0.0.1:${this.localApi.port}` : "not running", fix: `Port ${this.settings.localApiPort} is busy; close the other program or change localApiPort in settings` });
    results.push({ check: "claude MCP", ok: !!this.lastMcpCallAt, detail: this.lastMcpCallAt ? `last call ${this.lastMcpCallAt}` : "no MCP call yet", fix: "Run Claude Code in the project folder; check /mcp shows rojo-nexus" });
    const cf = findCloudflared(this.dataDir, this.settings.cloudflaredPath);
    results.push({ check: "cloudflared binary", ok: !!cf, detail: cf ? `${cf} ${cloudflaredVersion(cf) ?? ""}` : "not found (downloaded on first host start)" });
    return results;
  }

  exportDiagnostics(): string {
    const ts = new Date().toISOString().replace(/[:.]/g, "-");
    const dir = path.join(this.dataDir, "diagnostics", ts);
    fs.mkdirSync(dir, { recursive: true });
    const st = this.status();
    fs.writeFileSync(path.join(dir, "status.json"), JSON.stringify(st, (k, v) => (/token|secret/i.test(k) ? "[REDACTED]" : v), 2));
    fs.writeFileSync(path.join(dir, "settings.json"), JSON.stringify({ ...this.settings, deviceId: "[REDACTED]" }, null, 2));
    const logDir = path.join(this.dataDir, "logs");
    for (const f of fs.existsSync(logDir) ? fs.readdirSync(logDir) : []) {
      fs.copyFileSync(path.join(logDir, f), path.join(dir, f));
    }
    if (this.tunnel) fs.writeFileSync(path.join(dir, "cloudflared.log"), this.tunnel.logs().join("\n"));
    const zip = dir + ".zip";
    try {
      execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", `Compress-Archive -LiteralPath $env:NX_SRC -DestinationPath $env:NX_DST -Force`], { env: { ...process.env, NX_SRC: dir, NX_DST: zip }, windowsHide: true });
      return zip;
    } catch {
      return dir;
    }
  }

  async control(method: string, params: Record<string, unknown>, scope: ControlScope): Promise<unknown> {
    if (scope === "agent") this.lastMcpCallAt = new Date().toISOString();
    const str = (k: string) => {
      const v = params[k];
      if (typeof v !== "string" || !v) throw new Error(`parameter ${k} required`);
      return v;
    };
    const optStr = (k: string) => (typeof params[k] === "string" ? (params[k] as string) : undefined);
    const num = (k: string, d?: number) => {
      const v = params[k];
      if (typeof v === "number") return v;
      if (d !== undefined) return d;
      throw new Error(`parameter ${k} required`);
    };
    const admin = () => {
      if (scope !== "admin") throw new Error(`${method} needs admin rights (desktop app or CLI); agents can use the request_* variant`);
    };
    const e = () => this.requireEngine();
    const label = () => optStr("agent") ?? optStr("label") ?? "agent";
    switch (method) {
      case "status":
        return this.status();
      case "project.manifest": {
        const files = await this.fileList();
        const mapping = this.bridge?.getMapping() ?? loadMapping(e().root);
        const { instances } = desiredInstances(mapping, files.filter((f) => f.kind === "file").map((f) => f.path), files.filter((f) => f.kind === "dir").map((f) => f.path));
        return { project: this.project, files, mapping, scripts: instances.filter((i) => i.className !== "Folder").map((i) => ({ file: i.file, instance: i.instancePath.join("."), className: i.className })) };
      }
      case "developers":
        return this.status().developers;
      case "agents":
        return { local: [...this.agentStatus.values()], remote: (this.status().developers as Array<{ displayName: string; agent: unknown }>).filter((d) => d.agent).map((d) => ({ developer: d.displayName, agent: d.agent })) };
      case "agent.setStatus": {
        const a = { name: label(), status: str("status"), updatedAt: new Date().toISOString() };
        this.agentStatus.set(a.name, a);
        if (this.engine) {
          this.engine.agentPresence = a;
          this.engine.sendPresence();
        }
        return a;
      }
      case "revision":
        return { lastRevision: e().store.lastRevision(), headRevision: e().headRevision };
      case "history":
        return e().history({ path: optStr("path") ? normalizeRelPath(optStr("path")!) : undefined, limit: Math.min(num("limit", 50), 500) });
      case "changedFiles": {
        const since = num("sinceRevision", Math.max(0, e().store.lastRevision() - 50));
        const ops = await e().history({ limit: 500 });
        const files = new Map<string, { path: string; lastRevision: number; by: string; kind: string }>();
        for (const o of ops) if (o.revision > since) {
          const p = o.newPath ?? o.path;
          if (!files.has(p)) files.set(p, { path: p, lastRevision: o.revision, by: o.clientName, kind: o.kind });
        }
        return { sinceRevision: since, files: [...files.values()], localPending: e().localPending() };
      }
      case "syncStatus":
        return { ...e().status(), localPending: e().localPending(), blocked: e().store.allBlocked() };
      case "studio.status":
        return this.bridge?.status() ?? null;
      case "tasks.list":
        return e().tasks;
      case "tasks.create":
        return e().createTask({ title: str("title"), description: optStr("description") ?? "", feature: optStr("feature") ?? "", files: (params.files as string[]) ?? [], dependsOn: (params.dependsOn as string[]) ?? [], createdBy: label() });
      case "tasks.claim":
        return e().updateTask({ taskId: str("taskId"), claim: true, ownerLabel: label(), status: "in_progress" });
      case "tasks.update":
        return e().updateTask({ taskId: str("taskId"), status: params.status as never, notes: optStr("notes"), files: params.files as string[] | undefined, title: optStr("title"), description: optStr("description") });
      case "tasks.complete":
        return e().updateTask({ taskId: str("taskId"), status: "done", notes: optStr("notes") });
      case "tasks.release":
        return e().updateTask({ taskId: str("taskId"), status: "released" });
      case "tasks.dependencies": {
        const t = e().tasks.find((x) => x.taskId === str("taskId"));
        if (!t) throw new Error("unknown task");
        return { task: t, dependsOn: e().tasks.filter((x) => t.dependsOn.includes(x.taskId)), blocks: e().tasks.filter((x) => x.dependsOn.includes(t.taskId)) };
      }
      case "messages.send":
        return e().sendMessage(label(), optStr("to") ?? null, str("body"));
      case "messages.list": {
        const to = optStr("for");
        return e().messages.filter((m) => !to || m.toLabel === null || m.toLabel === to);
      }
      case "locks.request":
        return e().requestLock(str("path"), params.scope === "dir" ? "dir" : "file", num("ttlSeconds", 1800), label(), optStr("taskId") ?? null);
      case "locks.renew":
        return e().requestLock(str("path"), params.scope === "dir" ? "dir" : "file", num("ttlSeconds", 1800), label(), null, str("lockId"));
      case "locks.release":
        return e().releaseLock(str("lockId"));
      case "locks.list":
        return e().locks;
      case "file.availability": {
        const p = normalizeRelPath(str("path"));
        const me = e().myClientId();
        const lock = e().locks.find((l) => l.ownerClientId !== me && ((l.scope === "file" && pathKey(l.path) === pathKey(p)) || (l.scope === "dir" && isUnder(p, l.path))));
        const conflict = e().openConflicts().find((c) => pathKey(c.path) === pathKey(p));
        const task = e().tasks.find((t) => t.status !== "done" && t.ownerClientId !== me && t.files.some((f) => isUnder(p, f)));
        const recent = (await e().history({ path: p, limit: 3 })).filter((o) => o.clientId !== me && Date.now() - Date.parse(o.hostTime) < 15 * 60_000);
        return { path: p, available: !lock && !conflict, lockedBy: lock ?? null, conflict: conflict ?? null, claimedByTask: task ?? null, recentlyChangedByOthers: recent };
      }
      case "file.revision": {
        const p = normalizeRelPath(str("path"));
        return { path: p, remote: e().store.remote(p), local: e().store.shadow(p) };
      }
      case "file.history":
        return e().history({ path: normalizeRelPath(str("path")), limit: Math.min(num("limit", 20), 200) });
      case "conflicts.list":
        return { local: e().openConflicts(), project: e().hostConflicts, studio: this.bridge?.status().conflicts ?? [] };
      case "conflicts.details": {
        const d = e().conflictDetails(str("conflictId"));
        if (!d) throw new Error("unknown conflict (only conflicts of this client have local details)");
        return { ...d, diffLocalRemote: d.local !== null && d.remote !== null ? lineDiff(d.remote, d.local).filter((x) => x.op !== " ").slice(0, 400) : null };
      }
      case "conflicts.propose": {
        const id = str("conflictId");
        const content = str("content");
        const dir = path.join(this.projectDir(this.project!.projectId), "conflict-proposals");
        fs.mkdirSync(dir, { recursive: true });
        const f = path.join(dir, `${id}.${Date.now()}.proposal`);
        fs.writeFileSync(f, content);
        e().activity("conflict.proposal", null, null, label(), { conflictId: id, file: f });
        return { stored: f, note: "A human resolves with this proposal in the Conflicts page, or an agent calls resolve_conflict." };
      }
      case "conflicts.resolve": {
        const choice = str("choice") as "local" | "remote" | "manual";
        if (!["local", "remote", "manual"].includes(choice)) throw new Error("choice must be local, remote or manual");
        await e().resolveConflict(str("conflictId"), choice, optStr("content"));
        return { resolved: true };
      }
      case "verify": {
        const dirty = await e().scanDirty();
        const remote = e().store.allRemote().filter((x) => x.kind === "file");
        const mismatched = remote.filter((r) => e().store.shadow(r.path)?.hash !== r.hash).map((r) => r.path);
        return { consistent: dirty.length === 0 && mismatched.length === 0 && e().status().caughtUp, localChangesNotYetSynced: dirty, remoteChangesNotApplied: mismatched, revision: e().store.lastRevision(), headRevision: e().headRevision, studio: this.bridge ? { state: this.bridge.status().state, appliedRevision: this.bridge.appliedRevision } : null };
      }
      case "studio.manifest": {
        if (this.bridge?.manifest) return { source: "local-studio", manifest: this.bridge.manifest };
        return { source: "host", ...(await e().getManifest()) };
      }
      case "studio.mapping": {
        const files = e().store.allRemote();
        const mapping = this.bridge?.getMapping() ?? loadMapping(e().root);
        const r = desiredInstances(mapping, files.filter((f) => f.kind === "file").map((f) => f.path), files.filter((f) => f.kind === "dir").map((f) => f.path));
        return { mapping, scripts: r.instances.map((i) => ({ instance: i.instancePath.join("."), className: i.className, file: i.file })), ambiguous: r.ambiguous };
      }
      case "studio.scriptSource": {
        const p = normalizeRelPath(str("path"));
        const r = e().store.remote(p);
        if (!r?.hash) throw new Error("file not found in the synced project");
        const b = await e().fetchContent(r.hash);
        return { path: p, revision: r.revision, source: b?.toString("utf8") ?? null };
      }
      case "studio.pending":
        return this.bridge ? { pendingCommands: this.bridge.status().pendingCommands, appliedRevision: this.bridge.appliedRevision, headRevision: e().store.lastRevision(), conflicts: this.bridge.status().conflicts } : null;
      case "studio.operation": {
        if (!this.bridge) throw new Error("no studio bridge");
        const p = params.path;
        if (!Array.isArray(p)) throw new Error("path must be an array of instance names");
        return { queued: this.bridge.queueOperation({ path: p as string[], className: str("className") }) };
      }
      case "snapshots.create":
        return e().createSnapshot(optStr("label") ?? `by ${label()}`);
      case "snapshots.list":
        return e().listSnapshots();
      case "restore.preview": {
        if (optStr("snapshotId")) return this.previewRestore(str("snapshotId"));
        const p = normalizeRelPath(str("path"));
        const rev = num("revision");
        const hist = await e().history({ path: p, limit: 500 });
        const op = hist.find((o) => o.revision === rev);
        if (!op?.hash) throw new Error("no content at that revision");
        const old = (await e().fetchContent(op.hash))?.toString("utf8") ?? "";
        const cur = (await readDisk(e().root, p).catch(() => null))?.content?.toString("utf8") ?? "";
        return { path: p, revision: rev, diff: lineDiff(cur, old).filter((x) => x.op !== " ").slice(0, 400) };
      }
      case "restore.request": {
        const r: RestoreRequest = { requestId: randomId("rst_"), kind: optStr("snapshotId") ? "snapshot" : "file", path: optStr("path"), revision: typeof params.revision === "number" ? params.revision : undefined, snapshotId: optStr("snapshotId"), requestedBy: label(), createdAt: new Date().toISOString() };
        this.restoreRequests.push(r);
        this.emit("notify", { kind: "restore", title: "Restore requested", body: `${r.requestedBy}: ${r.path ?? r.snapshotId}` });
        return { ...r, note: "Waiting for approval in the desktop app (Backups page) or CLI: nexus restore approve <requestId>" };
      }
      case "restore.approve": {
        admin();
        const id = str("requestId");
        const r = this.restoreRequests.find((x) => x.requestId === id);
        if (!r) throw new Error("unknown restore request");
        this.restoreRequests = this.restoreRequests.filter((x) => x !== r);
        if (r.kind === "file") return this.restoreFile(r.path!, r.revision!);
        return this.executeRestore(r.snapshotId!);
      }
      case "restore.file":
        admin();
        return this.restoreFile(str("path"), num("revision"));
      case "restore.snapshot":
        admin();
        return this.executeRestore(str("snapshotId"));
      case "invites.create":
        admin();
        return this.createInvite({ role: (optStr("role") as "developer" | "viewer") ?? "developer", ttlMinutes: num("ttlMinutes", 60), maxUses: num("maxUses", 1) });
      case "invites.list":
        admin();
        return this.hostStore?.listInvites() ?? [];
      case "invites.revoke":
        admin();
        this.hostStore?.revokeInvite(str("inviteId"));
        return { revoked: true };
      case "clients.kick":
        admin();
        this.hostServer?.kick(str("clientId"));
        return { kicked: true };
      case "locks.override":
        admin();
        this.hostServer?.overrideLock(this.project!.clientId!, str("lockId"));
        return { released: true };
      case "lease.revoke":
        admin();
        this.hostServer?.revokeLease(this.project!.clientId!);
        return { revoked: true };
      case "studio.pairs":
        admin();
        return this.bridge?.pendingPairRequests() ?? [];
      case "studio.approvePair":
        admin();
        return { approved: this.bridge?.approvePair(str("pairId")) ?? false };
      case "studio.linkPlace":
        admin();
        this.bridge?.linkPlace(num("placeId"));
        return { linked: num("placeId") };
      case "studio.confirmOverlap":
        admin();
        this.updateProject({ overlapConfirmed: params.confirmed !== false });
        this.bridge?.scheduleReconcile();
        return { overlapConfirmed: this.project!.overlapConfirmed };
      case "studio.approveInitial":
        admin();
        this.bridge?.approveInitial();
        return { approved: true };
      case "studio.pause":
        admin();
        this.bridge?.setPaused(params.paused !== false);
        return this.bridge?.status();
      case "studio.resolveConflict":
        admin();
        await this.bridge?.resolveConflict(str("key"), str("choose") as "studio" | "files");
        return { resolved: true };
      case "guard.resolve":
        admin();
        await e().resolveGuard(params.approve === true);
        return { done: true };
      case "join.confirm":
        admin();
        e().confirmJoin(params.accept !== false);
        return { done: true };
      case "sync.pause":
        admin();
        e().pause(params.paused !== false);
        return e().status();
      case "address.update":
        admin();
        return { url: await this.updateHostAddress(str("address")) };
      case "address.code":
        admin();
        return { code: this.addressCode() };
      case "tunnel.restart":
        admin();
        return this.restartTunnel();
      case "connectivity":
        return this.connectivityTest();
      case "join.plan":
        return e().joinPlan;
      case "guard.details":
        return e().guard;
      case "audit.list":
        admin();
        return this.hostStore?.auditLog(num("limit", 200)) ?? [];
      case "studio.denyPair":
        admin();
        this.bridge?.denyPair(str("pairId"));
        return { denied: true };
      case "integrity": {
        const out: Record<string, unknown> = {};
        if (this.engine) out.clientDb = this.engine.store.db.integrityCheck();
        if (this.engine) out.clientCorruptBlobs = this.engine.store.blobs.verifyAll();
        if (this.hostStore) out.hostDb = this.hostStore.db.integrityCheck();
        if (this.hostStore) out.hostCorruptBlobs = this.hostStore.blobs.verifyAll();
        return out;
      }
      case "backups.list":
        return e().listBackups();
      case "diagnostics.export":
        admin();
        return { file: this.exportDiagnostics() };
      case "activity":
        return e().store.activity({ limit: num("limit", 200), kind: optStr("kind"), path: optStr("path"), actor: optStr("actor"), since: optStr("since") });
      case "files.list":
        return this.fileList();
      case "file.read": {
        const p = normalizeRelPath(str("path"));
        const d = await readDisk(e().root, p);
        if (d.kind !== "file") throw new Error("not a file");
        if (d.size > 2 * 1024 * 1024) throw new Error("file too large to read through the API");
        return { path: p, hash: d.hash, content: d.content!.toString("utf8") };
      }
      default:
        throw new Error(`unknown method ${method}`);
    }
  }
}

function lanAddress(): string | null {
  for (const list of Object.values(os.networkInterfaces())) for (const a of list ?? []) if (a.family === "IPv4" && !a.internal) return a.address;
  return null;
}

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function fetchJson(url: string): Promise<unknown> {
  const http = await import("node:http");
  return new Promise((resolve, reject) => {
    http.get(url, { timeout: 5000 }, (res) => {
      let b = "";
      res.on("data", (c) => (b += c));
      res.on("end", () => {
        try {
          resolve(JSON.parse(b));
        } catch (e) {
          reject(e);
        }
      });
    }).on("error", reject);
  });
}

export { sha256 };
