import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  applyCustomer,
  revertCustomer,
  selectUnfinished,
  selectForRollback,
  type RenamePorts,
  type RenameRecord,
} from './driveFolderRenameRun';

const record: RenameRecord = {
  customerId: 'c1',
  expected: { name: '沢村恵', officialName: '澤村惠', furigana: 'サワムラメグミ' },
  folders: [{ id: 'F1', parentId: 'cm1', oldName: 'サ　沢村恵', newName: 'サ　澤村惠' }],
  files: [{ id: 'f1', oldName: 'a_沢村恵.pdf', newName: 'a_澤村惠.pdf' }],
  folderName: { from: undefined, to: '澤村惠' },
};

function fake(
  options: {
    fail?: string;
    masterChanged?: boolean;
    extraFolder?: string;
    unverified?: boolean;
    current?: string;
    savedName?: string;
    createdSince?: boolean;
    furigana?: string;
    deleted?: string;
  } = {}
) {
  const names = new Map([['F1', 'サ　沢村恵'], ['f1', 'a_沢村恵.pdf']]);
  const claims: string[] = [];
  let folderName: string | undefined = options.current;
  const saved: RenameRecord[] = [];
  const statuses: string[] = [];
  const ports: RenamePorts = {
    saveRecord: async (r) => void saved.push(r),
    getMaster: async () => ({
      name: options.savedName ?? record.expected.name,
      furigana: options.furigana ?? record.expected.furigana,
      driveFolderName: folderName,
    }),
    startRevert: async () => void statuses.push('reverting'),
    hasFolderNamed: async () => !!options.createdSince,
    finishRecord: async (_id, status) => void statuses.push(status),
    verify: async () => !options.unverified,
    getName: async (id) => (options.deleted === id ? null : (names.get(id) ?? null)),
    rename: async (id, name) => {
      if (options.fail === id) throw new Error('drive failure');
      names.set(id, name);
    },
    findFolders: async (_parent, name) =>
      [...names].filter(([id, n]) => id.startsWith('F') && n === name).map(([id]) => id)
        .concat(options.extraFolder === name ? ['other'] : []),
    transferClaim: async (_p, from, to) => void claims.push(`${from}>${to}`),
    setFolderName: async (_id, value, expected) => {
      if (options.masterChanged && 'name' in expected) return false;
      if ('driveFolderName' in expected && expected.driveFolderName !== folderName) return false;
      folderName = value;
      return true;
    },
  };
  return { ports, names, claims, saved, statuses, folderName: () => folderName };
}

test('記録を残してから、フォルダ・claim・ファイル・欄の順に変える', async () => {
  const f = fake();
  assert.equal(await applyCustomer(record, f.ports), 'applied');
  assert.equal(f.saved.length, 1);
  assert.deepEqual([...f.names.values()], ['サ　澤村惠', 'a_澤村惠.pdf']);
  assert.deepEqual(f.claims, ['サ　沢村恵>サ　澤村惠']);
  assert.equal(f.folderName(), '澤村惠');
});

test('実行中にマスターが変わったら、すべて戻す', async () => {
  const f = fake({ masterChanged: true });
  assert.equal(await applyCustomer(record, f.ports), 'reverted');
  assert.deepEqual([...f.names.values()], ['サ　沢村恵', 'a_沢村恵.pdf']);
  assert.equal(f.folderName(), undefined);
  assert.equal(f.claims.at(-1), 'サ　澤村惠>サ　沢村恵');
});

test('途中でDriveが失敗したら、済んだ分を戻す', async () => {
  const f = fake({ fail: 'f1' });
  assert.equal(await applyCustomer(record, f.ports), 'reverted');
  assert.deepEqual([...f.names.values()], ['サ　沢村恵', 'a_沢村恵.pdf']);
});

test('巻き戻し: 適用後の値だけを戻し、もう一度実行しても変わらない', async () => {
  const f = fake();
  await applyCustomer(record, f.ports);
  await revertCustomer(record, f.ports);
  await revertCustomer(record, f.ports);
  assert.deepEqual([...f.names.values()], ['サ　沢村恵', 'a_沢村恵.pdf']);
  assert.equal(f.folderName(), undefined);
});

test('巻き戻し: 旧名のフォルダが別に増えていたら、戻さず中断する', async () => {
  const f = fake({ extraFolder: 'サ　沢村恵' });
  f.names.set('F1', 'サ　澤村惠');
  await assert.rejects(revertCustomer(record, f.ports), /folder-conflict/);
  assert.equal(f.names.get('F1'), 'サ　澤村惠');
});

test('巻き戻し: 記録と違う名前になっていたら中断する', async () => {
  const f = fake();
  f.names.set('F1', '別の名前');
  await assert.rejects(revertCustomer(record, f.ports), /unexpected-name/);
});

