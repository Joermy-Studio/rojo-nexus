import { useMemo } from "react";
import { lineDiff, withContext, type DiffLine } from "../lib/diff";

export function DiffView({ oldText, newText, oldLabel, newLabel, context = 3, maxHeight = 420 }: { oldText: string; newText: string; oldLabel: string; newLabel: string; context?: number; maxHeight?: number }) {
  const rows = useMemo(() => withContext(lineDiff(oldText, newText), context), [oldText, newText, context]);
  const changes = rows.filter((r) => r.op === "+" || r.op === "-").length;
  return (
    <div className="diff">
      <div className="diff-head">
        <span className="diff-minus">− {oldLabel}</span>
        <span className="diff-plus">+ {newLabel}</span>
        <span className="muted">{changes === 0 ? "no differences" : `${changes} changed line${changes === 1 ? "" : "s"}`}</span>
      </div>
      <div className="diff-body" style={{ maxHeight }}>
        {rows.map((r, i) =>
          r.op === "gap" ? (
            <div key={i} className="diff-gap">
              ⋯ {r.count} unchanged line{r.count === 1 ? "" : "s"}
            </div>
          ) : (
            <DiffRow key={i} l={r} />
          ),
        )}
      </div>
    </div>
  );
}

function DiffRow({ l }: { l: DiffLine }) {
  const cls = l.op === "+" ? "add" : l.op === "-" ? "del" : "ctx";
  return (
    <div className={`diff-line ${cls}`}>
      <span className="ln">{l.a ?? ""}</span>
      <span className="ln">{l.b ?? ""}</span>
      <span className="op">{l.op}</span>
      <span className="txt">{l.text || " "}</span>
    </div>
  );
}

export function BackendDiff({ rows, maxHeight = 360, oldLabel, newLabel }: { rows: Array<{ op: string; text: string }>; maxHeight?: number; oldLabel: string; newLabel: string }) {
  return (
    <div className="diff">
      <div className="diff-head">
        <span className="diff-minus">− {oldLabel}</span>
        <span className="diff-plus">+ {newLabel}</span>
        <span className="muted">{rows.length === 0 ? "no differences" : `${rows.length} changed line${rows.length === 1 ? "" : "s"}${rows.length >= 400 ? " (first 400 shown)" : ""}`}</span>
      </div>
      <div className="diff-body" style={{ maxHeight }}>
        {rows.map((r, i) => (
          <div key={i} className={`diff-line ${r.op === "+" ? "add" : r.op === "-" ? "del" : "ctx"} no-ln`}>
            <span className="op">{r.op}</span>
            <span className="txt">{r.text || " "}</span>
          </div>
        ))}
      </div>
    </div>
  );
}
