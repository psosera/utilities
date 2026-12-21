import { test } from 'node:test';
import assert from 'node:assert/strict';
import { diffText, unifiedDiff, DEL, EQ, INS } from '../public/diff.js';

const ops = (a, b) => diffText(a, b).map((o) => [o.op, o.text]);
const sides = (list) => [
  list.filter((o) => o.op !== INS).map((o) => o.text).join(''),
  list.filter((o) => o.op !== DEL).map((o) => o.text).join(''),
];

test('word replacement', () => {
  assert.deepEqual(ops('The quick brown fox', 'The quick red fox'),
    [[EQ, 'The quick '], [DEL, 'brown'], [INS, 'red'], [EQ, ' fox']]);
});

test('pure character insertions and deletions are refined', () => {
  assert.deepEqual(ops('one plan', 'one plans'), [[EQ, 'one plan'], [INS, 's']]);
  assert.deepEqual(ops('colour', 'color'), [[EQ, 'colo'], [DEL, 'u'], [EQ, 'r']]);
});

test('inserted and deleted words keep their leading space', () => {
  assert.deepEqual(ops('Redis so', 'Redis Cluster so'), [[EQ, 'Redis'], [INS, ' Cluster'], [EQ, ' so']]);
  assert.deepEqual(ops('a very big dog', 'a big dog'), [[EQ, 'a'], [DEL, ' very'], [EQ, ' big dog']]);
});

test('short equalities between changes are folded', () => {
  assert.deepEqual(ops('the big dog runs', 'a small cat runs'),
    [[DEL, 'the big dog'], [INS, 'a small cat'], [EQ, ' runs']]);
});

test('deleted and inserted lines align to line boundaries', () => {
  assert.deepEqual(ops('A\nB\nC\n', 'A\nC\n'), [[EQ, 'A\n'], [DEL, 'B\n'], [EQ, 'C\n']]);
  assert.deepEqual(ops('A\nC\n', 'A\nB\nC\n'), [[EQ, 'A\n'], [INS, 'B\n'], [EQ, 'C\n']]);
});

test('empty inputs', () => {
  assert.deepEqual(ops('', ''), []);
  assert.deepEqual(ops('', 'x'), [[INS, 'x']]);
  assert.deepEqual(ops('x', ''), [[DEL, 'x']]);
});

test('surrogate pairs are never split', () => {
  for (const o of diffText('a 😀 b', 'a 😃 b')) assert.ok(!/^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/.test(o.text));
});

test('random inputs round-trip', () => {
  let seed = 1;
  const rnd = (n) => ((seed = (seed * 1103515245 + 12345) % 2 ** 31), seed % n);
  const words = ['a', 'b', 'foo', ' ', '\n', '.', '- ', '**'];
  for (let i = 0; i < 2000; i++) {
    const mk = () => Array.from({ length: rnd(30) }, () => words[rnd(words.length)]).join('');
    const a = mk(), b = mk();
    assert.deepEqual(sides(diffText(a, b)), [a, b]);
  }
});

test('unified diff', () => {
  const d = unifiedDiff('a\nb\nc\n', 'a\nB\nc\n', { fromFile: 'x', toFile: 'y' });
  assert.equal(d, '--- x\n+++ y\n@@ -1,3 +1,3 @@\n a\n-b\n+B\n c\n');
  assert.equal(unifiedDiff('same', 'same'), '');
  assert.match(unifiedDiff('a', 'b'), /\\ No newline at end of file/);
  assert.match(unifiedDiff('', 'new\n'), /@@ -0,0 \+1,1 @@/);
});
