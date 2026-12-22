import { useEffect, useMemo, useRef, useState } from "react";
import { Bot, Send, RefreshCw, Settings as SettingsIcon } from "lucide-react";
import { call, errMsg, type AgentMessage } from "../lib/api";
import { useCall, useEvent, useNexus, useNow } from "../lib/store";
import { useToast } from "../lib/toast";
import { fmtDateTime, relTime } from "../lib/format";
import { Badge, Button, Card, EmptyState, ErrorNote, Field, KV, PageHeader, Table } from "../components/ui";

interface AgentsResult {
  local: Array<{ name: string; status: string; updatedAt: string }>;
  remote: Array<{ developer: string; agent: { name: string; status: string; updatedAt: string } }>;
}

export function AgentsPage() {
  const { status, settings, navigate } = useNexus();
  const toast = useToast();
  const now = useNow(5000);
  const hasSession = !!status?.sync;
  const agents = useCall<AgentsResult>(hasSession ? "agents" : null, undefined, [status?.session?.project.projectId]);
  const msgs = useCall<AgentMessage[]>(hasSession ? "messages.list" : null, undefined, [status?.session?.project.projectId]);
  const [extra, setExtra] = useState<AgentMessage[]>([]);
  useEffect(() => {
    setExtra([]);
  }, [msgs.data]);
  useEvent(["engine:message"], (m: AgentMessage) => setExtra((x) => [...x, m]));
  useEvent(["engine:presence"], () => void agents.reload());
  const [body, setBody] = useState("");
  const [to, setTo] = useState("");
  const [sending, setSending] = useState(false);
  const listRef = useRef<HTMLDivElement>(null);

  const all = useMemo(() => {
    const seen = new Set<string>();
    const out: AgentMessage[] = [];
    for (const m of [...(msgs.data ?? []), ...extra]) {
      if (seen.has(m.messageId)) continue;
      seen.add(m.messageId);
      out.push(m);
    }
    return out.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }, [msgs.data, extra]);
  useEffect(() => {
    const el = listRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [all.length]);

  const recipients = useMemo(() => {
    const s = new Set<string>();
    for (const a of agents.data?.local ?? []) s.add(a.name);
    for (const r of agents.data?.remote ?? []) s.add(r.agent.name);
    for (const m of all) s.add(m.fromLabel);
    return [...s].sort();
  }, [agents.data, all]);

  if (!hasSession) {
    return (
      <div className="page">
        <PageHeader title="AI Agents" />
        <EmptyState icon={<Bot size={28} />} title="No active session" body="Claude Code agents connect through the local MCP server of an active session." />
      </div>
    );
  }

  const send = async () => {
    setSending(true);
    try {
      const params: Record<string, unknown> = { body: body.trim(), label: settings?.displayName ?? status?.app.displayName ?? "desktop" };
      if (to.trim()) params.to = to.trim();
      const m = await call<AgentMessage>("messages.send", params);
      if (m && m.messageId) setExtra((x) => [...x, m]);
      setBody("");
    } catch (e) {
      toast.error("Message not sent", errMsg(e));
    } finally {
      setSending(false);
    }
  };

  const rows = [
    ...(agents.data?.local ?? []).map((a) => ({ key: `l:${a.name}`, where: "this PC", ...a })),
    ...(agents.data?.remote ?? []).map((r) => ({ key: `r:${r.developer}:${r.agent.name}`, where: r.developer, ...r.agent })),
  ];

  return (
    <div className="page">
      <PageHeader
        title="AI Agents"
        description="Claude Code sessions use the rojo-nexus MCP server to check locks, claim tasks and talk to each other."
        actions={
          <>
            <Button icon={<RefreshCw size={14} />} onClick={() => { void agents.reload(); void msgs.reload(); }} loading={agents.loading || msgs.loading}>
              Refresh
            </Button>
            <Button icon={<SettingsIcon size={14} />} onClick={() => navigate("settings")}>
              Claude Code setup
            </Button>
          </>
        }
      />
      <div className="grid-2">
        <Card title="MCP connection">
          <KV
            items={[
              ["Last MCP call", status!.mcp.lastCallAt ? `${relTime(status!.mcp.lastCallAt, now)} (${fmtDateTime(status!.mcp.lastCallAt)})` : "no call yet"],
              ["Local API", status!.mcp.localApiPort ? `127.0.0.1:${status!.mcp.localApiPort}` : "not running"],
            ]}
          />
          {!status!.mcp.lastCallAt ? <div className="muted small" style={{ marginTop: 8 }}>Run Claude Code in the project folder after the setup (Settings). /mcp in Claude Code should list rojo-nexus.</div> : null}
        </Card>
        <Card title="Agents" flush>
          <ErrorNote message={agents.error} />
          <Table
            rows={rows}
            rowKey={(r) => r.key}
            compact
            empty="No agent has reported a status yet."
            columns={[
              { key: "name", header: "Agent", render: (r) => <strong>{r.name}</strong> },
              { key: "where", header: "Where", render: (r) => r.where },
              { key: "status", header: "Status", render: (r) => r.status },
              { key: "upd", header: "Updated", render: (r) => relTime(r.updatedAt, now) },
            ]}
          />
        </Card>
      </div>
      <Card title="Messages" subtitle="Shared message board for agents and developers of this project">
        <ErrorNote message={msgs.error} />
        <div className="messages" ref={listRef}>
          {all.length === 0 ? <div className="muted small">No messages yet.</div> : null}
          {all.map((m) => (
            <div key={m.messageId} className="message">
              <div className="message-head">
                <strong>{m.fromLabel}</strong>
                {m.toLabel ? <Badge tone="accent">to {m.toLabel}</Badge> : <Badge>everyone</Badge>}
                <span className="muted small" title={fmtDateTime(m.createdAt)}>
                  {relTime(m.createdAt, now)}
                </span>
              </div>
              <div className="message-body">{m.body}</div>
            </div>
          ))}
        </div>
        <div className="message-form">
          <Field label="To (optional)">
            <input className="input" list="nexus-recipients" value={to} onChange={(e) => setTo(e.target.value)} placeholder="everyone" maxLength={120} />
            <datalist id="nexus-recipients">
              {recipients.map((r) => (
                <option key={r} value={r} />
              ))}
            </datalist>
          </Field>
          <Field label={`Message (sent as ${settings?.displayName ?? status?.app.displayName ?? "you"})`}>
            <textarea
              className="input"
              rows={2}
              value={body}
              maxLength={8000}
              onChange={(e) => setBody(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && (e.ctrlKey || e.metaKey) && body.trim()) void send();
              }}
              placeholder="Ctrl+Enter to send"
            />
          </Field>
          <Button variant="primary" icon={<Send size={14} />} disabled={!body.trim()} loading={sending} onClick={() => void send()}>
            Send
          </Button>
        </div>
      </Card>
    </div>
  );
}
