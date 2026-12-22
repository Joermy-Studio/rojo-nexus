import { useEffect, useState } from "react";
import { Save, Sun, Moon, Cloud, Download, Bot, Trash2, Wand2, Power, Bell, Monitor, Network as NetIcon, User } from "lucide-react";
import { call, errMsg, type LogLevel, type Settings } from "../lib/api";
import { useCall, useNexus } from "../lib/store";
import { useToast } from "../lib/toast";
import { ActionButton, Badge, Button, Card, Checkbox, ErrorNote, Field, KV, Mono, Note, PageHeader, Spinner, Toggle } from "../components/ui";

interface ClaudeSetupResult {
  mcp: { method: string; detail: string };
  claudeMd: string;
  hooks: string | null;
  backups: string[];
}

export function ClaudeSetupCard() {
  const { status } = useNexus();
  const detect = useCall<{ cli: string | null }>("claude.detect");
  const [hooks, setHooks] = useState(false);
  const [result, setResult] = useState<ClaudeSetupResult | null>(null);
  const hasProject = !!status?.session;
  return (
    <Card title="Claude Code" icon={<Bot size={16} />} subtitle="Lets Claude Code agents see locks, tasks and sync state through the rojo-nexus MCP server.">
      <KV
        items={[
          ["Claude Code CLI", detect.loading && !detect.data ? <Spinner key="s" /> : detect.data?.cli ? <Mono key="c">{detect.data.cli}</Mono> : <Badge key="n" tone="warning">not found — .mcp.json is used instead</Badge>],
          ["Project", hasProject ? <Mono key="p">{status!.session!.project.root}</Mono> : "open a project first"],
        ]}
      />
      <ErrorNote message={detect.error} />
      <Note tone="info">
        Only this project is touched: the MCP server is registered in Claude Code's <strong>local scope for this project folder</strong> (or in the project's <span className="mono">.mcp.json</span> when
        the CLI is missing), a Rojo Nexus section is added to the project's <span className="mono">CLAUDE.md</span>, and the optional hook goes into{" "}
        <span className="mono">.claude/settings.local.json</span>. Your global Claude Code settings stay unchanged; changed files are backed up first.
      </Note>
      <Checkbox checked={hooks} onChange={setHooks} label="Also install the PreToolUse hook (blocks Claude from editing files locked by someone else)" />
      <div className="row gap-sm" style={{ marginTop: 10 }}>
        <ActionButton variant="primary" icon={<Bot size={14} />} disabled={!hasProject} action={() => call<ClaudeSetupResult>("claude.setup", { hooks })} onDone={setResult} success="Claude Code configured for this project" errorTitle="Claude setup failed">
          Set up Claude Code
        </ActionButton>
        <ActionButton
          variant="ghost"
          icon={<Trash2 size={14} />}
          disabled={!hasProject}
          action={() => call<{ removed: string[] }>("claude.remove")}
          success={(r) => (r.removed.length ? `Removed: ${r.removed.join(", ")}` : "Nothing to remove")}
          onDone={() => setResult(null)}
          confirm={{ title: "Remove the Claude Code setup?", body: "Removes the rojo-nexus MCP entry, the Rojo Nexus section in CLAUDE.md and the hook for this project.", confirmLabel: "Remove", danger: true }}
        >
          Remove
        </ActionButton>
      </div>
      {result ? (
        <div style={{ marginTop: 10 }}>
          <KV
            items={[
              ["MCP", `${result.mcp.method}: ${result.mcp.detail}`],
              ["CLAUDE.md", <Mono key="m">{result.claudeMd}</Mono>],
              ["Hook", result.hooks ? <Mono key="h">{result.hooks}</Mono> : "not installed"],
              ["Backups", result.backups.length ? result.backups.map((b) => <div key={b} className="mono small">{b}</div>) : "none needed"],
            ]}
          />
        </div>
      ) : null}
    </Card>
  );
}

