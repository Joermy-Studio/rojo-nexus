import { useState } from "react";
import { ListTodo, Plus, RefreshCw, Hand, CheckCircle2, Undo2, Ban, Play } from "lucide-react";
import { call, errMsg, type TaskInfo, type TaskStatus } from "../lib/api";
import { useCall, useEvent, useNexus } from "../lib/store";
import { useToast } from "../lib/toast";
import { relTime, fmtDateTime } from "../lib/format";
import { ActionButton, Badge, Button, EmptyState, ErrorNote, Field, Modal, PageHeader } from "../components/ui";

const COLUMNS: Array<{ id: string; label: string; statuses: TaskStatus[] }> = [
  { id: "open", label: "Open", statuses: ["open", "released"] },
  { id: "claimed", label: "Claimed", statuses: ["claimed"] },
  { id: "in_progress", label: "In progress", statuses: ["in_progress"] },
  { id: "blocked", label: "Blocked", statuses: ["blocked"] },
  { id: "done", label: "Done", statuses: ["done"] },
];

function CreateTaskModal({ open, onClose, onCreated }: { open: boolean; onClose: () => void; onCreated: (t: TaskInfo) => void }) {
  const { settings, status } = useNexus();
  const toast = useToast();
  const [title, setTitle] = useState("");
  const [description, setDescription] = useState("");
  const [feature, setFeature] = useState("");
  const [files, setFiles] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const submit = async () => {
    setBusy(true);
    setError(null);
    try {
      const t = await call<TaskInfo>("tasks.create", {
        title: title.trim(),
        description: description.trim(),
        feature: feature.trim(),
        files: files.split(/\r?\n|,/).map((f) => f.trim()).filter(Boolean),
        label: settings?.displayName ?? status?.app.displayName ?? "desktop",
      });
      toast.success("Task created", t.title);
      onCreated(t);
      setTitle("");
      setDescription("");
      setFeature("");
      setFiles("");
      onClose();
    } catch (e) {
      setError(errMsg(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal
      open={open}
      onClose={onClose}
      title="New task"
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" disabled={!title.trim()} loading={busy} onClick={() => void submit()}>
            Create task
          </Button>
        </>
      }
    >
      <div className="form">
        <Field label="Title">
          <input className="input" value={title} maxLength={200} onChange={(e) => setTitle(e.target.value)} autoFocus />
        </Field>
        <Field label="Description">
          <textarea className="input" rows={4} maxLength={4000} value={description} onChange={(e) => setDescription(e.target.value)} />
        </Field>
        <Field label="Feature (optional)">
          <input className="input" maxLength={120} value={feature} onChange={(e) => setFeature(e.target.value)} placeholder="e.g. wave system" />
        </Field>
        <Field label="Files or folders (optional)" hint="Project-relative paths, one per line. Others see these files as part of the task.">
          <textarea className="input mono" rows={3} value={files} onChange={(e) => setFiles(e.target.value)} placeholder="src/server/WaveManager.luau" />
        </Field>
        <ErrorNote message={error} />
      </div>
    </Modal>
  );
}

function TaskCard({ t, label, onChanged }: { t: TaskInfo; label: string; onChanged: () => void }) {
  const active = t.status === "claimed" || t.status === "in_progress" || t.status === "blocked";
  return (
    <div className="task-card">
      <div className="task-title">{t.title}</div>
      {t.feature ? <Badge tone="accent">{t.feature}</Badge> : null}
      {t.description ? <div className="task-desc">{t.description}</div> : null}
      {t.files.length ? (
        <div className="task-files">
          {t.files.slice(0, 4).map((f) => (
            <div key={f} className="mono small truncate" title={f}>
              {f}
            </div>
          ))}
          {t.files.length > 4 ? <div className="muted small">+{t.files.length - 4} more</div> : null}
        </div>
      ) : null}
      {t.notes ? <div className="task-notes small">{t.notes}</div> : null}
      <div className="task-meta small muted" title={`created ${fmtDateTime(t.createdAt)} by ${t.createdBy}`}>
        {t.ownerLabel ? `${t.ownerLabel} · ` : ""}
        {t.status === "released" ? "released · " : ""}updated {relTime(t.updatedAt)}
      </div>
      <div className="task-actions">
        {t.status === "open" || t.status === "released" ? (
          <ActionButton size="sm" icon={<Hand size={13} />} action={() => call("tasks.claim", { taskId: t.taskId, label })} onDone={onChanged} success="Task claimed">
            Claim
          </ActionButton>
        ) : null}
        {active ? (
          <ActionButton size="sm" variant="primary" icon={<CheckCircle2 size={13} />} action={() => call("tasks.complete", { taskId: t.taskId })} onDone={onChanged} success="Task completed">
            Complete
          </ActionButton>
        ) : null}
        {t.status === "blocked" ? (
          <ActionButton size="sm" icon={<Play size={13} />} action={() => call("tasks.update", { taskId: t.taskId, status: "in_progress" })} onDone={onChanged}>
            Unblock
          </ActionButton>
        ) : active ? (
          <ActionButton size="sm" variant="ghost" icon={<Ban size={13} />} action={() => call("tasks.update", { taskId: t.taskId, status: "blocked" })} onDone={onChanged}>
            Blocked
          </ActionButton>
        ) : null}
        {active ? (
          <ActionButton size="sm" variant="ghost" icon={<Undo2 size={13} />} action={() => call("tasks.release", { taskId: t.taskId })} onDone={onChanged} success="Task released">
            Release
          </ActionButton>
        ) : null}
      </div>
    </div>
  );
}

export function TasksPage() {
  const { status, settings } = useNexus();
  const hasSession = !!status?.sync;
  const tasks = useCall<TaskInfo[]>(hasSession ? "tasks.list" : null, undefined, [status?.session?.project.projectId]);
  useEvent(["engine:tasks"], (list: TaskInfo[]) => Array.isArray(list) && tasks.setData(list));
  const [creating, setCreating] = useState(false);
  const label = settings?.displayName ?? status?.app.displayName ?? "desktop";

  if (!hasSession) {
    return (
      <div className="page">
        <PageHeader title="Tasks" />
        <EmptyState icon={<ListTodo size={28} />} title="No active session" body="Tasks are shared through the host of a project." />
      </div>
    );
  }
  const all = tasks.data ?? [];
  return (
    <div className="page page-fill">
      <PageHeader
        title="Tasks"
        description="Shared task board for developers and AI agents. Claiming a task tells everyone who works on which files."
        actions={
          <>
            <Button icon={<RefreshCw size={14} />} onClick={() => void tasks.reload()} loading={tasks.loading}>
              Refresh
            </Button>
            <Button variant="primary" icon={<Plus size={14} />} onClick={() => setCreating(true)} disabled={status?.sync?.role === "viewer"}>
              New task
            </Button>
          </>
        }
      />
      <ErrorNote message={tasks.error} />
      <div className="board">
        {COLUMNS.map((c) => {
          const items = all.filter((t) => c.statuses.includes(t.status)).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
          return (
            <div key={c.id} className="board-col">
              <div className="board-head">
                <span>{c.label}</span>
                <span className="tab-count">{items.length}</span>
              </div>
              <div className="board-body">
                {items.length === 0 ? <div className="muted small pad-sm">No tasks</div> : null}
                {items.map((t) => (
                  <TaskCard key={t.taskId} t={t} label={label} onChanged={() => void tasks.reload()} />
                ))}
              </div>
            </div>
          );
        })}
      </div>
      <CreateTaskModal open={creating} onClose={() => setCreating(false)} onCreated={() => void tasks.reload()} />
    </div>
  );
}
