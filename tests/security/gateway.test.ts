import { describe, it, expect, beforeAll, afterAll } from "vitest";
import path from "node:path";
import http from "node:http";
import crypto from "node:crypto";
import WebSocket from "ws";
import { HostStore } from "../../src/core/host/store";
import { HostServer } from "../../src/core/host/server";
import { LocalApi } from "../../src/core/local-api";
import { makeFrame, PROTOCOL_VERSION } from "../../src/core/protocol";
import { sha256 } from "../../src/core/hash";
import { tmpDir, logger, waitFor } from "../helpers";

function connect(url: string): Promise<{ ws: WebSocket; next: (pred?: (f: any) => boolean, ms?: number) => Promise<any>; closed: Promise<number> }> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    const queue: any[] = [];
    const waiters: Array<{ pred: (f: any) => boolean; res: (f: any) => void }> = [];
    let closeRes: (c: number) => void;
    const closed = new Promise<number>((r) => (closeRes = r));
    ws.on("message", (d) => {
      const f = JSON.parse(d.toString());
      const w = waiters.findIndex((x) => x.pred(f));
      if (w >= 0) waiters.splice(w, 1)[0]!.res(f);
      else queue.push(f);
    });
    ws.on("close", (c) => closeRes(c));
    ws.on("error", () => undefined);
    ws.on("open", () =>
      resolve({
        ws,
        closed,
        next: (pred = () => true, ms = 5000) =>
          new Promise((res, rej) => {
            const i = queue.findIndex(pred);
            if (i >= 0) return res(queue.splice(i, 1)[0]);
            const t = setTimeout(() => rej(new Error("no frame")), ms);
            waiters.push({ pred, res: (f) => (clearTimeout(t), res(f)) });
          }),
      }),
    );
    ws.on("unexpected-response", (_r, res) => reject(new Error(`HTTP ${res.statusCode}`)));
  });
}

const hello = () => makeFrame("HELLO", { protocolVersion: PROTOCOL_VERSION, minProtocolVersion: 1, clientNonce: crypto.randomBytes(16).toString("hex"), appVersion: "t" }, "h1");

describe("public gateway security", () => {
  let store: HostStore;
  let server: HostServer;
  let url: string;
  let owner: { id: string; token: string };
  beforeAll(async () => {
    process.env.NEXUS_PLAIN_SECRETS = "1";
    store = HostStore.open(path.join(tmpDir(), "h"), { projectName: "Sec" });
    server = new HostServer(store, { port: 0, bindAddress: "127.0.0.1", authTimeoutMs: 800 }, logger.child("host"));
    const port = await server.start();
    url = `ws://127.0.0.1:${port}/nexus`;
    const o = store.ensureOwner("dev-owner-001", "Owner");
    owner = { id: o.client.id, token: o.token };
  });
  afterAll(async () => {
    await server.stop();
    store.close();
  });

  it("only /nexus upgrades; other paths 404; /health reveals nothing sensitive", async () => {
    await expect(connect(url.replace("/nexus", "/admin"))).rejects.toThrow(/404/);
    const body = await new Promise<string>((r) => http.get(url.replace("ws://", "http://").replace("/nexus", "/health"), (res) => { let b = ""; res.on("data", (c) => (b += c)); res.on("end", () => r(b)); }));
    expect(JSON.parse(body)).toEqual({ service: "rojo-nexus", protocol: 1 });
  });

  it("messages before authentication are refused and the socket closed", async () => {
    const c = await connect(url);
    c.ws.send(makeFrame("SNAPSHOT_REQUEST", {}));
    const f = await c.next();
    expect(f.t).toBe("ERROR");
    expect(f.p.code).toBe("TYPE_NOT_ALLOWED");
    expect(await c.closed).toBe(4002);
  });

  it("unauthenticated connection times out", async () => {
    const c = await connect(url);
    expect(await c.closed).toBe(4001);
  });

  it("invalid JSON / oversized / binary frames are rejected", async () => {
    const c = await connect(url);
    c.ws.send("{not json");
    expect((await c.next()).p.code).toBe("BAD_JSON");
    const c2 = await connect(url);
    c2.ws.send(Buffer.from([1, 2, 3]), { binary: true });
    expect((await c2.next()).p.code).toBe("BINARY_NOT_SUPPORTED");
    const c3 = await connect(url);
    c3.ws.send("x".repeat(25 * 1024 * 1024));
    expect(await c3.closed).toBe(1009);
  });

  it("wrong project, wrong token and unknown invite fail; repeated failures ban the address", async () => {
    const proj = store.project();
    const c = await connect(url);
    c.ws.send(hello());
    await c.next((f) => f.t === "HELLO_HOST");
    c.ws.send(makeFrame("AUTHENTICATE", { mode: "token", clientId: owner.id, token: "wrong", deviceId: "dev-x-000001", displayName: "x", projectId: proj.id }, "a1"));
    const f = await c.next((x) => x.t === "AUTH_FAILURE");
    expect(f.p.code).toBe("INVALID_TOKEN");
    const c2 = await connect(url);
    c2.ws.send(hello());
    await c2.next((x) => x.t === "HELLO_HOST");
    c2.ws.send(makeFrame("AUTHENTICATE", { mode: "token", clientId: owner.id, token: owner.token, deviceId: "dev-x-000001", displayName: "x", projectId: "prj_other_project" }, "a2"));
    expect((await c2.next((x) => x.t === "AUTH_FAILURE")).p.code).toBe("WRONG_PROJECT");
    for (let i = 0; i < 10; i++) {
      try {
        const cx = await connect(url);
        cx.ws.send(hello());
        await cx.next((x) => x.t === "HELLO_HOST");
        cx.ws.send(makeFrame("AUTHENTICATE", { mode: "invite", inviteId: "inv_guess_00001", inviteSecret: crypto.randomBytes(8).toString("hex"), deviceId: "dev-x-000001", displayName: "x", projectId: proj.id }, "g"));
        await cx.next((x) => x.t === "AUTH_FAILURE");
      } catch {
        break;
      }
    }
    await expect(connect(url)).rejects.toThrow(/429/);
    expect(store.auditLog(100).filter((a) => a.kind === "security.auth_failed").length).toBeGreaterThanOrEqual(10);
  });
});

