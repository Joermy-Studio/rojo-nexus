import { useMemo, useState } from "react";
import { Gamepad2, Plug, Pause, Play, Link2, ShieldAlert, CheckCircle2, FolderOpen, RefreshCw, TriangleAlert, KeyRound, Ban } from "lucide-react";
import { call, errMsg, type PairRequest, type StudioMapping } from "../lib/api";
import { useToast } from "../lib/toast";
import { useCall, useNexus, useNow } from "../lib/store";
import { studioStateTone } from "../lib/derive";
import { fmtDateTime, relTime } from "../lib/format";
import { ActionButton, Badge, Button, Card, Checkbox, EmptyState, ErrorNote, KV, Mono, Note, PageHeader, Spinner, Table } from "../components/ui";
import { VirtualList } from "../components/VirtualList";

const STATE_TEXT: Record<string, string> = {
  disconnected: "No Studio plugin is connected.",
  pairing: "A Studio plugin asks to connect. Approve it below.",
  unapproved: "The plugin is not approved yet.",
  wrong_place: "Studio has a different place open than the one linked to this project. Nothing is synced.",
  needs_link: "Studio is connected, but no place is linked to this project yet.",
  needs_overlap_confirm: "Confirm that no other sync tool writes the same scripts.",
  playtest_paused: "Studio is in a playtest. Changes are applied after the test ends.",
  writer: "This PC is the Studio writer: it applies synced changes to Studio.",
  observer: "Another developer holds the writer lease. This Studio only reports drift.",
  writer_unavailable: "Nobody holds the Studio writer lease at the moment.",
  initial_review: "First sync with this place: review the planned changes and approve.",
  paused: "Studio sync is paused on this PC.",
};

export function PluginSetupCard() {
  const plugin = useCall<{ installed: boolean; folder: string }>("plugin.status");
  return (
    <Card title="Studio plugin" icon={<Plug size={16} />}>
      {plugin.error ? (
        <ErrorNote message={plugin.error} />
      ) : !plugin.data ? (
        <Spinner />
      ) : (
        <>
          <KV
            items={[
              ["Installed", plugin.data.installed ? <Badge key="i" tone="success">installed</Badge> : <Badge key="i" tone="warning">not installed</Badge>],
              ["Plugins folder", <Mono key="f">{plugin.data.folder}</Mono>],
            ]}
          />
          <div className="row gap-sm" style={{ marginTop: 10 }}>
            <ActionButton
              variant={plugin.data.installed ? "secondary" : "primary"}
              icon={<Plug size={14} />}
              action={() => call<{ file: string; bytes: number; previousBackup: string | null }>("plugin.install")}
              success={(r) => `Plugin written to ${r.file}${r.previousBackup ? ` (previous version backed up to ${r.previousBackup})` : ""}. Restart Roblox Studio or reload plugins.`}
              onDone={() => void plugin.reload()}
              errorTitle="Plugin install failed"
            >
              {plugin.data.installed ? "Reinstall / update plugin" : "Install plugin"}
            </ActionButton>
            {plugin.data.installed ? (
              <ActionButton variant="ghost" icon={<FolderOpen size={14} />} action={() => call("shell.showItem", { path: plugin.data!.folder })} errorTitle="Cannot open folder">
                Show folder
              </ActionButton>
            ) : null}
          </div>
        </>
      )}
      <Note tone="info" icon={<KeyRound size={15} />}>
        The first time the plugin connects, Roblox Studio asks whether the plugin may send HTTP requests to <span className="mono">127.0.0.1</span>. Allow it once — the plugin only talks to Rojo Nexus on
        this PC, never to the internet.
      </Note>
    </Card>
  );
}

