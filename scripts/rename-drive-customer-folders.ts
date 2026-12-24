#!/usr/bin/env ts-node
/**
 * Driveの利用者フォルダと出力済みファイルを正式表記に改名する(ADR-0034 PR4)。
 *
 *   (引数なし) dry-run。何も書かない
 *   --execute   EXEC_ARGS_JSON {"customerIds":[...]} の利用者だけを改名する。
 *               中断した実行の引き継ぎは {"customerIds":[...],"resumeRunId":"..."}
 *   --rollback  EXEC_ARGS_JSON {"runId":"..."} の実行を戻す
 *
 * 書込み中は settings/features.driveExportPaused に実行IDを入れてDrive出力を止め、実行中の処理が
 * 終わる10分を待つ。失敗した利用者を戻せない場合は停止を残す(--rollback か resumeRunId で解消する)。
 * 変更前後の名前は driveFolderRenameRuns にだけ残す。ログは公開CIに出るため、IDと件数だけを出す。
 * 実行は Run Operations Script から。書込みは dev と kanameone だけ。
 */
import * as admin from 'firebase-admin';
import type { drive_v3 } from 'googleapis';
import {
  planCustomerRename,
  customerFolderName,
  currentFolderCustomerName,
  targetFolderCustomerName,
  type CustomerFolder,
  type CustomerPlan,
  type CustomerSegment,
  type DocRow,
  type DriveFile,
  type MasterRow,
} from './lib/driveFolderRename';
import { applyCustomer, revertCustomer, type RenamePorts, type RenameRecord } from './lib/driveFolderRenameRun';
import type { DriveFolderTemplate } from '../shared/types';

const WRITABLE_PROJECTS = ['doc-split-dev', 'docsplit-kanameone'];
// Functionsの最長実行時間(定期リトライの540秒)より長く待つ
const DRAIN_SECONDS = 600;
const FOLDER_MIME = 'application/vnd.google-apps.folder';
const CUSTOMERS = 'masters/customers/items';
const RUNS = 'driveFolderRenameRuns';
const FEATURES = 'settings/features';
const DOC_FIELDS = [
  'customerId', 'customerName', 'displayFileName', 'documentType', 'officeName',
  'fileDate', 'fileDateFormatted', 'driveFileId', 'driveExportStatus',
];

const projectId = process.env.FIREBASE_PROJECT_ID;
if (!projectId) {
  console.error('FIREBASE_PROJECT_ID を設定してください');
  process.exit(1);
}
const mode = process.argv.includes('--rollback') ? 'rollback' : process.argv.includes('--execute') ? 'execute' : 'dry-run';
if (mode !== 'dry-run' && !WRITABLE_PROJECTS.includes(projectId)) {
  console.error(`書込みは ${WRITABLE_PROJECTS.join(' / ')} だけで実行できます`);
  process.exit(1);
}
const args = JSON.parse(process.env.EXEC_ARGS_JSON || '{}') as {
  customerIds?: string[];
  resumeRunId?: string;
  runId?: string;
  waitSeconds?: number;
};

admin.initializeApp({ projectId });
const db = admin.firestore();

class PreconditionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PreconditionError';
  }
}

type Claims = typeof import('../functions/src/drive/driveFolderClaim');
interface Context {
  drive: drive_v3.Drive;
  claims: Claims;
  rootFolderId: string;
  template: DriveFolderTemplate;
  segment: CustomerSegment;
  furiganaFallback: string;
}

async function loadContext(): Promise<Context> {
  const { getDriveClient, getDriveSettings } = await import('../functions/src/utils/driveAuth');
  const claims = await import('../functions/src/drive/driveFolderClaim');
  const settings = await getDriveSettings();
  const template = settings.template;
  const index = template?.findIndex((s) => s.type === 'customer') ?? -1;
  if (!settings.rootFolderId || !template || index < 0 || template.slice(0, index).some((s) => s.type === 'date')) {
    throw new PreconditionError('Driveのルートかテンプレートが、この改名に対応していません');
  }
  return {
    drive: await getDriveClient(),
    claims,
    rootFolderId: settings.rootFolderId,
    template,
    segment: template[index] as CustomerSegment,
    furiganaFallback: settings.furiganaFallback ?? 'stop',
  };
}

