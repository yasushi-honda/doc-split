import { test } from 'node:test';
import assert from 'node:assert/strict';
import { planCustomerRename, type RenameInput, type MasterRow, type DocRow, type DriveFile } from './driveFolderRename';

const master = (over: Partial<MasterRow> = {}): MasterRow => ({
  id: 'c1', name: '沢村恵', furigana: 'サワムラメグミ', officialName: '澤村惠', ...over,
});
const doc = (over: Partial<DocRow> = {}): DocRow => ({
  id: 'd1', customerId: 'c1', customerName: '沢村恵', documentType: 'ケアプラン',
  displayFileName: 'ケアプラン_澤村惠.pdf', driveFileId: 'f1', ...over,
});
const file = (over: Partial<DriveFile> = {}): DriveFile => ({
  id: 'f1', name: 'ケアプラン_沢村恵.pdf', docId: 'd1', ...over,
});
const folder = (id: string, name: string, parentId = 'cm1') => ({ id, name, parentId });

function input(over: Partial<RenameInput> = {}): RenameInput {
  return {
    master: master(),
    otherMasters: [],
    segment: { type: 'customer', format: 'furiganaInitialSpaceName' },
    customerFolders: [folder('F1', 'サ　沢村恵')],
    filesByFolder: new Map([['F1', [file()]]]),
    docsById: new Map([['d1', doc()]]),
    outsideFiles: 0,
    ...over,
  };
}

const skipReason = (over: Partial<RenameInput>) => {
  const plan = planCustomerRename(input(over));
  return plan.kind === 'skip' ? plan.reason : plan.kind;
};

test('旧名のフォルダと、旧名で作ったファイルを改名する', () => {
  const plan = planCustomerRename(input());
  assert.equal(plan.kind, 'apply');
  if (plan.kind !== 'apply') return;
  assert.deepEqual(plan.folders, [{ id: 'F1', parentId: 'cm1', oldName: 'サ　沢村恵', newName: 'サ　澤村惠' }]);
  assert.deepEqual(plan.files, [{ id: 'f1', oldName: 'ケアプラン_沢村恵.pdf', newName: 'ケアプラン_澤村惠.pdf' }]);
  assert.deepEqual(plan.folderName, { from: undefined, to: '澤村惠' });
  assert.equal(plan.unresolvedFiles, 0);
});

test('改名し終えた利用者は変更なし', () => {
  assert.equal(skipReason({
    master: master({ driveFolderName: '澤村惠' }),
    customerFolders: [folder('F1', 'サ　澤村惠')],
    filesByFolder: new Map([['F1', [file({ name: 'ケアプラン_澤村惠.pdf' })]]]),
  }), 'unchanged');
});

test('中断後: フォルダが改名済みなら、残りのファイルと欄だけ直す', () => {
  const plan = planCustomerRename(input({ customerFolders: [folder('F1', 'サ　澤村惠')] }));
  assert.equal(plan.kind, 'apply');
  if (plan.kind !== 'apply') return;
  assert.deepEqual(plan.folders, []);
  assert.equal(plan.files.length, 1);
});

test('フォルダも出力もまだ無ければ、欄だけ設定する', () => {
  const plan = planCustomerRename(input({
    customerFolders: [], filesByFolder: new Map(), docsById: new Map([['d1', doc({ driveFileId: undefined })]]),
  }));
  assert.equal(plan.kind, 'apply');
  if (plan.kind !== 'apply') return;
  assert.deepEqual([plan.folders, plan.files, plan.folderName.to], [[], [], '澤村惠']);
});

test('正式表記を消した利用者は、元の名前に戻して欄を消す', () => {
  const plan = planCustomerRename(input({
    master: master({ officialName: undefined, driveFolderName: '澤村惠' }),
    customerFolders: [folder('F1', 'サ　澤村惠')],
    filesByFolder: new Map([['F1', [file({ name: 'ケアプラン_澤村惠.pdf' })]]]),
  }));
  assert.equal(plan.kind, 'apply');
  if (plan.kind !== 'apply') return;
  assert.equal(plan.folders[0]?.newName, 'サ　沢村恵');
  assert.deepEqual(plan.folderName, { from: '澤村惠', to: undefined });
});

