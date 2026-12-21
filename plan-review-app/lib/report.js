// Turns a finished review into the result printed for the calling agent.

import { unifiedDiff } from '../public/diff.js';
import { lineOf, idNum } from './threads.js';

export const EXIT = { accepted: 0, error: 1, changes_requested: 2, cancelled: 3 };

/**
 * @param {object} r
 * @param {string} r.status      accepted | changes_requested | cancelled
 * @param {string} [r.reason]    why a review was cancelled (closed, timeout, interrupted)
 * @param {string} r.original    original Markdown
 * @param {string} r.text        edited Markdown
 * @param {Array}  r.threads     [{id, start, end, quote, status, messages: [{author, round, text}]}]
 * @param {string} [r.message]   overall note from the reviewer
 * @param {string|null} r.file   absolute path of the reviewed file, or null for stdin
 * @param {string} r.name        display name of the file
 * @param {number} [r.round]     review round (1 for the first review of a plan)
 * @param {string} [r.threadsFile] review file the threads were saved to
 */
export function buildReport({
  status, reason, original, text, threads = [], message, file, name,
  written = false, round = 1, threadsFile = null,
}) {
  const modified = text !== original;
  const out = threads
    .filter((t) => t.messages?.length)
    .map((t) => {
      const start = Math.max(0, Math.min(t.start, text.length));
      const end = Math.max(start, Math.min(t.end, text.length));
      const current = text.slice(start, end);
      const last = t.messages[t.messages.length - 1];
      return {
        id: t.id,
        status: t.status,
        line: lineOf(text, start),
        endLine: lineOf(text, Math.max(start, end - 1)),
        quote: current || t.quote || '',
        ...(current ? {} : { anchorDeleted: true }),
        needsResponse: t.status === 'open' && last.author === 'reviewer',
        messages: t.messages.map((m) => ({ author: m.author, round: m.round, text: m.text.trim() })),
      };
    })
    .sort((a, b) => a.line - b.line || idNum(a.id) - idNum(b.id));
  const open = out.filter((t) => t.status === 'open');
  return {
    status,
    ...(reason ? { reason } : {}),
    file,
    round,
    modified,
    ...(written ? { written: true } : {}),
    ...(threadsFile ? { threadsFile } : {}),
    message: message?.trim() || null,
    threads: out,
    diff: modified ? unifiedDiff(original, text, { fromFile: `a/${name}`, toFile: `b/${name}` }) : '',
    annotated: open.length ? annotate(text, open) : '',
    plan: text,
  };
}

const short = (s, n = 80) => {
  const flat = s.replace(/\n/g, '\\n');
  return flat.length > n ? flat.slice(0, n - 1) + '…' : flat;
};

/**
 * The plan with line numbers and each open thread printed under the last
 * line of the text it refers to, so feedback sits next to its context.
 */
export function annotate(text, threads) {
  const lines = text.split('\n');
  if (lines.length > 1 && lines[lines.length - 1] === '') lines.pop();
  const width = String(lines.length).length;
  const pad = ' '.repeat(width + 2);
  const byLine = new Map();
  for (const t of threads) {
    const k = Math.min(t.endLine, lines.length);
    if (!byLine.has(k)) byLine.set(k, []);
    byLine.get(k).push(t);
  }
  const out = [];
  lines.forEach((l, i) => {
    out.push(`${String(i + 1).padStart(width)}  ${l}`);
    for (const t of byLine.get(i + 1) || []) {
      const where = t.anchorDeleted ? `on deleted text "${short(t.quote)}"` : `on "${short(t.quote)}"`;
      out.push(`${pad}>>> [${t.id}] ${where}${t.needsResponse ? ' (needs your response)' : ''}`);
      for (const m of t.messages) {
        const [first, ...rest] = m.text.split('\n');
        out.push(`${pad}>>>   ${m.author} (round ${m.round}): ${first}`);
        for (const r of rest) out.push(`${pad}>>>     ${r}`);
      }
    }
  });
  return out.join('\n') + '\n';
}

const VERDICT = {
  accepted: 'The reviewer ACCEPTED the plan.',
  changes_requested: 'The reviewer REQUESTED CHANGES. Revise the plan, answer every comment that needs your response, then ask for another review.',
  cancelled: 'The review was CANCELLED before the reviewer made a decision.',
};

export function formatText(report) {
  const out = [];
  const open = report.threads.filter((t) => t.status === 'open');
  const waiting = open.filter((t) => t.needsResponse);
  const resolved = report.threads.filter((t) => t.status === 'resolved');
  const reason = report.reason ? ` (${report.reason})` : '';
  out.push(`STATUS: ${report.status}${reason}`);
  out.push(VERDICT[report.status] + (report.status === 'accepted' && open.length ? ' Follow the open comments as you implement it.' : ''));
  const ids = (list) => (list.length ? ` (${list.map((t) => t.id).join(', ')})` : '');
  out.push(`Review round ${report.round}. Edits: ${report.modified ? 'yes' : 'none'}. ` +
    `Open comments: ${open.length}, needing your response: ${waiting.length}${ids(waiting)}. ` +
    `Resolved: ${resolved.length}${ids(resolved)}.`);
  if (report.written) out.push(`The edited plan was saved to ${report.file}.`);
  if (report.threadsFile) {
    out.push(`Comment threads were saved to ${report.threadsFile}.` + (waiting.length
      ? ' To reply, write a JSON file mapping comment ids to replies (e.g. {"C1": "Done: ..."}) and pass it with --replies on the next review.'
      : ''));
  }
  if (report.message) out.push('', 'MESSAGE FROM REVIEWER:', report.message);
  if (report.modified) out.push('', 'CHANGES (unified diff against the original):', report.diff.trimEnd());
  if (report.annotated) {
    out.push('', 'PLAN WITH COMMENTS (edits applied; each comment is shown under the line it refers to; ' +
      'line numbers and ">>>" lines are annotations, not part of the plan):', report.annotated.trimEnd());
  }
  if (report.modified && !report.written) out.push('', 'EDITED PLAN:', report.plan);
  return out.join('\n') + '\n';
}
