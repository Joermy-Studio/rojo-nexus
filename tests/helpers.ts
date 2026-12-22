import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { HostStore } from "../src/core/host/store";
import { HostServer } from "../src/core/host/server";
import { SyncEngine } from "../src/core/client/engine";
import { Logger } from "../src/core/log";
import { walk } from "../src/core/client/fsops";
import { SyncRules } from "../src/core/ignore";

process.env.NEXUS_PLAIN_SECRETS = "1";

export const logger = new Logger(process.env.NEXUS_TEST_LOG ? path.join(os.tmpdir(), "nexus-test.log") : null, (process.env.NEXUS_TEST_LOG as "debug") ?? "error");

export function tmpDir(prefix = "nexus-test-"): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

export async function waitFor(cond: () => boolean | Promise<boolean>, timeoutMs = 15000, label = "condition"): Promise<void> {
  const start = Date.now();
  for (;;) {
    if (await cond()) return;
    if (Date.now() - start > timeoutMs) throw new Error(`timeout waiting for ${label}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

export function write(root: string, rel: string, text: string) {
  const f = path.join(root, ...rel.split("/"));
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, text);
}
export function read(root: string, rel: string): string | null {
  try {
    return fs.readFileSync(path.join(root, ...rel.split("/")), "utf8");
  } catch {
    return null;
  }
}

export async function manifest(root: string): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  await walk(root, new SyncRules(root), (i) => {
    if (i.kind === "file") out[i.rel] = crypto.createHash("sha256").update(fs.readFileSync(path.join(root, ...i.rel.split("/")))).digest("hex");
    else out[i.rel + "/"] = "dir";
  });
  return out;
}

export interface Harness {
  base: string;
  store: HostStore;
  server: HostServer;
  url: string;
  a: SyncEngine;
  b: SyncEngine;
  rootA: string;
  rootB: string;
  makeB: () => SyncEngine;
  close: () => Promise<void>;
}

export async function startHarness(opts: { prefillA?: Record<string, string>; prefillB?: Record<string, string>; requireJoinReview?: boolean; guardMinDeletes?: number } = {}): Promise<Harness> {
  const base = tmpDir();
  const store = HostStore.open(path.join(base, "host"), { projectName: "TestProject" });
  const server = new HostServer(store, { port: 0, bindAddress: "127.0.0.1" }, logger.child("host"));
  const port = await server.start();
  const url = `ws://127.0.0.1:${port}/nexus`;
  const proj = store.project();
  const rootA = path.join(base, "A");
  const rootB = path.join(base, "B");
  fs.mkdirSync(rootA);
  fs.mkdirSync(rootB);
  for (const [k, v] of Object.entries(opts.prefillA ?? {})) write(rootA, k, v);
  for (const [k, v] of Object.entries(opts.prefillB ?? {})) write(rootB, k, v);
  const owner = store.ensureOwner("device-A-0001", "Dev A");
  const a = new SyncEngine({
    root: rootA, dataDir: path.join(base, "A-data"), url, log: logger.child("A"), scanIntervalMs: 2000, requireJoinReview: false, guardMinDeletes: opts.guardMinDeletes,
    creds: { projectId: proj.id, hostKey: proj.hostPublicKey, deviceId: "device-A-0001", displayName: "Dev A", clientId: owner.client.id, token: owner.token },
  });
  await a.start();
  await waitFor(() => a.status().state === "synchronized", 20000, "A synchronized");
  const inv = store.createInvite("developer", 3600, 1, url);
  let creds: { clientId?: string; token?: string } = {};
  const makeB = () => {
    const e = new SyncEngine({
      root: rootB, dataDir: path.join(base, "B-data"), url, log: logger.child("B"), scanIntervalMs: 2000, requireJoinReview: opts.requireJoinReview ?? false, guardMinDeletes: opts.guardMinDeletes,
      creds: creds.token
        ? { projectId: proj.id, hostKey: proj.hostPublicKey, deviceId: "device-B-0001", displayName: "Dev B", clientId: creds.clientId, token: creds.token }
        : { projectId: proj.id, hostKey: proj.hostPublicKey, deviceId: "device-B-0001", displayName: "Dev B", inviteId: inv.inviteId, inviteSecret: inv.secret },
    });
    e.on("credentials", (c) => (creds = c));
    return e;
  };
  const b = makeB();
  await b.start();
  const h: Harness = {
    base, store, server, url, a, b, rootA, rootB, makeB,
    close: async () => {
      await Promise.allSettled([h.a.stop(), h.b.stop()]);
      await h.server.stop();
      store.close();
    },
  };
  return h;
}

export async function converged(h: Harness, timeoutMs = 15000) {
  await waitFor(async () => {
    if (h.a.status().state !== "synchronized" || h.b.status().state !== "synchronized") return false;
    const [ma, mb] = await Promise.all([manifest(h.rootA), manifest(h.rootB)]);
    return JSON.stringify(ma) === JSON.stringify(mb);
  }, timeoutMs, "both folders converged");
}
