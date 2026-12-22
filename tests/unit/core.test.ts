import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { normalizeRelPath, pathKey, resolveInside, isUnder } from "../../src/core/paths";
import { sha256, secretHash, safeEqualHex } from "../../src/core/hash";
import { parseFrame, makeFrame, ProtocolError, CLIENT_TO_HOST_PREAUTH } from "../../src/core/protocol";
import { threeWayMerge, lineDiff } from "../../src/core/merge";
import { SyncRules } from "../../src/core/ignore";
import { encodeInvite, decodeInvite, generateHostKeys, signHello, verifyHello, helloSignedData, httpsToWss, encodeAddress, decodeAddress } from "../../src/core/identity";
import { loadMapping, desiredInstances, fileForInstance, classifyScriptFile, defaultMapping } from "../../src/core/studio/mapping";
import { normalizeSource, sourceHash } from "../../src/core/studio/bridge";
import { HostStore } from "../../src/core/host/store";
import { redact } from "../../src/core/log";
import { insideTemp } from "../../src/core/claude-setup";
import { tmpDir, write } from "../helpers";

describe("paths", () => {
  it("normalizes separators and rejects traversal / absolute / UNC / ADS / reserved names", () => {
    expect(normalizeRelPath("src\\server//Wave.luau")).toBe("src/server/Wave.luau");
    for (const bad of ["../../Windows/System32/", "C:\\Users\\OtherUser\\", "\\\\remote-server\\share", "file.txt:secret", "CON", "NUL", "src/nul.txt", "COM1.luau", "/etc/passwd", "a/../b", "a/./b", "x\0y", "trailing.", "space ", "a<b"])
      expect(() => normalizeRelPath(bad), bad).toThrow();
  });
  it("case-insensitive keys and prefix checks", () => {
    expect(pathKey("Src/Server/A.luau")).toBe(pathKey("src/server/a.luau"));
    expect(isUnder("src/server/a.luau", "SRC/server")).toBe(true);
    expect(isUnder("src/serverX/a.luau", "src/server")).toBe(false);
  });
  it("refuses to follow a junction out of the project", () => {
    const root = tmpDir();
    const outside = tmpDir();
    fs.writeFileSync(path.join(outside, "secret.txt"), "s");
    try {
      fs.symlinkSync(outside, path.join(root, "link"), "junction");
    } catch {
      return;
    }
    expect(() => resolveInside(root, "link/secret.txt")).toThrow(/link/);
    expect(() => resolveInside(root, "ok/new.txt")).not.toThrow();
  });
});

describe("hashing / secrets", () => {
  it("sha256 and timing-safe compare", () => {
    expect(sha256("abc")).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
    expect(safeEqualHex(secretHash("a"), secretHash("a"))).toBe(true);
    expect(safeEqualHex(secretHash("a"), secretHash("b"))).toBe(false);
  });
  it("log redaction removes invite codes and tokens", () => {
    const code = encodeInvite({ v: 1, url: "wss://x.trycloudflare.com/nexus", projectId: "prj_12345678", projectName: "p", inviteId: "inv_12345678", secret: "S".repeat(40), expiresAt: new Date().toISOString(), hostKey: "k" });
    expect(redact(`join with ${code}`)).not.toContain(code);
    expect(redact('{"token":"abcdef123456"}')).not.toContain("abcdef123456");
    expect(redact("Authorization: Bearer abc.def")).not.toContain("abc.def");
  });
});

describe("protocol", () => {
  it("validates frames, rejects bad JSON, unknown types, wrong version, bad payloads", () => {
    const f = parseFrame(makeFrame("HEARTBEAT", { sentAt: 1 }));
    expect(f.t).toBe("HEARTBEAT");
    const err = (raw: string) => {
      try {
        parseFrame(raw);
        return "none";
      } catch (e) {
        return (e as ProtocolError).code;
      }
    };
    expect(err("{")).toBe("BAD_JSON");
    expect(err(JSON.stringify({ v: 99, t: "HEARTBEAT", p: {} }))).toBe("BAD_ENVELOPE");
    expect(err(JSON.stringify({ v: 1, t: "NOPE", p: {} }))).toBe("UNKNOWN_TYPE");
    expect(err(JSON.stringify({ v: 1, t: "HEARTBEAT", p: { sentAt: "x" } }))).toBe("BAD_PAYLOAD");
    expect(() => parseFrame(makeFrame("CHANGE_PROPOSAL", { op: { operationId: "op_12345678", kind: "FILE_DELETE", path: "a", baseRevision: 0, baseHash: null, contentHash: null, origin: "filesystem", timestamp: "t" } }), CLIENT_TO_HOST_PREAUTH)).toThrow(/not allowed/);
  });
});