describe("authenticated abuse", () => {
  it("manipulated proposals over the wire are rejected; host files never escape", async () => {
    process.env.NEXUS_PLAIN_SECRETS = "1";
    const store = HostStore.open(path.join(tmpDir(), "h"), { projectName: "Sec2" });
    const server = new HostServer(store, { port: 0, bindAddress: "127.0.0.1", maxMsgsPerSecond: 50 }, logger.child("host"));
    const port = await server.start();
    const o = store.ensureOwner("dev-owner-002", "Owner");
    const c = await connect(`ws://127.0.0.1:${port}/nexus`);
    c.ws.send(hello());
    await c.next((f) => f.t === "HELLO_HOST");
    c.ws.send(makeFrame("AUTHENTICATE", { mode: "token", clientId: o.client.id, token: o.token, deviceId: "dev-owner-002", displayName: "O", projectId: store.project().id }, "a"));
    await c.next((f) => f.t === "AUTH_SUCCESS");
    c.ws.send(makeFrame("RESUME_SESSION", { lastRevision: 0, epoch: store.project().epoch }, "r"));
    await c.next((f) => f.t === "OPERATION_BATCH" && f.p.complete);
    const prop = (p: string, text: string, extra: Record<string, unknown> = {}) =>
      makeFrame("CHANGE_PROPOSAL", { op: { operationId: "op_" + crypto.randomBytes(6).toString("hex"), kind: "FILE_CREATE", path: p, baseRevision: 0, baseHash: null, contentHash: sha256(text), content: Buffer.from(text).toString("base64"), origin: "filesystem", timestamp: "t", ...extra } } as never);
    for (const bad of ["../../Windows/System32/x.luau", "C:/Users/Other/x.luau", "\\\\server\\share\\x.luau", "file.txt:secret", "CON", "src/NUL.luau"]) {
      c.ws.send(prop(bad, "x"));
      const r = await c.next((f) => f.t === "CHANGE_REJECTED");
      expect(r.p.code, bad).toBe("INVALID_PATH");
    }
    c.ws.send(prop("ok.luau", "x", { contentHash: sha256("tampered") }));
    expect((await c.next((f) => f.t === "CHANGE_REJECTED")).p.code).toBe("HASH_MISMATCH");
    c.ws.send(prop(".env", "SECRET"));
    expect((await c.next((f) => f.t === "CHANGE_REJECTED")).p.code).toBe("IGNORED_PATH");
    expect(store.headRevision()).toBe(0);
    for (let i = 0; i < 200; i++) c.ws.send(makeFrame("HEARTBEAT", { sentAt: i }));
    expect(await c.closed).toBe(4002);
    expect(store.auditLog(50).some((a) => a.kind === "security.flood")).toBe(true);
    await server.stop();
    store.close();
  });
});

