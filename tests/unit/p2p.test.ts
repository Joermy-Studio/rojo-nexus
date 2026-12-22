import { describe, it, expect } from "vitest";
import { sealAddress, openAddress, isP2PInfo, newP2PSeed, p2pKeyPair, isPlaceholderUrl, P2P_PLACEHOLDER_URL } from "../../src/core/p2p";
import { encodeAddress, decodeAddress, encodeInvite, decodeInvite } from "../../src/core/identity";

const info = () => ({ key: p2pKeyPair(newP2PSeed()).publicKey.toString("hex"), secret: newP2PSeed() });

describe("p2p address record", () => {
  it("round-trips and rejects a wrong secret or tampering", () => {
    const secret = newP2PSeed();
    const box = sealAddress(secret, "wss://abc-def.trycloudflare.com/nexus", 1234);
    expect(openAddress(secret, box)).toEqual({ url: "wss://abc-def.trycloudflare.com/nexus", ts: 1234 });
    expect(openAddress(newP2PSeed(), box)).toBeNull();
    const bad = Buffer.from(box);
    bad[bad.length - 1] ^= 1;
    expect(openAddress(secret, bad)).toBeNull();
    expect(openAddress(secret, Buffer.alloc(10))).toBeNull();
  });

  it("refuses addresses that are not ws/wss or carry credentials", () => {
    const secret = newP2PSeed();
    expect(openAddress(secret, sealAddress(secret, "http://example.com/nexus"))).toBeNull();
    expect(openAddress(secret, sealAddress(secret, "wss://user:pw@example.com/nexus"))).toBeNull();
    expect(openAddress(secret, sealAddress(secret, "wss://example.com/nexus?x=1"))).toBeNull();
  });

  it("derives the same public key from the same seed", () => {
    const seed = newP2PSeed();
    expect(p2pKeyPair(seed).publicKey.equals(p2pKeyPair(seed).publicKey)).toBe(true);
    expect(() => p2pKeyPair("short")).toThrow();
  });

  it("validates p2p info and recognises the placeholder address", () => {
    expect(isP2PInfo(info())).toBe(true);
    expect(isP2PInfo({ key: "zz", secret: newP2PSeed() })).toBe(false);
    expect(isP2PInfo({ key: "a".repeat(64), secret: "short" })).toBe(false);
    expect(isPlaceholderUrl(P2P_PLACEHOLDER_URL)).toBe(true);
    expect(isPlaceholderUrl("wss://x.trycloudflare.com/nexus")).toBe(false);
  });
});

describe("invite and address codes with p2p", () => {
  const base = { v: 1 as const, url: "wss://a-b.trycloudflare.com/nexus", projectId: "prj_1", hostKey: "HOSTKEY" };

  it("address codes carry the p2p route and old codes still decode", () => {
    const p2p = info();
    expect(decodeAddress(encodeAddress({ ...base, p2p })).p2p).toEqual(p2p);
    expect(decodeAddress(encodeAddress({ ...base, p2p, urlTs: 1764720000000 })).urlTs).toBe(1764720000000);
    const old = decodeAddress(encodeAddress(base));
    expect(old.url).toBe(base.url);
    expect(old.p2p).toBeUndefined();
  });

  it("invites carry the p2p route; a malformed route is refused", () => {
    const p2p = info();
    const inv = { ...base, projectName: "P", inviteId: "inv_1", secret: "s", expiresAt: new Date(Date.now() + 60_000).toISOString() };
    expect(decodeInvite(encodeInvite({ ...inv, p2p })).p2p).toEqual(p2p);
    expect(decodeInvite(encodeInvite(inv)).p2p).toBeUndefined();
    const broken = "nexus1." + Buffer.from(JSON.stringify({ ...inv, p2p: { key: "nothex", secret: "x" } })).toString("base64url");
    expect(() => decodeInvite(broken)).toThrow(/unsupported format/);
  });

  it("a v4 app (schema without p2p) still reads a code that contains it", () => {
    const json = JSON.parse(Buffer.from(encodeAddress({ ...base, p2p: info() }).slice(11), "base64url").toString("utf8"));
    expect(json.url).toBe(base.url);
    expect(Object.keys(json)).toContain("p2p");
  });
});
