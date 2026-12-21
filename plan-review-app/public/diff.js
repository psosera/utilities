// Text diffing shared by the browser editor and the Node CLI. No dependencies.
//
// The core is Myers' O(ND) algorithm with the linear-space "middle snake"
// bisection (as popularised by diff-match-patch). On top of it sit a word-level
// text diff tuned for showing tracked changes, and a unified diff for the CLI.

export const DEL = -1;
export const EQ = 0;
export const INS = 1;

// ---------------------------------------------------------------------------
// Core: diff two arrays of primitives, returning runs of [op, count].

export function diffCore(a, b) {
  const runs = [];
  diffRange(a, 0, a.length, b, 0, b.length, runs);
  const merged = [];
  for (const [op, n] of runs) {
    const last = merged[merged.length - 1];
    if (last && last[0] === op) last[1] += n;
    else merged.push([op, n]);
  }
  return merged;
}

function pushRun(runs, op, n) {
  if (n > 0) runs.push([op, n]);
}

function diffRange(a, a0, a1, b, b0, b1, runs) {
  let p = 0;
  while (a0 + p < a1 && b0 + p < b1 && a[a0 + p] === b[b0 + p]) p++;
  let s = 0;
  while (a1 - s > a0 + p && b1 - s > b0 + p && a[a1 - 1 - s] === b[b1 - 1 - s]) s++;
  pushRun(runs, EQ, p);
  const A0 = a0 + p, A1 = a1 - s, B0 = b0 + p, B1 = b1 - s;
  if (A0 === A1) pushRun(runs, INS, B1 - B0);
  else if (B0 === B1) pushRun(runs, DEL, A1 - A0);
  else bisect(a, A0, A1, b, B0, B1, runs);
  pushRun(runs, EQ, s);
}

// Find the middle snake of the edit graph and recurse on both halves.
function bisect(a, A0, A1, b, B0, B1, runs) {
  const n = A1 - A0, m = B1 - B0;
  const maxD = Math.ceil((n + m) / 2);
  const vOffset = maxD;
  const vLength = 2 * maxD + 2;
  const v1 = new Int32Array(vLength).fill(-1);
  const v2 = new Int32Array(vLength).fill(-1);
  v1[vOffset + 1] = 0;
  v2[vOffset + 1] = 0;
  const delta = n - m;
  const front = delta % 2 !== 0;
  let k1start = 0, k1end = 0, k2start = 0, k2end = 0;
  const split = (x, y) => {
    diffRange(a, A0, A0 + x, b, B0, B0 + y, runs);
    diffRange(a, A0 + x, A1, b, B0 + y, B1, runs);
  };
  for (let d = 0; d < maxD; d++) {
    for (let k1 = -d + k1start; k1 <= d - k1end; k1 += 2) {
      const k1Offset = vOffset + k1;
      let x1 = k1 === -d || (k1 !== d && v1[k1Offset - 1] < v1[k1Offset + 1])
        ? v1[k1Offset + 1]
        : v1[k1Offset - 1] + 1;
      let y1 = x1 - k1;
      while (x1 < n && y1 < m && a[A0 + x1] === b[B0 + y1]) { x1++; y1++; }
      v1[k1Offset] = x1;
      if (x1 > n) k1end += 2;
      else if (y1 > m) k1start += 2;
      else if (front) {
        const k2Offset = vOffset + delta - k1;
        if (k2Offset >= 0 && k2Offset < vLength && v2[k2Offset] !== -1) {
          if (x1 >= n - v2[k2Offset]) return split(x1, y1);
        }
      }
    }
    for (let k2 = -d + k2start; k2 <= d - k2end; k2 += 2) {
      const k2Offset = vOffset + k2;
      let x2 = k2 === -d || (k2 !== d && v2[k2Offset - 1] < v2[k2Offset + 1])
        ? v2[k2Offset + 1]
        : v2[k2Offset - 1] + 1;
      let y2 = x2 - k2;
      while (x2 < n && y2 < m && a[A1 - x2 - 1] === b[B1 - y2 - 1]) { x2++; y2++; }
      v2[k2Offset] = x2;
      if (x2 > n) k2end += 2;
      else if (y2 > m) k2start += 2;
      else if (!front) {
        const k1Offset = vOffset + delta - k2;
        if (k1Offset >= 0 && k1Offset < vLength && v1[k1Offset] !== -1) {
          const x1 = v1[k1Offset];
          const y1 = vOffset + x1 - k1Offset;
          if (x1 >= n - x2) return split(x1, y1);
        }
      }
    }
  }
  pushRun(runs, DEL, n);
  pushRun(runs, INS, m);
}

function interner() {
  const ids = new Map();
  return (t) => {
    let id = ids.get(t);
    if (id === undefined) ids.set(t, (id = ids.size));
    return id;
  };
}

// ---------------------------------------------------------------------------
// Word-level text diff for displaying tracked changes.
// Returns [{op, text}] where op is DEL, EQ or INS.

