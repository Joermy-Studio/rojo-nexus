#!/usr/bin/env node
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { findInstance, callInstance, type InstanceInfo } from "../core/control-client";

const AGENT = process.env.NEXUS_AGENT_NAME ?? `claude@${process.env.COMPUTERNAME ?? "pc"}`;

function instance(): InstanceInfo {
  const inst = findInstance(process.env.NEXUS_PROJECT_DIR ?? process.cwd());
  if (!inst) throw new Error("Rojo Nexus is not running for this folder. Start the desktop app (or `nexus host`/`nexus join`) and open the project.");
  return inst;
}

async function call(method: string, params: Record<string, unknown> = {}) {
  try {
    const result = await callInstance(instance(), method, { agent: AGENT, ...params });
    return { content: [{ type: "text" as const, text: JSON.stringify(result, null, 2) }] };
  } catch (e) {
    return { content: [{ type: "text" as const, text: `Error: ${(e as Error).message}` }], isError: true };
  }
}

const server = new McpServer({ name: "rojo-nexus", version: "0.1.0" });
type Shape = Record<string, z.ZodTypeAny>;
function tool(name: string, description: string, shape: Shape, method: string, map?: (a: Record<string, unknown>) => Record<string, unknown>) {
  (server as unknown as { tool: (n: string, d: string, s: Shape, h: (a: Record<string, unknown>) => Promise<unknown>) => void }).tool(name, description, shape, async (args) => call(method, map ? map(args) : args));
}

const pathArg = z.string().describe("project-relative path, e.g. src/server/WaveManager.server.luau");

tool("get_project_status", "Overall Rojo Nexus status: session, sync state, revision, developers, locks, tasks, conflicts, Studio and tunnel state.", {}, "status");
tool("get_project_manifest", "All synced files with revision and sync state, the Rojo mapping and which Roblox instance each script becomes.", {}, "project.manifest");
tool("get_connected_developers", "Developers in this project with online state, last activity, acknowledged revision, pending ops, Studio and agent status.", {}, "developers");
tool("get_active_agents", "Claude agents that reported a status in this project (local and remote).", {}, "agents");
tool("set_agent_status", "Publish what this agent is doing now (visible to all developers and agents).", { status: z.string().max(200) }, "agent.setStatus");
tool("get_project_revision", "Last applied host revision of this client and the host head revision.", {}, "revision");
tool("get_recent_changes", "Recent committed changes (newest first), optionally for one path.", { path: pathArg.optional(), limit: z.number().int().min(1).max(500).optional() }, "history");
tool("get_sync_status", "Local sync state: pending local changes, in-flight operations, blocked paths, conflicts, connection.", {}, "syncStatus");
tool("get_studio_status", "Roblox Studio bridge state: connected place, writer/observer role, applied revision, pending Studio commands.", {}, "studio.status");

tool("create_task", "Create a shared task for a feature so other agents see who works on what.", {
  title: z.string().min(1).max(200), description: z.string().max(4000).optional(), feature: z.string().max(120).optional(),
  files: z.array(z.string()).max(200).optional(), dependsOn: z.array(z.string()).max(50).optional(),
}, "tasks.create");
tool("claim_task", "Claim an open task for this agent.", { taskId: z.string() }, "tasks.claim");
tool("update_task", "Update a task's status, notes, files, title or description.", {
  taskId: z.string(), status: z.enum(["open", "claimed", "in_progress", "blocked", "done"]).optional(), notes: z.string().max(4000).optional(),
  files: z.array(z.string()).max(200).optional(), title: z.string().max(200).optional(), description: z.string().max(4000).optional(),
}, "tasks.update");
tool("complete_task", "Mark a task as done.", { taskId: z.string(), notes: z.string().max(4000).optional() }, "tasks.complete");
tool("release_task", "Give a claimed task back to the pool.", { taskId: z.string() }, "tasks.release");
tool("get_active_tasks", "All tasks with owner, status, files and dependencies.", {}, "tasks.list");
tool("get_task_dependencies", "Tasks a task depends on and tasks it blocks.", { taskId: z.string() }, "tasks.dependencies");
tool("send_agent_message", "Send a message to all agents or to one agent label (e.g. to coordinate an interface).", { body: z.string().min(1).max(8000), to: z.string().max(120).optional() }, "messages.send");
tool("get_agent_messages", "Recent agent messages (broadcast and those addressed to `for`).", { for: z.string().max(120).optional() }, "messages.list");