async function assertExecutable(ctx: Context): Promise<void> {
  const features = (await db.doc(FEATURES).get()).data();
  if (features?.driveFolderClaimRead !== true) throw new PreconditionError('driveFolderClaimRead が有効ではありません');
  if (ctx.furiganaFallback !== 'stop') throw new PreconditionError('furiganaFallback が stop ではありません');
  if (ctx.segment.format === 'nameOnly') throw new PreconditionError('利用者フォルダが頭文字つきの形式ではありません');
}

async function listChildren(drive: drive_v3.Drive, parentId: string): Promise<drive_v3.Schema$File[]> {
  const files: drive_v3.Schema$File[] = [];
  let pageToken: string | undefined;
  do {
    const res = await drive.files.list({
      q: `'${parentId}' in parents and trashed=false`,
      fields: 'nextPageToken, files(id, name, mimeType, appProperties)',
      pageSize: 1000,
      pageToken,
      includeItemsFromAllDrives: true,
      supportsAllDrives: true,
    });
    files.push(...(res.data.files ?? []));
    pageToken = res.data.nextPageToken ?? undefined;
  } while (pageToken);
  return files;
}

async function listCustomerFolders(ctx: Context): Promise<CustomerFolder[]> {
  const depth = ctx.template.findIndex((s) => s.type === 'customer');
  let parents = [ctx.rootFolderId];
  for (let level = 0; level <= depth; level++) {
    const found: CustomerFolder[] = [];
    for (const parentId of parents) {
      for (const f of await listChildren(ctx.drive, parentId)) {
        if (f.mimeType === FOLDER_MIME) found.push({ id: f.id!, name: f.name!, parentId });
      }
    }
    if (level === depth) return found;
    parents = found.map((f) => f.id);
  }
  return [];
}

async function listFilesBelow(drive: drive_v3.Drive, folderId: string): Promise<DriveFile[]> {
  const files: DriveFile[] = [];
  for (const f of await listChildren(drive, folderId)) {
    if (f.mimeType === FOLDER_MIME) files.push(...(await listFilesBelow(drive, f.id!)));
    else files.push({ id: f.id!, name: f.name!, docId: f.appProperties?.docSplitDocId });
  }
  return files;
}

async function loadMasters(): Promise<MasterRow[]> {
  const snap = await db.collection(CUSTOMERS).select('name', 'furigana', 'officialName', 'driveFolderName').get();
  return snap.docs.map((d) => ({ id: d.id, ...(d.data() as Omit<MasterRow, 'id'>) }));
}

type ExportedDoc = DocRow & { driveExportStatus?: string };
const toDoc = (d: admin.firestore.DocumentSnapshot): ExportedDoc => ({ id: d.id, ...(d.data() as Omit<ExportedDoc, 'id'>) });

/** このフォルダ外にある、この利用者の出力済みファイルの件数(削除・ゴミ箱は数えない) */
async function countOutside(drive: drive_v3.Drive, docs: ExportedDoc[], inside: Set<string>): Promise<number> {
  let outside = 0;
  for (const doc of docs) {
    if (doc.driveFileId) {
      if (inside.has(doc.driveFileId)) continue;
      try {
        const res = await drive.files.get({ fileId: doc.driveFileId, fields: 'trashed', supportsAllDrives: true });
        if (!res.data.trashed) outside++;
      } catch (error) {
        if ((error as { status?: number }).status !== 404 && (error as { code?: number }).code !== 404) throw error;
      }
    } else if (doc.driveExportStatus) {
      // 書き戻しに失敗したファイルは driveFileId が無いので、docIdの印で探す
      const res = await drive.files.list({
        q: `appProperties has { key='docSplitDocId' and value='${doc.id}' } and trashed=false`,
        fields: 'files(id)',
        includeItemsFromAllDrives: true,
        supportsAllDrives: true,
      });
      outside += (res.data.files ?? []).filter((f) => !inside.has(f.id!)).length;
    }
  }
  return outside;
}

