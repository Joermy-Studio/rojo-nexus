#!/usr/bin/env node
import path from "node:path";
import readline from "node:readline";
import { NexusApp, type NetworkMode } from "../core/app";
import { findInstance, callInstance, listInstances } from "../core/control-client";
import { setupClaude, removeClaudeSetup } from "../core/claude-setup";
import { installPlugin, pluginInstallPath } from "../core/plugin-install";
import { downloadCloudflared } from "../core/tunnel";
import { Logger } from "../core/log";

const HELP = `Rojo Nexus CLI

Session (runs in the foreground until Ctrl+C):
  nexus host <folder> [--name N] [--network quick|lan|localhost|manual] [--port P] [--public-url wss://..] [--invite-ttl MIN]
  nexus join <invite-code> <folder> [--yes]
  nexus open <projectId>          re-open a known project
  nexus projects                  list known projects

Talk to a running instance (desktop app or CLI):
  nexus status
  nexus invite [--ttl MIN] [--role developer|viewer]
  nexus call <method> [json-params]     e.g. nexus call locks.list
  nexus instances

Setup:
  nexus claude-setup <folder> [--hooks]   write .mcp.json + CLAUDE.md section (+ optional hooks)
  nexus claude-remove <folder>
  nexus plugin-install                    copy the Studio plugin into Roblox's Plugins folder
  nexus cloudflared-download

Global options: --data-dir DIR  --log debug|info|warn|error  --local-api-port P  --name-display NAME
`;

function parseArgs(argv: string[]) {
  const pos: string[] = [];
  const flags: Record<string, string | boolean> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a.startsWith("--")) {
      const k = a.slice(2);
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith("--")) {
        flags[k] = next;
        i++;
      } else flags[k] = true;
    } else pos.push(a);
  }
  return { pos, flags };
}

function ask(q: string): Promise<string> {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((r) => rl.question(q, (a) => {
    rl.close();
    r(a);
  }));
}