const TOKEN_RE = /[\p{L}\p{N}_]+|[^\S\n]+|\n|[\s\S]/gu;

export function tokenize(s) {
  return s.match(TOKEN_RE) || [];
}

export function diffText(a, b) {
  if (a === b) return a ? [{ op: EQ, text: a }] : [];
  const ta = tokenize(a), tb = tokenize(b);
  const id = interner();
  const runs = diffCore(Int32Array.from(ta, id), Int32Array.from(tb, id));
  let ops = [];
  let i = 0, j = 0;
  for (const [op, n] of runs) {
    if (op === EQ) { pushOp(ops, EQ, ta.slice(i, i + n).join('')); i += n; j += n; }
    else if (op === DEL) { pushOp(ops, DEL, ta.slice(i, i + n).join('')); i += n; }
    else { pushOp(ops, INS, tb.slice(j, j + n).join('')); j += n; }
  }
  ops = normalize(ops);
  ops = cleanupSemantic(ops);
  ops = refine(ops);
  ops = alignLines(ops);
  ops = slideSpaces(ops);
  return ops;
}

function pushOp(ops, op, text) {
  if (!text) return;
  const last = ops[ops.length - 1];
  if (last && last.op === op) last.text += text;
  else ops.push({ op, text });
}

// Merge adjacent ops and order each change region as DEL followed by INS.
function normalize(ops) {
  const out = [];
  let del = '', ins = '';
  const flush = () => {
    pushOp(out, DEL, del);
    pushOp(out, INS, ins);
    del = ins = '';
  };
  for (const o of ops) {
    if (o.op === DEL) del += o.text;
    else if (o.op === INS) ins += o.text;
    else { flush(); pushOp(out, EQ, o.text); }
  }
  flush();
  return out;
}

function regionSize(ops, i, dir) {
  let del = 0, ins = 0;
  for (let k = i + dir; k >= 0 && k < ops.length && ops[k].op !== EQ; k += dir) {
    if (ops[k].op === DEL) del += ops[k].text.length;
    else ins += ops[k].text.length;
  }
  return Math.max(del, ins);
}

// Fold short equalities that sit between two changes into the changes, so
// "the big dog" -> "a small cat" reads as one replacement instead of
// alternating fragments. Equalities spanning a line break are never folded.
function cleanupSemantic(ops) {
  for (let changed = true; changed; ) {
    changed = false;
    for (let i = 1; i < ops.length - 1; i++) {
      const o = ops[i];
      if (o.op !== EQ || o.text.includes('\n')) continue;
      const left = regionSize(ops, i, -1), right = regionSize(ops, i, 1);
      if (left && right && o.text.length <= left && o.text.length <= right) {
        ops.splice(i, 1, { op: DEL, text: o.text }, { op: INS, text: o.text });
        ops = normalize(ops);
        changed = true;
        break;
      }
    }
  }
  return ops;
}

function commonPrefix(a, b) {
  const n = Math.min(a.length, b.length);
  let i = 0;
  while (i < n && a[i] === b[i]) i++;
  if (i > 0 && isHighSurrogate(a.charCodeAt(i - 1))) i--;
  return i;
}

function commonSuffix(a, b) {
  const n = Math.min(a.length, b.length);
  let i = 0;
  while (i < n && a[a.length - 1 - i] === b[b.length - 1 - i]) i++;
  if (i > 0 && isLowSurrogate(a.charCodeAt(a.length - i))) i--;
  return i;
}

const isHighSurrogate = (c) => c >= 0xd800 && c <= 0xdbff;
const isLowSurrogate = (c) => c >= 0xdc00 && c <= 0xdfff;

// When a replacement is really a pure insertion or deletion at the character
// level ("plan" -> "plans", "colour" -> "color"), show just that.
function refine(ops) {
  const out = [];
  for (let i = 0; i < ops.length; i++) {
    const o = ops[i], next = ops[i + 1];
    if (o.op === DEL && next && next.op === INS) {
      const d = o.text, s = next.text;
      const p = commonPrefix(d, s);
      const q = commonSuffix(d.slice(p), s.slice(p));
      if (p + q === d.length || p + q === s.length) {
        pushOp(out, EQ, d.slice(0, p));
        pushOp(out, DEL, d.slice(p, d.length - q));
        pushOp(out, INS, s.slice(p, s.length - q));
        pushOp(out, EQ, d.slice(d.length - q));
        i++;
        continue;
      }
    }
    pushOp(out, o.op, o.text);
  }
  return out;
}

// Slide pure insertions/deletions that span line breaks so they cover whole
// lines ("B\n" at a line start rather than "\nB" at a line end) when possible.
const SLIDE_WINDOW = 512;