async function planOne(
  ctx: Context,
  master: MasterRow,
  masters: MasterRow[],
  folders: CustomerFolder[]
): Promise<{ plan: CustomerPlan | { kind: 'skip'; reason: 'claim-conflict' }; idlessDocs: number }> {
  const byId = await db.collection('documents').where('customerId', '==', master.id).select(...DOC_FIELDS).get();
  const byName = await db.collection('documents').where('customerName', '==', master.name).select(...DOC_FIELDS).get();
  const idless = byName.docs.map(toDoc).filter((d) => !d.customerId);
  const own = [...byId.docs.map(toDoc), ...idless];

  const names = [currentFolderCustomerName(master), targetFolderCustomerName(master)]
    .map((name) => customerFolderName(ctx.segment, name, master.furigana))
    .filter((name): name is string => name !== null);
  const filesByFolder = new Map<string, DriveFile[]>();
  for (const folder of folders.filter((f) => names.includes(f.name))) {
    filesByFolder.set(folder.id, await listFilesBelow(ctx.drive, folder.id));
  }

  const docsById = new Map<string, DocRow>(own.map((d) => [d.id, d]));
  const found = [...filesByFolder.values()].flat();
  const unknown = [...new Set(found.map((f) => f.docId).filter((id): id is string => !!id && !docsById.has(id)))];
  if (unknown.length > 0) {
    for (const snap of await db.getAll(...unknown.map((id) => db.doc(`documents/${id}`)))) {
      if (snap.exists) docsById.set(snap.id, toDoc(snap));
    }
  }

  const plan = planCustomerRename({
    master,
    otherMasters: masters.filter((m) => m.id !== master.id),
    segment: ctx.segment,
    customerFolders: folders,
    filesByFolder,
    docsById,
    outsideFiles: await countOutside(ctx.drive, own, new Set(found.map((f) => f.id))),
  });
  if (plan.kind === 'apply') {
    for (const folder of plan.folders) {
      const claim = await ctx.claims.readClaim(db, folder.parentId, folder.newName);
      if (claim && (claim.state === 'divergent' || claim.state === 'creating' || (claim.state === 'resolved' && claim.folderId !== folder.id))) {
        return { plan: { kind: 'skip', reason: 'claim-conflict' }, idlessDocs: idless.length };
      }
    }
  }
  return { plan, idlessDocs: idless.length };
}

function ports(ctx: Context, runId: string): RenamePorts {
  return {
    async saveRecord(record) {
      await db.doc(`${RUNS}/${runId}/items/${record.customerId}`).set(JSON.parse(JSON.stringify(record)));
    },
    async getName(id) {
      return (await ctx.drive.files.get({ fileId: id, fields: 'name', supportsAllDrives: true })).data.name ?? null;
    },
    async rename(id, name) {
      await ctx.drive.files.update({ fileId: id, requestBody: { name }, fields: 'id', supportsAllDrives: true });
    },
    async findFolders(parentId, name) {
      return (await listChildren(ctx.drive, parentId))
        .filter((f) => f.mimeType === FOLDER_MIME && f.name === name)
        .map((f) => f.id!);
    },
    async transferClaim(parentId, oldName, newName, folderId) {
      await ctx.claims.transferFolderClaimForRename(db, parentId, oldName, newName, folderId);
    },
    async setFolderName(customerId, value, expected) {
      const ref = db.doc(`${CUSTOMERS}/${customerId}`);
      return db.runTransaction(async (tx) => {
        const data = (await tx.get(ref)).data();
        if (!data) return false;
        const same = Object.entries(expected).every(([key, v]) => (data[key] || undefined) === (v || undefined));
        if (!same) return false;
        tx.update(ref, { driveFolderName: value ?? admin.firestore.FieldValue.delete() });
        return true;
      });
    },
  };
}

