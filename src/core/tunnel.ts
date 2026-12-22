import fs from "node:fs";
import path from "node:path";
import https from "node:https";
import crypto from "node:crypto";
import { EventEmitter } from "node:events";
import { spawn, execFileSync, type ChildProcess } from "node:child_process";
import type { ComponentLogger } from "./log";
import { redact } from "./log";
import { resilientLookup } from "./netdns";

const RELEASE_API = "https://api.github.com/repos/cloudflare/cloudflared/releases/latest";
const ASSET = "cloudflared-windows-amd64.exe";
const URL_RE = /https:\/\/[a-z0-9-]+\.trycloudflare\.com/;

export function cloudflaredCandidates(dataDir: string, configured?: string | null): string[] {
  const out: string[] = [];
  if (configured) out.push(configured);
  if (process.env.NEXUS_CLOUDFLARED) out.push(process.env.NEXUS_CLOUDFLARED);
  out.push(path.join(dataDir, "bin", "cloudflared.exe"));
  for (const dir of (process.env.PATH ?? "").split(path.delimiter)) if (dir) out.push(path.join(dir, "cloudflared.exe"));
  out.push("C:\\Program Files (x86)\\cloudflared\\cloudflared.exe", "C:\\Program Files\\cloudflared\\cloudflared.exe");
  return out;
}

export function findCloudflared(dataDir: string, configured?: string | null): string | null {
  for (const c of cloudflaredCandidates(dataDir, configured)) {
    try {
      if (fs.statSync(c).isFile()) return c;
    } catch {
    }
  }
  return null;
}

export function cloudflaredVersion(exe: string): string | null {
  try {
    return execFileSync(exe, ["--version"], { windowsHide: true, timeout: 15000 }).toString().trim();
  } catch {
    return null;
  }
}

function httpsGet(url: string, headers: Record<string, string> = {}, redirects = 5): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const req = https.get(url, { headers: { "user-agent": "rojo-nexus", ...headers } }, (res) => {
      if (res.statusCode && res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume();
        if (redirects <= 0) return reject(new Error("too many redirects"));
        const next = new URL(res.headers.location, url);
        if (next.protocol !== "https:") return reject(new Error("refusing non-https redirect"));
        return resolve(httpsGet(next.toString(), headers, redirects - 1));
      }
      if (res.statusCode !== 200) {
        res.resume();
        return reject(new Error(`HTTP ${res.statusCode} for ${url}`));
      }
      const chunks: Buffer[] = [];
      let size = 0;
      res.on("data", (c: Buffer) => {
        size += c.length;
        if (size > 200 * 1024 * 1024) req.destroy(new Error("download too large"));
        chunks.push(c);
      });
      res.on("end", () => resolve(Buffer.concat(chunks)));
      res.on("error", reject);
    });
    req.setTimeout(120_000, () => req.destroy(new Error("download timeout")));
    req.on("error", reject);
  });
}

export interface DownloadResult {
  path: string;
  version: string;
  sha256: string;
  checksumVerified: boolean;
  signatureStatus: string;
  signer: string | null;
}

export async function downloadCloudflared(destDir: string, log: ComponentLogger): Promise<DownloadResult> {
  const rel = JSON.parse((await httpsGet(RELEASE_API, { accept: "application/vnd.github+json" })).toString("utf8")) as {
    tag_name: string;
    body: string;
    assets: Array<{ name: string; browser_download_url: string; digest?: string }>;
  };
  const asset = rel.assets.find((a) => a.name === ASSET);
  if (!asset) throw new Error(`release ${rel.tag_name} has no ${ASSET}`);
  const u = new URL(asset.browser_download_url);
  if (u.hostname !== "github.com" || !u.pathname.startsWith("/cloudflare/cloudflared/releases/download/")) throw new Error("unexpected download origin");
  log.info("downloading cloudflared", { version: rel.tag_name });
  const bin = await httpsGet(asset.browser_download_url);
  const sha = crypto.createHash("sha256").update(bin).digest("hex");
  let checksumVerified = false;
  const listed = new RegExp(`${ASSET.replace(/[.-]/g, (m) => "\\" + m)}:\\s*([0-9a-f]{64})`, "i").exec(rel.body ?? "");
  const digest = asset.digest?.startsWith("sha256:") ? asset.digest.slice(7) : null;
  const expected = listed?.[1]?.toLowerCase() ?? digest;
  if (expected) {
    if (expected !== sha) throw new Error(`checksum mismatch: expected ${expected}, got ${sha}`);
    checksumVerified = true;
  }
  fs.mkdirSync(destDir, { recursive: true });
  const tmp = path.join(destDir, `cloudflared.${crypto.randomBytes(4).toString("hex")}.download`);
  fs.writeFileSync(tmp, bin);
  const sig = authenticode(tmp);
  if (process.platform === "win32" && (sig.status !== "Valid" || !/cloudflare/i.test(sig.signer ?? ""))) {
    fs.rmSync(tmp, { force: true });
    throw new Error(`signature check failed: ${sig.status} (${sig.signer ?? "no signer"})`);
  }
  const dest = path.join(destDir, "cloudflared.exe");
  fs.renameSync(tmp, dest);
  const info: DownloadResult = { path: dest, version: rel.tag_name, sha256: sha, checksumVerified, signatureStatus: sig.status, signer: sig.signer };
  fs.writeFileSync(path.join(destDir, "cloudflared.download.json"), JSON.stringify({ ...info, downloadedAt: new Date().toISOString(), source: asset.browser_download_url }, null, 2));
  return info;
}

