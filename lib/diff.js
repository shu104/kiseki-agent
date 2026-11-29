'use strict';
// 行単位の差分（Myers法）。承認カード表示用。

function splitLines(text) {
  if (text === '') return [];
  const lines = text.split(/\r?\n/);
  if (lines[lines.length - 1] === '') lines.pop();
  return lines;
}

/** Myers O(ND)。編集距離が maxD を超えたら null（呼び出し側で全置換扱い） */
function myers(a, b, maxD) {
  const n = a.length, m = b.length;
  const max = n + m;
  const offset = max + 1;
  const v = new Int32Array(2 * max + 3);
  const trace = [];
  for (let d = 0; d <= max; d++) {
    if (d > maxD) return null;
    trace.push(v.slice());
    for (let k = -d; k <= d; k += 2) {
      let x;
      if (k === -d || (k !== d && v[offset + k - 1] < v[offset + k + 1])) x = v[offset + k + 1];
      else x = v[offset + k - 1] + 1;
      let y = x - k;
      while (x < n && y < m && a[x] === b[y]) { x++; y++; }
      v[offset + k] = x;
      if (x >= n && y >= m) return backtrack(trace, n, m, offset);
    }
  }
  return null;
}

function backtrack(trace, n, m, offset) {
  let x = n, y = m;
  const ops = [];
  for (let d = trace.length - 1; d >= 0; d--) {
    const v = trace[d];
    const k = x - y;
    const prevK = (k === -d || (k !== d && v[offset + k - 1] < v[offset + k + 1])) ? k + 1 : k - 1;
    const prevX = v[offset + prevK];
    const prevY = prevX - prevK;
    while (x > prevX && y > prevY) { x--; y--; ops.push({ t: ' ', a: x, b: y }); }
    if (d > 0) {
      if (x === prevX) { y--; ops.push({ t: '+', b: y }); }
      else { x--; ops.push({ t: '-', a: x }); }
    }
  }
  return ops.reverse();
}

function lineOf(op, a, b) {
  if (op.t === '+') return { t: '+', text: b[op.b], n: op.b + 1 };
  if (op.t === '-') return { t: '-', text: a[op.a], o: op.a + 1 };
  return { t: ' ', text: a[op.a], o: op.a + 1, n: op.b + 1 };
}

/**
 * 差分を計算し、前後 context 行付きのハンクにまとめる。
 * @returns {{hunks: Array<{oldStart:number,newStart:number,lines:Array<{t:string,text:string,o?:number,n?:number}>}>, added:number, removed:number, truncated:boolean}}
 */
function computeDiff(oldText, newText, { context = 3, maxLines = 3000 } = {}) {
  const a = splitLines(oldText), b = splitLines(newText);
  let pre = 0;
  while (pre < a.length && pre < b.length && a[pre] === b[pre]) pre++;
  let suf = 0;
  while (suf < a.length - pre && suf < b.length - pre && a[a.length - 1 - suf] === b[b.length - 1 - suf]) suf++;
  const am = a.slice(pre, a.length - suf), bm = b.slice(pre, b.length - suf);

  let mid = null;
  if (am.length && bm.length) mid = myers(am, bm, 3000);
  if (!mid) {
    mid = [];
    for (let i = 0; i < am.length; i++) mid.push({ t: '-', a: i });
    for (let j = 0; j < bm.length; j++) mid.push({ t: '+', b: j });
  }
  const ops = [];
  for (let i = 0; i < pre; i++) ops.push({ t: ' ', a: i, b: i });
  for (const op of mid) {
    ops.push({ t: op.t, a: op.a === undefined ? undefined : op.a + pre, b: op.b === undefined ? undefined : op.b + pre });
  }
  for (let i = 0; i < suf; i++) ops.push({ t: ' ', a: a.length - suf + i, b: b.length - suf + i });

  let added = 0, removed = 0;
  const changes = [];
  ops.forEach((op, i) => {
    if (op.t === '+') added++;
    if (op.t === '-') removed++;
    if (op.t !== ' ') changes.push(i);
  });

  const hunks = [];
  let total = 0, truncated = false;
  let ci = 0;
  while (ci < changes.length) {
    const start = Math.max(0, changes[ci] - context);
    let last = changes[ci];
    while (ci + 1 < changes.length && changes[ci + 1] - last <= context * 2 + 1) last = changes[++ci];
    const end = Math.min(ops.length - 1, last + context);
    const lines = [];
    for (let j = start; j <= end; j++) lines.push(lineOf(ops[j], a, b));
    const firstO = lines.find((l) => l.o !== undefined);
    const firstN = lines.find((l) => l.n !== undefined);
    hunks.push({ oldStart: firstO ? firstO.o : 0, newStart: firstN ? firstN.n : 0, lines });
    total += lines.length;
    ci++;
    if (total > maxLines) { truncated = ci < changes.length || total > maxLines; break; }
  }
  if (total > maxLines) {
    // 表示上限を超えた分を切り詰める
    let remain = maxLines;
    for (const h of hunks) {
      if (remain <= 0) { h.lines = []; continue; }
      if (h.lines.length > remain) h.lines = h.lines.slice(0, remain);
      remain -= h.lines.length;
    }
    while (hunks.length && hunks[hunks.length - 1].lines.length === 0) hunks.pop();
  }
  return { hunks, added, removed, truncated };
}

/** テキスト形式（unified 風） */
function formatDiff(diff) {
  const out = [];
  for (const h of diff.hunks) {
    out.push(`@@ -${h.oldStart} +${h.newStart} @@`);
    for (const l of h.lines) out.push(l.t + l.text);
  }
  if (diff.truncated) out.push('...（差分が長いため省略）');
  return out.join('\n');
}

module.exports = { computeDiff, formatDiff, splitLines };
