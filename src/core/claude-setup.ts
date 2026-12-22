import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

const START = "<!-- rojo-nexus:start -->";
const END = "<!-- rojo-nexus:end -->";

export function insideTemp(p: string, tmp: string = os.tmpdir()): boolean {
  const rel = path.relative(path.resolve(tmp), path.resolve(p));
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

function installedApp(): { exe: string; dist: string } | null {
  const base = process.env.LOCALAPPDATA;
  if (!base) return null;
  const dir = path.join(base, "Programs", "Rojo Nexus");
  const exe = path.join(dir, "Rojo Nexus.exe");
  const dist = path.join(dir, "resources", "app", "dist");
  return fs.existsSync(exe) && fs.existsSync(dist) ? { exe, dist } : null;
}

export function nodeLaunch(script: "mcp/server.js" | "hooks/pretooluse.js"): { command: string; args: string[]; env: Record<string, string>; temporary: boolean } {
  const rel = script.split("/");
  const file = path.join(path.resolve(__dirname, ".."), ...rel);
  if (process.versions.electron) {
    const temporary = Boolean(process.env.PORTABLE_EXECUTABLE_FILE) || insideTemp(process.execPath);
    if (temporary) {
      const inst = installedApp();
      if (inst) return { command: inst.exe, args: [path.join(inst.dist, ...rel)], env: { ELECTRON_RUN_AS_NODE: "1" }, temporary: false };
    }
    return { command: process.execPath, args: [file], env: { ELECTRON_RUN_AS_NODE: "1" }, temporary };
  }
  return { command: process.execPath, args: [file], env: {}, temporary: insideTemp(file) };
}

export function findClaudeCli(): string | null {
  const candidates = [path.join(os.homedir(), ".local", "bin", "claude.exe")];
  for (const dir of (process.env.PATH ?? "").split(path.delimiter)) if (dir) candidates.push(path.join(dir, "claude.exe"), path.join(dir, "claude.cmd"));
  for (const c of candidates) if (fs.existsSync(c)) return c;
  return null;
}

export const CLAUDE_SECTION = `${START}
## Rojo Nexus: shared multi-developer workflow

This project is synchronized live between several developers (and their Claude Code agents)
by Rojo Nexus. Files you save are sent to the host within about a second and appear on the
other PCs and in the shared Roblox Studio place (Team Create). Other people's changes appear
in this folder the same way.

### Before any larger change
1. Call \`get_project_status\` and \`get_sync_status\` (MCP server \`rojo-nexus\`).
2. Identify the files and systems you will touch; call \`get_active_tasks\` and \`check_file_availability\` for them.
3. Create or claim a task (\`create_task\` / \`claim_task\`) naming the feature and files.
4. Reserve what you change: \`request_file_lock\` or \`request_directory_lock\` (leases expire; renew with \`renew_lock\`).
5. Implement. **Re-read a file right before editing it**: it may have been changed by someone else since you last read it.
   Your loaded context is not refreshed automatically.
6. Run the tests.
7. Call \`get_sync_status\` until your changes are committed (no local pending items, no conflicts).
8. Release the locks (\`release_lock\`).
9. Update the task (\`update_task\` / \`complete_task\`).

### Rules
- Never edit a file locked by someone else. The host rejects such commits; your edit stays local as "blocked".
- If another agent works on a system you need (see \`get_active_agents\`, \`get_recent_changes\`), coordinate with
  \`send_agent_message\` instead of rewriting their service.
- Conflicts are never resolved silently. Use \`get_conflicts\` / \`get_conflict_details\`; propose a merged version with
  \`propose_conflict_resolution\`; only resolve (\`resolve_conflict\`) when the merge is clearly correct.
- Roblox Studio is the source of truth for the world (parts, terrain, models, UI instances, assets). Rojo Nexus syncs
  scripts and project files only. Use \`get_studio_manifest\` / \`get_instance_tree\` to see the place structure.
- Script mapping: \`*.server.luau\` = Script, \`*.client.luau\` = LocalScript, \`*.luau\` = ModuleScript
  (see \`get_script_mapping\`). Code changes do not hot-reload a running playtest.
- Restores and project-wide operations are requests (\`request_restore\`) that a human approves.
${END}
`;

export interface SetupResult {
  mcp: { method: "claude-cli-local-scope" | "mcp.json"; detail: string };
  claudeMd: string;
  hooks: string | null;
  backups: string[];
}

function backupFile(f: string, backups: string[]) {
  if (!fs.existsSync(f)) return;
  const dir = path.join(path.dirname(f), ".nexus-backups");
  const dst = path.join(os.tmpdir(), "rojo-nexus-claude-backups", `${path.basename(f)}.${Date.now()}.bak`);
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  fs.copyFileSync(f, dst);
  backups.push(dst);
  void dir;
}

export function setupClaude(root: string, opts: { hooks?: boolean; cliPath?: string } = {}): SetupResult {
  const backups: string[] = [];
  const launch = nodeLaunch("mcp/server.js");
  const server = { type: "stdio", command: launch.command, args: launch.args, env: launch.env };
  let mcp: SetupResult["mcp"];
  const claude = findClaudeCli();
  if (claude) {
    backupFile(path.join(os.homedir(), ".claude.json"), backups);
    try {
      execFileSync(claude, ["mcp", "remove", "rojo-nexus", "--scope", "local"], { cwd: root, windowsHide: true, stdio: "ignore" });
    } catch {
    }
    execFileSync(claude, ["mcp", "add-json", "rojo-nexus", JSON.stringify(server), "--scope", "local"], { cwd: root, windowsHide: true, stdio: "pipe" });
    mcp = { method: "claude-cli-local-scope", detail: `registered with ${claude} for ${root}` };
  } else {
    const f = path.join(root, ".mcp.json");
    backupFile(f, backups);
    let j: { mcpServers?: Record<string, unknown> } = {};
    try {
      j = JSON.parse(fs.readFileSync(f, "utf8"));
    } catch {
    }
    j.mcpServers = { ...(j.mcpServers ?? {}), "rojo-nexus": server };
    fs.writeFileSync(f, JSON.stringify(j, null, 2));
    mcp = { method: "mcp.json", detail: f };
  }
  if (launch.temporary) mcp.detail += " (warning: portable build, the registered path is temporary and breaks after a restart; install with RojoNexus-Setup and run Claude setup again)";
  const md = path.join(root, "CLAUDE.md");
  backupFile(md, backups);
  let text = fs.existsSync(md) ? fs.readFileSync(md, "utf8") : "";
  if (text.includes(START) && text.includes(END)) text = text.slice(0, text.indexOf(START)) + CLAUDE_SECTION + text.slice(text.indexOf(END) + END.length).replace(/^\r?\n/, "");
  else text = (text.trim() ? text.trimEnd() + "\n\n" : "") + CLAUDE_SECTION;
  fs.writeFileSync(md, text);
  let hooks: string | null = null;
  if (opts.hooks) {
    const hl = nodeLaunch("hooks/pretooluse.js");
    const settingsFile = path.join(root, ".claude", "settings.local.json");
    backupFile(settingsFile, backups);
    let s: { hooks?: Record<string, unknown[]> } = {};
    try {
      s = JSON.parse(fs.readFileSync(settingsFile, "utf8"));
    } catch {
    }
    const envPrefix = Object.entries(hl.env).map(([k, v]) => `set ${k}=${v}&& `).join("");
    const command = `${envPrefix}"${hl.command}" "${hl.args[0]}"`;
    s.hooks = s.hooks ?? {};
    const pre = (s.hooks.PreToolUse ?? []) as Array<{ matcher?: string; hooks?: Array<{ command?: string }> }>;
    const filtered = pre.filter((h) => !(h.hooks ?? []).some((x) => (x.command ?? "").includes("pretooluse.js")));
    filtered.push({ matcher: "Edit|Write|MultiEdit|NotebookEdit", hooks: [{ type: "command", command, timeout: 10 } as never] });
    s.hooks.PreToolUse = filtered;
    fs.mkdirSync(path.dirname(settingsFile), { recursive: true });
    fs.writeFileSync(settingsFile, JSON.stringify(s, null, 2));
    hooks = settingsFile;
  }
  return { mcp, claudeMd: md, hooks, backups };
}

export function removeClaudeSetup(root: string): { removed: string[] } {
  const removed: string[] = [];
  const claude = findClaudeCli();
  if (claude) {
    try {
      execFileSync(claude, ["mcp", "remove", "rojo-nexus", "--scope", "local"], { cwd: root, windowsHide: true, stdio: "ignore" });
      removed.push("mcp local scope entry");
    } catch {
    }
  }
  const f = path.join(root, ".mcp.json");
  if (fs.existsSync(f)) {
    try {
      const j = JSON.parse(fs.readFileSync(f, "utf8"));
      if (j.mcpServers?.["rojo-nexus"]) {
        delete j.mcpServers["rojo-nexus"];
        fs.writeFileSync(f, JSON.stringify(j, null, 2));
        removed.push(".mcp.json entry");
      }
    } catch {
    }
  }
  const md = path.join(root, "CLAUDE.md");
  if (fs.existsSync(md)) {
    const t = fs.readFileSync(md, "utf8");
    if (t.includes(START) && t.includes(END)) {
      fs.writeFileSync(md, (t.slice(0, t.indexOf(START)) + t.slice(t.indexOf(END) + END.length)).replace(/\n{3,}/g, "\n\n"));
      removed.push("CLAUDE.md section");
    }
  }
  const sf = path.join(root, ".claude", "settings.local.json");
  if (fs.existsSync(sf)) {
    try {
      const s = JSON.parse(fs.readFileSync(sf, "utf8"));
      if (s.hooks?.PreToolUse) {
        s.hooks.PreToolUse = s.hooks.PreToolUse.filter((h: { hooks?: Array<{ command?: string }> }) => !(h.hooks ?? []).some((x) => (x.command ?? "").includes("pretooluse.js")));
        fs.writeFileSync(sf, JSON.stringify(s, null, 2));
        removed.push("PreToolUse hook");
      }
    } catch {
    }
  }
  return { removed };
}
