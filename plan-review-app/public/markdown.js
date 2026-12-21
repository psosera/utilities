// A small, line-oriented Markdown analyser used to style the editable source.
//
// It never transforms text: it only reports, per line, what kind of block the
// line belongs to and which character ranges are syntax markers or styled
// spans. The editor uses this to render "live preview" Markdown where markers
// are hidden except on the line being edited.

const FENCE_RE = /^( {0,3})(`{3,}|~{3,})(.*)$/;
const HEADING_RE = /^ {0,3}(#{1,6})(?:[ \t]+|$)/;
const HR_RE = /^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/;
const QUOTE_RE = /^(?: {0,3}>[ \t]?)+/;
const LIST_RE = /^([ \t]*)([-*+]|\d{1,9}[.)])([ \t]+|$)/;
const TASK_RE = /^\[([ xX])\](?:[ \t]+|$)/;
const TABLE_SEP_RE = /^[ \t]*\|?[ \t]*:?-+:?[ \t]*(?:\|[ \t]*:?-+:?[ \t]*)*\|?[ \t]*$/;

function indentWidth(ws) {
  let w = 0;
  for (const ch of ws) w = ch === '\t' ? w + 4 - (w % 4) : w + 1;
  return w;
}

export function isTableSep(line) {
  return line.includes('|') && line.includes('-') && TABLE_SEP_RE.test(line);
}

/**
 * Analyse an array of source lines. Returns one info object per line:
 *   kind:  'blank' | 'p' | 'h' | 'hr' | 'quote' | 'li' | 'fence' | 'code' | 'meta' | 'tr' | 'tsep'
 *   cls:   extra CSS classes for the line element
 *   lvl:   nesting level for list items / list continuations
 *   marks: [{s, e, c}] line-relative ranges with CSS classes
 *   cells: [{s, e}] cell ranges for table rows
 *   table: id shared by the rows of one table
 */
export function analyze(lines) {
  const out = new Array(lines.length);
  let fence = null;
  let listStack = [];
  let tableId = 0;
  let inTable = false;

  // YAML front matter.
  let i = 0;
  if (lines[0] === '---') {
    const end = lines.findIndex((l, k) => k > 0 && (l === '---' || l === '...'));
    if (end > 0) {
      for (; i <= end; i++) out[i] = { kind: 'meta', cls: 'code meta', marks: [], nospell: true };
    }
  }

  for (; i < lines.length; i++) {
    const line = lines[i];
    const marks = [];

    if (fence) {
      const m = FENCE_RE.exec(line);
      if (m && m[2][0] === fence.ch && m[2].length >= fence.len && !m[3].trim()) {
        out[i] = { kind: 'fence', cls: 'code fence close', marks, nospell: true };
        fence = null;
      } else {
        out[i] = { kind: 'code', cls: 'code', marks, nospell: true };
      }
      continue;
    }

    if (!line.trim()) {
      inTable = false;
      out[i] = { kind: 'blank', cls: 'blank', marks };
      continue;
    }

    // Tables: a header row followed by a separator row.
    if (!inTable && line.includes('|') && i + 1 < lines.length && isTableSep(lines[i + 1])) {
      inTable = true;
      tableId++;
      listStack = [];
      out[i] = tableRow(line, tableId, true);
      continue;
    }
    if (inTable) {
      if (line.includes('|')) {
        out[i] = isTableSep(line) && out[i - 1]?.head
          ? { kind: 'tsep', cls: 'tsep', table: tableId, marks: [{ s: 0, e: line.length, c: 'mk' }], nospell: true }
          : tableRow(line, tableId, false);
        continue;
      }
      inTable = false;
    }

    let m = FENCE_RE.exec(line);
    if (m && !(m[2][0] === '`' && m[3].includes('`'))) {
      fence = { ch: m[2][0], len: m[2].length };
      listStack = [];
      out[i] = { kind: 'fence', cls: 'code fence open', marks, nospell: true };
      continue;
    }

    if ((m = HEADING_RE.exec(line))) {
      listStack = [];
      const level = m[1].length;
      marks.push({ s: 0, e: m[0].length, c: 'mk' });
      // Optional closing hashes: "## Title ##"
      const close = / +#+[ \t]*$/.exec(line);
      const end = close && close.index >= m[0].length ? close.index : line.length;
      if (end < line.length) marks.push({ s: end, e: line.length, c: 'mk' });
      inline(line, m[0].length, end, marks);
      out[i] = { kind: 'h', cls: 'h h' + level, level, marks };
      continue;
    }

    if (HR_RE.test(line)) {
      listStack = [];
      out[i] = { kind: 'hr', cls: 'hr', marks: [{ s: 0, e: line.length, c: 'mk' }], nospell: true };
      continue;
    }

    if ((m = QUOTE_RE.exec(line))) {
      listStack = [];
      marks.push({ s: 0, e: m[0].length, c: 'mk' });
      inline(line, m[0].length, line.length, marks);
      out[i] = { kind: 'quote', cls: 'quote', marks };
      continue;
    }

    if ((m = LIST_RE.exec(line))) {
      const ws = m[1], w = indentWidth(ws);
      const markerEnd = ws.length + m[2].length + m[3].length;
      while (listStack.length && w < listStack[listStack.length - 1]) listStack.pop();
      const lvl = listStack.length;
      listStack.push(w + m[2].length + Math.max(1, m[3].length));
      const ordered = /\d/.test(m[2]);
      let cls = 'li ' + (ordered ? 'ol' : 'ul b' + (lvl % 3));
      if (ws) marks.push({ s: 0, e: ws.length, c: 'ind' });
      marks.push({ s: ws.length, e: markerEnd, c: 'mk-li' });
      let contentStart = markerEnd;
      const t = TASK_RE.exec(line.slice(markerEnd));
      if (t && !ordered) {
        cls += t[1] === ' ' ? ' task' : ' task done';
        contentStart = markerEnd + t[0].length;
        marks.push({ s: markerEnd, e: contentStart, c: 'mk-task' });
      }
      inline(line, contentStart, line.length, marks);
      out[i] = { kind: 'li', cls, lvl, marks, taskAt: t && !ordered ? markerEnd : -1 };
      continue;
    }

    // Paragraph text. Indented text below a list item continues that item.
    const ws = /^[ \t]*/.exec(line)[0];
    const w = indentWidth(ws);
    while (listStack.length && w < listStack[listStack.length - 1]) listStack.pop();
    if (listStack.length && w > 0) {
      marks.push({ s: 0, e: ws.length, c: 'ind' });
      inline(line, ws.length, line.length, marks);
      out[i] = { kind: 'p', cls: 'licont', lvl: listStack.length, marks };
    } else {
      listStack = [];
      inline(line, 0, line.length, marks);
      out[i] = { kind: 'p', cls: '', marks };
    }
  }

  // Mark the last row of each table and code block for styling.
  for (let k = 0; k < out.length; k++) {
    const o = out[k], next = out[k + 1];
    if ((o.kind === 'tr' || o.kind === 'tsep') && !(next && next.table === o.table)) o.cls += ' last';
  }
  return out;
}

function tableRow(line, table, head) {
  const marks = [];
  const pipes = [];
  let code = false;
  for (let k = 0; k < line.length; k++) {
    const ch = line[k];
    if (ch === '\\') { k++; continue; }
    if (ch === '`') code = !code;
    else if (ch === '|' && !code) pipes.push(k);
  }
  const cells = [];
  let start = 0;
  const firstNonSpace = line.search(/\S/);
  if (pipes[0] === firstNonSpace) {
    marks.push({ s: 0, e: pipes[0] + 1, c: 'mk pipe' });
    start = pipes.shift() + 1;
  }
  for (const p of pipes) {
    cells.push({ s: start, e: p });
    marks.push({ s: p, e: p + 1, c: 'mk pipe' });
    start = p + 1;
  }
  if (line.slice(start).trim()) cells.push({ s: start, e: line.length });
  else if (start < line.length) marks.push({ s: start, e: line.length, c: 'mk pipe' });
  for (const c of cells) inline(line, c.s, c.e, marks);
  return { kind: 'tr', cls: head ? 'tr head' : 'tr', table, head, marks, cells };
}

