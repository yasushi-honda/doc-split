/**
 * `functions/src/drive/driveExportScheduled.ts` 統合テスト(ADR-0022 Phase 1 Task8, Firestore emulator)
 *
 * `onSchedule`のCloudEvent配管から独立させた`sweepStuckDriveExports`を直接テストする
 * (`rescueStuckProcessingDocs`と同型パターン)。
 *
 * 実行: firebase emulators:exec --only firestore --project drive-export-scheduled-integration-test \
 *         'npm run test:integration'
 */

import './helpers/initFirestoreEmulator';

import { expect } from 'chai';
import * as admin from 'firebase-admin';
import { drive_v3 } from 'googleapis';
import { cleanupCollections } from './helpers/cleanupEmulator';
import {
  sweepStuckDriveExports,
  DRIVE_EXPORT_SCHEDULED_BATCH_SIZE,
  DRIVE_EXPORT_SCHEDULED_PAGE_SIZE,
  DRIVE_EXPORT_ERROR_RETRY_THRESHOLD_MS,
  DRIVE_EXPORT_TRANSIENT_ERROR_RETRY_THRESHOLD_MS,
  DRIVE_EXPORT_STUCK_EXPORTING_THRESHOLD_MS,
} from '../src/drive/driveExportScheduled';
import { RECONCILE_GRACE_MS } from '../src/drive/driveFolderClaim';
import { MASTER_PATHS } from '../src/utils/masterPaths';

const db = admin.firestore();
// 'internal'はページネーションカーソル(internal/driveExportSweepState)の永続化先。
// テスト間でカーソルが残留するとページング挙動が汚染されるため必ずクリーンアップする。
// 'driveFolderLocks'はIssue #871 claimプロトコル(PR-4)の書込み先。クリアしないと
// テスト間で残留したclaimが後続テストのfake drive状態と食い違い、DivergentFolderClaimErrorで失敗する。
const COLLECTIONS_TO_CLEAN: readonly string[] = [
  'documents',
  'settings',
  MASTER_PATHS.customers,
  'internal',
  'driveFolderLocks',
];
// 境界より確実に過去/未来になるよう +60s のバッファ
const BUFFER_MS = 60_000;

interface FakeFile {
  id: string;
  name: string;
}

function makeFakeDrive(opts: { listFiles?: FakeFile[]; createdIds?: string[] } = {}) {
  let createIndex = 0;
  const createCalls: Record<string, unknown>[] = [];
  // Issue #871 claimプロトコル(PR-4): beginCreationが「既にresolved」を検知した場合
  // (同じフォルダ名を複数documentが要求する本テストで頻発する)、verifyFolderClaimが
  // files.getで健全性確認する。作成時のparentsを記憶し、そのfileIdへのgetに正しく
  // 応答できるようにする(未対応だと"drive.files.get is not a function"で全滅する)。
  const idToParents = new Map<string, string[]>();
  const drive = {
    files: {
      list: async () => ({ data: { files: opts.listFiles ?? [] } }),
      create: async (params: Record<string, unknown>) => {
        createCalls.push(params);
        const id = opts.createdIds?.[createIndex] ?? `created-${createIndex}`;
        createIndex++;
        const requestBody = params.requestBody as { parents?: string[] } | undefined;
        idToParents.set(id, requestBody?.parents ?? []);
        return { data: { id } };
      },
      get: async (params: Record<string, unknown>) => ({
        data: { parents: idToParents.get(params.fileId as string) ?? [], trashed: false },
      }),
    },
  } as unknown as drive_v3.Drive;
  return { drive, createCalls };
}

async function seedDocument(overrides: Record<string, unknown> = {}): Promise<string> {
  const docRef = db.collection('documents').doc();
  await docRef.set({
    fileId: 'gmail-file-1',
    fileName: 'original.pdf',
    mimeType: 'application/pdf',
    documentType: 'ケアプラン',
    customerName: '鈴木花子',
    officeName: '事業所A',
    fileUrl: 'gs://test-bucket/original/test.pdf',
    fileDate: admin.firestore.Timestamp.fromDate(new Date(2026, 0, 1)),
    isDuplicateCustomer: false,
    totalPages: 1,
    targetPageNumber: 1,
    status: 'processed',
    careManager: '田中太郎',
    customerId: 'customer-1',
    verified: true,
    ...overrides,
  });
  return docRef.id;
}

