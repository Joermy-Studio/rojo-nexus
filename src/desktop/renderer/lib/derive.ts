import type { Status } from "./api";

export type Tone = "neutral" | "success" | "warning" | "danger" | "info" | "accent";

export type OverallKey =
  | "connected" | "connecting" | "offline" | "reconnecting" | "synchronizing" | "conflict" | "studio_disconnected" | "studio_action"
  | "studio_pending" | "auth_failed" | "tunnel_expired" | "host_unavailable" | "writer_unavailable" | "paused" | "fully_synced";

export interface Overall {
  key: OverallKey;
  label: string;
  tone: Tone;
  detail: string;
  pulse?: boolean;
}

const LABELS: Record<OverallKey, string> = {
  connected: "Connected",
  connecting: "Connecting",
  offline: "Offline",
  reconnecting: "Reconnecting",
  synchronizing: "Synchronizing",
  conflict: "Conflict detected",
  studio_disconnected: "Studio disconnected",
  studio_action: "Studio: action needed",
  studio_pending: "Studio changes pending",
  auth_failed: "Authentication failed",
  tunnel_expired: "Tunnel expired",
  host_unavailable: "Host unavailable",
  writer_unavailable: "Writer unavailable",
  paused: "Paused",
  fully_synced: "Fully synchronized",
};

function o(key: OverallKey, tone: Tone, detail: string, pulse = false): Overall {
  return { key, label: LABELS[key], tone, detail, pulse };
}

export function totalConflicts(s: Status | null): number {
  if (!s) return 0;
  return (s.conflicts ?? 0) + (s.hostConflicts ?? 0) + (s.studio?.conflicts.length ?? 0);
}

export function deriveOverall(s: Status | null): Overall {
  if (!s) return o("offline", "neutral", "Waiting for the backend…");
  if (!s.session || !s.sync) return o("offline", "neutral", "No active project session");
  const sync = s.sync;
  const err = sync.connectionError ? `: ${sync.connectionError}` : "";
  switch (sync.state) {
    case "auth_failed":
      return o("auth_failed", "danger", `The host rejected this device${err}. Ask the host for a new invite.`);
    case "host_unavailable":
      return o("host_unavailable", "danger", `The host cannot be reached${err}. Changes are queued locally.`);
    case "address_invalid":
      return o("host_unavailable", "danger", `The host address is invalid${err}. Paste a new address code on the Network page.`);
    case "reconnecting":
      return o("reconnecting", "warning", `Connection lost, retrying${err}. Changes are queued locally.`, true);
    case "connecting":
    case "authenticating":
      return o("connecting", "info", sync.state === "authenticating" ? "Authenticating with the host…" : "Connecting to the host…", true);
    case "offline":
    case "stopped":
      return o("offline", "neutral", `Not connected to the host${err}`);
    case "root_missing":
      return o("offline", "danger", `The project folder is missing: ${sync.root}`);
    default:
      break;
  }
  const t = s.tunnel;
  if (s.session.isHost && t.mode === "quick" && ["failed", "stopped", "restarting"].includes(t.state)) {
    return o(
      "tunnel_expired",
      "warning",
      `Quick Tunnel ${t.state}${t.lastError ? `: ${t.lastError}` : ""}. It restarts by itself; developers with v5 or newer stay on the direct P2P route or pick up the new address.`,
    );
  }
  const conflicts = totalConflicts(s);
  if (conflicts > 0) return o("conflict", "danger", `${conflicts} open conflict${conflicts === 1 ? "" : "s"} — resolve them on the Conflicts page`);
  if (sync.state === "paused") return o("paused", "warning", "File sync is paused by you. Local changes are not sent.");
  if (sync.state === "guard_hold") return o("paused", "warning", `Mass delete held back (${sync.guard?.deletes ?? "?"} files) — confirm or restore.`);
  if (sync.state === "join_review") return o("paused", "warning", "Join review waiting: nothing is changed until you confirm.");
  if (sync.state === "syncing") {
    const local = sync.dirty + sync.inflight;
    return o("synchronizing", "info", `${local} local change${local === 1 ? "" : "s"} in flight · revision ${sync.lastRevision}/${sync.headRevision}`, true);
  }
  const st = s.studio;
  if (st) {
    if (st.state === "writer_unavailable") return o("writer_unavailable", "warning", "Studio is connected but nobody holds the Studio writer lease.");
    if (st.state === "pairing") return o("studio_disconnected", "warning", "Roblox Studio asks to connect — approve it on the Roblox Studio page.");
    if (st.state === "needs_link") return o("studio_action", "warning", "Studio is connected but the place is not linked to this project.");
    if (st.state === "wrong_place") return o("studio_action", "warning", `Studio has place ${st.placeId} open, the project is linked to ${st.linkedPlaceId}.`);
    if (st.state === "needs_overlap_confirm") return o("studio_action", "warning", "Confirm that Rojo serve / Script Sync are off for these folders (Roblox Studio page).");
    if (st.state === "unapproved") return o("studio_action", "warning", "Studio plugin is not approved yet.");
    if (st.connected) {
      if (st.state === "initial_review") return o("studio_pending", "warning", "Initial Studio review waiting for approval.");
      if (st.state === "paused") return o("studio_pending", "warning", "Studio sync is paused.");
      if (st.state === "playtest_paused") return o("studio_pending", "warning", "Studio is in playtest; changes are applied after the test.");
      if (st.appliedRevision < st.headRevision || st.pendingCommands > 0)
        return o("studio_pending", "info", `Studio at revision ${st.appliedRevision}/${st.headRevision}, ${st.pendingCommands} command${st.pendingCommands === 1 ? "" : "s"} pending`, true);
    }
  }
  if (sync.blocked > 0) return o("connected", "warning", `${sync.blocked} file${sync.blocked === 1 ? "" : "s"} blocked (lock or rejected change)`);
  if (sync.state === "synchronized") return o("fully_synced", "success", `Revision ${sync.lastRevision} · all changes saved on host${st?.connected ? " and applied in Studio" : ""}`);
  return o("connected", "success", `Connected · revision ${sync.lastRevision}/${sync.headRevision}`);
}

