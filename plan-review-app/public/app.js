// Page wiring: loads the plan, manages comment threads (a margin rail on wide
// screens, a bottom sheet on phones) and the agent's questions, and sends the
// decision to the CLI.

import { Editor } from './editor.js';
import { inline } from './markdown.js';
import { isAnswered, missingRequired } from './questions.js';

const $ = (id) => document.getElementById(id);
const token = new URLSearchParams(location.search).get('token') || '';
const narrowQuery = matchMedia('(max-width: 720px)');
const rootStyle = document.documentElement.style;

const ICONS = {
  edit: 'M3 17.25V21h3.75L17.81 9.94l-3.75-3.75L3 17.25zM20.71 7.04a.996.996 0 0 0 0-1.41l-2.34-2.34a.996.996 0 0 0-1.41 0l-1.83 1.83 3.75 3.75 1.83-1.83z',
  delete: 'M6 19c0 1.1.9 2 2 2h8c1.1 0 2-.9 2-2V7H6v12zM19 4h-3.5l-1-1h-5l-1 1H5v2h14V4z',
  resolve: 'M9 16.17 4.83 12l-1.42 1.41L9 19 21 7l-1.41-1.41z',
};
const icon = (name) => `<svg viewBox="0 0 24 24"><path d="${ICONS[name]}"/></svg>`;
const esc = (s) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
const idNum = (id) => parseInt(id.slice(1), 10) || 0;

