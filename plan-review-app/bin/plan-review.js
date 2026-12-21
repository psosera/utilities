#!/usr/bin/env node
// plan-review: open a Markdown file in a Google Docs-style review UI and
// report the reviewer's decision, edits and comments on stdout.

import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import { startServer, isLoopback } from '../lib/server.js';
import { buildReport, formatText, EXIT } from '../lib/report.js';
import { reviewFileFor, loadReviewFile, saveReviewFile, applyReplies, anchorThread, idNum } from '../lib/threads.js';
import { normalizeQuestions, sanitizeAnswers, isAnswered, finalAnswer } from '../public/questions.js';

const HELP = `Usage: plan-review [options] <file.md | ->

Opens the Markdown file in a browser for review. The reviewer can edit the
text (changes are shown as tracked suggestions), leave inline comments and
answer the agent's questions, then Accept or Request changes. The result is
printed to stdout.

Options:
  -t, --title <text>      Title shown in the header (default: file name)
  -f, --format <fmt>      Output format: json (default) or text
  -o, --output <file>     Also write the JSON result to this file
  -w, --write             Save the edited plan back to the input file
                          (on accept or request changes, when edited)
  -r, --replies <file>    Answer open comment threads before the review opens:
                          a JSON object mapping ids to replies, e.g.
                          {"C1": "Switched to memcached."}
      --questions <file>  Questions for the reviewer to answer, shown below the
                          plan as a form (JSON; see "Questions" below). The
                          plan can't be accepted until the required ones are
                          answered
      --review-file <f>   Where comment threads and answers are kept between
                          rounds (default: <file>.review.json next to the plan)
      --no-review-file    Don't load or save comment threads and answers
      --no-open           Do not open a browser; just print the URL to stderr
      --timeout <sec>     Cancel the review after this many seconds
  -h, --help              Show this help

Reviewing from another machine (tailnet, Cloudflare Tunnel, reverse proxy):
      --host <addr>       Address to listen on (default: 127.0.0.1). Use your
                          tailnet IP, or 0.0.0.0 for all interfaces
  -p, --port <n>          Port to listen on (default: random free port)
      --public-url <url>  Base URL the reviewer's browser uses to reach this
                          server, e.g. https://plans.example.com or
                          http://devbox:8765 (used for the printed link)
      --grace <sec>       How long the page may stay disconnected before the
                          review is cancelled (default: 5, or 120 when remote;
                          0 = never cancel on disconnect)
  With --host other than localhost or with --public-url, no browser is opened
  and any Host header is accepted; access is protected by the link's token.
  Defaults can also be set with PLAN_REVIEW_HOST, PLAN_REVIEW_PORT,
  PLAN_REVIEW_PUBLIC_URL and PLAN_REVIEW_GRACE.

Exit codes:
  0  accepted            the plan was approved (possibly with edits/comments)
  2  changes_requested   the reviewer wants the plan revised
  3  cancelled           the tab was closed, timed out or the process was interrupted
  1  error

Comment threads: comments are saved (on accept or request changes) to the
review file, and the next review of the same plan shows them again, re-attached
to their text, with any --replies from the agent. The reviewer can reply to or
resolve them. The plan file itself never contains comment markup.

Questions: a JSON array (or {"questions": [...]}) of
  {"id": "store",                     optional; default Q1, Q2, ...
   "question": "Where should the buckets live?",
   "description": "...",              optional help text
   "options": ["Redis", {"label": "Memcached", "description": "...",
               "recommended": true}], omit for a free-text answer
   "multiSelect": false,              allow picking several options
   "other": false,                    add an "Other" choice with a text box
   "required": true,                  default true
   "placeholder": "..."}              hint inside the text box
Answers are saved in the review file, and a later round that asks a question
with the same id starts with the earlier answer filled in.

The JSON result has: status, reason (when cancelled), file, round, modified,
written, threadsFile, message, answers [{id, question, required, answered,
value, other?}] (value is the chosen label, a list of labels with multiSelect,
or the typed text; null when unanswered), threads [{id, status, line,
endLine, quote, anchorDeleted?, needsResponse, messages: [{author, round,
text}]}], diff (unified diff against the original), annotated (the plan with
line numbers and each open thread under the line it refers to) and plan (the
full edited text).
`;

function die(msg) {
  process.stderr.write(`plan-review: ${msg}\n`);
  process.exit(EXIT.error);
}

