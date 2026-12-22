import { useEffect, useMemo, useState } from "react";
import { FolderTree, RefreshCw, File, Folder, Lock, X, RotateCcw, Eye } from "lucide-react";
import { call, errMsg, type CommittedOp, type FileRow, type LockInfo, type LocalConflict, type TaskInfo } from "../lib/api";
import { useCall, useEvent, useNexus, useThrottled } from "../lib/store";
import { fileStateTone } from "../lib/derive";
import { describeOp, fmtBytes, fmtDateTime, opVerb, relTime, shortHash } from "../lib/format";
import { ActionButton, Badge, Button, Card, EmptyState, ErrorNote, KV, Modal, Mono, Note, PageHeader, Spinner } from "../components/ui";
import { VirtualList } from "../components/VirtualList";
import { BackendDiff } from "../components/DiffView";

const STATES = ["synced", "local_pending", "remote_pending", "conflict", "local_only"] as const;
const STATE_LABEL: Record<string, string> = {
  synced: "synced",
  local_pending: "local pending",
  remote_pending: "remote pending",
  conflict: "conflict",
  local_only: "local only",
};

interface Availability {
  path: string;
  available: boolean;
  lockedBy: LockInfo | null;
  conflict: LocalConflict | null;
  claimedByTask: TaskInfo | null;
  recentlyChangedByOthers: CommittedOp[];
}

export function RestoreFileModal({ path, op, onClose }: { path: string; op: CommittedOp | null; onClose: () => void }) {
  const [preview, setPreview] = useState<{ diff: Array<{ op: string; text: string }> } | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (!op) return;
    setPreview(null);
    setError(null);
    call<{ diff: Array<{ op: string; text: string }> }>("restore.preview", { path, revision: op.revision })
      .then(setPreview)
      .catch((e) => setError(errMsg(e)));
  }, [path, op]);
  return (
    <Modal
      open={!!op}
      onClose={onClose}
      width={760}
      title={op ? `Restore ${path} to revision ${op.revision}?` : ""}
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <ActionButton
            variant="primary"
            icon={<RotateCcw size={14} />}
            disabled={!op || !!error}
            action={() => call("restore.file", { path, revision: op!.revision })}
            success={`Restored ${path} to revision ${op?.revision}`}
            errorTitle="Restore failed"
            onDone={onClose}
          >
            Restore this version
          </ActionButton>
        </>
      }
    >
      {op ? (
        <>
          <Note tone="info">
            The file is written with the content of revision {op.revision} ({describeOp(op)}, {fmtDateTime(op.hostTime)}). This is a new change that syncs to everyone — history is not
            rewritten, and a local backup is made first.
          </Note>
          {error ? <ErrorNote message={error} title="Preview not available" /> : preview ? <BackendDiff rows={preview.diff} oldLabel="current file" newLabel={`revision ${op.revision}`} /> : <Spinner label="Loading preview…" />}
        </>
      ) : null}
    </Modal>
  );
}