async function api(path, body) {
  const res = await fetch(path, {
    method: body ? 'POST' : 'GET',
    headers: { 'X-Review-Token': token, ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || res.statusText);
  return res.json();
}

let editor;
// {id, quote, status, messages: [{author, round, text, created}], prior (messages
// from earlier rounds), draft (new, unsaved), editing (message index),
// pending (text of the new/edit form), reply (text of the reply box)}
let threads = [];
const cardEls = new Map();
let round = 1;
let nextNum = 1;
let activeId = null;
let narrow = narrowQuery.matches;
let listOpen = false; // phones: the sheet lists every comment
let fabSel = null;
let submitted = false;
let message = '';
// The agent's questions and the reviewer's answers ({id: {value, other}}).
let questions = [];
let answers = {};
let answersTouched = false;
const qEls = new Map();

// ---------------------------------------------------------------- startup

async function init() {
  let doc;
  try {
    doc = await api('api/doc');
  } catch (e) {
    showBanner(`Could not load the plan (${e.message}). Reopen the link printed by plan-review.`);
    return;
  }
  document.title = `${doc.title} – Plan review`;
  $('title').textContent = doc.title;
  $('filename').textContent = doc.path || doc.name;
  round = doc.round || 1;
  nextNum = doc.nextId || 1;

  const draft = doc.draft;
  editor = new Editor($('doc'), {
    original: doc.original,
    text: draft?.text ?? doc.original,
    scroller: $('scroller'),
    viewport: visibleBand,
    onChange,
    onSelect,
    onChangeClick: showChangePop,
  });
  message = draft?.message || '';
  questions = doc.questions || [];
  answers = structuredClone(draft?.answers ?? doc.answers ?? {});
  const prior = new Map((doc.threads || []).map((t) => [t.id, t.messages.length]));
  for (const t of draft?.threads ?? doc.threads ?? []) {
    threads.push({ id: t.id, quote: t.quote, status: t.status, messages: t.messages.map((m) => ({ ...m })), prior: prior.get(t.id) || 0 });
    editor.anchors.set(t.id, { start: t.start, end: t.end, hidden: t.status !== 'open' });
    nextNum = Math.max(nextNum, idNum(t.id) + 1);
  }
  editor.render();
  renderCards();
  renderQuestions();
  updateStats();
  wireUi();
  trackViewport();
  connectEvents();
  document.fonts?.ready.then(layout);
}

function onChange() {
  hideChangePop();
  updateStats();
  scheduleSave();
  layoutSoon();
}

function onSelect(sel) {
  layoutSoon();
  if (!sel) return;
  if (listOpen) {
    listOpen = false;
    updateSheet();
  }
  if (sel.start !== sel.end) return;
  // A caret inside commented text activates that comment (like Docs).
  let best = null;
  for (const t of openThreads()) {
    const a = editor.anchors.get(t.id);
    if (a && a.start <= sel.start && sel.start <= a.end && a.end > a.start) {
      if (!best || a.end - a.start < best.len) best = { id: t.id, len: a.end - a.start };
    }
  }
  if (best) setActive(best.id);
  else if (activeId !== null && !isOpenForm(activeId)) setActive(null);
}

function updateStats() {
  const n = editor.hunks.length;
  const m = openThreads().filter((t) => t.messages.length).length;
  const edits = n ? `${n} edit${n === 1 ? '' : 's'}` : 'No edits';
  $('stats').textContent = m ? `${edits} · ${m} comment${m === 1 ? '' : 's'}` : edits;
  $('comment-count').textContent = m;
  $('comment-count').hidden = !m;
  const left = missingRequired(questions, answers).length;
  $('q-stat').hidden = !questions.length;
  if (questions.length) {
    const done = questions.filter((q) => isAnswered(q, answers[q.id])).length;
    $('q-jump').textContent = left ? `${left} question${left === 1 ? '' : 's'} to answer`
      : done === questions.length ? 'Questions answered' : `${done} of ${questions.length} questions answered`;
    $('q-jump').classList.toggle('todo', left > 0);
  }
  updateAccept(left);
}

// Accept looks disabled while required questions are unanswered; pressing it
// then shows which ones.
let acceptTitle = null;
function updateAccept(left) {
  const b = $('accept');
  acceptTitle ??= b.title;
  b.classList.toggle('blocked', left > 0);
  b.setAttribute('aria-disabled', String(left > 0));
  b.title = left ? `Answer the required question${left === 1 ? '' : 's'} to accept the plan` : acceptTitle;
}

// ----------------------------------------------------------------- threads

const openThreads = () => threads.filter((t) => t.status === 'open');
const findThread = (id) => threads.find((t) => t.id === id);

// Whether the reviewer is typing in one of the thread's forms.
const isOpenForm = (id) => {
  const t = findThread(id);
  return !!t && (t.draft || t.editing != null || !!(t.reply || '').trim());
};

function addComment([s, e] = editor.currentSel()) {
  if (submitted) return;
  if (s === e) {
    const w = editor.wordAt(s, { code: true });
    if (w) [s, e] = w;
    else {
      const i = editor.lineIndex(s);
      if (editor.lines[i].trim()) [s, e] = [editor.lineStarts[i], editor.lineEnd(i)];
    }
  }
  // A selection dragged onto the start of the next line shouldn't include the
  // line break or that line's hidden list, heading or quote marker.
  const i = editor.lineIndex(e), ls = editor.lineStarts[i];
  const prefix = /^[ \t]*(?:(?:[-*+]|\d{1,9}[.)])[ \t]+(?:\[[ xX]\][ \t]+)?|#{1,6}[ \t]+|(?:>[ \t]?)+)?/.exec(editor.lines[i])[0].length;
  if (ls > s && e - ls <= prefix) e = ls - 1;
  while (e > s + 1 && editor.text[e - 1] === '\n') e--;
  const id = `C${nextNum++}`;
  threads.push({ id, quote: editor.text.slice(s, e), status: 'open', messages: [], prior: 0, draft: true, pending: '' });
  editor.anchors.set(id, { start: s, end: e });
  $('add-comment').hidden = true;
  listOpen = false;
  setActive(id);
  renderCards();
  cardEls.get(id)?.querySelector('textarea')?.focus({ preventScroll: true });
}

function removeThread(id) {
  threads = threads.filter((t) => t.id !== id);
  if (activeId === id) activeId = null;
  editor.removeAnchor(id);
  renderCards();
  updateStats();
  scheduleSave();
}

function resolveThread(t, resolved = true) {
  t.status = resolved ? 'resolved' : 'open';
  if (resolved && activeId === t.id) {
    activeId = null;
    editor.setActiveAnchor(null);
  }
  editor.setAnchorHidden(t.id, resolved);
  renderCards();
  updateStats();
  scheduleSave();
  if (resolved) showToast('Comment resolved', 'Undo', () => resolveThread(t, false));
  else hideToast();
}

function setActive(id) {
  if (activeId === id) return;
  const prev = findThread(activeId);
  activeId = id;
  // An untouched new comment is discarded when it loses focus.
  if (prev && prev.draft && !(prev.pending || '').trim()) removeThread(prev.id);
  editor.setActiveAnchor(id);
  for (const [tid, el] of cardEls) el.classList.toggle('on', tid === id);
  updateSheet();
  layout();
}

function fmtTime(ms) {
  const d = new Date(ms);
  return d.toDateString() === new Date().toDateString()
    ? d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })
    : d.toLocaleDateString([], { month: 'short', day: 'numeric' });
}

