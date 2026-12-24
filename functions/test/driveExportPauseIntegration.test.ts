/**
 * Driveの利用者フォルダ名(driveFolderName)と一時停止(driveExportPaused)の統合テスト
 * (ADR-0034 PR4, Firestore emulator)。氏名はすべて架空。
 */

import './helpers/initFirestoreEmulator';

import { expect } from 'chai';
import * as admin from 'firebase-admin';
import { drive_v3 } from 'googleapis';
import { cleanupCollections } from './helpers/cleanupEmulator';
import { exportDocument, DriveExportPausedError } from '../src/drive/exportDocument';
import { executeDriveExport } from '../src/drive/executeDriveExport';
import { sweepStuckDriveExports } from '../src/drive/driveExportScheduled';
import { retryDriveExportCore } from '../src/drive/retryDriveExport';
import { MASTER_PATHS } from '../src/utils/masterPaths';
import {
  transferFolderClaimForRename,
  ClaimTransferBlockedError,
  readClaim,
  buildFolderLockId,
} from '../src/drive/driveFolderClaim';

const db = admin.firestore();
const COLLECTIONS = ['documents', 'settings', MASTER_PATHS.customers, 'internal', 'driveFolderLocks'];
const RUN_ID = 'run-1';

function makeFakeDrive() {
  const created: string[] = [];
  const drive = {
    files: {
      list: async () => ({ data: { files: [] } }),
      create: async (params: { requestBody: { name: string } }) => {
        created.push(params.requestBody.name);
        return { data: { id: `created-${created.length}` } };
      },
    },
  } as unknown as drive_v3.Drive;
  return { drive, created, downloadFile: async () => Buffer.from('pdf') };
}

async function seed(options: { master?: Record<string, unknown>; doc?: Record<string, unknown>; features?: Record<string, unknown> } = {}) {
  await db.doc('settings/drive').set({
    rootFolderId: 'root',
    template: [{ type: 'customer', format: 'furiganaInitialSpaceName' }],
    furiganaFallback: 'stop',
  });
  await db.doc('settings/features').set({ driveExport: true, ...options.features });
  await db.doc(`${MASTER_PATHS.customers}/c1`).set({ name: '沢村恵', furigana: 'サワムラメグミ', ...options.master });
  await db.doc('documents/d1').set({
    fileName: 'a.pdf',
    displayFileName: 'a.pdf',
    mimeType: 'application/pdf',
    documentType: 'ケアプラン',
    customerName: '沢村恵',
    customerId: 'c1',
    customerConfirmed: true,
    fileUrl: 'gs://test-bucket/a.pdf',
    fileDate: admin.firestore.Timestamp.fromDate(new Date(2026, 0, 1)),
    status: 'processed',
    driveExportStatus: 'exporting',
    driveExportRunId: RUN_ID,
    ...options.doc,
  });
}

const docData = async () => (await db.doc('documents/d1').get()).data()!;
const PAUSED = { driveExportPaused: 'rename-run-1' };