async function acquirePause(runId: string, takeOver: string[]): Promise<void> {
  const ref = db.doc(FEATURES);
  await db.runTransaction(async (tx) => {
    const current = (await tx.get(ref)).data()?.driveExportPaused;
    if (current && current !== runId && !takeOver.includes(current)) {
      throw new PreconditionError(`別の実行が停止中です: ${String(current)}`);
    }
    tx.set(ref, { driveExportPaused: runId }, { merge: true });
  });
}

async function releasePause(runId: string): Promise<void> {
  const ref = db.doc(FEATURES);
  await db.runTransaction(async (tx) => {
    if ((await tx.get(ref)).data()?.driveExportPaused === runId) {
      tx.update(ref, { driveExportPaused: admin.firestore.FieldValue.delete() });
    }
  });
}

async function drain(): Promise<void> {
  const seconds = projectId === 'doc-split-dev' && args.waitSeconds !== undefined ? args.waitSeconds : DRAIN_SECONDS;
  console.log(`Drive出力を停止しました。実行中の処理を待ちます(${seconds}秒)`);
  await new Promise((resolve) => setTimeout(resolve, seconds * 1000));
  const exporting = await db.collection('documents').where('driveExportStatus', '==', 'exporting').select('updatedAt').get();
  const stale = exporting.docs.filter((d) => Date.now() - (d.get('updatedAt')?.toMillis() ?? 0) > seconds * 1000);
  if (stale.length > 0) throw new PreconditionError(`停止前からexportingの書類があります: ${stale.length}件`);
}

const describe = (error: unknown): string => {
  const e = error as { name?: string; code?: unknown; status?: unknown; message?: string };
  // Drive・Firestoreの例外の本文には名前が含まれうるため、種別だけを出す
  const safe = ['PreconditionError', 'RevertError', 'ClaimTransferBlockedError'].includes(e.name ?? '');
  return safe ? `${e.name}: ${e.message}` : `${e.name} code=${String(e.code ?? e.status)}`;
};

async function dryRun(ctx: Context): Promise<void> {
  const paused = (await db.doc(FEATURES).get()).data()?.driveExportPaused;
  if (paused) console.log(`!! Drive出力が停止中です(実行ID: ${String(paused)})`);
  const masters = await loadMasters();
  const folders = await listCustomerFolders(ctx);
  const targets = masters.filter((m) => m.officialName || m.driveFolderName);
  const byResult = new Map<string, string[]>();
  let folderCount = 0;
  let fileCount = 0;
  let unresolved = 0;
  let idless = 0;
  for (const master of targets) {
    const result = await planOne(ctx, master, masters, folders);
    const { plan } = result;
    idless += result.idlessDocs;
    const key = plan.kind === 'skip' ? `skip:${plan.reason}` : plan.kind;
    byResult.set(key, [...(byResult.get(key) ?? []), master.id]);
    if (plan.kind !== 'skip') unresolved += plan.unresolvedFiles;
    if (plan.kind === 'apply') {
      folderCount += plan.folders.length;
      fileCount += plan.files.length;
    }
  }
  console.log(`対象の利用者: ${targets.length}人`);
  console.log(`改名するフォルダ: ${folderCount}件 / ファイル: ${fileCount}件`);
  console.log(`改名できず残るファイル: ${unresolved}件 / 利用者IDなしの書類: ${idless}件`);
  for (const [key, ids] of [...byResult].sort()) console.log(`${key}: ${ids.length}人 ${ids.join(',')}`);
}

