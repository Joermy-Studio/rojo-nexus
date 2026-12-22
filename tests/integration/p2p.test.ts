import { describe, it, expect, beforeAll, afterAll } from "vitest";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import createTestnet from "hyperdht/testnet";
import { NexusApp } from "../../src/core/app";
import { P2PHost, P2PForwarder, newP2PSeed } from "../../src/core/p2p";
import { tmpDir, waitFor, write, read, logger } from "../helpers";

describe("p2p transport", () => {
  let testnet: Awaited<ReturnType<typeof createTestnet>>;

  beforeAll(async () => {
    testnet = await createTestnet(3);
    process.env.NEXUS_DHT_BOOTSTRAP = testnet.bootstrap.map((b) => `${b.host}:${b.port}`).join(",");
  }, 30000);

  afterAll(async () => {
    delete process.env.NEXUS_DHT_BOOTSTRAP;
    await testnet?.destroy();
  });

  it("forwards TCP both ways and serves the latest address record", async () => {
    const echo = net.createServer((s) => s.pipe(s));
    await new Promise<void>((r) => echo.listen(0, "127.0.0.1", () => r()));
    const port = (echo.address() as net.AddressInfo).port;
    const host = new P2PHost(newP2PSeed(), newP2PSeed(), port, logger.child("p2p-host"));
    await host.start();
    const fwd = new P2PForwarder(host.info(), logger.child("p2p-client"));
    await fwd.start();
    try {
      const sock = net.connect(fwd.port, "127.0.0.1");
      const got: Buffer[] = [];
      sock.on("data", (d) => got.push(d));
      sock.write("hello over p2p");
      await waitFor(() => Buffer.concat(got).toString() === "hello over p2p", 20000, "echo");
      expect(fwd.state).toBe("connected");
      sock.destroy();

      await host.publishAddress("wss://first.trycloudflare.com/nexus");
      expect((await fwd.lookupAddress())?.url).toBe("wss://first.trycloudflare.com/nexus");
      await new Promise((r) => setTimeout(r, 1100));
      await host.publishAddress("wss://second.trycloudflare.com/nexus");
      expect((await fwd.lookupAddress())?.url).toBe("wss://second.trycloudflare.com/nexus");
    } finally {
      await fwd.stop();
      await host.stop();
      echo.close();
    }
  }, 60000);

  describe("two apps", () => {
    let base: string;
    let host: NexusApp;
    let joiner: NexusApp;
    let rootA: string;
    let rootB: string;
    let hostUrl: string;

    beforeAll(async () => {
      base = tmpDir("nexus-p2p-");
      rootA = path.join(base, "A");
      rootB = path.join(base, "B");
      fs.mkdirSync(rootA, { recursive: true });
      write(rootA, "src/shared/Config.luau", "return { speed = 16 }\n");
      host = new NexusApp({ dataDir: path.join(base, "dataA"), logLevel: "warn" });
      host.saveSettings({ localApiPort: 0, hostPort: 0, displayName: "Host Dev" });
      await host.hostProject({ root: rootA, name: "P2PTest", network: "manual", port: 0, publicUrl: "ws://127.0.0.1:1/nexus" });
      hostUrl = `ws://127.0.0.1:${host.hostServer!.port}/nexus`;
      host.updateProject({ network: { ...host.project!.network, publicUrl: hostUrl } });
      host.publicUrl = hostUrl;
      await waitFor(() => host.p2pHost?.state === "listening", 20000, "host p2p listening");
      joiner = new NexusApp({ dataDir: path.join(base, "dataB"), logLevel: "warn" });
      joiner.saveSettings({ localApiPort: 0, displayName: "Remote Dev" });
    }, 60000);

    afterAll(async () => {
      await joiner?.shutdown();
      await host?.shutdown();
    });

    it("joins with an invite whose tunnel address is dead and syncs over P2P", async () => {
      host.publicUrl = "ws://127.0.0.1:1/nexus";
      const dead = host.createInvite({ ttlMinutes: 10 }).code;
      host.publicUrl = hostUrl;
      await joiner.joinProject({ inviteCode: dead, root: rootB, requireReview: false });
      await waitFor(() => joiner.engine?.status().state === "synchronized", 40000, "joiner synchronized over p2p");
      expect(joiner.engine!.conn.url).toBe(joiner.p2pForwarder!.localUrl);
      await waitFor(() => read(rootB, "src/shared/Config.luau") === "return { speed = 16 }\n", 15000, "initial file over p2p");
      write(rootB, "src/shared/FromJoiner.luau", "return 1\n");
      await waitFor(() => read(rootA, "src/shared/FromJoiner.luau") === "return 1\n", 15000, "joiner change reaches host");
    }, 90000);

    it("finds the host's new address in the DHT record by itself", async () => {
      await new Promise((r) => setTimeout(r, 1100));
      await host.p2pHost!.publishAddress(hostUrl);
      joiner.updateProject({ url: "ws://127.0.0.1:1/nexus" });
      (joiner as unknown as { p2pLookupAt: number }).p2pLookupAt = 0;
      const found = await joiner.autoAddress();
      expect(found).toBe(hostUrl);
      expect(joiner.project!.url).toBe(hostUrl);
      expect(joiner.engine!.conn.addresses()).toEqual([joiner.p2pForwarder!.localUrl, hostUrl]);
      expect(joiner.engine!.conn.state).toBe("connected");
      expect(joiner.engine!.conn.url).toBe(joiner.p2pForwarder!.localUrl);

      const adopted = joiner.project!.urlTs!;
      expect(adopted).toBeGreaterThan(0);
      joiner.updateProject({ url: "ws://127.0.0.1:2/nexus", urlTs: adopted + 60_000 });
      (joiner as unknown as { p2pLookupAt: number }).p2pLookupAt = 0;
      expect(await joiner.autoAddress()).toBeNull();
      expect(joiner.project!.url).toBe("ws://127.0.0.1:2/nexus");
      joiner.updateProject({ url: hostUrl, urlTs: adopted });
    }, 60000);

    it("falls back to the tunnel address when the P2P route goes away", async () => {
      await host.p2pHost!.stop();
      await waitFor(() => joiner.engine?.conn.state === "connected" && joiner.engine.conn.url === hostUrl, 60000, "reconnected through the fallback address");
      write(rootA, "src/shared/AfterFallback.luau", "return 2\n");
      await waitFor(() => read(rootB, "src/shared/AfterFallback.luau") === "return 2\n", 15000, "sync after fallback");
    }, 90000);
  });
});