/** Add inline marks for text[from, to) to `marks` (offsets relative to text). */
export function inline(text, from, to, marks) {
  const s = text.slice(from, to);
  if (!s) return;
  const taken = new Uint8Array(s.length);
  const add = (a, b, c) => { if (b > a) marks.push({ s: from + a, e: from + b, c }); };
  const free = (a, b) => { for (let k = a; k < b; k++) if (taken[k]) return false; return true; };
  const take = (a, b) => taken.fill(1, a, b);

  for (const m of s.matchAll(/(?<!`)(`+)(?!`)(.+?)(?<!`)\1(?!`)/g)) {
    const a = m.index, b = a + m[0].length, t = m[1].length;
    if (!free(a, b)) continue;
    add(a, a + t, 'mk'); add(a + t, b - t, 'ic'); add(b - t, b, 'mk');
    take(a, b);
  }
  for (const m of s.matchAll(/\\[!-/:-@[-`{-~]/g)) {
    if (!free(m.index, m.index + 2)) continue;
    add(m.index, m.index + 1, 'mk');
    take(m.index, m.index + 2);
  }
  const linkRe = /(!?\[)([^\]\n]*)(\]\((?:[^()\s]|\([^()\s]*\))*(?:\s+(?:"[^"]*"|'[^']*'))?\))/g;
  for (const m of s.matchAll(linkRe)) {
    const a = m.index, b = a + m[0].length;
    if (!free(a, b)) continue;
    const textStart = a + m[1].length, textEnd = textStart + m[2].length;
    add(a, textStart, 'mk');
    add(textStart, textEnd, m[1] === '![' ? 'a img' : 'a');
    add(textEnd, b, 'mk url');
    take(a, textStart);
    take(textEnd, b);
  }
  for (const m of s.matchAll(/<(https?:\/\/[^>\s]+|[^@>\s]+@[^>\s]+)>/g)) {
    const a = m.index, b = a + m[0].length;
    if (!free(a, b)) continue;
    add(a, a + 1, 'mk'); add(a + 1, b - 1, 'a'); add(b - 1, b, 'mk');
    take(a, b);
  }
  for (const m of s.matchAll(/\bhttps?:\/\/[^\s<>()]*[^\s<>().,;:!?'"*_~]/g)) {
    const a = m.index, b = a + m[0].length;
    if (!free(a, b)) continue;
    add(a, b, 'a');
    take(a, b);
  }

  const emphasis = [
    [/(?<!\*)\*\*(?![\s*])(.+?)(?<![\s*])\*\*(?!\*)/g, 2, 'b'],
    [/(?<![\w_])__(?![\s_])(.+?)(?<![\s_])__(?![\w_])/g, 2, 'b'],
    [/(?<!~)~~(?![\s~])(.+?)(?<![\s~])~~(?!~)/g, 2, 's'],
    [/(?<!\*)\*(?![\s*])(.+?)(?<![\s*])\*(?!\*)/g, 1, 'i'],
    [/(?<![\w_])_(?![\s_])(.+?)(?<![\s_])_(?![\w_])/g, 1, 'i'],
  ];
  for (const [re, n, c] of emphasis) {
    for (const m of s.matchAll(re)) {
      const a = m.index, b = a + m[0].length;
      if (!free(a, a + n) || !free(b - n, b)) continue;
      add(a, a + n, 'mk'); add(a + n, b - n, c); add(b - n, b, 'mk');
      take(a, a + n);
      take(b - n, b);
    }
  }
}

/** Parse a list item's prefix ("  - [ ] "), or return null if the line is not a list item. */
export function listPrefix(line) {
  const m = LIST_RE.exec(line);
  if (!m || HR_RE.test(line)) return null;
  const ws = m[1];
  const ordered = /\d/.test(m[2]);
  const markerEnd = ws.length + m[2].length + m[3].length;
  const t = ordered ? null : TASK_RE.exec(line.slice(markerEnd));
  return {
    ws,
    indent: indentWidth(ws),
    marker: m[2],
    ordered,
    markerEnd,
    task: t ? t[1] : null,
    contentStart: markerEnd + (t ? t[0].length : 0),
  };
}