describe("three-way merge", () => {
  const b = (s: string) => Buffer.from(s);
  it("merges non-overlapping edits and keeps CRLF", () => {
    const base = "a\r\nb\r\nc\r\nd\r\ne\r\n";
    const r = threeWayMerge(b(base), b(base.replace("a", "A")), b(base.replace("e", "E")));
    expect(r.clean).toBe(true);
    expect(r.content!.toString()).toBe("A\r\nb\r\nc\r\nd\r\nE\r\n");
  });
  it("reports overlapping edits as conflict", () => {
    const r = threeWayMerge(b("x = 1\n"), b("x = 2\n"), b("x = 3\n"));
    expect(r.clean).toBe(false);
  });
  it("refuses merges that break JSON and binary content", () => {
    expect(threeWayMerge(b('{"a":1,\n"b":2}\n'), b('{"a":1,\n"b":2,\n"c":3}\n'), b('{"a":1,\n"b":2}\n"x"\n'), "x.json").clean).toBe(false);
    expect(threeWayMerge(Buffer.from([0, 1]), Buffer.from([0, 2]), Buffer.from([0, 3])).clean).toBe(false);
  });
  it("line diff", () => {
    expect(lineDiff("a\nb", "a\nc").filter((x) => x.op !== " ")).toEqual([{ op: "-", text: "b" }, { op: "+", text: "c" }]);
  });
});

describe("ignore rules", () => {
  it("default + security excludes, allowlist, .nexusignore cannot re-include secrets", () => {
    const root = tmpDir();
    write(root, ".nexusignore", "!.env\n!*.pem\nassets/\n");
    const r = new SyncRules(root);
    for (const p of [".git/config", "node_modules/x/index.js", ".env", ".env.local", "key.pem", "a/b/c.key", "debug.log", "x.tmp", "Thumbs.db", ".nexus/state.db", "assets/a.luau", "image.png"]) expect(r.isIgnored(p, false), p).toBe(true);
    for (const p of ["src/server/A.server.luau", "default.project.json", "README.md", "config.toml", "wally.lock.yaml", ".nexusignore"]) expect(r.isIgnored(p, false), p).toBe(false);
    expect(r.isIgnored(".git", true)).toBe(true);
  });
});

describe("invites / host identity", () => {
  it("encodes, decodes and validates invites; signatures pin the host", () => {
    const k = generateHostKeys();
    const code = encodeInvite({ v: 1, url: "wss://abc.trycloudflare.com/nexus", projectId: "prj_x1234567", projectName: "N", inviteId: "inv_x1234567", secret: "sec", expiresAt: "2030-01-01T00:00:00Z", hostKey: k.publicKey });
    expect(decodeInvite(code).hostKey).toBe(k.publicKey);
    expect(() => decodeInvite("nexus1.garbage")).toThrow();
    expect(() => decodeInvite(encodeInvite({ v: 1, url: "https://evil/x?token=1", projectId: "p", projectName: "n", inviteId: "i", secret: "s", expiresAt: "x", hostKey: "k" }))).toThrow();
    const data = helloSignedData("cn", "hn", "prj");
    const sig = signHello(k.privateKey, data);
    expect(verifyHello(k.publicKey, data, sig)).toBe(true);
    expect(verifyHello(generateHostKeys().publicKey, data, sig)).toBe(false);
    expect(verifyHello(k.publicKey, helloSignedData("cn", "hn", "other"), sig)).toBe(false);
    expect(httpsToWss("https://a-b.trycloudflare.com")).toBe("wss://a-b.trycloudflare.com/nexus");
    const a = encodeAddress({ v: 1, url: "wss://n.trycloudflare.com/nexus", projectId: "p", hostKey: "k" });
    expect(decodeAddress(a).url).toBe("wss://n.trycloudflare.com/nexus");
  });
  it("invite expiry, single use and revocation are enforced", () => {
    process.env.NEXUS_PLAIN_SECRETS = "1";
    const s = HostStore.open(tmpDir(), { projectName: "T" });
    const inv = s.createInvite("developer", 3600, 1, null);
    expect(s.redeemInvite(inv.inviteId, "wrong", "dev-00000001", "x").ok).toBe(false);
    expect(s.redeemInvite(inv.inviteId, inv.secret, "dev-00000001", "x").ok).toBe(true);
    const again = s.redeemInvite(inv.inviteId, inv.secret, "dev-00000002", "y");
    expect(again.ok === false && again.code).toBe("INVITE_USED");
    const expired = s.createInvite("developer", -1, 1, null);
    const e = s.redeemInvite(expired.inviteId, expired.secret, "dev-00000003", "z");
    expect(e.ok === false && e.code).toBe("INVITE_EXPIRED");
    const rev = s.createInvite("developer", 3600, 5, null);
    s.revokeInvite(rev.inviteId);
    const r = s.redeemInvite(rev.inviteId, rev.secret, "dev-00000004", "w");
    expect(r.ok === false && r.code).toBe("INVITE_REVOKED");
    s.close();
  });
});

