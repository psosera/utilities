// Comment threads that persist between review rounds in a review file
// (plan.md.review.json by default). Earlier comments, the agent's replies and
// resolutions carry over to the next review; the plan itself stays clean. The
// reviewer's answers to the agent's questions are kept there too.

import fs from 'node:fs';

const CONTEXT = 40; // characters of surrounding text kept to re-find a quote

export const lineOf = (text, pos) => {
  let n = 1;
  for (let i = 0; i < pos && i < text.length; i++) if (text.charCodeAt(i) === 10) n++;
  return n;
};

const lineStart = (text, line) => {
  let pos = 0;
  for (let n = 1; n < line; n++) {
    const next = text.indexOf('\n', pos);
    if (next < 0) break;
    pos = next + 1;
  }
  return pos;
};

export const idNum = (id) => parseInt(String(id).slice(1), 10) || 0;
const isId = (id) => typeof id === 'string' && /^C\d+$/.test(id);

export function reviewFileFor(planFile) {
  return planFile + '.review.json';
}

/** Read a review file; a missing file means no earlier rounds. */
export function loadReviewFile(file) {
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (e) {
    if (e.code === 'ENOENT') return { rounds: 0, threads: [], answers: {} };
    throw e;
  }
  const data = JSON.parse(raw);
  if (data?.version !== 1 || !Array.isArray(data.threads)) throw new Error('not a plan-review file');
  return {
    rounds: Math.max(0, Number(data.rounds) || 0),
    threads: data.threads
      .filter((t) => t && isId(t.id) && Array.isArray(t.messages))
      .map((t) => ({
        id: t.id,
        status: t.status === 'resolved' ? 'resolved' : 'open',
        quote: String(t.quote ?? ''),
        line: Number(t.line) || 1,
        context: { before: String(t.context?.before ?? ''), after: String(t.context?.after ?? '') },
        messages: t.messages
          .filter((m) => m && typeof m.text === 'string' && m.text.trim())
          .map((m) => ({
            author: m.author === 'agent' ? 'agent' : 'reviewer',
            round: Number(m.round) || 1,
            text: m.text,
            created: Date.parse(m.at) || 0,
          })),
      }))
      .filter((t) => t.messages.length),
    answers: loadAnswers(data.answers),
  };
}

// Answers by question id: {question, value, other?}.
function loadAnswers(raw) {
  const out = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const [id, a] of Object.entries(raw)) {
    if (!a || typeof a !== 'object') continue;
    const ok = typeof a.value === 'string' || a.value === null
      || (Array.isArray(a.value) && a.value.every((v) => typeof v === 'string'));
    if (!ok) continue;
    out[id] = {
      question: String(a.question ?? ''),
      value: a.value,
      ...(typeof a.other === 'string' ? { other: a.other } : {}),
    };
  }
  return out;
}

/**
 * Write the review file. Threads reviewed this round carry start/end offsets
 * into `text`; their quote, line and context are refreshed from it.
 */
export function saveReviewFile(file, { name, rounds, threads, text, answers = {} }) {
  const data = {
    version: 1,
    about: `Comment threads from plan-review for ${name}. To answer open threads, pass a JSON file ` +
      `mapping ids to replies, e.g. {"C1": "Done."}, with: plan-review --replies <file> ${name}`,
    rounds,
    threads: threads
      .slice()
      .sort((a, b) => idNum(a.id) - idNum(b.id))
      .map((t) => {
        let { quote, line, context } = t;
        if (t.start !== undefined) {
          const s = Math.max(0, Math.min(t.start, text.length));
          const e = Math.max(s, Math.min(t.end, text.length));
          if (e > s) {
            quote = text.slice(s, e);
            context = { before: text.slice(Math.max(0, s - CONTEXT), s), after: text.slice(e, e + CONTEXT) };
          }
          line = lineOf(text, s);
        }
        return {
          id: t.id,
          status: t.status,
          quote: quote ?? '',
          line: line ?? 1,
          context: context ?? { before: '', after: '' },
          messages: t.messages.map((m) => ({
            author: m.author,
            round: m.round,
            text: m.text,
            ...(m.created ? { at: new Date(m.created).toISOString() } : {}),
          })),
        };
      }),
    ...(Object.keys(answers).length ? { answers } : {}),
  };
  fs.writeFileSync(file, JSON.stringify(data, null, 2) + '\n');
}

/** Add the agent's replies ({"C1": "text"}) to open threads; returns warnings. */
export function applyReplies(threads, replies, round, now = Date.now()) {
  const warnings = [];
  for (const [key, text] of Object.entries(replies)) {
    const id = key.trim().toUpperCase();
    const t = threads.find((x) => x.id === id);
    if (typeof text !== 'string' || !text.trim()) warnings.push(`ignoring empty reply to ${key}`);
    else if (!t) warnings.push(`no comment ${key} to reply to`);
    else if (t.status !== 'open') warnings.push(`${id} is resolved; ignoring the reply`);
    else if (t.messages.at(-1).author === 'agent' && t.messages.at(-1).text === text.trim()) {
      warnings.push(`${id} already has this reply; skipping it`); // a replies file passed twice
    } else t.messages.push({ author: 'agent', round, text: text.trim(), created: now });
  }
  return warnings;
}

/**
 * Find a thread's quote in (possibly revised) text. Returns [start, end]; a
 * quote that no longer exists collapses to the start of its old line.
 */
export function anchorThread(t, text) {
  const hit = locate(text, t.quote, t.context, t.line);
  if (hit) return { start: hit[0], end: hit[1] };
  const pos = Math.min(lineStart(text, t.line), text.length);
  return { start: pos, end: pos };
}

function locate(text, quote, context = {}, line = 1) {
  if (!quote || !quote.trim()) return null;
  const hits = [];
  for (let i = text.indexOf(quote); i >= 0; i = text.indexOf(quote, i + 1)) hits.push([i, i + quote.length]);
  if (!hits.length) {
    // Tolerate re-wrapped or re-indented text.
    const re = new RegExp(quote.trim().split(/\s+/).map(escapeRe).join('\\s+'), 'g');
    for (const m of text.matchAll(re)) hits.push([m.index, m.index + m[0].length]);
  }
  if (!hits.length) return null;
  const before = context.before || '', after = context.after || '';
  const score = ([s, e]) =>
    commonSuffix(text.slice(Math.max(0, s - CONTEXT), s), before) + commonPrefix(text.slice(e, e + CONTEXT), after);
  let best = null;
  for (const h of hits) {
    const sc = score(h), dist = Math.abs(lineOf(text, h[0]) - line);
    if (!best || sc > best.sc || (sc === best.sc && dist < best.dist)) best = { h, sc, dist };
  }
  return best.h;
}

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function commonPrefix(a, b) {
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i++;
  return i;
}

function commonSuffix(a, b) {
  let i = 0;
  while (i < a.length && i < b.length && a[a.length - 1 - i] === b[b.length - 1 - i]) i++;
  return i;
}