function parse() {
  try {
    return parseArgs({
      allowPositionals: true,
      options: {
        title: { type: 'string', short: 't' },
        format: { type: 'string', short: 'f', default: 'json' },
        output: { type: 'string', short: 'o' },
        write: { type: 'boolean', short: 'w', default: false },
        replies: { type: 'string', short: 'r' },
        questions: { type: 'string' },
        'review-file': { type: 'string' },
        'no-review-file': { type: 'boolean', default: false },
        'no-open': { type: 'boolean', default: false },
        host: { type: 'string', default: process.env.PLAN_REVIEW_HOST || '127.0.0.1' },
        port: { type: 'string', short: 'p', default: process.env.PLAN_REVIEW_PORT || '0' },
        'public-url': { type: 'string', default: process.env.PLAN_REVIEW_PUBLIC_URL || undefined },
        grace: { type: 'string', default: process.env.PLAN_REVIEW_GRACE || undefined },
        timeout: { type: 'string' },
        help: { type: 'boolean', short: 'h', default: false },
      },
    });
  } catch (e) {
    die(`${e.message}\nRun with --help for usage.`);
  }
}

function openBrowser(url) {
  const custom = process.env.PLAN_REVIEW_BROWSER || process.env.BROWSER;
  let cmd, args;
  if (custom) [cmd, args] = [custom, [url]];
  else if (process.platform === 'darwin') [cmd, args] = ['open', [url]];
  else if (process.platform === 'win32') [cmd, args] = ['cmd', ['/c', 'start', '""', url]];
  else [cmd, args] = ['xdg-open', [url]];
  try {
    const child = spawn(cmd, args, { stdio: 'ignore', detached: true });
    child.on('error', () => process.stderr.write('plan-review: could not open a browser; open the URL above manually.\n'));
    child.unref();
  } catch {
    process.stderr.write('plan-review: could not open a browser; open the URL above manually.\n');
  }
}