function msgHead(m, tools) {
  const agent = m.author === 'agent';
  const when = m.created ? fmtTime(m.created) : `Round ${m.round}`;
  return `<div class="head">
    <div class="avatar${agent ? ' agent' : ''}">${agent ? 'A' : 'Y'}</div>
    <div class="who"><div class="name">${agent ? 'Agent' : 'You'}</div><div class="time">${when}</div></div>
    ${tools ? `<div class="tools">${tools}</div>` : ''}
  </div>`;
}

const toolBtn = (act, label, k) =>
  `<button data-act="${act}"${k === undefined ? '' : ` data-k="${k}"`} title="${label}" aria-label="${label} comment">${icon(act)}</button>`;

function formHtml(role, value, placeholder, saveLabel) {
  return `<textarea data-role="${role}" rows="1" aria-label="${placeholder || 'Comment'}" placeholder="${placeholder}">${esc(value)}</textarea>
    <div class="buttons">
      <button class="btn text" data-act="cancel-${role}">Cancel</button>
      <button class="btn primary" data-act="save-${role}" ${value.trim() ? '' : 'disabled'}>${saveLabel}</button>
    </div>`;
}

function buildCard(t) {
  const el = document.createElement('div');
  el.className = 'card' + (t.id === activeId ? ' on' : '');
  const a = editor.anchors.get(t.id);
  let html = a && a.start === a.end && t.quote
    ? `<div class="orphan">The commented text is no longer in the plan: “${esc(t.quote.length > 80 ? t.quote.slice(0, 77) + '…' : t.quote)}”</div>`
    : '';
  t.messages.forEach((m, k) => {
    const own = m.author === 'reviewer' && k >= t.prior;
    let tools = k === 0 ? toolBtn('resolve', 'Resolve') : '';
    if (own && t.editing == null) tools += toolBtn('edit', 'Edit', k) + toolBtn('delete', 'Delete', k);
    html += `<div class="msg">${msgHead(m, tools)}${t.editing === k
      ? formHtml('edit', t.pending ?? m.text, '', 'Save')
      : `<div class="body">${esc(m.text)}</div>`}</div>`;
  });
  if (t.draft) {
    html += `<div class="msg">${msgHead({ author: 'reviewer', created: Date.now() }, '')}${formHtml('new', t.pending || '', 'Add a comment for the agent', 'Comment')}</div>`;
  } else if (t.editing == null) {
    const reply = t.reply || '';
    html += `<div class="reply${reply.trim() ? ' typing' : ''}">${formHtml('reply', reply, 'Reply', 'Reply')}</div>`;
  }
  el.innerHTML = html;

  el.addEventListener('mousedown', (e) => {
    if (!e.target.closest('textarea, button')) e.preventDefault();
    if (listOpen) {
      // Picking a comment from the phone list jumps to it in the plan.
      listOpen = false;
      setActive(t.id);
      updateSheet();
      revealAnchor(t.id);
    } else {
      setActive(t.id);
    }
  });
  el.addEventListener('click', (e) => {
    const b = e.target.closest('[data-act]');
    if (!b) return;
    const act = b.dataset.act, k = Number(b.dataset.k);
    if (act === 'resolve') resolveThread(t);
    else if (act === 'edit') { t.editing = k; t.pending = t.messages[k].text; renderCards(); focusCard(t.id); }
    else if (act === 'delete') deleteMessage(t, k);
    else if (act.startsWith('save-')) saveForm(t, act.slice(5));
    else if (act.startsWith('cancel-')) cancelForm(t, act.slice(7));
  });
  for (const ta of el.querySelectorAll('textarea')) {
    const role = ta.dataset.role;
    const grow = () => {
      ta.style.height = 'auto';
      ta.style.height = ta.scrollHeight + 2 + 'px';
      ta.parentElement.querySelector(`[data-act="save-${role}"]`).disabled = !ta.value.trim();
      if (role === 'reply') ta.parentElement.classList.toggle('typing', !!ta.value.trim());
      layoutSoon();
    };
    ta.addEventListener('input', () => {
      if (role === 'reply') t.reply = ta.value;
      else t.pending = ta.value;
      grow();
    });
    ta.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); saveForm(t, role); }
      else if (e.key === 'Escape') { e.preventDefault(); cancelForm(t, role); }
    });
    ta.addEventListener('focus', () => setActive(t.id));
    requestAnimationFrame(grow);
  }
  return el;
}