function MappingCard({ enabled }: { enabled: boolean }) {
  const map = useCall<StudioMapping>(enabled ? "studio.mapping" : null);
  const [q, setQ] = useState("");
  const scripts = useMemo(() => {
    const s = q.trim().toLowerCase();
    return (map.data?.scripts ?? []).filter((x) => !s || x.instance.toLowerCase().includes(s) || (x.file ?? "").toLowerCase().includes(s));
  }, [map.data, q]);
  return (
    <Card
      title="Mapping"
      subtitle={map.data ? `From ${map.data.mapping.source} · ${map.data.scripts.length} instances` : "Which file becomes which Studio instance"}
      actions={
        <Button size="sm" icon={<RefreshCw size={13} />} onClick={() => void map.reload()} loading={map.loading} disabled={!enabled}>
          Refresh
        </Button>
      }
    >
      {!enabled ? (
        <div className="muted small">Available during a session.</div>
      ) : map.error ? (
        <ErrorNote message={map.error} />
      ) : !map.data ? (
        <Spinner />
      ) : (
        <>
          <Table
            rows={map.data.mapping.roots}
            rowKey={(r) => r.instancePath.join(".") + r.fsPath}
            compact
            empty="No mapped roots."
            columns={[
              { key: "inst", header: "Studio", render: (r) => <Mono>{r.instancePath.join(".")}</Mono> },
              { key: "fs", header: "Folder / file", render: (r) => <Mono>{r.fsPath}</Mono> },
              { key: "kind", header: "Kind", render: (r) => (r.isFile ? "file" : "folder") + (r.className ? ` · ${r.className}` : "") },
            ]}
          />
          {map.data.mapping.warnings.length ? (
            <Note tone="warning" icon={<TriangleAlert size={15} />}>
              {map.data.mapping.warnings.map((w) => (
                <div key={w}>{w}</div>
              ))}
            </Note>
          ) : null}
          {map.data.ambiguous.length ? (
            <Note tone="danger">
              <strong>Ambiguous (not synced):</strong>
              {map.data.ambiguous.map((a) => (
                <div key={a} className="mono small">
                  {a}
                </div>
              ))}
            </Note>
          ) : null}
          <input className="input" style={{ margin: "10px 0" }} placeholder="Filter instances or files…" value={q} onChange={(e) => setQ(e.target.value)} />
          <div className="mapping-list">
            <div className="map-row map-head">
              <span>Instance</span>
              <span>Class</span>
              <span>File</span>
            </div>
            <VirtualList
              items={scripts}
              rowHeight={28}
              rowKey={(s) => s.instance}
              empty={<div className="muted small pad-sm">No instances.</div>}
              render={(s) => (
                <div className="map-row">
                  <span className="mono truncate" title={s.instance}>
                    {s.instance}
                  </span>
                  <span>{s.className}</span>
                  <span className="mono truncate muted" title={s.file ?? ""}>
                    {s.file ?? "—"}
                  </span>
                </div>
              )}
            />
          </div>
        </>
      )}
    </Card>
  );
}