function CloudflaredCard() {
  const cf = useCall<{ path: string | null; version: string | null }>("cloudflared.status");
  return (
    <Card title="cloudflared" icon={<Cloud size={16} />} subtitle="Used for Internet hosting via Cloudflare Quick Tunnel.">
      {cf.error ? (
        <ErrorNote message={cf.error} />
      ) : !cf.data ? (
        <Spinner />
      ) : (
        <KV
          items={[
            ["Binary", cf.data.path ? <Mono key="p">{cf.data.path}</Mono> : <Badge key="n" tone="warning">not found</Badge>],
            ["Version", cf.data.version ?? "—"],
          ]}
        />
      )}
      <div className="row gap-sm" style={{ marginTop: 10 }}>
        <ActionButton
          icon={<Download size={14} />}
          action={() => call<{ path: string; version: string; checksumVerified: boolean; signatureStatus: string; signer: string | null }>("cloudflared.download")}
          success={(r) => `cloudflared ${r.version} downloaded · checksum ${r.checksumVerified ? "verified" : "NOT verified"} · signature ${r.signatureStatus}${r.signer ? ` (${r.signer})` : ""}`}
          onDone={() => void cf.reload()}
          errorTitle="Download failed"
        >
          {cf.data?.path ? "Download latest" : "Download cloudflared"}
        </ActionButton>
      </div>
      <div className="muted small" style={{ marginTop: 6 }}>Official Cloudflare release from GitHub. It is also downloaded automatically on the first Internet host start.</div>
    </Card>
  );
}