function renderCards() {
  const box = narrow ? $('sheet-cards') : $('rail');
  for (const el of cardEls.values()) el.remove();
  cardEls.clear();
  const list = openThreads();
  if (narrow) list.sort((a, b) => (editor.anchors.get(a.id)?.start ?? 0) - (editor.anchors.get(b.id)?.start ?? 0));
  for (const t of list) {
    const el = buildCard(t);
    box.appendChild(el);
    cardEls.set(t.id, el);
  }
  updateSheet();
  layout();
}

function focusCard(id) {
  const ta = cardEls.get(id)?.querySelector('textarea');
  if (ta) { ta.focus({ preventScroll: true }); ta.setSelectionRange(ta.value.length, ta.value.length); }
}

function saveForm(t, role) {
  const text = ((role === 'reply' ? t.reply : t.pending) || '').trim();
  if (!text) return;
  if (role === 'edit') {
    t.messages[t.editing].text = text;
    t.editing = null;
  } else {
    t.messages.push({ author: 'reviewer', round, text, created: Date.now() });
  }
  if (role === 'new') t.draft = false;
  if (role === 'reply') t.reply = '';
  else delete t.pending;
  renderCards();
  updateStats();
  scheduleSave();
}

function cancelForm(t, role) {
  if (role === 'new') return removeThread(t.id);
  if (role === 'edit') { t.editing = null; delete t.pending; }
  else t.reply = '';
  renderCards();
}

function deleteMessage(t, k) {
  if (k === 0 && t.prior === 0) return removeThread(t.id); // a comment made this round
  t.messages.splice(k, 1);
  renderCards();
  updateStats();
  scheduleSave();
}

// Save forms that have text (used when submitting).
function commitForms() {
  for (const t of [...threads]) {
    const pending = (t.pending || '').trim(), reply = (t.reply || '').trim();
    if (t.draft) {
      if (!pending) {
        threads = threads.filter((x) => x !== t);
        editor.anchors.delete(t.id);
        continue;
      }
      t.messages.push({ author: 'reviewer', round, text: pending, created: Date.now() });
      t.draft = false;
    } else if (t.editing != null) {
      if (pending) t.messages[t.editing].text = pending;
      t.editing = null;
    }
    if (reply) t.messages.push({ author: 'reviewer', round, text: reply, created: Date.now() });
    t.reply = '';
    delete t.pending;
  }
}

// --------------------------------------------------------------- questions

// The agent's questions are a form below the plan: radio buttons (or
// checkboxes, with multiSelect) for options, a text box otherwise.
function renderQuestions() {
  $('questions').hidden = !questions.length;
  document.body.classList.toggle('has-q', questions.length > 0);
  $('questions-intro').textContent = questions.some((q) => q.required)
    ? 'The agent needs your answers to these. You can accept the plan once every required question is answered.'
    : 'The agent would like your answers to these. They are optional.';
  questions.forEach((q, i) => {
    const el = document.createElement('div');
    el.className = 'q';
    el.innerHTML = questionHtml(q, `q${i}`);
    fillQuestion(q, el);
    wireQuestion(q, el);
    $('q-list').appendChild(el);
    qEls.set(q.id, el);
    refreshQuestion(q);
  });
}

function questionHtml(q, n) {
  const req = q.required ? ' aria-required="true"' : '';
  const placeholder = esc(q.placeholder || 'Your answer');
  let html = `<div class="q-head"><div class="q-title" id="${n}-t">${inlineHtml(q.question)}</div><span class="q-tag"></span></div>`;
  if (q.description) html += `<div class="q-desc">${inlineHtml(q.description)}</div>`;
  const need = q.type === 'text' ? 'Write an answer' : q.multiSelect ? 'Choose at least one option' : 'Choose an option';
  const msg = `<div class="q-msg">${need} to accept the plan.</div>`;
  if (q.type === 'text') {
    return html + `<textarea class="q-input" rows="1" aria-labelledby="${n}-t"${req} placeholder="${placeholder}"></textarea>${msg}`;
  }
  const type = q.multiSelect ? 'checkbox' : 'radio';
  const opt = (value, body) => `<label class="opt"><input type="${type}" name="${n}" value="${value}"><span class="opt-text">${body}</span></label>`;
  const group = q.multiSelect ? 'role="group"' : `role="radiogroup"${req}`;
  html += `<div class="q-opts" ${group} aria-labelledby="${n}-t">`;
  q.options.forEach((o, k) => {
    html += opt(k, `<span class="opt-label">${inlineHtml(o.label)}</span>` +
      (o.recommended ? '<span class="q-rec">Recommended</span>' : '') +
      (o.description ? `<span class="opt-desc">${inlineHtml(o.description)}</span>` : ''));
  });
  if (q.other) {
    html += opt('other', '<span class="opt-label">Other</span>') +
      `<input class="q-input other-text" type="text" aria-label="Other answer" placeholder="${placeholder}">`;
  }
  html += '</div>';
  return html + `<div class="q-foot">${msg}${q.multiSelect ? '' : '<button class="btn text q-clear">Clear selection</button>'}</div>`;
}

