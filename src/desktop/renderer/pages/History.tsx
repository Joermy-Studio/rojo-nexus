import { useMemo, useState } from "react";
import { History as HistoryIcon, RefreshCw } from "lucide-react";
import type { CommittedOp, SnapshotInfo } from "../lib/api";
import { useCall, useEvent, useNexus, useThrottled } from "../lib/store";
import { fmtBytes, fmtDateTime, opVerb } from "../lib/format";
import { Badge, Button, Card, EmptyState, ErrorNote, Mono, PageHeader, Spinner, Table } from "../components/ui";

const KINDS = ["FILE_CREATE", "FILE_MODIFY", "FILE_DELETE", "FILE_RENAME", "FILE_MOVE", "DIRECTORY_CREATE", "DIRECTORY_DELETE"];

export function HistoryPage() {
  const { status, navigate } = useNexus();
  const hasSession = !!status?.sync;
  const [limit, setLimit] = useState(200);
  const hist = useCall<CommittedOp[]>(hasSession ? "history" : null, { limit }, [status?.session?.project.projectId]);
  const snaps = useCall<SnapshotInfo[]>(hasSession ? "snapshots.list" : null, undefined, [status?.session?.project.projectId]);
  const reload = useThrottled(() => void hist.reload(), 3000);
  useEvent(["engine:activity"], (a) => {
    if (typeof a?.kind === "string" && a.kind.startsWith("commit.")) reload();
  });
  const [text, setText] = useState("");
  const [kind, setKind] = useState("");
  const [who, setWho] = useState("");
  const [origin, setOrigin] = useState("");

  const ops = hist.data ?? [];
  const people = useMemo(() => [...new Set(ops.map((o) => o.clientName))].sort(), [ops]);
  const origins = useMemo(() => [...new Set(ops.map((o) => o.origin))].sort(), [ops]);
  const rows = useMemo(() => {
    const q = text.trim().toLowerCase();
    return ops.filter((o) => (!q || o.path.toLowerCase().includes(q) || (o.newPath ?? "").toLowerCase().includes(q) || String(o.revision) === q) && (!kind || o.kind === kind) && (!who || o.clientName === who) && (!origin || o.origin === origin));
  }, [ops, text, kind, who, origin]);

  if (!hasSession) {
    return (
      <div className="page">
        <PageHeader title="Version History" />
        <EmptyState icon={<HistoryIcon size={28} />} title="No active session" />
      </div>
    );
  }

  return (
    <div className="page">
      <PageHeader
        title="Version History"
        description="Every change committed by the host, newest first. Click a row to open the file with its restore options."
        actions={
          <Button icon={<RefreshCw size={14} />} onClick={() => { void hist.reload(); void snaps.reload(); }} loading={hist.loading}>
            Refresh
          </Button>
        }
      />
      <div className="filters">
        <input className="input grow" placeholder="Filter by path or revision…" value={text} onChange={(e) => setText(e.target.value)} />
        <select className="input" value={who} onChange={(e) => setWho(e.target.value)}>
          <option value="">Everyone</option>
          {people.map((p) => (
            <option key={p}>{p}</option>
          ))}
        </select>
        <select className="input" value={kind} onChange={(e) => setKind(e.target.value)}>
          <option value="">All kinds</option>
          {KINDS.map((k) => (
            <option key={k} value={k}>
              {opVerb(k)}
            </option>
          ))}
        </select>
        <select className="input" value={origin} onChange={(e) => setOrigin(e.target.value)}>
          <option value="">All origins</option>
          {origins.map((o) => (
            <option key={o}>{o}</option>
          ))}
        </select>
        <select className="input" value={limit} onChange={(e) => setLimit(Number(e.target.value))} title="How many revisions to load">
          <option value={200}>Last 200</option>
          <option value={500}>Last 500</option>
        </select>
      </div>
      <ErrorNote message={hist.error} />
      <Card flush>
        {hist.loading && !hist.data ? (
          <div className="pad">
            <Spinner label="Loading history…" />
          </div>
        ) : (
          <Table<CommittedOp>
            rows={rows}
            rowKey={(o) => o.operationId}
            compact
            onRowClick={(o) => navigate("files", o.newPath ?? o.path)}
            empty={ops.length ? "No revision matches the filter." : "No changes committed yet."}
            columns={[
              { key: "rev", header: "Rev", width: "70px", render: (o) => <Badge mono>r{o.revision}</Badge> },
              { key: "time", header: "Time", width: "170px", render: (o) => fmtDateTime(o.hostTime) },
              { key: "who", header: "Who", render: (o) => o.clientName },
              { key: "kind", header: "Change", render: (o) => opVerb(o.kind) },
              { key: "path", header: "Path", render: (o) => <Mono>{o.newPath && o.newPath !== o.path ? `${o.path} → ${o.newPath}` : o.path}</Mono> },
              { key: "size", header: "Size", align: "right", render: (o) => (o.kind.startsWith("DIRECTORY") || o.kind === "FILE_DELETE" ? "—" : fmtBytes(o.size)) },
              { key: "origin", header: "Origin", render: (o) => <Badge tone={o.origin === "studio" ? "accent" : o.origin === "mcp" ? "info" : o.origin === "restore" ? "warning" : "neutral"}>{o.origin}</Badge> },
              { key: "merged", header: "Merged", render: (o) => (o.merged ? <Badge tone="success">merged</Badge> : <span className="muted">—</span>) },
            ]}
          />
        )}
      </Card>
      <Card title="Snapshots" subtitle="Full project states on the host. Restore them on the Backups page." flush actions={<Button size="sm" onClick={() => navigate("backups")}>Open Backups</Button>}>
        <ErrorNote message={snaps.error} />
        <Table<SnapshotInfo>
          rows={snaps.data ?? []}
          rowKey={(s) => s.snapshotId}
          compact
          empty="No snapshots yet."
          columns={[
            { key: "label", header: "Label", render: (s) => s.label },
            { key: "rev", header: "Revision", render: (s) => s.revision },
            { key: "files", header: "Files", render: (s) => s.fileCount },
            { key: "by", header: "By", render: (s) => s.createdBy },
            { key: "time", header: "Created", render: (s) => fmtDateTime(s.createdAt) },
          ]}
        />
      </Card>
    </div>
  );
}
