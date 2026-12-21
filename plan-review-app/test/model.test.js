import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mapRange } from '../public/editor.js';
import { analyze, listPrefix } from '../public/markdown.js';
import { buildReport, formatText } from '../lib/report.js';
import { normalizeQuestions } from '../public/questions.js';

test('comment anchors follow edits', () => {
  // anchor [10, 20)
  assert.deepEqual(mapRange(10, 20, 0, 5, 0), [5, 15]); // deletion before
  assert.deepEqual(mapRange(10, 20, 10, 10, 3), [13, 23]); // insertion at start: excluded
  assert.deepEqual(mapRange(10, 20, 20, 20, 3), [10, 20]); // insertion at end: excluded
  assert.deepEqual(mapRange(10, 20, 15, 15, 3), [10, 23]); // insertion inside
  assert.deepEqual(mapRange(10, 20, 8, 22, 4), [8, 12]); // replaced entirely
  assert.deepEqual(mapRange(10, 20, 5, 12, 1), [6, 14]); // overlaps start
  assert.deepEqual(mapRange(10, 20, 18, 25, 1), [10, 18]); // overlaps end
  assert.deepEqual(mapRange(10, 20, 10, 20, 0), [10, 10]); // deleted -> collapsed
});

test('markdown analysis', () => {
  const lines = ['# Title', '- a', '  - b', '- [x] done', '| A | B |', '|---|---|', '| 1 | 2 |', '```', '# not a heading', '```'];
  const info = analyze(lines);
  assert.deepEqual(info.map((i) => i.kind), ['h', 'li', 'li', 'li', 'tr', 'tsep', 'tr', 'fence', 'code', 'fence']);
  assert.equal(info[2].lvl, 1);
  assert.ok(info[3].cls.includes('done'));
  assert.deepEqual(info[6].cells.map((c) => lines[6].slice(c.s, c.e)), [' 1 ', ' 2 ']);
  const marks = analyze(['**b** *i* `c` [l](u)'])[0].marks.map((m) => m.c).sort();
  assert.deepEqual(marks, ['a', 'b', 'i', 'ic', 'mk', 'mk', 'mk', 'mk', 'mk', 'mk', 'mk', 'mk url'].sort());
  assert.equal(listPrefix('1. x').ordered, true);
  assert.equal(listPrefix('- - -'), null);
});

test('report attaches threads to the edited text and annotates the plan', () => {
  const original = 'one\ntwo\nthree\n';
  const text = 'one\n2\nthree\n';
  const r = buildReport({
    status: 'changes_requested', original, text, file: '/x/plan.md', name: 'plan.md', message: '  ok  ', round: 2,
    threads: [
      { id: 'C3', start: 6, end: 11, quote: 'three', status: 'open',
        messages: [{ author: 'reviewer', round: 2, text: 'why three?' }] },
      { id: 'C1', start: 4, end: 4, quote: 'two', status: 'open',
        messages: [{ author: 'reviewer', round: 1, text: 'was two' }, { author: 'agent', round: 2, text: 'renamed' }] },
      { id: 'C2', start: 0, end: 3, quote: 'one', status: 'resolved',
        messages: [{ author: 'reviewer', round: 1, text: 'fine' }] },
      { id: 'C4', start: 0, end: 3, quote: 'one', status: 'open', messages: [] },
    ],
  });
  assert.equal(r.modified, true);
  assert.equal(r.message, 'ok');
  assert.deepEqual(r.threads.map((t) => [t.id, t.line, t.quote, !!t.anchorDeleted, t.needsResponse]),
    [['C2', 1, 'one', false, false], ['C1', 2, 'two', true, false], ['C3', 3, 'three', false, true]]);
  assert.match(r.diff, /-two\n\+2/);
  assert.equal(r.annotated, [
    '1  one',
    '2  2',
    '   >>> [C1] on deleted text "two"',
    '   >>>   reviewer (round 1): was two',
    '   >>>   agent (round 2): renamed',
    '3  three',
    '   >>> [C3] on "three" (needs your response)',
    '   >>>   reviewer (round 2): why three?',
    '',
  ].join('\n'));
  const txt = formatText(r);
  assert.match(txt, /needing your response: 1 \(C3\)/);
  assert.match(txt, /Resolved: 1 \(C2\)/);
  assert.match(txt, /EDITED PLAN:/); // not written to a file
});

test('report includes the answers to the agent\'s questions', () => {
  const { questions } = normalizeQuestions([
    { id: 'store', question: 'Where?', options: ['Redis', 'Memcached'], other: true },
    { id: 'tiers', question: 'Which tiers?', options: ['Free', 'Pro'], multiSelect: true },
    { id: 'notify', question: 'Who to tell?' },
    { id: 'flag', question: 'Flag name', required: false },
  ]);
  const r = buildReport({
    status: 'accepted', original: 'x\n', text: 'x\n', file: null, name: 'plan.md', questions,
    answers: { store: { value: null, other: ' DynamoDB ' }, tiers: { value: ['Free', 'Pro'] }, notify: { value: '#api\nsupport\n' } },
  });
  assert.deepEqual(r.answers, [
    { id: 'store', question: 'Where?', required: true, answered: true, value: null, other: 'DynamoDB' },
    { id: 'tiers', question: 'Which tiers?', required: true, answered: true, value: ['Free', 'Pro'] },
    { id: 'notify', question: 'Who to tell?', required: true, answered: true, value: '#api\nsupport' },
    { id: 'flag', question: 'Flag name', required: false, answered: false, value: null },
  ]);
  const txt = formatText(r);
  assert.match(txt, /Follow the answers to your questions as you implement it\./);
  assert.match(txt, /Questions answered: 3 of 4\./);
  assert.ok(txt.includes([
    'ANSWERS TO YOUR QUESTIONS:',
    '[store] Where?',
    '    -> Other: DynamoDB',
    '[tiers] Which tiers?',
    '    -> Free',
    '    -> Pro',
    '[notify] Who to tell?',
    '    -> #api',
    '       support',
    '[flag] Flag name (optional)',
    '    -> (no answer)',
  ].join('\n')));
  // No questions: no answers section.
  const plain = buildReport({ status: 'accepted', original: 'x', text: 'x', file: null, name: 'plan.md' });
  assert.deepEqual(plain.answers, []);
  assert.doesNotMatch(formatText(plain), /ANSWERS|Questions answered/);
});
