import { describe, it, expect } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { startHarness, waitFor, write, read, converged, manifest } from "../helpers";

const results: Record<string, unknown> = {
  machine: { cpu: os.cpus()[0]?.model, cores: os.cpus().length, ramGb: Math.round(os.totalmem() / 1e9), os: `${os.type()} ${os.release()}`, node: process.version },
  at: new Date().toISOString(),
};
const save = () => {
  const dir = path.join(__dirname, "..", "..", "test-results");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "stress.json"), JSON.stringify(results, null, 2));
};

function populate(root: string, n: number) {
  for (let i = 0; i < n; i++) write(root, `src/m${Math.floor(i / 100)}/File${i}.luau`, `-- file ${i}\nreturn { id = ${i}, data = "${"x".repeat(200)}" }\n`);
}

describe("stress", () => {
  for (const n of [1000, 5000, 10000]) {
    it(`initial sync of ${n} files to a joining client, then a full consistency scan`, async () => {
      const t0 = Date.now();
      const h = await startHarness({ guardMinDeletes: 1000000 });
      populate(h.rootA, n);
      const tUpload = Date.now();
      await waitFor(() => h.store.fileCount() === n, 600000, `${n} files on host`);
      const uploadMs = Date.now() - tUpload;
      const tJoin = Date.now();
      await waitFor(() => h.b.status().state === "synchronized" && fs.existsSync(path.join(h.rootB, `src/m${Math.floor((n - 1) / 100)}/File${n - 1}.luau`)), 600000, `${n} files on B`);
      await converged(h, 600000);
      const joinMs = Date.now() - tJoin;
      const tScan = Date.now();
      const dirty = await h.b.scanDirty();
      const scanMs = Date.now() - tScan;
      expect(dirty).toEqual([]);
      const ma = await manifest(h.rootA);
      const mb = await manifest(h.rootB);
      expect(Object.keys(mb).length).toBe(Object.keys(ma).length);
      const tSmall = Date.now();
      write(h.rootA, "src/m0/File0.luau", "return 'changed'\n");
      await waitFor(() => read(h.rootB, "src/m0/File0.luau") === "return 'changed'\n", 30000);
      const smallChangeMs = Date.now() - tSmall;
      results[`files_${n}`] = { hostIngestMs: uploadMs, joinDownloadMs: joinMs, fullScanMs: scanMs, smallChangeEndToEndMs: smallChangeMs, rssMb: Math.round(process.memoryUsage().rss / 1048576), totalMs: Date.now() - t0 };
      save();
      await h.close();
    }, 900000);
  }

  it("100 rapid consecutive changes to one file converge to the last content", async () => {
    const h = await startHarness();
    await waitFor(() => h.b.status().state === "synchronized", 20000);
    const t = Date.now();
    for (let i = 0; i < 100; i++) {
      write(h.rootA, "src/rapid.luau", `return ${i}\n`);
      await new Promise((r) => setTimeout(r, 5));
    }
    await waitFor(() => read(h.rootB, "src/rapid.luau") === "return 99\n", 30000, "last version arrives");
    await converged(h);
    results.rapid100 = { ms: Date.now() - t, revisionsCreated: h.store.headRevision() };
    save();
    await h.close();
  }, 120000);

  it("small change latency (local detection to remote file) over 20 samples", async () => {
    const h = await startHarness();
    await waitFor(() => h.b.status().state === "synchronized", 20000);
    const samples: number[] = [];
    const detect: number[] = [];
    for (let i = 0; i < 20; i++) {
      const text = `return ${i}\n`;
      const t = Date.now();
      const rev = h.store.headRevision();
      write(h.rootA, "src/lat.luau", text);
      await waitFor(() => h.store.headRevision() > rev, 10000);
      detect.push(Date.now() - t);
      await waitFor(() => read(h.rootB, "src/lat.luau") === text, 10000);
      samples.push(Date.now() - t);
      await new Promise((r) => setTimeout(r, 50));
    }
    const stat = (a: number[]) => ({ min: Math.min(...a), median: a.slice().sort((x, y) => x - y)[Math.floor(a.length / 2)], max: Math.max(...a) });
    results.latency = { localSaveToHostCommitMs: stat(detect), localSaveToRemoteFileMs: stat(samples), note: "localhost transport; includes 120 ms debounce" };
    save();
    await h.close();
  }, 120000);

  it("concurrent edits on two clients to 50 different files each", async () => {
    const h = await startHarness();
    await waitFor(() => h.b.status().state === "synchronized", 20000);
    const t = Date.now();
    for (let i = 0; i < 50; i++) {
      write(h.rootA, `src/a/F${i}.luau`, `return 'a${i}'\n`);
      write(h.rootB, `src/b/F${i}.luau`, `return 'b${i}'\n`);
    }
    await converged(h, 60000);
    expect(read(h.rootA, "src/b/F49.luau")).toBe("return 'b49'\n");
    results.concurrent100 = { ms: Date.now() - t };
    save();
    await h.close();
  }, 120000);

  it("repeated disconnects/reconnects with edits in between", async () => {
    const h = await startHarness();
    await waitFor(() => h.b.status().state === "synchronized", 20000);
    const t = Date.now();
    for (let i = 0; i < 10; i++) {
      h.b.conn.reconnectNow();
      write(h.rootA, `src/rc${i}.luau`, `return ${i}\n`);
      write(h.rootB, `src/rcb${i}.luau`, `return ${i}\n`);
      await new Promise((r) => setTimeout(r, 150));
    }
    await converged(h, 60000);
    results.reconnects10 = { ms: Date.now() - t, revisions: h.store.headRevision() };
    save();
    await h.close();
  }, 120000);
});
