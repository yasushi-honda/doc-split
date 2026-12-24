import { test } from 'node:test';
import assert from 'node:assert/strict';
import { applyCustomer, revertCustomer, type RenamePorts, type RenameRecord } from './driveFolderRenameRun';

const record: RenameRecord = {
  customerId: 'c1',
  expected: { name: '沢村恵', officialName: '澤村惠', furigana: 'サワムラメグミ' },
  folders: [{ id: 'F1', parentId: 'cm1', oldName: 'サ　沢村恵', newName: 'サ　澤村惠' }],
  files: [{ id: 'f1', oldName: 'a_沢村恵.pdf', newName: 'a_澤村惠.pdf' }],
  folderName: { from: undefined, to: '澤村惠' },
};

function fake(options: { fail?: string; masterChanged?: boolean; extraFolder?: string } = {}) {
  const names = new Map([['F1', 'サ　沢村恵'], ['f1', 'a_沢村恵.pdf']]);
  const claims: string[] = [];
  let folderName: string | undefined;
  const saved: RenameRecord[] = [];
  const ports: RenamePorts = {
    saveRecord: async (r) => void saved.push(r),
    getName: async (id) => names.get(id) ?? null,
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
  return { ports, names, claims, saved, folderName: () => folderName };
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
