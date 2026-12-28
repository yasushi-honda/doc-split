/**
 * `scripts/lib/auditNameOutput.ts` の単体テスト。
 * 実行ログにマスターの名前や ID を出さないことを固定する。
 *
 * 実行: cd scripts && npm test
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { describeError, formatMaster, idLabel, shouldShowNames } from './auditNameOutput';

const AUTO_ID = 'AbCdEfGhIjKlMnOpQrSt';
const entry = {
  id: 'サンプル事業所',
  name: 'サンプル事業所',
  data: { shortName: '略称A', aliases: ['別名B'], notes: '備考C', isDuplicate: true },
};

test('名前は --show-names を付けた手元の実行だけで出る', () => {
  assert.equal(shouldShowNames([], {}), false);
  assert.equal(shouldShowNames(['--show-names'], {}), true);
  assert.equal(shouldShowNames(['--show-names'], { GITHUB_ACTIONS: 'true' }), false);
  assert.equal(shouldShowNames(['--show-names'], { CI: 'true' }), false);
});

test('非表示時は name / shortName / aliases / notes / 名前を使った ID を出さない', () => {
  const out = formatMaster(entry, false).join('\n');
  for (const secret of ['サンプル事業所', '略称A', '別名B', '備考C']) {
    assert.ok(!out.includes(secret), secret);
  }
  assert.ok(out.includes('length=7'));
  assert.ok(out.includes('isDuplicate=true'));
});

// 20 文字の英数字でも自動採番とは限らない(事業所名を ID にする経路と、名前の上書きがある)
test('非表示時は ID を形にかかわらず出さず、実行内の番号にする', () => {
  for (const id of [AUTO_ID, 'TanakaClinicOsaka001', 'tanaka-clinic']) {
    const out = formatMaster({ ...entry, id }, false, 3).join('\n');
    assert.ok(!out.includes(id), id);
    assert.ok(out.includes('#3'));
    assert.ok(!idLabel(id, false, 3).includes(id));
    assert.equal(idLabel(id, true, 3), id);
  }
});

test('表示時は従来どおり全項目を出す', () => {
  const out = formatMaster(entry, true).join('\n');
  for (const value of ['サンプル事業所', '略称A', '別名B', '備考C']) {
    assert.ok(out.includes(value), value);
  }
});

test('非表示時のエラーは、本文を出さず種類だけにする', () => {
  const err = Object.assign(new Error('NOT_FOUND: masters/offices/items/サンプル事業所'), { code: 5 });
  assert.ok(!describeError(err, false).includes('サンプル事業所'));
  assert.ok(describeError(err, false).includes('5'));
  assert.ok(describeError(err, true).includes('サンプル事業所'));
});