// Inline Markdown (code, emphasis, links) in the agent's text, syntax hidden.
function inlineHtml(text) {
  const marks = [];
  inline(text, 0, text.length, marks);
  const pts = [...new Set([0, text.length, ...marks.flatMap((m) => [m.s, m.e])])].sort((a, b) => a - b);
  let html = '';
  for (let k = 0; k + 1 < pts.length; k++) {
    const cls = marks.filter((m) => m.s <= pts[k] && m.e >= pts[k + 1]).map((m) => m.c);
    if (cls.some((c) => c.startsWith('mk'))) continue;
    const t = esc(text.slice(pts[k], pts[k + 1]));
    html += cls.length ? `<span class="${cls.join(' ')}">${t}</span>` : t;
  }
  return html;
}

function fillQuestion(q, el) {
  const a = answers[q.id];
  if (q.type === 'text') {
    el.querySelector('textarea').value = a?.value ?? '';
    return;
  }
  const picked = Array.isArray(a?.value) ? a.value : [a?.value];
  for (const input of el.querySelectorAll('.opt input')) {
    input.checked = input.value === 'other' ? typeof a?.other === 'string' : picked.includes(q.options[+input.value].label);
  }
  const other = el.querySelector('.other-text');
  if (other) other.value = a?.other ?? '';
}

// The inputs are the source of truth; this reads them back into an answer.
function readQuestion(q, el) {
  if (q.type === 'text') return { value: el.querySelector('textarea').value };
  const picked = [...el.querySelectorAll('.opt input:checked')].map((i) => i.value);
  const labels = picked.filter((v) => v !== 'other').map((v) => q.options[+v].label);
  const a = { value: q.multiSelect ? labels : labels[0] ?? null };
  if (picked.includes('other')) a.other = el.querySelector('.other-text').value;
  return a;
}

function wireQuestion(q, el) {
  const update = () => {
    answers[q.id] = readQuestion(q, el);
    answersTouched = true;
    refreshQuestion(q);
    updateStats();
    scheduleSave();
  };
  const otherBox = el.querySelector('input[value="other"]');
  el.addEventListener('change', (e) => {
    if (e.target === otherBox && otherBox.checked) el.querySelector('.other-text').focus();
    update();
  });
  el.addEventListener('input', (e) => {
    if (e.target.matches('textarea')) fitHeight(e.target);
    // Typing an answer of their own picks "Other".
    if (e.target.matches('.other-text')) otherBox.checked = true;
    update();
  });
  el.querySelector('.q-clear')?.addEventListener('click', () => {
    for (const input of el.querySelectorAll('.opt input')) input.checked = false;
    update();
  });
  const ta = el.querySelector('textarea');
  if (ta) requestAnimationFrame(() => fitHeight(ta));
}

function fitHeight(ta) {
  ta.style.height = 'auto';
  ta.style.height = ta.scrollHeight + 2 + 'px';
}

function refreshQuestion(q) {
  const el = qEls.get(q.id);
  const done = isAnswered(q, answers[q.id]);
  el.classList.toggle('answered', done);
  if (done) el.classList.remove('missing');
  const tag = el.querySelector('.q-tag');
  tag.textContent = done ? 'Answered' : q.required ? 'Required' : 'Optional';
  tag.className = 'q-tag' + (done ? ' done' : q.required ? ' req' : '');
  const clear = el.querySelector('.q-clear');
  if (clear) clear.hidden = !el.querySelector('.opt input:checked');
}

// Scroll to the first required question without an answer (or the first
// question). With `flag`, mark every unanswered required question.
function revealQuestions(flag = false) {
  const missing = missingRequired(questions, answers);
  if (flag) for (const id of missing) qEls.get(id).classList.add('missing');
  const el = qEls.get(missing[0] ?? questions[0]?.id);
  if (!el) return;
  el.scrollIntoView({ block: 'center', behavior: 'smooth' });
  if (flag) el.querySelector('input, textarea').focus({ preventScroll: true });
}

