export interface DiffLine {
  op: " " | "-" | "+";
  text: string;
  a: number | null;
  b: number | null;
}

export function lineDiff(oldText: string, newText: string, maxCells = 4_000_000): DiffLine[] {
  const A = oldText.replace(/\r\n/g, "\n").split("\n");
  const B = newText.replace(/\r\n/g, "\n").split("\n");
  let pre = 0;
  while (pre < A.length && pre < B.length && A[pre] === B[pre]) pre++;
  let suf = 0;
  while (suf < A.length - pre && suf < B.length - pre && A[A.length - 1 - suf] === B[B.length - 1 - suf]) suf++;
  const a = A.slice(pre, A.length - suf);
  const b = B.slice(pre, B.length - suf);
  const out: DiffLine[] = [];
  for (let i = 0; i < pre; i++) out.push({ op: " ", text: A[i]!, a: i + 1, b: i + 1 });
  const n = a.length;
  const m = b.length;
  if (n * m > maxCells) {
    a.forEach((t, i) => out.push({ op: "-", text: t, a: pre + i + 1, b: null }));
    b.forEach((t, j) => out.push({ op: "+", text: t, a: null, b: pre + j + 1 }));
  } else {
    const dp: Uint32Array[] = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
    for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) dp[i]![j] = a[i] === b[j] ? dp[i + 1]![j + 1]! + 1 : Math.max(dp[i + 1]![j]!, dp[i]![j + 1]!);
    let i = 0;
    let j = 0;
    while (i < n && j < m) {
      if (a[i] === b[j]) {
        out.push({ op: " ", text: a[i]!, a: pre + i + 1, b: pre + j + 1 });
        i++;
        j++;
      } else if (dp[i + 1]![j]! >= dp[i]![j + 1]!) {
        out.push({ op: "-", text: a[i]!, a: pre + i + 1, b: null });
        i++;
      } else {
        out.push({ op: "+", text: b[j]!, a: null, b: pre + j + 1 });
        j++;
      }
    }
    while (i < n) out.push({ op: "-", text: a[i]!, a: pre + 1 + i++, b: null });
    while (j < m) out.push({ op: "+", text: b[j]!, a: null, b: pre + 1 + j++ });
  }
  for (let k = suf; k > 0; k--) out.push({ op: " ", text: A[A.length - k]!, a: A.length - k + 1, b: B.length - k + 1 });
  return out;
}

export function withContext(lines: DiffLine[], context = 3): Array<DiffLine | { op: "gap"; count: number }> {
  const keep = new Array<boolean>(lines.length).fill(false);
  lines.forEach((l, i) => {
    if (l.op !== " ") for (let k = Math.max(0, i - context); k <= Math.min(lines.length - 1, i + context); k++) keep[k] = true;
  });
  const out: Array<DiffLine | { op: "gap"; count: number }> = [];
  let gap = 0;
  lines.forEach((l, i) => {
    if (keep[i]) {
      if (gap) out.push({ op: "gap", count: gap });
      gap = 0;
      out.push(l);
    } else gap++;
  });
  if (gap) out.push({ op: "gap", count: gap });
  return out;
}
