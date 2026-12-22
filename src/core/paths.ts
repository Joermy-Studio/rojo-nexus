import fs from "node:fs";
import path from "node:path";

const RESERVED = new Set([
  "CON", "PRN", "AUX", "NUL",
  "COM1", "COM2", "COM3", "COM4", "COM5", "COM6", "COM7", "COM8", "COM9",
  "LPT1", "LPT2", "LPT3", "LPT4", "LPT5", "LPT6", "LPT7", "LPT8", "LPT9",
  "CONIN$", "CONOUT$",
]);

export const MAX_PATH_LENGTH = 400;
export const MAX_SEGMENT_LENGTH = 200;

export class PathError extends Error {
  constructor(public readonly code: string, message: string) {
    super(message);
  }
}

export function normalizeRelPath(input: string): string {
  if (typeof input !== "string" || input.length === 0) throw new PathError("EMPTY", "empty path");
  if (input.length > MAX_PATH_LENGTH) throw new PathError("TOO_LONG", "path too long");
  if (input.includes("\0")) throw new PathError("NUL", "NUL byte in path");
  // eslint-disable-next-line no-control-regex
  if (/[\x00-\x1f]/.test(input)) throw new PathError("CONTROL", "control character in path");
  if (input.startsWith("\\\\") || input.startsWith("//")) throw new PathError("UNC", "UNC paths are not allowed");
  if (/^[a-zA-Z]:/.test(input)) throw new PathError("ABSOLUTE", "drive-absolute paths are not allowed");
  if (input.startsWith("/") || input.startsWith("\\")) throw new PathError("ABSOLUTE", "absolute paths are not allowed");
  const parts = input.split(/[\\/]+/).filter((p) => p.length > 0);
  if (parts.length === 0) throw new PathError("EMPTY", "empty path");
  for (const seg of parts) validateSegment(seg);
  return parts.join("/");
}

export function validateSegment(seg: string): void {
  if (seg === "." || seg === "..") throw new PathError("TRAVERSAL", "path traversal segment");
  if (seg.length > MAX_SEGMENT_LENGTH) throw new PathError("TOO_LONG", "path segment too long");
  if (/[<>:"|?*]/.test(seg)) throw new PathError("INVALID_CHAR", `invalid character in "${seg}"`);
  if (/[. ]$/.test(seg)) throw new PathError("TRAILING", `segment ends with dot or space: "${seg}"`);
  const stem = seg.split(".")[0]!.toUpperCase().trimEnd();
  if (RESERVED.has(stem)) throw new PathError("RESERVED", `reserved device name: "${seg}"`);
}

export function pathKey(rel: string): string {
  return rel.normalize("NFC").toLowerCase();
}

export function isValidRelPath(p: string): boolean {
  try {
    normalizeRelPath(p);
    return true;
  } catch {
    return false;
  }
}

export function resolveInside(root: string, rel: string): string {
  const norm = normalizeRelPath(rel);
  const absRoot = path.resolve(root);
  const abs = path.resolve(absRoot, ...norm.split("/"));
  const relCheck = path.relative(absRoot, abs);
  if (relCheck.startsWith("..") || path.isAbsolute(relCheck)) throw new PathError("ESCAPE", "path escapes project root");
  let cur = absRoot;
  for (const seg of norm.split("/")) {
    cur = path.join(cur, seg);
    let st: fs.Stats;
    try {
      st = fs.lstatSync(cur);
    } catch {
      break;
    }
    if (st.isSymbolicLink()) throw new PathError("LINK", `refusing to follow link: ${seg}`);
  }
  const real = safeRealpath(absRoot);
  if (real && path.resolve(real).toLowerCase() !== absRoot.toLowerCase()) {
    throw new PathError("ROOT_CHANGED", "project root resolves elsewhere (link?)");
  }
  return abs;
}

function safeRealpath(p: string): string | null {
  try {
    return fs.realpathSync.native(p);
  } catch {
    return null;
  }
}

export function canonicalRoot(dir: string): string {
  const abs = path.resolve(dir);
  const real = safeRealpath(abs);
  return real ? path.resolve(real) : abs;
}

export function toRel(root: string, abs: string): string | null {
  const r = path.relative(root, abs);
  if (!r || r.startsWith("..") || path.isAbsolute(r)) return null;
  return r.split(path.sep).join("/");
}

export function parentOf(rel: string): string | null {
  const i = rel.lastIndexOf("/");
  return i < 0 ? null : rel.slice(0, i);
}

export function isUnder(child: string, parent: string): boolean {
  const c = pathKey(child);
  const p = pathKey(parent);
  return c === p || c.startsWith(p + "/");
}
