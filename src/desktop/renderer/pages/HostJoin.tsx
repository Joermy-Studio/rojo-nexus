import { useState } from "react";
import { FolderOpen, Server, LogIn, Ticket, Search, ShieldCheck, Ban, RefreshCw, KeyRound } from "lucide-react";
import { call, errMsg, type InviteCreated, type InviteInspect, type InviteRow, type NetworkMode, type ProjectConfig } from "../lib/api";
import { useCall, useNexus } from "../lib/store";
import { useToast } from "../lib/toast";
import { basename, fmtDateTime, relTime } from "../lib/format";
import { ActionButton, Badge, Button, Card, CopyButton, ErrorNote, Field, KV, Mono, Note, PageHeader, Table } from "../components/ui";

const NETWORK_MODES: Array<{ id: NetworkMode; label: string; hint: string }> = [
  { id: "quick", label: "Internet (Cloudflare + direct P2P)", hint: "No account or port forwarding. Developers connect directly when their network allows it, otherwise through Cloudflare; they find a changed Cloudflare address by themselves." },
  { id: "p2p", label: "Internet, direct P2P only", hint: "No account, no Cloudflare. Works on most home networks; fails when both networks block UDP holepunching." },
  { id: "lan", label: "Local network (LAN)", hint: "Other PCs in the same network connect directly to this PC." },
  { id: "localhost", label: "This PC only", hint: "For testing: only programs on this PC can connect." },
  { id: "manual", label: "Own public address", hint: "You run your own tunnel / reverse proxy and enter its wss:// address." },
];

export async function pickFolder(title: string): Promise<string | null> {
  return call<string | null>("dialog.pickFolder", { title });
}

