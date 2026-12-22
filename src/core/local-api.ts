import http from "node:http";
import { z } from "zod";
import type { StudioBridge } from "./studio/bridge";
import { safeEqualStr } from "./hash";
import type { ComponentLogger } from "./log";

export type ControlScope = "agent" | "admin";
export type ControlHandler = (method: string, params: Record<string, unknown>, scope: ControlScope) => Promise<unknown>;

const MAX_BODY = 16 * 1024 * 1024;

const PairReq = z.object({ placeId: z.number(), gameId: z.number(), placeName: z.string().max(200), studioSessionId: z.string().max(100), pluginVersion: z.string().max(40), mode: z.enum(["edit", "playtest"]) });
const Hello = z.object({ placeId: z.number(), gameId: z.number(), placeName: z.string().max(200), mode: z.enum(["edit", "playtest"]) });
const Item = z.object({ path: z.array(z.string().max(200)).min(1).max(40), className: z.string().max(60), source: z.string().max(4 * 1024 * 1024).optional(), duplicate: z.boolean().optional() });
const Inventory = z.object({ items: z.array(Item).max(50000) });
const Change = z.object({ item: Item.extend({ removed: z.boolean().optional() }) });
const Results = z.object({ results: z.array(z.object({ cmdId: z.string().max(100), ok: z.boolean(), error: z.string().max(2000).optional(), source: z.string().max(4 * 1024 * 1024).optional(), className: z.string().max(60).optional() })).max(500) });
const Call = z.object({ method: z.string().max(80), params: z.record(z.unknown()).default({}) });

export class LocalApi {
  private server: http.Server | null = null;
  private server6: http.Server | null = null;
  port = 0;
  bridge: StudioBridge | null = null;

  constructor(
    private readonly opts: { port: number; agentToken: string; adminToken: string },
    private readonly control: ControlHandler,
    private readonly log: ComponentLogger,
  ) {}

  async start(): Promise<number> {
    this.server = http.createServer((req, res) => void this.handle(req, res));
    this.server.keepAliveTimeout = 30_000;
    this.server.requestTimeout = 60_000;
    await new Promise<void>((resolve, reject) => {
      this.server!.once("error", reject);
      this.server!.listen(this.opts.port, "127.0.0.1", () => resolve());
    });
    const a = this.server.address();
    this.port = typeof a === "object" && a ? a.port : this.opts.port;
    const s6 = http.createServer((req, res) => void this.handle(req, res));
    s6.keepAliveTimeout = 30_000;
    s6.requestTimeout = 60_000;
    await new Promise<void>((resolve) => {
      s6.once("error", (e) => {
        this.log.debug("local api: no IPv6 loopback listener", { err: (e as Error).message });
        resolve();
      });
      s6.listen(this.port, "::1", () => {
        this.server6 = s6;
        resolve();
      });
    });
    this.log.info("local api listening", { port: this.port });
    return this.port;
  }

  async stop() {
    await new Promise<void>((r) => (this.server ? this.server.close(() => r()) : r()));
    this.server?.closeAllConnections?.();
    await new Promise<void>((r) => (this.server6 ? this.server6.close(() => r()) : r()));
    this.server6?.closeAllConnections?.();
    this.server6 = null;
  }

  private send(res: http.ServerResponse, code: number, body: unknown) {
    if (res.headersSent) return;
    const data = JSON.stringify(body);
    res.writeHead(code, { "content-type": "application/json", "cache-control": "no-store", "x-content-type-options": "nosniff" });
    res.end(data);
  }

