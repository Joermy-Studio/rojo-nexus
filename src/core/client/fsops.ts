import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import { sha256 } from "../hash";
import { resolveInside, toRel, pathKey } from "../paths";
import type { SyncRules } from "../ignore";

export interface DiskState {
  kind: "file" | "dir" | "absent" | "other";
  hash: string | null;
  size: number;
  mtimeMs: number;
  content?: Buffer;
  actualPath?: string;
}

const RETRY_CODES = new Set(["EBUSY", "EPERM", "EACCES", "EMFILE", "ENFILE", "UNKNOWN"]);

async function withRetry<T>(fn: () => Promise<T>, attempts = 6): Promise<T> {
  let delay = 50;
  for (let i = 0; ; i++) {
    try {
      return await fn();
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code ?? "";
      if (i >= attempts - 1 || !RETRY_CODES.has(code)) throw e;
      await new Promise((r) => setTimeout(r, delay));
      delay = Math.min(delay * 2, 1000);
    }
  }
}

export async function readDisk(root: string, rel: string, withContent = true, withCase = false): Promise<DiskState> {
  const abs = resolveInside(root, rel);
  let st: fs.Stats;
  try {
    st = await fsp.lstat(abs);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT" || (e as NodeJS.ErrnoException).code === "ENOTDIR") return { kind: "absent", hash: null, size: 0, mtimeMs: 0 };
    throw e;
  }
  if (st.isSymbolicLink()) return { kind: "other", hash: null, size: 0, mtimeMs: st.mtimeMs };
  const ac = withCase ? await actualCase(root, rel) : undefined;
  if (st.isDirectory()) return { kind: "dir", hash: null, size: 0, mtimeMs: st.mtimeMs, actualPath: ac };
  if (!st.isFile()) return { kind: "other", hash: null, size: 0, mtimeMs: st.mtimeMs };
  if (!withContent) return { kind: "file", hash: null, size: st.size, mtimeMs: st.mtimeMs, actualPath: ac };
  const content = await withRetry(() => fsp.readFile(abs));
  return { kind: "file", hash: sha256(content), size: content.length, mtimeMs: st.mtimeMs, content, actualPath: ac };
}

async function actualCase(root: string, rel: string): Promise<string> {
  const segs = rel.split("/");
  let cur = root;
  const out: string[] = [];
  for (const s of segs) {
    let names: string[];
    try {
      names = await fsp.readdir(cur);
    } catch {
      return rel;
    }
    const exact = names.find((n) => n === s) ?? names.find((n) => n.toLowerCase() === s.toLowerCase());
    if (!exact) return rel;
    out.push(exact);
    cur = path.join(cur, exact);
  }
  return out.join("/");
}

export async function atomicWrite(root: string, rel: string, content: Buffer, expectHash: string | null | undefined): Promise<boolean> {
  const abs = resolveInside(root, rel);
  await fsp.mkdir(path.dirname(abs), { recursive: true });
  resolveInside(root, rel);
  const tmp = path.join(path.dirname(abs), `.nexus-tmp-${crypto.randomBytes(6).toString("hex")}`);
  await withRetry(async () => {
    const fh = await fsp.open(tmp, "w");
    try {
      await fh.writeFile(content);
      await fh.sync();
    } finally {
      await fh.close();
    }
  });
  try {
    if (expectHash !== undefined) {
      const cur = await readDisk(root, rel);
      const curHash = cur.kind === "file" ? cur.hash : cur.kind === "absent" ? null : "__other__";
      if (curHash !== expectHash && curHash !== sha256(content)) {
        await fsp.rm(tmp, { force: true });
        return false;
      }
    }
    await withRetry(() => fsp.rename(tmp, abs));
    return true;
  } catch (e) {
    await fsp.rm(tmp, { force: true }).catch(() => undefined);
    throw e;
  }
}

export async function deleteFile(root: string, rel: string, expectHash: string): Promise<boolean> {
  const abs = resolveInside(root, rel);
  const cur = await readDisk(root, rel);
  if (cur.kind === "absent") return true;
  if (cur.kind !== "file" || cur.hash !== expectHash) return false;
  await withRetry(() => fsp.rm(abs, { force: true }));
  return true;
}

export async function renameFile(root: string, from: string, to: string, expectHash: string): Promise<boolean> {
  const a = resolveInside(root, from);
  const b = resolveInside(root, to);
  const cur = await readDisk(root, from);
  if (cur.kind !== "file" || cur.hash !== expectHash) return false;
  const caseOnly = pathKey(from) === pathKey(to);
  if (!caseOnly) {
    const dst = await readDisk(root, to, false);
    if (dst.kind !== "absent") return false;
  }
  await fsp.mkdir(path.dirname(b), { recursive: true });
  if (caseOnly) {
    const tmp = a + `.nexus-tmp-${crypto.randomBytes(4).toString("hex")}`;
    await withRetry(() => fsp.rename(a, tmp));
    await withRetry(() => fsp.rename(tmp, b));
  } else await withRetry(() => fsp.rename(a, b));
  return true;
}

export async function makeDir(root: string, rel: string): Promise<void> {
  const abs = resolveInside(root, rel);
  await fsp.mkdir(abs, { recursive: true });
}

export async function removeDirIfEmpty(root: string, rel: string): Promise<boolean> {
  const abs = resolveInside(root, rel);
  try {
    const items = await fsp.readdir(abs);
    if (items.length > 0) return false;
    await fsp.rmdir(abs);
    return true;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return true;
    throw e;
  }
}

export interface WalkItem {
  rel: string;
  kind: "file" | "dir";
  size: number;
  mtimeMs: number;
}

export async function walk(root: string, rules: SyncRules, onItem: (i: WalkItem) => void, startRel?: string): Promise<void> {
  const stack: string[] = [startRel ? path.join(root, ...startRel.split("/")) : root];
  while (stack.length) {
    const dir = stack.pop()!;
    let ents: fs.Dirent[];
    try {
      ents = await fsp.readdir(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of ents) {
      const abs = path.join(dir, e.name);
      const rel = toRel(root, abs);
      if (!rel) continue;
      if (e.isSymbolicLink()) continue;
      if (e.isDirectory()) {
        if (rules.isIgnored(rel, true)) continue;
        let st: fs.Stats;
        try {
          st = await fsp.lstat(abs);
        } catch {
          continue;
        }
        if (st.isSymbolicLink()) continue;
        onItem({ rel, kind: "dir", size: 0, mtimeMs: st.mtimeMs });
        stack.push(abs);
      } else if (e.isFile()) {
        if (e.name.startsWith(".nexus-tmp-") || rules.isIgnored(rel, false)) continue;
        try {
          const st = await fsp.lstat(abs);
          onItem({ rel, kind: "file", size: st.size, mtimeMs: st.mtimeMs });
        } catch {
        }
      }
    }
  }
}

export async function cleanupTemp(root: string): Promise<number> {
  let n = 0;
  const stack = [root];
  while (stack.length) {
    const dir = stack.pop()!;
    let ents: fs.Dirent[];
    try {
      ents = await fsp.readdir(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of ents) {
      const abs = path.join(dir, e.name);
      if (e.isDirectory() && !e.isSymbolicLink() && e.name !== "node_modules" && e.name !== ".git") stack.push(abs);
      else if (e.isFile() && e.name.startsWith(".nexus-tmp-")) {
        await fsp.rm(abs, { force: true }).catch(() => undefined);
        n++;
      }
    }
  }
  return n;
}