export function HostForm({ onDone, compact }: { onDone?: (cfg: ProjectConfig) => void; compact?: boolean }) {
  const toast = useToast();
  const { status, settings } = useNexus();
  const [root, setRoot] = useState("");
  const [name, setName] = useState("");
  const [network, setNetwork] = useState<NetworkMode>("quick");
  const [port, setPort] = useState("");
  const [publicUrl, setPublicUrl] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const portNum = port.trim() ? Number(port) : undefined;
  const portValid = portNum === undefined || (Number.isInteger(portNum) && portNum > 0 && portNum < 65536);
  const urlValid = network !== "manual" || /^(wss?|https?):\/\/.+/i.test(publicUrl.trim());
  const canSubmit = !!root && portValid && urlValid && !busy;

  const submit = async () => {
    setBusy(true);
    setError(null);
    try {
      const params: Record<string, unknown> = { root, network };
      if (name.trim()) params.name = name.trim();
      if (portNum !== undefined) params.port = portNum;
      if (network === "manual") params.publicUrl = publicUrl.trim();
      const cfg = await call<ProjectConfig>("session.host", params);
      toast.success(`Hosting ${cfg.name}`, network === "quick" ? "The tunnel starts in the background; invites work once it has an address." : undefined);
      onDone?.(cfg);
    } catch (e) {
      setError(errMsg(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="form">
      <Field label="Project folder" hint="The folder with your Rojo project (default.project.json, src/…). It is shared with everyone you invite.">
        <div className="row gap-sm">
          <input className="input grow" value={root} placeholder="Choose a folder…" readOnly />
          <Button
            icon={<FolderOpen size={14} />}
            onClick={async () => {
              try {
                const p = await pickFolder("Choose the project folder to host");
                if (p) {
                  setRoot(p);
                  if (!name) setName(basename(p));
                }
              } catch (e) {
                toast.error("Folder dialog failed", errMsg(e));
              }
            }}
          >
            Browse
          </Button>
        </div>
      </Field>
      <Field label="Project name">
        <input className="input" value={name} onChange={(e) => setName(e.target.value)} placeholder={root ? basename(root) : "Name shown to your team"} maxLength={120} />
      </Field>
      <Field label="Network" hint={NETWORK_MODES.find((m) => m.id === network)?.hint}>
        <select className="input" value={network} onChange={(e) => setNetwork(e.target.value as NetworkMode)}>
          {NETWORK_MODES.map((m) => (
            <option key={m.id} value={m.id}>
              {m.label}
            </option>
          ))}
        </select>
      </Field>
      {!compact || network !== "quick" ? (
        <div className="grid-2 tight">
          <Field label="Port (optional)" hint={portValid ? `Default: ${settings?.hostPort ?? "from settings"}. Leave empty to fall back to a free port if it is busy.` : "1–65535"}>
            <input className={`input ${portValid ? "" : "invalid"}`} value={port} onChange={(e) => setPort(e.target.value.replace(/[^0-9]/g, ""))} placeholder={String(settings?.hostPort ?? "")} inputMode="numeric" />
          </Field>
          {network === "manual" ? (
            <Field label="Public address" hint={urlValid ? "e.g. wss://nexus.example.com/nexus" : "Must start with wss://, ws:// or https://"}>
              <input className={`input ${urlValid ? "" : "invalid"}`} value={publicUrl} onChange={(e) => setPublicUrl(e.target.value)} placeholder="wss://…" />
            </Field>
          ) : (
            <div />
          )}
        </div>
      ) : null}
      {status?.session ? <Note tone="warning">The current session ({status.session.project.name}) is stopped before hosting.</Note> : null}
      <ErrorNote message={error} title="Could not start hosting" />
      <div className="row end">
        <Button variant="primary" icon={<Server size={15} />} disabled={!canSubmit} loading={busy} onClick={() => void submit()}>
          Start hosting
        </Button>
      </div>
    </div>
  );
}

export function JoinForm({ onDone }: { onDone?: (cfg: ProjectConfig) => void }) {
  const toast = useToast();
  const { status } = useNexus();
  const [code, setCode] = useState("");
  const [info, setInfo] = useState<InviteInspect | null>(null);
  const [inspectErr, setInspectErr] = useState<string | null>(null);
  const [inspecting, setInspecting] = useState(false);
  const [root, setRoot] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const inspect = async () => {
    setInspecting(true);
    setInspectErr(null);
    setInfo(null);
    try {
      setInfo(await call<InviteInspect>("session.inspectInvite", { code: code.trim() }));
    } catch (e) {
      setInspectErr(errMsg(e));
    } finally {
      setInspecting(false);
    }
  };

  const join = async () => {
    setBusy(true);
    setError(null);
    try {
      const cfg = await call<ProjectConfig>("session.join", { code: code.trim(), root });
      toast.success(`Joining ${cfg.name}`, "If the folder already has files, you get a review before anything changes.");
      onDone?.(cfg);
    } catch (e) {
      setError(errMsg(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="form">
      <Field label="Invite code" hint="Paste the code the host sent you (starts with nexus…).">
        <textarea
          className="input mono"
          rows={3}
          value={code}
          onChange={(e) => {
            setCode(e.target.value);
            setInfo(null);
            setInspectErr(null);
          }}
          placeholder="nexus1.…"
          spellCheck={false}
        />
      </Field>
      <div className="row end">
        <Button icon={<Search size={14} />} disabled={!code.trim()} loading={inspecting} onClick={() => void inspect()}>
          Check invite
        </Button>
      </div>
      <ErrorNote message={inspectErr} title="Invite not readable" />
      {info ? (
        <div className="invite-info">
          <KV
            items={[
              ["Project", <strong key="n">{info.projectName}</strong>],
              ["Host fingerprint", <Mono key="f">{info.hostFingerprint}</Mono>],
              ["Address", <Mono key="u">{info.url}</Mono>],
              ["Expires", info.expired ? <Badge key="e" tone="danger">expired {relTime(info.expiresAt)}</Badge> : `${fmtDateTime(info.expiresAt)} (${relTime(info.expiresAt)})`],
            ]}
          />
          <Note tone="info" icon={<ShieldCheck size={15} />}>
            Compare the fingerprint with the host (for example by voice). Rojo Nexus pins this host identity; a different host is refused later.
          </Note>
          <Field label="Local folder for this project" hint="An empty folder is simplest. If it already contains files, you review the differences before anything is changed.">
            <div className="row gap-sm">
              <input className="input grow" value={root} placeholder="Choose a folder…" readOnly />
              <Button
                icon={<FolderOpen size={14} />}
                onClick={async () => {
                  try {
                    const p = await pickFolder(`Folder for ${info.projectName}`);
                    if (p) setRoot(p);
                  } catch (e) {
                    toast.error("Folder dialog failed", errMsg(e));
                  }
                }}
              >
                Browse
              </Button>
            </div>
          </Field>
          {status?.session ? <Note tone="warning">The current session ({status.session.project.name}) is stopped before joining.</Note> : null}
          <ErrorNote message={error} title="Could not join" />
          <div className="row end">
            <Button variant="primary" icon={<LogIn size={15} />} disabled={!root || info.expired} loading={busy} onClick={() => void join()}>
              Join project
            </Button>
          </div>
        </div>
      ) : null}
    </div>
  );
}

function InviteCreator({ ready }: { ready: boolean }) {
  const [role, setRole] = useState<"developer" | "viewer">("developer");
  const [ttl, setTtl] = useState(60);
  const [maxUses, setMaxUses] = useState(1);
  const [invite, setInvite] = useState<InviteCreated | null>(null);
  return (
    <Card title="Create invite" icon={<Ticket size={16} />} subtitle="One code per developer. It contains the address and a one-time secret.">
      <div className="grid-3 tight">
        <Field label="Role">
          <select className="input" value={role} onChange={(e) => setRole(e.target.value as "developer" | "viewer")}>
            <option value="developer">Developer (read + write)</option>
            <option value="viewer">Viewer (read only)</option>
          </select>
        </Field>
        <Field label="Valid for">
          <select className="input" value={ttl} onChange={(e) => setTtl(Number(e.target.value))}>
            <option value={15}>15 minutes</option>
            <option value={60}>1 hour</option>
            <option value={240}>4 hours</option>
            <option value={1440}>24 hours</option>
            <option value={10080}>7 days</option>
          </select>
        </Field>
        <Field label="Max uses">
          <input className="input" type="number" min={1} max={50} value={maxUses} onChange={(e) => setMaxUses(Math.max(1, Math.min(50, Number(e.target.value) || 1)))} />
        </Field>
      </div>
      {!ready ? <Note tone="warning">No public address yet — wait until the tunnel is running (Network page).</Note> : null}
      <div className="row end">
        <ActionButton variant="primary" icon={<Ticket size={14} />} disabled={!ready} action={() => call<InviteCreated>("invite.create", { role, ttlMinutes: ttl, maxUses })} onDone={(r) => setInvite(r)} success="Invite created" errorTitle="Could not create invite">
          Create invite
        </ActionButton>
      </div>
      {invite ? (
        <div className="code-box">
          <div className="code-text mono">{invite.code}</div>
          <div className="row between">
            <span className="muted small">
              Expires {fmtDateTime(invite.expiresAt)} · send it privately (it grants access)
            </span>
            <CopyButton text={invite.code} label="Copy invite" />
          </div>
        </div>
      ) : null}
    </Card>
  );
}

function AddressCode({ ready }: { ready: boolean }) {
  const [code, setCode] = useState<string | null>(null);
  return (
    <Card title="Address code" icon={<KeyRound size={16} />} subtitle="For developers who already joined: after the tunnel address changes they paste this on their Network page.">
      <div className="row gap-sm">
        <ActionButton icon={<RefreshCw size={14} />} disabled={!ready} action={() => call<{ code: string }>("address.code")} onDone={(r) => setCode(r.code)} errorTitle="Could not create address code">
          Generate address code
        </ActionButton>
        <CopyButton text={code} label="Copy" />
      </div>
      {code ? <div className="code-box"><div className="code-text mono">{code}</div></div> : null}
    </Card>
  );
}

function InviteList() {
  const invites = useCall<InviteRow[]>("invites.list");
  return (
    <Card
      title="Invites"
      flush
      actions={
        <Button size="sm" icon={<RefreshCw size={13} />} onClick={() => void invites.reload()} loading={invites.loading}>
          Refresh
        </Button>
      }
    >
      <ErrorNote message={invites.error} />
      <Table<InviteRow>
        rows={invites.data ?? []}
        rowKey={(i) => i.inviteId}
        compact
        empty="No invites created yet."
        columns={[
          { key: "id", header: "Invite", render: (i) => <Mono>{i.inviteId}</Mono> },
          { key: "role", header: "Role", render: (i) => i.role },
          { key: "uses", header: "Uses", render: (i) => `${i.uses}/${i.maxUses}` },
          { key: "exp", header: "Expires", render: (i) => `${fmtDateTime(i.expiresAt)}` },
          { key: "state", header: "State", render: (i) => (i.revoked ? <Badge tone="danger">revoked</Badge> : i.active ? <Badge tone="success">active</Badge> : <Badge>used / expired</Badge>) },
          {
            key: "a",
            header: "",
            align: "right",
            render: (i) => (
              <ActionButton size="sm" variant="ghost" icon={<Ban size={13} />} disabled={!i.active} action={() => call("invites.revoke", { inviteId: i.inviteId })} onDone={() => void invites.reload()} success="Invite revoked" confirm={{ title: "Revoke invite?", body: "Nobody can join with this code anymore. Developers who already joined stay connected.", confirmLabel: "Revoke", danger: true }}>
                Revoke
              </ActionButton>
            ),
          },
        ]}
      />
    </Card>
  );
}

export function HostJoinPage() {
  const { status } = useNexus();
  const session = status?.session;
  const [mode, setMode] = useState<"host" | "join">("host");

  if (session?.isHost) {
    const ready = !!session.publicUrl;
    return (
      <div className="page">
        <PageHeader title="Host / Join" description={<>Hosting <strong>{session.project.name}</strong>. Invite developers with a code; they join from their own Rojo Nexus.</>} />
        <div className="grid-2">
          <InviteCreator ready={ready} />
          <div className="stack">
            <Card title="Public address">
              <KV
                items={[
                  ["Network", session.project.network.mode],
                  ["Address", <Mono key="a">{session.publicUrl ?? "not available yet"}</Mono>],
                  ["Tunnel", status!.tunnel.state],
                ]}
              />
            </Card>
            <AddressCode ready={ready} />
          </div>
        </div>
        <InviteList />
        <Card title="Host another folder or join a different project" subtitle="Stops the current session.">
          <div className="row gap-sm" style={{ marginBottom: 12 }}>
            <Button variant={mode === "host" ? "primary" : "secondary"} size="sm" onClick={() => setMode("host")}>
              Host
            </Button>
            <Button variant={mode === "join" ? "primary" : "secondary"} size="sm" onClick={() => setMode("join")}>
              Join
            </Button>
          </div>
          {mode === "host" ? <HostForm /> : <JoinForm />}
        </Card>
      </div>
    );
  }

  return (
    <div className="page">
      <PageHeader title="Host / Join" description="One PC hosts the project (the source of truth); the others join with an invite code." />
      {session ? (
        <Note tone="info">
          You joined <strong>{session.project.name}</strong>. If the host's address changed, paste the new address code on the Network page.
        </Note>
      ) : null}
      <div className="grid-2">
        <Card title="Host a project" icon={<Server size={16} />} subtitle="Share a folder from this PC">
          <HostForm />
        </Card>
        <Card title="Join a project" icon={<LogIn size={16} />} subtitle="Use an invite code from the host">
          <JoinForm />
        </Card>
      </div>
    </div>
  );
}