describe('Driveの利用者フォルダ名と一時停止 (ADR-0034 PR4)', () => {
  beforeEach(async () => cleanupCollections(db, COLLECTIONS));

  it('driveFolderNameがあれば、そのフォルダ名で出力し、保存名は変えない', async () => {
    await seed({ master: { officialName: '澤村惠', driveFolderName: '澤村惠' } });
    const fake = makeFakeDrive();
    await exportDocument('d1', RUN_ID, fake);
    expect(fake.created[0]).to.equal('サ　澤村惠');
    expect((await docData()).customerName).to.equal('沢村恵');
  });

  it('officialNameだけでは、フォルダ名は変わらない', async () => {
    await seed({ master: { officialName: '澤村惠' } });
    const fake = makeFakeDrive();
    await exportDocument('d1', RUN_ID, fake);
    expect(fake.created[0]).to.equal('サ　沢村恵');
  });

  it('停止中はDriveに触れずDriveExportPausedErrorになる', async () => {
    await seed({ features: PAUSED });
    const fake = makeFakeDrive();
    const error = await exportDocument('d1', RUN_ID, fake).catch((e: unknown) => e);
    expect(error).to.be.instanceOf(DriveExportPausedError);
    expect(fake.created).to.have.lengthOf(0);
  });

  it('停止中の初回出力は、transientのerrorとして残る', async () => {
    await seed({ features: PAUSED });
    await db.doc('documents/d1').update({ driveExportStatus: admin.firestore.FieldValue.delete() });
    await executeDriveExport(db, 'd1', makeFakeDrive(), undefined);
    const data = await docData();
    expect(data.driveExportStatus).to.equal('error');
    expect(data.driveExportErrorKind).to.equal('transient');
    expect(data.driveExportError).to.include('一時停止');
  });

  it('解除後の定期リトライで出力される', async () => {
    await seed({ features: PAUSED });
    await db.doc('documents/d1').update({ driveExportStatus: admin.firestore.FieldValue.delete() });
    await executeDriveExport(db, 'd1', makeFakeDrive(), undefined);
    await db.doc('settings/features').set({ driveExport: true });
    await db.doc('documents/d1').update({ updatedAt: admin.firestore.Timestamp.fromMillis(0) });

    const fake = makeFakeDrive();
    const result = await sweepStuckDriveExports(db, fake);

    expect(result.requeued).to.equal(1);
    expect((await docData()).driveExportStatus).to.equal('exported');
  });

  it('停止中は、既存のerrorを状態を変えずに飛ばす', async () => {
    await seed({ features: PAUSED, doc: { driveExportStatus: 'error', driveExportError: '元の理由' } });
    expect(await executeDriveExport(db, 'd1', makeFakeDrive(), 'error')).to.equal(false);
    expect((await docData()).driveExportError).to.equal('元の理由');
  });

  it('出力権を取った後に停止が入った再試行は、元のerrorを失わず完走する', async () => {
    await seed({ features: PAUSED, doc: { driveExportStatus: 'exporting' } });
    const fake = makeFakeDrive();
    await exportDocument('d1', RUN_ID, { ...fake, pauseCheckedAtClaim: true });
    expect((await docData()).driveExportStatus).to.equal('exported');
  });

  it('停止中の定期リトライは何もしない', async () => {
    await seed({ features: PAUSED, doc: { driveExportStatus: 'error', driveExportError: '元の理由' } });
    const result = await sweepStuckDriveExports(db, makeFakeDrive());
    expect(result).to.deep.equal({ requeued: 0, failed: 0, skipped: 0 });
    expect((await db.doc('internal/driveExportSweepState').get()).exists).to.equal(false);
  });

  it('停止中の手動リトライは、停止中と分かる理由で断る', async () => {
    await seed({ features: PAUSED, doc: { driveExportStatus: 'error' } });
    const error = await retryDriveExportCore(db, 'd1', makeFakeDrive()).catch((e: unknown) => e);
    expect((error as { reason?: string }).reason).to.equal('paused');
  });
});

describe('改名時のclaimの付け替え (ADR-0034 PR4)', () => {
  beforeEach(async () => cleanupCollections(db, COLLECTIONS));

  const claim = async (name: string) => readClaim(db, 'cm1', name);
  const put = async (name: string, data: Record<string, unknown>) =>
    db.collection('driveFolderLocks').doc(buildFolderLockId('cm1', name)).set({ parentId: 'cm1', name, attempt: null, ...data });

  it('旧名を無効化し、新名をresolvedにする。往復できる', async () => {
    await put('旧', { state: 'resolved', folderId: 'F1' });
    await transferFolderClaimForRename(db, 'cm1', '旧', '新', 'F1');
    expect((await claim('旧'))?.state).to.equal('invalidated');
    expect(await claim('新')).to.include({ state: 'resolved', folderId: 'F1' });

    await transferFolderClaimForRename(db, 'cm1', '新', '旧', 'F1');
    expect(await claim('旧')).to.include({ state: 'resolved', folderId: 'F1' });
    expect((await claim('新'))?.state).to.equal('invalidated');
  });

  for (const [label, data] of [
    ['別のフォルダを指す', { state: 'resolved', folderId: 'F9' }],
    ['divergent', { state: 'divergent', folderId: 'F1' }],
    ['作成中', { state: 'creating', attempt: { attemptId: 'a', startedAtMs: Date.now(), runId: null } }],
  ] as const) {
    it(`新名のclaimが${label}なら、何も書かない`, async () => {
      await put('旧', { state: 'resolved', folderId: 'F1' });
      await put('新', data);
      const error = await transferFolderClaimForRename(db, 'cm1', '旧', '新', 'F1').catch((e: unknown) => e);
      expect(error).to.be.instanceOf(ClaimTransferBlockedError);
      expect((await claim('旧'))?.state).to.equal('resolved');
      expect((error as Error).message).not.to.match(/旧|新/);
    });
  }
});