describe("loopback API", () => {
  let api: LocalApi;
  beforeAll(async () => {
    api = new LocalApi({ port: 0, agentToken: "agent-token-123456", adminToken: "admin-token-123456" }, async (m, _p, scope) => ({ m, scope }), logger.child("api"));
    await api.start();
  });
  afterAll(() => api.stop());
  const req = (p: string, headers: Record<string, string>, body?: unknown) =>
    new Promise<{ code: number; body: any }>((resolve) => {
      const r = http.request({ host: "127.0.0.1", port: api.port, path: p, method: body ? "POST" : "GET", headers: { "content-type": "application/json", ...headers } }, (res) => {
        let b = "";
        res.on("data", (c) => (b += c));
        res.on("end", () => resolve({ code: res.statusCode!, body: b ? JSON.parse(b) : null }));
      });
      r.end(body ? JSON.stringify(body) : undefined);
    });
  it("rejects browser origins, foreign hosts, missing/invalid tokens; separates agent and admin scope", async () => {
    expect((await req("/control/call", { origin: "https://evil.example", authorization: "Bearer admin-token-123456" }, { method: "status" })).code).toBe(403);
    expect((await req("/control/call", { host: "evil.example", authorization: "Bearer admin-token-123456" }, { method: "status" })).code).toBe(403);
    expect((await req("/control/call", {}, { method: "status" })).code).toBe(401);
    expect((await req("/control/call", { authorization: "Bearer nope" }, { method: "status" })).code).toBe(401);
    expect((await req("/control/call", { authorization: "Bearer agent-token-123456" }, { method: "status" })).body.result.scope).toBe("agent");
    expect((await req("/control/call", { authorization: "Bearer admin-token-123456" }, { method: "status" })).body.result.scope).toBe("admin");
    expect((await req("/plugin/poll", {})).code).toBe(503);
  });
});

describe("network failure handling", () => {
  it("host process restart: clients reconnect, resend unacknowledged ops (idempotent) and catch up", async () => {
    const { startHarness, write, read, converged } = await import("../helpers");
    const h = await startHarness();
    await waitFor(() => h.b.status().state === "synchronized", 20000);
    write(h.rootA, "a.luau", "1\n");
    await converged(h);
    const port = Number(new URL(h.url).port);
    await h.server.stop();
    write(h.rootA, "a.luau", "2\n");
    write(h.rootB, "b.luau", "from B while host down\n");
    await waitFor(() => h.a.status().state !== "synchronized" && h.b.status().state !== "synchronized", 10000, "clients notice outage");
    const server2 = new HostServer(h.store, { port, bindAddress: "127.0.0.1" }, logger.child("host2"));
    await server2.start();
    h.server = server2;
    await converged(h, 40000);
    expect(read(h.rootB, "a.luau")).toBe("2\n");
    expect(read(h.rootA, "b.luau")).toBe("from B while host down\n");
    await h.close();
  }, 90000);

  it("lost ACK: the same operation id sent twice yields one revision", async () => {
    const { startHarness, write, converged } = await import("../helpers");
    const h = await startHarness();
    await waitFor(() => h.b.status().state === "synchronized", 20000);
    write(h.rootA, "dup.luau", "x\n");
    await converged(h);
    const op = h.store.history({ limit: 1 })[0]!;
    const before = h.store.headRevision();
    const res = h.store.commit(op.clientId, { operationId: op.operationId, kind: "FILE_CREATE", path: "dup.luau", baseRevision: 0, baseHash: null, contentHash: op.hash, content: Buffer.from("x\n").toString("base64"), origin: "filesystem", timestamp: "t" });
    expect(res.status).toBe("committed");
    expect(h.store.headRevision()).toBe(before);
    await h.close();
  }, 60000);

  it("destructive operation guard holds a mass delete, makes a backup and can restore", async () => {
    const { startHarness, write, read, converged } = await import("../helpers");
    const h = await startHarness({ guardMinDeletes: 5 });
    await waitFor(() => h.b.status().state === "synchronized", 20000);
    for (let i = 0; i < 12; i++) write(h.rootA, `src/f${i}.luau`, `return ${i}\n`);
    await converged(h, 30000);
    const fs = await import("node:fs");
    fs.rmSync(path.join(h.rootA, "src"), { recursive: true, force: true });
    await waitFor(() => h.a.guard !== null, 15000, "guard engaged");
    expect(read(h.rootB, "src/f3.luau")).toBe("return 3\n");
    expect(h.a.listBackups().some((b) => b.name.includes("before-mass-delete"))).toBe(true);
    await h.a.resolveGuard(false);
    await waitFor(() => read(h.rootA, "src/f3.luau") === "return 3\n", 15000, "restored from backup");
    await converged(h, 30000);
    await h.close();
  }, 90000);
});
