import crypto from "node:crypto";

export function sha256(data: Buffer | string): string {
  return crypto.createHash("sha256").update(data).digest("hex");
}

export const HASH_RE = /^[0-9a-f]{64}$/;

export function isHash(h: unknown): h is string {
  return typeof h === "string" && HASH_RE.test(h);
}

export function randomId(prefix = ""): string {
  return prefix + crypto.randomUUID();
}

export function randomSecret(bytes = 32): string {
  return crypto.randomBytes(bytes).toString("base64url");
}

export function secretHash(secret: string): string {
  return crypto.createHash("sha256").update("nexus-secret:" + secret).digest("hex");
}

export function safeEqualHex(a: string, b: string): boolean {
  const ba = Buffer.from(a, "hex");
  const bb = Buffer.from(b, "hex");
  if (ba.length !== bb.length || ba.length === 0) return false;
  return crypto.timingSafeEqual(ba, bb);
}

export function safeEqualStr(a: string, b: string): boolean {
  const ba = Buffer.from(a);
  const bb = Buffer.from(b);
  if (ba.length !== bb.length) {
    crypto.timingSafeEqual(ba, ba);
    return false;
  }
  return crypto.timingSafeEqual(ba, bb);
}
