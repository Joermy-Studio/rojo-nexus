import type { ReactNode } from "react";
import {
  LayoutDashboard, FolderKanban, Share2, Activity, FolderTree, Users, Bot, ListTodo, GitMerge, History, Archive, Gamepad2, Globe,
  Settings as SettingsIcon, Stethoscope, Pause, Play, Power, ChevronRight,
} from "lucide-react";
import { call } from "../lib/api";
import { useNexus, type PageId } from "../lib/store";
import { deriveOverall, derivePipeline, totalConflicts } from "../lib/derive";
import { ActionButton, StatusPill, Badge } from "./ui";

interface NavItem {
  id: PageId;
  label: string;
  icon: ReactNode;
}

export const NAV: NavItem[] = [
  { id: "overview", label: "Overview", icon: <LayoutDashboard size={16} /> },
  { id: "projects", label: "Projects", icon: <FolderKanban size={16} /> },
  { id: "hostjoin", label: "Host / Join", icon: <Share2 size={16} /> },
  { id: "activity", label: "Live Activity", icon: <Activity size={16} /> },
  { id: "files", label: "File Explorer", icon: <FolderTree size={16} /> },
  { id: "developers", label: "Developers", icon: <Users size={16} /> },
  { id: "agents", label: "AI Agents", icon: <Bot size={16} /> },
  { id: "tasks", label: "Tasks", icon: <ListTodo size={16} /> },
  { id: "conflicts", label: "Conflicts", icon: <GitMerge size={16} /> },
  { id: "history", label: "Version History", icon: <History size={16} /> },
  { id: "backups", label: "Backups", icon: <Archive size={16} /> },
  { id: "studio", label: "Roblox Studio", icon: <Gamepad2 size={16} /> },
  { id: "network", label: "Network", icon: <Globe size={16} /> },
  { id: "settings", label: "Settings", icon: <SettingsIcon size={16} /> },
  { id: "diagnostics", label: "Diagnostics", icon: <Stethoscope size={16} /> },
];

export function Sidebar() {
  const { page, navigate, status } = useNexus();
  const conflicts = totalConflicts(status);
  const openTasks = status?.tasks.length ?? 0;
  const online = status ? status.developers.filter((d) => d.online).length : 0;
  const studioAttention = !!status?.studio && (status.studio.pendingPairs.length > 0 || ["needs_link", "wrong_place", "needs_overlap_confirm", "initial_review", "pairing"].includes(status.studio.state));
  const restoreReq = status?.restoreRequests.length ?? 0;
  const badge = (id: PageId): ReactNode => {
    if (id === "conflicts" && conflicts > 0) return <Badge tone="danger">{conflicts}</Badge>;
    if (id === "tasks" && openTasks > 0) return <Badge>{openTasks}</Badge>;
    if (id === "developers" && online > 0) return <Badge tone="success">{online}</Badge>;
    if (id === "studio" && studioAttention) return <Badge tone="warning">!</Badge>;
    if (id === "backups" && restoreReq > 0) return <Badge tone="warning">{restoreReq}</Badge>;
    return null;
  };
  return (
    <nav className="sidebar">
      <div className="brand">
        <div className="brand-mark">RN</div>
        <div>
          <div className="brand-name">Rojo Nexus</div>
          <div className="brand-sub">{status ? `v${status.app.version}` : "…"}</div>
        </div>
      </div>
      <div className="nav">
        {NAV.map((n) => (
          <button key={n.id} className={`nav-item ${page === n.id ? "active" : ""}`} onClick={() => navigate(n.id)}>
            {n.icon}
            <span className="nav-label">{n.label}</span>
            {badge(n.id)}
          </button>
        ))}
      </div>
      <div className="sidebar-foot">
        {status?.session ? (
          <div className="session-chip" title={status.session.project.root}>
            <span className={`dot dot-${status.session.isHost ? "accent" : "info"}`} />
            <div className="session-chip-text">
              <div className="session-chip-name">{status.session.project.name}</div>
              <div className="session-chip-sub">{status.session.isHost ? "Hosting" : "Joined"} · {status.app.displayName}</div>
            </div>
          </div>
        ) : (
          <div className="session-chip muted">No active session</div>
        )}
      </div>
    </nav>
  );
}

export function TopBar() {
  const { status, statusError, navigate } = useNexus();
  const overall = deriveOverall(status);
  const stages = derivePipeline(status);
  const sync = status?.sync;
  return (
    <header className="topbar">
      <div className="topbar-status">
        <StatusPill tone={statusError ? "danger" : overall.tone} label={statusError ? "Backend unavailable" : overall.label} pulse={overall.pulse} />
        <span className="topbar-detail" title={statusError ?? overall.detail}>
          {statusError ?? overall.detail}
        </span>
      </div>
      <div className="pipeline" aria-label="Change pipeline">
        {stages.map((s, i) => (
          <div key={s.key} className="pipeline-step-wrap">
            {i > 0 ? <ChevronRight size={13} className="pipeline-arrow" /> : null}
            <div className={`pipeline-step ${s.state}`} title={s.hint}>
              <span className="pipeline-dot" />
              <span className="pipeline-label">{s.label}</span>
              <span className="pipeline-value">{s.value}</span>
            </div>
          </div>
        ))}
      </div>
      <div className="topbar-actions">
        {sync ? (
          <ActionButton
            size="sm"
            variant="ghost"
            icon={sync.paused ? <Play size={14} /> : <Pause size={14} />}
            title={sync.paused ? "Resume file sync" : "Pause file sync (local changes are queued)"}
            action={() => call("sync.pause", { paused: !sync.paused })}
            errorTitle="Could not change sync state"
          >
            {sync.paused ? "Resume" : "Pause"}
          </ActionButton>
        ) : null}
        {status?.session ? (
          <ActionButton
            size="sm"
            variant="ghost"
            icon={<Power size={14} />}
            title="Stop the active session"
            action={() => call("session.stop")}
            success="Session stopped"
            confirm={{ title: "Stop session?", body: "Sync, the Studio bridge and (when hosting) the tunnel stop. Local files stay as they are; pending local changes are sent when you open the project again.", confirmLabel: "Stop session", danger: true }}
          >
            Stop
          </ActionButton>
        ) : (
          <button className="btn btn-primary btn-sm" onClick={() => navigate("hostjoin")}>
            Host or join
          </button>
        )}
      </div>
    </header>
  );
}

export function PausedBanner() {
  const { status } = useNexus();
  if (!status?.sync?.paused) return null;
  return (
    <div className="banner banner-warning">
      <Pause size={15} />
      <span className="grow">
        File sync is paused: your local changes are kept on this PC and not sent to the host. If you declined a join review, resuming reconnects and shows the review again — nothing changes
        until you confirm.
      </span>
      <ActionButton size="sm" variant="primary" icon={<Play size={13} />} action={() => call("sync.pause", { paused: false })} success="Sync resumed" errorTitle="Could not resume sync">
        Resume
      </ActionButton>
    </div>
  );
}
