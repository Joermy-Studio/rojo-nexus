import { useEffect, useState } from "react";
import { Server, LogIn, ArrowLeft, ArrowRight, Check, RefreshCw, CheckCircle2, Ban } from "lucide-react";
import { call, errMsg, type StudioMapping } from "../lib/api";
import { useCall, useNexus } from "../lib/store";
import { useToast } from "../lib/toast";
import { studioStateTone } from "../lib/derive";
import { ActionButton, Badge, Button, ErrorNote, Field, KV, Mono, Note, Spinner } from "./ui";
import { HostForm, JoinForm } from "../pages/HostJoin";
import { PluginSetupCard } from "../pages/Studio";
import { ClaudeSetupCard } from "../pages/Settings";
import { ConnectivityPanel } from "./Connectivity";

const STEPS = ["Welcome", "Your name", "Host or join", "Project folder", "Mapping", "Studio plugin", "Connect Studio", "Claude Code", "Connectivity", "Done"];

function MappingStep() {
  const map = useCall<StudioMapping>("studio.mapping");
  return (
    <div className="stack">
      <p>Rojo Nexus reads your Rojo project file to know which file becomes which script in Studio.</p>
      {map.error ? (
        <ErrorNote message={map.error} />
      ) : !map.data ? (
        <Spinner label="Reading the project mapping…" />
      ) : (
        <>
          <KV
            items={[
              ["Source", <Mono key="s">{map.data.mapping.source}</Mono>],
              ["Project name", map.data.mapping.name],
              ["Mapped roots", map.data.mapping.roots.map((r) => <div key={r.fsPath + r.instancePath.join(".")} className="mono small">{r.fsPath} → {r.instancePath.join(".")}</div>)],
              ["Instances found", String(map.data.scripts.length)],
            ]}
          />
          {map.data.mapping.warnings.length ? (
            <Note tone="warning">
              {map.data.mapping.warnings.map((w) => (
                <div key={w}>{w}</div>
              ))}
            </Note>
          ) : (
            <Note tone="success">Mapping detected without warnings.</Note>
          )}
          {map.data.ambiguous.length ? <Note tone="danger">{map.data.ambiguous.length} ambiguous instance(s) are not synced — see the Roblox Studio page.</Note> : null}
        </>
      )}
      <div>
        <Button size="sm" icon={<RefreshCw size={13} />} onClick={() => void map.reload()} loading={map.loading}>
          Detect again
        </Button>
      </div>
    </div>
  );
}

function StudioStep() {
  const { status } = useNexus();
  const st = status?.studio;
  return (
    <div className="stack">
      <ol className="steps-list">
        <li>Open the place you work on in Roblox Studio.</li>
        <li>
          Open the <strong>Rojo Nexus</strong> widget from the Plugins tab and press <strong>Connect</strong>.
        </li>
        <li>
          Studio asks once whether the plugin may send HTTP requests to <span className="mono">127.0.0.1</span>. Allow it — it only talks to Rojo Nexus on this PC.
        </li>
        <li>Approve the connection request below, then link the place and confirm that Rojo serve / Script Sync are off (Roblox Studio page).</li>
      </ol>
      {st ? (
        <div className="row gap-sm">
          <span>Current Studio state:</span>
          <Badge tone={studioStateTone(st.state)}>{st.state}</Badge>
          {st.connected ? <span className="small">{st.placeName} ({st.placeId})</span> : null}
        </div>
      ) : null}
      {st?.pendingPairs.map((p) => (
        <div key={p.pairId} className="row between card-inline">
          <span className="grow">
            {p.placeName} ({p.placeId}) · {p.mode}
          </span>
          <ActionButton size="sm" variant="primary" icon={<CheckCircle2 size={13} />} action={() => call<{ approved: boolean }>("studio.approvePair", { pairId: p.pairId })} success={(r) => (r.approved ? "Studio connected" : "Request expired")}>
            Approve
          </ActionButton>
          <ActionButton size="sm" variant="ghost" icon={<Ban size={13} />} action={() => call("studio.denyPair", { pairId: p.pairId })} success="Connection request denied">
            Deny
          </ActionButton>
        </div>
      ))}
      {st?.connected && st.placeId !== null && st.linkedPlaceId === null ? (
        <ActionButton variant="primary" action={() => call("studio.linkPlace", { placeId: st.placeId })} success={`Linked place ${st.placeId}`}>
          Link this place ({st.placeId})
        </ActionButton>
      ) : null}
      <div className="muted small">You can also do this later on the Roblox Studio page.</div>
    </div>
  );
}

