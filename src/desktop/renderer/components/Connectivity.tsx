import { useState } from "react";
import { CircleCheck, CircleX, Stethoscope } from "lucide-react";
import { call, type ConnectivityResult } from "../lib/api";
import { fmtTime } from "../lib/format";
import { ActionButton, Card } from "./ui";

export function ConnectivityPanel({ title = "Connectivity test", autoHint }: { title?: string; autoHint?: string }) {
  const [results, setResults] = useState<ConnectivityResult[] | null>(null);
  const [at, setAt] = useState<number | null>(null);
  const failed = results?.filter((r) => !r.ok).length ?? 0;
  return (
    <Card
      title={title}
      icon={<Stethoscope size={16} />}
      subtitle={results ? `${results.length - failed}/${results.length} checks passed · ${fmtTime(at)}` : autoHint ?? "Checks folder, host gateway, tunnel, authentication, Studio plugin, local API and Claude MCP."}
      actions={
        <ActionButton
          size="sm"
          variant="primary"
          action={() => call<ConnectivityResult[]>("connectivity")}
          onDone={(r) => {
            setResults(r);
            setAt(Date.now());
          }}
          errorTitle="Connectivity test failed"
        >
          {results ? "Run again" : "Run test"}
        </ActionButton>
      }
    >
      {results ? (
        <div className="checks">
          {results.map((r) => (
            <div key={r.check} className={`check ${r.ok ? "ok" : "fail"}`}>
              {r.ok ? <CircleCheck size={16} className="text-success" /> : <CircleX size={16} className="text-danger" />}
              <div className="check-text">
                <div className="check-name">{r.check}</div>
                <div className="check-detail mono">{r.detail}</div>
                {!r.ok && r.fix ? <div className="check-fix">Fix: {r.fix}</div> : null}
              </div>
            </div>
          ))}
        </div>
      ) : (
        <div className="muted small">Not run yet.</div>
      )}
    </Card>
  );
}
