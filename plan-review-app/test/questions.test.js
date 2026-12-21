import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { normalizeQuestions, sanitizeAnswers, isAnswered, missingRequired, finalAnswer } from '../public/questions.js';
import { startServer } from '../lib/server.js';

const { questions } = normalizeQuestions([
  { id: 'store', question: 'Where?', options: ['Redis', { label: 'Memcached', description: 'no atomics', recommended: true }], other: true },
  { question: ' Which tiers? ', options: ['Free', 'Pro', 'Enterprise'], multiSelect: true },
  { id: 'flag', question: 'Flag name', placeholder: 'rate_limit', required: false },
]);

test('questions are normalized with defaults', () => {
  assert.deepEqual(questions[0], {
    id: 'store', question: 'Where?', required: true, type: 'choice', multiSelect: false, other: true,
    options: [{ label: 'Redis' }, { label: 'Memcached', description: 'no atomics', recommended: true }],
  });
  assert.equal(questions[1].id, 'Q2');
  assert.equal(questions[1].question, 'Which tiers?');
  assert.equal(questions[1].multiSelect, true);
  assert.deepEqual(questions[2], { id: 'flag', question: 'Flag name', required: false, placeholder: 'rate_limit', type: 'text' });
  assert.deepEqual(normalizeQuestions({ questions: [] }), { questions: [], warnings: [] });
});

test('bad questions files are rejected with a reason', () => {
  const bad = (raw, re) => assert.throws(() => normalizeQuestions(raw), re);
  bad({}, /JSON array/);
  bad([{ options: ['a'] }], /needs a "question"/);
  bad([{ question: 'x', options: [] }], /non-empty array/);
  bad([{ question: 'x', options: ['a', 'a'] }], /two options are labelled "a"/);
  bad([{ question: 'x', options: [{ description: 'no label' }] }], /option 1 needs a "label"/);
  bad([{ question: 'x', multiSelect: true }], /need "options"/);
  bad([{ question: 'x', required: 'yes' }], /"required" must be true or false/);
  bad([{ id: 'a b', question: 'x' }], /"id" may only contain/);
  bad([{ id: 'a', question: 'x' }, { id: 'a', question: 'y' }], /two questions have the id "a"/);
  const { warnings } = normalizeQuestions([{ question: 'x', requried: true, options: [{ label: 'a', desc: '' }] }]);
  assert.deepEqual(warnings, ['question Q1: ignoring unknown field "requried"', 'question Q1: option 1: ignoring unknown field "desc"']);
});

test('answers are checked against the questions', () => {
  assert.deepEqual(sanitizeAnswers(questions, {
    store: { value: 'Postgres' },
    Q2: { value: ['Enterprise', 'Nope', 'Free'], other: 'Students' },
    flag: { value: 'rl', other: 'ignored' },
    unknown: { value: 'x' },
  }), {
    store: { value: null },
    Q2: { value: ['Free', 'Enterprise'] },
    flag: { value: 'rl' },
  });
  // Picking "Other" replaces a single choice.
  assert.deepEqual(sanitizeAnswers(questions, { store: { value: 'Redis', other: '' } }), { store: { value: null, other: '' } });
  assert.deepEqual(sanitizeAnswers(questions, null), {});
});

test('required questions need a real answer', () => {
  assert.deepEqual(missingRequired(questions, {}), ['store', 'Q2']);
  assert.equal(isAnswered(questions[0], { value: null, other: '  ' }), false);
  assert.equal(isAnswered(questions[0], { value: null, other: 'DynamoDB' }), true);
  assert.equal(isAnswered(questions[1], { value: [] }), false);
  assert.equal(isAnswered(questions[2], { value: ' ' }), false);
  assert.deepEqual(missingRequired(questions, { store: { value: 'Redis' }, Q2: { value: ['Pro'] } }), []);
  assert.deepEqual(finalAnswer(questions[2], { value: '  rl \n' }), { value: 'rl' });
  assert.deepEqual(finalAnswer(questions[0], { value: null, other: ' Dynamo ' }), { value: null, other: 'Dynamo' });
  assert.deepEqual(finalAnswer(questions[1], undefined), { value: [] });
});

// A review server for `questions`; submit() posts a decision to it.
async function serve() {
  const out = { result: null };
  const session = await startServer({
    doc: { title: 'p', name: 'p.md', path: null, original: 'x\n', round: 1, nextId: 1, threads: [], questions, answers: {} },
    publicDir: path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'public'),
    onFinish: (r) => { out.result = r; },
  });
  const token = new URL(session.url).searchParams.get('token');
  out.close = session.close;
  out.submit = async (body) => {
    const res = await fetch(new URL('api/submit', session.url), {
      method: 'POST',
      headers: { 'X-Review-Token': token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'x\n', ...body }),
    });
    await new Promise((r) => setTimeout(r, 20)); // the result is handed over once the response is sent
    return { status: res.status, body: await res.json() };
  };
  return out;
}

test('the server refuses to accept until required questions are answered', async () => {
  const s = await serve();
  try {
    let res = await s.submit({ status: 'accepted', answers: { store: { value: 'Redis' } } });
    assert.equal(res.status, 400);
    assert.match(res.body.error, /\(Q2\)/);
    assert.equal(s.result, null);
    res = await s.submit({ status: 'accepted', answers: { store: { value: 'Redis' }, Q2: { value: ['Pro'] } } });
    assert.equal(res.status, 200);
    assert.equal(s.result.status, 'accepted');
    assert.deepEqual(s.result.answers, { store: { value: 'Redis' }, Q2: { value: ['Pro'] } });
  } finally {
    s.close();
  }
});

test('requesting changes does not need answers', async () => {
  const s = await serve();
  try {
    assert.equal((await s.submit({ status: 'changes_requested' })).status, 200);
    assert.equal(s.result.status, 'changes_requested');
    assert.deepEqual(s.result.answers, {});
  } finally {
    s.close();
  }
});