export type StageState = "done" | "pending" | "na";

export interface Stage {
  key: string;
  label: string;
  state: StageState;
  value: string;
  hint: string;
}

export function derivePipeline(s: Status | null): Stage[] {
  const sync = s?.sync;
  if (!s || !sync) {
    return [
      { key: "local", label: "Local only", state: "na", value: "—", hint: "No session" },
      { key: "host", label: "Saved on host", state: "na", value: "—", hint: "No session" },
      { key: "peers", label: "On other PCs", state: "na", value: "—", hint: "No session" },
      { key: "studio", label: "In Studio", state: "na", value: "—", hint: "No session" },
    ];
  }
  const local = sync.dirty + sync.inflight;
  const me = s.session?.project.clientId ?? null;
  const others = s.developers.filter((d) => d.clientId !== me && d.online);
  const arrived = others.filter((d) => d.ackedRevision >= sync.lastRevision).length;
  const st = s.studio;
  return [
    {
      key: "local",
      label: "Local only",
      state: local > 0 ? "pending" : "done",
      value: String(local),
      hint: `${sync.dirty} changed on disk, ${sync.inflight} sent and waiting for the host, ${sync.outbox} in outbox`,
    },
    {
      key: "host",
      label: "Saved on host",
      state: local === 0 && sync.lastRevision >= sync.headRevision ? "done" : "pending",
      value: `${sync.lastRevision}/${sync.headRevision}`,
      hint: `This PC has revision ${sync.lastRevision}, host head is ${sync.headRevision}`,
    },
    {
      key: "peers",
      label: "On other PCs",
      state: others.length === 0 ? "na" : arrived === others.length ? "done" : "pending",
      value: others.length === 0 ? "—" : `${arrived}/${others.length}`,
      hint: others.length === 0 ? "No other developer online" : others.map((d) => `${d.displayName}: rev ${d.ackedRevision}`).join(" · "),
    },
    {
      key: "studio",
      label: "In Studio",
      state: !st || !st.connected ? "na" : st.appliedRevision >= st.headRevision && st.pendingCommands === 0 ? "done" : "pending",
      value: !st || !st.connected ? "—" : `${st.appliedRevision}/${st.headRevision}`,
      hint: !st || !st.connected ? "Roblox Studio not connected" : `Applied revision ${st.appliedRevision}, ${st.pendingCommands} command(s) pending`,
    },
  ];
}

export function syncStateTone(state: string | null | undefined): Tone {
  switch (state) {
    case "synchronized":
      return "success";
    case "syncing":
    case "connecting":
    case "authenticating":
      return "info";
    case "reconnecting":
    case "paused":
    case "join_review":
    case "guard_hold":
      return "warning";
    case "auth_failed":
    case "host_unavailable":
    case "address_invalid":
    case "root_missing":
      return "danger";
    default:
      return "neutral";
  }
}

export function studioStateTone(state: string | null | undefined): Tone {
  switch (state) {
    case "writer":
      return "success";
    case "observer":
      return "info";
    case "disconnected":
      return "neutral";
    case "paused":
    case "playtest_paused":
    case "initial_review":
    case "pairing":
    case "needs_link":
    case "needs_overlap_confirm":
    case "writer_unavailable":
    case "unapproved":
      return "warning";
    case "wrong_place":
      return "danger";
    default:
      return "neutral";
  }
}

export function fileStateTone(state: string): Tone {
  switch (state) {
    case "synced":
      return "success";
    case "local_pending":
      return "info";
    case "remote_pending":
      return "accent";
    case "conflict":
      return "danger";
    case "local_only":
      return "warning";
    default:
      return "neutral";
  }
}

export function tunnelTone(state: string): Tone {
  if (state === "running") return "success";
  if (state === "starting" || state === "restarting") return "warning";
  if (state === "failed") return "danger";
  return "neutral";
}