export function SettingsPage() {
  const { settings, saveSettings, prefs, setPrefs, setWizardOpen } = useNexus();
  const toast = useToast();
  const [draft, setDraft] = useState<Settings | null>(settings);
  const [saving, setSaving] = useState(false);
  const autostart = useCall<boolean>("app.autostartState");
  useEffect(() => {
    setDraft(settings);
  }, [settings]);

  if (!draft || !prefs) return <Spinner label="Loading settings…" />;
  const set = <K extends keyof Settings>(k: K, v: Settings[K]) => setDraft({ ...draft, [k]: v });
  const portOk = (n: number) => Number.isInteger(n) && n > 0 && n < 65536;
  const dirty = JSON.stringify(draft) !== JSON.stringify(settings);
  const valid = draft.displayName.trim().length > 0 && portOk(draft.hostPort) && portOk(draft.localApiPort) && draft.hostPort !== draft.localApiPort;

  const save = async () => {
    setSaving(true);
    try {
      await saveSettings({
        displayName: draft.displayName.trim(),
        hostPort: draft.hostPort,
        localApiPort: draft.localApiPort,
        autoRestore: draft.autoRestore,
        logLevel: draft.logLevel,
        notifications: draft.notifications,
        autoApproveStudioPairing: draft.autoApproveStudioPairing,
        cloudflaredPath: draft.cloudflaredPath?.trim() ? draft.cloudflaredPath.trim() : null,
      });
      toast.success("Settings saved", "Name and ports take effect when the next session starts.");
    } catch (e) {
      toast.error("Could not save settings", errMsg(e));
    } finally {
      setSaving(false);
    }
  };
  const pref = async (p: Parameters<typeof setPrefs>[0]) => {
    try {
      await setPrefs(p);
    } catch (e) {
      toast.error("Could not save preference", errMsg(e));
    }
  };

  return (
    <div className="page">
      <PageHeader
        title="Settings"
        actions={
          <>
            <Button icon={<Wand2 size={14} />} onClick={() => setWizardOpen(true)}>
              Run setup wizard
            </Button>
            <Button variant="primary" icon={<Save size={14} />} disabled={!dirty || !valid} loading={saving} onClick={() => void save()}>
              Save changes
            </Button>
          </>
        }
      />
      <div className="grid-2">
        <Card title="You" icon={<User size={16} />}>
          <Field label="Display name" hint="Shown to other developers and in the history. Applies from the next session start.">
            <input className={`input ${draft.displayName.trim() ? "" : "invalid"}`} value={draft.displayName} maxLength={120} onChange={(e) => set("displayName", e.target.value)} />
          </Field>
          <KV items={[["Device ID", <Mono key="d">{draft.deviceId}</Mono>]]} />
        </Card>

        <Card title="Appearance & window" icon={<Monitor size={16} />}>
          <div className="row gap-sm" style={{ marginBottom: 12 }}>
            <Button variant={prefs.theme === "dark" ? "primary" : "secondary"} icon={<Moon size={14} />} onClick={() => void pref({ theme: "dark" })}>
              Dark
            </Button>
            <Button variant={prefs.theme === "light" ? "primary" : "secondary"} icon={<Sun size={14} />} onClick={() => void pref({ theme: "light" })}>
              Light
            </Button>
          </div>
          <Toggle checked={prefs.minimizeToTray} onChange={(v) => void pref({ minimizeToTray: v })} label="Keep running in the tray when the window is closed" hint="Sync continues in the background. Quit from the tray menu." />
          <Toggle
            checked={!!autostart.data}
            disabled={autostart.data === undefined}
            onChange={async (v) => {
              try {
                autostart.setData(await call<boolean>("app.autostart", { enabled: v }));
              } catch (e) {
                toast.error("Could not change autostart", errMsg(e));
              }
            }}
            label="Start with Windows (hidden in the tray)"
          />
          <Toggle checked={draft.autoRestore} onChange={(v) => set("autoRestore", v)} label="Reopen the last project on start" />
        </Card>

        <Card title="Network ports" icon={<NetIcon size={16} />}>
          <div className="grid-2 tight">
            <Field label="Host port" hint="WebSocket port when hosting">
              <input className={`input ${portOk(draft.hostPort) ? "" : "invalid"}`} value={draft.hostPort} inputMode="numeric" onChange={(e) => set("hostPort", Number(e.target.value.replace(/[^0-9]/g, "")) || 0)} />
            </Field>
            <Field label="Local API port" hint="Studio plugin and MCP (127.0.0.1 only)">
              <input className={`input ${portOk(draft.localApiPort) ? "" : "invalid"}`} value={draft.localApiPort} inputMode="numeric" onChange={(e) => set("localApiPort", Number(e.target.value.replace(/[^0-9]/g, "")) || 0)} />
            </Field>
          </div>
          {draft.hostPort === draft.localApiPort ? <ErrorNote message="Host port and local API port must differ." /> : null}
          <Note tone="warning">The Studio plugin connects to local API port 38766 unless its own plugin setting “nexus_port” is changed. Keep the default unless the port is busy. Port changes apply after restarting Rojo Nexus.</Note>
          <Field label="Log level">
            <select className="input" value={draft.logLevel} onChange={(e) => set("logLevel", e.target.value as LogLevel)}>
              <option value="debug">debug</option>
              <option value="info">info</option>
              <option value="warn">warn</option>
              <option value="error">error</option>
            </select>
          </Field>
        </Card>

        <Card title="Notifications" icon={<Bell size={16} />} subtitle="Windows notifications while the window is not focused">
          <Toggle checked={draft.notifications.conflicts} onChange={(v) => set("notifications", { ...draft.notifications, conflicts: v })} label="Conflicts" />
          <Toggle checked={draft.notifications.hostDown} onChange={(v) => set("notifications", { ...draft.notifications, hostDown: v })} label="Host or tunnel unreachable" />
          <Toggle checked={draft.notifications.studio} onChange={(v) => set("notifications", { ...draft.notifications, studio: v })} label="Roblox Studio connection requests" />
          <Toggle checked={draft.notifications.tasks} onChange={(v) => set("notifications", { ...draft.notifications, tasks: v })} label="Tasks" />
          <Toggle
            checked={draft.autoApproveStudioPairing}
            onChange={(v) => set("autoApproveStudioPairing", v)}
            label="Approve Studio connection requests automatically"
            hint="Not recommended: any Studio on this PC could connect without asking. Applies from the next session start."
          />
        </Card>

        <CloudflaredCard />
        <Card title="cloudflared path" icon={<Cloud size={16} />}>
          <Field label="Custom path (optional)" hint="Leave empty to use the downloaded copy or one found on PATH.">
            <input className="input mono" value={draft.cloudflaredPath ?? ""} onChange={(e) => set("cloudflaredPath", e.target.value)} placeholder="C:\\Tools\\cloudflared.exe" />
          </Field>
        </Card>
      </div>

      <ClaudeSetupCard />

      <Card title="Quit" icon={<Power size={16} />}>
        <div className="row between">
          <span className="small">Quitting stops sync, the Studio bridge and (when hosting) the tunnel.</span>
          <ActionButton variant="danger" icon={<Power size={14} />} action={() => call("app.quit")} confirm={{ title: "Quit Rojo Nexus?", body: "Sync stops until you start the app again. Changes made meanwhile are sent on the next start.", confirmLabel: "Quit", danger: true }}>
            Quit Rojo Nexus
          </ActionButton>
        </div>
      </Card>
    </div>
  );
}