async function runSession(app: NexusApp, start: () => Promise<unknown>, flags: Record<string, string | boolean>) {
  let stopping = false;
  const stop = async () => {
    if (stopping) return;
    stopping = true;
    console.log("\nStopping session...");
    await app.shutdown();
    process.exit(0);
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  app.on("notify", (n) => console.log(`[${n.kind}] ${n.title}: ${n.body}`));
  app.on("engine:activity", (a) => {
    if (/^(commit|conflict|guard|join|rejected|studio)/.test(a.kind)) console.log(`${a.ts.slice(11, 19)} ${a.kind.padEnd(22)} ${a.path ?? ""}${a.revision ? " r" + a.revision : ""}${a.actor ? " (" + a.actor + ")" : ""}`);
  });
  app.on("engine:joinPlan", async (p) => {
    console.log(`\nInitial join review: host revision ${p.hostRevision}`);
    console.log(`  download from host: ${p.download.length}\n  identical: ${p.identical.length}\n  different (kept as conflicts, nothing overwritten): ${p.differ.length}\n  only local (will be uploaded): ${p.localOnly.length}`);
    for (const f of p.differ.slice(0, 20)) console.log(`    differs: ${f}`);
    for (const f of p.localOnly.slice(0, 20)) console.log(`    local only: ${f}`);
    const ok = flags.yes === true || (await ask("A backup of the local folder is made first. Continue? [y/N] ")).trim().toLowerCase().startsWith("y");
    app.engine?.confirmJoin(ok);
  });
  app.on("engine:guard", async (g) => {
    console.log(`\nDestructive operation guard: ${g.deletes.length} deletions held back. Backup: ${g.backupDir}`);
    const ok = (await ask("Propagate these deletions to everyone? [y/N] ")).trim().toLowerCase().startsWith("y");
    await app.engine?.resolveGuard(ok);
  });
  app.on("studio", (s) => {
    if (s.pendingPairs?.length && flags["approve-studio"]) for (const p of s.pendingPairs) app.bridge?.approvePair(p.pairId);
  });
  await start();
  let last = "";
  setInterval(() => {
    const s = app.engine?.status();
    if (!s) return;
    const line = `state=${s.state} rev=${s.lastRevision}/${s.headRevision} pending=${s.dirty + s.inflight} conflicts=${s.conflicts}${s.connectionError ? " err=" + s.connectionError : ""} studio=${app.bridge?.state() ?? "-"}`;
    if (line !== last) console.log(line);
    last = line;
  }, 1000);
}

async function main() {
  const { pos, flags } = parseArgs(process.argv.slice(2));
  const cmd = pos[0];
  const dataDir = typeof flags["data-dir"] === "string" ? path.resolve(flags["data-dir"]) : undefined;
  if (!cmd || cmd === "help" || flags.help) {
    console.log(HELP);
    return;
  }
  const mkApp = () => {
    const app = new NexusApp({ dataDir, logLevel: (flags.log as never) ?? undefined, echo: flags.verbose === true });
    if (typeof flags["local-api-port"] === "string") app.saveSettings({ localApiPort: Number(flags["local-api-port"]) });
    if (typeof flags["name-display"] === "string") app.saveSettings({ displayName: flags["name-display"] });
    return app;
  };
  switch (cmd) {
    case "host": {
      const folder = pos[1];
      if (!folder) throw new Error("usage: nexus host <folder>");
      const app = mkApp();
      await runSession(app, async () => {
        const cfg = await app.hostProject({ root: folder, name: flags.name as string | undefined, network: (flags.network as NetworkMode) ?? undefined, port: flags.port ? Number(flags.port) : undefined, publicUrl: (flags["public-url"] as string) ?? undefined });
        console.log(`Hosting "${cfg.name}" (${cfg.projectId}) from ${cfg.root}`);
        console.log(`Network: ${cfg.network.mode}  public address: ${app.publicUrl ?? "(none)"}`);
        if (app.publicUrl) {
          const inv = app.createInvite({ ttlMinutes: Number(flags["invite-ttl"] ?? 120) });
          console.log(`\nInvite code (secret, valid until ${inv.expiresAt}, single use):\n${inv.code}\n`);
        }
        app.on("tunnel", (t) => {
          if (t.state === "running" && t.wssUrl) console.log(`Tunnel address: ${t.wssUrl}\nAddress code for already joined developers: ${app.addressCode()}`);
        });
      }, flags);
      return;
    }
    case "join": {
      const [, code, folder] = pos;
      if (!code || !folder) throw new Error("usage: nexus join <invite-code> <folder>");
      const app = mkApp();
      const info = app.inspectInvite(code);
      console.log(`Project "${info.projectName}" (${info.projectId})\nHost address: ${info.url}\nHost fingerprint: ${info.hostFingerprint}\nInvite valid until: ${info.expiresAt}`);
      if (info.expired) throw new Error("invite expired");
      await runSession(app, () => app.joinProject({ inviteCode: code, root: folder, requireReview: true }), flags);
      return;
    }
    case "open": {
      const app = mkApp();
      await runSession(app, () => app.openProject(pos[1] ?? app.settings.lastProjectId ?? ""), flags);
      return;
    }
    case "projects": {
      const app = mkApp();
      for (const p of app.listProjects()) console.log(`${p.projectId}  ${p.mode.padEnd(6)} ${p.name}  ${p.root}`);
      await app.shutdown();
      return;
    }
    case "instances":
      for (const i of listInstances(dataDir)) console.log(`pid ${i.pid} port ${i.port} ${i.projectName ?? ""} ${i.root ?? ""}`);
      return;
    case "status":
    case "invite":
    case "call": {
      const inst = findInstance(process.cwd(), dataDir) ?? listInstances(dataDir)[0];
      if (!inst) throw new Error("no running Rojo Nexus instance found");
      let method = "status";
      let params: Record<string, unknown> = {};
      if (cmd === "invite") {
        method = "invites.create";
        params = { ttlMinutes: Number(flags.ttl ?? 60), role: flags.role ?? "developer", maxUses: Number(flags.uses ?? 1) };
      }
      if (cmd === "call") {
        method = pos[1] ?? "status";
        params = pos[2] ? JSON.parse(pos[2]) : {};
      }
      const r = await callInstance(inst, method, params, true);
      console.log(typeof r === "string" ? r : JSON.stringify(r, null, 2));
      return;
    }
    case "claude-setup": {
      const r = setupClaude(path.resolve(pos[1] ?? "."), { hooks: flags.hooks === true, cliPath: process.argv[1]! });
      console.log(JSON.stringify(r, null, 2));
      return;
    }
    case "claude-remove":
      console.log(JSON.stringify(removeClaudeSetup(path.resolve(pos[1] ?? ".")), null, 2));
      return;
    case "plugin-install": {
      const r = installPlugin();
      console.log(`Installed ${r.file} (${r.bytes} bytes). Restart Roblox Studio or use Plugins > Manage Plugins.`);
      console.log(`Plugins folder: ${pluginInstallPath()}`);
      return;
    }
    case "cloudflared-download": {
      const dest = typeof flags.dest === "string" ? flags.dest : path.join(new NexusApp({ dataDir }).dataDir, "bin");
      const r = await downloadCloudflared(dest, new Logger(null, "info", 1, 1, true).child("download"));
      console.log(JSON.stringify(r, null, 2));
      return;
    }
    default:
      console.log(HELP);
      process.exitCode = 1;
  }
}

main().catch((e) => {
  console.error(`Error: ${(e as Error).message}`);
  process.exit(1);
});
