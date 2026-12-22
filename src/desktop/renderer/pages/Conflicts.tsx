import { useEffect, useState } from "react";
import { GitMerge, RefreshCw, ArrowLeft, Laptop, Cloud, PenLine, FolderOutput, Gamepad2, FileText } from "lucide-react";
import { call, errMsg, type CommittedOp, type ConflictDetails, type ConflictInfo, type LocalConflict, type StudioConflict } from "../lib/api";
import { useCall, useEvent, useNexus, useThrottled } from "../lib/store";
import { useToast } from "../lib/toast";
import { fmtDateTime, relTime, shortHash } from "../lib/format";
import { ActionButton, Badge, Button, Card, EmptyState, ErrorNote, KV, Modal, Mono, Note, PageHeader, Spinner, Table, Tabs } from "../components/ui";
import { DiffView, BackendDiff } from "../components/DiffView";

interface ConflictList {
  local: LocalConflict[];
  project: ConflictInfo[];
  studio: StudioConflict[];
}

function Pane({ title, text, tone }: { title: string; text: string | null; tone: string }) {
  return (
    <div className={`pane pane-${tone}`}>
      <div className="pane-head">{title}</div>
      {text === null ? <div className="pane-empty muted small">not present (deleted or unavailable)</div> : <pre className="pane-body mono">{text}</pre>}
    </div>
  );
}

