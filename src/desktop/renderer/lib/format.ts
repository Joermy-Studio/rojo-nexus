import type { ActivityItem, CommittedOp } from "./api";

const pad = (n: number) => String(n).padStart(2, "0");

export function parseTs(ts: string | number | null | undefined): Date | null {
  if (ts === null || ts === undefined || ts === "") return null;
  const d = new Date(ts);
  return Number.isNaN(d.getTime()) ? null : d;
}

export function fmtTime(ts: string | number | null | undefined): string {
  const d = parseTs(ts);
  if (!d) return "—";
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

export function fmtDateTime(ts: string | number | null | undefined): string {
  const d = parseTs(ts);
  if (!d) return "—";
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

export function relTime(ts: string | number | null | undefined, now = Date.now()): string {
  const d = parseTs(ts);
  if (!d) return "never";
  const s = Math.round((now - d.getTime()) / 1000);
  if (s < -5) {
    const f = -s;
    if (f < 60) return `in ${f}s`;
    if (f < 3600) return `in ${Math.round(f / 60)} min`;
    if (f < 86400) return `in ${Math.round(f / 3600)} h`;
    return `in ${Math.round(f / 86400)} d`;
  }
  if (s < 5) return "just now";
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
  return `${Math.floor(s / 86400)} d ago`;
}

export function fmtBytes(n: number | null | undefined): string {
  if (n === null || n === undefined) return "—";
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / 1048576).toFixed(1)} MB`;
  return `${(n / 1073741824).toFixed(2)} GB`;
}

export function basename(p: string | null | undefined): string {
  if (!p) return "";
  const parts = p.split(/[\\/]/);
  return parts[parts.length - 1] || p;
}

export function shortHash(h: string | null | undefined, n = 10): string {
  return h ? h.slice(0, n) : "—";
}

const OP_VERBS: Record<string, string> = {
  FILE_CREATE: "created",
  FILE_MODIFY: "modified",
  FILE_DELETE: "deleted",
  FILE_RENAME: "renamed",
  FILE_MOVE: "moved",
  DIRECTORY_CREATE: "created folder",
  DIRECTORY_DELETE: "deleted folder",
};

export function opVerb(kind: string | null | undefined): string {
  if (!kind) return "changed";
  return OP_VERBS[kind] ?? OP_VERBS[kind.toUpperCase()] ?? kind.toLowerCase().replace(/_/g, " ");
}

export function describeOp(op: CommittedOp): string {
  const target = op.newPath && op.newPath !== op.path ? `${op.path} → ${op.newPath}` : op.path;
  return `${op.clientName} ${opVerb(op.kind)} ${target}`;
}

function d(item: ActivityItem): Record<string, any> {
  return item.detail && typeof item.detail === "object" ? (item.detail as Record<string, any>) : {};
}

export function describeActivity(item: ActivityItem): string {
  const det = d(item);
  const file = item.path ? basename(item.path) : "";
  const who = item.actor && item.actor !== "local" ? item.actor : "You";
  const k = item.kind;
  if (k === "commit.remote") return `${item.actor ?? "Someone"} ${opVerb(det.kind)} ${file}${det.merged ? " (auto-merged)" : ""}`;
  if (k === "commit.own") return `${who} ${opVerb(det.kind)} ${file} — saved on host${det.merged ? " (auto-merged)" : ""}`;
  if (k.startsWith("local.")) return `Local change: ${opVerb(k.slice(6))} ${file} — sent to host`;
  if (k === "studio.applied") return `Applied in Roblox Studio: ${item.path ?? ""}${det.type ? ` (${det.type})` : ""}`;
  if (k === "conflict.resolved") return `Conflict on ${file} resolved (${det.choice ?? "?"})`;
  if (k === "conflict.proposal") return `${item.actor ?? "Agent"} proposed a conflict resolution`;
  if (k === "remote.deferred") return `Remote change to ${file} held back: ${det.reason ?? "local edits pending"}`;
  if (k === "rejected") return `Host rejected change to ${file}: ${det.message ?? det.code ?? ""}`;
  if (k === "apply.error") return `Could not apply ${file}: ${det.message ?? ""}`;
  if (k === "restore.file") return `${file} restored to revision ${item.revision ?? "?"}`;
  if (k === "backup.local") return `Local backup created (${det.files ?? "?"} files, ${det.reason ?? ""})`;
  if (k === "backup.file") return `Backed up ${file} (${det.reason ?? ""})`;
  if (k === "guard.hold") return `Mass delete held back: ${det.deletes ?? "?"} deletions wait for confirmation`;
  if (k === "guard.approved") return `Mass delete approved (${det.deletes ?? "?"} files)`;
  if (k === "guard.restored") return `Mass delete undone: ${det.restored ?? "?"} files restored`;
  if (k === "join.review") return `Join review: ${det.download ?? 0} to download, ${det.differ ?? 0} differ, ${det.localOnly ?? 0} local only`;
  if (k === "join.declined") return "Join declined — sync paused";
  if (k === "join.complete") return `Joined project at revision ${item.revision ?? "?"}`;
  if (k === "resync.complete") return `Full resync completed at revision ${item.revision ?? "?"}`;
  if (k === "connection.up") return `Connected to host${det.role ? ` as ${det.role}` : ""}`;
  if (k === "connection.fatal") return `Connection stopped: ${det.message ?? ""}`;
  if (k === "connection.host_disconnect") return `Host closed the connection${det.reason ? `: ${det.reason}` : ""}`;
  if (k === "sync.caught_up") return `Caught up with host at revision ${item.revision ?? "?"}`;
  if (k === "sync.paused") return "Sync paused";
  if (k === "sync.resumed") return "Sync resumed";
  if (k === "root.missing") return "Project folder is missing";
  if (k === "root.restored") return "Project folder is back";
  if (k === "lock.unblocked") return `${file} is no longer blocked by a lock`;
  return `${k}${item.path ? ` ${item.path}` : ""}`;
}

export function isConflictActivity(item: ActivityItem): boolean {
  return item.kind.startsWith("conflict") || (item.kind === "rejected" && d(item).code === "CONFLICT");
}

export function isStudioActivity(item: ActivityItem): boolean {
  return item.kind.startsWith("studio") || item.actor === "studio" || d(item).origin === "studio";
}

export function activityTone(item: ActivityItem): "neutral" | "success" | "warning" | "danger" | "info" | "accent" {
  const k = item.kind;
  if (isConflictActivity(item) && k !== "conflict.resolved") return "danger";
  if (k === "rejected" || k === "apply.error" || k === "connection.fatal" || k === "root.missing") return "danger";
  if (k.startsWith("guard") || k === "remote.deferred" || k === "connection.host_disconnect" || k === "sync.paused") return "warning";
  if (isStudioActivity(item)) return "accent";
  if (k === "commit.remote") return "info";
  if (k === "commit.own" || k === "conflict.resolved" || k === "sync.caught_up" || k === "join.complete") return "success";
  return "neutral";
}

export function plural(n: number, one: string, many = one + "s"): string {
  return `${n} ${n === 1 ? one : many}`;
}