test('同じフォルダ名になる利用者がいれば飛ばす', () => {
  assert.equal(skipReason({ otherMasters: [master({ id: 'c2', officialName: undefined })] }), 'name-collision');
  assert.equal(skipReason({ otherMasters: [master({ id: 'c2', name: '澤村惠', officialName: undefined })] }), 'name-collision');
});

test('フリガナが無ければ飛ばす', () => {
  assert.equal(skipReason({ master: master({ furigana: '' }) }), 'no-furigana');
});

test('改名先のフォルダが同じ親にあれば飛ばす(統合しない)', () => {
  assert.equal(skipReason({ customerFolders: [folder('F1', 'サ　沢村恵'), folder('F2', 'サ　澤村惠')] }), 'target-exists');
});

test('旧名のフォルダが同じ親に2つあれば飛ばす', () => {
  assert.equal(skipReason({ customerFolders: [folder('F1', 'サ　沢村恵'), folder('F2', 'サ　沢村恵')] }), 'duplicate-folders');
});

test('この利用者の書類だと確認できないフォルダがあれば飛ばす', () => {
  assert.equal(skipReason({
    customerFolders: [folder('F1', 'サ　沢村恵'), folder('F2', 'サ　沢村恵', 'cm2')],
    filesByFolder: new Map([['F1', [file()]], ['F2', [file({ id: 'm', docId: undefined })]]]),
  }), 'unattributed-folder');
});

test('別の利用者の書類や、持ち主の分からないDocSplitのファイルがあれば飛ばす', () => {
  const two = [file(), file({ id: 'f2', docId: 'd2' })];
  assert.equal(skipReason({
    filesByFolder: new Map([['F1', two]]),
    docsById: new Map([['d1', doc()], ['d2', doc({ id: 'd2', customerId: 'c9', driveFileId: 'f2' })]]),
  }), 'foreign-file');
  assert.equal(skipReason({ filesByFolder: new Map([['F1', two]]) }), 'foreign-file');
});

test('想定するフォルダの外に出力があれば飛ばす', () => {
  assert.equal(skipReason({ outsideFiles: 1 }), 'outside-folder');
  assert.equal(skipReason({ customerFolders: [], filesByFolder: new Map() }), 'outside-folder');
});

test('利用者IDなしの書類は、同じ名前ならこの利用者のものとする', () => {
  assert.equal(skipReason({ docsById: new Map([['d1', doc({ customerId: undefined })]]) }), 'apply');
});

test('生成した名前が表示ファイル名と違うファイルは未解決に数える', () => {
  const plan = planCustomerRename(input({ docsById: new Map([['d1', doc({ displayFileName: '手で直した名前.pdf' })]]) }));
  assert.equal(plan.kind, 'apply');
  if (plan.kind !== 'apply') return;
  assert.deepEqual([plan.files.length, plan.unresolvedFiles], [0, 1]);
});

test('改名先の名前のフォルダが同じ親に2つあれば、旧名が無くても飛ばす', () => {
  assert.equal(skipReason({
    customerFolders: [folder('F1', 'サ　澤村惠'), folder('F2', 'サ　澤村惠')],
    filesByFolder: new Map([['F1', [file()]], ['F2', [file()]]]),
  }), 'duplicate-folders');
});

test('同じ保存名の利用者が他にいれば、IDなしの書類を持ち主の根拠にしない', () => {
  assert.equal(skipReason({
    otherMasters: [master({ id: 'c2', officialName: undefined, furigana: 'タムラメグミ' })],
    docsById: new Map([['d1', doc({ customerId: undefined })]]),
  }), 'foreign-file');
});