function FilePanel({ file, onClose }: { file: FileRow; onClose: () => void }) {
  const avail = useCall<Availability>(file.kind === "file" ? "file.availability" : null, { path: file.path }, [file.revision, file.state]);
  const hist = useCall<CommittedOp[]>("history", { path: file.path, limit: 50 }, [file.revision]);
  const [restoreOp, setRestoreOp] = useState<CommittedOp | null>(null);
  return (
    <aside className="side-panel">
      <div className="side-head">
        <div className="side-title mono" title={file.path}>
          {file.path}
        </div>
        <button className="icon-btn" onClick={onClose} aria-label="Close">
          <X size={16} />
        </button>
      </div>
      <div className="side-body">
        <KV
          items={[
            ["State", <Badge key="s" tone={fileStateTone(file.state)}>{STATE_LABEL[file.state] ?? file.state}</Badge>],
            ["Kind", file.kind],
            ["Revision", String(file.revision)],
            ["Hash", <Mono key="h" title={file.hash ?? ""}>{shortHash(file.hash, 16)}</Mono>],
            ["Locked by", file.lockedBy ?? "—"],
          ]}
        />
        {file.kind === "file" ? (
          <div className="side-section">
            <h4>Availability</h4>
            {avail.error ? (
              <ErrorNote message={avail.error} />
            ) : !avail.data ? (
              <Spinner />
            ) : (
              <div className="stack-sm">
                <Badge tone={avail.data.available ? "success" : "warning"}>{avail.data.available ? "free to edit" : "not free to edit"}</Badge>
                {avail.data.lockedBy ? <div className="small">Locked by {avail.data.lockedBy.ownerName} ({avail.data.lockedBy.ownerLabel}) until {fmtDateTime(avail.data.lockedBy.expiresAt)}</div> : null}
                {avail.data.conflict ? <div className="small">Open conflict: {avail.data.conflict.reason}</div> : null}
                {avail.data.claimedByTask ? <div className="small">Part of task “{avail.data.claimedByTask.title}” ({avail.data.claimedByTask.ownerLabel ?? "unassigned"})</div> : null}
                {avail.data.recentlyChangedByOthers.map((o) => (
                  <div key={o.operationId} className="small">
                    Changed {relTime(o.hostTime)} by {o.clientName}
                  </div>
                ))}
              </div>
            )}
          </div>
        ) : null}
        <div className="side-section">
          <h4>History</h4>
          {hist.error ? (
            <ErrorNote message={hist.error} />
          ) : !hist.data ? (
            <Spinner />
          ) : hist.data.length === 0 ? (
            <div className="muted small">No recorded changes.</div>
          ) : (
            <div className="history-list">
              {hist.data.map((o) => (
                <div key={o.operationId} className="history-item">
                  <div className="row between">
                    <span>
                      <Badge mono>r{o.revision}</Badge> <strong>{o.clientName}</strong> {opVerb(o.kind)}
                    </span>
                    {o.hash && o.kind !== "FILE_DELETE" && file.kind === "file" ? (
                      <Button size="sm" variant="ghost" icon={<Eye size={13} />} onClick={() => setRestoreOp(o)}>
                        Restore…
                      </Button>
                    ) : null}
                  </div>
                  <div className="muted small">
                    {fmtDateTime(o.hostTime)} · {o.origin}
                    {o.merged ? " · merged" : ""} · {fmtBytes(o.size)}
                    {o.newPath && o.newPath !== o.path ? ` · ${o.path} → ${o.newPath}` : ""}
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
      <RestoreFileModal path={file.path} op={restoreOp} onClose={() => setRestoreOp(null)} />
    </aside>
  );
}

export function FilesPage() {
  const { status, pageArg } = useNexus();
  const hasSession = !!status?.sync;
  const files = useCall<FileRow[]>(hasSession ? "files.list" : null, undefined, [status?.session?.project.projectId]);
  const [filter, setFilter] = useState("");
  const [stateFilter, setStateFilter] = useState("");
  const [selected, setSelected] = useState<string | null>(pageArg);
  const reload = useThrottled(() => void files.reload(), 2000);
  useEvent(["engine:activity", "engine:locks", "engine:conflict", "engine:conflictResolved"], (p, type) => {
    if (type !== "engine:activity") return reload();
    const k = String(p?.kind ?? "");
    if (k.startsWith("commit.") || k.startsWith("local.") || k.startsWith("conflict") || k.startsWith("restore") || k.endsWith("complete") || k.startsWith("guard") || k === "remote.deferred") reload();
  });
  useEffect(() => {
    if (pageArg) setSelected(pageArg);
  }, [pageArg]);

  const all = files.data ?? [];
  const counts = useMemo(() => {
    const c: Record<string, number> = {};
    for (const f of all) c[f.state] = (c[f.state] ?? 0) + 1;
    return c;
  }, [all]);
  const rows = useMemo(() => {
    const q = filter.trim().toLowerCase();
    return all.filter((f) => (!q || f.path.toLowerCase().includes(q)) && (!stateFilter || f.state === stateFilter));
  }, [all, filter, stateFilter]);
  const sel = selected ? all.find((f) => f.path === selected) ?? null : null;

  if (!hasSession) {
    return (
      <div className="page">
        <PageHeader title="File Explorer" />
        <EmptyState icon={<FolderTree size={28} />} title="No active session" body="Files appear once you host or join a project." />
      </div>
    );
  }

  return (
    <div className="page page-fill">
      <PageHeader
        title="File Explorer"
        description={`${all.length} entries in the synced project`}
        actions={
          <Button icon={<RefreshCw size={14} />} onClick={() => void files.reload()} loading={files.loading}>
            Refresh
          </Button>
        }
      />
      <div className="filters">
        <input className="input grow" placeholder="Filter by path…" value={filter} onChange={(e) => setFilter(e.target.value)} />
        <select className="input" value={stateFilter} onChange={(e) => setStateFilter(e.target.value)}>
          <option value="">All states ({all.length})</option>
          {STATES.map((s) => (
            <option key={s} value={s}>
              {STATE_LABEL[s]} ({counts[s] ?? 0})
            </option>
          ))}
        </select>
      </div>
      <ErrorNote message={files.error} />
      <div className={`split ${sel ? "with-panel" : ""}`}>
        <Card flush className="fill">
          <div className="file-row file-head">
            <span>Path</span>
            <span>State</span>
            <span>Rev</span>
            <span>Locked by</span>
          </div>
          {files.loading && !files.data ? (
            <div className="pad">
              <Spinner label="Loading files…" />
            </div>
          ) : (
            <VirtualList<FileRow>
              items={rows}
              rowHeight={32}
              rowKey={(f) => f.path}
              empty={<EmptyState title={all.length ? "No file matches the filter" : "The project is empty"} />}
              render={(f) => (
                <div className={`file-row ${selected === f.path ? "selected" : ""}`} onClick={() => setSelected(f.path)} title={f.path}>
                  <span className="file-path">
                    {f.kind === "dir" ? <Folder size={14} className="muted" /> : <File size={14} className="muted" />}
                    <span className="mono">{f.path}</span>
                  </span>
                  <span>
                    <Badge tone={fileStateTone(f.state)}>{STATE_LABEL[f.state] ?? f.state}</Badge>
                  </span>
                  <span className="mono muted">{f.revision}</span>
                  <span className="small truncate">
                    {f.lockedBy ? (
                      <>
                        <Lock size={12} /> {f.lockedBy}
                      </>
                    ) : null}
                  </span>
                </div>
              )}
            />
          )}
        </Card>
        {sel ? <FilePanel key={sel.path} file={sel} onClose={() => setSelected(null)} /> : null}
      </div>
    </div>
  );
}