// Phones show the active comment (or, from the comments button, all of them)
// in a sheet docked above the bottom bar or the on-screen keyboard.
function updateSheet() {
  const sheet = $('sheet');
  const show = narrow && !submitted && (listOpen || cardEls.has(activeId));
  sheet.hidden = !show;
  sheet.classList.toggle('list', listOpen);
  $('sheet-title').textContent = listOpen ? 'All comments' : 'Comment';
  $('sheet-empty').hidden = !listOpen || openThreads().length > 0;
  $('comments-btn').setAttribute('aria-expanded', String(listOpen));
  rootStyle.setProperty('--sheet-h', show ? sheet.offsetHeight + 'px' : '0px');
}

function closeSheet() {
  listOpen = false;
  setActive(null);
  updateSheet();
}

function revealAnchor(id) {
  const a = editor.anchors.get(id);
  if (!a) return;
  const r = editor.rectAt(a.start), band = visibleBand();
  if (r.top >= band.top + 16 && r.bottom <= band.bottom - 16) return;
  $('scroller').scrollTop += r.top - (band.top + (band.bottom - band.top) / 3);
}

let layoutQueued = false;
function layoutSoon() {
  if (layoutQueued) return;
  layoutQueued = true;
  requestAnimationFrame(() => { layoutQueued = false; layout(); });
}

function layout() {
  if (!editor) return;
  if (!narrow) layoutRail();
  positionFab();
}

// Position cards next to their anchors, pushing overlapping cards apart and
// keeping the active card aligned with its text.
function layoutRail() {
  const rail = $('rail');
  const railTop = rail.getBoundingClientRect().top;
  const items = [];
  for (const t of openThreads()) {
    const el = cardEls.get(t.id), a = editor.anchors.get(t.id);
    if (!el || !a) continue;
    items.push({ id: t.id, el, start: a.start, top: editor.rectAt(a.start).top - railTop - 6, h: el.offsetHeight });
  }
  items.sort((x, y) => x.top - y.top || x.start - y.start);
  const gap = 10;
  const pos = [];
  const ai = items.findIndex((it) => it.id === activeId);
  if (ai >= 0) {
    pos[ai] = items[ai].top;
    for (let k = ai - 1; k >= 0; k--) pos[k] = Math.min(items[k].top, pos[k + 1] - gap - items[k].h);
    for (let k = ai + 1; k < items.length; k++) pos[k] = Math.max(items[k].top, pos[k - 1] + items[k - 1].h + gap);
  } else {
    items.forEach((it, k) => { pos[k] = k ? Math.max(it.top, pos[k - 1] + items[k - 1].h + gap) : it.top; });
  }
  let bottom = 0;
  items.forEach((it, k) => {
    it.el.style.transform = `translate(${it.id === activeId ? -12 : 0}px, ${pos[k]}px)`;
    bottom = Math.max(bottom, pos[k] + it.h);
  });
  rail.style.minHeight = bottom + 40 + 'px';
}

// The "add comment" button follows a text selection: in the margin on wide
// screens, just below the selection on phones.
function positionFab() {
  const fab = $('add-comment');
  const sel = editor.getSelection();
  if (!sel || sel.start === sel.end || submitted) { fab.hidden = true; return; }
  fab.hidden = false;
  const band = visibleBand();
  let left, top;
  if (narrow) {
    const end = editor.rectAt(sel.end), w = fab.offsetWidth, h = fab.offsetHeight;
    top = end.bottom + 14;
    if (top + h > band.bottom - 8) top = editor.rectAt(sel.start).top - h - 14;
    top = Math.max(band.top + 8, Math.min(top, band.bottom - h - 8));
    left = Math.max(8, Math.min(window.innerWidth - w - 8, end.left - w / 2));
  } else {
    left = $('rail').getBoundingClientRect().left + 4;
    top = editor.rectAt(sel.start).top - 4;
    if (top < band.top - 8 || top > band.bottom - 20) { fab.hidden = true; return; }
  }
  fab.style.left = left + 'px';
  fab.style.top = top + 'px';
}

