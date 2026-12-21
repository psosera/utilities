// The editor: a contenteditable view over a plain Markdown string.
//
// The model is `editor.text`. The DOM is a pure function of the model, the
// original text (for tracked changes) and the comment anchors, so every edit
// is intercepted (beforeinput/keydown), applied to the string, and the view is
// re-rendered. Only IME composition is allowed to touch the DOM directly; it is
// read back into the model once composition ends.

import { diffText, DEL, EQ } from './diff.js';
import { analyze, listPrefix } from './markdown.js';

const ESC = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' };
const esc = (s) => s.replace(/[&<>"]/g, (c) => ESC[c]);
const WORD_CH = /[\p{L}\p{N}_]/u;

function textNodes(el, out = []) {
  for (let c = el.firstChild; c; c = c.nextSibling) {
    if (c.nodeType === 3) out.push(c);
    else if (c.nodeType === 1 && !c.classList.contains('del')) textNodes(c, out);
  }
  return out;
}

const lineText = (el) => textNodes(el).map((n) => n.data).join('');

// Length of the line's model text between its start and a DOM point.
function lineOffset(line, node, off) {
  const r = document.createRange();
  r.setStart(line, 0);
  r.setEnd(node, off);
  const frag = r.cloneContents();
  for (const d of frag.querySelectorAll('.del')) d.remove();
  return frag.textContent.length;
}

// How a comment anchor [cs, ce) moves when [s, e) is replaced by n chars.
export function mapRange(cs, ce, s, e, n) {
  const d = n - (e - s);
  if (e <= cs) return [cs + d, ce + d]; // before the anchor, or inserted at its start
  if (ce <= s) return [cs, ce]; // after the anchor, or inserted at its end
  if (s <= cs && ce <= e) return [s, s + n];
  if (cs <= s && e <= ce) return [cs, ce + d];
  if (s < cs) return [s + n, ce + d];
  return [cs, s];
}

function graphemes(str) {
  if (typeof Intl !== 'undefined' && Intl.Segmenter) {
    return [...new Intl.Segmenter(undefined, { granularity: 'grapheme' }).segment(str)].map((g) => g.index);
  }
  return [...str].reduce((acc, ch) => (acc.push(acc.length ? acc[acc.length - 1] + ch.length : 0), acc), []);
}

export class Editor {
  constructor(root, { original, text, scroller, viewport, onChange, onSelect, onChangeClick } = {}) {
    this.root = root;
    this.scroller = scroller || document.scrollingElement;
    // The part of the screen (client coordinates) where the caret is visible.
    this.viewport = viewport || (() => this.scroller.getBoundingClientRect());
    this.original = original;
    this.text = text ?? original;
    this.anchors = new Map(); // comment id -> {start, end}
    this.activeAnchor = null;
    this.onChange = onChange || (() => {});
    this.onSelect = onSelect || (() => {});
    this.onChangeClick = onChangeClick || (() => {});
    this.undoStack = [];
    this.redoStack = [];
    this.prevUnits = [];
    this.lineEls = [];
    this.lineStarts = [];
    this.lines = [];
    this.info = [];
    this.hunks = [];
    this.activeEls = [];
    this.lastSel = [0, 0];
    this.mouseDown = false;
    this.composing = false;
    this.domDirty = false;
    this.readOnly = false;

    root.contentEditable = 'true';
    root.spellcheck = true;
    root.setAttribute('role', 'textbox');
    root.setAttribute('aria-multiline', 'true');
    root.addEventListener('beforeinput', (e) => this.onBeforeInput(e));
    root.addEventListener('input', (e) => this.onInput(e));
    root.addEventListener('keydown', (e) => this.onKeyDown(e));
    root.addEventListener('compositionstart', () => { this.composing = true; this.domDirty = true; });
    root.addEventListener('compositionend', () => {
      this.composing = false;
      setTimeout(() => this.syncFromDom(), 0);
    });
    root.addEventListener('paste', (e) => this.onPaste(e));
    root.addEventListener('copy', (e) => this.onCopy(e, false));
    root.addEventListener('cut', (e) => this.onCopy(e, true));
    root.addEventListener('dragstart', (e) => e.preventDefault());
    root.addEventListener('drop', (e) => e.preventDefault());
    root.addEventListener('mousedown', (e) => this.onMouseDown(e));
    root.addEventListener('touchstart', (e) => {
      const t = e.touches[0];
      this.touch = e.touches.length === 1 ? { x: t.clientX, y: t.clientY, target: e.target, moved: false } : null;
    }, { passive: true });
    root.addEventListener('touchmove', (e) => {
      const t = e.touches[0];
      if (this.touch && Math.hypot(t.clientX - this.touch.x, t.clientY - this.touch.y) > 10) this.touch.moved = true;
    }, { passive: true });
    root.addEventListener('touchend', (e) => this.onTouchEnd(e));
    root.addEventListener('click', (e) => this.onClick(e));
    window.addEventListener('mouseup', () => {
      if (!this.mouseDown) return;
      this.mouseDown = false;
      this.onSelectionChange(true);
    });
    document.addEventListener('selectionchange', () => this.onSelectionChange());
    // Track lines the browser edits directly (IME composition, input we may
    // not cancel) so exactly those are rebuilt on the next render.
    this.dirty = new Set();
    this.rootDirty = false;
    this.observer = new MutationObserver((records) => this.noteMutations(records));
    this.observer.observe(root, { childList: true, characterData: true, subtree: true });
    this.render();
  }

  noteMutations(records) {
    for (const r of records) {
      if (r.target === this.root) { this.rootDirty = true; continue; }
      let n = r.target;
      while (n && n.parentNode !== this.root) n = n.parentNode;
      if (n) this.dirty.add(n);
      else this.rootDirty = true;
    }
  }

  get modified() {
    return this.text !== this.original;
  }

  setReadOnly(ro) {
    this.readOnly = ro;
    this.root.contentEditable = ro ? 'false' : 'true';
  }

  // -------------------------------------------------------------------------
  // Rendering

  render(force = false) {
    const text = this.text;
    const lines = text.split('\n');
    const starts = new Array(lines.length);
    for (let i = 0, p = 0; i < lines.length; i++) {
      starts[i] = p;
      p += lines[i].length + 1;
    }
    const info = analyze(lines);
    this.lines = lines;
    this.lineStarts = starts;
    this.info = info;

    // Tracked changes against the original.
    const ops = diffText(this.original, text);
    const hunks = [];
    const ins = [];
    const dels = [];
    let pos = 0, inHunk = false;
    for (const o of ops) {
      if (o.op === EQ) { pos += o.text.length; inHunk = false; continue; }
      if (!inHunk) { hunks.push({ s: pos, e: pos, old: '' }); inHunk = true; }
      const h = hunks.length - 1;
      if (o.op === DEL) {
        hunks[h].old += o.text;
        dels.push({ pos, text: o.text, h });
      } else {
        ins.push({ s: pos, e: pos + o.text.length, h });
        pos += o.text.length;
        hunks[h].e = pos;
      }
    }
    this.hunks = hunks;

    // Bucket decorations by line.
    const n = lines.length;
    const lineIns = Array.from({ length: n }, () => []);
    const lineDel = Array.from({ length: n }, () => []);
    const lineCm = Array.from({ length: n }, () => []);
    const before = Array.from({ length: n }, () => []);
    const after = Array.from({ length: n }, () => []);
    const changed = new Uint8Array(n);
    const spread = (s, e, buckets, item) => {
      for (let i = this.lineIndex(s); i < n && starts[i] <= e; i++) {
        const a = Math.max(0, s - starts[i]), b = Math.min(lines[i].length, e - starts[i]);
        if (b > a || (s === e && a === b)) buckets[i].push({ ...item, s: a, e: b });
        if (buckets === lineIns && b > a) changed[i] = 1;
        if (s === e) break;
      }
    };
    for (const r of ins) spread(r.s, r.e, lineIns, { h: r.h });
    for (const d of dels) {
      const hk = hunks[d.h];
      const insText = text.slice(hk.s, hk.e);
      const atLineStart = d.pos === 0 || text[d.pos - 1] === '\n';
      const li = this.lineIndex(d.pos);
      if (atLineStart && d.text.endsWith('\n') && (hk.s === hk.e || insText.endsWith('\n'))) {
        before[li].push({ text: d.text.slice(0, -1), h: d.h });
      } else if (hk.s === hk.e && d.text.startsWith('\n') && (d.pos === text.length || text[d.pos] === '\n')) {
        after[li].push({ text: d.text.slice(1), h: d.h });
      } else {
        lineDel[li].push({ pos: d.pos - starts[li], text: d.text, h: d.h });
        changed[li] = 1;
      }
    }
    for (const [id, a] of this.anchors) {
      if (a.end > a.start && !a.hidden) spread(a.start, a.end, lineCm, { id, on: id === this.activeAnchor });
    }

    // Build top-level units (one HTML string per child of root).
    const units = [];
    const dlHtml = (items, cls) =>
      items.map((d) => `<div class="dl ${cls}" contenteditable="false" data-h="${d.h}">${
        d.text.split('\n').map((l) => `<div class="dlx">${esc(l) || '&nbsp;'}</div>`).join('')}</div>`).join('');
    for (let i = 0; i < n; i++) {
      const tbl = info[i].table;
      if (tbl) {
        let html = dlHtml(before[i], 'before');
        html += `<div class="tbl">`;
        let k = i;
        for (; k < n && info[k].table === tbl; k++) {
          if (k > i) html += dlHtml(before[k], 'before');
          html += this.lineHtml(k, lineIns[k], lineDel[k], lineCm[k], changed[k]);
          html += dlHtml(after[k], 'after');
        }
        units.push(html + '</div>');
        i = k - 1;
        continue;
      }
      if (before[i].length) units.push(dlHtml(before[i], 'before'));
      units.push(this.lineHtml(i, lineIns[i], lineDel[i], lineCm[i], changed[i]));
      if (after[i].length) units.push(dlHtml(after[i], 'after'));
    }
    this.reconcile(units, force);
  }

  lineHtml(i, ins, dels, cms, changed) {
    const line = this.lines[i];
    const info = this.info[i];
    const L = line.length;
    const marks = info.marks;
    const cells = info.cells || [];
    const bounds = new Set([0, L]);
    for (const m of marks) { bounds.add(m.s); bounds.add(m.e); }
    for (const r of ins) { bounds.add(r.s); bounds.add(r.e); }
    for (const r of cms) { bounds.add(r.s); bounds.add(r.e); }
    for (const d of dels) bounds.add(d.pos);
    for (const c of cells) { bounds.add(c.s); bounds.add(c.e); }
    const pts = [...bounds].sort((a, b) => a - b);

    // A deletion inside hidden syntax (e.g. the space of a toggled "[ ]")
    // is hidden along with it until the line is being edited.
    const hiddenIn = (p) => marks.map((m) => m.c.split(' ')[0])
      .find((c, k) => marks[k].s < p && p < marks[k].e && (c === 'mk' || c === 'mk-task' || c === 'ind'));
    const widgets = (p) => {
      const hide = hiddenIn(p);
      return dels.filter((d) => d.pos === p)
        .map((d) => `<span class="del${hide ? ' ' + hide : ''}" contenteditable="false" data-h="${d.h}">${esc(d.text)}</span>`).join('');
    };
    let html = '';
    let openCell = null;
    for (let k = 0; k < pts.length; k++) {
      const a = pts[k];
      let wDone = false;
      if (openCell && openCell.e === a) {
        html += widgets(a) + '</span>';
        openCell = null;
        wDone = true;
      }
      for (const c of cells) {
        if (c.s !== a) continue;
        if (c.e === a) html += '<span class="td"></span>';
        else { html += '<span class="td">'; openCell = c; }
      }
      if (!wDone) html += widgets(a);
      const b = pts[k + 1];
      if (b === undefined) break;
      const cls = [];
      let h = -1;
      for (const m of marks) if (m.s <= a && m.e >= b) cls.push(m.c);
      for (const r of ins) if (r.s <= a && r.e >= b) { cls.push('ins'); h = r.h; }
      let on = false, cm = false;
      for (const r of cms) if (r.s <= a && r.e >= b) { cm = true; on ||= r.on; }
      if (cm) cls.push(on ? 'cm on' : 'cm');
      const t = esc(line.slice(a, b));
      html += cls.length ? `<span class="${cls.join(' ')}"${h >= 0 ? ` data-h="${h}"` : ''}>${t}</span>` : t;
    }
    if (openCell) html += '</span>';
    if (!L) html += '<br>';
    const style = info.lvl ? ` style="--lvl:${info.lvl}"` : '';
    const spell = info.nospell ? ' spellcheck="false"' : '';
    return `<div class="ln ${info.cls}${changed ? ' chg' : ''}"${style}${spell}>${html}</div>`;
  }

  reconcile(units, force) {
    const root = this.root;
    this.noteMutations(this.observer.takeRecords());
    const prev = this.prevUnits.slice();
    let consistent = !force && !this.rootDirty && root.children.length === prev.length && root.childNodes.length === prev.length;
    if (consistent) {
      for (const el of this.dirty) {
        const k = Array.prototype.indexOf.call(root.children, el);
        if (k < 0) consistent = false;
        else prev[k] = null; // never reuse a line the browser touched
      }
    }
    if (!consistent) {
      root.innerHTML = units.join('');
    } else {
      const max = Math.min(prev.length, units.length);
      let p = 0;
      while (p < max && prev[p] === units[p]) p++;
      let q = 0;
      while (q < max - p && prev[prev.length - 1 - q] === units[units.length - 1 - q]) q++;
      for (let k = prev.length - q - 1; k >= p; k--) root.children[k].remove();
      const tpl = document.createElement('template');
      tpl.innerHTML = units.slice(p, units.length - q).join('');
      root.insertBefore(tpl.content, root.children[p] || null);
    }
    this.observer.takeRecords(); // our own changes
    this.dirty.clear();
    this.rootDirty = false;
    this.prevUnits = units;
    this.lineEls = [...root.querySelectorAll('.ln')];
    this.lineEls.forEach((el, i) => { el._i = i; });
    this.activeEls = this.activeEls.filter((el) => el.isConnected);
    this.domDirty = false;
    if (this.lineEls.length !== this.lines.length && !force) this.reconcile(units, true);
  }

  // -------------------------------------------------------------------------
  // Mapping between model offsets and DOM positions

  lineIndex(pos) {
    const s = this.lineStarts;
    let lo = 0, hi = s.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (s[mid] <= pos) lo = mid;
      else hi = mid - 1;
    }
    return lo;
  }

  lineEnd(i) {
    return this.lineStarts[i] + this.lines[i].length;
  }

  firstLineFrom(node) {
    for (const el of this.lineEls) {
      if (node === el || node.contains(el) || node.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING) return el;
    }
    return null;
  }

  offsetAt(node, off) {
    if (!this.root.contains(node)) return null;
    let el = node.nodeType === 1 ? node : node.parentNode;
    const dl = el.closest('.dl');
    if (dl) {
      if (dl.classList.contains('after')) {
        const next = this.firstLineFrom(dl);
        const i = next ? next._i - 1 : this.lines.length - 1;
        return this.lineEnd(Math.max(0, i));
      }
      const next = this.firstLineFrom(dl);
      return next ? this.lineStarts[next._i] : this.text.length;
    }
    const w = el.closest('.del');
    if (w) {
      node = w.parentNode;
      off = Array.prototype.indexOf.call(node.childNodes, w);
      el = node;
    }
    const ln = el.closest('.ln');
    if (!ln || !this.root.contains(ln)) {
      const child = node.childNodes[off];
      const next = child ? this.firstLineFrom(child) : null;
      if (next) return this.lineStarts[next._i];
      return this.text.length;
    }
    if (ln._i === undefined) return null;
    return this.lineStarts[ln._i] + Math.min(lineOffset(ln, node, off), this.lines[ln._i].length);
  }

  pointAt(pos) {
    pos = Math.max(0, Math.min(pos, this.text.length));
    const i = this.lineIndex(pos);
    const el = this.lineEls[i];
    let rem = pos - this.lineStarts[i];
    const nodes = textNodes(el);
    for (let k = 0; k < nodes.length; k++) {
      const len = nodes[k].length;
      if (rem < len || (rem === len && k === nodes.length - 1)) {
        if (!nodes[k].parentNode.classList?.contains('ind')) return [nodes[k], rem];
        const vis = nodes.slice(k + 1).find((t) => !t.parentNode.classList?.contains('ind'));
        return vis ? [vis, 0] : [nodes[k], rem];
      }
      rem -= len;
    }
    return [el, 0];
  }

  getSelection() {
    const s = window.getSelection();
    if (!s || !s.rangeCount || !this.root.contains(s.anchorNode) || !this.root.contains(s.focusNode)) return null;
    const a = this.offsetAt(s.anchorNode, s.anchorOffset);
    const f = this.offsetAt(s.focusNode, s.focusOffset);
    if (a === null || f === null) return null;
    return { start: Math.min(a, f), end: Math.max(a, f), anchor: a, focus: f };
  }

  currentSel() {
    const s = this.getSelection();
    return s ? [s.start, s.end] : this.lastSel;
  }

  setSelection(a, b = a, { scroll = true } = {}) {
    const [an, ao] = this.pointAt(a);
    const [fn, fo] = this.pointAt(b);
    if (document.activeElement !== this.root) this.root.focus({ preventScroll: true });
    window.getSelection().setBaseAndExtent(an, ao, fn, fo);
    this.lastSel = [Math.min(a, b), Math.max(a, b)];
    this.updateActive();
    if (scroll) this.scrollIntoView(b);
  }

  rectAt(pos) {
    const [node, off] = this.pointAt(pos);
    const r = document.createRange();
    r.setStart(node, off);
    r.collapse(true);
    const rect = r.getClientRects()[0];
    if (rect && rect.height) return rect;
    return this.lineEls[this.lineIndex(pos)].getBoundingClientRect();
  }

  scrollIntoView(pos) {
    const rect = this.rectAt(pos);
    const sc = this.scroller;
    const box = this.viewport();
    const margin = Math.min(48, (box.bottom - box.top) / 4);
    if (rect.bottom > box.bottom - margin) sc.scrollTop += rect.bottom - box.bottom + margin;
    else if (rect.top < box.top + margin) sc.scrollTop -= box.top + margin - rect.top;
  }

  // Reveal Markdown syntax on the line (or table) holding the caret.
  updateActive() {
    if (this.mouseDown) return;
    const sel = this.getSelection();
    if (sel && sel.start !== sel.end) return;
    let els = [];
    if (sel && !this.readOnly) {
      const el = this.lineEls[this.lineIndex(sel.start)];
      const tbl = el?.closest('.tbl');
      els = tbl ? [tbl, ...tbl.querySelectorAll('.ln')] : el ? [el] : [];
    }
    for (const el of this.activeEls) if (!els.includes(el)) el.classList.remove('act');
    for (const el of els) el.classList.add('act');
    this.activeEls = els;
  }

  onSelectionChange(clicked = false) {
    if (this.mouseDown) return;
    const sel = this.getSelection();
    if (sel) this.lastSel = [sel.start, sel.end];
    this.updateActive();
    // Re-rendering restores the selection, which fires selectionchange
    // without the caret moving. Only report real moves and clicks.
    const key = sel ? `${sel.anchor}:${sel.focus}` : '';
    if (!clicked && key === this.selKey) return;
    this.selKey = key;
    this.onSelect(sel);
  }

  // -------------------------------------------------------------------------
  // Editing

  /**
   * Apply changes [{s, e, t}] (offsets in the current text, non-overlapping)
   * as one undoable step. `sel` is the selection to set afterwards.
   */
  edit(changes, { kind = 'edit', sel } = {}) {
    if (this.readOnly) return;
    changes = changes.filter((c) => this.text.slice(c.s, c.e) !== c.t).sort((x, y) => y.s - x.s);
    if (!changes.length) {
      if (sel) this.setSelection(sel[0], sel[1]);
      return;
    }
    const selBefore = this.currentSel();
    const anchorsBefore = this.snapshotAnchors();
    const applied = [];
    let text = this.text;
    for (const c of changes) {
      applied.push({ s: c.s, removed: text.slice(c.s, c.e), inserted: c.t });
      text = text.slice(0, c.s) + c.t + text.slice(c.e);
      this.transformAnchors(c.s, c.e, c.t.length);
    }
    this.text = text;
    const last = changes[changes.length - 1];
    sel ||= [last.s + last.t.length, last.s + last.t.length];
    this.record({ applied, selBefore, selAfter: sel, anchorsBefore, anchorsAfter: this.snapshotAnchors(), kind, time: Date.now() });
    this.commit(sel);
  }

  commit(sel) {
    this.render();
    // Only place the caret when the editor has focus: focusing it on a touch
    // device would pop up the keyboard (e.g. after toggling a checkbox).
    if (document.activeElement === this.root) this.setSelection(sel[0], sel[1]);
    else this.lastSel = [Math.min(sel[0], sel[1]), Math.max(sel[0], sel[1])];
    this.onChange();
  }

  record(entry) {
    this.redoStack = [];
    const last = this.undoStack[this.undoStack.length - 1];
    if (last && last.kind === entry.kind && entry.time - last.time < 1500
        && last.applied.length === 1 && entry.applied.length === 1) {
      const a = last.applied[0], b = entry.applied[0];
      let merged = false;
      if (entry.kind === 'type' && !b.removed && b.s === a.s + a.inserted.length) {
        a.inserted += b.inserted;
        merged = true;
      } else if (entry.kind === 'back' && !a.inserted && !b.inserted && b.s + b.removed.length === a.s) {
        a.s = b.s;
        a.removed = b.removed + a.removed;
        merged = true;
      } else if (entry.kind === 'fwd' && !a.inserted && !b.inserted && b.s === a.s) {
        a.removed += b.removed;
        merged = true;
      }
      if (merged) {
        last.selAfter = entry.selAfter;
        last.anchorsAfter = entry.anchorsAfter;
        last.time = entry.time;
        return;
      }
    }
    this.undoStack.push(entry);
    if (this.undoStack.length > 1000) this.undoStack.shift();
  }

  undo() {
    const entry = this.undoStack.pop();
    if (!entry || this.readOnly) return;
    let text = this.text;
    for (let k = entry.applied.length - 1; k >= 0; k--) {
      const c = entry.applied[k];
      text = text.slice(0, c.s) + c.removed + text.slice(c.s + c.inserted.length);
      this.transformAnchors(c.s, c.s + c.inserted.length, c.removed.length);
    }
    this.text = text;
    this.restoreAnchors(entry.anchorsBefore);
    this.redoStack.push(entry);
    this.commit(entry.selBefore);
  }

  redo() {
    const entry = this.redoStack.pop();
    if (!entry || this.readOnly) return;
    let text = this.text;
    for (const c of entry.applied) {
      text = text.slice(0, c.s) + c.inserted + text.slice(c.s + c.removed.length);
      this.transformAnchors(c.s, c.s + c.removed.length, c.inserted.length);
    }
    this.text = text;
    this.restoreAnchors(entry.anchorsAfter);
    this.undoStack.push(entry);
    entry.time = 0; // never merge into a redone step
    this.commit(entry.selAfter);
  }

  // -------------------------------------------------------------------------
  // Comment anchors

  transformAnchors(s, e, n) {
    for (const a of this.anchors.values()) [a.start, a.end] = mapRange(a.start, a.end, s, e, n);
  }

  snapshotAnchors() {
    return new Map([...this.anchors].map(([id, a]) => [id, { ...a }]));
  }

  restoreAnchors(snap) {
    for (const [id, a] of snap) {
      const cur = this.anchors.get(id);
      if (cur) [cur.start, cur.end] = [a.start, a.end];
    }
  }

  setAnchor(id, start, end) {
    this.anchors.set(id, { start, end });
    this.rerender();
  }

  // Hidden anchors (resolved comments) still follow edits but aren't highlighted.
  setAnchorHidden(id, hidden) {
    const a = this.anchors.get(id);
    if (!a || !!a.hidden === hidden) return;
    a.hidden = hidden;
    this.rerender();
  }

  removeAnchor(id) {
    this.anchors.delete(id);
    if (this.activeAnchor === id) this.activeAnchor = null;
    this.rerender();
  }

  setActiveAnchor(id) {
    if (this.activeAnchor === id) return;
    this.activeAnchor = id;
    this.rerender();
  }

  // Re-render without a model change, keeping the selection where it was.
  rerender() {
    if (this.composing) return; // rendered when the composition ends
    const sel = this.getSelection();
    this.render();
    if (!sel) return;
    const [an, ao] = this.pointAt(sel.anchor);
    const [fn, fo] = this.pointAt(sel.focus);
    window.getSelection().setBaseAndExtent(an, ao, fn, fo);
    this.updateActive();
  }

  // -------------------------------------------------------------------------
  // Browser events

  onBeforeInput(e) {
    if (this.composing || e.isComposing || /Composition/.test(e.inputType)) return;
    // Some mobile keyboards send input that cannot be cancelled. Let the
    // browser apply it; onInput reads the result back into the model.
    if (!e.cancelable) { this.domDirty = true; return; }
    const t = e.inputType;
    e.preventDefault();
    if (this.readOnly) return;
    const sel = this.getSelection();
    if (!sel) return;
    const target = () => {
      const r = e.getTargetRanges?.()[0];
      if (!r) return null;
      const a = this.offsetAt(r.startContainer, r.startOffset);
      const b = this.offsetAt(r.endContainer, r.endOffset);
      return a === null || b === null ? null : [Math.min(a, b), Math.max(a, b)];
    };
    if (t === 'insertText' || t === 'insertReplacementText') {
      const text = (e.data ?? e.dataTransfer?.getData('text/plain') ?? '').replace(/\r\n?/g, '\n');
      const r = (t === 'insertReplacementText' && target()) || [sel.start, sel.end];
      this.edit([{ s: r[0], e: r[1], t: text }], { kind: 'type' });
    } else if (t === 'insertParagraph' || t === 'insertLineBreak') {
      this.newline(t === 'insertLineBreak');
    } else if (t === 'insertFromPaste' || t === 'insertFromYank' || t === 'insertFromPasteAsQuotation') {
      this.insertText((e.dataTransfer?.getData('text/plain') || '').replace(/\r\n?/g, '\n'));
    } else if (t.startsWith('delete') && t !== 'deleteByDrag') {
      let r = sel.start !== sel.end ? [sel.start, sel.end] : target();
      if (!r || r[0] === r[1]) r = this.fallbackDelete(t, sel.start);
      if (r && r[0] !== r[1]) {
        const kind = t === 'deleteContentBackward' ? 'back' : t === 'deleteContentForward' ? 'fwd' : 'delete';
        this.edit([{ s: r[0], e: r[1], t: '' }], { kind, sel: [r[0], r[0]] });
      }
    } else if (t === 'historyUndo') this.undo();
    else if (t === 'historyRedo') this.redo();
    else if (t === 'formatBold') this.toggleWrap('**');
    else if (t === 'formatItalic') this.toggleWrap('*');
    else if (t === 'formatStrikeThrough') this.toggleWrap('~~');
  }

  // Safety net: if the DOM changed in a way we did not intercept, read it back.
  onInput(e) {
    if (this.composing || e.isComposing) return;
    this.domDirty = true;
    this.syncFromDom();
  }

  syncFromDom() {
    if (this.composing || !this.domDirty) return;
    const text = [...this.root.querySelectorAll('.ln')].map(lineText).join('\n');
    const a = this.text, b = text;
    if (a === b) {
      const sel = this.currentSel();
      this.render();
      this.setSelection(sel[0], sel[1], { scroll: false });
      return;
    }
    let p = 0;
    while (p < a.length && p < b.length && a[p] === b[p]) p++;
    let q = 0;
    while (q < a.length - p && q < b.length - p && a[a.length - 1 - q] === b[b.length - 1 - q]) q++;
    const caret = b.length - q;
    this.edit([{ s: p, e: a.length - q, t: b.slice(p, b.length - q) }], { kind: 'type', sel: [caret, caret] });
  }

  fallbackDelete(type, pos) {
    const i = this.lineIndex(pos), ls = this.lineStarts[i], line = this.lines[i], col = pos - ls;
    const back = type.includes('Backward');
    if (/Line/.test(type)) {
      if (back) return col ? [ls, pos] : [Math.max(0, pos - 1), pos];
      return col < line.length ? [pos, ls + line.length] : [pos, Math.min(this.text.length, pos + 1)];
    }
    if (/Word/.test(type)) {
      if (back) {
        if (!col) return [Math.max(0, pos - 1), pos];
        let k = col;
        while (k > 0 && /\s/.test(line[k - 1])) k--;
        const word = k > 0 && WORD_CH.test(line[k - 1]);
        while (k > 0 && !/\s/.test(line[k - 1]) && WORD_CH.test(line[k - 1]) === word) k--;
        return [ls + k, pos];
      }
      if (col === line.length) return [pos, Math.min(this.text.length, pos + 1)];
      let k = col;
      while (k < line.length && /\s/.test(line[k])) k++;
      const word = k < line.length && WORD_CH.test(line[k]);
      while (k < line.length && !/\s/.test(line[k]) && WORD_CH.test(line[k]) === word) k++;
      return [pos, ls + k];
    }
    // Single grapheme (or the line break between lines).
    if (back) {
      if (!col) return [Math.max(0, pos - 1), pos];
      const g = graphemes(line.slice(0, col));
      return [ls + g[g.length - 1], pos];
    }
    if (col === line.length) return [pos, Math.min(this.text.length, pos + 1)];
    const g = graphemes(line.slice(col));
    return [pos, pos + (g[1] ?? line.length - col)];
  }

  onKeyDown(e) {
    if (e.isComposing || e.keyCode === 229) return;
    const mod = e.metaKey || e.ctrlKey;
    const k = e.key.toLowerCase();
    const run = (fn) => { e.preventDefault(); fn(); };
    if (mod && !e.altKey && k === 'z') return run(() => (e.shiftKey ? this.redo() : this.undo()));
    if (e.ctrlKey && !e.metaKey && !e.altKey && k === 'y') return run(() => this.redo());
    if (mod && !e.altKey && !e.shiftKey && k === 'b') return run(() => this.toggleWrap('**'));
    if (mod && !e.altKey && !e.shiftKey && k === 'i') return run(() => this.toggleWrap('*'));
    if (mod && e.shiftKey && k === 'x') return run(() => this.toggleWrap('~~'));
    if (mod && !e.altKey && !e.shiftKey && k === 'e') return run(() => this.toggleWrap('`'));
    if (k === 'tab' && !mod && !e.altKey) return run(() => this.indent(e.shiftKey ? -1 : 1));
    if (k === 'enter' && !mod && !e.altKey) return run(() => this.newline(e.shiftKey));
    if (k === 'backspace' && !mod && !e.altKey && !e.shiftKey && this.backspaceListMarker()) e.preventDefault();
  }

  onPaste(e) {
    e.preventDefault();
    this.insertText((e.clipboardData?.getData('text/plain') || '').replace(/\r\n?/g, '\n'));
  }

  onCopy(e, cut) {
    const sel = this.getSelection();
    if (!sel || sel.start === sel.end) return;
    e.preventDefault();
    e.clipboardData.setData('text/plain', this.text.slice(sel.start, sel.end));
    if (cut) this.edit([{ s: sel.start, e: sel.end, t: '' }], { kind: 'cut' });
  }

  onMouseDown(e) {
    if (e.button !== 0) return;
    const marker = this.taskMarker(e.target);
    if (marker) {
      e.preventDefault();
      this.toggleTask(marker);
      return;
    }
    this.mouseDown = true;
  }

  // Tapping a rendered checkbox toggles it without focusing the editor, so the
  // on-screen keyboard stays closed.
  onTouchEnd(e) {
    const t = this.touch;
    this.touch = null;
    if (!t || t.moved || !e.cancelable) return;
    const marker = this.taskMarker(t.target);
    if (marker) {
      e.preventDefault();
      this.toggleTask(marker);
    }
  }

  taskMarker(target) {
    return this.readOnly ? null : target.closest?.('.ln.task:not(.act) .mk-li') || null;
  }

  toggleTask(marker) {
    const i = marker.closest('.ln')._i;
    const at = this.lineStarts[i] + this.info[i].taskAt + 1;
    this.edit([{ s: at, e: at + 1, t: this.text[at] === ' ' ? 'x' : ' ' }], { sel: this.lastSel });
  }

  onClick(e) {
    const el = e.target.closest?.('[data-h]');
    if (el && this.root.contains(el)) this.onChangeClick(+el.dataset.h, el);
  }

  // -------------------------------------------------------------------------
  // Commands

  insertText(t) {
    const [s, e] = this.currentSel();
    this.edit([{ s, e, t }], { kind: 'paste' });
  }

  newline(soft) {
    const [s, e] = this.currentSel();
    const i = this.lineIndex(s), ls = this.lineStarts[i], line = this.lines[i], info = this.info[i];
    let ins = '\n';
    if (!soft && s === e) {
      const lp = info.kind === 'li' ? listPrefix(line) : null;
      if (lp && s - ls >= lp.contentStart) {
        if (!line.slice(lp.contentStart).trim()) {
          // Enter on an empty item: outdent it, or end the list.
          if (lp.indent > 0) return this.indent(-1);
          return this.edit([{ s: ls, e: ls + line.length, t: '' }], { sel: [ls, ls] });
        }
        const marker = lp.ordered
          ? `${parseInt(lp.marker, 10) + 1}${lp.marker.slice(-1)}`
          : lp.marker;
        ins = `\n${lp.ws}${marker} ${lp.task !== null ? '[ ] ' : ''}`;
      } else if (info.kind === 'quote') {
        const q = /^(?: {0,3}>[ \t]?)+/.exec(line)[0];
        if (!line.slice(q.length).trim()) return this.edit([{ s: ls, e: ls + line.length, t: '' }], { sel: [ls, ls] });
        ins = '\n' + q;
      } else if (info.kind === 'code' || info.cls.includes('licont')) {
        ins = '\n' + /^[ \t]*/.exec(line.slice(0, s - ls))[0];
      }
    }
    this.edit([{ s, e, t: ins }], { kind: 'newline' });
  }

  backspaceListMarker() {
    const [s, e] = this.currentSel();
    if (s !== e) return false;
    const i = this.lineIndex(s), ls = this.lineStarts[i];
    if (this.info[i].kind !== 'li') return false;
    const lp = listPrefix(this.lines[i]);
    if (!lp || s - ls !== lp.contentStart) return false;
    this.edit([{ s: ls + lp.ws.length, e: ls + lp.contentStart, t: '' }], { sel: [ls + lp.ws.length, ls + lp.ws.length] });
    return true;
  }

  selectedLines() {
    const [s, e] = this.currentSel();
    const a = this.lineIndex(s);
    let b = this.lineIndex(e);
    if (b > a && e === this.lineStarts[b]) b--;
    const out = [];
    for (let i = a; i <= b; i++) out.push(i);
    return out;
  }

  // The word around pos. With `code`, an inline code span counts as one word
  // and hyphenated words are kept whole (used to anchor comments).
  wordAt(pos, { code = false } = {}) {
    const i = this.lineIndex(pos), ls = this.lineStarts[i], line = this.lines[i], col = pos - ls;
    if (code) {
      const span = this.info[i].marks.find((m) => m.c === 'ic' && m.s <= col && col <= m.e);
      if (span) return [ls + span.s, ls + span.e];
    }
    const isWord = (k) => WORD_CH.test(line[k] || '') ||
      (code && /['’-]/.test(line[k] || '') && WORD_CH.test(line[k - 1] || '') && WORD_CH.test(line[k + 1] || ''));
    let a = col, b = col;
    while (a > 0 && isWord(a - 1)) a--;
    while (b < line.length && isWord(b)) b++;
    return a < b ? [ls + a, ls + b] : null;
  }

  toggleWrap(m) {
    let [s, e] = this.currentSel();
    if (s === e) {
      const w = this.wordAt(s);
      if (!w) return this.edit([{ s, e, t: m + m }], { sel: [s + m.length, s + m.length] });
      [s, e] = w;
    }
    const t = this.text, n = m.length, ch = m[0];
    const runBefore = (p) => { let k = 0; while (p - k > 0 && t[p - k - 1] === ch) k++; return k; };
    const runAfter = (p) => { let k = 0; while (p + k < t.length && t[p + k] === ch) k++; return k; };
    const has = (rb, ra) => (m === '*' ? (rb === 1 || rb === 3) && (ra === 1 || ra === 3) : rb >= n && ra >= n);
    if (has(runBefore(s), runAfter(e))) {
      return this.edit([{ s: e, e: e + n, t: '' }, { s: s - n, e: s, t: '' }], { sel: [s - n, e - n] });
    }
    const inner = t.slice(s, e);
    if (inner.length > 2 * n && has(runAfter(s), runBefore(e))) {
      return this.edit([{ s: e - n, e, t: '' }, { s, e: s + n, t: '' }], { sel: [s, e - 2 * n] });
    }
    this.edit([{ s: e, e, t: m }, { s, e: s, t: m }], { sel: [s + n, e + n] });
  }

  indent(dir) {
    const [s0, e0] = this.currentSel();
    const i0 = this.lineIndex(s0);
    if (this.info[i0].kind === 'code' && s0 === e0) {
      if (dir > 0) return this.edit([{ s: s0, e: s0, t: '  ' }], { kind: 'type' });
      const ls = this.lineStarts[i0], n = /^ {0,2}/.exec(this.lines[i0])[0].length;
      return this.edit([{ s: ls, e: ls + n, t: '' }], { sel: [Math.max(ls, s0 - n), Math.max(ls, s0 - n)] });
    }
    const changes = [];
    for (const i of this.selectedLines()) {
      const lp = listPrefix(this.lines[i]);
      if (!lp) continue;
      const ls = this.lineStarts[i];
      // Find the previous item with a smaller or equal indent to align with.
      let parent = null, sibling = null;
      for (let k = i - 1; k >= 0; k--) {
        const p = listPrefix(this.lines[k]);
        if (!p) { if (!this.lines[k].trim() || /^\s/.test(this.lines[k])) continue; break; }
        if (!sibling && p.indent <= lp.indent) sibling = p;
        if (p.indent < lp.indent) { parent = p; break; }
      }
      let target;
      if (dir > 0) target = sibling && sibling.indent === lp.indent ? lp.indent + (sibling.markerEnd - sibling.ws.length) : lp.indent + 2;
      else target = parent ? parent.indent : 0;
      if (target === lp.indent) continue;
      changes.push({ s: ls, e: ls + lp.ws.length, t: ' '.repeat(target) });
    }
    if (changes.length) this.edit(changes, { sel: this.mapSel([s0, e0], changes) });
  }

  // Map a selection through a set of changes (given in pre-edit offsets).
  mapSel([a, b], changes) {
    const map = (p) => {
      let d = 0;
      for (const c of changes) {
        if (c.e <= p) d += c.t.length - (c.e - c.s);
        else if (c.s < p) d += Math.min(p - c.s, c.t.length) - (p - c.s);
      }
      return p + d;
    };
    return [map(a), map(b)];
  }

  hunkRange(h) {
    const hk = this.hunks[h];
    return hk ? [hk.s, hk.e] : null;
  }

  revertHunk(h) {
    const hk = this.hunks[h];
    if (hk) this.edit([{ s: hk.s, e: hk.e, t: hk.old }], { sel: [hk.s, hk.s + hk.old.length] });
  }

  revertAll() {
    const [s, e] = this.currentSel();
    const changes = this.hunks.map((hk) => ({ s: hk.s, e: hk.e, t: hk.old }));
    this.edit(changes, { sel: this.mapSel([s, s], changes) });
  }

  setShowChanges(on) {
    this.root.classList.toggle('clean', !on);
  }
}
