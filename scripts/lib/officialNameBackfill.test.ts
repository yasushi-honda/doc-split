import { test } from 'node:test';
import assert from 'node:assert/strict';
import { planOfficialNameFileName, formatDocLine, formatOfficialNameSummary } from './officialNameBackfill';

// 2026-07-01 00:00 JST
const jst0701 = { seconds: Date.UTC(2026, 5, 30, 15) / 1000 };
const base = {
  documentType: '請求書',
  customerName: '沢村恵',
  officeName: '北事業所',
  fileDate: jst0701,
  displayFileName: '請求書_北事業所_20260701_沢村恵.pdf',
};

test('新字体名で作られた値は、同じ日付のまま正式表記にする', () => {
  assert.deepEqual(planOfficialNameFileName(base, '澤村惠'), {
    kind: 'update',
    next: '請求書_北事業所_20260701_澤村惠.pdf',
  });
});

test('日付の出どころがfileDateFormattedの値も対象にし、その日付を保つ', () => {
  const doc = { ...base, fileDateFormatted: '2026/06/15', displayFileName: '請求書_北事業所_20260615_沢村恵.pdf' };
  assert.deepEqual(planOfficialNameFileName(doc, '澤村惠'), {
    kind: 'update',
    next: '請求書_北事業所_20260615_澤村惠.pdf',
  });
});

test('すでに正式表記なら何もしない(再実行で変わらない)', () => {
  const doc = { ...base, displayFileName: '請求書_北事業所_20260701_澤村惠.pdf' };
  assert.deepEqual(planOfficialNameFileName(doc, '澤村惠'), { kind: 'already' });
});

test('手で直した値・日付が合わない値・値なしは触らない', () => {
  for (const displayFileName of ['沢村恵さん請求書.pdf', '請求書_北事業所_20200101_沢村恵.pdf', undefined]) {
    assert.deepEqual(planOfficialNameFileName({ ...base, displayFileName }, '澤村惠'), { kind: 'mismatch' });
  }
});

test('出力は書類IDと件数だけで、氏名とファイル名を含まない', () => {
  const lines = [
    formatDocLine('CHANGE', 'doc-1'),
    ...formatOfficialNameSummary({ update: 2, already: 1, mismatch: 3, conflict: 0 }, true),
    ...formatOfficialNameSummary({ update: 2, already: 1, mismatch: 3, conflict: 1 }, false),
  ].join('\n');
  assert.ok(lines.includes('doc-1'));
  assert.ok(lines.includes('不一致で残した: 3件'));
  assert.ok(!/沢村|澤村|\.pdf/.test(lines));
});
