import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { anchorThread, applyReplies, loadReviewFile, saveReviewFile } from '../lib/threads.js';

const thread = (quote, context = {}, line = 1) => ({ id: 'C1', quote, context, line, status: 'open', messages: [] });
const at = (text, t) => {
  const { start, end } = anchorThread(t, text);
  return [start, end, text.slice(start, end)];
};

test('threads re-anchor by quote, using context to pick between repeats', () => {
  const text = 'Use Redis for caching.\nUse Redis for rate limits.\n';
  assert.deepEqual(at(text, thread('Redis', { before: 'Use ', after: ' for rate' })), [27, 32, 'Redis']);
  assert.deepEqual(at(text, thread('Redis', { before: 'Use ', after: ' for caching' })), [4, 9, 'Redis']);
  // No context: the occurrence nearest the old line wins.
  assert.deepEqual(at(text, thread('Redis', {}, 2)), [27, 32, 'Redis']);
});

test('threads survive re-wrapped text and detach when the quote is gone', () => {
  const text = 'limits are shared\n  across all pods\nend\n';
  assert.deepEqual(at(text, thread('shared across all')), [11, 30, 'shared\n  across all']);
  assert.deepEqual(at(text, thread('memcached', {}, 3)), [36, 36, '']);
});

test('agent replies go to open threads only', () => {
  const threads = [
    { id: 'C1', status: 'open', messages: [{ author: 'reviewer', round: 1, text: 'x' }] },
    { id: 'C2', status: 'resolved', messages: [{ author: 'reviewer', round: 1, text: 'y' }] },
  ];
  const warnings = applyReplies(threads, { c1: ' Done. ', C2: 'late', C9: 'who?', C1x: '' }, 2, 5);
  assert.deepEqual(threads[0].messages[1], { author: 'agent', round: 2, text: 'Done.', created: 5 });
  assert.equal(threads[1].messages.length, 1);
  assert.equal(warnings.length, 3);
  // Passing the same replies again doesn't duplicate them.
  assert.deepEqual(applyReplies(threads, { C1: 'Done.' }, 3), ['C1 already has this reply; skipping it']);
  assert.equal(threads[0].messages.length, 2);
});

test('review file round-trips and refreshes quotes from the final text', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'plan-review-'));
  const file = path.join(dir, 'plan.md.review.json');
  try {
    assert.deepEqual(loadReviewFile(file), { rounds: 0, threads: [], answers: {} });
    const text = 'alpha\nbeta gamma\n';
    saveReviewFile(file, {
      name: 'plan.md', rounds: 1, text,
      threads: [{ id: 'C1', status: 'open', start: 6, end: 10, quote: 'old', messages: [{ author: 'reviewer', round: 1, text: 'hm', created: 0 }] }],
      answers: { store: { question: 'Where?', value: null, other: 'DynamoDB' }, tiers: { question: 'Which?', value: ['Pro'] } },
    });
    const loaded = loadReviewFile(file);
    assert.equal(loaded.rounds, 1);
    assert.deepEqual(loaded.threads[0], {
      id: 'C1', status: 'open', quote: 'beta', line: 2,
      context: { before: 'alpha\n', after: ' gamma\n' },
      messages: [{ author: 'reviewer', round: 1, text: 'hm', created: 0 }],
    });
    assert.deepEqual(loaded.answers, {
      store: { question: 'Where?', value: null, other: 'DynamoDB' },
      tiers: { question: 'Which?', value: ['Pro'] },
    });
    fs.writeFileSync(file, '{"nope": true}');
    assert.throws(() => loadReviewFile(file), /not a plan-review file/);
  } finally {
    fs.rmSync(dir, { recursive: true });
  }
});
