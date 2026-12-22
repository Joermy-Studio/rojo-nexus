import { useEffect, useMemo, useState } from "react";
import { Activity as ActivityIcon, RefreshCw } from "lucide-react";
import type { ActivityItem } from "../lib/api";
import { useCall, useEvent, useNexus } from "../lib/store";
import { activityTone, describeActivity, fmtTime, fmtDateTime, isConflictActivity, isStudioActivity } from "../lib/format";
import { Badge, Button, Card, Checkbox, EmptyState, ErrorNote, PageHeader, Spinner } from "../components/ui";
import { VirtualList } from "../components/VirtualList";

const KINDS: Array<{ id: string; label: string }> = [
  { id: "", label: "All operations" },
  { id: "commit.", label: "Committed changes" },
  { id: "commit.remote", label: "Changes from others" },
  { id: "commit.own", label: "My saved changes" },
  { id: "local.", label: "Local changes sent" },
  { id: "studio.", label: "Studio" },
  { id: "conflict", label: "Conflicts" },
  { id: "remote.deferred", label: "Held back" },
  { id: "rejected", label: "Rejected" },
  { id: "restore", label: "Restores" },
  { id: "backup", label: "Backups" },
  { id: "guard", label: "Mass-delete guard" },
  { id: "connection", label: "Connection" },
  { id: "join", label: "Join" },
  { id: "sync.", label: "Sync state" },
];

const RANGES: Array<{ id: string; label: string; ms: number | null }> = [
  { id: "all", label: "Any time", ms: null },
  { id: "15m", label: "Last 15 minutes", ms: 15 * 60_000 },
  { id: "1h", label: "Last hour", ms: 3_600_000 },
  { id: "24h", label: "Last 24 hours", ms: 86_400_000 },
  { id: "7d", label: "Last 7 days", ms: 7 * 86_400_000 },
];

export function ActivityPage() {
  const { status } = useNexus();
  const hasSession = !!status?.sync;
  const [actor, setActor] = useState("");
  const [pathText, setPathText] = useState("");
  const [pathQuery, setPathQuery] = useState("");
  const [kind, setKind] = useState("");
  const [range, setRange] = useState("all");
  const [conflictOnly, setConflictOnly] = useState(false);
  const [studioOnly, setStudioOnly] = useState(false);
  const [since, setSince] = useState<string | undefined>(undefined);

  useEffect(() => {
    const t = window.setTimeout(() => setPathQuery(pathText.trim()), 300);
    return () => window.clearTimeout(t);
  }, [pathText]);
  useEffect(() => {
    const r = RANGES.find((x) => x.id === range);
    setSince(r?.ms ? new Date(Date.now() - r.ms).toISOString() : undefined);
  }, [range]);

  const params: Record<string, unknown> = { limit: 300 };
  if (actor) params.actor = actor;
  if (pathQuery) params.path = pathQuery;
  if (kind) params.kind = kind;
  if (since) params.since = since;
  const loaded = useCall<ActivityItem[]>(hasSession ? "activity" : null, params, [status?.session?.project.projectId]);
  const [live, setLive] = useState<ActivityItem[]>([]);
  useEffect(() => {
    setLive([]);
  }, [loaded.data]);
  useEvent(["engine:activity"], (item: ActivityItem) => setLive((l) => [item, ...l].slice(0, 5000)));
  useEvent(["session"], () => setLive([]));

  const matchesServerFilters = (i: ActivityItem) =>
    (!actor || i.actor === actor) && (!pathQuery || (i.path ?? "").toLowerCase().includes(pathQuery.toLowerCase())) && (!kind || i.kind.startsWith(kind)) && (!since || i.ts >= since);

  const items = useMemo(() => {
    const base = loaded.data ?? [];
    const seen = new Set(base.map((b) => b.id));
    const merged = [...live.filter((l) => !seen.has(l.id) && matchesServerFilters(l)), ...base];
    return merged.filter((i) => (!conflictOnly || isConflictActivity(i)) && (!studioOnly || isStudioActivity(i)));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loaded.data, live, conflictOnly, studioOnly, actor, pathQuery, kind, since]);

  const actors = useMemo(() => {
    const s = new Set<string>();
    for (const i of [...(loaded.data ?? []), ...live]) if (i.actor) s.add(i.actor);
    for (const d of status?.developers ?? []) s.add(d.displayName);
    if (actor) s.add(actor);
    return [...s].sort();
  }, [loaded.data, live, status?.developers, actor]);

  if (!hasSession) {
    return (
      <div className="page">
        <PageHeader title="Live Activity" />
        <EmptyState icon={<ActivityIcon size={28} />} title="No active session" body="Activity is recorded per project once a session runs." />
      </div>
    );
  }

  return (
    <div className="page page-fill">
      <PageHeader
        title="Live Activity"
        description="Everything that happens in this project on this PC, newest first. New entries appear live."
        actions={
          <Button icon={<RefreshCw size={14} />} onClick={() => void loaded.reload()} loading={loaded.loading}>
            Reload
          </Button>
        }
      />
      <div className="filters">
        <select className="input" value={actor} onChange={(e) => setActor(e.target.value)} title="Developer / actor">
          <option value="">All developers</option>
          {actors.map((a) => (
            <option key={a} value={a}>
              {a}
            </option>
          ))}
        </select>
        <input className="input grow" placeholder="Filter by file path…" value={pathText} onChange={(e) => setPathText(e.target.value)} />
        <select className="input" value={kind} onChange={(e) => setKind(e.target.value)} title="Operation kind">
          {KINDS.map((k) => (
            <option key={k.id} value={k.id}>
              {k.label}
            </option>
          ))}
        </select>
        <select className="input" value={range} onChange={(e) => setRange(e.target.value)} title="Time range">
          {RANGES.map((r) => (
            <option key={r.id} value={r.id}>
              {r.label}
            </option>
          ))}
        </select>
        <Checkbox checked={conflictOnly} onChange={setConflictOnly} label="Conflicts only" />
        <Checkbox checked={studioOnly} onChange={setStudioOnly} label="Studio only" />
      </div>
      <ErrorNote message={loaded.error} />
      <Card flush className="fill">
        {loaded.loading && !loaded.data ? (
          <div className="pad">
            <Spinner label="Loading activity…" />
          </div>
        ) : (
          <VirtualList<ActivityItem>
            items={items}
            rowHeight={34}
            rowKey={(i) => i.id}
            empty={<EmptyState title="No matching activity" body="Change the filters or wait for something to happen." />}
            render={(i) => (
              <div className="activity-row" title={`${fmtDateTime(i.ts)} · ${i.kind}${i.path ? ` · ${i.path}` : ""}`}>
                <span className={`dot dot-${activityTone(i)}`} />
                <span className="activity-time mono">{fmtTime(i.ts)}</span>
                <span className="activity-text">— {describeActivity(i)}</span>
                {i.path ? <span className="activity-path mono">{i.path}</span> : null}
                {i.revision !== null ? <Badge mono>r{i.revision}</Badge> : null}
              </div>
            )}
          />
        )}
      </Card>
      <div className="muted small">
        {items.length} entr{items.length === 1 ? "y" : "ies"} shown · loaded up to 300 from the journal plus live events
      </div>
    </div>
  );
}