export function authenticode(file: string): { status: string; signer: string | null } {
  if (process.platform !== "win32") return { status: "NotWindows", signer: null };
  try {
    const out = execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
      `$s=Get-AuthenticodeSignature -LiteralPath $env:NEXUS_SIG_FILE; [Console]::Out.Write(($s.Status.ToString()) + '|' + ($s.SignerCertificate.Subject))`],
    { env: { ...process.env, NEXUS_SIG_FILE: file }, windowsHide: true, timeout: 30000 }).toString().trim();
    const [status, signer] = out.split("|");
    return { status: status ?? "Unknown", signer: signer || null };
  } catch (e) {
    return { status: "Error: " + (e as Error).message, signer: null };
  }
}

export type TunnelState = "stopped" | "starting" | "running" | "restarting" | "failed";

export interface QuickTunnelOptions {
  prefixArgs?: string[];
  probe?: (httpsUrl: string) => Promise<boolean>;
  healthEveryMs?: number;
  healthFailLimit?: number;
  startupGraceMs?: number;
  online?: () => Promise<boolean>;
  rateLimitBackoffMs?: number;
  retryBaseMs?: number;
  retryMaxMs?: number;
}

export class QuickTunnel extends EventEmitter {
  private child: ChildProcess | null = null;
  state: TunnelState = "stopped";
  url: string | null = null;
  lastError: string | null = null;
  startedAt: string | null = null;
  lastHealthyAt: string | null = null;
  recycles = 0;
  lastRecycleReason: string | null = null;
  private restarts = 0;
  private rateLimited = false;
  private stopping = false;
  private restartTimer: NodeJS.Timeout | null = null;
  private healthTimer: NodeJS.Timeout | null = null;
  private recentLog: string[] = [];

  constructor(
    private readonly exe: string,
    private readonly port: number,
    private readonly dataDir: string,
    private readonly log: ComponentLogger,
    private readonly opts: QuickTunnelOptions = {},
  ) {
    super();
  }

  private pidFile() {
    return path.join(this.dataDir, "cloudflared.pid");
  }

  killOrphan() {
    try {
      const pid = Number(fs.readFileSync(this.pidFile(), "utf8"));
      if (!pid) return;
      const out = execFileSync("tasklist", ["/FI", `PID eq ${pid}`, "/FO", "CSV", "/NH"], { windowsHide: true }).toString();
      if (/cloudflared/i.test(out)) {
        execFileSync("taskkill", ["/PID", String(pid), "/T", "/F"], { windowsHide: true });
        this.log.info("killed orphaned cloudflared", { pid });
      }
    } catch {
    }
    fs.rmSync(this.pidFile(), { force: true });
  }

  start(): Promise<string> {
    this.stopping = false;
    this.killOrphan();
    const first = this.spawnOnce();
    first.catch((e) => this.scheduleRestart(`start failed: ${(e as Error).message}`));
    return first;
  }

