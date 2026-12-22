import { describe, it, expect, beforeAll, afterAll } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { NexusApp } from "../../src/core/app";
import { callInstance, findInstance } from "../../src/core/control-client";
import { tmpDir, waitFor, write, read } from "../helpers";
import { FakeStudio } from "../fakeplugin";

describe("app level: host/join, studio bridge, control API, MCP", () => {
  let base: string;
  let host: NexusApp;
  let joiner: NexusApp;
  let rootA: string;
  let rootB: string;
  let studio: FakeStudio;

  beforeAll(async () => {
    base = tmpDir("nexus-app-");
    rootA = path.join(base, "A");
    rootB = path.join(base, "B");
    fs.mkdirSync(path.join(rootA, "src", "server"), { recursive: true });
    write(rootA, "src/server/Main.server.luau", "print('main')\n");
    write(rootA, "src/shared/Config.luau", "return { speed = 16 }\n");
    host = new NexusApp({ dataDir: path.join(base, "dataA"), logLevel: "warn" });
    host.saveSettings({ localApiPort: 0, hostPort: 0, displayName: "Host Dev", autoApproveStudioPairing: true });
    await host.hostProject({ root: rootA, name: "AppTest", network: "localhost", port: 0 });
    joiner = new NexusApp({ dataDir: path.join(base, "dataB"), logLevel: "warn" });
    joiner.saveSettings({ localApiPort: 0, displayName: "Remote Dev" });
    const inv = host.createInvite({ ttlMinutes: 10 });
    await joiner.joinProject({ inviteCode: inv.code, root: rootB, requireReview: true });
    await waitFor(() => joiner.engine?.status().state === "synchronized", 20000, "joiner synchronized");
    await waitFor(() => read(rootB, "src/server/Main.server.luau") === "print('main')\n", 10000, "initial files");
  }, 60000);

  afterAll(async () => {
    studio?.stop();
    await joiner?.shutdown();
    await host?.shutdown();
  });

  it("invite cannot be reused and is redacted from logs", async () => {
    const inv = host.createInvite({ ttlMinutes: 10 });
    expect(inv.code.startsWith("nexus1.")).toBe(true);
    host.log.info(`test log line with ${inv.code}`);
    await new Promise((r) => setTimeout(r, 200));
    const logText = fs.readFileSync(path.join(host.dataDir, "logs", "nexus.log"), "utf8");
    expect(logText).not.toContain(inv.code);
  });

  it("join with existing local files shows a review and makes a backup first", async () => {
    const rootC = path.join(base, "C");
    write(rootC, "src/shared/Config.luau", "return { speed = 99 }\n");
    write(rootC, "src/shared/LocalOnly.luau", "return 'c'\n");
    const third = new NexusApp({ dataDir: path.join(base, "dataC"), logLevel: "warn" });
    third.saveSettings({ localApiPort: 0, displayName: "Third Dev" });
    let plan: any = null;
    third.on("engine:joinPlan", (p) => (plan = p));
    await third.joinProject({ inviteCode: host.createInvite({}).code, root: rootC, requireReview: true });
    await waitFor(() => plan !== null, 15000, "join plan");
    expect(plan.differ).toContain("src/shared/Config.luau");
    expect(plan.localOnly).toContain("src/shared/LocalOnly.luau");
    expect(plan.download).toContain("src/server/Main.server.luau");
    expect(read(rootC, "src/server/Main.server.luau")).toBeNull();
    third.engine!.confirmJoin(true);
    await waitFor(() => read(rootC, "src/server/Main.server.luau") === "print('main')\n", 15000, "download after confirm");
    expect(read(rootC, "src/shared/Config.luau")).toBe("return { speed = 99 }\n");
    await waitFor(() => third.engine!.openConflicts().length === 1, 15000, "create/create conflict recorded");
    expect(third.engine!.listBackups().some((b) => b.name.includes("before-initial-join"))).toBe(true);
    await waitFor(() => read(rootA, "src/shared/LocalOnly.luau") === "return 'c'\n", 15000, "local-only file uploaded");
    await third.shutdown();
  }, 60000);

  it("studio bridge: pairing, place link, writer lease, files -> studio, studio -> files", async () => {
    const idle = await joiner.engine!.studioLease(true);
    expect(idle.holderClientId).toBeNull();
    expect(await joiner.engine!.studioLease(true)).toEqual(idle);
    const port = host.localApi!.port;
    studio = new FakeStudio(port, 4242);
    await studio.pair();
    await studio.hello();
    expect(host.bridge!.state()).toBe("needs_link");
    const inst = findInstance(rootA, host.dataDir)!;
    await callInstance(inst, "studio.linkPlace", { placeId: 4242 }, true);
    await callInstance(inst, "studio.confirmOverlap", { confirmed: true }, true);
    await studio.run();
    await waitFor(() => host.bridge!.state() === "writer", 20000, "writer lease");
    const active = await host.engine!.studioLease(true);
    expect(active.holderClientId).toBeTruthy();
    expect(await joiner.engine!.studioLease(true)).toEqual(active);
    await waitFor(() => studio.dm.get("ServerScriptService.Main")?.source === "print('main')\n", 10000, "script created in studio");
    expect(studio.dm.get("ServerScriptService.Main")?.className).toBe("Script");
    expect(studio.dm.get("ReplicatedStorage.Config")?.className).toBe("ModuleScript");
    write(rootB, "src/shared/Config.luau", "return { speed = 20 }\n");
    await waitFor(() => studio.dm.get("ReplicatedStorage.Config")?.source === "return { speed = 20 }\n", 15000, "remote change in studio");
    await waitFor(() => host.bridge!.appliedRevision === host.engine!.store.lastRevision(), 10000, "studio applied revision caught up");
    await studio.studioEdit(["ReplicatedStorage", "Config"], "ModuleScript", "return { speed = 30 }\n");
    await waitFor(() => read(rootA, "src/shared/Config.luau") === "return { speed = 30 }\n", 15000, "studio edit in host files");
    await waitFor(() => read(rootB, "src/shared/Config.luau") === "return { speed = 30 }\n", 15000, "studio edit on remote PC");
    const hist = host.hostStore!.history({ path: "src/shared/Config.luau", limit: 5 });
    expect(hist[0]!.origin).toBe("studio");
    await studio.studioEdit(["ServerScriptService", "Spawner"], "Script", "print('spawn')\n");
    await waitFor(() => read(rootB, "src/server/Spawner.server.luau") === "print('spawn')\n", 15000, "studio-created script as file");
    const appliedBefore = studio.applied.length;
    await new Promise((r) => setTimeout(r, 2000));
    expect(studio.applied.length).toBe(appliedBefore);
  }, 90000);

  it("studio: wrong place stops writes; playtest pauses writes", async () => {
    studio.placeId = 999;
    await studio.hello();
    expect(host.bridge!.state()).toBe("wrong_place");
    write(rootA, "src/shared/WrongPlace.luau", "return 1\n");
    await new Promise((r) => setTimeout(r, 1500));
    expect(studio.dm.has("ReplicatedStorage.WrongPlace")).toBe(false);
    studio.placeId = 4242;
    await studio.hello();
    await waitFor(() => studio.dm.has("ReplicatedStorage.WrongPlace"), 20000, "applied after correct place");
    const play = new FakeStudio(host.localApi!.port, 4242, "playtest");
    play.session = studio.session;
    play.token = studio.token;
    await play.hello();
    expect(host.bridge!.state()).toBe("playtest_paused");
    write(rootA, "src/shared/DuringPlay.luau", "return 2\n");
    await new Promise((r) => setTimeout(r, 1500));
    expect(studio.dm.has("ReplicatedStorage.DuringPlay")).toBe(false);
    await waitFor(() => studio.dm.get("ReplicatedStorage.DuringPlay")?.source === "return 2\n", 25000, "applied after playtest window");
  }, 60000);

  it("control API: agent scope can coordinate but not administrate", async () => {
    const inst = findInstance(rootB, joiner.dataDir)!;
    expect(inst).toBeTruthy();
    const lock = (await callInstance(inst, "locks.request", { path: "src/shared/Config.luau", scope: "file", ttlSeconds: 120, agent: "claude-B" })) as any;
    expect(lock.granted).toBe(true);
    const instA = findInstance(rootA, host.dataDir)!;
    const avail = (await callInstance(instA, "file.availability", { path: "src/shared/Config.luau" })) as any;
    expect(avail.available).toBe(false);
    expect(avail.lockedBy.ownerLabel).toBe("claude-B");
    write(rootA, "src/shared/Config.luau", "return { speed = 'host while locked' }\n");
    await waitFor(() => host.engine!.store.allBlocked().some((b) => b.code === "LOCKED"), 10000, "host edit blocked by lock");
    expect(read(rootA, "src/shared/Config.luau")).toBe("return { speed = 'host while locked' }\n");
    await callInstance(inst, "locks.release", { lockId: lock.lock.lockId });
    await waitFor(() => read(rootB, "src/shared/Config.luau") === "return { speed = 'host while locked' }\n", 15000, "blocked edit goes through after release");
    const task = (await callInstance(inst, "tasks.create", { title: "Zombie AI", feature: "zombies", files: ["src/server/Zombies"], agent: "claude-B" })) as any;
    await callInstance(inst, "tasks.claim", { taskId: task.taskId, agent: "claude-B" });
    await waitFor(() => host.engine!.tasks.some((t) => t.taskId === task.taskId && t.ownerLabel === "claude-B"), 5000, "task visible on host");
    await callInstance(inst, "messages.send", { body: "I am changing DamageService", agent: "claude-B" });
    await waitFor(() => host.engine!.messages.some((m) => m.body === "I am changing DamageService"), 5000, "message delivered");
    await expect(callInstance(inst, "invites.create", {})).rejects.toThrow(/admin/);
    await expect(callInstance(inst, "restore.file", { path: "x", revision: 1 })).rejects.toThrow(/admin/);
    const req = (await callInstance(inst, "restore.request", { path: "src/shared/Config.luau", revision: 2, agent: "claude-B" })) as any;
    expect(req.requestId).toBeTruthy();
  }, 60000);

  it("MCP server over stdio lists tools and answers get_project_status", async () => {
    const script = path.resolve(__dirname, "../../dist/mcp/server.js");
    expect(fs.existsSync(script)).toBe(true);
    const child = spawn(process.execPath, [script], { cwd: rootB, env: { ...process.env, NEXUS_DATA_DIR: joiner.dataDir, NEXUS_PROJECT_DIR: rootB }, stdio: ["pipe", "pipe", "pipe"] });
    const replies: any[] = [];
    let buf = "";
    child.stdout.on("data", (d) => {
      buf += d.toString();
      let i;
      while ((i = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        if (line) replies.push(JSON.parse(line));
      }
    });
    const send = (m: unknown) => child.stdin.write(JSON.stringify(m) + "\n");
    send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } } });
    await waitFor(() => replies.some((r) => r.id === 1), 10000, "initialize");
    send({ jsonrpc: "2.0", method: "notifications/initialized" });
    send({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
    await waitFor(() => replies.some((r) => r.id === 2), 10000, "tools/list");
    const tools = replies.find((r) => r.id === 2).result.tools.map((t: any) => t.name);
    for (const n of ["get_project_status", "request_file_lock", "get_conflicts", "get_studio_manifest", "request_restore", "send_agent_message"]) expect(tools).toContain(n);
    send({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "get_sync_status", arguments: {} } });
    await waitFor(() => replies.some((r) => r.id === 3), 10000, "tools/call");
    const res = replies.find((r) => r.id === 3).result;
    expect(res.isError).toBeFalsy();
    expect(JSON.parse(res.content[0].text).connection).toBe("connected");
    child.kill();
    fs.writeFileSync(path.join(base, "mcp-tools.json"), JSON.stringify(tools));
    const spec = [
      "get_project_status", "get_project_manifest", "get_connected_developers", "get_active_agents", "get_project_revision", "get_recent_changes", "get_sync_status", "get_studio_status",
      "create_task", "claim_task", "update_task", "complete_task", "release_task", "get_active_tasks", "get_task_dependencies", "send_agent_message", "get_agent_messages",
      "request_file_lock", "request_directory_lock", "renew_lock", "release_lock", "get_file_locks", "check_file_availability", "get_file_revision", "get_file_history", "get_changed_files",
      "get_conflicts", "get_conflict_details", "propose_conflict_resolution", "resolve_conflict", "verify_project_consistency",
      "get_studio_manifest", "get_instance_tree", "get_script_mapping", "get_script_source", "get_studio_sync_status", "get_pending_studio_changes", "request_supported_studio_operation",
      "create_snapshot", "list_snapshots", "preview_restore", "request_restore",
    ];
    expect(spec.filter((n) => !tools.includes(n))).toEqual([]);
  }, 30000);

  it("PreToolUse hook blocks a locked file and allows a free one", async () => {
    const instB = findInstance(rootB, joiner.dataDir)!;
    const lock = (await callInstance(instB, "locks.request", { path: "src/server/Main.server.luau", scope: "file", ttlSeconds: 60, agent: "claude-B" })) as any;
    expect(lock.granted).toBe(true);
    await waitFor(() => host.engine!.locks.length > 0, 5000, "lock visible on host");
    const hook = path.resolve(__dirname, "../../dist/hooks/pretooluse.js");
    const run = (file: string) =>
      new Promise<{ code: number; err: string }>((resolve) => {
        const c = spawn(process.execPath, [hook], { env: { ...process.env, NEXUS_DATA_DIR: host.dataDir } });
        let err = "";
        c.stderr.on("data", (d) => (err += d));
        c.on("exit", (code) => resolve({ code: code ?? -1, err }));
        c.stdin.end(JSON.stringify({ tool_name: "Edit", tool_input: { file_path: path.join(rootA, file) }, cwd: rootA }));
      });
    const blocked = await run("src/server/Main.server.luau");
    expect(blocked.code).toBe(2);
    expect(blocked.err).toContain("locked by");
    const free = await run("src/shared/WrongPlace.luau");
    expect(free.code).toBe(0);
    await callInstance(instB, "locks.release", { lockId: lock.lock.lockId });
  }, 30000);
});
