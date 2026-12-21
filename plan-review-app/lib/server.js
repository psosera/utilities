// Local HTTP server for one review session. Binds to loopback only and
// requires a random per-session token for every API call.

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import os from 'node:os';
import { sanitizeAnswers, missingRequired } from '../public/questions.js';

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
};
const MAX_BODY = 32 * 1024 * 1024;

export const isLoopback = (host) => host === 'localhost' || host === '::1' || /^127\./.test(host);
const isWildcard = (host) => host === '0.0.0.0' || host === '::';

/**
 * Start a review server.
 *
 * By default it only answers requests addressed to localhost. When it is bound
 * to another interface or given a `publicUrl` (tailnet, tunnel, reverse proxy)
 * it accepts any Host header and relies on the per-session token instead.
 * `graceMs` is how long the page may be disconnected before the review counts
 * as cancelled (0 = never).
 * @returns {Promise<{url: string, close: () => void, draft: () => object}>}
 */
export function startServer({ doc, publicDir, host = '127.0.0.1', port = 0, publicUrl = null, graceMs = 5000, onFinish }) {
  doc = { questions: [], answers: {}, ...doc };
  const token = crypto.randomBytes(18).toString('base64url');
  const remote = !isLoopback(host) || !!publicUrl;
  const pub = publicUrl ? new URL(publicUrl) : null;
  const basePath = pub ? pub.pathname.replace(/\/+$/, '') : '';
  const files = new Map();
  for (const f of fs.readdirSync(publicDir)) {
    const type = TYPES[path.extname(f)];
    if (type) files.set('/' + f, { file: path.join(publicDir, f), type });
  }
  files.set('/', files.get('/index.html'));

  let draft = null;
  let finished = false;
  const clients = new Set();
  let everConnected = false;
  let graceTimer = null;

  const finish = (result) => {
    if (finished) return;
    finished = true;
    clearTimeout(graceTimer);
    onFinish(result);
  };

  const send = (res, status, body, headers = {}) => {
    const data = typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body);
    res.writeHead(status, {
      'Content-Type': typeof body === 'object' && !Buffer.isBuffer(body) ? 'application/json' : 'text/plain; charset=utf-8',
      'Cache-Control': 'no-store',
      'Referrer-Policy': 'no-referrer',
      ...headers,
    });
    res.end(data);
  };

  const readJson = (req) => new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY) { reject(new Error('Request too large')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')); }
      catch (e) { reject(e); }
    });
    req.on('error', reject);
  });

  const authorized = (req, url) => {
    const t = req.headers['x-review-token'] || url.searchParams.get('token') || '';
    const a = Buffer.from(String(t)), b = Buffer.from(token);
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  };

  // Local mode defends against DNS rebinding with a Host allow-list. Every
  // mode rejects cross-site requests by checking Origin.
  const hostAllowed = (req) => {
    if (remote) return true;
    const p = server.address().port;
    return [`127.0.0.1:${p}`, `localhost:${p}`, `[::1]:${p}`].includes(req.headers.host);
  };
  const originAllowed = (req) => {
    const origin = req.headers.origin;
    if (!origin) return true;
    let o;
    try { o = new URL(origin); } catch { return false; }
    return [req.headers.host, req.headers['x-forwarded-host'], pub?.host].includes(o.host);
  };

  const server = http.createServer(async (req, res) => {
    if (!hostAllowed(req) || !originAllowed(req)) return send(res, 403, 'Forbidden');
    const url = new URL(req.url, 'http://localhost');
    // Accept paths with or without the public URL's prefix, so proxies that
    // strip it and proxies that keep it both work.
    if (basePath && (url.pathname === basePath || url.pathname.startsWith(basePath + '/'))) {
      url.pathname = url.pathname.slice(basePath.length) || '/';
    }

    if (req.method === 'GET' && !url.pathname.startsWith('/api/')) {
      const f = files.get(url.pathname);
      if (!f) return send(res, 404, 'Not found');
      return send(res, 200, fs.readFileSync(f.file), {
        'Content-Type': f.type,
        'Content-Security-Policy': "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:",
        'X-Content-Type-Options': 'nosniff',
      });
    }

    if (!authorized(req, url)) return send(res, 401, { error: 'Invalid session token' });

    try {
      if (req.method === 'GET' && url.pathname === '/api/doc') {
        return send(res, 200, { ...doc, draft });
      }
      if (req.method === 'GET' && url.pathname === '/api/events') {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-store, no-transform',
          'X-Accel-Buffering': 'no',
          Connection: 'keep-alive',
        });
        res.write('retry: 1000\n\n');
        clients.add(res);
        everConnected = true;
        clearTimeout(graceTimer);
        const ping = setInterval(() => res.write(': ping\n\n'), 15000);
        req.on('close', () => {
          clearInterval(ping);
          clients.delete(res);
          // The tab was closed, is reloading, or lost the network: give it a
          // moment to come back.
          if (!clients.size && !finished && graceMs > 0) {
            clearTimeout(graceTimer);
            graceTimer = setTimeout(() => {
              if (!clients.size) finish({ status: 'cancelled', reason: 'closed', ...draftState() });
            }, graceMs);
          }
        });
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/draft') {
        const body = await readJson(req);
        draft = sanitize(body);
        return send(res, 200, { ok: true });
      }
      if (req.method === 'POST' && url.pathname === '/api/submit') {
        const body = await readJson(req);
        if (!['accepted', 'changes_requested'].includes(body.status)) return send(res, 400, { error: 'Bad status' });
        const result = { status: body.status, ...sanitize(body) };
        // The page blocks Accept too; this keeps a plan with unanswered
        // required questions from being accepted by any other route.
        const missing = body.status === 'accepted' ? missingRequired(doc.questions, result.answers) : [];
        if (missing.length) return send(res, 400, { error: `Answer the required questions first (${missing.join(', ')})` });
        res.on('finish', () => finish(result));
        return send(res, 200, { ok: true });
      }
      return send(res, 404, { error: 'Not found' });
    } catch (e) {
      return send(res, 400, { error: String(e.message || e) });
    }
  });

  // Threads from earlier rounds keep their messages as loaded; the page can
  // only add (or edit) the reviewer's messages for this round.
  const known = new Map(doc.threads.map((t) => [t.id, t]));
  const sanitizeThreads = (list) => {
    const out = [];
    const seen = new Set();
    for (const t of Array.isArray(list) ? list : []) {
      if (!t || typeof t.id !== 'string' || !/^C\d+$/.test(t.id) || seen.has(t.id)) continue;
      seen.add(t.id);
      const prior = known.get(t.id)?.messages ?? [];
      const added = (Array.isArray(t.messages) ? t.messages.slice(prior.length) : [])
        .filter((m) => m && typeof m.text === 'string' && m.text.trim())
        .map((m) => ({ author: 'reviewer', round: doc.round, text: m.text, created: Number(m.created) || Date.now() }));
      const messages = [...prior, ...added];
      if (!messages.length) continue;
      out.push({
        id: t.id,
        quote: typeof t.quote === 'string' ? t.quote : '',
        start: Number(t.start) || 0,
        end: Number(t.end) || 0,
        status: t.status === 'resolved' ? 'resolved' : 'open',
        messages,
      });
    }
    for (const t of doc.threads) if (!seen.has(t.id)) out.push(t);
    return out;
  };

  const sanitize = (body) => ({
    text: typeof body.text === 'string' ? body.text : doc.original,
    message: typeof body.message === 'string' ? body.message : '',
    threads: sanitizeThreads(body.threads),
    answers: sanitizeAnswers(doc.questions, body.answers),
  });

  const draftState = () => (draft ? { ...draft } : { text: doc.original, threads: doc.threads, message: '', answers: doc.answers });

  return new Promise((resolve, reject) => {
    server.on('error', reject);
    server.listen(port, host, () => {
      const { port: p } = server.address();
      let base;
      if (pub) base = pub.origin + basePath;
      else {
        const name = isWildcard(host) ? os.hostname() : host;
        base = `http://${name.includes(':') ? `[${name}]` : name}:${p}`;
      }
      resolve({
        url: `${base}/?token=${token}`,
        port: p,
        remote,
        draft: draftState,
        everConnected: () => everConnected,
        close: () => {
          for (const c of clients) c.end();
          server.close();
        },
      });
    });
  });
}