// The part of the window where the plan is visible: below the header, above
// the bottom bar, the comment sheet and the on-screen keyboard.
function visibleBand() {
  const r = $('scroller').getBoundingClientRect();
  let top = r.top, bottom = r.bottom;
  const vv = window.visualViewport;
  if (vv) {
    top = Math.max(top, vv.offsetTop);
    bottom = Math.min(bottom, vv.offsetTop + vv.height);
  }
  const sheet = $('sheet');
  if (!sheet.hidden) bottom = Math.min(bottom, sheet.getBoundingClientRect().top);
  return { top, bottom };
}

function trackViewport() {
  const vv = window.visualViewport;
  const update = () => {
    const kb = vv ? Math.max(0, Math.round(window.innerHeight - vv.height - vv.offsetTop)) : 0;
    rootStyle.setProperty('--kb', kb + 'px');
    layoutSoon();
  };
  vv?.addEventListener('resize', update);
  vv?.addEventListener('scroll', update);
  update();
  new ResizeObserver(() => {
    rootStyle.setProperty('--foot-h', narrow ? $('decide').offsetHeight + 'px' : '0px');
  }).observe($('decide'));
  new ResizeObserver(() => {
    const sheet = $('sheet');
    rootStyle.setProperty('--sheet-h', sheet.hidden ? '0px' : sheet.offsetHeight + 'px');
  }).observe($('sheet'));
}

// ----------------------------------------------------------- change popup

let popHunk = -1;
function showChangePop(h, el) {
  if (submitted) return;
  popHunk = h;
  const pop = $('change-pop');
  pop.hidden = false;
  const r = el.getBoundingClientRect(), band = visibleBand();
  const w = pop.offsetWidth, ph = pop.offsetHeight;
  let top = r.bottom + 6;
  if (top + ph > band.bottom) top = r.top - ph - 6;
  pop.style.left = Math.max(8, Math.min(window.innerWidth - w - 8, r.left)) + 'px';
  pop.style.top = top + 'px';
}

function hideChangePop() {
  $('change-pop').hidden = true;
  popHunk = -1;
}

function toggleMore(open = !$('more').classList.contains('open')) {
  $('more').classList.toggle('open', open);
  $('more-btn').setAttribute('aria-expanded', String(open));
}

let toastTimer = null;
function showToast(text, action, onAction) {
  $('toast-text').textContent = text;
  $('toast-action').textContent = action;
  $('toast-action').onclick = () => { hideToast(); onAction(); };
  $('toast').hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(hideToast, 6000);
}

function hideToast() {
  $('toast').hidden = true;
}

// ------------------------------------------------------------ persistence

let saveTimer = null;
function scheduleSave() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    if (submitted) return;
    api('api/draft', { text: editor.text, threads: serialize(), message, answers }).catch(() => {});
  }, 400);
}

function serialize() {
  return threads
    .filter((t) => t.messages.length)
    .map((t) => {
      const a = editor.anchors.get(t.id);
      return { id: t.id, quote: t.quote, start: a.start, end: a.end, status: t.status, messages: t.messages };
    });
}

async function submit(status, msg = '') {
  if (submitted) return;
  if (status === 'accepted' && missingRequired(questions, answers).length) return revealQuestions(true);
  commitForms();
  const buttons = [$('accept'), $('request')];
  buttons.forEach((b) => { b.disabled = true; });
  try {
    await api('api/submit', { status, text: editor.text, threads: serialize(), message: msg, answers });
  } catch (e) {
    buttons.forEach((b) => { b.disabled = false; });
    showBanner(`Could not send your review: ${e.message}`);
    return;
  }
  submitted = true;
  editor.setReadOnly(true);
  for (const el of $('questions').querySelectorAll('input, textarea, button')) el.disabled = true;
  listOpen = false;
  updateSheet();
  hideToast();
  $('add-comment').hidden = true;
  $('done-title').textContent = status === 'accepted' ? 'Plan accepted' : 'Changes requested';
  // Closing works when the tab was opened by the CLI (single history entry).
  window.close();
  setTimeout(() => { $('done').hidden = false; }, 150);
}

function askRequestChanges() {
  const dlg = $('dialog');
  const n = editor.hunks.length;
  const m = openThreads().filter((t) => t.messages.length > t.prior || t.draft || (t.reply || '').trim()).length;
  $('dialog-text').textContent = n || m
    ? `Your ${n} edit${n === 1 ? '' : 's'} and ${m} comment${m === 1 ? '' : 's'} will be sent back so the plan can be revised.`
    : 'Tell the agent what should change. (You can also edit the plan or add inline comments first.)';
  $('dialog-message').value = message;
  dlg.returnValue = '';
  dlg.showModal();
  $('dialog-message').focus();
}