function ConflictDetail({ conflictId, project, onBack }: { conflictId: string; project: ConflictInfo[]; onBack: () => void }) {
  const toast = useToast();
  const det = useCall<ConflictDetails>("conflicts.details", { conflictId });
  const [author, setAuthor] = useState<CommittedOp | null>(null);
  const [merging, setMerging] = useState(false);
  const [mergeText, setMergeText] = useState("");
  const [savingMerge, setSavingMerge] = useState(false);
  const [view, setView] = useState<"diff" | "panes">("diff");

  const d = det.data;
  useEffect(() => {
    if (!d || d.remoteRevision === null) return;
    call<CommittedOp[]>("history", { path: d.path, limit: 200 })
      .then((ops) => setAuthor(ops.find((o) => o.revision === d.remoteRevision) ?? null))
      .catch(() => setAuthor(null));
  }, [d?.path, d?.remoteRevision]);

  if (det.error) {
    return (
      <div className="page">
        <Button icon={<ArrowLeft size={14} />} variant="ghost" onClick={onBack}>
          Back to conflicts
        </Button>
        <ErrorNote message={det.error} title="Conflict details not available" />
      </div>
    );
  }
  if (!d) return <Spinner label="Loading conflict…" />;
  const hostSide = project.find((p) => p.path === d.path) ?? null;
  const resolved = d.status !== "open";

  const saveMerge = async () => {
    setSavingMerge(true);
    try {
      await call("conflicts.resolve", { conflictId, choice: "manual", content: mergeText });
      toast.success("Merged version saved", `${d.path} is sent to the host`);
      setMerging(false);
      onBack();
    } catch (e) {
      toast.error("Could not save the merge", errMsg(e));
    } finally {
      setSavingMerge(false);
    }
  };

  return (
    <div className="page">
      <div className="row between">
        <Button icon={<ArrowLeft size={14} />} variant="ghost" onClick={onBack}>
          Later — back to the list
        </Button>
        {resolved ? <Badge tone="success">resolved ({d.resolution})</Badge> : <Badge tone="danger">open</Badge>}
      </div>
      <PageHeader title={d.path} description={d.reason} />
      <Card>
        <KV
          items={[
            ["Type", d.type],
            ["Detected", `${fmtDateTime(d.createdAt)} (${relTime(d.createdAt)})`],
            ["Remote revision", d.remoteRevision === null ? "—" : String(d.remoteRevision)],
            ["Remote author", author ? `${author.clientName} · ${fmtDateTime(author.hostTime)} · ${author.origin}` : d.remoteRevision === null ? "—" : "not found in recent history"],
            ["Base revision", hostSide ? String(hostSide.baseRevision) : "not recorded for this conflict"],
            ["Hashes", <Mono key="h">base {shortHash(d.baseHash)} · local {shortHash(d.localHash)} · remote {shortHash(d.remoteHash)}</Mono>],
          ]}
        />
      </Card>
      <div className="row between">
        <Tabs<"diff" | "panes">
          value={view}
          onChange={setView}
          tabs={[
            { id: "diff", label: "Diff remote → local" },
            { id: "panes", label: "Base / Local / Remote" },
          ]}
        />
      </div>
      {view === "panes" ? (
        <div className="panes">
          <Pane title="Base (common ancestor)" text={d.base} tone="neutral" />
          <Pane title="Local (your file now)" text={d.local} tone="info" />
          <Pane title={`Remote${author ? ` (${author.clientName})` : ""}`} text={d.remote} tone="accent" />
        </div>
      ) : d.local !== null && d.remote !== null ? (
        <DiffView oldText={d.remote} newText={d.local} oldLabel="remote" newLabel="local (yours)" maxHeight={480} />
      ) : d.diffLocalRemote ? (
        <BackendDiff rows={d.diffLocalRemote} oldLabel="remote" newLabel="local" />
      ) : (
        <Note tone="warning">{d.local === null ? "The file was deleted locally." : "The file was deleted remotely."} Use the Base / Local / Remote view.</Note>
      )}

      <Card title="Resolve" subtitle="Before the file changes, a backup of your current local file is stored.">
        <div className="row gap-sm wrap">
          <ActionButton
            variant="primary"
            icon={<Laptop size={14} />}
            disabled={resolved}
            action={() => call("conflicts.resolve", { conflictId, choice: "local" })}
            success="Kept your version; it is sent to the host"
            onDone={onBack}
            confirm={{ title: "Keep your local version?", body: "Your file wins and is sent to the host as the new version. The remote change stays in the history.", confirmLabel: "Keep local" }}
          >
            Keep local
          </ActionButton>
          <ActionButton
            icon={<Cloud size={14} />}
            disabled={resolved}
            action={() => call("conflicts.resolve", { conflictId, choice: "remote" })}
            success="Took the remote version"
            onDone={onBack}
            confirm={{ title: "Take the remote version?", body: "Your local file is replaced with the remote version (a backup of your file is made first).", confirmLabel: "Keep remote", danger: true }}
          >
            Keep remote
          </ActionButton>
          <Button
            icon={<PenLine size={14} />}
            disabled={resolved || d.local === null}
            onClick={() => {
              setMergeText(d.local ?? "");
              setMerging(true);
            }}
          >
            Manual merge…
          </Button>
          <ActionButton
            variant="ghost"
            icon={<FolderOutput size={14} />}
            action={() => call<string[] | null>("conflict.export", { conflictId })}
            success={(r: string[] | null) => (r ? `Saved ${r.length} version file(s): ${r.join(", ")}` : null)}
            errorTitle="Export failed"
          >
            Save both versions…
          </ActionButton>
          <Button variant="ghost" onClick={onBack}>
            Later
          </Button>
        </div>
      </Card>

      <Modal
        open={merging}
        onClose={() => setMerging(false)}
        width={980}
        title={`Manual merge: ${d.path}`}
        footer={
          <>
            <Button variant="ghost" onClick={() => setMerging(false)}>
              Cancel
            </Button>
            <Button variant="primary" loading={savingMerge} onClick={() => void saveMerge()}>
              Save merged version
            </Button>
          </>
        }
      >
        <Note tone="info">Prefilled with your local version. Edit it to the final content; it is written to the file and sent to the host.</Note>
        <div className="merge-grid">
          <textarea className="input mono merge-editor" value={mergeText} onChange={(e) => setMergeText(e.target.value)} spellCheck={false} />
          <div className="merge-ref">
            <div className="pane-head">Remote version (reference)</div>
            <pre className="pane-body mono">{d.remote ?? "(deleted)"}</pre>
          </div>
        </div>
      </Modal>
    </div>
  );
}

