import { FolderOpen, Play, Trash2, RefreshCw, FolderKanban } from "lucide-react";
import { call, type ProjectConfig } from "../lib/api";
import { useCall, useEvent, useNexus } from "../lib/store";
import { fmtDateTime } from "../lib/format";
import { ActionButton, Badge, Button, Card, EmptyState, Loading, Mono, PageHeader, Table } from "../components/ui";

export function ProjectsPage() {
  const { status, navigate } = useNexus();
  const projects = useCall<ProjectConfig[]>("projects.list");
  useEvent(["session", "project"], () => void projects.reload());
  const activeId = status?.session?.project.projectId ?? null;
  const rows = projects.data ?? [];

  return (
    <div className="page">
      <PageHeader
        title="Projects"
        description="Projects this PC has hosted or joined. Opening one stops the current session first."
        actions={
          <Button icon={<RefreshCw size={14} />} onClick={() => void projects.reload()} loading={projects.loading}>
            Refresh
          </Button>
        }
      />
      <Card flush>
        <Loading loading={projects.loading && !projects.data} error={projects.error}>
          {rows.length === 0 ? (
            <EmptyState
              icon={<FolderKanban size={28} />}
              title="No projects yet"
              body="Host a folder or join with an invite; it appears here afterwards."
              action={
                <Button variant="primary" onClick={() => navigate("hostjoin")}>
                  Host or join
                </Button>
              }
            />
          ) : (
            <Table<ProjectConfig>
              rows={rows}
              rowKey={(p) => p.projectId}
              columns={[
                {
                  key: "name",
                  header: "Project",
                  render: (p) => (
                    <div>
                      <div className="strong">
                        {p.name} {p.projectId === activeId ? <Badge tone="success">active</Badge> : null}
                      </div>
                      <Mono>{p.projectId}</Mono>
                    </div>
                  ),
                },
                { key: "mode", header: "Mode", width: "90px", render: (p) => <Badge tone={p.mode === "host" ? "accent" : "info"}>{p.mode === "host" ? "Host" : "Client"}</Badge> },
                {
                  key: "root",
                  header: "Folder",
                  render: (p) => (
                    <div className="row gap-sm">
                      <Mono title={p.root}>{p.root}</Mono>
                      {p.projectId === activeId ? (
                        <ActionButton size="sm" variant="ghost" icon={<FolderOpen size={13} />} title="Show in Explorer" action={() => call("shell.showItem", { path: p.root })} />
                      ) : null}
                    </div>
                  ),
                },
                { key: "net", header: "Network", width: "120px", render: (p) => (p.mode === "host" ? p.network.mode : <span className="muted">via invite</span>) },
                { key: "opened", header: "Last opened", width: "170px", render: (p) => fmtDateTime(p.lastOpenedAt) },
                {
                  key: "actions",
                  header: "",
                  width: "220px",
                  align: "right",
                  render: (p) => (
                    <div className="row gap-sm end">
                      <ActionButton
                        size="sm"
                        variant="primary"
                        icon={<Play size={13} />}
                        disabled={p.projectId === activeId}
                        action={() => call("session.open", { projectId: p.projectId })}
                        success={`Opened ${p.name}`}
                        errorTitle="Could not open project"
                        confirm={activeId ? { title: `Open ${p.name}?`, body: "The current session is stopped first.", confirmLabel: "Open" } : undefined}
                      >
                        Open
                      </ActionButton>
                      <ActionButton
                        size="sm"
                        variant="ghost"
                        icon={<Trash2 size={13} />}
                        disabled={p.projectId === activeId}
                        title={p.projectId === activeId ? "Stop the session first" : "Remove from this list"}
                        action={() => call<string>("projects.forget", { projectId: p.projectId })}
                        success={(archive: string) => `Removed from the list. Local data was archived to ${archive}`}
                        onDone={() => void projects.reload()}
                        confirm={{
                          title: `Forget ${p.name}?`,
                          body: "The project is removed from this list. Its project folder is not touched, and the local sync data (credentials, history cache, backups) is moved to an archive folder — nothing is deleted.",
                          confirmLabel: "Forget",
                          danger: true,
                        }}
                      >
                        Forget
                      </ActionButton>
                    </div>
                  ),
                },
              ]}
            />
          )}
        </Loading>
      </Card>
    </div>
  );
}