// ------------------------------------------------------------------ wiring

// Keep the editor's focus and selection when pressing a control.
const keepFocus = (el) => el.addEventListener('mousedown', (e) => e.preventDefault());

function wireUi() {
  const cmds = {
    undo: () => editor.undo(),
    redo: () => editor.redo(),
    'revert-all': () => { editor.revertAll(); toggleMore(false); },
  };
  for (const b of document.querySelectorAll('[data-cmd]')) {
    keepFocus(b);
    b.addEventListener('click', () => { if (!submitted) cmds[b.dataset.cmd](); });
  }
  keepFocus($('more-btn'));
  $('more-btn').addEventListener('click', () => toggleMore());
  keepFocus(document.querySelector('.toggle'));
  $('show-changes').addEventListener('change', (e) => {
    editor.setShowChanges(e.target.checked);
    hideChangePop();
    layoutSoon();
  });

  const fab = $('add-comment');
  keepFocus(fab);
  // Snapshot the selection before a tap can collapse it.
  fab.addEventListener('pointerdown', () => { fabSel = editor.currentSel(); });
  fab.addEventListener('click', () => {
    addComment(fabSel || editor.currentSel());
    fabSel = null;
  });
  keepFocus($('comments-btn'));
  $('comments-btn').addEventListener('click', () => {
    listOpen = !listOpen;
    updateSheet();
  });
  $('sheet-close').addEventListener('click', closeSheet);
  $('q-jump').addEventListener('click', () => revealQuestions());
  keepFocus($('toast-action'));
  keepFocus($('revert-one'));
  $('revert-one').addEventListener('click', () => {
    const h = popHunk;
    hideChangePop();
    if (h >= 0) editor.revertHunk(h);
  });

  $('accept').addEventListener('click', () => submit('accepted'));
  $('request').addEventListener('click', askRequestChanges);
  const dlg = $('dialog');
  $('dialog-message').addEventListener('input', (e) => { message = e.target.value; scheduleSave(); });
  $('dialog-message').addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); dlg.close('ok'); }
  });
  dlg.addEventListener('close', () => {
    if (dlg.returnValue === 'ok') submit('changes_requested', $('dialog-message').value);
  });

  document.addEventListener('keydown', (e) => {
    if ((e.metaKey || e.ctrlKey) && e.altKey && e.code === 'KeyM') { e.preventDefault(); addComment(); }
    if (e.key === 'Escape') {
      hideChangePop();
      toggleMore(false);
      if (!$('sheet').hidden && !isOpenForm(activeId)) closeSheet();
    }
  });
  document.addEventListener('mousedown', (e) => {
    if (!e.target.closest('#change-pop')) hideChangePop();
    if (!e.target.closest('.tools')) toggleMore(false);
  });
  $('scroller').addEventListener('scroll', () => { hideChangePop(); layoutSoon(); }, { passive: true });
  window.addEventListener('resize', layoutSoon);
  new ResizeObserver(layoutSoon).observe($('doc'));
  narrowQuery.addEventListener('change', () => {
    narrow = narrowQuery.matches;
    listOpen = false;
    toggleMore(false);
    rootStyle.setProperty('--foot-h', narrow ? $('decide').offsetHeight + 'px' : '0px');
    renderCards();
  });

  window.addEventListener('beforeunload', (e) => {
    if (submitted) return;
    const unsent = threads.some((t) => t.messages.length > t.prior || (t.pending || '').trim() || (t.reply || '').trim());
    if (editor.modified || unsent || answersTouched) {
      e.preventDefault();
      e.returnValue = '';
    }
  });
}

// The CLI watches this connection to notice when the tab is closed.
function connectEvents() {
  const es = new EventSource(`api/events?token=${encodeURIComponent(token)}`);
  let lostTimer = null;
  es.onopen = () => {
    clearTimeout(lostTimer);
    hideBanner();
  };
  es.onerror = () => {
    if (submitted) { es.close(); return; }
    clearTimeout(lostTimer);
    lostTimer = setTimeout(() => {
      showBanner('Lost connection to plan-review. Reconnecting… If it does not come back, the review was cancelled and cannot be sent.');
    }, 3000);
  };
}

function showBanner(text) {
  const b = $('banner');
  b.textContent = text;
  b.hidden = false;
}

function hideBanner() {
  $('banner').hidden = true;
}

init();