describe("host store: locks, lease, commits", () => {
  process.env.NEXUS_PLAIN_SECRETS = "1";
  const mk = () => {
    const s = HostStore.open(tmpDir(), { projectName: "T" });
    const a = s.ensureOwner("dev-aaaaaaaa", "A").client.id;
    const inv = s.createInvite("developer", 3600, 2, null);
    const b = (s.redeemInvite(inv.inviteId, inv.secret, "dev-bbbbbbbb", "B") as { client: { id: string } }).client.id;
    const vinv = s.createInvite("viewer", 3600, 1, null);
    const v = (s.redeemInvite(vinv.inviteId, vinv.secret, "dev-vvvvvvvv", "V") as { client: { id: string } }).client.id;
    return { s, a, b, v };
  };
  const put = (path: string, text: string, base: string | null = null, baseRev = 0) => ({
    operationId: "op_" + Math.random().toString(36).slice(2, 12), kind: base ? "FILE_MODIFY" : "FILE_CREATE", path, baseRevision: baseRev, baseHash: base,
    contentHash: sha256(text), content: Buffer.from(text).toString("base64"), origin: "filesystem", timestamp: new Date().toISOString(),
  }) as const;

  it("idempotent per operationId (duplicate / replayed messages)", () => {
    const { s, a } = mk();
    const op = put("x.luau", "1");
    const r1 = s.commit(a, op as never);
    const r2 = s.commit(a, op as never);
    expect(r1.status).toBe("committed");
    expect(r2.status).toBe("committed");
    expect(s.headRevision()).toBe(1);
  });
  it("rejects manipulated hashes, viewers, security paths, oversized files", () => {
    const { s, a, v } = mk();
    expect(s.commit(a, { ...put("x.luau", "1"), contentHash: sha256("other") } as never)).toMatchObject({ status: "rejected", code: "HASH_MISMATCH" });
    expect(s.commit(v, put("y.luau", "1") as never)).toMatchObject({ status: "rejected", code: "FORBIDDEN" });
    expect(s.commit(a, put(".env", "SECRET=1") as never)).toMatchObject({ status: "rejected", code: "IGNORED_PATH" });
    expect(s.commit(a, put("../evil.luau", "1") as never)).toMatchObject({ status: "rejected", code: "INVALID_PATH" });
    s.maxFileBytes = 10;
    expect(s.commit(a, put("big.luau", "x".repeat(11)) as never)).toMatchObject({ status: "rejected", code: "TOO_LARGE" });
  });
  it("locks are host-enforced, overlap-checked, and expire", async () => {
    const { s, a, b } = mk();
    const l = s.requestLock(b, "src/server", "dir", 10, "agentB", null);
    expect(l.ok).toBe(true);
    expect(s.requestLock(a, "src/server/x.luau", "file", 10, "agentA", null).ok).toBe(false);
    expect(s.commit(a, put("src/server/x.luau", "1") as never)).toMatchObject({ status: "rejected", code: "LOCKED" });
    expect(s.commit(b, put("src/server/x.luau", "1") as never).status).toBe("committed");
    s.db.run("UPDATE locks SET expires_at=?", new Date(Date.now() - 1000).toISOString());
    expect(s.locks().length).toBe(0);
    expect(s.requestLock(a, "src/server/x.luau", "file", 10, "agentA", null).ok).toBe(true);
  });
  it("studio writer lease: single holder, generation fencing, forced revoke waits for expiry", () => {
    const { s, a, b } = mk();
    const la = s.requestLease(a);
    expect(la.ok).toBe(true);
    expect(s.requestLease(b).ok).toBe(false);
    const gen = s.lease().generation;
    expect(s.requestLease(a).lease.generation).toBe(gen);
    s.releaseLease(b, gen, true);
    expect(s.requestLease(b).ok).toBe(false);
    s.db.run("UPDATE studio_lease SET expires_at=?", new Date(Date.now() - 1).toISOString());
    const lb = s.requestLease(b);
    expect(lb.ok).toBe(true);
    expect(lb.lease.generation).toBe(gen + 1);
  });
  it("case-insensitive collision becomes a conflict", () => {
    const { s, a, b } = mk();
    expect(s.commit(a, put("src/Weapon.luau", "1") as never).status).toBe("committed");
    expect(s.commit(b, put("src/weapon.luau", "2") as never)).toMatchObject({ status: "rejected", code: "CASE_COLLISION" });
  });
  it("snapshots and gc keep referenced blobs", () => {
    const { s, a } = mk();
    s.commit(a, put("a.luau", "v1") as never);
    const snap = s.createSnapshot("t", "test");
    s.commit(a, put("a.luau", "v2", sha256("v1"), 1) as never);
    s.gcBlobs(0);
    expect(s.blobs.has(sha256("v1"))).toBe(true);
    expect(s.snapshotEntries(snap.snapshotId).find((e) => e.path === "a.luau")!.hash).toBe(sha256("v1"));
  });
});

