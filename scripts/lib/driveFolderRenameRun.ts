/**
 * 1利用者分の改名の適用と巻き戻し(ADR-0034 PR4)。Drive・Firestoreは呼び出し元がportsで渡す。
 * 途中で失敗した利用者は戻す。戻せなければ例外を投げ、呼び出し元は一時停止を残す。
 */
import type { FileRename, FolderRename } from './driveFolderRename';

export interface MasterGuard {
  name?: string;
  officialName?: string;
  furigana?: string;
  driveFolderName?: string;
}

export interface RenameRecord {
  customerId: string;
  /** 計画を作った時点のマスターの値 */
  expected: MasterGuard;
  folders: FolderRename[];
  files: FileRename[];
  folderName: { from: string | undefined; to: string | undefined };
}

/** pendingは適用の途中。pendingが残る間は、一時停止を解除しない */
export type RecordStatus = 'pending' | 'applied' | 'reverted';
export type StoredRecord = RenameRecord & { status: RecordStatus };

export interface RenamePorts {
  /** pendingとして保存する */
  saveRecord(record: RenameRecord): Promise<void>;
  finishRecord(customerId: string, status: 'applied' | 'reverted'): Promise<void>;
  /** 出力と同じ名前で、改名したフォルダだけが見つかるか */
  verify(record: RenameRecord): Promise<boolean>;
  getName(id: string): Promise<string | null>;
  /** 今のdriveFolderName */
  getFolderName(customerId: string): Promise<string | undefined>;
  rename(id: string, name: string): Promise<void>;
  /** 親の直下にある同名フォルダのID */
  findFolders(parentId: string, name: string): Promise<string[]>;
  transferClaim(parentId: string, oldName: string, newName: string, folderId: string): Promise<void>;
  /** expectedに挙げた項目がすべて今の値と同じときだけ書く */
  setFolderName(customerId: string, value: string | undefined, expected: MasterGuard): Promise<boolean>;
}

export class RevertError extends Error {
  constructor(reason: 'unexpected-name' | 'folder-conflict' | 'master-changed' | 'no-record') {
    // 名前は利用者名を含むため、メッセージに入れない
    super(`revert blocked: ${reason}`);
    this.name = 'RevertError';
  }
}

/**
 * @returns 'applied' すべて適用した / 'reverted' 途中で失敗したので元に戻した /
 *   'skipped' 計画の後にフォルダ名が変わっていたので何も書いていない
 */
export async function applyCustomer(
  record: RenameRecord,
  ports: RenamePorts
): Promise<'applied' | 'reverted' | 'skipped'> {
  for (const folder of record.folders) {
    if ((await ports.getName(folder.id)) !== folder.oldName) return 'skipped';
  }
  await ports.saveRecord(record);
  try {
    // Driveの画面での手操作は止められないので、変える直前にもう一度名前を確かめる
    for (const folder of record.folders) {
      if ((await ports.getName(folder.id)) !== folder.oldName) throw new RevertError('unexpected-name');
      await ports.rename(folder.id, folder.newName);
      await ports.transferClaim(folder.parentId, folder.oldName, folder.newName, folder.id);
    }
    for (const file of record.files) {
      if ((await ports.getName(file.id)) === file.oldName) await ports.rename(file.id, file.newName);
    }
    const named =
      record.folderName.from === record.folderName.to ||
      (await ports.setFolderName(record.customerId, record.folderName.to, record.expected));
    if (named && (await ports.verify(record))) {
      await ports.finishRecord(record.customerId, 'applied');
      return 'applied';
    }
  } catch (error) {
    console.error(`  適用に失敗したため戻します: ${record.customerId} ${(error as Error).name}`);
  }
  await revertCustomer(record, ports);
  await ports.finishRecord(record.customerId, 'reverted');
  return 'reverted';
}

export const selectUnfinished = <T extends StoredRecord>(items: readonly T[]): T[] =>
  items.filter((i) => i.status === 'pending');

export function selectForRollback<T extends StoredRecord>(items: readonly T[], customerIds?: readonly string[]): T[] {
  if (customerIds?.some((id) => !items.some((i) => i.customerId === id))) throw new RevertError('no-record');
  return items.filter((i) => i.status !== 'reverted' && (!customerIds || customerIds.includes(i.customerId)));
}

/** 今の値が適用後と一致するものだけを戻す。適用前の値のものは何もしない(繰り返し実行できる) */
export async function revertCustomer(record: RenameRecord, ports: RenamePorts): Promise<void> {
  // 先に全項目を確かめ、戻せないものがあれば何も書かない。手で変えられたファイル名はそのまま残す
  for (const folder of record.folders) {
    const name = await ports.getName(folder.id);
    if (name !== folder.oldName && name !== folder.newName) throw new RevertError('unexpected-name');
  }
  const { from, to } = record.folderName;
  const current = from === to ? from : await ports.getFolderName(record.customerId);
  // 欄なし(undefined)は、名前の変更で画面が消した場合。Driveは戻し、欄は書かない
  if (current !== from && current !== to && current !== undefined) throw new RevertError('master-changed');
  for (const folder of record.folders) {
    for (const name of [folder.oldName, folder.newName]) {
      const others = (await ports.findFolders(folder.parentId, name)).filter((id) => id !== folder.id);
      if (others.length > 0) throw new RevertError('folder-conflict');
    }
  }

  for (const folder of record.folders) {
    if ((await ports.getName(folder.id)) === folder.newName) await ports.rename(folder.id, folder.oldName);
    await ports.transferClaim(folder.parentId, folder.newName, folder.oldName, folder.id);
  }
  for (const file of record.files) {
    if ((await ports.getName(file.id)) === file.newName) await ports.rename(file.id, file.oldName);
  }
  if (from === to || current !== to) return;
  if (!(await ports.setFolderName(record.customerId, from, { driveFolderName: to }))) {
    throw new RevertError('master-changed');
  }
}
