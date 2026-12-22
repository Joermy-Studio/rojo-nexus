import { useEffect, useState } from "react";
import { Archive, Camera, Download, Upload, FolderOpen, RotateCcw, RefreshCw, CheckCircle2 } from "lucide-react";
import { call, errMsg, type BackupRow, type RestoreRequest, type SnapshotInfo } from "../lib/api";
import { useCall, useNexus } from "../lib/store";
import { useToast } from "../lib/toast";
import { fmtDateTime, relTime } from "../lib/format";
import { ActionButton, Badge, Button, Card, Checkbox, ConfirmModal, EmptyState, ErrorNote, Modal, Mono, Note, PageHeader, Spinner, Table } from "../components/ui";

interface RestorePlan {
  snapshotId: string;
  changes: Array<{ path: string; action: "create" | "modify" | "delete" | string }>;
}

function SnapshotRestore({ snap, onClose, onDone }: { snap: SnapshotInfo | null; onClose: () => void; onDone: () => void }) {
  const toast = useToast();
  const [plan, setPlan] = useState<RestorePlan | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [understood, setUnderstood] = useState(false);
  const [final, setFinal] = useState(false);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    setPlan(null);
    setError(null);
    setUnderstood(false);
    setFinal(false);
    if (!snap) return;
    call<RestorePlan>("restore.preview", { snapshotId: snap.snapshotId })
      .then(setPlan)
      .catch((e) => setError(errMsg(e)));
  }, [snap]);
  if (!snap) return null;
  const counts = { create: 0, modify: 0, delete: 0 } as Record<string, number>;
  for (const c of plan?.changes ?? []) counts[c.action] = (counts[c.action] ?? 0) + 1;

  const run = async () => {
    setBusy(true);
    try {
      const r = await call<{ applied: number; failed: string[]; safetySnapshot: string }>("restore.snapshot", { snapshotId: snap.snapshotId });
      if (r.failed.length) toast.push("warning", `Restore finished with ${r.failed.length} failure(s)`, `${r.applied} applied. Failed: ${r.failed.slice(0, 5).join(", ")}`);
      else toast.success("Snapshot restored", `${r.applied} change(s) applied. Safety snapshot ${r.safetySnapshot} was created first.`);
      onDone();
      onClose();
    } catch (e) {
      toast.error("Restore failed", errMsg(e));
    } finally {
      setBusy(false);
      setFinal(false);
    }
  };

  return (
    <>
      <Modal
        open={!final}
        onClose={onClose}
        width={720}
        title={`Restore snapshot “${snap.label}”`}
        footer={
          <>
            <Button variant="ghost" onClick={onClose}>
              Cancel
            </Button>
            <Button variant="danger" disabled={!plan || !understood || plan.changes.length === 0} onClick={() => setFinal(true)}>
              Continue…
            </Button>
          </>
        }
      >
        <Note tone="warning">
          The project goes back to revision {snap.revision} ({fmtDateTime(snap.createdAt)}). Every change is applied as a new revision for all developers; a safety snapshot of the current state is
          created first, and history is not rewritten.
        </Note>
        {error ? (
          <ErrorNote message={error} title="Preview failed" />
        ) : !plan ? (
          <Spinner label="Computing changes…" />
        ) : plan.changes.length === 0 ? (
          <div className="muted">The project already matches this snapshot. Nothing to restore.</div>
        ) : (
          <>
            <div className="row gap-sm" style={{ margin: "8px 0" }}>
              <Badge tone="success">{counts.create ?? 0} create</Badge>
              <Badge tone="info">{counts.modify ?? 0} modify</Badge>
              <Badge tone="danger">{counts.delete ?? 0} delete</Badge>
            </div>
            <div className="path-list">
              {plan.changes.slice(0, 500).map((c) => (
                <div key={c.path} className="row gap-sm small">
                  <Badge tone={c.action === "delete" ? "danger" : c.action === "create" ? "success" : "info"}>{c.action}</Badge>
                  <span className="mono">{c.path}</span>
                </div>
              ))}
              {plan.changes.length > 500 ? <div className="muted small">… and {plan.changes.length - 500} more</div> : null}
            </div>
            <Checkbox checked={understood} onChange={setUnderstood} label="I understand that these changes reach every connected developer." />
          </>
        )}
      </Modal>
      <ConfirmModal open={final} title="Restore now?" confirmLabel="Restore snapshot" danger busy={busy} onCancel={() => setFinal(false)} onConfirm={() => void run()}>
        {plan?.changes.length ?? 0} file change(s) are applied to the project “{snap.label}” state. This is the second confirmation.
      </ConfirmModal>
    </>
  );
}

