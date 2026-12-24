/**
 * Driveの利用者フォルダと出力済みファイルを正式表記へ改名する判定(ADR-0034 PR4)。
 * Drive・Firestoreには触れない。呼び出し元が集めた状態から、1利用者分の操作を決める。
 */
import { resolveFolderSegments } from '../../functions/src/drive/folderPath';
import type { DriveFolderSegment } from '../../shared/types';
import { planOfficialNameFileName, type BackfillDoc } from './officialNameBackfill';

export interface MasterRow {
  id: string;
  name: string;
  furigana?: string;
  officialName?: string;
  driveFolderName?: string;
}

export interface DocRow extends BackfillDoc {
  id: string;
  customerId?: string | null;
  driveFileId?: string | null;
}

export interface DriveFile {
  id: string;
  name: string;
  /** appProperties.docSplitDocId。手で置いたファイルには無い */
  docId?: string;
}

export interface CustomerFolder {
  id: string;
  name: string;
  parentId: string;
}

export type CustomerSegment = Extract<DriveFolderSegment, { type: 'customer' }>;

export interface RenameInput {
  master: MasterRow;
  otherMasters: readonly MasterRow[];
  segment: CustomerSegment;
  /** テンプレートの利用者階層にある全フォルダ */
  customerFolders: readonly CustomerFolder[];
  /** 候補フォルダ配下(下の階層まで)のファイル */
  filesByFolder: ReadonlyMap<string, readonly DriveFile[]>;
  /** この利用者の書類と、候補フォルダで見つかったファイルの書類 */
  docsById: ReadonlyMap<string, DocRow>;
  /** この利用者の出力済みファイルのうち、候補フォルダの外にある件数 */
  outsideFiles: number;
}

export type SkipReason =
  | 'name-collision'
  | 'no-furigana'
  | 'duplicate-folders'
  | 'target-exists'
  | 'unattributed-folder'
  | 'foreign-file'
  | 'outside-folder';

export interface FolderRename {
  id: string;
  parentId: string;
  oldName: string;
  newName: string;
}

export interface FileRename {
  id: string;
  oldName: string;
  newName: string;
}

export interface ApplyPlan {
  kind: 'apply';
  folders: FolderRename[];
  files: FileRename[];
  /** driveFolderName の変更前後。undefinedは欄なし */
  folderName: { from: string | undefined; to: string | undefined };
  newFolderName: string;
  newFolderExisted: boolean;
  unresolvedFiles: number;
}

export type CustomerPlan =
  | ApplyPlan
  | { kind: 'unchanged'; unresolvedFiles: number }
  | { kind: 'skip'; reason: SkipReason };

const clean = (value: string | undefined): string => (value ?? '').trim();

/** 出力(folderPath.ts)と同じ規則でフォルダ名を作る。フリガナが無ければnull */
export function customerFolderName(segment: CustomerSegment, name: string, furigana: string | undefined): string | null {
  if (!clean(furigana)) return null;
  return resolveFolderSegments(
    { careManagerName: '', customerName: name, customerFurigana: furigana, documentCategory: '', documentType: '', fileDate: null },
    [segment]
  )[0]!;
}

export const currentFolderCustomerName = (m: MasterRow): string => clean(m.driveFolderName) || m.name;
export const targetFolderCustomerName = (m: MasterRow): string => clean(m.officialName) || m.name;

export function planCustomerRename(input: RenameInput): CustomerPlan {
  const { master, segment, customerFolders, filesByFolder, docsById } = input;
  const current = currentFolderCustomerName(master);
  const target = targetFolderCustomerName(master);
  const oldName = customerFolderName(segment, current, master.furigana);
  const newName = customerFolderName(segment, target, master.furigana);
  if (oldName === null || newName === null) return { kind: 'skip', reason: 'no-furigana' };

  const collides = input.otherMasters.some((other) =>
    [currentFolderCustomerName(other), targetFolderCustomerName(other)]
      .map((name) => customerFolderName(segment, name, other.furigana))
      .some((name) => name === oldName || name === newName)
  );
  if (collides) return { kind: 'skip', reason: 'name-collision' };

  const oldFolders = customerFolders.filter((f) => f.name === oldName);
  const newFolders = oldName === newName ? [] : customerFolders.filter((f) => f.name === newName);
  const parents = (folders: readonly CustomerFolder[]) => folders.map((f) => f.parentId);
  const hasSiblings = (list: readonly CustomerFolder[]) => new Set(parents(list)).size < list.length;
  if (hasSiblings(oldFolders) || hasSiblings(newFolders)) return { kind: 'skip', reason: 'duplicate-folders' };
  if (newFolders.some((f) => parents(oldFolders).includes(f.parentId))) return { kind: 'skip', reason: 'target-exists' };

  // IDなしの書類は、同じ保存名の利用者が他にいないときだけ、この利用者のものとする
  const nameIsUnique = !input.otherMasters.some((other) => other.name === master.name);
  const isMine = (doc: DocRow): boolean =>
    doc.customerId ? doc.customerId === master.id : nameIsUnique && doc.customerName === master.name;
  const byDriveFileId = new Map(
    [...docsById.values()].filter((d) => d.driveFileId).map((d) => [d.driveFileId as string, d])
  );

  const folders = [...oldFolders, ...newFolders];
  const files: FileRename[] = [];
  let unresolvedFiles = 0;
  for (const folder of folders) {
    let mine = 0;
    for (const file of filesByFolder.get(folder.id) ?? []) {
      const doc = file.docId ? docsById.get(file.docId) : byDriveFileId.get(file.id);
      if (!doc) {
        if (file.docId) return { kind: 'skip', reason: 'foreign-file' };
        continue; // 手で置いたファイル。名前は変えない
      }
      if (!isMine(doc)) return { kind: 'skip', reason: 'foreign-file' };
      mine++;
      const plan = planOfficialNameFileName({ ...doc, displayFileName: file.name }, target);
      if (plan.kind === 'update' && plan.next === doc.displayFileName) {
        files.push({ id: file.id, oldName: file.name, newName: plan.next });
      } else if (file.name !== doc.displayFileName) {
        unresolvedFiles++;
      }
    }
    if (mine === 0) return { kind: 'skip', reason: 'unattributed-folder' };
  }

  const exported = [...docsById.values()].some((d) => d.driveFileId && isMine(d));
  if (input.outsideFiles > 0 || (folders.length === 0 && exported)) return { kind: 'skip', reason: 'outside-folder' };

  const folderName = {
    from: clean(master.driveFolderName) || undefined,
    to: target === master.name ? undefined : target,
  };
  const renames = oldName === newName ? [] : oldFolders.map((f) => ({ id: f.id, parentId: f.parentId, oldName, newName }));
  if (renames.length === 0 && files.length === 0 && folderName.from === folderName.to) {
    return { kind: 'unchanged', unresolvedFiles };
  }
  return {
    kind: 'apply',
    folders: renames,
    files,
    folderName,
    newFolderName: newName,
    newFolderExisted: customerFolders.some((f) => f.name === newName),
    unresolvedFiles,
  };
}