async function main() {
  const { values: opt, positionals } = parse();
  if (opt.help) {
    process.stdout.write(HELP);
    return;
  }
  if (positionals.length !== 1) die('expected exactly one Markdown file (or - for stdin).\nRun with --help for usage.');
  if (!['json', 'text'].includes(opt.format)) die(`unknown format "${opt.format}" (use json or text)`);
  const port = Number(opt.port);
  if (!Number.isInteger(port) || port < 0 || port > 65535) die(`invalid port "${opt.port}"`);
  const timeout = opt.timeout === undefined ? 0 : Number(opt.timeout);
  if (!(timeout >= 0)) die(`invalid timeout "${opt.timeout}"`);
  const publicUrl = opt['public-url'] || null;
  if (publicUrl) {
    let u;
    try { u = new URL(publicUrl); } catch { die(`invalid --public-url "${publicUrl}"`); }
    if (!/^https?:$/.test(u.protocol)) die('--public-url must be an http:// or https:// URL');
  }
  const remote = !isLoopback(opt.host) || !!publicUrl;
  const grace = opt.grace === undefined ? (remote ? 120 : 5) : Number(opt.grace);
  if (!(grace >= 0)) die(`invalid grace "${opt.grace}"`);

  const input = positionals[0];
  const fromStdin = input === '-';
  if (fromStdin && opt.write) die('--write cannot be used when reading from stdin');
  const file = fromStdin ? null : path.resolve(input);
  let raw;
  try {
    raw = fs.readFileSync(fromStdin ? 0 : file, 'utf8');
  } catch (e) {
    die(`cannot read ${input}: ${e.code === 'ENOENT' ? 'no such file' : e.message}`);
  }

  // Edit with LF line endings and no BOM; restore both when saving.
  const bom = raw.startsWith('﻿');
  if (bom) raw = raw.slice(1);
  const crlf = /\r\n/.test(raw);
  const original = raw.replace(/\r\n?/g, '\n');
  const name = fromStdin ? 'plan.md' : path.basename(file);

  // Comment threads from earlier rounds of this plan.
  const reviewFile = opt['no-review-file'] ? null
    : opt['review-file'] ? path.resolve(opt['review-file'])
    : file ? reviewFileFor(file) : null;
  let saved = { rounds: 0, threads: [] };
  if (reviewFile) {
    try { saved = loadReviewFile(reviewFile); }
    catch (e) { die(`cannot read ${reviewFile}: ${e.message}`); }
  }
  const round = saved.rounds + 1;
  if (opt.replies) {
    if (!reviewFile) die('--replies needs comment threads to reply to (use --review-file when reading stdin)');
    let replies;
    try { replies = JSON.parse(fs.readFileSync(opt.replies, 'utf8')); }
    catch (e) { die(`cannot read replies from ${opt.replies}: ${e.message}`); }
    if (!replies || typeof replies !== 'object' || Array.isArray(replies)) {
      die('--replies must be a JSON object mapping comment ids to replies, e.g. {"C1": "Done."}');
    }
    for (const w of applyReplies(saved.threads, replies, round)) process.stderr.write(`plan-review: ${w}\n`);
  }
  let questions = [];
  if (opt.questions) {
    let raw;
    try { raw = JSON.parse(fs.readFileSync(opt.questions, 'utf8')); }
    catch (e) { die(`cannot read questions from ${opt.questions}: ${e.message}`); }
    try {
      const r = normalizeQuestions(raw);
      questions = r.questions;
      for (const w of r.warnings) process.stderr.write(`plan-review: ${w}\n`);
    } catch (e) {
      die(`invalid questions in ${opt.questions}: ${e.message}`);
    }
  }
  // Questions answered in an earlier round start with that answer.
  const answers = sanitizeAnswers(questions, saved.answers);
  const openThreads = saved.threads
    .filter((t) => t.status === 'open')
    .map((t) => ({ id: t.id, quote: t.quote, status: t.status, messages: t.messages, ...anchorThread(t, original) }));
  const resolvedThreads = saved.threads.filter((t) => t.status !== 'open');
  const nextId = Math.max(0, ...saved.threads.map((t) => idNum(t.id))) + 1;

  let done = false;
  let session;
  const finish = (result) => {
    if (done) return;
    done = true;
    let written = false;
    if (opt.write && result.status !== 'cancelled' && result.text !== original) {
      try {
        const out = crlf ? result.text.replace(/\n/g, '\r\n') : result.text;
        fs.writeFileSync(file, (bom ? '﻿' : '') + out);
        written = true;
      } catch (e) {
        process.stderr.write(`plan-review: could not write ${file}: ${e.message}\n`);
      }
    }
    // Answers to this round's questions replace earlier ones; answers to
    // questions that weren't asked again are kept.
    const savedAnswers = { ...saved.answers };
    for (const q of questions) {
      const a = result.answers?.[q.id];
      if (isAnswered(q, a)) savedAnswers[q.id] = { question: q.question, ...finalAnswer(q, a) };
      else delete savedAnswers[q.id];
    }
    let threadsFile = null;
    const hasContent = result.threads.length || Object.keys(savedAnswers).length;
    if (reviewFile && result.status !== 'cancelled' && (hasContent || fs.existsSync(reviewFile))) {
      try {
        saveReviewFile(reviewFile, {
          name, rounds: round, threads: [...resolvedThreads, ...result.threads], text: result.text, answers: savedAnswers,
        });
        threadsFile = reviewFile;
      } catch (e) {
        process.stderr.write(`plan-review: could not write ${reviewFile}: ${e.message}\n`);
      }
    }
    const report = buildReport({ ...result, original, file, name, written, round, threadsFile, questions });
    const json = JSON.stringify(report, null, 2) + '\n';
    if (opt.output) {
      try { fs.writeFileSync(opt.output, json); }
      catch (e) { process.stderr.write(`plan-review: could not write ${opt.output}: ${e.message}\n`); }
    }
    session?.close();
    const code = EXIT[report.status];
    process.stdout.write(opt.format === 'text' ? formatText(report) : json, () => process.exit(code));
  };

  const publicDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'public');
  try {
    session = await startServer({
      doc: { title: opt.title || name, name, path: file, original, round, nextId, threads: openThreads, questions, answers },
      publicDir,
      host: opt.host,
      port,
      publicUrl,
      graceMs: grace * 1000,
      onFinish: finish,
    });
  } catch (e) {
    if (e.code === 'EADDRINUSE') die(`port ${port} is already in use (is another review running?)`);
    if (e.code === 'EADDRNOTAVAIL') die(`cannot listen on ${opt.host}: no such address on this machine`);
    die(`could not start server: ${e.message}`);
  }

  const cancel = (reason) => () => finish({ status: 'cancelled', reason, ...session.draft() });
  process.on('SIGINT', cancel('interrupted'));
  process.on('SIGTERM', cancel('interrupted'));
  process.on('SIGHUP', cancel('interrupted'));
  if (timeout) setTimeout(cancel('timeout'), timeout * 1000).unref();

  process.stderr.write(`plan-review: reviewing ${fromStdin ? 'stdin' : file}\n`);
  if (!isLoopback(opt.host)) {
    process.stderr.write(`plan-review: listening on ${opt.host}:${session.port}; other machines that can reach it need the link below\n`);
  } else if (publicUrl) {
    process.stderr.write(`plan-review: listening on ${opt.host}:${session.port}; point your tunnel or proxy at it\n`);
  }
  process.stderr.write(`plan-review: open ${session.url}\n`);
  if (!opt['no-open'] && !remote) openBrowser(session.url);
}

main();
