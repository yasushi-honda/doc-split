import { test } from 'node:test';
import assert from 'node:assert/strict';
import { planOfficialNamesFromAliases, formatPlanLine, formatAliasSummary, formatUpdateTime } from './officialNameFromAliases';

const one = (master: Record<string, unknown>) =>
  planOfficialNamesFromAliases([{ id: 'a', ...master }]).targets;

test('旧字体の別表記が1つなら、その表記(空白は元のまま)を正式表記にする', () => {
  assert.deepEqual(one({ name: '沢村 恵', aliases: ['さわむら', '澤村 惠'] }), [{ id: 'a', officialName: '澤村 惠' }]);
});

test('保存名に空白があれば、空白のある別表記を選ぶ', () => {
  assert.deepEqual(one({ name: '沢村 恵', aliases: ['澤村惠', '澤村　惠'] }), [{ id: 'a', officialName: '澤村 惠' }]);
});

test('設定済みの利用者は変えない', () => {
  assert.deepEqual(one({ name: '沢村恵', officialName: '澤村恵', aliases: ['澤村惠'] }), []);
});

test('旧字体の候補が2つ以上なら設定しない', () => {
  const plan = planOfficialNamesFromAliases([{ id: 'a', name: '沢村恵', aliases: ['澤村恵', '沢村惠'] }]);
  assert.deepEqual(plan.targets, []);
  assert.equal(plan.ambiguous, 1);
});

test('別人の表記・空白だけの違い・別表記なし・非文字列は対象外', () => {
  for (const master of [
    { name: '沢村恵', aliases: ['沢村恵子', '田村恵'] },
    { name: '沢村 恵', aliases: ['沢村恵'] },
    { name: '沢村恵' },
    { name: '沢村恵', aliases: [1, null] },
    { aliases: ['澤村惠'] },
  ]) {
    assert.deepEqual(one(master), []);
  }
});

test('学習で追加された別表記は根拠にしない', () => {
  const plan = planOfficialNamesFromAliases(
    [{ id: 'a', name: '沢村恵', aliases: ['澤村恵'] }],
    new Map([['a', new Set(['澤村恵'])]])
  );
  assert.deepEqual(plan.targets, []);
  assert.equal(plan.learnedOnly, 1);
});

test('読めない字を含む別表記は書かない', () => {
  assert.deepEqual(one({ name: '沢村\uFFFD', aliases: ['澤村\uFFFD'] }), []);
});

test('戻し用の時刻は丸めずに秒とナノ秒で出す', () => {
  assert.equal(formatUpdateTime({ seconds: 1766559600, nanoseconds: 1234000 }), '1766559600.001234000');
});

test('出力は利用者IDと件数だけで、氏名を含まない', () => {
  const lines = [
    formatPlanLine('SET', 'cust-1'),
    ...formatAliasSummary({ target: 2, ambiguous: 1, learnedOnly: 0, updated: 0, conflict: 0 }, true),
    ...formatAliasSummary({ target: 2, ambiguous: 0, learnedOnly: 2, updated: 1, conflict: 1 }, false),
  ].join('\n');
  assert.ok(lines.includes('cust-1'));
  assert.ok(lines.includes('対象: 2件'));
  assert.ok(!/沢村|澤村/.test(lines));
});
