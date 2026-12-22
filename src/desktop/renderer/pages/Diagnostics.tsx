import { useMemo, useState } from "react";
import { Info, ShieldCheck, FileArchive, FolderOpen, ScrollText, CircleCheck, CircleX, RefreshCw } from "lucide-react";
import { call, type AppInfo, type AuditEvent } from "../lib/api";
import { useCall, useNexus } from "../lib/store";
import { fmtDateTime, fmtTime } from "../lib/format";
import { ActionButton, Badge, Button, Card, ErrorNote, KV, Mono, PageHeader, Spinner, Table } from "../components/ui";
import { ConnectivityPanel } from "../components/Connectivity";

interface VerifyResult {
  consistent: boolean;
  localChangesNotYetSynced: string[];
  remoteChangesNotApplied: string[];
  revision: number;
  headRevision: number;
  studio: { state: string; appliedRevision: number } | null;
}

function PathBlock({ title, paths }: { title: string; paths: string[] }) {
  if (!paths.length) return null;
  return (
    <div style={{ marginTop: 8 }}>
      <div className="small strong">
        {title} ({paths.length})
      </div>
      <div className="path-list">
        {paths.slice(0, 200).map((p) => (
          <div key={p} className="mono small">
            {p}
          </div>
        ))}
        {paths.length > 200 ? <div className="muted small">… and {paths.length - 200} more</div> : null}
      </div>
    </div>
  );
}

export function DiagnosticsPage() {
  const { status, audit } = useNexus();
  const info = useCall<AppInfo>("app.info");
  const [verify, setVerify] = useState<VerifyResult | null>(null);
  const [exported, setExported] = useState<string | null>(null);
  const hasSession = !!status?.sync;
  const isHost = !!status?.session?.isHost;
  const stored = useCall<AuditEvent[]>(isHost ? "audit.list" : null, { limit: 200 }, [status?.session?.project.projectId]);
  const auditKey = (a: AuditEvent) => `${a.ts}|${a.kind}|${a.clientId ?? ""}|${JSON.stringify(a.detail ?? null)}`;
  const auditRows = useMemo(() => {
    const seen = new Set<string>();
    const out: Array<AuditEvent & { key: string }> = [];
    for (const a of [...audit, ...(stored.data ?? [])]) {
      const k = auditKey(a);
      if (seen.has(k)) continue;
      seen.add(k);
      out.push({ ...a, key: k });
    }
    return out.sort((x, y) => y.ts.localeCompare(x.ts));
  }, [audit, stored.data]);

  return (
    <div className="page">
      <PageHeader title="Diagnostics" description="Checks and data for troubleshooting. Exports are redacted (tokens and secrets removed) and contain no project file contents." />
      <div className="grid-2">
        <Card title="Application" icon={<Info size={16} />}>
          {info.error ? (
            <ErrorNote message={info.error} />
          ) : !info.data ? (
            <Spinner />
          ) : (
            <KV
              items={[
                ["Version", info.data.version],
                ["Platform", info.data.platform],
                ["Data folder", <Mono key="d">{info.data.dataDir}</Mono>],
                ["Secret encryption (safeStorage)", info.data.safeStorage ? <Badge key="s" tone="success">available</Badge> : <Badge key="s" tone="warning">not available</Badge>],
                status ? ["Process", `pid ${status.app.pid} · ${status.app.memoryMb} MB`] : null,
              ]}
            />
          )}
        </Card>
        <Card title="Diagnostics export" icon={<FileArchive size={16} />} subtitle="Status, settings and logs in one archive to send for support.">
          <div className="row gap-sm">
            <ActionButton variant="primary" icon={<FileArchive size={14} />} action={() => call<{ file: string }>("diagnostics.export")} onDone={(r) => setExported(r.file)} success="Diagnostics exported" errorTitle="Export failed">
              Export diagnostics
            </ActionButton>
            {exported ? (
              <ActionButton icon={<FolderOpen size={14} />} action={() => call("shell.showItem", { path: exported })} errorTitle="Cannot open folder">
                Show in folder
              </ActionButton>
            ) : null}
          </div>
          {exported ? (
            <div className="code-box">
              <div className="code-text mono">{exported}</div>
            </div>
          ) : null}
        </Card>
      </div>

      <Card
        title="Verify project"
        icon={<ShieldCheck size={16} />}
        subtitle="Rescans the folder and compares it with the last known host state."
        actions={
          <ActionButton size="sm" variant="primary" disabled={!hasSession} action={() => call<VerifyResult>("verify")} onDone={setVerify} errorTitle="Verify failed">
            Run verify
          </ActionButton>
        }
      >
        {!hasSession ? (
          <div className="muted small">Needs an active session.</div>
        ) : !verify ? (
          <div className="muted small">Not run yet.</div>
        ) : (
          <>
            <div className="row gap-sm">
              {verify.consistent ? <CircleCheck size={18} className="text-success" /> : <CircleX size={18} className="text-danger" />}
              <strong>{verify.consistent ? "Folder and host are consistent" : "Differences found"}</strong>
            </div>
            <KV
              items={[
                ["Revision", `${verify.revision} / host ${verify.headRevision}`],
                ["Studio", verify.studio ? `${verify.studio.state}, applied revision ${verify.studio.appliedRevision}` : "not active"],
              ]}
            />
            <PathBlock title="Local changes not yet synced" paths={verify.localChangesNotYetSynced} />
            <PathBlock title="Remote changes not applied locally" paths={verify.remoteChangesNotApplied} />
          </>
        )}
      </Card>

      <ConnectivityPanel />

      <Card
        title="Recent audit events"
        icon={<ScrollText size={16} />}
        subtitle="Security-relevant events recorded by the host (last 200), updated live. Only available while hosting."
        flush
        actions={
          <Button size="sm" icon={<RefreshCw size={13} />} disabled={!isHost} loading={stored.loading} onClick={() => void stored.reload()}>
            Refresh
          </Button>
        }
      >
        <ErrorNote message={stored.error} />
        <Table<AuditEvent & { key: string }>
          rows={auditRows}
          rowKey={(a) => a.key}
          compact
          empty={isHost ? (stored.loading ? "Loading…" : "No audit events yet.") : "Audit events are recorded on the host."}
          columns={[
            { key: "ts", header: "Time", width: "90px", render: (a) => <span title={fmtDateTime(a.ts)}>{fmtTime(a.ts)}</span> },
            { key: "kind", header: "Event", render: (a) => <Badge>{a.kind}</Badge> },
            { key: "client", header: "Client", render: (a) => (a.clientId ? <Mono>{a.clientId}</Mono> : <span className="muted">—</span>) },
            { key: "detail", header: "Detail", render: (a) => <span className="mono small">{a.detail === null || a.detail === undefined ? "" : JSON.stringify(a.detail)}</span> },
          ]}
        />
      </Card>
    </div>
  );
}
