import fs from "node:fs";
import path from "node:path";
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { DatabaseSync } = require("node:sqlite") as typeof import("node:sqlite");

type SqlValue = null | number | bigint | string | Uint8Array;
export type Row = Record<string, SqlValue>;

const origEmit = process.emitWarning;
(process as unknown as { emitWarning: unknown }).emitWarning = function (warning: unknown, ...args: unknown[]) {
  const text = typeof warning === "string" ? warning : (warning as Error)?.message ?? "";
  if (text.includes("SQLite is an experimental feature")) return;
  return (origEmit as (...a: unknown[]) => void).call(process, warning, ...args);
};

export interface Migration {
  version: number;
  sql: string;
}

export class Db {
  readonly raw: InstanceType<typeof DatabaseSync>;
  private stmts = new Map<string, ReturnType<InstanceType<typeof DatabaseSync>["prepare"]>>();
  private txDepth = 0;

  constructor(public readonly file: string, migrations: Migration[], sync: "FULL" | "NORMAL" = "FULL") {
    if (file !== ":memory:") fs.mkdirSync(path.dirname(file), { recursive: true });
    const existed = file !== ":memory:" && fs.existsSync(file);
    this.raw = new DatabaseSync(file);
    this.raw.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=${sync}; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;`);
    const current = Number((this.get("PRAGMA user_version") as Row | undefined)?.user_version ?? 0);
    const pending = migrations.filter((m) => m.version > current).sort((a, b) => a.version - b.version);
    if (pending.length && existed && current > 0) {
      this.raw.exec("PRAGMA wal_checkpoint(TRUNCATE)");
      fs.copyFileSync(file, `${file}.pre-migration-v${current}.bak`);
    }
    for (const m of pending) {
      this.tx(() => {
        this.raw.exec(m.sql);
        this.raw.exec(`PRAGMA user_version = ${m.version}`);
      });
    }
  }

  private prep(sql: string) {
    let s = this.stmts.get(sql);
    if (!s) {
      s = this.raw.prepare(sql);
      this.stmts.set(sql, s);
    }
    return s;
  }

  run(sql: string, ...params: SqlValue[]): { changes: number; lastInsertRowid: number } {
    const r = this.prep(sql).run(...params);
    return { changes: Number(r.changes), lastInsertRowid: Number(r.lastInsertRowid) };
  }

  get<T = Row>(sql: string, ...params: SqlValue[]): T | undefined {
    return this.prep(sql).get(...params) as T | undefined;
  }

  all<T = Row>(sql: string, ...params: SqlValue[]): T[] {
    return this.prep(sql).all(...params) as T[];
  }

  exec(sql: string): void {
    this.raw.exec(sql);
  }

  tx<T>(fn: () => T): T {
    const sp = `sp${this.txDepth}`;
    if (this.txDepth === 0) this.raw.exec("BEGIN IMMEDIATE");
    else this.raw.exec(`SAVEPOINT ${sp}`);
    this.txDepth++;
    try {
      const r = fn();
      this.txDepth--;
      if (this.txDepth === 0) this.raw.exec("COMMIT");
      else this.raw.exec(`RELEASE ${sp}`);
      return r;
    } catch (e) {
      this.txDepth--;
      if (this.txDepth === 0) this.raw.exec("ROLLBACK");
      else this.raw.exec(`ROLLBACK TO ${sp}; RELEASE ${sp}`);
      throw e;
    }
  }

  integrityCheck(): string {
    const r = this.get<{ integrity_check: string }>("PRAGMA integrity_check");
    return r?.integrity_check ?? "unknown";
  }

  backupTo(dest: string): void {
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    this.raw.exec(`VACUUM INTO '${dest.replace(/'/g, "''")}'`);
  }

  close(): void {
    this.stmts.clear();
    try {
      this.raw.close();
    } catch {
    }
  }
}

export function nowIso(): string {
  return new Date().toISOString();
}
