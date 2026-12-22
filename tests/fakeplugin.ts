import http from "node:http";

export class FakeStudio {
  dm = new Map<string, { className: string; source?: string }>();
  lastKnown = new Map<string, string>();
  session: string | null = null;
  token: string | null = null;
  role = "none";
  generation = 0;
  roots: Array<{ instancePath: string[]; isFile: boolean }> = [];
  applied: string[] = [];
  private stopped = false;
  status: Record<string, unknown> = {};

  constructor(public port: number, public placeId = 4242, public mode: "edit" | "playtest" = "edit") {}

  req(method: string, path: string, body?: unknown, timeout = 40000): Promise<{ code: number; body: any }> {
    return new Promise((resolve, reject) => {
      const data = body === undefined ? undefined : JSON.stringify(body);
      const headers: Record<string, string> = { "content-type": "application/json" };
      if (this.session && this.token) {
        headers["x-nexus-session"] = this.session;
        headers["x-nexus-token"] = this.token;
      }
      const r = http.request({ host: "127.0.0.1", port: this.port, path, method, headers, timeout }, (res) => {
        let b = "";
        res.on("data", (c) => (b += c));
        res.on("end", () => resolve({ code: res.statusCode ?? 0, body: b ? JSON.parse(b) : null }));
      });
      r.on("error", reject);
      r.on("timeout", () => r.destroy(new Error("timeout")));
      r.end(data);
    });
  }

  key(p: string[]) {
    return p.join(".");
  }

  set(path: string[], className: string, source?: string) {
    for (let i = 1; i < path.length; i++) {
      const k = this.key(path.slice(0, i));
      if (i > 1 && !this.dm.has(k)) this.dm.set(k, { className: "Folder" });
    }
    this.dm.set(this.key(path), { className, source });
  }

  inventory() {
    const items: Array<{ path: string[]; className: string; source?: string }> = [];
    for (const [k, v] of this.dm) {
      const p = k.split(".");
      if (!this.roots.some((r) => r.instancePath.every((s, i) => p[i] === s) && p.length >= r.instancePath.length)) continue;
      if (v.source !== undefined) this.lastKnown.set(k, v.source);
      items.push({ path: p, className: v.className, source: v.source });
    }
    return items;
  }

  async pair(): Promise<void> {
    const r = await this.req("POST", "/plugin/pair", { placeId: this.placeId, gameId: 1, placeName: "FakePlace", studioSessionId: "fake-session-1", pluginVersion: "test", mode: this.mode });
    const pairId = r.body.pairId;
    for (let i = 0; i < 100; i++) {
      const s = await this.req("GET", `/plugin/pair/${pairId}`);
      if (s.body.status === "approved") {
        this.session = s.body.sessionId;
        this.token = s.body.token;
        return;
      }
      await new Promise((r) => setTimeout(r, 100));
    }
    throw new Error("pairing not approved");
  }

  async hello() {
    const r = await this.req("POST", "/plugin/hello", { placeId: this.placeId, gameId: 1, placeName: "FakePlace", mode: this.mode });
    if (r.body?.status) {
      this.status = r.body.status;
      this.roots = r.body.status.roots;
      this.role = r.body.status.role;
    }
    if (r.body?.needInventory) await this.sendInventory();
    return r;
  }

  async sendInventory() {
    await this.req("POST", "/plugin/inventory", { items: this.inventory() });
  }

  apply(c: any): any {
    const k = this.key(c.path);
    const ex = this.dm.get(k);
    if (c.type === "ensureFolder" || c.type === "createInstance") {
      if (ex && ex.className !== c.className) return { cmdId: c.cmdId, ok: false, error: "class clash" };
      this.set(c.path, c.className);
      return { cmdId: c.cmdId, ok: true };
    }
    if (c.type === "upsert") {
      if (ex?.source !== undefined && this.lastKnown.has(k) && ex.source !== this.lastKnown.get(k)) return { cmdId: c.cmdId, ok: false, error: "studio_changed", source: ex.source, className: ex.className };
      if (ex && ex.className !== c.className && !c.replaceClass) return { cmdId: c.cmdId, ok: false, error: "class mismatch" };
      this.set(c.path, c.className, c.source);
      this.lastKnown.set(k, c.source);
      this.applied.push(k);
      return { cmdId: c.cmdId, ok: true };
    }
    if (c.type === "delete") {
      if (!ex) return { cmdId: c.cmdId, ok: true };
      if (ex.className === "Folder" && [...this.dm.keys()].some((x) => x.startsWith(k + "."))) return { cmdId: c.cmdId, ok: false, error: "folder not empty" };
      this.dm.delete(k);
      this.lastKnown.delete(k);
      return { cmdId: c.cmdId, ok: true };
    }
    return { cmdId: c.cmdId, ok: false, error: "unknown" };
  }

  async studioEdit(path: string[], className: string, source: string) {
    this.set(path, className, source);
    this.lastKnown.set(this.key(path), source);
    await this.req("POST", "/plugin/change", { item: { path, className, source } });
  }

  async run() {
    this.stopped = false;
    void (async () => {
      while (!this.stopped) {
        await this.hello().catch(() => undefined);
        await new Promise((r) => setTimeout(r, 500));
      }
    })();
    void (async () => {
      while (!this.stopped) {
        try {
          const r = await this.req("GET", "/plugin/poll");
          if (r.code !== 200) {
            await new Promise((x) => setTimeout(x, 300));
            continue;
          }
          this.role = r.body.role;
          this.generation = r.body.generation;
          if (r.body.needInventory) await this.sendInventory();
          const cmds = r.body.commands ?? [];
          if (cmds.length) {
            const results = cmds.map((c: any) => (c.generation === this.generation && this.role === "writer" ? this.apply(c) : { cmdId: c.cmdId, ok: false, error: "stale" }));
            await this.req("POST", "/plugin/result", { results });
          }
        } catch {
          await new Promise((x) => setTimeout(x, 300));
        }
      }
    })();
  }

  stop() {
    this.stopped = true;
  }
}
