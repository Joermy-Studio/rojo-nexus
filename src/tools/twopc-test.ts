import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { NexusApp } from "../core/app";

type Role = "host" | "remote";
const STEP_TIMEOUT = 120_000;

interface StepResult {
  step: string;
  ok: boolean;
  ms: number;
  detail?: string;
}

function sha(s: string) {
  return crypto.createHash("sha256").update(s).digest("hex").slice(0, 16);
}

async function waitFor(cond: () => boolean | Promise<boolean>, label: string, timeout = STEP_TIMEOUT) {
  const t = Date.now();
  for (;;) {
    if (await cond()) return Date.now() - t;
    if (Date.now() - t > timeout) throw new Error(`timeout: ${label}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

class Runner {
  results: StepResult[] = [];
  constructor(public role: Role, public root: string, public app: NexusApp) {}
  file(rel: string) {
    return path.join(this.root, ...rel.split("/"));
  }
  write(rel: string, text: string) {
    fs.mkdirSync(path.dirname(this.file(rel)), { recursive: true });
    fs.writeFileSync(this.file(rel), text);
  }
  read(rel: string): string | null {
    try {
      return fs.readFileSync(this.file(rel), "utf8");
    } catch {
      return null;
    }
  }
  other(): Role {
    return this.role === "host" ? "remote" : "host";
  }
  async mark(phase: string, waitCommitted = true) {
    const rel = `nexus-test/markers/${phase}.${this.role}.txt`;
    this.write(rel, new Date().toISOString());
    if (waitCommitted) await waitFor(() => this.app.engine!.store.remote(rel) !== null && this.synced(), `own marker ${phase} committed`);
  }
  async waitMark(phase: string) {
    await waitFor(() => this.read(`nexus-test/markers/${phase}.${this.other()}.txt`) !== null, `marker ${phase} from ${this.other()}`);
  }
  async step(name: string, fn: () => Promise<string | void>) {
    const t = Date.now();
    try {
      const d = await fn();
      this.results.push({ step: name, ok: true, ms: Date.now() - t, detail: d || undefined });
      console.log(`PASS  ${name} (${Date.now() - t} ms)${d ? " " + d : ""}`);
    } catch (e) {
      this.results.push({ step: name, ok: false, ms: Date.now() - t, detail: (e as Error).message });
      console.log(`FAIL  ${name}: ${(e as Error).message}`);
    }
  }
  synced() {
    const s = this.app.engine?.status();
    return !!s && s.state === "synchronized";
  }
}

async function scenario(r: Runner) {
  const H = r.role === "host";
  await r.step("1 host creates file, remote receives", async () => {
    if (H) r.write("src/shared/Shared.luau", "return { v = 1 }\n");
    else return `${await waitFor(() => r.read("src/shared/Shared.luau") === "return { v = 1 }\n", "file from host")} ms to arrive`;
  });
  await r.mark("p1");
  await r.waitMark("p1");
  await r.step("2 remote modifies, host receives", async () => {
    if (!H) r.write("src/shared/Shared.luau", "return { v = 2 }\n");
    else return `${await waitFor(() => r.read("src/shared/Shared.luau") === "return { v = 2 }\n", "change from remote")} ms to arrive`;
  });
  await r.mark("p2");
  await r.waitMark("p2");
  await r.step("3 remote creates script, host receives", async () => {
    if (!H) r.write("src/server/Remote.server.luau", "print('from remote')\n");
    else await waitFor(() => r.read("src/server/Remote.server.luau") === "print('from remote')\n", "script from remote");
  });
  await r.mark("p3");
  await r.waitMark("p3");
  await r.step("4 host renames, remote receives rename", async () => {
    if (H) fs.renameSync(r.file("src/server/Remote.server.luau"), r.file("src/server/Renamed.server.luau"));
    else await waitFor(() => r.read("src/server/Renamed.server.luau") === "print('from remote')\n" && r.read("src/server/Remote.server.luau") === null, "rename from host");
  });
  await r.mark("p4");
  await r.waitMark("p4");
  await r.step("5 remote deletes, host receives delete", async () => {
    if (!H) fs.rmSync(r.file("src/server/Renamed.server.luau"));
    else await waitFor(() => r.read("src/server/Renamed.server.luau") === null, "delete from remote");
  });
  await r.mark("p5");
  await r.waitMark("p5");
  await r.step("6 simultaneous edits of different files", async () => {
    r.write(`src/shared/Own_${r.role}.luau`, `return '${r.role}'\n`);
    await waitFor(() => r.read(`src/shared/Own_${r.other()}.luau`) === `return '${r.other()}'\n`, "other side's file");
  });
  await r.mark("p6");
  await r.waitMark("p6");
  const base = "return { damage = 10 }\n";
  await r.step("7a prepare shared file", async () => {
    if (H) r.write("src/shared/Damage.luau", base);
    await waitFor(() => r.read("src/shared/Damage.luau") === base && r.synced(), "base everywhere");
  });
  await r.mark("p7a");
  await r.waitMark("p7a");
  let sawConflict = false;
  const onHc = (list: Array<{ path: string }>) => {
    if (list.some((c) => c.path === "src/shared/Damage.luau")) sawConflict = true;
  };
  r.app.engine!.on("hostConflicts", onHc);
  r.app.engine!.conn.stop();
  r.write("src/shared/Damage.luau", `return { damage = ${H ? 25 : 40} }\n`);
  await r.mark("p7b", false);
  await new Promise((x) => setTimeout(x, 4000));
  r.app.engine!.conn.start();
  await r.step("7b same-line edits produce exactly one conflict, both versions kept", async () => {
    await r.waitMark("p7b");
    const resolved = "return { damage = 33 }\n";
    await waitFor(() => r.app.engine!.openConflicts().some((c) => c.path === "src/shared/Damage.luau") || sawConflict || r.read("src/shared/Damage.luau") === resolved, "conflict detected", 30000);
    const mine = r.app.engine!.openConflicts().filter((c) => c.path === "src/shared/Damage.luau");
    r.app.engine!.off("hostConflicts", onHc);
    if (mine.length) {
      const d = r.app.engine!.conflictDetails(mine[0]!.id)!;
      if (!d.local || !d.remote || d.local === d.remote) throw new Error("conflict versions incomplete");
      await r.app.engine!.resolveConflict(mine[0]!.id, "manual", "return { damage = 33 }\n");
      return "this side got the conflict (base/local/remote all kept) and resolved it with a manual merge";
    }
    await waitFor(() => r.read("src/shared/Damage.luau") === resolved, "other side resolves", 60000);
    return sawConflict ? "other side held the conflict (broadcast seen) and resolved it" : "other side resolved the conflict";
  });
  await r.step("7c both sides converge on the resolution", async () => {
    await waitFor(() => r.read("src/shared/Damage.luau") === "return { damage = 33 }\n" && r.synced(), "resolution everywhere");
  });
  await r.mark("p7c");
  await r.waitMark("p7c");
  await r.step("8 offline edits are kept and synced after reconnect", async () => {
    if (!H) {
      r.app.engine!.conn.stop();
      r.write("src/shared/Offline.luau", "return 'written offline'\n");
      await new Promise((x) => setTimeout(x, 3000));
      r.app.engine!.conn.start();
      await waitFor(() => r.read("src/shared/WhileOffline.luau") === "return 'host while remote offline'\n" && r.synced(), "catch-up after reconnect");
    } else {
      await new Promise((x) => setTimeout(x, 1000));
      r.write("src/shared/WhileOffline.luau", "return 'host while remote offline'\n");
      await waitFor(() => r.read("src/shared/Offline.luau") === "return 'written offline'\n", "offline edit from remote");
    }
  });
  await r.mark("p8");
  await r.waitMark("p8");
  await r.step("9 latency samples (10 each direction)", async () => {
    const times: number[] = [];
    for (let i = 0; i < 10; i++) {
      if (H) {
        r.write("nexus-test/ping.luau", `ping ${i}\n`);
        await waitFor(() => r.read("nexus-test/pong.luau") === `pong ${i}\n`, "pong", 30000);
      } else {
        await waitFor(() => r.read("nexus-test/ping.luau") === `ping ${i}\n`, "ping", 30000);
        r.write("nexus-test/pong.luau", `pong ${i}\n`);
      }
    }
    if (H) {
      for (let i = 10; i < 20; i++) {
        const t = Date.now();
        r.write("nexus-test/ping.luau", `ping ${i}\n`);
        await waitFor(() => r.read("nexus-test/pong.luau") === `pong ${i}\n`, "pong", 30000);
        times.push(Date.now() - t);
      }
    } else {
      for (let i = 10; i < 20; i++) {
        await waitFor(() => r.read("nexus-test/ping.luau") === `ping ${i}\n`, "ping", 30000);
        r.write("nexus-test/pong.luau", `pong ${i}\n`);
      }
    }
    if (H) {
      const s = times.slice().sort((a, b) => a - b);
      return `round trip host->remote->host: min ${s[0]} ms, median ${s[5]} ms, max ${s[9]} ms`;
    }
  });
  await r.mark("p9");
  await r.waitMark("p9");
  await r.step("10 final project state identical on both PCs", async () => {
    await waitFor(() => r.synced(), "synchronized");
    const files = (await r.app.fileList()).filter((f) => f.kind === "file" && !f.path.startsWith("nexus-test/"));
    const bad = files.filter((f) => f.state !== "synced");
    if (bad.length) throw new Error(`not synced: ${bad.map((b) => b.path + ":" + b.state).join(", ")}`);
    const digest = sha(files.map((f) => `${f.path}=${f.hash}`).sort().join("\n"));
    r.write(`nexus-test/digest.${r.role}.txt`, digest);
    await waitFor(() => r.read(`nexus-test/digest.${r.other()}.txt`) !== null, "other digest");
    const other = r.read(`nexus-test/digest.${r.other()}.txt`);
    if (other !== digest) throw new Error(`digest mismatch: ${digest} vs ${other}`);
    return `digest ${digest} on both sides`;
  });
}

async function main() {
  const [mode, invite] = process.argv.slice(2);
  if (mode !== "host" && mode !== "join") {
    console.log("usage: twopc-test host | twopc-test join <invite-code>");
    process.exit(2);
  }
  const role: Role = mode === "host" ? "host" : "remote";
  const work = fs.mkdtempSync(path.join(os.tmpdir(), `rojo-nexus-2pc-${role}-`));
  const root = path.join(work, "project");
  fs.mkdirSync(root, { recursive: true });
  const app = new NexusApp({ dataDir: path.join(work, "data"), logLevel: "info" });
  app.saveSettings({ localApiPort: 0, hostPort: 0, displayName: `${role}-${os.hostname()}`, cloudflaredPath: process.env.NEXUS_CLOUDFLARED ?? null });
  console.log(`Rojo Nexus two-PC test (${role})\nWork folder: ${work}\n`);
  const t0 = Date.now();
  if (role === "host") {
    await app.hostProject({ root, name: "TwoPcTest", network: process.env.NEXUS_TEST_NETWORK === "lan" ? "lan" : "quick", port: 0 });
    const inv = app.createInvite({ ttlMinutes: 120 });
    console.log("Send this invite code to your colleague (secret, single use, 2 h):\n");
    console.log(inv.code + "\n");
    fs.writeFileSync(path.join(work, "invite.txt"), inv.code);
    console.log("Waiting for the colleague to join...");
    await waitFor(() => (app.hostServer?.connectionCount() ?? 0) >= 2, "colleague joins", 60 * 60_000);
  } else {
    if (!invite) throw new Error("invite code missing");
    const info = app.inspectInvite(invite);
    console.log(`Joining "${info.projectName}" at ${info.url} (host fingerprint ${info.hostFingerprint})`);
    await app.joinProject({ inviteCode: invite, root, requireReview: false });
  }
  const r = new Runner(role, root, app);
  await r.step("0 connected and synchronized", async () => {
    await waitFor(() => r.synced(), "synchronized", 180_000);
    return `${app.engine!.status().url.replace(/\/\/([^.]+)\./, "//***.")} latency ${app.engine!.status().latencyMs ?? "?"} ms`;
  });
  await r.mark("p0");
  await r.waitMark("p0");
  await scenario(r);
  const passed = r.results.filter((x) => x.ok).length;
  const report = {
    role, host: os.hostname(), os: `${os.type()} ${os.release()}`, startedAt: new Date(t0).toISOString(), durationMs: Date.now() - t0,
    passed, failed: r.results.length - passed, results: r.results, tunnel: app.tunnelInfo().state, appVersion: "0.1.0",
  };
  const text = `Rojo Nexus two-PC test (${role}) on ${os.hostname()}\n${r.results.map((x) => `${x.ok ? "PASS" : "FAIL"}  ${x.step}  ${x.ms} ms ${x.detail ?? ""}`).join("\n")}\nTotal: ${passed}/${r.results.length} passed\n`;
  fs.writeFileSync(path.join(work, `report-${role}.json`), JSON.stringify(report, null, 2));
  fs.writeFileSync(path.join(work, `report-${role}.txt`), text);
  r.write(`nexus-test/report-${role}.json`, JSON.stringify(report, null, 2));
  if (role === "host") {
    try {
      await waitFor(() => r.read("nexus-test/report-remote.json") !== null, "remote report", 120_000);
      fs.copyFileSync(r.file("nexus-test/report-remote.json"), path.join(work, "report-remote.json"));
    } catch {
      console.log("Remote report did not arrive.");
    }
  } else {
    await waitFor(() => r.synced(), "report synced", 60_000).catch(() => undefined);
    await new Promise((x) => setTimeout(x, 3000));
  }
  console.log("\n" + text);
  console.log(`Reports: ${work}`);
  await app.shutdown();
  process.exit(report.failed ? 1 : 0);
}

main().catch((e) => {
  console.error("Test aborted:", (e as Error).message);
  process.exit(1);
});
