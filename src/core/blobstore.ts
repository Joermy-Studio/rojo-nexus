import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { sha256, isHash } from "./hash";

export class BlobStore {
  constructor(public readonly dir: string, private readonly durable = true) {
    fs.mkdirSync(dir, { recursive: true });
  }

  private file(h: string): string {
    if (!isHash(h)) throw new Error("invalid hash");
    return path.join(this.dir, h.slice(0, 2), h);
  }

  has(h: string): boolean {
    return fs.existsSync(this.file(h));
  }

  put(content: Buffer, expectedHash?: string | null): string {
    const h = sha256(content);
    if (expectedHash && expectedHash !== h) throw new Error("HASH_MISMATCH");
    const f = this.file(h);
    if (fs.existsSync(f)) return h;
    fs.mkdirSync(path.dirname(f), { recursive: true });
    const tmp = `${f}.${crypto.randomBytes(6).toString("hex")}.tmp`;
    const fd = fs.openSync(tmp, "w");
    try {
      fs.writeSync(fd, content);
      if (this.durable) fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    try {
      fs.renameSync(tmp, f);
    } catch (e) {
      fs.rmSync(tmp, { force: true });
      if (!fs.existsSync(f)) throw e;
    }
    return h;
  }

  get(h: string): Buffer | null {
    try {
      return fs.readFileSync(this.file(h));
    } catch {
      return null;
    }
  }

  getVerified(h: string): Buffer | null {
    const b = this.get(h);
    if (!b) return null;
    if (sha256(b) !== h) return null;
    return b;
  }

  remove(h: string): void {
    fs.rmSync(this.file(h), { force: true });
  }

  *list(): Generator<string> {
    let dirs: string[] = [];
    try {
      dirs = fs.readdirSync(this.dir);
    } catch {
      return;
    }
    for (const d of dirs) {
      if (d.length !== 2) continue;
      let files: string[] = [];
      try {
        files = fs.readdirSync(path.join(this.dir, d));
      } catch {
        continue;
      }
      for (const f of files) if (isHash(f)) yield f;
    }
  }

  stats(): { count: number; bytes: number } {
    let count = 0;
    let bytes = 0;
    for (const h of this.list()) {
      count++;
      try {
        bytes += fs.statSync(this.file(h)).size;
      } catch {
      }
    }
    return { count, bytes };
  }

  verifyAll(): string[] {
    const bad: string[] = [];
    for (const h of this.list()) {
      const b = this.get(h);
      if (!b || sha256(b) !== h) bad.push(h);
    }
    return bad;
  }
}
