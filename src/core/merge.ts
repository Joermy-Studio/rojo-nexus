// eslint-disable-next-line @typescript-eslint/no-var-requires
const diff3 = require("node-diff3") as { merge: (a: string[], o: string[], b: string[], opts?: unknown) => { conflict: boolean; result: string[] } };

export interface MergeResult {
  clean: boolean;
  content: Buffer | null;
  reason?: string;
}

export function isProbablyText(buf: Buffer): boolean {
  if (buf.includes(0)) return false;
  const s = buf.toString("utf8");
  return !s.includes("�") || Buffer.from(s, "utf8").equals(buf);
}

function splitLines(s: string): string[] {
  const out: string[] = [];
  let start = 0;
  for (let i = 0; i < s.length; i++) {
    if (s.charCodeAt(i) === 10) {
      out.push(s.slice(start, i + 1));
      start = i + 1;
    }
  }
  if (start < s.length) out.push(s.slice(start));
  return out;
}

export function threeWayMerge(base: Buffer, ours: Buffer, theirs: Buffer, filePath = ""): MergeResult {
  if (ours.equals(theirs)) return { clean: true, content: ours };
  if (base.equals(ours)) return { clean: true, content: theirs };
  if (base.equals(theirs)) return { clean: true, content: ours };
  if (!isProbablyText(base) || !isProbablyText(ours) || !isProbablyText(theirs)) {
    return { clean: false, content: null, reason: "binary content cannot be merged" };
  }
  const r = diff3.merge(splitLines(ours.toString("utf8")), splitLines(base.toString("utf8")), splitLines(theirs.toString("utf8")), { stringSeparator: "" });
  if (r.conflict) return { clean: false, content: null, reason: "overlapping edits in the same lines" };
  const merged = r.result.join("");
  if (filePath.toLowerCase().endsWith(".json")) {
    try {
      JSON.parse(merged);
    } catch {
      return { clean: false, content: null, reason: "merged JSON would be invalid" };
    }
  }
  return { clean: true, content: Buffer.from(merged, "utf8") };
}

export function lineDiff(a: string, b: string, maxLines = 4000): Array<{ op: " " | "-" | "+"; text: string }> {
  const A = a.split("\n").slice(0, maxLines);
  const B = b.split("\n").slice(0, maxLines);
  const n = A.length;
  const m = B.length;
  const dp: Uint32Array[] = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) dp[i]![j] = A[i] === B[j] ? dp[i + 1]![j + 1]! + 1 : Math.max(dp[i + 1]![j]!, dp[i]![j + 1]!);
  const out: Array<{ op: " " | "-" | "+"; text: string }> = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (A[i] === B[j]) {
      out.push({ op: " ", text: A[i]! });
      i++;
      j++;
    } else if (dp[i + 1]![j]! >= dp[i]![j + 1]!) out.push({ op: "-", text: A[i++]! });
    else out.push({ op: "+", text: B[j++]! });
  }
  while (i < n) out.push({ op: "-", text: A[i++]! });
  while (j < m) out.push({ op: "+", text: B[j++]! });
  return out;
}
