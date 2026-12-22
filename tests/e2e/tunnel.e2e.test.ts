import { describe, it, expect, afterAll } from "vitest";
import path from "node:path";
import fs from "node:fs";
import { HostStore } from "../../src/core/host/store";
import { HostServer } from "../../src/core/host/server";
import { SyncEngine } from "../../src/core/client/engine";
import { QuickTunnel, findCloudflared, probeHealth } from "../../src/core/tunnel";
import { httpsToWss, encodeInvite, decodeInvite } from "../../src/core/identity";
import { tmpDir, logger, waitFor, write, read } from "../helpers";

const exe = findCloudflared(tmpDir(), process.env.NEXUS_CLOUDFLARED ?? "cloudflared.exe");

describe.skipIf(!exe || process.env.NEXUS_SKIP_E2E === "1")("cloudflare quick tunnel end-to-end", () => {
  const cleanups: Array<() => Promise<void>> = [];
  afterAll(async () => {
    for (const c of cleanups.reverse()) await c().catch(() => undefined);
  });

  it("host behind a quick tunnel; client joins with an invite over wss and syncs", async () => {
    const base = tmpDir("nexus-e2e-");
    const store = HostStore.open(path.join(base, "host"), { projectName: "TunnelProject" });
    const server = new HostServer(store, { port: 0, bindAddress: "127.0.0.1" }, logger.child("host"));
    const port = await server.start();
    cleanups.push(async () => {
      await server.stop();
      store.close();
    });
    const tunnel = new QuickTunnel(exe!, port, path.join(base, "tunnel"), logger.child("tunnel"));
    cleanups.push(() => tunnel.stop());
    const t0 = Date.now();
    const httpsUrl = await tunnel.start();
    const tunnelMs = Date.now() - t0;
    expect(httpsUrl).toMatch(/^https:\/\/[a-z0-9-]+\.trycloudflare\.com$/);
    await waitFor(() => probeHealth(httpsUrl), 60000, "tunnel /health reachable");
    const wss = httpsToWss(httpsUrl);
    const proj = store.project();
    const inv = store.createInvite("developer", 600, 1, wss);
    const code = encodeInvite({ v: 1, url: wss, projectId: proj.id, projectName: proj.name, inviteId: inv.inviteId, secret: inv.secret, expiresAt: inv.expiresAt, hostKey: proj.hostPublicKey });
    const d = decodeInvite(code);

    const owner = store.ensureOwner("dev-host-0001", "Host");
    const rootA = path.join(base, "A");
    const rootB = path.join(base, "B");
    fs.mkdirSync(rootA);
    fs.mkdirSync(rootB);
    const a = new SyncEngine({ root: rootA, dataDir: path.join(base, "A-data"), url: `ws://127.0.0.1:${port}/nexus`, log: logger.child("A"), requireJoinReview: false, creds: { projectId: proj.id, hostKey: proj.hostPublicKey, deviceId: "dev-host-0001", displayName: "Host", clientId: owner.client.id, token: owner.token } });
    const b = new SyncEngine({ root: rootB, dataDir: path.join(base, "B-data"), url: d.url, log: logger.child("B"), requireJoinReview: false, creds: { projectId: d.projectId, hostKey: d.hostKey, deviceId: "dev-remote-001", displayName: "Remote", inviteId: d.inviteId, inviteSecret: d.secret } });
    cleanups.push(() => a.stop(), () => b.stop());
    await a.start();
    await b.start();
    await waitFor(() => b.status().state === "synchronized", 60000, "remote client synchronized over tunnel");

    const timings: number[] = [];
    for (let i = 0; i < 5; i++) {
      const text = `return ${i} -- ${Date.now()}\n`;
      const t = Date.now();
      write(rootA, "src/shared/Tunnel.luau", text);
      await waitFor(() => read(rootB, "src/shared/Tunnel.luau") === text, 20000, "change crossed tunnel");
      timings.push(Date.now() - t);
    }
    const back = "return 'from remote'\n";
    write(rootB, "src/shared/Back.luau", back);
    await waitFor(() => read(rootA, "src/shared/Back.luau") === back, 20000, "remote change reached host");
    const result = { tunnelStartMs: tunnelMs, fileToRemoteMs: timings, latencyMs: b.status().latencyMs };
    fs.mkdirSync(path.join(__dirname, "..", "..", "test-results"), { recursive: true });
    fs.writeFileSync(path.join(__dirname, "..", "..", "test-results", "tunnel-e2e.json"), JSON.stringify({ ...result, at: new Date().toISOString() }, null, 2));
    console.log("TUNNEL E2E", JSON.stringify(result));
  }, 180000);
});
