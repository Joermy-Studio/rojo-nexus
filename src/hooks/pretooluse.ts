#!/usr/bin/env node
import path from "node:path";
import { findInstance, callInstance } from "../core/control-client";

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const c of process.stdin) chunks.push(c as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

async function main() {
  const input = JSON.parse((await readStdin()) || "{}") as { tool_input?: { file_path?: string; notebook_path?: string }; cwd?: string };
  const file = input.tool_input?.file_path ?? input.tool_input?.notebook_path;
  if (!file) return 0;
  const inst = findInstance(path.dirname(path.resolve(input.cwd ?? process.cwd(), file)));
  if (!inst?.root) return 0;
  const rel = path.relative(inst.root, path.resolve(input.cwd ?? process.cwd(), file)).split(path.sep).join("/");
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) return 0;
  const r = (await callInstance(inst, "file.availability", { path: rel }, false, 5000)) as { available: boolean; lockedBy?: { ownerName: string; ownerLabel: string; expiresAt: string } | null; conflict?: unknown };
  if (r.lockedBy) {
    process.stderr.write(`Rojo Nexus: ${rel} is locked by ${r.lockedBy.ownerName} (${r.lockedBy.ownerLabel}) until ${r.lockedBy.expiresAt}. Coordinate with send_agent_message or pick another file.\n`);
    return 2;
  }
  if (r.conflict) {
    process.stderr.write(`Rojo Nexus: ${rel} has an open sync conflict. Resolve it first (get_conflicts / get_conflict_details).\n`);
    return 2;
  }
  return 0;
}

main().then((code) => process.exit(code)).catch(() => process.exit(0));