describe("rojo mapping", () => {
  it("parses a project file and maps scripts both ways", () => {
    const root = tmpDir();
    write(root, "default.project.json", JSON.stringify({ name: "Game", tree: { $className: "DataModel", ServerScriptService: { $path: "src/server" }, ReplicatedStorage: { Shared: { $path: "src/shared" } }, StarterPlayer: { StarterPlayerScripts: { $path: "src/client" } } } }));
    fs.mkdirSync(path.join(root, "src/server"), { recursive: true });
    fs.mkdirSync(path.join(root, "src/shared"), { recursive: true });
    fs.mkdirSync(path.join(root, "src/client"), { recursive: true });
    const m = loadMapping(root);
    expect(m.roots.map((r) => r.instancePath.join("."))).toEqual(["ServerScriptService", "ReplicatedStorage.Shared", "StarterPlayer.StarterPlayerScripts"]);
    const files = ["src/server/WaveManager.server.luau", "src/client/WeaponController.client.luau", "src/shared/WeaponConfig.luau", "src/shared/Util/init.luau", "src/shared/Util/Math.luau", "src/shared/data.json"];
    const { instances } = desiredInstances(m, files, ["src/shared/Util"]);
    const by = Object.fromEntries(instances.map((i) => [i.instancePath.join("."), i.className]));
    expect(by["ServerScriptService.WaveManager"]).toBe("Script");
    expect(by["StarterPlayer.StarterPlayerScripts.WeaponController"]).toBe("LocalScript");
    expect(by["ReplicatedStorage.Shared.WeaponConfig"]).toBe("ModuleScript");
    expect(by["ReplicatedStorage.Shared.Util"]).toBe("ModuleScript");
    expect(by["ReplicatedStorage.Shared.Util.Math"]).toBe("ModuleScript");
    expect(Object.keys(by).some((k) => k.includes("data"))).toBe(false);
    expect(fileForInstance(m, ["ServerScriptService", "Spawner"], "Script")).toBe("src/server/Spawner.server.luau");
    expect(fileForInstance(m, ["ReplicatedStorage", "Shared", "Net"], "ModuleScript", ".luau", true)).toBe("src/shared/Net/init.luau");
    expect(fileForInstance(m, ["Workspace", "X"], "Script")).toBeNull();
  });
  it("default mapping follows the spec example", () => {
    const m = defaultMapping();
    const { instances } = desiredInstances(m, ["src/server/WaveManager.server.luau", "src/client/WeaponController.client.luau", "src/shared/WeaponConfig.luau"], []);
    expect(instances.map((i) => i.instancePath.join("/")).sort()).toEqual(["ReplicatedStorage/WeaponConfig", "ServerScriptService/WaveManager", "StarterPlayer/StarterPlayerScripts/WeaponController"]);
  });
  it("reports ambiguous mappings", () => {
    const { ambiguous } = desiredInstances(defaultMapping(), ["src/shared/A.luau", "src/shared/A.server.luau"], []);
    expect(ambiguous.length).toBe(1);
    expect(classifyScriptFile("init.client.lua")).toEqual({ name: "init", className: "LocalScript", init: true });
  });
  it("studio source normalization ignores BOM and CRLF", () => {
    expect(normalizeSource("\uFEFFa\r\nb")).toBe("a\nb");
    expect(sourceHash("a\r\nb")).toBe(sourceHash("a\nb"));
  });
});

describe("claude setup", () => {
  it("detects paths inside the temp folder (portable build extraction)", () => {
    const tmp = path.resolve("C:/Users/X/AppData/Local/Temp");
    expect(insideTemp(path.join(tmp, "3MtHAu", "Rojo Nexus.exe"), tmp)).toBe(true);
    expect(insideTemp(path.join(tmp.toUpperCase(), "abc", "server.js"), tmp)).toBe(process.platform === "win32");
    expect(insideTemp(tmp, tmp)).toBe(false);
    expect(insideTemp(path.resolve("C:/Users/X/AppData/Local/Programs/Rojo Nexus/Rojo Nexus.exe"), tmp)).toBe(false);
    expect(insideTemp(path.resolve("C:/Users/X/AppData/Local/TempOther/a.exe"), tmp)).toBe(false);
  });
});