export function StudioPage() {
  const { status, navigate } = useNexus();
  const now = useNow(5000);
  const st = status?.studio ?? null;
  const isHost = !!status?.session?.isHost;
  const toast = useToast();

  return (
    <div className="page">
      <PageHeader title="Roblox Studio" description="Live bridge between this project folder and an open Studio place, through the Rojo Nexus plugin." />
      {!status?.session || !st ? (
        <>
          <EmptyState icon={<Gamepad2 size={28} />} title="No active session" body="The Studio bridge runs while a project session is active. You can install the plugin already." />
          <PluginSetupCard />
        </>
      ) : (
        <>
          <div className="grid-2">
            <Card
              title="Status"
              icon={<Gamepad2 size={16} />}
              actions={
                <ActionButton
                  size="sm"
                  icon={st.state === "paused" ? <Play size={13} /> : <Pause size={13} />}
                  disabled={!st.connected}
                  action={() => call("studio.pause", { paused: st.state !== "paused" })}
                  success={st.state === "paused" ? "Studio sync resumed" : "Studio sync paused"}
                >
                  {st.state === "paused" ? "Resume" : "Pause"}
                </ActionButton>
              }
            >
              <div className="row gap-sm" style={{ marginBottom: 8 }}>
                <Badge tone={studioStateTone(st.state)}>{st.state}</Badge>
                <span className="small">{STATE_TEXT[st.state] ?? ""}</span>
              </div>
              <KV
                items={[
                  ["Open place", st.connected ? `${st.placeName ?? "?"} (${st.placeId}) · ${st.mode}` : "—"],
                  ["Linked place", st.linkedPlaceId ?? "not linked"],
                  ["Role", st.role],
                  ["Writer lease", st.lease.holderName ? `${st.lease.holderName} · gen ${st.lease.generation}${st.lease.expiresAt ? ` · expires ${relTime(st.lease.expiresAt, now)}` : ""}` : "free"],
                  ["Applied revision", <span key="r" className={st.appliedRevision < st.headRevision ? "text-warning" : ""}>{st.appliedRevision} / {st.headRevision}</span>],
                  ["Pending commands", String(st.pendingCommands)],
                  ["Last apply", st.lastApplyAt ? `${relTime(st.lastApplyAt, now)} (${fmtDateTime(st.lastApplyAt)})` : "—"],
                  ["Conflicts", st.conflicts.length ? <Button key="c" size="sm" variant="ghost" onClick={() => navigate("conflicts")}>{st.conflicts.length} — resolve</Button> : "0"],
                  ["Mapping", st.mappingSource],
                ]}
              />
              <ErrorNote message={st.lastError} title="Last error" />
              {isHost && st.lease.holderClientId ? (
                <div className="row end" style={{ marginTop: 8 }}>
                  <ActionButton size="sm" variant="ghost" action={() => call("lease.revoke")} success="Writer lease revoked" confirm={{ title: "Revoke the Studio writer lease?", body: `${st.lease.holderName ?? "The holder"} stops applying changes to Studio. Another connected Studio can take over the lease.`, confirmLabel: "Revoke lease", danger: true }}>
                    Revoke writer lease
                  </ActionButton>
                </div>
              ) : null}
            </Card>
            <PluginSetupCard />
          </div>

          {st.pendingPairs.length ? (
            <Card title="Connection requests" icon={<ShieldAlert size={16} />} subtitle="Only approve requests you just started yourself by pressing Connect in the Studio widget." flush>
              <Table<PairRequest>
                rows={st.pendingPairs}
                rowKey={(p) => p.pairId}
                compact
                columns={[
                  { key: "place", header: "Place", render: (p) => `${p.placeName} (${p.placeId})` },
                  { key: "game", header: "Game", render: (p) => p.gameId },
                  { key: "mode", header: "Mode", render: (p) => p.mode },
                  { key: "ver", header: "Plugin", render: (p) => p.pluginVersion },
                  { key: "time", header: "Requested", render: (p) => relTime(p.createdAt, now) },
                  {
                    key: "a",
                    header: "",
                    align: "right",
                    render: (p) => (
                      <div className="row gap-sm end">
                        <ActionButton size="sm" variant="ghost" icon={<Ban size={13} />} action={() => call("studio.denyPair", { pairId: p.pairId })} success="Connection request denied">
                          Deny
                        </ActionButton>
                        <ActionButton size="sm" variant="primary" icon={<CheckCircle2 size={13} />} action={() => call<{ approved: boolean }>("studio.approvePair", { pairId: p.pairId })} success={(r) => (r.approved ? "Studio connected" : "Request expired — press Connect again in Studio")}>
                          Approve
                        </ActionButton>
                      </div>
                    ),
                  },
                ]}
              />
            </Card>
          ) : null}

          {st.connected && st.placeId !== null && st.linkedPlaceId !== st.placeId ? (
            <Card title="Link this place" icon={<Link2 size={16} />}>
              <p className="small">
                {st.linkedPlaceId === null
                  ? `Link place ${st.placeName ?? ""} (${st.placeId}) to this project. Only the linked place is ever changed by Rojo Nexus.`
                  : `This project is linked to place ${st.linkedPlaceId}, but Studio has ${st.placeName ?? ""} (${st.placeId}) open. Open the linked place, or re-link the project to this place.`}
              </p>
              <ActionButton
                variant={st.linkedPlaceId === null ? "primary" : "danger"}
                icon={<Link2 size={14} />}
                action={() => call("studio.linkPlace", { placeId: st.placeId })}
                success={`Linked place ${st.placeId}`}
                confirm={
                  st.linkedPlaceId === null
                    ? undefined
                    : { title: "Re-link to a different place?", body: `The project is linked to place ${st.placeId} instead of ${st.linkedPlaceId}. Scripts in this place will be synced with the project files.`, confirmLabel: "Re-link", danger: true }
                }
              >
                Link this place ({st.placeId})
              </ActionButton>
            </Card>
          ) : null}

          <Card title="Other sync tools" icon={<ShieldAlert size={16} />}>
            <p className="small">
              Rojo Nexus writes scripts in Studio itself. If <strong>rojo serve</strong> or Roblox <strong>Script Sync</strong> also sync the same folders, both tools fight over the same scripts and
              changes get lost. Stop them for these folders before you confirm.
            </p>
            <Checkbox
              checked={st.overlapConfirmed}
              onChange={(v) => {
                call("studio.confirmOverlap", { confirmed: v }).catch((e) => toast.error("Could not save the confirmation", errMsg(e)));
              }}
              label="Rojo serve and Roblox Script Sync are off for the mapped folders of this project"
            />
          </Card>

          {st.initialReview ? (
            <Card title="Initial review" icon={<TriangleAlert size={16} />}>
              <p className="small">First sync between this place and the project. Planned changes:</p>
              <div className="join-counts">
                <div>
                  <strong>{st.initialReview.toStudio}</strong>
                  <span>files → Studio</span>
                </div>
                <div>
                  <strong>{st.initialReview.toFiles}</strong>
                  <span>Studio → files</span>
                </div>
                <div className={st.initialReview.differ ? "warn" : ""}>
                  <strong>{st.initialReview.differ}</strong>
                  <span>differ</span>
                </div>
              </div>
              <ActionButton variant="primary" icon={<CheckCircle2 size={14} />} action={() => call("studio.approveInitial")} success="Initial sync approved">
                Approve initial sync
              </ActionButton>
            </Card>
          ) : null}

          {st.ambiguous.length || st.mappingWarnings.length ? (
            <Card title="Warnings" icon={<TriangleAlert size={16} />}>
              {st.ambiguous.map((a) => (
                <div key={a} className="small text-danger">
                  {a}
                </div>
              ))}
              {st.mappingWarnings.map((w) => (
                <div key={w} className="small text-warning">
                  {w}
                </div>
              ))}
            </Card>
          ) : null}

          <MappingCard enabled={!!status.sync} />
        </>
      )}
    </div>
  );
}