function alignLines(ops) {
  for (let i = 0; i < ops.length; i++) {
    const o = ops[i];
    if (o.op === EQ || !o.text.includes('\n')) continue;
    const prev = ops[i - 1], next = ops[i + 1];
    if ((prev && prev.op !== EQ) || (next && next.op !== EQ)) continue;
    const before = prev ? prev.text : '', after = next ? next.text : '';
    const headLen = Math.max(0, before.length - SLIDE_WINDOW);
    const head = before.slice(0, headLen), tail = after.slice(SLIDE_WINDOW);
    const full = before.slice(headLen) + o.text + after.slice(0, SLIDE_WINDOW);
    const len = o.text.length;
    const lineStartAtWindowEdge = headLen === 0 || before[headLen - 1] === '\n';
    const atEnd = tail.length === 0 || tail[0] === '\n';
    let s = before.length - headLen;
    while (s > 0 && full[s - 1] === full[s + len - 1]) s--;
    const score = (s) => {
      const startOk = s === 0 ? lineStartAtWindowEdge : full[s - 1] === '\n';
      if (startOk && full[s + len - 1] === '\n') return 2;
      const endOk = s + len === full.length ? atEnd : full[s + len] === '\n';
      if (full[s] === '\n' && endOk) return 1;
      return 0;
    };
    let best = s, bestScore = score(s);
    while (s + len < full.length && full[s] === full[s + len]) {
      s++;
      const sc = score(s);
      if (sc > bestScore) { best = s; bestScore = sc; }
    }
    const e1 = head + full.slice(0, best);
    const x = full.slice(best, best + len);
    const e2 = full.slice(best + len) + tail;
    const repl = [];
    if (e1) repl.push({ op: EQ, text: e1 });
    repl.push({ op: o.op, text: x });
    if (e2) repl.push({ op: EQ, text: e2 });
    const from = prev ? i - 1 : i;
    const count = 1 + (prev ? 1 : 0) + (next ? 1 : 0);
    ops.splice(from, count, ...repl);
    i = from + (e1 ? 1 : 0);
  }
  return ops;
}

// Prefer " word" over "word " for an inserted or deleted word, so the change
// reads the way it was typed.
function slideSpaces(ops) {
  for (let i = 1; i < ops.length - 1; i++) {
    const prev = ops[i - 1], o = ops[i], next = ops[i + 1];
    if (o.op === EQ || prev.op !== EQ || next.op !== EQ) continue;
    while (/[^\S\n]$/.test(o.text) && prev.text.length > 1 && prev.text.endsWith(o.text[o.text.length - 1])) {
      const c = o.text[o.text.length - 1];
      prev.text = prev.text.slice(0, -1);
      o.text = c + o.text.slice(0, -1);
      next.text = c + next.text;
    }
  }
  return ops;
}

// ---------------------------------------------------------------------------
// Line-based unified diff (for the CLI report).

export function splitLinesKeepEnds(s) {
  return s.match(/[^\n]*\n|[^\n]+$/g) || [];
}

export function unifiedDiff(a, b, { fromFile = 'original', toFile = 'edited', context = 3 } = {}) {
  if (a === b) return '';
  const la = splitLinesKeepEnds(a), lb = splitLinesKeepEnds(b);
  const id = interner();
  const runs = diffCore(la.map(id), lb.map(id));
  const entries = [];
  let i = 0, j = 0;
  for (const [op, n] of runs) {
    for (let k = 0; k < n; k++) {
      if (op === EQ) entries.push({ op, text: la[i], ai: i++, bi: j++ });
      else if (op === DEL) entries.push({ op, text: la[i], ai: i++, bi: j });
      else entries.push({ op, text: lb[j], ai: i, bi: j++ });
    }
  }
  const out = [`--- ${fromFile}`, `+++ ${toFile}`];
  let k = 0;
  while (k < entries.length) {
    while (k < entries.length && entries[k].op === EQ) k++;
    if (k >= entries.length) break;
    const start = Math.max(0, k - context);
    let end = k;
    // Extend the hunk while the next change is within 2*context lines.
    for (;;) {
      while (end < entries.length && entries[end].op !== EQ) end++;
      let eqRun = 0;
      while (end + eqRun < entries.length && entries[end + eqRun].op === EQ) eqRun++;
      if (end + eqRun < entries.length && eqRun <= 2 * context) end += eqRun;
      else { end = Math.min(entries.length, end + context); break; }
    }
    const hunk = entries.slice(start, end);
    const aCount = hunk.filter((e) => e.op !== INS).length;
    const bCount = hunk.filter((e) => e.op !== DEL).length;
    const aStart = hunk[0].ai, bStart = hunk[0].bi;
    out.push(`@@ -${aCount ? aStart + 1 : aStart},${aCount} +${bCount ? bStart + 1 : bStart},${bCount} @@`);
    for (const e of hunk) {
      const sign = e.op === EQ ? ' ' : e.op === DEL ? '-' : '+';
      if (e.text.endsWith('\n')) out.push(sign + e.text.slice(0, -1));
      else out.push(sign + e.text, '\\ No newline at end of file');
    }
    k = end;
  }
  return out.join('\n') + '\n';
}