export function BackupsPage() {
  const { status } = useNexus();
  const hasSession = !!status?.sync;
  const isHost = !!status?.session?.isHost;
  const pid = status?.session?.project.projectId;
  const backups = useCall<BackupRow[]>(hasSession ? "backups.list" : null, undefined, [pid]);
  const snaps = useCall<SnapshotInfo[]>(hasSession ? "snapshots.list" : null, undefined, [pid]);
  const [label, setLabel] = useState("");
  const [restoreSnap, setRestoreSnap] = useState<SnapshotInfo | null>(null);

  if (!hasSession) {
    return (
      <div className="page">
        <PageHeader title="Backups" />
        <EmptyState icon={<Archive size={28} />} title="No active session" />
      </div>
    );
  }
  const requests = status!.restoreRequests;
  return (
    <div className="page">
      <PageHeader title="Backups" description="Snapshots live on the host; local backups are made automatically before risky operations on this PC." />

      {requests.length ? (
        <Card title="Restore requests" subtitle="Agents can only request restores. Approve to run them." flush>
          <Table<RestoreRequest>
            rows={requests}
            rowKey={(r) => r.requestId}
            compact
            columns={[
              { key: "who", header: "Requested by", render: (r) => r.requestedBy },
              { key: "what", header: "What", render: (r) => (r.kind === "file" ? <Mono>{`${r.path} @ r${r.revision}`}</Mono> : <>snapshot <Mono>{r.snapshotId}</Mono></>) },
              { key: "when", header: "When", render: (r) => relTime(r.createdAt) },
              {
                key: "a",
                header: "",
                align: "right",
                render: (r) => (
                  <ActionButton
                    size="sm"
                    variant="primary"
                    icon={<CheckCircle2 size={13} />}
                    disabled={r.kind === "snapshot" && !isHost}
                    title={r.kind === "snapshot" && !isHost ? "Snapshot restores run on the host" : undefined}
                    action={() => call("restore.approve", { requestId: r.requestId })}
                    success="Restore executed"
                    confirm={{
                      title: "Approve restore?",
                      body: r.kind === "file" ? `${r.path} is restored to revision ${r.revision} as a new change for everyone.` : `The whole project is restored to snapshot ${r.snapshotId} for everyone (a safety snapshot is created first).`,
                      confirmLabel: "Approve and restore",
                      danger: r.kind === "snapshot",
                    }}
                  >
                    Approve
                  </ActionButton>
                ),
              },
            ]}
          />
        </Card>
      ) : null}

      <Card
        title="Snapshots"
        icon={<Camera size={16} />}
        subtitle={isHost ? "The host also creates one automatically every 30 minutes when something changed." : "Restoring and exporting snapshots is done on the host."}
        actions={
          <div className="row gap-sm">
            <Button size="sm" icon={<RefreshCw size={13} />} onClick={() => void snaps.reload()} loading={snaps.loading}>
              Refresh
            </Button>
            {isHost ? (
              <ActionButton size="sm" icon={<Upload size={13} />} action={() => call<{ snapshotId: string } | null>("snapshot.import")} success={(r) => (r ? `Imported as ${r.snapshotId}` : null)} onDone={() => void snaps.reload()} errorTitle="Import failed">
                Import…
              </ActionButton>
            ) : null}
          </div>
        }
        flush
      >
        <div className="row gap-sm pad">
          <input className="input grow" placeholder="Label for a new snapshot (optional)" value={label} maxLength={200} onChange={(e) => setLabel(e.target.value)} />
          <ActionButton
            variant="primary"
            icon={<Camera size={14} />}
            action={() => call("snapshots.create", label.trim() ? { label: label.trim() } : { label: `manual by ${status!.app.displayName}` })}
            success="Snapshot created"
            onDone={() => {
              setLabel("");
              void snaps.reload();
            }}
          >
            Create snapshot
          </ActionButton>
        </div>
        <ErrorNote message={snaps.error} />
        <Table<SnapshotInfo>
          rows={snaps.data ?? []}
          rowKey={(s) => s.snapshotId}
          compact
          empty="No snapshots yet."
          columns={[
            { key: "label", header: "Label", render: (s) => <div><div>{s.label}</div><Mono>{s.snapshotId}</Mono></div> },
            { key: "rev", header: "Revision", render: (s) => s.revision },
            { key: "files", header: "Files", render: (s) => s.fileCount },
            { key: "by", header: "By", render: (s) => s.createdBy },
            { key: "time", header: "Created", render: (s) => <span title={fmtDateTime(s.createdAt)}>{relTime(s.createdAt)}</span> },
            {
              key: "a",
              header: "",
              align: "right",
              render: (s) => (
                <div className="row gap-sm end">
                  <ActionButton size="sm" variant="ghost" icon={<Download size={13} />} disabled={!isHost} title={isHost ? "Export to a file" : "Only on the host"} action={() => call<string | null>("snapshot.export", { snapshotId: s.snapshotId })} success={(p) => (p ? `Exported to ${p}` : null)} errorTitle="Export failed">
                    Export…
                  </ActionButton>
                  <Button size="sm" icon={<RotateCcw size={13} />} disabled={!isHost} title={isHost ? "Preview and restore" : "Only on the host"} onClick={() => setRestoreSnap(s)}>
                    Restore…
                  </Button>
                </div>
              ),
            },
          ]}
        />
      </Card>

      <Card
        title="Local backups on this PC"
        icon={<Archive size={16} />}
        subtitle="Created before joining, mass deletes, restores and conflict resolutions."
        flush
        actions={
          <Button size="sm" icon={<RefreshCw size={13} />} onClick={() => void backups.reload()} loading={backups.loading}>
            Refresh
          </Button>
        }
      >
        <ErrorNote message={backups.error} />
        <Table<BackupRow>
          rows={backups.data ?? []}
          rowKey={(b) => b.name}
          compact
          empty="No local backups yet."
          columns={[
            { key: "reason", header: "Reason", render: (b) => b.meta?.reason ?? <span className="muted">unknown</span> },
            { key: "time", header: "Created", render: (b) => fmtDateTime(b.meta?.createdAt) },
            { key: "files", header: "Files", render: (b) => b.meta?.files ?? "—" },
            { key: "path", header: "Folder", render: (b) => <Mono title={b.path}>{b.name}</Mono> },
            {
              key: "a",
              header: "",
              align: "right",
              render: (b) => (
                <ActionButton size="sm" variant="ghost" icon={<FolderOpen size={13} />} action={() => call("shell.showItem", { path: b.path })} errorTitle="Cannot open folder">
                  Show
                </ActionButton>
              ),
            },
          ]}
        />
      </Card>
      <SnapshotRestore snap={restoreSnap} onClose={() => setRestoreSnap(null)} onDone={() => void snaps.reload()} />
    </div>
  );
}
