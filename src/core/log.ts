import fs from "node:fs";
import path from "node:path";

export type LogLevel = "debug" | "info" | "warn" | "error";
const LEVELS: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };

const REDACT_PATTERNS: RegExp[] = [
  /Bearer\s+[A-Za-z0-9._~+/=-]+/gi,
  /nexus1\.[A-Za-z0-9_-]{20,}/g,
  /("?(?:token|secret|inviteSecret|adminToken|agentToken|authorization|x-nexus-token)"?\s*[:=]\s*"?)(?!\[REDACTED\])[^",\s}]+/gi,
];

export function redact(text: string): string {
  let out = text;
  for (const re of REDACT_PATTERNS) {
    out = out.replace(re, (m, p1) => (typeof p1 === "string" && p1.length < m.length ? `${p1}[REDACTED]` : "[REDACTED]"));
  }
  return out;
}

export interface LogRecord {
  ts: string;
  level: LogLevel;
  component: string;
  msg: string;
  data?: unknown;
}

type Listener = (r: LogRecord) => void;

export class Logger {
  private stream: fs.WriteStream | null = null;
  private size = 0;
  private listeners = new Set<Listener>();
  constructor(
    private readonly file: string | null,
    public level: LogLevel = "info",
    private readonly maxBytes = 5 * 1024 * 1024,
    private readonly keep = 3,
    private readonly echo = false,
  ) {
    if (file) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      try {
        this.size = fs.statSync(file).size;
      } catch {
        this.size = 0;
      }
      this.stream = fs.createWriteStream(file, { flags: "a" });
    }
  }

  onRecord(l: Listener): () => void {
    this.listeners.add(l);
    return () => this.listeners.delete(l);
  }

  child(component: string): ComponentLogger {
    return new ComponentLogger(this, component);
  }

  write(level: LogLevel, component: string, msg: string, data?: unknown): void {
    if (LEVELS[level] < LEVELS[this.level]) return;
    const rec: LogRecord = { ts: new Date().toISOString(), level, component, msg: redact(msg) };
    if (data !== undefined) {
      try {
        rec.data = JSON.parse(redact(JSON.stringify(data, errReplacer)));
      } catch {
        rec.data = "[unserializable]";
      }
    }
    const line = JSON.stringify(rec) + "\n";
    if (this.echo) process.stderr.write(`[${rec.level}] ${component}: ${rec.msg}${data !== undefined ? " " + JSON.stringify(rec.data) : ""}\n`);
    if (this.stream) {
      this.stream.write(line);
      this.size += Buffer.byteLength(line);
      if (this.size > this.maxBytes) this.rotate();
    }
    for (const l of this.listeners) {
      try {
        l(rec);
      } catch {
      }
    }
  }

  private rotate(): void {
    if (!this.file || !this.stream) return;
    this.stream.end();
    for (let i = this.keep - 1; i >= 1; i--) {
      const src = `${this.file}.${i}`;
      if (fs.existsSync(src)) fs.renameSync(src, `${this.file}.${i + 1}`);
    }
    if (fs.existsSync(this.file)) fs.renameSync(this.file, `${this.file}.1`);
    const oldest = `${this.file}.${this.keep + 1}`;
    if (fs.existsSync(oldest)) fs.rmSync(oldest);
    this.stream = fs.createWriteStream(this.file, { flags: "a" });
    this.size = 0;
  }

  close(): Promise<void> {
    return new Promise((resolve) => {
      if (!this.stream) return resolve();
      this.stream.end(() => resolve());
      this.stream = null;
    });
  }
}

function errReplacer(_k: string, v: unknown): unknown {
  if (v instanceof Error) return { name: v.name, message: v.message, code: (v as NodeJS.ErrnoException).code };
  if (typeof v === "bigint") return v.toString();
  return v;
}

export class ComponentLogger {
  constructor(private readonly root: Logger, private readonly component: string) {}
  debug(msg: string, data?: unknown) {
    this.root.write("debug", this.component, msg, data);
  }
  info(msg: string, data?: unknown) {
    this.root.write("info", this.component, msg, data);
  }
  warn(msg: string, data?: unknown) {
    this.root.write("warn", this.component, msg, data);
  }
  error(msg: string, data?: unknown) {
    this.root.write("error", this.component, msg, data);
  }
}

export const nullLogger = new Logger(null, "error");
