import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it, expect, afterEach } from "vitest";
import { QuickTunnel, type QuickTunnelOptions } from "../../src/core/tunnel";
import { nullLogger } from "../../src/core/log";

const FAKE = path.join(__dirname, "..", "fake-cloudflared.cjs");
const running: QuickTunnel[] = [];

function fakeTunnel(plan: string[], opts: QuickTunnelOptions = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-tunnel-"));
  fs.writeFileSync(path.join(dir, "plan.json"), JSON.stringify(plan));
  process.env.FAKE_CF_DIR = dir;
  const t = new QuickTunnel(process.execPath, 1, dir, nullLogger.child("tunnel"), {
    prefixArgs: [FAKE],
    retryBaseMs: 20,
    retryMaxMs: 60,
    healthEveryMs: 40,
    healthFailLimit: 2,
    startupGraceMs: 0,
    online: async () => true,
    probe: async () => true,
    ...opts,
  });
  running.push(t);
  const starts = () => Number(fs.readFileSync(path.join(dir, "count"), "utf8"));
  return { t, dir, starts };
}

function nextUrl(t: QuickTunnel, timeoutMs = 8000): Promise<string> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`no tunnel URL within ${timeoutMs} ms (state ${t.state})`)), timeoutMs);
    t.once("url", (u: string) => {
      clearTimeout(timer);
      resolve(u);
    });
  });
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

afterEach(async () => {
  for (const t of running.splice(0)) await t.stop();
});

describe("quick tunnel looks after itself", () => {
  it("keeps retrying a failed start until cloudflared reports a URL", async () => {
    const { t, starts } = fakeTunnel(["fail", "fail", "ok"]);
    const url = nextUrl(t);
    await expect(t.start()).rejects.toThrow();
    expect(await url).toBe("https://fake-3.trycloudflare.com");
    expect(t.state).toBe("running");
    expect(starts()).toBe(3);
  });

  it("replaces a running cloudflared whose public URL stopped answering", async () => {
    const dead = new Set(["https://fake-1.trycloudflare.com"]);
    const { t, starts } = fakeTunnel(["ok"], { probe: async (u) => !dead.has(u) });
    expect(await t.start()).toBe("https://fake-1.trycloudflare.com");
    expect(await nextUrl(t)).toBe("https://fake-2.trycloudflare.com");
    expect(t.recycles).toBe(1);
    await sleep(300);
    expect(starts()).toBe(2);
    expect(t.recycles).toBe(1);
    expect(t.lastHealthyAt).not.toBeNull();
    expect(t.state).toBe("running");
  });

  it("does not replace cloudflared after a single failed check", async () => {
    let calls = 0;
    const { t, starts } = fakeTunnel(["ok"], { probe: async () => ++calls !== 1, healthFailLimit: 2 });
    await t.start();
    await sleep(300);
    expect(calls).toBeGreaterThan(2);
    expect(starts()).toBe(1);
    expect(t.recycles).toBe(0);
  });

  it("gives a new address time to be routed before replacing it", async () => {
    let calls = 0;
    const { t, starts } = fakeTunnel(["ok"], { probe: async () => ++calls > 6, startupGraceMs: 60_000 });
    await t.start();
    await sleep(500);
    expect(calls).toBeGreaterThan(6);
    expect(starts()).toBe(1);
    expect(t.recycles).toBe(0);
    expect(t.lastHealthyAt).not.toBeNull();
  });

  it("replaces a new address that never answers once the grace time is over", async () => {
    const { t, starts } = fakeTunnel(["ok"], { probe: async (u) => u !== "https://fake-1.trycloudflare.com", startupGraceMs: 150 });
    expect(await t.start()).toBe("https://fake-1.trycloudflare.com");
    expect(await nextUrl(t)).toBe("https://fake-2.trycloudflare.com");
    expect(starts()).toBe(2);
    expect(t.lastRecycleReason).toMatch(/never answered/);
  });

  it("keeps cloudflared and its address while the internet is down", async () => {
    let healthy = true;
    let checksOnline = 0;
    const { t, starts } = fakeTunnel(["ok"], {
      probe: async () => healthy,
      online: async () => {
        checksOnline++;
        return false;
      },
    });
    await t.start();
    await sleep(150);
    healthy = false;
    await sleep(400);
    expect(checksOnline).toBeGreaterThan(0);
    expect(starts()).toBe(1);
    expect(t.recycles).toBe(0);
    expect(t.state).toBe("running");
  });

  it("reports cloudflared's own error, not an old watchdog message", async () => {
    const { t } = fakeTunnel(["fail"]);
    t.lastError = "public address did not answer 3 checks in a row; replacing cloudflared";
    await expect(t.start()).rejects.toThrow(/failed to request quick Tunnel/);
    expect(t.lastError).toMatch(/failed to request quick Tunnel/);
  });

  it("waits long after Cloudflare answered 429 Too Many Requests", async () => {
    const { t, starts } = fakeTunnel(["ratelimit", "ok"], { rateLimitBackoffMs: 600 });
    await expect(t.start()).rejects.toThrow(/429/);
    await sleep(300);
    expect(starts()).toBe(1);
    const url = await nextUrl(t, 3000);
    expect(url).toBe("https://fake-2.trycloudflare.com");
  });

  it("restarts after cloudflared exits and keeps retrying failed restarts", async () => {
    const { t, dir, starts } = fakeTunnel(["ok", "fail", "fail", "ok"]);
    await t.start();
    const pid = Number(fs.readFileSync(path.join(dir, "cloudflared.pid"), "utf8"));
    const url = nextUrl(t);
    process.kill(pid);
    expect(await url).toBe("https://fake-4.trycloudflare.com");
    expect(starts()).toBe(4);
    expect(t.state).toBe("running");
  });

  it("stop() ends the retries", async () => {
    const { t, starts } = fakeTunnel(["fail"]);
    await expect(t.start()).rejects.toThrow();
    await t.stop();
    const after = starts();
    await sleep(300);
    expect(starts()).toBe(after);
    expect(t.state).toBe("stopped");
  });
});