async function revertRecorded(ctx: Context, runId: string, customerIds?: string[]): Promise<void> {
  const items = await db.collection(`${RUNS}/${runId}/items`).get();
  for (const item of items.docs) {
    if (customerIds && !customerIds.includes(item.id)) continue;
    await revertCustomer(item.data() as RenameRecord, ports(ctx, runId));
    console.log(`  戻しました: ${item.id}`);
  }
}

async function execute(ctx: Context): Promise<void> {
  const ids = args.customerIds ?? [];
  if (ids.length === 0) throw new PreconditionError('EXEC_ARGS_JSON の customerIds が必要です');
  const runId = args.resumeRunId ?? `rename-${new Date().toISOString().replace(/\D/g, '')}`;
  console.log(`実行ID: ${runId}`);
  await acquirePause(runId, []);
  let wrote = !!args.resumeRunId;
  try {
    await drain();
    // 中断した利用者は、記録をもとに一度戻してから、今の状態で計画を作り直す
    if (args.resumeRunId) await revertRecorded(ctx, runId, ids);

    const counts = { applied: 0, reverted: 0, skipped: 0, unchanged: 0 };
    for (const id of ids) {
      const masters = await loadMasters();
      const master = masters.find((m) => m.id === id);
      if (!master) {
        counts.skipped++;
        console.log(`  skip(利用者なし): ${id}`);
        continue;
      }
      const { plan } = await planOne(ctx, master, masters, await listCustomerFolders(ctx));
      if (plan.kind !== 'apply') {
        counts[plan.kind === 'skip' ? 'skipped' : 'unchanged']++;
        console.log(`  ${plan.kind === 'skip' ? `skip(${plan.reason})` : 'unchanged'}: ${id}`);
        continue;
      }
      wrote = true;
      const result = await applyCustomer(
        {
          customerId: id,
          expected: { name: master.name, officialName: master.officialName, furigana: master.furigana },
          folders: plan.folders,
          files: plan.files,
          folderName: plan.folderName,
        },
        ports(ctx, runId)
      );
      counts[result]++;
      console.log(`  ${result}: ${id} フォルダ${plan.folders.length}件 ファイル${plan.files.length}件`);
      if (result === 'applied') {
        // 出力と同じ名前で、改名したフォルダだけが見つかることを確かめる
        for (const folder of plan.folders) {
          const hits = await ports(ctx, runId).findFolders(folder.parentId, folder.newName);
          if (hits.length !== 1 || hits[0] !== folder.id) throw new PreconditionError(`改名後の確認に失敗しました: ${id}`);
        }
      }
    }
    await releasePause(runId);
    console.log(`結果: 改名${counts.applied} / 戻した${counts.reverted} / 飛ばした${counts.skipped} / 変更なし${counts.unchanged}(停止は解除)`);
  } catch (error) {
    if (!wrote) {
      await releasePause(runId);
    } else {
      console.error(`Drive出力は停止したままです。--rollback {"runId":"${runId}"} か、--execute の resumeRunId で解消してください`);
    }
    throw error;
  }
}

async function rollback(ctx: Context): Promise<void> {
  if (!args.runId) throw new PreconditionError('EXEC_ARGS_JSON の runId が必要です');
  const pauseId = `rollback-${args.runId}`;
  await acquirePause(pauseId, [args.runId]);
  await drain();
  // 失敗した場合は停止を残す
  await revertRecorded(ctx, args.runId, args.customerIds);
  await releasePause(pauseId);
  console.log('巻き戻しが終わりました(停止は解除)');
}

async function main(): Promise<void> {
  console.log(`プロジェクト: ${projectId} / モード: ${mode}`);
  const ctx = await loadContext();
  if (mode === 'dry-run') return dryRun(ctx);
  await assertExecutable(ctx);
  return mode === 'execute' ? execute(ctx) : rollback(ctx);
}

main()
  .catch((error) => {
    console.error(`失敗: ${describe(error)}`);
    process.exitCode = 1;
  })
  .finally(() => db.terminate());