async function seedCustomer(): Promise<void> {
  await db.doc(`${MASTER_PATHS.customers}/customer-1`).set({
    name: '鈴木花子',
    furigana: 'スズキハナコ',
  });
}

async function seedDriveSettings(): Promise<void> {
  await db.doc('settings/drive').set({
    rootFolderId: 'root-folder-id',
    template: [{ type: 'fixed', value: '事業所A' }],
    furiganaFallback: 'stop',
  });
}

async function getDoc(docId: string) {
  const snap = await db.doc(`documents/${docId}`).get();
  return snap.data()!;
}

describe('sweepStuckDriveExports (ADR-0022 Phase 1 Task8)', () => {
  beforeEach(async () => {
    await cleanupCollections(db, COLLECTIONS_TO_CLEAN);
    await seedCustomer();
    await seedDriveSettings();
  });

  it('error状態で閾値(1時間)以上経過したdocは再エンキューされ成功時はexportedへ遷移する', async () => {
    const docId = await seedDocument({
      driveExportStatus: 'error',
      driveExportError: '古いエラー',
      updatedAt: admin.firestore.Timestamp.fromMillis(
        Date.now() - DRIVE_EXPORT_ERROR_RETRY_THRESHOLD_MS - BUFFER_MS
      ),
    });
    const { drive, createCalls } = makeFakeDrive({ createdIds: ['folder-office', 'exported-file-id'] });

    const result = await sweepStuckDriveExports(db, {
      drive,
      downloadFile: async () => Buffer.from('x'),
    });

    expect(result).to.deep.equal({ requeued: 1, failed: 0, skipped: 0 });
    expect(createCalls).to.have.lengthOf(2);
    const data = await getDoc(docId);
    expect(data.driveExportStatus).to.equal('exported');
  });

  it('分割元(status=split)のerror docは再エンキューされず、skippedに数えられ、Drive作成も状態変更もしない(分割時に残ったerrorが永久に再試行対象に居座らないよう、sweepはバッチ枠を消費せず次へ進む)', async () => {
    const docId = await seedDocument({
      status: 'split',
      driveExportStatus: 'error',
      driveExportError: '分割前に出ていたエラー',
      updatedAt: admin.firestore.Timestamp.fromMillis(
        Date.now() - DRIVE_EXPORT_ERROR_RETRY_THRESHOLD_MS - BUFFER_MS
      ),
    });
    const { drive, createCalls } = makeFakeDrive();

    const result = await sweepStuckDriveExports(db, {
      drive,
      downloadFile: async () => Buffer.from('x'),
    });

    expect(result).to.deep.equal({ requeued: 0, failed: 0, skipped: 1 });
    expect(createCalls).to.have.lengthOf(0);
    expect((await getDoc(docId)).driveExportStatus).to.equal('error');
  });

  it('分割元のerror docと通常のerror docが混在しても、分割元はskippedに数えられ、通常docはrequeuedされる(分割元がバッチ枠・後続docの処理を妨げない)', async () => {
    const staleMs = Date.now() - DRIVE_EXPORT_ERROR_RETRY_THRESHOLD_MS - BUFFER_MS;
    const splitId = await seedDocument({
      status: 'split',
      driveExportStatus: 'error',
      updatedAt: admin.firestore.Timestamp.fromMillis(staleMs),
    });
    const normalId = await seedDocument({
      driveExportStatus: 'error',
      updatedAt: admin.firestore.Timestamp.fromMillis(staleMs),
    });
    const { drive } = makeFakeDrive({ createdIds: ['folder-office', 'exported-file-id'] });

    const result = await sweepStuckDriveExports(db, {
      drive,
      downloadFile: async () => Buffer.from('x'),
    });

    expect(result).to.deep.equal({ requeued: 1, failed: 0, skipped: 1 });
    expect((await getDoc(normalId)).driveExportStatus).to.equal('exported');
    expect((await getDoc(splitId)).driveExportStatus).to.equal('error');
  });

  it('settings/features.driveExportAllowlistが設定されていても、対象外docIdのerror状態docは通常通り再エンキューされる(sweepはallowlist非対象という設計、Phase D/E再設計 Codex Finding1対応)', async () => {
    const docId = await seedDocument({
      driveExportStatus: 'error',
      driveExportError: '古いエラー',
      updatedAt: admin.firestore.Timestamp.fromMillis(
        Date.now() - DRIVE_EXPORT_ERROR_RETRY_THRESHOLD_MS - BUFFER_MS
      ),
    });
    // コントロールテスト運用を模し、docIdとは無関係な別docのみをallowlistに設定
    await db.doc('settings/features').set({ driveExportAllowlist: ['some-other-doc-id'] }, { merge: true });
    const { drive, createCalls } = makeFakeDrive({ createdIds: ['folder-office', 'exported-file-id'] });

    const result = await sweepStuckDriveExports(db, {
      drive,
      downloadFile: async () => Buffer.from('x'),
    });

    expect(result).to.deep.equal({ requeued: 1, failed: 0, skipped: 0 });
    expect(createCalls).to.have.lengthOf(2);
    const data = await getDoc(docId);
    expect(data.driveExportStatus).to.equal('exported');
  });

  it('error状態でまだ閾値未満のdocはスキップされる(直近の失敗を連続リトライしない)', async () => {
    await seedDocument({
      driveExportStatus: 'error',
      driveExportError: '直近のエラー',
      updatedAt: admin.firestore.Timestamp.fromMillis(Date.now() - 5 * 60 * 1000), // 5分前
    });
    const { drive, createCalls } = makeFakeDrive();

    const result = await sweepStuckDriveExports(db, {
      drive,
      downloadFile: async () => Buffer.from('x'),
    });

    expect(result).to.deep.equal({ requeued: 0, failed: 0, skipped: 1 });
    expect(createCalls).to.have.lengthOf(0);
  });

  it('exporting状態で閾値(10分)以上経過したdoc(クラッシュ想定)は再エンキューされる', async () => {
    const docId = await seedDocument({
      driveExportStatus: 'exporting',
      updatedAt: admin.firestore.Timestamp.fromMillis(
        Date.now() - DRIVE_EXPORT_STUCK_EXPORTING_THRESHOLD_MS - BUFFER_MS
      ),
    });
    const { drive, createCalls } = makeFakeDrive({ createdIds: ['folder-office', 'exported-file-id'] });

    const result = await sweepStuckDriveExports(db, {
      drive,
      downloadFile: async () => Buffer.from('x'),
    });

    expect(result).to.deep.equal({ requeued: 1, failed: 0, skipped: 0 });
    expect(createCalls).to.have.lengthOf(2);
    const data = await getDoc(docId);
    expect(data.driveExportStatus).to.equal('exported');
  });

  it('exporting状態でまだ閾値未満のdoc(実行中の可能性)はスキップされる', async () => {
    await seedDocument({
      driveExportStatus: 'exporting',
      updatedAt: admin.firestore.Timestamp.fromMillis(Date.now() - 30 * 1000), // 30秒前
    });
    const { drive, createCalls } = makeFakeDrive();

    const result = await sweepStuckDriveExports(db, {
      drive,
      downloadFile: async () => Buffer.from('x'),
    });

    expect(result).to.deep.equal({ requeued: 0, failed: 0, skipped: 1 });
    expect(createCalls).to.have.lengthOf(0);
  });

  describe('driveExportErrorKind による再試行閾値分岐(Issue #871計画書§7・Issue #881)', () => {
    it('DRIVE_EXPORT_TRANSIENT_ERROR_RETRY_THRESHOLD_MSはRECONCILE_GRACE_MS/DRIVE_EXPORT_STUCK_EXPORTING_THRESHOLD_MSと同値である(fable-review指摘Low-3、3箇所の独立リテラルのドリフト検知)', () => {
      expect(DRIVE_EXPORT_TRANSIENT_ERROR_RETRY_THRESHOLD_MS).to.equal(RECONCILE_GRACE_MS);
      expect(DRIVE_EXPORT_TRANSIENT_ERROR_RETRY_THRESHOLD_MS).to.equal(DRIVE_EXPORT_STUCK_EXPORTING_THRESHOLD_MS);
    });


    it('transientかつ短い閾値(10分)以上経過したdocは再エンキューされる', async () => {
      const docId = await seedDocument({
        driveExportStatus: 'error',
        driveExportError: '一時的なエラー',
        driveExportErrorKind: 'transient',
        updatedAt: admin.firestore.Timestamp.fromMillis(
          Date.now() - DRIVE_EXPORT_TRANSIENT_ERROR_RETRY_THRESHOLD_MS - BUFFER_MS
        ),
      });
      const { drive, createCalls } = makeFakeDrive({ createdIds: ['folder-office', 'exported-file-id'] });

      const result = await sweepStuckDriveExports(db, { drive, downloadFile: async () => Buffer.from('x') });

      expect(result).to.deep.equal({ requeued: 1, failed: 0, skipped: 0 });
      expect(createCalls).to.have.lengthOf(2);
      expect((await getDoc(docId)).driveExportStatus).to.equal('exported');
    });

    it('transientかつ短い閾値(10分)未満のdocはスキップされる', async () => {
      await seedDocument({
        driveExportStatus: 'error',
        driveExportError: '一時的なエラー',
        driveExportErrorKind: 'transient',
        updatedAt: admin.firestore.Timestamp.fromMillis(Date.now() - 5 * 60 * 1000), // 5分前
      });
      const { drive, createCalls } = makeFakeDrive();

      const result = await sweepStuckDriveExports(db, { drive, downloadFile: async () => Buffer.from('x') });

      expect(result).to.deep.equal({ requeued: 0, failed: 0, skipped: 1 });
      expect(createCalls).to.have.lengthOf(0);
    });

    it('permanentは短い閾値(10分)を超えても長い閾値(1時間)未満ならスキップされる(分岐が効いていることの証明)', async () => {
      await seedDocument({
        driveExportStatus: 'error',
        driveExportError: '恒久的なエラー',
        driveExportErrorKind: 'permanent',
        updatedAt: admin.firestore.Timestamp.fromMillis(
          Date.now() - DRIVE_EXPORT_TRANSIENT_ERROR_RETRY_THRESHOLD_MS - BUFFER_MS
        ),
      });
      const { drive, createCalls } = makeFakeDrive();

      const result = await sweepStuckDriveExports(db, { drive, downloadFile: async () => Buffer.from('x') });

      expect(result).to.deep.equal({ requeued: 0, failed: 0, skipped: 1 });
      expect(createCalls).to.have.lengthOf(0);
    });

    it('permanentは長い閾値(1時間)以上経過すれば再エンキューされる', async () => {
      const docId = await seedDocument({
        driveExportStatus: 'error',
        driveExportError: '恒久的なエラー',
        driveExportErrorKind: 'permanent',
        updatedAt: admin.firestore.Timestamp.fromMillis(
          Date.now() - DRIVE_EXPORT_ERROR_RETRY_THRESHOLD_MS - BUFFER_MS
        ),
      });
      const { drive, createCalls } = makeFakeDrive({ createdIds: ['folder-office', 'exported-file-id'] });

      const result = await sweepStuckDriveExports(db, { drive, downloadFile: async () => Buffer.from('x') });

      expect(result).to.deep.equal({ requeued: 1, failed: 0, skipped: 0 });
      expect(createCalls).to.have.lengthOf(2);
      expect((await getDoc(docId)).driveExportStatus).to.equal('exported');
    });

    it('driveExportErrorKind未設定(本フィールド導入前の既存エラーdoc)は長い閾値(1時間)にフォールバックする(バックフィル不要)', async () => {
      await seedDocument({
        driveExportStatus: 'error',
        driveExportError: '導入前の古いエラー',
        // driveExportErrorKindは意図的に未設定
        updatedAt: admin.firestore.Timestamp.fromMillis(
          Date.now() - DRIVE_EXPORT_TRANSIENT_ERROR_RETRY_THRESHOLD_MS - BUFFER_MS
        ),
      });
      const { drive, createCalls } = makeFakeDrive();

      const result = await sweepStuckDriveExports(db, { drive, downloadFile: async () => Buffer.from('x') });

      // 短い閾値(10分)は超えているが、未設定は長い閾値(1時間)側に倒れるためまだskipされる
      expect(result).to.deep.equal({ requeued: 0, failed: 0, skipped: 1 });
      expect(createCalls).to.have.lengthOf(0);
    });

    it('exporting状態はdriveExportErrorKindの有無に関わらずSTUCK_EXPORTING_THRESHOLD_MS(10分)のまま(誤ってerror側分岐を適用しない回帰防止)', async () => {
      await seedDocument({
        driveExportStatus: 'exporting',
        driveExportErrorKind: 'transient', // exportingでは無視されるべき残存値
        updatedAt: admin.firestore.Timestamp.fromMillis(Date.now() - 30 * 1000), // 30秒前、10分未満
      });
      const { drive, createCalls } = makeFakeDrive();

      const result = await sweepStuckDriveExports(db, { drive, downloadFile: async () => Buffer.from('x') });

      expect(result).to.deep.equal({ requeued: 0, failed: 0, skipped: 1 });
      expect(createCalls).to.have.lengthOf(0);
    });
  });

  it('exported状態のdocは対象外(クエリで除外される)', async () => {
    await seedDocument({
      driveExportStatus: 'exported',
      driveFileId: 'already-done',
      updatedAt: admin.firestore.Timestamp.fromMillis(Date.now() - 24 * 60 * 60 * 1000),
    });
    const { drive, createCalls } = makeFakeDrive();

    const result = await sweepStuckDriveExports(db, {
      drive,
      downloadFile: async () => Buffer.from('x'),
    });

    expect(result).to.deep.equal({ requeued: 0, failed: 0, skipped: 0 });
    expect(createCalls).to.have.lengthOf(0);
  });

  it(`1回のスイープで再エンキューする件数はDRIVE_EXPORT_SCHEDULED_BATCH_SIZE(${DRIVE_EXPORT_SCHEDULED_BATCH_SIZE})件を超えない`, async () => {
    const staleUpdatedAt = admin.firestore.Timestamp.fromMillis(
      Date.now() - DRIVE_EXPORT_ERROR_RETRY_THRESHOLD_MS - BUFFER_MS
    );
    const overBatchCount = DRIVE_EXPORT_SCHEDULED_BATCH_SIZE + 3;
    await Promise.all(
      Array.from({ length: overBatchCount }, () =>
        seedDocument({ driveExportStatus: 'error', updatedAt: staleUpdatedAt })
      )
    );
    const { drive } = makeFakeDrive({
      createdIds: Array.from({ length: overBatchCount * 2 }, (_, i) => `id-${i}`),
    });

    const result = await sweepStuckDriveExports(db, {
      drive,
      downloadFile: async () => Buffer.from('x'),
    });

    expect(result.requeued).to.equal(DRIVE_EXPORT_SCHEDULED_BATCH_SIZE);
  });

  it('更新対象外フィールド(customerName/fileName/officeName等)の値が変化しない(CLAUDE.md MUST)', async () => {
    const docId = await seedDocument({
      driveExportStatus: 'error',
      driveExportError: '古いエラー',
      updatedAt: admin.firestore.Timestamp.fromMillis(
        Date.now() - DRIVE_EXPORT_ERROR_RETRY_THRESHOLD_MS - BUFFER_MS
      ),
      fileName: 'keep-me.pdf',
      customerName: '不変太郎',
      officeName: '不変事業所',
      mimeType: 'application/pdf',
      fileId: 'unchanged-file-id',
    });
    const { drive } = makeFakeDrive({ createdIds: ['folder-office', 'exported-file-id'] });

    await sweepStuckDriveExports(db, { drive, downloadFile: async () => Buffer.from('x') });

    const data = await getDoc(docId);
    expect(data.fileName).to.equal('keep-me.pdf');
    expect(data.customerName).to.equal('不変太郎');
    expect(data.officeName).to.equal('不変事業所');
    expect(data.mimeType).to.equal('application/pdf');
    expect(data.fileId).to.equal('unchanged-file-id');
  });

  it('sweep経由での再エンキュー(requeue)自体はdriveExportErrorKindを書き換えない(sweepは読むだけで書かない、Issue #881)', async () => {
    const docId = await seedDocument({
      driveExportStatus: 'error',
      driveExportErrorKind: 'permanent',
      updatedAt: admin.firestore.Timestamp.fromMillis(
        Date.now() - DRIVE_EXPORT_ERROR_RETRY_THRESHOLD_MS - BUFFER_MS
      ),
    });
    const { drive } = makeFakeDrive({ createdIds: ['folder-office', 'exported-file-id'] });

    await sweepStuckDriveExports(db, { drive, downloadFile: async () => Buffer.from('x') });

    const data = await getDoc(docId);
    expect(data.driveExportStatus).to.equal('exported');
    // 成功時はexecuteDriveExport()のクレームtxがdriveExportErrorKindをdeleteFieldするため
    // 消える(sweep自体が書き換えるわけではない)。
    expect(data.driveExportErrorKind).to.be.undefined;
  });

  it('対象docが0件の場合は何もせずrequeued/skipped共に0を返す', async () => {
    const { drive, createCalls } = makeFakeDrive();

    const result = await sweepStuckDriveExports(db, {
      drive,
      downloadFile: async () => Buffer.from('x'),
    });

    expect(result).to.deep.equal({ requeued: 0, failed: 0, skipped: 0 });
    expect(createCalls).to.have.lengthOf(0);
  });

  it('claimに成功してもexportDocument()が失敗したdocはfailedとして数え、requeued(実成功件数)には含めない(sweepカウンタの成功/失敗混同によるstarvation回帰)', async () => {
    const staleUpdatedAt = admin.firestore.Timestamp.fromMillis(
      Date.now() - DRIVE_EXPORT_ERROR_RETRY_THRESHOLD_MS - BUFFER_MS
    );
    // documentIdの辞書順でfailingDocsがsuccessDocより必ず先に来るよう明示IDを使う。
    const failingIds = Array.from({ length: DRIVE_EXPORT_SCHEDULED_BATCH_SIZE }, (_, i) => `a-fail-${i}`);
    const successId = 'z-success';
    const baseDoc = {
      fileId: 'gmail-file-1',
      fileName: 'original.pdf',
      mimeType: 'application/pdf',
      documentType: 'ケアプラン',
      customerName: '鈴木花子',
      officeName: '事業所A',
      fileDate: admin.firestore.Timestamp.fromDate(new Date(2026, 0, 1)),
      isDuplicateCustomer: false,
      totalPages: 1,
      targetPageNumber: 1,
      status: 'processed',
      careManager: '田中太郎',
      customerId: 'customer-1',
      verified: true,
      driveExportStatus: 'error',
      updatedAt: staleUpdatedAt,
    };
    await Promise.all(
      failingIds.map((id) =>
        db.doc(`documents/${id}`).set({
          ...baseDoc,
          fileUrl: 'gs://test-bucket/original/fail.pdf',
          driveExportError: '恒久的に失敗するエラー(顧客未確定等を模擬)',
        })
      )
    );
    await db.doc(`documents/${successId}`).set({
      ...baseDoc,
      fileUrl: 'gs://test-bucket/original/success.pdf',
      driveExportError: '[backfill] Feature Flag有効化前にverifiedされたdocumentの遡及エクスポート待ち',
    });
    const { drive } = makeFakeDrive();

    const result = await sweepStuckDriveExports(db, {
      drive,
      downloadFile: async (fileUrl: string) => {
        if (fileUrl.includes('fail')) {
          throw new Error('恒久的に失敗するエラー(simulated)');
        }
        return Buffer.from('x');
      },
    });

    // 修正前: claim成功時点でrequeued++するため、恒久失敗10件だけでBATCH_SIZE上限に
    // 達しsuccessIdへ到達する前にbreakしていた(successIdはerrorのまま取り残される)。
    expect((await getDoc(successId)).driveExportStatus).to.equal('exported');
    expect(result.requeued).to.equal(1);
    expect(result.failed).to.equal(DRIVE_EXPORT_SCHEDULED_BATCH_SIZE);
  });

  describe('ページネーション(code-review high指摘#44対応)', () => {
    it('starvation回帰: PAGE_SIZEを超えるbacklogでも複数回のスイープで全件処理され、取りこぼしが発生しない', async () => {
      // code-review xhigh指摘#1対応(2026-07-22)に伴い改訂: 旧テストは「2回のスイープで
      // 末尾docが処理される」ことのみ確認していたが、これは実は旧実装のバグ(カーソルが
      // 走査済み位置ではなく取得ページ全体の末尾まで進む)により11〜40件目が読み飛ばされた
      // 結果、たまたま末尾(41〜45件目)だけが2回目のスイープで拾われていた挙動だった。
      // 修正後は1スイープにつきBATCH_SIZE(10)件ずつ着実に進むため、45件全件を取りこぼし
      // なく処理できることを確認する(中間の11〜40件目も含む)。
      const staleUpdatedAt = admin.firestore.Timestamp.fromMillis(
        Date.now() - DRIVE_EXPORT_ERROR_RETRY_THRESHOLD_MS - BUFFER_MS
      );
      const totalCount = DRIVE_EXPORT_SCHEDULED_PAGE_SIZE + 5; // 45件、40件のページを超えるbacklog
      const docIds = await Promise.all(
        Array.from({ length: totalCount }, () =>
          seedDocument({ driveExportStatus: 'error', updatedAt: staleUpdatedAt })
        )
      );
      const { drive } = makeFakeDrive({
        createdIds: Array.from({ length: totalCount * 2 }, (_, i) => `id-${i}`),
      });

      let totalRequeued = 0;
      // 45件をBATCH_SIZE(10)件ずつ処理するには最大5回のスイープで足りるが、
      // 安全マージンを見て十分な回数まで繰り返す
      for (let i = 0; i < 10; i++) {
        const result = await sweepStuckDriveExports(db, {
          drive,
          downloadFile: async () => Buffer.from('x'),
        });
        totalRequeued += result.requeued;
        if (result.requeued === 0 && result.skipped === 0) break; // 対象0件=全件処理済み
      }

      expect(totalRequeued).to.equal(totalCount);
      const allDocs = await Promise.all(docIds.map((id) => getDoc(id)));
      expect(allDocs.every((d) => d.driveExportStatus === 'exported')).to.equal(true);
    });

    it('取りこぼし回帰(code-review xhigh指摘#1対応): 1ページ内でrequeue上限に達し早期breakしても中間のdocが読み飛ばされない', async () => {
      const staleUpdatedAt = admin.firestore.Timestamp.fromMillis(
        Date.now() - DRIVE_EXPORT_ERROR_RETRY_THRESHOLD_MS - BUFFER_MS
      );
      // ちょうどPAGE_SIZE(40)件のbacklog。1回目のスイープは全件を1ページで取得するが、
      // BATCH_SIZE(10)件requeueした時点でbreakするため、11件目以降(30件)は未走査のまま残る。
      const docIds = await Promise.all(
        Array.from({ length: DRIVE_EXPORT_SCHEDULED_PAGE_SIZE }, () =>
          seedDocument({ driveExportStatus: 'error', updatedAt: staleUpdatedAt })
        )
      );
      const sortedIds = [...docIds].sort();
      // 11件目(0-indexed: BATCH_SIZE番目)は1回目のスイープでは未走査のはず
      const untouchedDocId = sortedIds[DRIVE_EXPORT_SCHEDULED_BATCH_SIZE];
      const { drive } = makeFakeDrive({
        createdIds: Array.from({ length: DRIVE_EXPORT_SCHEDULED_PAGE_SIZE * 2 }, (_, i) => `id-${i}`),
      });

      const first = await sweepStuckDriveExports(db, {
        drive,
        downloadFile: async () => Buffer.from('x'),
      });
      expect(first.requeued).to.equal(DRIVE_EXPORT_SCHEDULED_BATCH_SIZE);
      expect((await getDoc(untouchedDocId)).driveExportStatus).to.equal('error');

      const second = await sweepStuckDriveExports(db, {
        drive,
        downloadFile: async () => Buffer.from('x'),
      });
      // 修正前はカーソルがページ末尾(40件目)まで進み、2回目のクエリはstartAfter(40件目)と
      // なって0件を返す(11〜40件目が永久に読み飛ばされる)。修正後はカーソルが「実際に
      // 走査した最後(10件目)」に留まるため、2回目のスイープで11件目以降が正しく処理される。
      expect(second.requeued).to.equal(DRIVE_EXPORT_SCHEDULED_BATCH_SIZE);
      expect((await getDoc(untouchedDocId)).driveExportStatus).to.equal('exported');
    });

    it('ページ末尾(スキャン件数がPAGE_SIZE未満)に達したらカーソルをリセットし次回は先頭から周回する', async () => {
      const staleUpdatedAt = admin.firestore.Timestamp.fromMillis(
        Date.now() - DRIVE_EXPORT_ERROR_RETRY_THRESHOLD_MS - BUFFER_MS
      );
      await Promise.all(
        Array.from({ length: 3 }, () =>
          seedDocument({ driveExportStatus: 'error', updatedAt: staleUpdatedAt })
        )
      );
      const { drive } = makeFakeDrive({ createdIds: ['a', 'b', 'c', 'd', 'e', 'f'] });

      const result = await sweepStuckDriveExports(db, {
        drive,
        downloadFile: async () => Buffer.from('x'),
      });
      expect(result.requeued).to.equal(3);

      const cursorSnap = await db.doc('internal/driveExportSweepState').get();
      expect(cursorSnap.data()?.lastDocId ?? null).to.be.null;
    });
  });
});
