import { useState } from "react";
import { Cloud, RefreshCw, KeyRound, Link2, Globe, TriangleAlert } from "lucide-react";
import { call } from "../lib/api";
import { useNexus, useNow } from "../lib/store";
import { syncStateTone, tunnelTone } from "../lib/derive";
import { fmtDateTime, relTime } from "../lib/format";
import { ActionButton, Badge, Card, CopyButton, EmptyState, ErrorNote, Field, KV, Mono, Note, PageHeader } from "../components/ui";
import { ConnectivityPanel } from "../components/Connectivity";

export function NetworkPage() {
  const { status } = useNexus();
  const now = useNow(5000);
  const [addrCode, setAddrCode] = useState<string | null>(null);
  const [newAddr, setNewAddr] = useState("");
  const session = status?.session;
  const sync = status?.sync;
  const t = status?.tunnel;

  if (!session || !sync || !t) {
    return (
      <div className="page">
        <PageHeader title="Network" />
        <EmptyState icon={<Globe size={28} />} title="No active session" body="Network details appear once you host or join a project." />
        <ConnectivityPanel />
      </div>
    );
  }
  const isHost = session.isHost;
  return (
    <div className="page">
      <PageHeader title="Network" description={isHost ? "How other developers reach this PC." : "How this PC reaches the host."} />
      <div className="grid-2">
        {isHost ? (
          <Card
            title="Tunnel"
            icon={<Cloud size={16} />}
            actions={
              <ActionButton
                size="sm"
                icon={<RefreshCw size={13} />}
                disabled={t.mode !== "quick"}
                title={t.mode !== "quick" ? "Only Quick Tunnel mode uses a tunnel" : "Restart cloudflared (the address changes)"}
                action={() => call("tunnel.restart")}
                success="Tunnel restarted. Developers with v5 or newer find the new address by themselves; no new code needed."
                confirm={{ title: "Restart the tunnel?", body: "Normally not needed: the tunnel replaces itself when Cloudflare drops it, and a new address needs 1-2 minutes before it answers. The public address changes. Developers with v5 or newer stay on the direct P2P route or pick up the new address by themselves.", confirmLabel: "Restart tunnel" }}
              >
                Restart tunnel
              </ActionButton>
            }
          >
            <KV
              items={[
                ["Network mode", t.mode ?? "—"],
                ["State", <Badge key="s" tone={t.mode === "quick" ? tunnelTone(t.state) : "neutral"}>{t.state}</Badge>],
                ["HTTPS URL", t.httpsUrl ? <Mono key="h">{t.httpsUrl}</Mono> : "—"],
                ["WSS URL (for clients)", t.wssUrl ? <Mono key="w">{t.wssUrl}</Mono> : "—"],
                ["Started", t.startedAt ? `${relTime(t.startedAt, now)} (${fmtDateTime(t.startedAt)})` : "—"],
                ["Last answered", t.lastHealthyAt ? relTime(t.lastHealthyAt, now) : t.state === "running" ? "waiting for Cloudflare to route the new address (1-2 min)" : "—"],
                ["Self-replacements", t.recycles ? `${t.recycles}${t.lastRecycleReason ? `: ${t.lastRecycleReason}` : ""}` : "0"],
                ["Direct P2P", t.p2p ? <Badge key="p" tone={t.p2p.state === "listening" ? "success" : t.p2p.state === "failed" ? "danger" : "neutral"}>{`${t.p2p.state}, ${t.p2p.connections ?? 0} peer(s)`}</Badge> : "off"],
                ["Address record", t.p2p?.lastPublishAt ? `published ${relTime(t.p2p.lastPublishAt, now)}` : "—"],
              ]}
            />
            <ErrorNote message={t.lastError} title="Last tunnel error" />
            <ErrorNote message={t.p2p?.lastError ?? null} title="Last P2P error" />
            {t.mode === "quick" ? (
              <Note tone="warning" icon={<TriangleAlert size={15} />}>
                The <strong>direct P2P route keeps the same address forever</strong> (it is tied to this project, not to the tunnel), so developers with v5 or newer never need a new code.
                The Cloudflare Quick Tunnel is only the fallback: its address changes on every restart, and a new one needs 1-2 minutes before it answers. Rojo Nexus waits for that
                and replaces the tunnel only when it really stopped working; there is no need to restart it by hand.
              </Note>
            ) : null}
          </Card>
        ) : (
          <Card title="Host connection" icon={<Link2 size={16} />}>
            <KV
              items={[
                ["Host address", <Mono key="u">{sync.url}</Mono>],
                ["Connection", <Badge key="c" tone={syncStateTone(sync.state)}>{sync.connection}</Badge>],
                ["Latency", sync.latencyMs === null ? "—" : `${sync.latencyMs} ms`],
                ["Last connected", sync.lastConnectedAt ? `${relTime(sync.lastConnectedAt, now)}` : "never"],
                ["Role", sync.role ?? "—"],
                ["Direct P2P", t?.p2p ? <Badge key="p" tone={t.p2p.state === "connected" ? "success" : t.p2p.state === "failed" ? "warning" : "neutral"}>{t.p2p.state}</Badge> : "not offered by the host"],
              ]}
            />
            <ErrorNote message={sync.connectionError} title="Last connection error" />
          </Card>
        )}

        {isHost ? (
          <Card title="Address code" icon={<KeyRound size={16} />} subtitle="Only for developers on versions before v5. Newer versions find the host by themselves. It contains no secret.">
            <div className="row gap-sm">
              <ActionButton icon={<RefreshCw size={14} />} disabled={!session.publicUrl} action={() => call<{ code: string }>("address.code")} onDone={(r) => setAddrCode(r.code)} errorTitle="No address code">
                Generate
              </ActionButton>
              <CopyButton text={addrCode} />
            </div>
            {addrCode ? (
              <div className="code-box">
                <div className="code-text mono">{addrCode}</div>
              </div>
            ) : null}
          </Card>
        ) : (
          <Card title="Update host address" icon={<KeyRound size={16} />} subtitle="Normally not needed: this version finds the host by itself over P2P or the address record. Only if that fails for a long time, paste an address code from the host.">
            <Field label="Address code or URL" hint="nexusaddr1.… code from the host, or a wss:// / https:// address. The host identity is checked; a different host is refused.">
              <textarea className="input mono" rows={3} value={newAddr} onChange={(e) => setNewAddr(e.target.value)} placeholder="nexusaddr1.…" spellCheck={false} />
            </Field>
            <div className="row end">
              <ActionButton variant="primary" disabled={!newAddr.trim()} action={() => call<{ url: string }>("address.update", { address: newAddr.trim() })} success={(r) => `Host address updated: ${r.url}`} onDone={() => setNewAddr("")} errorTitle="Address not accepted">
                Update address
              </ActionButton>
            </div>
          </Card>
        )}
      </div>
      <ConnectivityPanel />
    </div>
  );
}
