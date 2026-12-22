import { useState } from "react";
import { ShieldCheck, TriangleAlert } from "lucide-react";
import { call } from "../lib/api";
import { useNexus } from "../lib/store";
import { fmtDateTime } from "../lib/format";
import { ActionButton, Modal, Note, Tabs } from "./ui";

function PathList({ paths, empty }: { paths: string[] | null; empty: string }) {
  if (paths === null) return <div className="muted small">The full file list was sent before this window opened; only the counts are available.</div>;
  if (paths.length === 0) return <div className="muted small">{empty}</div>;
  const shown = paths.slice(0, 500);
  return (
    <div className="path-list">
      {shown.map((p) => (
        <div key={p} className="mono small">
          {p}
        </div>
      ))}
      {paths.length > shown.length ? <div className="muted small">… and {paths.length - shown.length} more</div> : null}
    </div>
  );
}

type JoinTab = "download" | "differ" | "localOnly" | "identical";

export function JoinReviewModal() {
  const { status, joinPlan } = useNexus();
  const [tab, setTab] = useState<JoinTab>("differ");
  const open = status?.sync?.state === "join_review";
  if (!open) return null;
  const counts = status!.sync!.joinPlan;
  const c = {
    download: joinPlan?.download.length ?? counts?.download ?? 0,
    differ: joinPlan?.differ.length ?? counts?.differ ?? 0,
    localOnly: joinPlan?.localOnly.length ?? counts?.localOnly ?? 0,
    identical: joinPlan?.identical.length ?? counts?.identical ?? 0,
  };
  const list = (k: JoinTab) => (joinPlan ? joinPlan[k] : null);
  return (
    <Modal
      open
      dismissable={false}
      onClose={() => undefined}
      width={720}
      title={`Review before joining ${status?.session?.project.name ?? ""}`}
      footer={
        <>
          <ActionButton variant="ghost" action={() => call("join.confirm", { accept: false })} success="Join declined. Sync is paused; nothing was changed.">
            Decline
          </ActionButton>
          <ActionButton variant="primary" icon={<ShieldCheck size={15} />} action={() => call("join.confirm", { accept: true })} success="Joining: backup created, files are being synchronized">
            Back up and join
          </ActionButton>
        </>
      }
    >
      <p>
        Your folder <span className="mono">{status?.sync?.root}</span> already contains files. Nothing has been changed yet.
        {joinPlan ? ` Host revision: ${joinPlan.hostRevision}, local files: ${joinPlan.localFileCount}.` : null}
      </p>
      <Note tone="info" icon={<ShieldCheck size={15} />}>
        When you join, a full backup of the folder is created first (Backups page). Files that differ keep your local version — they are sent to the host as your change and become a conflict if
        they clash, so nothing is overwritten silently. Local-only files are added to the project. Missing files are downloaded.
      </Note>
      <div className="join-counts">
        <div>
          <strong>{c.download}</strong>
          <span>to download</span>
        </div>
        <div>
          <strong>{c.identical}</strong>
          <span>identical</span>
        </div>
        <div className={c.differ ? "warn" : ""}>
          <strong>{c.differ}</strong>
          <span>differ</span>
        </div>
        <div className={c.localOnly ? "warn" : ""}>
          <strong>{c.localOnly}</strong>
          <span>only local</span>
        </div>
      </div>
      <Tabs<JoinTab>
        value={tab}
        onChange={setTab}
        tabs={[
          { id: "differ", label: "Differ", count: c.differ },
          { id: "localOnly", label: "Only local", count: c.localOnly },
          { id: "download", label: "Download", count: c.download },
          { id: "identical", label: "Identical", count: c.identical },
        ]}
      />
      <PathList paths={list(tab)} empty="No files in this group." />
    </Modal>
  );
}

export function GuardModal() {
  const { status, guard } = useNexus();
  const [dismissed, setDismissed] = useState<string | null>(null);
  const g = status?.sync?.guard;
  if (!g || dismissed === g.createdAt) return null;
  return (
    <Modal
      open
      onClose={() => setDismissed(g.createdAt)}
      width={640}
      title="Mass delete held back"
      footer={
        <>
          <ActionButton variant="ghost" action={() => call("guard.resolve", { approve: false })} success="Files restored from the local store">
            Restore files
          </ActionButton>
          <ActionButton
            variant="danger"
            action={() => call("guard.resolve", { approve: true })}
            success="Deletions approved and sent to the host"
            confirm={{ title: "Delete for everyone?", body: `${g.deletes} file(s) will be deleted on the host and on every connected PC. A backup manifest exists, and the host keeps the history.`, confirmLabel: "Delete for everyone", danger: true }}
          >
            Approve deletions
          </ActionButton>
        </>
      }
    >
      <Note tone="warning" icon={<TriangleAlert size={15} />}>
        {g.deletes} files disappeared from your folder at once ({fmtDateTime(g.createdAt)}). To protect the project they were <strong>not</strong> deleted on the host. Approve if this was
        intentional, or restore them.
      </Note>
      {guard ? (
        <>
          <div className="muted small" style={{ margin: "8px 0" }}>
            Backup: <span className="mono">{guard.backupDir}</span>
          </div>
          <PathList paths={guard.deletes} empty="" />
        </>
      ) : (
        <div className="muted small">The file list was sent before this window opened; only the count is available.</div>
      )}
    </Modal>
  );
}
