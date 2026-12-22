import { Users, UserX, Unlock } from "lucide-react";
import { call, type LockInfo, type PresenceInfo } from "../lib/api";
import { useNexus, useNow } from "../lib/store";
import { fmtDateTime, relTime } from "../lib/format";
import { ActionButton, Badge, Card, Dot, EmptyState, Mono, PageHeader, Table } from "../components/ui";

export function DevelopersPage() {
  const { status } = useNexus();
  const now = useNow(5000);
  if (!status?.sync || !status.session) {
    return (
      <div className="page">
        <PageHeader title="Developers" />
        <EmptyState icon={<Users size={28} />} title="No active session" body="Developers appear once you host or join a project." />
      </div>
    );
  }
  const isHost = status.session.isHost;
  const me = status.session.project.clientId;
  const head = status.sync.headRevision;
  const devs = [...status.developers].sort((a, b) => Number(b.online) - Number(a.online) || a.displayName.localeCompare(b.displayName));

  return (
    <div className="page">
      <PageHeader title="Developers" description={`${devs.filter((d) => d.online).length} of ${devs.length} online · host head revision ${head}`} />
      <Card flush>
        <Table<PresenceInfo>
          rows={devs}
          rowKey={(d) => d.clientId}
          empty="No developer information yet."
          columns={[
            {
              key: "name",
              header: "Name",
              render: (d) => (
                <div className="row gap-sm">
                  <Dot tone={d.online ? "success" : "neutral"} />
                  <div>
                    <div className="strong">
                      {d.displayName} {d.clientId === me ? <Badge tone="accent">you</Badge> : null}
                    </div>
                    <Mono>{d.clientId}</Mono>
                  </div>
                </div>
              ),
            },
            { key: "role", header: "Role", render: (d) => <Badge tone={d.role === "owner" ? "accent" : d.role === "viewer" ? "neutral" : "info"}>{d.role}</Badge> },
            { key: "online", header: "Online", render: (d) => (d.online ? <Badge tone="success">online</Badge> : <Badge>offline</Badge>) },
            { key: "seen", header: "Last seen", render: (d) => <span title={fmtDateTime(d.lastSeen)}>{d.online ? "now" : relTime(d.lastSeen, now)}</span> },
            {
              key: "acked",
              header: "Acked rev",
              render: (d) => (
                <span className={d.ackedRevision >= head ? "" : "text-warning"}>
                  {d.ackedRevision}
                  <span className="muted">/{head}</span>
                </span>
              ),
            },
            { key: "pending", header: "Pending ops", render: (d) => (d.pendingOps ? <Badge tone="info">{d.pendingOps}</Badge> : <span className="muted">0</span>) },
            {
              key: "studio",
              header: "Studio",
              render: (d) =>
                d.studio?.connected ? (
                  <div className="small">
                    <Badge tone={d.studio.role === "writer" ? "success" : "info"}>{d.studio.role}</Badge> {d.studio.mode} · place {d.studio.placeId ?? "?"} · rev {d.studio.appliedRevision}
                    {d.studio.pendingApply ? ` · ${d.studio.pendingApply} pending` : ""}
                  </div>
                ) : (
                  <span className="muted">—</span>
                ),
            },
            { key: "agent", header: "Agent", render: (d) => (d.agent ? <span className="small" title={`updated ${fmtDateTime(d.agent.updatedAt)}`}>{d.agent.name}: {d.agent.status}</span> : <span className="muted">—</span>) },
            { key: "lat", header: "Latency", render: (d) => (d.latencyMs === null ? <span className="muted">—</span> : `${d.latencyMs} ms`) },
            {
              key: "a",
              header: "",
              align: "right",
              render: (d) =>
                isHost && d.clientId !== me ? (
                  <ActionButton
                    size="sm"
                    variant="ghost"
                    icon={<UserX size={13} />}
                    title="Remove this developer from the project"
                    action={() => call("clients.kick", { clientId: d.clientId })}
                    success={`${d.displayName} removed from the project`}
                    confirm={{ title: `Remove ${d.displayName}?`, body: "Their access is revoked and an open connection is closed. They need a new invite to come back. Files on their PC stay as they are; changes not yet sent are not uploaded.", confirmLabel: "Remove developer", danger: true }}
                  >
                    Kick
                  </ActionButton>
                ) : null,
            },
          ]}
        />
      </Card>

      <Card title="Locks" subtitle="Files and folders reserved by a developer or agent" flush>
        <Table<LockInfo>
          rows={status.locks}
          rowKey={(l) => l.lockId}
          compact
          empty="No active locks."
          columns={[
            { key: "path", header: "Path", render: (l) => <Mono>{l.path}</Mono> },
            { key: "scope", header: "Scope", render: (l) => l.scope },
            { key: "owner", header: "Owner", render: (l) => `${l.ownerName} (${l.ownerLabel})` },
            { key: "exp", header: "Expires", render: (l) => <span title={fmtDateTime(l.expiresAt)}>{relTime(l.expiresAt, now)}</span> },
            {
              key: "a",
              header: "",
              align: "right",
              render: (l) =>
                isHost ? (
                  <ActionButton size="sm" variant="ghost" icon={<Unlock size={13} />} action={() => call("locks.override", { lockId: l.lockId })} success="Lock released" confirm={{ title: "Release this lock?", body: `${l.ownerName} (${l.ownerLabel}) loses the reservation on ${l.path}. Their unsaved work is not affected, but others may now edit the file.`, confirmLabel: "Release lock", danger: true }}>
                    Override
                  </ActionButton>
                ) : null,
            },
          ]}
        />
      </Card>
    </div>
  );
}
