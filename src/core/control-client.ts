import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { pathKey } from "./paths";

export interface InstanceInfo {
  pid: number;
  port: number | null;
  projectId?: string;
  projectName?: string;
  root?: string;
  agentToken?: string;
  adminToken?: string;
}

export function defaultDataDir(): string {
  return process.env.NEXUS_DATA_DIR ?? path.join(process.env.APPDATA ?? path.join(os.homedir(), "AppData", "Roaming"), "RojoNexus");
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export function listInstances(dataDir = defaultDataDir()): InstanceInfo[] {
  const dir = path.join(dataDir, "instances");
  if (!fs.existsSync(dir)) return [];
  const out: InstanceInfo[] = [];
  for (const f of fs.readdirSync(dir)) {
    if (!/^\d+\.json$/.test(f)) continue;
    try {
      const info = JSON.parse(fs.readFileSync(path.join(dir, f), "utf8")) as InstanceInfo;
      if (!alive(info.pid)) continue;
      try {
        const adm = JSON.parse(fs.readFileSync(path.join(dir, `${info.pid}.admin.json`), "utf8")) as { adminToken: string };
        info.adminToken = adm.adminToken;
      } catch {
      }
      out.push(info);
    } catch {
    }
  }
  return out;
}

export function findInstance(dir: string | null, dataDir = defaultDataDir()): InstanceInfo | null {
  const list = listInstances(dataDir).filter((i) => i.port);
  if (dir) {
    const k = pathKey(path.resolve(dir));
    const matches = list.filter((i) => i.root && (k === pathKey(path.resolve(i.root)) || k.startsWith(pathKey(path.resolve(i.root)) + path.sep.toLowerCase()) || k.startsWith(pathKey(path.resolve(i.root)) + "/")));
    if (matches.length) return matches.sort((a, b) => (b.root?.length ?? 0) - (a.root?.length ?? 0))[0]!;
  }
  return list.length === 1 ? list[0]! : null;
}

export async function callInstance(inst: InstanceInfo, method: string, params: Record<string, unknown> = {}, admin = false, timeoutMs = 60_000): Promise<unknown> {
  const token = admin ? inst.adminToken : inst.agentToken;
  if (!token) throw new Error(admin ? "no admin access to this instance" : "no agent token");
  const body = JSON.stringify({ method, params });
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: "127.0.0.1", port: inst.port!, path: "/control/call", method: "POST", timeout: timeoutMs, headers: { "content-type": "application/json", authorization: `Bearer ${token}`, "content-length": Buffer.byteLength(body) } },
      (res) => {
        let b = "";
        res.on("data", (c) => (b += c));
        res.on("end", () => {
          try {
            const j = JSON.parse(b) as { ok: boolean; result?: unknown; error?: string };
            if (j.ok) resolve(j.result);
            else reject(new Error(j.error ?? `HTTP ${res.statusCode}`));
          } catch {
            reject(new Error(`bad response (HTTP ${res.statusCode})`));
          }
        });
      },
    );
    req.on("timeout", () => req.destroy(new Error("Rojo Nexus did not answer in time")));
    req.on("error", reject);
    req.end(body);
  });
}