  private scheduleRestart(reason: string) {
    if (this.stopping || this.restartTimer || this.child) return;
    this.restarts++;
    const base = this.opts.retryBaseMs ?? 2000;
    const max = this.opts.retryMaxMs ?? 60_000;
    let delay = Math.min(max, base * 2 ** Math.min(this.restarts, 5));
    if (this.rateLimited) {
      this.rateLimited = false;
      delay = Math.max(delay, this.opts.rateLimitBackoffMs ?? 10 * 60_000);
    }
    this.log.warn("tunnel restart scheduled", { reason, delayMs: delay });
    this.setState("restarting");
    this.restartTimer = setTimeout(() => {
      this.restartTimer = null;
      if (this.stopping) return;
      this.spawnOnce().catch((e) => {
        this.log.error("tunnel restart failed", { err: (e as Error).message });
        this.scheduleRestart(`restart failed: ${(e as Error).message}`);
      });
    }, delay);
  }

  private startHealth(child: ChildProcess) {
    this.stopHealth();
    const every = this.opts.healthEveryMs ?? 30_000;
    const limit = this.opts.healthFailLimit ?? 4;
    const grace = this.opts.startupGraceMs ?? 5 * 60_000;
    const probe = this.opts.probe ?? ((u: string) => probeHealth(u, 10_000));
    const online = this.opts.online ?? (() => probeOnline());
    const registeredAt = Date.now();
    let everHealthy = false;
    let fails = 0;
    let busy = false;
    this.healthTimer = setInterval(() => {
      if (busy || this.child !== child || this.state !== "running" || !this.url) return;
      busy = true;
      const url = this.url;
      probe(url)
        .then(async (ok) => {
          if (this.child !== child || this.url !== url) return;
          if (ok) {
            if (!everHealthy) this.log.info("tunnel address answers", { afterMs: Date.now() - registeredAt });
            everHealthy = true;
            fails = 0;
            this.restarts = 0;
            this.lastHealthyAt = new Date().toISOString();
            return;
          }
          fails++;
          if (!everHealthy && Date.now() - registeredAt < grace) {
            this.log.debug("new tunnel address not routed yet", { fails, waitedMs: Date.now() - registeredAt });
            return;
          }
          this.log.warn("tunnel URL not reachable", { fails, limit, everHealthy });
          if (fails < limit) return;
          if (!(await online())) {
            this.log.warn("internet not reachable; keeping cloudflared and its address");
            return;
          }
          if (this.child !== child || this.url !== url) return;
          this.lastRecycleReason = everHealthy
            ? `public address stopped answering (${limit} checks in a row); replaced cloudflared`
            : `public address never answered within ${Math.round(grace / 1000)} s; replaced cloudflared`;
          this.lastError = this.lastRecycleReason;
          this.recycles++;
          this.recycle(child);
        })
        .catch(() => undefined)
        .finally(() => {
          busy = false;
        });
    }, every);
    this.healthTimer.unref?.();
  }

  private stopHealth() {
    if (this.healthTimer) clearInterval(this.healthTimer);
    this.healthTimer = null;
  }

