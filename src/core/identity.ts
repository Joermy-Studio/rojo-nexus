import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { z } from "zod";

export function generateHostKeys(): { publicKey: string; privateKey: string } {
  const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");
  return {
    publicKey: publicKey.export({ type: "spki", format: "der" }).toString("base64"),
    privateKey: privateKey.export({ type: "pkcs8", format: "der" }).toString("base64"),
  };
}

export function signHello(privateKeyB64: string, data: string): string {
  const key = crypto.createPrivateKey({ key: Buffer.from(privateKeyB64, "base64"), format: "der", type: "pkcs8" });
  return crypto.sign(null, Buffer.from(data), key).toString("base64");
}

export function verifyHello(publicKeyB64: string, data: string, sigB64: string): boolean {
  try {
    const key = crypto.createPublicKey({ key: Buffer.from(publicKeyB64, "base64"), format: "der", type: "spki" });
    return crypto.verify(null, Buffer.from(data), key, Buffer.from(sigB64, "base64"));
  } catch {
    return false;
  }
}

export function keyFingerprint(publicKeyB64: string): string {
  return crypto.createHash("sha256").update(Buffer.from(publicKeyB64, "base64")).digest("hex").slice(0, 16);
}

export function helloSignedData(clientNonce: string, hostNonce: string, projectId: string): string {
  return `rojo-nexus-hello-v1|${clientNonce}|${hostNonce}|${projectId}`;
}

export const P2PInfoSchema = z.object({ key: z.string().regex(/^[0-9a-f]{64}$/), secret: z.string().regex(/^[A-Za-z0-9_-]{43}$/) });

export const InvitePayload = z.object({
  v: z.literal(1),
  url: z.string().url().max(300),
  projectId: z.string().max(100),
  projectName: z.string().max(120),
  inviteId: z.string().max(100),
  secret: z.string().max(200),
  expiresAt: z.string().max(40),
  hostKey: z.string().max(200),
  p2p: P2PInfoSchema.optional(),
  urlTs: z.number().int().nonnegative().optional(),
});
export type InvitePayload = z.infer<typeof InvitePayload>;

const INVITE_PREFIX = "nexus1.";

export function encodeInvite(p: InvitePayload): string {
  return INVITE_PREFIX + Buffer.from(JSON.stringify(p), "utf8").toString("base64url");
}

export function decodeInvite(code: string): InvitePayload {
  const c = code.trim();
  if (!c.startsWith(INVITE_PREFIX)) throw new Error("Not a Rojo Nexus invite code (expected prefix nexus1.)");
  let json: unknown;
  try {
    json = JSON.parse(Buffer.from(c.slice(INVITE_PREFIX.length), "base64url").toString("utf8"));
  } catch {
    throw new Error("Invite code is damaged (could not decode)");
  }
  const r = InvitePayload.safeParse(json);
  if (!r.success) throw new Error("Invite code has an unsupported format");
  const u = new URL(r.data.url);
  if (!["ws:", "wss:"].includes(u.protocol)) throw new Error("Invite URL must use ws:// or wss://");
  if (u.search || u.username || u.password) throw new Error("Invite URL must not contain query or credentials");
  return r.data;
}

export const AddressPayload = z.object({
  v: z.literal(1),
  url: z.string().url().max(300),
  projectId: z.string().max(100),
  hostKey: z.string().max(200),
  p2p: P2PInfoSchema.optional(),
  urlTs: z.number().int().nonnegative().optional(),
});
export function encodeAddress(p: z.infer<typeof AddressPayload>): string {
  return "nexusaddr1." + Buffer.from(JSON.stringify(p)).toString("base64url");
}
export function decodeAddress(code: string): z.infer<typeof AddressPayload> {
  const c = code.trim();
  if (!c.startsWith("nexusaddr1.")) throw new Error("Not an address code (expected prefix nexusaddr1.)");
  const r = AddressPayload.safeParse(JSON.parse(Buffer.from(c.slice(11), "base64url").toString("utf8")));
  if (!r.success) throw new Error("Address code has an unsupported format");
  return r.data;
}

export function httpsToWss(url: string): string {
  const u = new URL(url);
  if (u.protocol === "https:") u.protocol = "wss:";
  else if (u.protocol === "http:") u.protocol = "ws:";
  u.pathname = "/nexus";
  return u.toString();
}

export function dpapiProtect(plain: string): string {
  if (process.platform !== "win32") return "plain:" + Buffer.from(plain).toString("base64");
  const script =
    "Add-Type -AssemblyName System.Security;" +
    "$b=[Convert]::FromBase64String([Console]::In.ReadToEnd().Trim());" +
    "$e=[Security.Cryptography.ProtectedData]::Protect($b,$null,'CurrentUser');" +
    "[Console]::Out.Write([Convert]::ToBase64String($e))";
  const out = execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], {
    input: Buffer.from(plain).toString("base64"),
    windowsHide: true,
  }).toString().trim();
  return "dpapi:" + out;
}

export function dpapiUnprotect(stored: string): string {
  if (stored.startsWith("plain:")) return Buffer.from(stored.slice(6), "base64").toString();
  if (!stored.startsWith("dpapi:")) throw new Error("unknown secret format");
  const script =
    "Add-Type -AssemblyName System.Security;" +
    "$b=[Convert]::FromBase64String([Console]::In.ReadToEnd().Trim());" +
    "$d=[Security.Cryptography.ProtectedData]::Unprotect($b,$null,'CurrentUser');" +
    "[Console]::Out.Write([Convert]::ToBase64String($d))";
  const out = execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], {
    input: stored.slice(6),
    windowsHide: true,
  }).toString().trim();
  return Buffer.from(out, "base64").toString();
}

export class SecretStore {
  private cache = new Map<string, string>();
  constructor(private readonly file: string, private readonly useDpapi = process.platform === "win32" && process.env.NEXUS_PLAIN_SECRETS !== "1") {}

  private load(): Record<string, string> {
    try {
      return JSON.parse(fs.readFileSync(this.file, "utf8"));
    } catch {
      return {};
    }
  }

  get(key: string): string | null {
    if (this.cache.has(key)) return this.cache.get(key)!;
    const v = this.load()[key];
    if (!v) return null;
    const plain = v.startsWith("dpapi:") || v.startsWith("plain:") ? dpapiUnprotect(v) : null;
    if (plain !== null) this.cache.set(key, plain);
    return plain;
  }

  set(key: string, value: string): void {
    const all = this.load();
    all[key] = this.useDpapi ? dpapiProtect(value) : "plain:" + Buffer.from(value).toString("base64");
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = this.file + ".tmp";
    fs.writeFileSync(tmp, JSON.stringify(all, null, 2));
    fs.renameSync(tmp, this.file);
    this.cache.set(key, value);
  }

  delete(key: string): void {
    const all = this.load();
    delete all[key];
    fs.writeFileSync(this.file, JSON.stringify(all, null, 2));
    this.cache.delete(key);
  }
}