  private readBody(req: http.IncomingMessage): Promise<unknown> {
    return new Promise((resolve, reject) => {
      let size = 0;
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => {
        size += c.length;
        if (size > MAX_BODY) {
          reject(new Error("body too large"));
          req.destroy();
          return;
        }
        chunks.push(c);
      });
      req.on("end", () => {
        if (!chunks.length) return resolve({});
        try {
          resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
        } catch {
          reject(new Error("invalid JSON"));
        }
      });
      req.on("error", reject);
    });
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse) {
    try {
      const host = (req.headers.host ?? "").split(":")[0];
      if (host !== "127.0.0.1" && host !== "localhost") return this.send(res, 403, { error: "forbidden host" });
      if (req.headers.origin) return this.send(res, 403, { error: "browser requests are not allowed" });
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const p = url.pathname;
      if (p === "/health") return this.send(res, 200, { service: "rojo-nexus-local", ok: true });
      if (p.startsWith("/plugin/")) return await this.handlePlugin(req, res, p);
      if (p === "/control/call" && req.method === "POST") {
        const auth = req.headers.authorization ?? "";
        const tok = auth.startsWith("Bearer ") ? auth.slice(7) : "";
        let scope: ControlScope | null = null;
        if (tok && safeEqualStr(tok, this.opts.adminToken)) scope = "admin";
        else if (tok && safeEqualStr(tok, this.opts.agentToken)) scope = "agent";
        if (!scope) return this.send(res, 401, { error: "unauthorized" });
        const body = Call.safeParse(await this.readBody(req));
        if (!body.success) return this.send(res, 400, { error: "invalid call" });
        try {
          const result = await this.control(body.data.method, body.data.params, scope);
          return this.send(res, 200, { ok: true, result });
        } catch (e) {
          return this.send(res, 200, { ok: false, error: (e as Error).message });
        }
      }
      return this.send(res, 404, { error: "not found" });
    } catch (e) {
      this.log.warn("local api error", { err: (e as Error).message });
      return this.send(res, 400, { error: (e as Error).message });
    }
  }

  private async handlePlugin(req: http.IncomingMessage, res: http.ServerResponse, p: string) {
    const b = this.bridge;
    if (!b) return this.send(res, 503, { error: "no active project session in Rojo Nexus" });
    if (p === "/plugin/pair" && req.method === "POST") {
      const r = PairReq.safeParse(await this.readBody(req));
      if (!r.success) return this.send(res, 400, { error: "invalid pairing request" });
      return this.send(res, 200, b.requestPair(r.data));
    }
    if (p.startsWith("/plugin/pair/") && req.method === "GET") {
      return this.send(res, 200, b.pairStatus(p.slice("/plugin/pair/".length)));
    }
    const sess = b.authenticate(String(req.headers["x-nexus-session"] ?? ""), String(req.headers["x-nexus-token"] ?? ""));
    if (!sess) return this.send(res, 401, { error: "not paired", repair: true });
    switch (p) {
      case "/plugin/hello": {
        const r = Hello.safeParse(await this.readBody(req));
        if (!r.success) return this.send(res, 400, { error: "invalid hello" });
        const out = b.heartbeat(sess, r.data);
        return this.send(res, 200, { ...out, status: b.status() });
      }
      case "/plugin/poll":
        return this.send(res, 200, await b.poll(sess));
      case "/plugin/inventory": {
        const r = Inventory.safeParse(await this.readBody(req));
        if (!r.success) return this.send(res, 400, { error: "invalid inventory" });
        await b.receiveInventory(sess, r.data.items);
        return this.send(res, 200, { ok: true });
      }
      case "/plugin/change": {
        const r = Change.safeParse(await this.readBody(req));
        if (!r.success) return this.send(res, 400, { error: "invalid change" });
        await b.receiveChange(sess, r.data.item);
        return this.send(res, 200, { ok: true });
      }
      case "/plugin/result": {
        const r = Results.safeParse(await this.readBody(req));
        if (!r.success) return this.send(res, 400, { error: "invalid result" });
        for (const x of r.data.results) await b.receiveResult(sess, x);
        return this.send(res, 200, { ok: true });
      }
      case "/plugin/manifest": {
        const body = (await this.readBody(req)) as { manifest?: unknown };
        b.receiveManifest(sess, body.manifest ?? null);
        return this.send(res, 200, { ok: true });
      }
      case "/plugin/status":
        return this.send(res, 200, b.status());
      case "/plugin/command": {
        const body = (await this.readBody(req)) as { action?: string };
        if (body.action === "pause") b.setPaused(true);
        else if (body.action === "resume") b.setPaused(false);
        else if (body.action === "check") b.requestInventory();
        return this.send(res, 200, { ok: true, status: b.status() });
      }
    }
    return this.send(res, 404, { error: "not found" });
  }
}
