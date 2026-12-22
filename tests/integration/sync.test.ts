import { describe, it, expect, afterAll, beforeAll } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { startHarness, waitFor, write, read, converged, manifest, type Harness } from "../helpers";

describe("two-client file sync through a host (spec 24.2)", () => {
  let h: Harness;
  beforeAll(async () => {
    h = await startHarness();
    await waitFor(() => h.b.status().state === "synchronized", 20000, "B joined");
  }, 60000);
  afterAll(async () => {
    await h?.close();
  });

  it("1-2: A creates a file, B receives it", async () => {
    write(h.rootA, "src/server/WaveManager.server.luau", "print('wave v1')\n");
    await waitFor(() => read(h.rootB, "src/server/WaveManager.server.luau") === "print('wave v1')\n", 10000, "B got file");
  });

  it("3-4: B modifies, A receives", async () => {
    write(h.rootB, "src/server/WaveManager.server.luau", "print('wave v2')\n");
    await waitFor(() => read(h.rootA, "src/server/WaveManager.server.luau") === "print('wave v2')\n", 10000, "A got change");
  });

  it("5-6: A renames, B receives the rename", async () => {
    fs.renameSync(path.join(h.rootA, "src/server/WaveManager.server.luau"), path.join(h.rootA, "src/server/Waves.server.luau"));
    await waitFor(() => read(h.rootB, "src/server/Waves.server.luau") === "print('wave v2')\n" && read(h.rootB, "src/server/WaveManager.server.luau") === null, 10000, "B got rename");
    const hist = h.store.history({ limit: 5 });
    expect(hist.some((o) => o.kind === "FILE_RENAME")).toBe(true);
  });

  it("7-8: B deletes, A receives the delete", async () => {
    fs.rmSync(path.join(h.rootB, "src/server/Waves.server.luau"));
    await waitFor(() => read(h.rootA, "src/server/Waves.server.luau") === null, 10000, "A got delete");
  });

  it("9: both edit different files", async () => {
    write(h.rootA, "src/shared/A.luau", "return 'a'\n");
    write(h.rootB, "src/shared/B.luau", "return 'b'\n");
    await converged(h);
    expect(read(h.rootA, "src/shared/B.luau")).toBe("return 'b'\n");
    expect(read(h.rootB, "src/shared/A.luau")).toBe("return 'a'\n");
  });

  it("10a: both edit the same file in different lines -> automatic three-way merge", async () => {
    const base = ["local M = {}", "M.a = 1", "M.b = 2", "M.c = 3", "M.d = 4", "M.e = 5", "return M", ""].join("\n");
    write(h.rootA, "src/shared/Config.luau", base);
    await waitFor(() => read(h.rootB, "src/shared/Config.luau") === base, 10000, "B got base");
    await converged(h);
    h.a.pause(true);
    h.b.pause(true);
    write(h.rootA, "src/shared/Config.luau", base.replace("M.a = 1", "M.a = 100"));
    write(h.rootB, "src/shared/Config.luau", base.replace("M.e = 5", "M.e = 500"));
    await new Promise((r) => setTimeout(r, 300));
    h.a.pause(false);
    h.b.pause(false);
    await converged(h, 20000);
    const merged = read(h.rootA, "src/shared/Config.luau")!;
    expect(merged).toContain("M.a = 100");
    expect(merged).toContain("M.e = 500");
    expect(h.store.history({ limit: 10 }).some((o) => o.merged)).toBe(true);
  });

  it("10b: both edit the same line -> conflict, no version lost, resolution converges", async () => {
    const base = "return { damage = 10 }\n";
    write(h.rootA, "src/shared/Damage.luau", base);
    await waitFor(() => read(h.rootB, "src/shared/Damage.luau") === base, 10000, "B got base");
    await converged(h);
    h.a.pause(true);
    h.b.pause(true);
    write(h.rootA, "src/shared/Damage.luau", "return { damage = 25 }\n");
    write(h.rootB, "src/shared/Damage.luau", "return { damage = 40 }\n");
    await new Promise((r) => setTimeout(r, 300));
    h.a.pause(false);
    await waitFor(() => h.a.status().state === "synchronized", 10000, "A committed first");
    h.b.pause(false);
    await waitFor(() => h.b.openConflicts().length === 1, 10000, "B sees conflict");
    expect(read(h.rootB, "src/shared/Damage.luau")).toBe("return { damage = 40 }\n");
    expect(read(h.rootA, "src/shared/Damage.luau")).toBe("return { damage = 25 }\n");
    const c = h.b.openConflicts()[0]!;
    const d = h.b.conflictDetails(c.id)!;
    expect(d.base).toBe(base);
    expect(d.remote).toBe("return { damage = 25 }\n");
    expect(d.local).toBe("return { damage = 40 }\n");
    expect(h.store.conflicts().length).toBe(1);
    write(h.rootA, "src/shared/Other.luau", "return 1\n");
    await waitFor(() => read(h.rootB, "src/shared/Other.luau") === "return 1\n", 10000, "unrelated file still syncs");
    await h.b.resolveConflict(c.id, "manual", "return { damage = 33 }\n");
    await converged(h);
    expect(read(h.rootA, "src/shared/Damage.luau")).toBe("return { damage = 33 }\n");
    expect(h.store.conflicts().length).toBe(0);
  });

  it("11-17: offline client edits, online client edits same file, reconnect detects conflict, resolved, converges", async () => {
    write(h.rootA, "src/server/Offline.luau", "v = 1\n");
    await waitFor(() => read(h.rootB, "src/server/Offline.luau") === "v = 1\n", 10000, "B got file");
    await converged(h);
    await h.b.stop();
    write(h.rootB, "src/server/Offline.luau", "v = 'offline B'\n");
    write(h.rootB, "src/server/OnlyB.luau", "created offline\n");
    write(h.rootA, "src/server/Offline.luau", "v = 'online A'\n");
    const headBefore = h.store.headRevision();
    await waitFor(() => h.store.headRevision() > headBefore && h.a.status().state === "synchronized", 10000, "A committed online edit");
    h.b = h.makeB();
    await h.b.start();
    await waitFor(() => h.b.openConflicts().length === 1, 20000, "conflict after reconnect");
    await waitFor(() => read(h.rootA, "src/server/OnlyB.luau") === "created offline\n", 10000, "offline-created file synced");
    const c = h.b.openConflicts()[0]!;
    await h.b.resolveConflict(c.id, "remote");
    await converged(h);
    expect(read(h.rootB, "src/server/Offline.luau")).toBe("v = 'online A'\n");
    expect(h.b.getContentByHash(c.localHash!)!.toString()).toBe("v = 'offline B'\n");
    const ma = await manifest(h.rootA);
    const mb = await manifest(h.rootB);
    expect(ma).toEqual(mb);
  }, 60000);

  it("directories: create and delete propagate", async () => {
    fs.mkdirSync(path.join(h.rootA, "src/empty/nested"), { recursive: true });
    await waitFor(() => fs.existsSync(path.join(h.rootB, "src/empty/nested")), 10000, "dir created on B");
    fs.rmSync(path.join(h.rootB, "src/empty"), { recursive: true });
    await waitFor(() => !fs.existsSync(path.join(h.rootA, "src/empty")), 10000, "dir removed on A");
    await converged(h);
  });

  it("loop prevention: a received file is not proposed back", async () => {
    const before = h.store.headRevision();
    write(h.rootA, "src/shared/Loop.luau", "x\n");
    await waitFor(() => read(h.rootB, "src/shared/Loop.luau") === "x\n");
    await new Promise((r) => setTimeout(r, 2500));
    expect(h.store.headRevision()).toBe(before + 1);
  });
});
