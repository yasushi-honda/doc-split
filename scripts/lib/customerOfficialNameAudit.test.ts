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
    customersExportedWithMultipleCareManagersInFirestore: 1,
  });
});

test('戻り値の葉はすべて数値(氏名・ID・担当名が混ざらない)', () => {
  const assertOnlyNumbers = (v: unknown): void => {
    if (typeof v === 'number') return;
    assert.ok(v && typeof v === 'object' && !Array.isArray(v), '数値以外が出力に含まれる');
    Object.values(v).forEach(assertOnlyNumbers);
  };
  assertOnlyNumbers(auditCustomerOfficialName(masters, docs));
});

test('IDなしの書類は、旧字体と空白の違いを越えて突き合わせる', () => {
  const r = auditCustomerOfficialName(
    [{ id: 'a', name: '渡辺一郎', aliases: ['渡邉一郎'] }],
    [{ customerName: '渡邉 一郎', driveFileId: 'f' }],
  );
  assert.equal(r.documentsOfCandidates.total, 1);
  assert.equal(r.documentsOfCandidates.withoutCustomerId, 1);
  assert.equal(r.documentsOfCandidates.customersExported, 1);
});

test('同名の組は、今の数え方と新旧を寄せた数え方の両方を出す', () => {
  const r = auditCustomerOfficialName(
    [{ id: 'a', name: '渡辺一郎' }, { id: 'b', name: '渡邉一郎' }],
    [{ customerName: '渡辺一郎' }],
  );
  assert.equal(r.customers.sameNameGroups, 0);
  assert.equal(r.customers.sameNameGroupsIgnoringVariants, 1);
  assert.equal(r.documentsOfCandidates.withoutCustomerIdAmbiguous, 1);
});

test('Drive設定の既知の値はそのまま出す', () => {
  const types = ['fixed', 'careManager', 'customer', 'documentCategory', 'date'];
  assert.deepEqual(
    summarizeDriveSettings(
      { template: types.map((type) => ({ type })), furiganaFallback: 'useNameInitial' },
      { driveFolderClaimRead: true },
    ),
    {
      templateSegmentTypes: types,
      furiganaFallback: 'useNameInitial',
      driveExport: false,
      driveFolderClaimRead: true,
    },
  );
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

test('同名で特定できない書類は、利用者単位の件数に入れない', () => {
  const r = auditCustomerOfficialName(
    [{ id: 'a', name: '沢田花子' }, { id: 'b', name: '沢田 花子' }],
    [{ customerName: '沢田花子', driveFileId: 'f' }],
  );
  assert.equal(r.documentsOfCandidates.driveExported, 1);
  assert.equal(r.documentsOfCandidates.customersExported, 0);
});

test('保存名がすでに旧字体なら、新字体の別表記は回収候補にしない', () => {
  const r = auditCustomerOfficialName([{ id: 'a', name: '渡邉一郎', aliases: ['渡辺一郎'] }], []);
  assert.equal(r.customers.recoverableFromAlias, 0);
});

test('担当ケアマネ名の空白違いは同じ担当とみなす', () => {
  const r = auditCustomerOfficialName(
    [{ id: 'a', name: '沢田花子' }],
    [
      { customerId: 'a', careManager: '田中 一', driveFileId: 'f1' },
      { customerId: 'a', careManager: '田中一', driveFileId: 'f2' },
    ],
  );
  assert.equal(r.documentsOfCandidates.customersExportedWithMultipleCareManagersInFirestore, 0);
});

test('Drive設定が想定外の形でも、値をそのまま出さない', () => {
  assert.deepEqual(
    summarizeDriveSettings({ template: [{ type: '秘密' }, null], furiganaFallback: '秘密' }, {}),
    {
      templateSegmentTypes: ['invalid', 'invalid'],
      furiganaFallback: 'invalid',
      driveExport: false,
      driveFolderClaimRead: false,
    },
  );
  assert.deepEqual(summarizeDriveSettings({ template: '秘密' }, {}).templateSegmentTypes, ['invalid']);
});

test('旧字体が一部混じる保存名でも、別表記を回収候補にする', () => {
  const r = auditCustomerOfficialName([{ id: 'a', name: '渡邉高子', aliases: ['渡邉髙子'] }], []);
  assert.equal(r.customers.recoverableFromAlias, 1);
});

test('担当ケアマネが空の書類は、担当の数に数えない', () => {
  const r = auditCustomerOfficialName(
    [{ id: 'a', name: '沢田花子' }],
    [
      { customerId: 'a', careManager: '田中一', driveFileId: 'f1' },
      { customerId: 'a', careManager: ' ', driveFileId: 'f2' },
    ],
  );
  assert.equal(r.documentsOfCandidates.customersExported, 1);
  assert.equal(r.documentsOfCandidates.customersExportedWithMultipleCareManagersInFirestore, 0);
});

test('正式表記の設定済み件数は、空欄と文字列以外を数えない', () => {
  const r = auditCustomerOfficialName(
    [
      { id: 'a', name: '沢村恵', officialName: '澤村惠' },
      { id: 'b', name: '田中太郎', officialName: '' },
      { id: 'c', name: '山田花子', officialName: null },
      { id: 'd', name: '佐藤一郎' },
    ],
    [],
  );
  assert.equal(r.customers.officialNameSet, 1);
});

test('フリガナが空の利用者を数える(空白だけ・文字列以外を含む)', () => {
  const r = auditCustomerOfficialName(
    [
      { id: 'a', name: '甲', furigana: 'コウ' },
      { id: 'b', name: '乙', furigana: '　' },
      { id: 'c', name: '丙' },
      { id: 'd', name: '丁', furigana: 1 },
    ],
    [],
  );
  assert.equal(r.customers.furiganaEmpty, 3);
});
