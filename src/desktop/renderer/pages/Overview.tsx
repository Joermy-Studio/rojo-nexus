import {
  Users, Server, Cloud, FileText, Upload, GitMerge, Hash, Clock, Gauge, Gamepad2, Bot, Lock, ListTodo, Archive, MemoryStick, FolderOpen, Share2,
} from "lucide-react";
import { useNexus, useCall, useEvent, useNow, useThrottled } from "../lib/store";
import type { FileRow } from "../lib/api";
import { deriveOverall, derivePipeline, totalConflicts, tunnelTone, studioStateTone, syncStateTone } from "../lib/derive";
import { relTime, fmtDateTime } from "../lib/format";
import { Card, PageHeader, Stat, EmptyState, Button, StatusPill, Badge, KV, Mono } from "../components/ui";

function hostOf(url: string | null | undefined): string {
  if (!url) return "—";
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

export function OverviewPage() {
  const { status, navigate } = useNexus();
  const now = useNow(5000);
  const session = status?.session ?? null;
  const isHost = !!session?.isHost;
  const files = useCall<FileRow[]>(session && !isHost ? "files.list" : null, undefined, [session?.project.projectId]);
  const reloadFiles = useThrottled(() => void files.reload(), 5000);
  useEvent(["engine:activity"], (a) => {
    if (!isHost && typeof a?.kind === "string" && (a.kind.startsWith("commit.") || a.kind.startsWith("local.") || a.kind.endsWith("complete"))) reloadFiles();
  });

  if (!status) return <EmptyState title="Connecting to the backend…" />;
  if (!session || !status.sync) {
    return (
      <div className="page">
        <PageHeader title="Overview" description="No project session is running on this PC." />
        <EmptyState
          icon={<Share2 size={28} />}
          title="Start or join a project"
          body="Host a project folder for your team, join one with an invite code, or reopen a known project."
          action={
            <div className="row gap">
              <Button variant="primary" onClick={() => navigate("hostjoin")}>
                Host or join
              </Button>
              <Button onClick={() => navigate("projects")} icon={<FolderOpen size={15} />}>
                Known projects
              </Button>
            </div>
          }
        />
      </div>
    );
  }

  const sync = status.sync;
  const overall = deriveOverall(status);
  const stages = derivePipeline(status);
  const devs = status.developers;
  const online = devs.filter((d) => d.online).length;
  const conflicts = totalConflicts(status);
  const pending = sync.dirty + sync.inflight;
  const fileCount = isHost ? status.host?.files ?? null : files.data ? files.data.filter((f) => f.kind === "file").length : null;
  const st = status.studio;
  const tunnel = status.tunnel;

  return (
    <div className="page">
      <PageHeader
        title={session.project.name}
        description={
          <>
            <Mono>{session.project.root}</Mono> · {isHost ? "hosted on this PC" : "joined"} · you are <strong>{status.app.displayName}</strong>
          </>
        }
        actions={<StatusPill tone={overall.tone} label={overall.label} pulse={overall.pulse} />}
      />

      <Card className="pipeline-card" title="Where are my changes?" subtitle={overall.detail}>
        <div className="pipeline-big">
          {stages.map((s) => (
            <div key={s.key} className={`pipeline-big-step ${s.state}`}>
              <div className="pipeline-big-value">{s.value}</div>
              <div className="pipeline-big-label">{s.label}</div>
              <div className="pipeline-big-hint">{s.hint}</div>
            </div>
          ))}
        </div>
      </Card>

      <div className="stat-grid">
        <Stat label="Session" icon={<Server size={14} />} value={isHost ? "Host" : "Client"} sub={<Badge tone={syncStateTone(sync.state)}>{sync.state}</Badge>} onClick={() => navigate("hostjoin")} />
        <Stat label="Developers online" icon={<Users size={14} />} value={`${online}/${devs.length}`} sub={devs.filter((d) => d.online).map((d) => d.displayName).join(", ") || "nobody online"} onClick={() => navigate("developers")} />
        <Stat label="Active host" icon={<Server size={14} />} value={isHost ? "This PC" : hostOf(sync.url)} sub={sync.connectionError ?? `connection: ${sync.connection}`} />
        <Stat
          label="Tunnel"
          icon={<Cloud size={14} />}
          tone={isHost && tunnel.mode === "quick" ? tunnelTone(tunnel.state) : "neutral"}
          value={isHost ? tunnel.state : "—"}
          sub={isHost ? `mode: ${tunnel.mode ?? "—"}${tunnel.lastError ? ` · ${tunnel.lastError}` : ""}` : "only on the host"}
          onClick={() => navigate("network")}
        />
        <Stat label="Synced files" icon={<FileText size={14} />} value={fileCount ?? "…"} sub={files.error ?? (isHost ? "files on host" : "files in project")} onClick={() => navigate("files")} />
        <Stat label="Pending changes" icon={<Upload size={14} />} tone={pending ? "info" : "neutral"} value={pending} sub={`${sync.dirty} local · ${sync.inflight} in flight · ${sync.outbox} outbox`} />
        <Stat label="Conflicts" icon={<GitMerge size={14} />} tone={conflicts ? "danger" : "success"} value={conflicts} sub={`${status.conflicts} local · ${status.hostConflicts} project · ${st?.conflicts.length ?? 0} studio`} onClick={() => navigate("conflicts")} />
        <Stat label="Current revision" icon={<Hash size={14} />} value={sync.lastRevision} sub={`host head ${sync.headRevision}`} onClick={() => navigate("history")} />
        <Stat label="Last successful sync" icon={<Clock size={14} />} value={relTime(sync.lastSyncAt, now)} sub={fmtDateTime(sync.lastSyncAt)} />
        <Stat label="Latency" icon={<Gauge size={14} />} value={sync.latencyMs === null ? "—" : `${sync.latencyMs} ms`} sub={sync.lastConnectedAt ? `connected ${relTime(sync.lastConnectedAt, now)}` : "not connected yet"} />
        <Stat
          label="Roblox Studio"
          icon={<Gamepad2 size={14} />}
          tone={st ? studioStateTone(st.state) : "neutral"}
          value={st?.state ?? "—"}
          sub={st?.connected ? `${st.placeName ?? "place"} · rev ${st.appliedRevision}/${st.headRevision}` : "not connected"}
          onClick={() => navigate("studio")}
        />
        <Stat
          label="Claude MCP"
          icon={<Bot size={14} />}
          value={status.mcp.lastCallAt ? relTime(status.mcp.lastCallAt, now) : "no calls"}
          sub={status.mcp.localApiPort ? `local API 127.0.0.1:${status.mcp.localApiPort}` : "local API not running"}
          onClick={() => navigate("agents")}
        />
        <Stat label="Active locks" icon={<Lock size={14} />} value={status.locks.length} sub={status.locks.slice(0, 2).map((l) => `${l.path} (${l.ownerName})`).join(", ") || "no locks"} onClick={() => navigate("developers")} />
        <Stat label="Open tasks" icon={<ListTodo size={14} />} value={status.tasks.length} sub={`${status.tasks.filter((t) => t.status === "in_progress").length} in progress`} onClick={() => navigate("tasks")} />
        <Stat
          label="Last backup"
          icon={<Archive size={14} />}
          value={status.lastBackup?.createdAt ? relTime(status.lastBackup.createdAt, now) : "none"}
          sub={status.lastBackup ? `${status.lastBackup.reason ?? ""} · ${status.lastBackup.files ?? "?"} files` : isHost && status.host?.lastSnapshotAt ? `last snapshot ${relTime(status.host.lastSnapshotAt, now)}` : "no local backup yet"}
          onClick={() => navigate("backups")}
        />
        <Stat label="Memory" icon={<MemoryStick size={14} />} value={`${status.app.memoryMb} MB`} sub={`pid ${status.app.pid}`} />
      </div>

      <div className="grid-2">
        <Card title="Session details">
          <KV
            items={[
              ["Project ID", <Mono key="p">{session.project.projectId}</Mono>],
              ["Role", sync.role ?? "—"],
              ["Host address", <Mono key="u">{isHost ? session.publicUrl ?? "—" : sync.url}</Mono>],
              ["Local API", session.localApiPort ? `127.0.0.1:${session.localApiPort}` : "not running"],
              isHost && status.host ? ["Host connections", String(status.host.connections)] : null,
              ["Blocked files", String(sync.blocked)],
              ["Studio lease", status.lease?.holderName ? `${status.lease.holderName} (gen ${status.lease.generation})` : "free"],
            ]}
          />
        </Card>
        <Card title="Restore requests" subtitle="Agents can request restores; you approve them on the Backups page">
          {status.restoreRequests.length === 0 ? (
            <div className="muted small">No pending requests.</div>
          ) : (
            <div className="stack">
              {status.restoreRequests.map((r) => (
                <div key={r.requestId} className="row between">
                  <span>
                    {r.requestedBy}: {r.path ?? r.snapshotId} {r.revision ? `@${r.revision}` : ""}
                  </span>
                  <Button size="sm" onClick={() => navigate("backups")}>
                    Review
                  </Button>
                </div>
              ))}
            </div>
          )}
        </Card>
      </div>
    </div>
  );
}