  private recycle(child: ChildProcess) {
    this.stopHealth();
    this.log.warn("replacing cloudflared (dead public address)", { pid: child.pid });
    const force = setTimeout(() => {
      try {
        if (child.pid) execFileSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true });
      } catch {
      }
    }, 5000);
    force.unref?.();
    child.once("exit", () => clearTimeout(force));
    try {
      child.kill();
    } catch {
    }
  }

  private spawnOnce(): Promise<string> {
    this.setState(this.restarts ? "restarting" : "starting");
    this.url = null;
    this.lastError = null;
    let errLine: string | null = null;
    const emptyCfg = path.join(this.dataDir, "cloudflared-empty.yml");
    fs.mkdirSync(this.dataDir, { recursive: true });
    if (!fs.existsSync(emptyCfg)) fs.writeFileSync(emptyCfg, "# intentionally empty: Rojo Nexus quick tunnel\n");
    const args = [...(this.opts.prefixArgs ?? []), "tunnel", "--no-autoupdate", "--config", emptyCfg, "--url", `http://127.0.0.1:${this.port}`];
    const child = spawn(this.exe, args, { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    this.child = child;
    if (child.pid) fs.writeFileSync(this.pidFile(), String(child.pid));
    return new Promise((resolve, reject) => {
      let settled = false;
      let running = false;
      let haveUrl: string | null = null;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        this.lastError = "cloudflared did not report a tunnel URL within 60 s";
        this.setState("failed");
        try {
          child.kill();
        } catch {
        }
        reject(new Error(this.lastError));
      }, 60_000);
      const onLine = (line: string) => {
        const clean = redact(line.trim());
        if (!clean) return;
        this.recentLog.push(clean);
        if (this.recentLog.length > 200) this.recentLog.shift();
        this.log.debug("cloudflared", { line: clean });
        const m = URL_RE.exec(line);
        if (m && !haveUrl) haveUrl = m[0];
        if (haveUrl && !settled && /Registered tunnel connection|Connection [a-f0-9-]+ registered/i.test(line)) {
          settled = true;
          running = true;
          clearTimeout(timer);
          this.url = haveUrl;
          this.startedAt = new Date().toISOString();
          this.lastError = null;
          this.setState("running");
          this.startHealth(child);
          this.emit("url", haveUrl);
          resolve(haveUrl);
        }
        if (/\bERR\b|failed to request quick Tunnel/i.test(clean)) errLine = clean;
        if (/failed to request quick Tunnel|error="?[^"]*429/i.test(line)) this.lastError = clean;
        if (/\b429\b|Too Many Requests|rate.?limit/i.test(line)) this.rateLimited = true;
      };
      let buf = "";
      const feed = (d: Buffer) => {
        buf += d.toString("utf8");
        const lines = buf.split(/\r?\n/);
        buf = lines.pop() ?? "";
        for (const l of lines) onLine(l);
      };
      child.stdout?.on("data", feed);
      child.stderr?.on("data", feed);
      child.on("error", (e) => {
        this.lastError = e.message;
        if (!child.pid && this.child === child) this.child = null;
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          this.setState("failed");
          reject(e);
        }
      });
      child.on("exit", (code) => {
        fs.rmSync(this.pidFile(), { force: true });
        if (this.child === child) this.child = null;
        this.log.warn("cloudflared exited", { code });
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          this.setState("failed");
          this.lastError = this.lastError ?? errLine ?? `cloudflared exited with code ${code}`;
          reject(new Error(this.lastError));
          return;
        }
        if (!running) {
          this.scheduleRestart("cloudflared reported no URL in time");
          return;
        }
        this.stopHealth();
        this.url = null;
        this.emit("down", code);
        if (this.stopping) {
          this.setState("stopped");
          return;
        }
        this.scheduleRestart(`cloudflared exited with code ${code}`);
      });
    });
  }

  private setState(s: TunnelState) {
    this.state = s;
    this.emit("state", s);
  }

  async stop(): Promise<void> {
    this.stopping = true;
    if (this.restartTimer) clearTimeout(this.restartTimer);
    this.restartTimer = null;
    this.stopHealth();
    const c = this.child;
    if (!c) {
      this.setState("stopped");
      return;
    }
    await new Promise<void>((resolve) => {
      const t = setTimeout(() => {
        try {
          if (c.pid) execFileSync("taskkill", ["/PID", String(c.pid), "/T", "/F"], { windowsHide: true });
        } catch {
        }
        resolve();
      }, 5000);
      c.once("exit", () => {
        clearTimeout(t);
        resolve();
      });
      try {
        c.kill();
      } catch {
        resolve();
      }
    });
    this.setState("stopped");
  }

  logs(): string[] {
    return [...this.recentLog];
  }
}

export function probeOnline(timeoutMs = 8000): Promise<boolean> {
  const one = (url: string) =>
    new Promise<boolean>((resolve) => {
      try {
        const req = https.get(url, { timeout: timeoutMs, headers: { "user-agent": "rojo-nexus" } }, (res) => {
          res.resume();
          resolve(true);
        });
        req.on("timeout", () => req.destroy());
        req.on("error", () => resolve(false));
      } catch {
        resolve(false);
      }
    });
  return new Promise((resolve) => {
    let pending = 2;
    for (const u of ["https://1.1.1.1/cdn-cgi/trace", "https://8.8.8.8/"]) {
      void one(u).then((ok) => {
        if (ok) resolve(true);
        else if (--pending === 0) resolve(false);
      });
    }
  });
}

export function probeHealth(httpsUrl: string, timeoutMs = 10_000): Promise<boolean> {
  return new Promise((resolve) => {
    try {
      const u = new URL("/health", httpsUrl);
      const req = https.get(u, { timeout: timeoutMs, headers: { "user-agent": "rojo-nexus" }, lookup: resilientLookup }, (res) => {
        let body = "";
        res.on("data", (c) => (body += c));
        res.on("end", () => resolve(res.statusCode === 200 && body.includes("rojo-nexus")));
      });
      req.on("timeout", () => req.destroy());
      req.on("error", () => resolve(false));
    } catch {
      resolve(false);
    }
  });
}