export function ConflictsPage() {
  const { status, pageArg } = useNexus();
  const hasSession = !!status?.sync;
  const list = useCall<ConflictList>(hasSession ? "conflicts.list" : null, undefined, [status?.session?.project.projectId]);
  const reload = useThrottled(() => void list.reload(), 1000);
  useEvent(["engine:conflict", "engine:conflictResolved", "engine:hostConflicts", "studio"], () => reload());
  const [openId, setOpenId] = useState<string | null>(pageArg);
  const [tab, setTab] = useState<"local" | "project" | "studio">("local");

  const liveCount = (status?.conflicts ?? 0) + (status?.hostConflicts ?? 0) + (status?.studio?.conflicts.length ?? 0);
  useEffect(() => {
    reload();
  }, [liveCount, reload]);

  if (!hasSession) {
    return (
      <div className="page">
        <PageHeader title="Conflicts" />
        <EmptyState icon={<GitMerge size={28} />} title="No active session" />
      </div>
    );
  }
  if (openId) {
    return (
      <ConflictDetail
        conflictId={openId}
        project={list.data?.project ?? []}
        onBack={() => {
          setOpenId(null);
          void list.reload();
        }}
      />
    );
  }
  const l = list.data;
  return (
    <div className="page">
      <PageHeader
        title="Conflicts"
        description="Changes that could not be merged automatically. Nothing is lost: both versions are kept until you decide."
        actions={
          <Button icon={<RefreshCw size={14} />} onClick={() => void list.reload()} loading={list.loading}>
            Refresh
          </Button>
        }
      />
      <ErrorNote message={list.error} />
      <Tabs<"local" | "project" | "studio">
        value={tab}
        onChange={setTab}
        tabs={[
          { id: "local", label: "On this PC", count: l?.local.length ?? 0 },
          { id: "project", label: "Whole project", count: l?.project.length ?? 0 },
          { id: "studio", label: "Roblox Studio", count: l?.studio.length ?? 0 },
        ]}
      />
      {!l ? (
        <Spinner label="Loading conflicts…" />
      ) : tab === "local" ? (
        <Card flush>
          <Table<LocalConflict>
            rows={l.local}
            rowKey={(c) => c.id}
            onRowClick={(c) => setOpenId(c.id)}
            empty="No open conflicts on this PC."
            columns={[
              { key: "path", header: "File", render: (c) => <span className="row gap-sm"><FileText size={14} className="muted" /><Mono>{c.path}</Mono></span> },
              { key: "reason", header: "Reason", render: (c) => c.reason },
              { key: "type", header: "Type", render: (c) => <Badge>{c.type}</Badge> },
              { key: "rev", header: "Remote rev", render: (c) => c.remoteRevision ?? "—" },
              { key: "time", header: "Detected", render: (c) => <span title={fmtDateTime(c.createdAt)}>{relTime(c.createdAt)}</span> },
              { key: "a", header: "", align: "right", render: () => <Button size="sm">Resolve…</Button> },
            ]}
          />
        </Card>
      ) : tab === "project" ? (
        <Card flush subtitle="Conflicts the host recorded for any developer. Each is resolved by the developer whose change conflicted (in their app under “On this PC”).">
          <Table<ConflictInfo>
            rows={l.project}
            rowKey={(c) => c.conflictId}
            empty="No open conflicts in the project."
            columns={[
              { key: "path", header: "File", render: (c) => <Mono>{c.path}</Mono> },
              { key: "who", header: "Developer", render: (c) => c.proposerName },
              { key: "reason", header: "Reason", render: (c) => c.reason },
              { key: "rev", header: "Base → current", render: (c) => `${c.baseRevision} → ${c.currentRevision}` },
              { key: "time", header: "Detected", render: (c) => <span title={fmtDateTime(c.createdAt)}>{relTime(c.createdAt)}</span> },
              {
                key: "a",
                header: "",
                align: "right",
                render: (c) => {
                  const mine = l.local.find((x) => x.id === c.conflictId || x.path === c.path);
                  return mine ? (
                    <Button size="sm" onClick={() => setOpenId(mine.id)}>
                      Resolve…
                    </Button>
                  ) : null;
                },
              },
            ]}
          />
        </Card>
      ) : (
        <Card flush subtitle="A script changed in Studio and in the files since the last sync. Choose which side wins.">
          <Table<StudioConflict>
            rows={l.studio}
            rowKey={(c) => c.path.join("\u0001")}
            empty="No Studio conflicts."
            columns={[
              { key: "inst", header: "Instance", render: (c) => <span className="row gap-sm"><Gamepad2 size={14} className="muted" /><Mono>{c.path.join(".")}</Mono></span> },
              { key: "cls", header: "Class", render: (c) => c.className },
              { key: "file", header: "File", render: (c) => (c.file ? <Mono>{c.file}</Mono> : <span className="muted">—</span>) },
              { key: "reason", header: "Reason", render: (c) => c.reason },
              {
                key: "a",
                header: "",
                align: "right",
                render: (c) => (
                  <div className="row gap-sm end">
                    <ActionButton size="sm" action={() => call("studio.resolveConflict", { key: c.path.join("\u0001"), choose: "studio" })} success="Studio version kept" onDone={() => void list.reload()} confirm={{ title: "Use the Studio version?", body: `The Studio source of ${c.path.join(".")} is written to ${c.file ?? "the file"} and synced to everyone.`, confirmLabel: "Use Studio" }}>
                      Use Studio
                    </ActionButton>
                    <ActionButton size="sm" action={() => call("studio.resolveConflict", { key: c.path.join("\u0001"), choose: "files" })} success="File version kept" onDone={() => void list.reload()} confirm={{ title: "Use the file version?", body: `The file content replaces the script in Studio (${c.path.join(".")}).`, confirmLabel: "Use file" }}>
                      Use file
                    </ActionButton>
                  </div>
                ),
              },
            ]}
          />
        </Card>
      )}
    </div>
  );
}