test('適用できた記録はapplied、戻した記録はrevertedになる', async () => {
  const ok = fake();
  await applyCustomer(record, ok.ports);
  assert.deepEqual(ok.statuses, ['applied']);
  const ng = fake({ unverified: true });
  assert.equal(await applyCustomer(record, ng.ports), 'reverted');
  assert.deepEqual(ng.statuses, ['reverting', 'reverted']);
});

test('戻せなかった記録は未完了のまま残る', async () => {
  const f = fake({ unverified: true, extraFolder: 'サ　沢村恵' });
  await assert.rejects(applyCustomer(record, f.ports), /folder-conflict/);
  assert.deepEqual(f.statuses, []);
});

const item = (customerId: string, status: 'pending' | 'applied' | 'reverting' | 'reverted') => ({ ...record, customerId, status });

test('引き継ぎでは、指定にかかわらず未完了の記録をすべて対象にする', () => {
  const items = [item('a', 'applied'), item('b', 'pending'), item('c', 'pending'), item('d', 'reverted')];
  assert.deepEqual(selectUnfinished(items).map((i) => i.customerId), ['b', 'c']);
});

test('巻き戻しの対象は戻していない記録。記録の無いIDを指定したら中断する', () => {
  const items = [item('a', 'applied'), item('b', 'pending'), item('d', 'reverted')];
  assert.deepEqual(selectForRollback(items).map((i) => i.customerId), ['a', 'b']);
  assert.deepEqual(selectForRollback(items, ['a']).map((i) => i.customerId), ['a']);
  assert.throws(() => selectForRollback(items, ['zz']), /no-record/);
});

test('手で変えられたファイル名は上書きせず、巻き戻しでも残す', async () => {
  const f = fake();
  f.names.set('f1', '手で直した.pdf');
  assert.equal(await applyCustomer(record, f.ports), 'applied');
  assert.equal(f.names.get('f1'), '手で直した.pdf');
  await revertCustomer(record, f.ports);
  assert.equal(f.names.get('f1'), '手で直した.pdf');
});

test('適用の直前にフォルダ名が変わっていたら、何も上書きしない', async () => {
  const f = fake();
  f.names.set('F1', '別の名前');
  assert.equal(await applyCustomer(record, f.ports), 'skipped');
  assert.equal(f.saved.length, 0);
  assert.equal(f.names.get('F1'), '別の名前');
  assert.equal(f.names.get('f1'), 'a_沢村恵.pdf');
});

test('巻き戻し: 欄が記録と違う値なら、Driveに触る前に中断する', async () => {
  const f = fake({ current: '別の正式表記' });
  f.names.set('F1', 'サ　澤村惠');
  await assert.rejects(revertCustomer(record, f.ports), /master-changed/);
  assert.equal(f.names.get('F1'), 'サ　澤村惠');
});

test('巻き戻しの途中の記録は、未完了として扱う', () => {
  assert.deepEqual(selectUnfinished([item('a', 'reverting'), item('b', 'applied')]).map((i) => i.customerId), ['a']);
});

test('巻き戻し: 保存名が変わっていたら、Driveは戻して欄は書き換えない', async () => {
  const f = fake({ savedName: '沢村花' });
  f.names.set('F1', 'サ　澤村惠');
  await revertCustomer(record, f.ports);
  assert.equal(f.names.get('F1'), 'サ　沢村恵');
  assert.equal(f.folderName(), undefined);
});

test('巻き戻し: 欄だけ設定した後に新名のフォルダができていたら中断する', async () => {
  const f = fake({ current: '澤村惠', createdSince: true });
  await assert.rejects(revertCustomer({ ...record, folders: [], files: [], newFolderName: 'サ　澤村惠' }, f.ports), /folder-conflict/);
  assert.equal(f.folderName(), '澤村惠');
});

test('フリガナが後から変わっていても、Driveと欄は揃えて戻す', async () => {
  const f = fake({ current: '澤村惠', furigana: 'サワムラ メグミ' });
  f.names.set('F1', 'サ　澤村惠');
  await revertCustomer(record, f.ports);
  assert.equal(f.names.get('F1'), 'サ　沢村恵');
  assert.equal(f.folderName(), undefined);
});

test('欄を消した改名の後で保存名が変わっていたら、古い欄の値は書き戻さない', async () => {
  const cleared = { ...record, folderName: { from: '澤村惠', to: undefined } };
  const f = fake({ savedName: '沢村花' });
  await revertCustomer(cleared, f.ports);
  assert.equal(f.folderName(), undefined);
});

test('削除されたファイルは飛ばして戻す', async () => {
  const f = fake({ current: '澤村惠', deleted: 'f1' });
  f.names.set('F1', 'サ　澤村惠');
  await revertCustomer(record, f.ports);
  assert.equal(f.folderName(), undefined);
});

test('新名のフォルダが計画の時点からあった利用者は、そのフォルダを理由に中断しない', async () => {
  const f = fake({ current: '澤村惠', createdSince: true });
  await revertCustomer({ ...record, folders: [], files: [], newFolderName: 'サ　澤村惠', newFolderExisted: true }, f.ports);
  assert.equal(f.folderName(), undefined);
});
