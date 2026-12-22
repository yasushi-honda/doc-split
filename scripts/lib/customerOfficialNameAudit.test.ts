/**
 * `scripts/lib/customerOfficialNameAudit.ts` の単体テスト(node:test、emulator不要)
 * 実行: cd scripts && npm test
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { auditCustomerOfficialName, summarizeDriveSettings } from './customerOfficialNameAudit';
import { foldKanjiVariants } from '../../shared/gaijiMap';

const masters = [
  { id: 'c1', name: '渡辺一郎', aliases: ['渡邉一郎'] }, // 別表記から旧字体が分かる
  { id: 'c2', name: '沢田花子' }, // 旧字体の可能性がある字を含む
  { id: 'c3', name: '山田太郎', aliases: ['山田タロウ'] }, // 対象外
  { id: 'c4', name: '渡辺二郎', aliases: ['渡邉二郎', '渡邊二郎'] }, // 候補が2つ
  { id: 'c5', name: '佐藤次郎' },
  { id: 'c6', name: '佐藤 次郎' }, // 同名(空白違い)
];
const docs = [
  { customerId: 'c1', customerName: '渡辺一郎', careManager: 'A', driveFileId: 'f1' },
  { customerId: 'c1', customerName: '渡辺一郎', careManager: 'B', driveFileId: 'f2' },
  { customerName: '沢田花子' }, // IDなし・同名1件
  { customerName: '佐藤次郎' }, // IDなし・候補外
  { customerId: 'c3', customerName: '山田太郎', driveFileId: 'f3' },
];

test('foldKanjiVariants は漢字1字の組だけを新字体へ寄せる', () => {
  assert.equal(foldKanjiVariants('渡邉﨑髙'), '渡辺崎高');
  assert.equal(foldKanjiVariants('㈱①ー'), '㈱①ー');
});

test('候補の利用者と書類を件数で数える', () => {
  const r = auditCustomerOfficialName(masters, docs);
  assert.equal(r.customers.total, 6);
  assert.equal(r.customers.recoverableFromAlias, 1);
  assert.equal(r.customers.ambiguousAlias, 1);
  assert.equal(r.customers.containsVariantTargetChar, 3); // c1, c2, c4
  assert.equal(r.customers.sameNameGroups, 1);
  assert.deepEqual(r.documentsOfCandidates, {
    total: 3,
    withoutCustomerId: 1,
    withoutCustomerIdAmbiguous: 0,
    driveExported: 2,
    customersExported: 1,
    customersExportedUnderMultipleCareManagers: 1,
  });
});

test('出力には氏名を含めない', () => {
  const json = JSON.stringify(auditCustomerOfficialName(masters, docs));
  for (const m of masters) assert.ok(!json.includes(m.name), '氏名が出力に含まれる');
  assert.ok(!/[一-龠]/.test(json));
});

test('Drive設定は階層の種類と挙動だけを出し、固定文字列は出さない', () => {
  const s = summarizeDriveSettings(
    { template: [{ type: 'fixed', value: '秘密の名前' }, { type: 'customer' }], rootFolderId: 'x' },
    { driveExport: true },
  );
  assert.deepEqual(s, {
    templateSegmentTypes: ['fixed', 'customer'],
    furiganaFallback: 'stop',
    driveExport: true,
    driveFolderClaimRead: false,
  });
});