export function SetupWizard() {
  const { status, settings, saveSettings, setPrefs, setWizardOpen } = useNexus();
  const toast = useToast();
  const [step, setStep] = useState(0);
  const [name, setName] = useState(settings?.displayName ?? "");
  const [mode, setMode] = useState<"host" | "join" | null>(null);
  const [busy, setBusy] = useState(false);
  const hasSession = !!status?.session;
  useEffect(() => {
    if (settings && !name) setName(settings.displayName);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [settings]);

  const finish = async () => {
    setBusy(true);
    try {
      await setPrefs({ firstRunDone: true });
      setWizardOpen(false);
    } catch (e) {
      toast.error("Could not save", errMsg(e));
    } finally {
      setBusy(false);
    }
  };

  const next = async () => {
    if (step === 1) {
      setBusy(true);
      try {
        if (name.trim() && name.trim() !== settings?.displayName) await saveSettings({ displayName: name.trim() });
      } catch (e) {
        toast.error("Could not save the name", errMsg(e));
        setBusy(false);
        return;
      }
      setBusy(false);
    }
    if (step === STEPS.length - 1) return void finish();
    setStep(step + 1);
  };

  const canNext = step === 1 ? name.trim().length > 0 : step === 2 ? mode !== null || hasSession : step === 3 ? hasSession : true;

  let body: JSX.Element;
  switch (step) {
    case 0:
      body = (
        <div className="stack">
          <h2 className="wizard-hero">Welcome to Rojo Nexus</h2>
          <p>Rojo Nexus keeps a Roblox project folder in sync between several developers — live, with conflict protection, history and a bridge to Roblox Studio.</p>
          <p>This setup takes a few minutes: your name, a project to host or join, the Studio plugin and an optional Claude Code connection. You can skip it and do everything later.</p>
        </div>
      );
      break;
    case 1:
      body = (
        <Field label="Display name" hint="Other developers see this name next to your changes.">
          <input className="input" value={name} maxLength={120} onChange={(e) => setName(e.target.value)} autoFocus />
        </Field>
      );
      break;
    case 2:
      body = (
        <div className="stack">
          {hasSession ? <Note tone="info">A session is already running ({status!.session!.project.name}). Continue to keep it, or choose to host or join another project.</Note> : null}
          <div className="choice-grid">
            <button className={`choice ${mode === "host" ? "active" : ""}`} onClick={() => setMode("host")}>
              <Server size={22} />
              <strong>Host a project</strong>
              <span>This PC shares a folder. Others join with an invite.</span>
            </button>
            <button className={`choice ${mode === "join" ? "active" : ""}`} onClick={() => setMode("join")}>
              <LogIn size={22} />
              <strong>Join a project</strong>
              <span>You got an invite code from a host.</span>
            </button>
          </div>
        </div>
      );
      break;
    case 3:
      body = hasSession && !mode ? (
        <Note tone="success">Session active: {status!.session!.project.name}</Note>
      ) : (
        <div className="stack">
          {hasSession ? <Note tone="success">Session active: {status!.session!.project.name}. Continue, or start another one below.</Note> : null}
          {mode === "join" ? <JoinForm onDone={() => setStep(4)} /> : <HostForm compact onDone={() => setStep(4)} />}
        </div>
      );
      break;
    case 4:
      body = hasSession ? <MappingStep /> : <Note tone="warning">Start a session first.</Note>;
      break;
    case 5:
      body = <PluginSetupCard />;
      break;
    case 6:
      body = hasSession ? <StudioStep /> : <Note tone="warning">Start a session first.</Note>;
      break;
    case 7:
      body = (
        <div className="stack">
          <p className="small">Optional. Skip this step if you do not use Claude Code.</p>
          <ClaudeSetupCard />
        </div>
      );
      break;
    case 8:
      body = <ConnectivityPanel autoHint="Run the test to check that everything is reachable." />;
      break;
    default:
      body = (
        <div className="stack">
          <h2 className="wizard-hero">All set</h2>
          <p>Sync runs in the background. The status bar at the top always shows where your changes are. Rojo Nexus keeps running in the tray when you close the window.</p>
        </div>
      );
  }

  return (
    <div className="wizard-backdrop">
      <div className="wizard">
        <aside className="wizard-steps">
          <div className="brand">
            <div className="brand-mark">RN</div>
            <div className="brand-name">Setup</div>
          </div>
          {STEPS.map((s, i) => (
            <div key={s} className={`wizard-step ${i === step ? "active" : i < step ? "done" : ""}`}>
              <span className="wizard-step-num">{i < step ? <Check size={12} /> : i + 1}</span>
              {s}
            </div>
          ))}
        </aside>
        <section className="wizard-main">
          <div className="wizard-body">{body}</div>
          <footer className="wizard-foot">
            <Button variant="ghost" onClick={() => void finish()} disabled={busy}>
              Skip setup
            </Button>
            <div className="row gap-sm">
              <Button icon={<ArrowLeft size={14} />} disabled={step === 0 || busy} onClick={() => setStep(step - 1)}>
                Back
              </Button>
              <Button variant="primary" icon={step === STEPS.length - 1 ? <Check size={14} /> : <ArrowRight size={14} />} disabled={!canNext} loading={busy} onClick={() => void next()}>
                {step === STEPS.length - 1 ? "Finish" : step === 7 || step === 8 ? "Next (optional)" : "Next"}
              </Button>
            </div>
          </footer>
        </section>
      </div>
    </div>
  );
}