tool("request_file_lock", "Reserve a file (lease). Other clients' commits to it are rejected by the host until release or expiry.", { path: pathArg, ttlSeconds: z.number().int().min(10).max(86400).optional(), taskId: z.string().optional() }, "locks.request", (a) => ({ ...a, scope: "file" }));
tool("request_directory_lock", "Reserve a directory and everything below it (lease).", { path: pathArg, ttlSeconds: z.number().int().min(10).max(86400).optional(), taskId: z.string().optional() }, "locks.request", (a) => ({ ...a, scope: "dir" }));
tool("renew_lock", "Extend a lock you hold.", { lockId: z.string(), path: pathArg, scope: z.enum(["file", "dir"]).optional(), ttlSeconds: z.number().int().min(10).max(86400).optional() }, "locks.renew");
tool("release_lock", "Release a lock you hold.", { lockId: z.string() }, "locks.release");
tool("get_file_locks", "All active locks with owner, label and expiry.", {}, "locks.list");
tool("check_file_availability", "Is a path free to edit? Shows foreign locks, open conflicts, tasks claiming it and recent edits by others.", { path: pathArg }, "file.availability");
tool("get_file_revision", "Host revision/hash of a path and what this client has applied.", { path: pathArg }, "file.revision");
tool("get_file_history", "Committed history of one file.", { path: pathArg, limit: z.number().int().min(1).max(200).optional() }, "file.history");
tool("get_changed_files", "Files changed since a revision (default: last 50 revisions) plus local unsynced paths.", { sinceRevision: z.number().int().min(0).optional() }, "changedFiles");

tool("get_conflicts", "Open conflicts: this client's file conflicts, project-wide conflicts and Studio/file conflicts.", {}, "conflicts.list");
tool("get_conflict_details", "Base, local and remote content of a conflict plus a diff.", { conflictId: z.string() }, "conflicts.details");
tool("propose_conflict_resolution", "Store a proposed merged version for human review (does not change files).", { conflictId: z.string(), content: z.string().max(4_000_000) }, "conflicts.propose");
tool("resolve_conflict", "Resolve a conflict of this client: keep local, take remote, or commit manual content. A backup is kept.", { conflictId: z.string(), choice: z.enum(["local", "remote", "manual"]), content: z.string().max(4_000_000).optional() }, "conflicts.resolve");
tool("verify_project_consistency", "Full local scan: unsynced local changes, unapplied remote changes, Studio applied revision.", {}, "verify");

tool("get_studio_manifest", "Compact DataModel manifest (instances, classes, paths, attributes, tags, script mapping) from the Studio plugin.", {}, "studio.manifest");
tool("get_instance_tree", "Same data as get_studio_manifest, for browsing the instance hierarchy.", {}, "studio.manifest");
tool("get_script_mapping", "Which file becomes which Studio script (Rojo mapping) and ambiguous mappings.", {}, "studio.mapping");
tool("get_script_source", "Host-committed source of a mapped script file.", { path: pathArg }, "studio.scriptSource");
tool("get_studio_sync_status", "Studio applied revision vs host revision and pending Studio commands.", {}, "studio.pending");
tool("get_pending_studio_changes", "Commands waiting to be applied in Studio and Studio/file conflicts.", {}, "studio.pending");
tool("request_supported_studio_operation", "Create an allowlisted instance (Folder, RemoteEvent, RemoteFunction, UnreliableRemoteEvent, BindableEvent, BindableFunction, Configuration) through the Studio writer. Scripts are created as files instead.", {
  path: z.array(z.string().min(1).max(100)).min(2).max(30).describe('instance path, e.g. ["ReplicatedStorage","Remotes","DamageDealt"]'),
  className: z.enum(["Folder", "RemoteEvent", "RemoteFunction", "UnreliableRemoteEvent", "BindableEvent", "BindableFunction", "Configuration"]),
}, "studio.operation");

tool("create_snapshot", "Create a host snapshot of the whole project.", { label: z.string().max(120).optional() }, "snapshots.create");
tool("list_snapshots", "List host snapshots.", {}, "snapshots.list");
tool("preview_restore", "Preview restoring a file revision (path+revision) or a snapshot (snapshotId).", { path: pathArg.optional(), revision: z.number().int().optional(), snapshotId: z.string().optional() }, "restore.preview");
tool("request_restore", "Request a restore; a human approves it in the desktop app or CLI.", { path: pathArg.optional(), revision: z.number().int().optional(), snapshotId: z.string().optional() }, "restore.request");

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((e) => {
  process.stderr.write(`rojo-nexus MCP failed: ${(e as Error).message}\n`);
  process.exit(1);
});
