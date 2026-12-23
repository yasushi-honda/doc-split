/**
 * `functions/src/drive/exportDocument.ts` 統合テスト(ADR-0022, Firestore emulator)
 *
 * Drive API / Storage は実呼出しせず、`ExportDocumentDeps`経由でfakeを注入する。
 * Firestoreの読込(document/customer master/settings)と書戻し(driveFileId等)は
 * emulatorで実際に検証する。
 *
 * `runId`所有権チェック(ADR-0022 code-review CONFIRMED指摘対応): 本番では
 * `executeDriveExport.ts`がクレーム時に`driveExportRunId`を書込んでから`exportDocument()`
 * を呼ぶため、`seedDocument()`は既定で`TEST_RUN_ID`を`driveExportRunId`として持つ
 * (実際の前提条件を再現)。
 *
 * 実行: firebase emulators:exec --only firestore --project export-document-integration-test \
 *         'npm run test:integration'
 */

import './helpers/initFirestoreEmulator';

import { expect } from 'chai';
import * as admin from 'firebase-admin';
import { drive_v3 } from 'googleapis';
import { cleanupCollections } from './helpers/cleanupEmulator';
import {
  exportDocument,
  DriveSettingsIncompleteError,
  AmbiguousFileError,
  CustomerUnconfirmedError,
} from '../src/drive/exportDocument';
import { FuriganaMissingError, FileDateMissingError } from '../src/drive/folderPath';
import { AmbiguousFolderError } from '../src/drive/findOrCreateFolder';
import { MASTER_PATHS } from '../src/utils/masterPaths';
import type { DriveFolderTemplate } from '../../shared/types';

const db = admin.firestore();
const COLLECTIONS_TO_CLEAN: readonly string[] = [
  'documents',
  'settings',
  MASTER_PATHS.customers,
  MASTER_PATHS.documents,
  // Issue #871 claimプロトコル(PR-4): findOrCreateFolderが書き込むdriveFolderLocksを
  // クリアしないと、あるテストが確定させたclaim(folderId=folder-office等)が次のテストの
  // fake drive状態と食い違い、DivergentFolderClaimErrorで軒並み失敗する。
  'driveFolderLocks',
];

const TEMPLATE: DriveFolderTemplate = [
  { type: 'fixed', value: '事業所A' },
  { type: 'customer', format: 'furiganaInitialSpaceName' },
];

const TEST_RUN_ID = 'test-run-id';

interface FakeFile {
  id: string;
  name: string;
}

/**
 * `q`の内容でフォルダ検索(mimeType=folder)とファイル検索(appProperties経由の
 * docId冪等性チェック。driveFileId優先パスの重複再確認も同じqの形を使う)を
 * 区別してfakeの応答を切り替える。
 *
 * `getFile`は`files.get()`(driveFileId優先解決の第一段)の応答を制御する:
 * - `{ parents: [...], trashed?: boolean }`: そのidのファイルが指定の親フォルダ配下に
 *   存在する。`trashed: true`はゴミ箱移動済みを表す
 * - `'not-found'`: 404、`error.code`のみに設定(手動削除等を想定) → フォールバックへ
 * - `'not-found-status-shape'`: 404、実際のgaxiosエラー形状を模して`error.status`
 *   のみに設定(`error.code`は無し) → フォールバックへ
 * - 省略: `doc.driveFileId`が無いテストケースでは呼ばれない想定
 */
function makeFakeDrive(opts: {
  listFiles?: FakeFile[];
  existingFiles?: FakeFile[];
  createdIds?: string[];
  getFile?: { parents: string[]; trashed?: boolean } | 'not-found' | 'not-found-status-shape';
}) {
  let createIndex = 0;
  const listCalls: Record<string, unknown>[] = [];
  const createCalls: Record<string, unknown>[] = [];
  const getCalls: Record<string, unknown>[] = [];
  const updateCalls: Record<string, unknown>[] = [];

  const drive = {
    files: {
      list: async (params: Record<string, unknown>) => {
        listCalls.push(params);
        const q = (params.q as string | undefined) ?? '';
        if (q.includes('appProperties')) {
          return { data: { files: opts.existingFiles ?? [] } };
        }
        return { data: { files: opts.listFiles ?? [] } };
      },
      create: async (params: Record<string, unknown>) => {
        createCalls.push(params);
        const id = opts.createdIds?.[createIndex] ?? `created-${createIndex}`;
        createIndex++;
        return { data: { id } };
      },
      get: async (params: Record<string, unknown>) => {
        getCalls.push(params);
        if (opts.getFile === 'not-found') {
          const notFound = new Error('File not found') as Error & { code: number };
          notFound.code = 404;
          throw notFound;
        }
        if (opts.getFile === 'not-found-status-shape') {
          // 実際のgaxios GaxiosErrorの形状: HTTPステータスはstatusにのみ設定され、
          // codeはnetwork層エラー専用でHTTP 404では設定されない
          const notFound = new Error('File not found') as Error & { status: number };
          notFound.status = 404;
          throw notFound;
        }
        return { data: { parents: opts.getFile?.parents ?? [], trashed: opts.getFile?.trashed ?? false } };
      },
      update: async (params: Record<string, unknown>) => {
        updateCalls.push(params);
        return { data: { id: params.fileId } };
      },
    },
  } as unknown as drive_v3.Drive;

  return { drive, listCalls, createCalls, getCalls, updateCalls };
}

async function seedDocument(overrides: Record<string, unknown> = {}): Promise<string> {
  const docRef = db.collection('documents').doc();
  await docRef.set({
    fileId: 'gmail-file-1',
    fileName: 'original.pdf',
    displayFileName: '書類_事業所A_20260101_鈴木花子.pdf',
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
    driveExportStatus: 'exporting',
    driveExportRunId: TEST_RUN_ID,
    ...overrides,
  });
  return docRef.id;
}

async function seedCustomer(
  furigana: string | undefined = 'スズキハナコ',
  name = '鈴木花子'
): Promise<void> {
  await db.doc(`${MASTER_PATHS.customers}/customer-1`).set({
    name,
    ...(furigana !== undefined ? { furigana } : {}),
  });
}

/**
 * documentCategoryセグメントのフォルダ名解決(codex review P1指摘対応、2026-08-05)用に
 * masters/documents/itemsへ書類種別マスターを登録する。`name`はdoc.documentTypeと
 * 一致させる想定(exportDocument.tsが`where('name', '==', doc.documentType)`で引く)。
 */
async function seedDocumentTypeMaster(
  name: string,
  category: string | undefined
): Promise<void> {
  await db.collection(MASTER_PATHS.documents).add({
    name,
    ...(category !== undefined ? { category } : {}),
  });
}

/**
 * 同名の顧客マスターを`count`件登録する(顧客未確定ゲートの曖昧性判定テスト用、
 * ADR-0022再設計)。1件目のidは`customer-1`(seedDocumentの既定customerIdと一致)。
 */
async function seedCollidingCustomers(
  name: string,
  count: number,
  furigana: string | undefined = 'スズキハナコ'
): Promise<void> {
  await Promise.all(
    Array.from({ length: count }, (_, i) =>
      db.doc(`${MASTER_PATHS.customers}/customer-${i + 1}`).set({
        name,
        ...(i === 0 && furigana !== undefined ? { furigana } : {}),
      })
    )
  );
}

interface FirestoreFailureOptions {
  /** runTransaction()の呼び出しを失敗させるか(exportDocument()は成功時writebackの1回のみ呼ぶ)。 */
  failTransaction?: boolean;
  /** trueならフォールバック経路の`docRef.update()`も失敗させる(両方の書戻しが失敗するケースの検証用) */
  failDocUpdate?: boolean;
}

/**
 * Issue #952回帰テスト用: `firestore.runTransaction()`・`docRef.update()`(フォールバック経路)
 * を合成エラーで失敗させ、それ以外は実emulatorへ委譲するラッパー(executeDriveExportIntegration
 * .test.tsの`wrapFirestoreWithFailures`と同型、Issue #947 PR #951参照)。
 */
function wrapFirestoreWithFailures(
  target: admin.firestore.Firestore,
  options: FirestoreFailureOptions
): admin.firestore.Firestore {
  return new Proxy(target, {
    get(t, prop, receiver) {
      if (prop === 'runTransaction' && options.failTransaction) {
        return async () => {
          throw new Error('simulated runTransaction failure');
        };
      }
      if (prop === 'doc' && options.failDocUpdate) {
        return (path: string) => {
          const realDocRef = (t.doc as (p: string) => admin.firestore.DocumentReference)(path);
          return new Proxy(realDocRef, {
            get(dt, dprop, dreceiver) {
              if (dprop === 'update') {
                return async () => {
                  throw new Error('simulated fallback update failure');
                };
              }
              const value = Reflect.get(dt, dprop, dreceiver);
              return typeof value === 'function' ? (value as (...a: unknown[]) => unknown).bind(dt) : value;
            },
          });
        };
      }
      const value = Reflect.get(t, prop, receiver);
      return typeof value === 'function' ? (value as (...a: unknown[]) => unknown).bind(t) : value;
    },
  }) as admin.firestore.Firestore;
}

async function seedDriveSettings(overrides: Record<string, unknown> = {}): Promise<void> {
  await db.doc('settings/drive').set({
    rootFolderId: 'root-folder-id',
    template: TEMPLATE,
    furiganaFallback: 'stop',
    ...overrides,
  });
}

describe('exportDocument (ADR-0022 Phase 1)', () => {
  beforeEach(async () => {
    await cleanupCollections(db, COLLECTIONS_TO_CLEAN);
  });

  it('ハッピーパス: 2階層フォルダを作成しPDFを配置、driveFileId/driveExportedAt/driveExportStatusを書戻す', async () => {
    const docId = await seedDocument();
    await seedCustomer();
    await seedDriveSettings();
    const { drive, createCalls } = makeFakeDrive({
      createdIds: ['folder-office', 'folder-customer', 'exported-file-id'],
    });

    await exportDocument(docId, TEST_RUN_ID, {
      drive,
      downloadFile: async () => Buffer.from('fake-pdf-bytes'),
    });

    expect(createCalls).to.have.lengthOf(3);

    // フォルダ作成リクエストにはIssue #871 claimプロトコル(docSplitFolderClaim)の
    // 冪等キーが付与される(値はattemptIdごとのUUIDのため、キー存在のみ検証する)。
    const officeCall = createCalls[0].requestBody as {
      name: string;
      mimeType: string;
      parents: string[];
      appProperties?: Record<string, string>;
    };
    expect(officeCall.name).to.equal('事業所A');
    expect(officeCall.mimeType).to.equal('application/vnd.google-apps.folder');
    expect(officeCall.parents).to.deep.equal(['root-folder-id']);
    expect(officeCall.appProperties?.docSplitFolderClaim).to.be.a('string');

    const customerCall = createCalls[1].requestBody as {
      name: string;
      mimeType: string;
      parents: string[];
      appProperties?: Record<string, string>;
    };
    expect(customerCall.name).to.equal('ス　鈴木花子');
    expect(customerCall.mimeType).to.equal('application/vnd.google-apps.folder');
    expect(customerCall.parents).to.deep.equal(['folder-office']);
    expect(customerCall.appProperties?.docSplitFolderClaim).to.be.a('string');

    const fileCall = createCalls[2];
    const fileBody = fileCall.requestBody as { name: string; parents: string[]; appProperties: Record<string, string> };
    expect(fileBody.name).to.equal('書類_事業所A_20260101_鈴木花子.pdf');
    expect(fileBody.parents).to.deep.equal(['folder-customer']);
    expect(fileBody.appProperties).to.deep.equal({ docSplitDocId: docId });
    expect((fileCall.media as { mimeType: string }).mimeType).to.equal('application/pdf');

    const docSnap = await db.doc(`documents/${docId}`).get();
    const data = docSnap.data()!;
    expect(data.driveFileId).to.equal('exported-file-id');
    expect(data.driveExportStatus).to.equal('exported');
    expect(data.driveExportedAt).to.not.be.undefined;
  });

  it('更新対象外フィールド(customerName/careManager/officeName等)の値が変化しない(CLAUDE.md MUST)', async () => {
    const docId = await seedDocument({
      fileName: 'keep-me.pdf',
      customerName: '不変花子',
      officeName: '不変事業所',
      careManager: '不変太郎',
    });
    await seedCustomer('スズキハナコ', '不変花子'); // doc.customerNameと一致させる(name↔id乖離チェック対策)
    await seedDriveSettings();
    const { drive } = makeFakeDrive({
      createdIds: ['folder-office', 'folder-customer', 'exported-file-id'],
    });

    await exportDocument(docId, TEST_RUN_ID, { drive, downloadFile: async () => Buffer.from('x') });

    const data = (await db.doc(`documents/${docId}`).get()).data()!;
    expect(data.fileName).to.equal('keep-me.pdf');
    expect(data.customerName).to.equal('不変花子');
    expect(data.officeName).to.equal('不変事業所');
    expect(data.careManager).to.equal('不変太郎');
  });

  it('appPropertiesに一致する既存ファイルが1件見つかった場合はidを再利用しつつ内容を最新化する(#54孤児ファイルstale内容対応)', async () => {
    const docId = await seedDocument();
    await seedCustomer();
    await seedDriveSettings();
    const { drive, createCalls, updateCalls } = makeFakeDrive({
      createdIds: ['folder-office', 'folder-customer'], // フォルダ用の2件のみ(ファイルは既存流用のため未使用)
      existingFiles: [{ id: 'orphaned-file-from-prior-run', name: '書類_事業所A_20260101_鈴木花子.pdf' }],
    });

    await exportDocument(docId, TEST_RUN_ID, { drive, downloadFile: async () => Buffer.from('fresh-bytes') });

    // フォルダ作成2回のみ(ファイルのcreateは呼ばれない、既存idを再利用)
    expect(createCalls).to.have.lengthOf(2);
    // #54対応: idを再利用する場合も内容(media)を最新化する(このorphanが
    // resolveDriveFile()のtrashed/404フォールバック経由で見つかった古い版の
    // 可能性があり、内容が現在のfileUrlと一致する保証がないため)
    expect(updateCalls).to.have.lengthOf(1);
    expect(updateCalls[0].fileId).to.equal('orphaned-file-from-prior-run');
    expect((updateCalls[0].media as { mimeType: string }).mimeType).to.equal('application/pdf');

    const data = (await db.doc(`documents/${docId}`).get()).data()!;
    expect(data.driveFileId).to.equal('orphaned-file-from-prior-run');
    expect(data.driveExportStatus).to.equal('exported');
  });

  // ADR-0022 code-review xhigh指摘対応(2026-07-21): reprocess時にdriveFileIdをクリア
  // しない設計への変更に伴う回帰テスト群。driveFileIdが既にある場合はappProperties検索
  // ではなくdriveFileIdを直接参照したmove/rename/内容更新に切り替わることを検証する。
  describe('driveFileId優先のmove/rename/内容更新(code-review xhigh指摘対応)', () => {
    it('driveFileIdあり+フォルダパス不変: files.updateで内容更新のみ行い、files.createは呼ばれず同一idを返す', async () => {
      const docId = await seedDocument({ driveFileId: 'prior-file-id' });
      await seedCustomer();
      await seedDriveSettings();
      const { drive, createCalls, getCalls, updateCalls } = makeFakeDrive({
        createdIds: ['folder-office', 'folder-customer'], // フォルダのみ(ファイルcreateは発生しない想定)
        getFile: { parents: ['folder-customer'] }, // 既に解決後の親フォルダ配下にある
      });

      await exportDocument(docId, TEST_RUN_ID, { drive, downloadFile: async () => Buffer.from('updated-bytes') });

      expect(getCalls).to.have.lengthOf(1);
      expect(getCalls[0].fileId).to.equal('prior-file-id');
      expect(createCalls).to.have.lengthOf(2); // フォルダのみ、ファイルのcreateなし
      expect(updateCalls).to.have.lengthOf(1);
      expect(updateCalls[0].fileId).to.equal('prior-file-id');
      expect(updateCalls[0].addParents).to.equal('folder-customer');
      expect(updateCalls[0]).to.not.have.property('removeParents'); // 移動不要
      expect((updateCalls[0].requestBody as { name: string }).name).to.equal('書類_事業所A_20260101_鈴木花子.pdf');
      expect((updateCalls[0].media as { mimeType: string }).mimeType).to.equal('application/pdf');

      const data = (await db.doc(`documents/${docId}`).get()).data()!;
      expect(data.driveFileId).to.equal('prior-file-id');
      expect(data.driveExportStatus).to.equal('exported');
    });

    it('driveFileIdあり+フォルダパス変化: files.updateがaddParents/removeParents付きで呼ばれ、旧フォルダに孤児が残らない', async () => {
      const docId = await seedDocument({ driveFileId: 'prior-file-id' });
      await seedCustomer();
      await seedDriveSettings();
      const { drive, createCalls, updateCalls } = makeFakeDrive({
        createdIds: ['folder-office', 'folder-customer'],
        getFile: { parents: ['old-folder-id'] }, // 訂正前は別フォルダに存在していた
      });

      await exportDocument(docId, TEST_RUN_ID, { drive, downloadFile: async () => Buffer.from('x') });

      expect(createCalls).to.have.lengthOf(2); // ファイルのcreateは発生しない(移動のみ)
      expect(updateCalls).to.have.lengthOf(1);
      expect(updateCalls[0].fileId).to.equal('prior-file-id');
      expect(updateCalls[0].addParents).to.equal('folder-customer');
      expect(updateCalls[0].removeParents).to.equal('old-folder-id');

      const data = (await db.doc(`documents/${docId}`).get()).data()!;
      expect(data.driveFileId).to.equal('prior-file-id'); // 新規ファイルではなく同一idのまま(孤児化しない)
    });

    it('driveFileIdあり+files.getが404: findOrUploadFile(appPropertiesフォールバック)経路で新規アップロードする', async () => {
      const docId = await seedDocument({ driveFileId: 'stale-file-id' }); // ユーザーがDrive上で手動削除した想定
      await seedCustomer();
      await seedDriveSettings();
      const { drive, createCalls, updateCalls } = makeFakeDrive({
        createdIds: ['folder-office', 'folder-customer', 'recreated-file-id'],
        getFile: 'not-found',
      });

      await exportDocument(docId, TEST_RUN_ID, { drive, downloadFile: async () => Buffer.from('x') });

      expect(updateCalls).to.have.lengthOf(0);
      expect(createCalls).to.have.lengthOf(3); // フォルダ2件 + ファイル新規作成1件
      const data = (await db.doc(`documents/${docId}`).get()).data()!;
      expect(data.driveFileId).to.equal('recreated-file-id');
    });

    // /code-review high指摘対応(2026-07-21): 実際のgaxios GaxiosErrorはHTTPステータスを
    // error.statusに設定し、error.codeはnetwork層エラー専用でHTTP 404には使われない。
    // 単純な`error.code===404`比較では本番で常にfalseになり、404フォールバックが
    // 死んだコードパスになっていた(実装のnode_modules/gaxios確認で判明)。
    it('driveFileIdあり+files.getが実際のgaxios形状(error.statusのみに404、codeは未設定)で失敗: findOrUploadFileにフォールバックする', async () => {
      const docId = await seedDocument({ driveFileId: 'stale-file-id-status-shape' });
      await seedCustomer();
      await seedDriveSettings();
      const { drive, createCalls, updateCalls } = makeFakeDrive({
        createdIds: ['folder-office', 'folder-customer', 'recreated-file-id-status-shape'],
        getFile: 'not-found-status-shape',
      });

      await exportDocument(docId, TEST_RUN_ID, { drive, downloadFile: async () => Buffer.from('x') });

      expect(updateCalls).to.have.lengthOf(0);
      expect(createCalls).to.have.lengthOf(3);
      const data = (await db.doc(`documents/${docId}`).get()).data()!;
      expect(data.driveFileId).to.equal('recreated-file-id-status-shape');
    });

    // /code-review high指摘対応(2026-07-21): drive.fileスコープでは完全削除ができず
    // ゴミ箱移動(trashed:true)のみ許可される(ADR-0022 Decision2)。files.get()はtrashed
    // ファイルでも200で成功するため、trashedを見ないとゴミ箱内のファイルへ不可視のまま
    // 上書きし続けるsilent failureになっていた。
    it('driveFileIdあり+Drive上でゴミ箱移動(trashed)されている: files.updateを呼ばずfindOrUploadFileにフォールバックする', async () => {
      const docId = await seedDocument({ driveFileId: 'trashed-file-id' });
      await seedCustomer();
      await seedDriveSettings();
      const { drive, createCalls, updateCalls } = makeFakeDrive({
        createdIds: ['folder-office', 'folder-customer', 'recreated-after-trash-file-id'],
        getFile: { parents: ['folder-customer'], trashed: true },
      });

      await exportDocument(docId, TEST_RUN_ID, { drive, downloadFile: async () => Buffer.from('x') });

      expect(updateCalls).to.have.lengthOf(0); // ゴミ箱内ファイルへは書き込まない
      expect(createCalls).to.have.lengthOf(3);
      const data = (await db.doc(`documents/${docId}`).get()).data()!;
      expect(data.driveFileId).to.equal('recreated-after-trash-file-id');
    });

    // /code-review high指摘対応(2026-07-21): driveFileId確定後は、findOrUploadFile()が
    // 持つappPropertiesベースの重複検知(AmbiguousFileError)を永久に経由しなくなっていた。
    // ADRの「以後AmbiguousFileErrorで恒久停止」という記述を毎回のエクスポートで再現する。
    it('driveFileIdあり+同じappPropertiesを持つ別ファイルが対象フォルダに存在する: AmbiguousFileErrorをthrowしfiles.updateは呼ばれない', async () => {
      const docId = await seedDocument({ driveFileId: 'known-file-id' });
      await seedCustomer();
      await seedDriveSettings();
      const { drive, createCalls, updateCalls } = makeFakeDrive({
        createdIds: ['folder-office', 'folder-customer'],
        getFile: { parents: ['folder-customer'] },
        existingFiles: [
          { id: 'known-file-id', name: '書類_事業所A_20260101_鈴木花子.pdf' },
          { id: 'orphan-duplicate-id', name: '書類_事業所A_20260101_鈴木花子.pdf' },
        ],
      });

      try {
        await exportDocument(docId, TEST_RUN_ID, { drive, downloadFile: async () => Buffer.from('x') });
        expect.fail('AmbiguousFileErrorがthrowされるべき');
      } catch (error) {
        expect(error).to.be.instanceOf(AmbiguousFileError);
      }

      expect(updateCalls).to.have.lengthOf(0); // 重複検知で停止、内容更新は発生しない
      expect(createCalls).to.have.lengthOf(2); // フォルダのみ
      const data = (await db.doc(`documents/${docId}`).get()).data()!;
      expect(data.driveFileId).to.equal('known-file-id'); // 元の値のまま変化なし
      expect(data.driveExportStatus).to.equal('exporting'); // seedDocumentの初期値のまま
    });

    it('driveFileIdなし(初回エクスポート): files.get/files.updateは一切呼ばれず既存のfindOrUploadFile経路のまま動作する', async () => {
      const docId = await seedDocument(); // driveFileId未設定(初回エクスポート)
      await seedCustomer();
      await seedDriveSettings();
      const { drive, createCalls, getCalls, updateCalls } = makeFakeDrive({
        createdIds: ['folder-office', 'folder-customer', 'first-export-file-id'],
      });

      await exportDocument(docId, TEST_RUN_ID, { drive, downloadFile: async () => Buffer.from('x') });

      expect(getCalls).to.have.lengthOf(0);
      expect(updateCalls).to.have.lengthOf(0);
      expect(createCalls).to.have.lengthOf(3);
      const data = (await db.doc(`documents/${docId}`).get()).data()!;
      expect(data.driveFileId).to.equal('first-export-file-id');
    });
  });

  it('appPropertiesに一致する既存ファイルが2件以上見つかった場合はAmbiguousFileErrorをthrowし、Firestore書込みは発生しない', async () => {
    const docId = await seedDocument();
    await seedCustomer();
    await seedDriveSettings();
    const { drive, createCalls } = makeFakeDrive({
      createdIds: ['folder-office', 'folder-customer'],
      existingFiles: [
        { id: 'dup-file-1', name: '書類_事業所A_20260101_鈴木花子.pdf' },
        { id: 'dup-file-2', name: '書類_事業所A_20260101_鈴木花子.pdf' },
      ],
    });

    try {
      await exportDocument(docId, TEST_RUN_ID, { drive, downloadFile: async () => Buffer.from('x') });
      expect.fail('AmbiguousFileErrorがthrowされるべき');
    } catch (error) {
      expect(error).to.be.instanceOf(AmbiguousFileError);
    }

    // フォルダは正常に解決されるが、ファイルのcreateには到達しない
    expect(createCalls).to.have.lengthOf(2);
    const docSnap = await db.doc(`documents/${docId}`).get();
    expect(docSnap.data()!.driveFileId).to.be.undefined;
    expect(docSnap.data()!.driveExportStatus).to.equal('exporting'); // seedDocumentの初期値のまま
  });

  it('runIdが現在のdriveExportRunIdと一致しない場合、Drive操作は実行されるがFirestore書戻しはスキップされる(superseded、並行実行対策)', async () => {
    // 別の実行(runId不一致)に所有権が引き継がれた状態を模す
    const docId = await seedDocument({ driveExportRunId: 'another-run-id' });
    await seedCustomer();
    await seedDriveSettings();
    const { drive, createCalls } = makeFakeDrive({
      createdIds: ['folder-office', 'folder-customer', 'exported-file-id'],
    });

    // 自分はTEST_RUN_IDを持つが、ライブのdocはalready 'another-run-id'に所有権が移っている
    await exportDocument(docId, TEST_RUN_ID, { drive, downloadFile: async () => Buffer.from('x') });

    // Drive側の操作(フォルダ作成・ファイルアップロード)自体は実行される
    expect(createCalls).to.have.lengthOf(3);
    // だがFirestoreへの書戻しはスキップされ、driveExportRunIdの持ち主(another-run-id側)の状態を破壊しない
    const data = (await db.doc(`documents/${docId}`).get()).data()!;
    expect(data.driveFileId).to.be.undefined;
    expect(data.driveExportStatus).to.equal('exporting');
    expect(data.driveExportRunId).to.equal('another-run-id');
  });

  it('フリガナ欠損 + furiganaFallback:stop(デフォルト)はFuriganaMissingErrorをthrowし、Drive/Firestore書込みは一切発生しない', async () => {
    const docId = await seedDocument({ customerId: null });
    await seedDriveSettings();
    const { drive, listCalls, createCalls } = makeFakeDrive({});

    try {
      await exportDocument(docId, TEST_RUN_ID, { drive, downloadFile: async () => Buffer.from('x') });
      expect.fail('FuriganaMissingErrorがthrowされるべき');
    } catch (error) {
      expect(error).to.be.instanceOf(FuriganaMissingError);
    }

    expect(listCalls).to.have.lengthOf(0);
    expect(createCalls).to.have.lengthOf(0);

    const docSnap = await db.doc(`documents/${docId}`).get();
    expect(docSnap.data()!.driveFileId).to.be.undefined;
    expect(docSnap.data()!.driveExportStatus).to.equal('exporting'); // seedDocumentの初期値のまま
  });

  it('フリガナ欠損 + furiganaFallback:useNameInitialは氏名頭文字で代替してエクスポートに成功する', async () => {
    const docId = await seedDocument({ customerId: null });
    await seedDriveSettings({ furiganaFallback: 'useNameInitial' });
    const { drive, createCalls } = makeFakeDrive({
      createdIds: ['folder-office', 'folder-customer', 'exported-file-id'],
    });

    await exportDocument(docId, TEST_RUN_ID, { drive, downloadFile: async () => Buffer.from('x') });

    const customerCall = createCalls[1].requestBody as { name: string };
    expect(customerCall.name).to.equal('鈴　鈴木花子');
  });

  it('fileDateがnullでdateセグメント対象カテゴリの場合はFileDateMissingErrorをthrowし、Drive/Firestore書込みは一切発生しない(#45)', async () => {
    const docId = await seedDocument({ fileDate: null });
    await seedCustomer();
    const templateWithDate: DriveFolderTemplate = [
      ...TEMPLATE,
      { type: 'date', format: 'YYYY年MM月', onlyForCategories: ['ケアプラン'] },
    ];
    await seedDriveSettings({ template: templateWithDate });
    const { drive, listCalls, createCalls } = makeFakeDrive({});

    try {
      await exportDocument(docId, TEST_RUN_ID, { drive, downloadFile: async () => Buffer.from('x') });
      expect.fail('FileDateMissingErrorがthrowされるべき');
    } catch (error) {
      expect(error).to.be.instanceOf(FileDateMissingError);
    }

    expect(listCalls).to.have.lengthOf(0);
    expect(createCalls).to.have.lengthOf(0);
    const docSnap = await db.doc(`documents/${docId}`).get();
    expect(docSnap.data()!.driveFileId).to.be.undefined;
    expect(docSnap.data()!.driveExportStatus).to.equal('exporting'); // seedDocumentの初期値のまま
  });

  describe('documentCategoryセグメントのフォルダ名解決(masters/documents都度解決優先+documentTypeフォールバック、2026-08-05修正)', () => {
    it('doc.documentTypeに対応するmastersのcategoryが設定済みの場合はそのcategoryの値がフォルダ名として使われる(documentTypeではない)', async () => {
      const docId = await seedDocument(); // documentType:'ケアプラン'(seedDocument既定)
      await seedCustomer();
      await seedDocumentTypeMaster('ケアプラン', '保険証類'); // 意図的にdocumentTypeと異なるcategoryを設定
      const templateWithCategory: DriveFolderTemplate = [
        ...TEMPLATE,
        { type: 'documentCategory' },
      ];
      await seedDriveSettings({ template: templateWithCategory });
      const { drive, createCalls } = makeFakeDrive({
        createdIds: ['folder-office', 'folder-customer', 'folder-category', 'exported-file-id'],
      });

      await exportDocument(docId, TEST_RUN_ID, { drive, downloadFile: async () => Buffer.from('x') });

      const categoryCall = createCalls[2].requestBody as { name: string };
      expect(categoryCall.name).to.equal('保険証類');
    });

    it('該当するmastersドキュメント自体が存在しない場合はdocumentTypeへフォールバックする(#338同型、既存エクスポートの回帰防止)', async () => {
      const docId = await seedDocument(); // documentType:'ケアプラン'、masters/documentsは未登録
      await seedCustomer();
      const templateWithCategory: DriveFolderTemplate = [
        ...TEMPLATE,
        { type: 'documentCategory' },
      ];
      await seedDriveSettings({ template: templateWithCategory });
      const { drive, createCalls } = makeFakeDrive({
        createdIds: ['folder-office', 'folder-customer', 'folder-category', 'exported-file-id'],
      });

      await exportDocument(docId, TEST_RUN_ID, { drive, downloadFile: async () => Buffer.from('x') });

      const categoryCall = createCalls[2].requestBody as { name: string };
      expect(categoryCall.name).to.equal('ケアプラン');
    });

    it('mastersのcategoryが空文字の場合もdocumentTypeへフォールバックする', async () => {
      const docId = await seedDocument();
      await seedCustomer();
      await seedDocumentTypeMaster('ケアプラン', '');
      const templateWithCategory: DriveFolderTemplate = [
        ...TEMPLATE,
        { type: 'documentCategory' },
      ];
      await seedDriveSettings({ template: templateWithCategory });
      const { drive, createCalls } = makeFakeDrive({
        createdIds: ['folder-office', 'folder-customer', 'folder-category', 'exported-file-id'],
      });

      await exportDocument(docId, TEST_RUN_ID, { drive, downloadFile: async () => Buffer.from('x') });

      const categoryCall = createCalls[2].requestBody as { name: string };
      expect(categoryCall.name).to.equal('ケアプラン');
    });

    it('mastersのcategoryが空白のみの場合もdocumentTypeへフォールバックする(codex review P2指摘対応)', async () => {
      const docId = await seedDocument();
      await seedCustomer();
      await seedDocumentTypeMaster('ケアプラン', '   ');
      const templateWithCategory: DriveFolderTemplate = [
        ...TEMPLATE,
        { type: 'documentCategory' },
      ];
      await seedDriveSettings({ template: templateWithCategory });
      const { drive, createCalls } = makeFakeDrive({
        createdIds: ['folder-office', 'folder-customer', 'folder-category', 'exported-file-id'],
      });

      await exportDocument(docId, TEST_RUN_ID, { drive, downloadFile: async () => Buffer.from('x') });

      const categoryCall = createCalls[2].requestBody as { name: string };
      expect(categoryCall.name).to.equal('ケアプラン');
    });

    it('documentCategory(masters由来)とdocumentTypeが異なる場合、dateセグメントの判定はdocumentTypeで行われる(codex review P1指摘対応)', async () => {
      // documentType:'ケアプラン'(seedDocument既定、onlyForCategories該当) + masters category:'保険証類'(非該当文字列)。
      // フォルダ名にはcategoryが使われつつ、dateセグメントはdocumentTypeとの一致判定により生成されることを確認する。
      const docId = await seedDocument();
      await seedCustomer();
      await seedDocumentTypeMaster('ケアプラン', '保険証類');
      const templateWithDateAndCategory: DriveFolderTemplate = [
        ...TEMPLATE,
        { type: 'documentCategory' },
        { type: 'date', format: 'YYYY年MM月', onlyForCategories: ['ケアプラン'] },
      ];
      await seedDriveSettings({ template: templateWithDateAndCategory });
      const { drive, createCalls } = makeFakeDrive({
        createdIds: ['folder-office', 'folder-customer', 'folder-category', 'folder-date', 'exported-file-id'],
      });

      await exportDocument(docId, TEST_RUN_ID, { drive, downloadFile: async () => Buffer.from('x') });

      expect(createCalls).to.have.lengthOf(5); // office/customer/category/date/fileの5回
      const categoryCall = createCalls[2].requestBody as { name: string };
      expect(categoryCall.name).to.equal('保険証類');
      const dateCall = createCalls[3].requestBody as { name: string };
      expect(dateCall.name).to.match(/^\d{4}年\d{2}月$/);
    });

    it('documentTypeを手動訂正した後にエクスポートすると、訂正後のdocumentTypeに対応するmastersのcategoryが使われる(古いdoc.categoryへの追従漏れ回帰防止、codex review P1指摘の核心シナリオ)', async () => {
      // OCR時点では「介護保険被保険者証」(category:'保険証類')と判定されたが、ユーザーが
      // 書類詳細でdocumentTypeを「ケアプラン」に手動訂正した状況を再現する。旧設計では
      // doc.categoryフィールドがOCR時点の'保険証類'のまま残留していたため誤フォルダに
      // 配置されるリスクがあったが、masters都度解決によりcategory:'計画書類'
      // (documentType:'ケアプラン'に対応する現在のcategory)が正しく使われることを確認する。
      const docId = await seedDocument({ category: '保険証類' }); // 訂正前のOCRスナップショットを模す
      await seedCustomer();
      await seedDocumentTypeMaster('介護保険被保険者証', '保険証類');
      await seedDocumentTypeMaster('ケアプラン', '計画書類');
      const templateWithCategory: DriveFolderTemplate = [
        ...TEMPLATE,
        { type: 'documentCategory' },
      ];
      await seedDriveSettings({ template: templateWithCategory });
      const { drive, createCalls } = makeFakeDrive({
        createdIds: ['folder-office', 'folder-customer', 'folder-category', 'exported-file-id'],
      });

      await exportDocument(docId, TEST_RUN_ID, { drive, downloadFile: async () => Buffer.from('x') });

      const categoryCall = createCalls[2].requestBody as { name: string };
      expect(categoryCall.name).to.equal('計画書類');
    });
  });

  it('同名フォルダが2件以上の場合はAmbiguousFolderErrorをthrowし、Drive/Firestore書込みは一切発生しない', async () => {
    const docId = await seedDocument();
    await seedCustomer();
    await seedDriveSettings();
    const { drive, createCalls } = makeFakeDrive({
      listFiles: [
        { id: 'dup-1', name: '事業所A' },
        { id: 'dup-2', name: '事業所A' },
      ],
    });

    try {
      await exportDocument(docId, TEST_RUN_ID, { drive, downloadFile: async () => Buffer.from('x') });
      expect.fail('AmbiguousFolderErrorがthrowされるべき');
    } catch (error) {
      expect(error).to.be.instanceOf(AmbiguousFolderError);
    }

    expect(createCalls).to.have.lengthOf(0);
    const docSnap = await db.doc(`documents/${docId}`).get();
    expect(docSnap.data()!.driveFileId).to.be.undefined;
  });

  it('settings/driveにrootFolderIdが未設定の場合はDriveSettingsIncompleteErrorをthrowする', async () => {
    const docId = await seedDocument();
    await seedCustomer();
    // rootFolderIdキー自体を書き込まない(Firestoreはundefined値を拒否するため、
    // seedDriveSettingsのデフォルト値を上書きするのではなくキーを省略する)
    await db.doc('settings/drive').set({ template: TEMPLATE, furiganaFallback: 'stop' });
    const { drive } = makeFakeDrive({});

    try {
      await exportDocument(docId, TEST_RUN_ID, { drive, downloadFile: async () => Buffer.from('x') });
      expect.fail('DriveSettingsIncompleteErrorがthrowされるべき');
    } catch (error) {
      expect(error).to.be.instanceOf(DriveSettingsIncompleteError);
      expect((error as Error).message).to.include('rootFolderId');
    }
  });

  it('settings/driveにtemplateが未設定の場合はDriveSettingsIncompleteErrorをthrowする', async () => {
    const docId = await seedDocument();
    await seedCustomer();
    await seedDriveSettings({ template: [] });
    const { drive } = makeFakeDrive({});

    try {
      await exportDocument(docId, TEST_RUN_ID, { drive, downloadFile: async () => Buffer.from('x') });
      expect.fail('DriveSettingsIncompleteErrorがthrowされるべき');
    } catch (error) {
      expect(error).to.be.instanceOf(DriveSettingsIncompleteError);
      expect((error as Error).message).to.include('template');
    }
  });

  it('存在しないdocIdの場合はErrorをthrowする', async () => {
    await seedDriveSettings();
    const { drive } = makeFakeDrive({});

    try {
      await exportDocument('non-existent-doc-id', TEST_RUN_ID, { drive, downloadFile: async () => Buffer.from('x') });
      expect.fail('Errorがthrowされるべき');
    } catch (error) {
      expect((error as Error).message).to.include('non-existent-doc-id');
    }
  });

  describe('顧客未確定ゲート(同姓同名リスク対応、2026-07-25再設計)', () => {
    // 再設計の経緯: 初回実装(customerConfirmed/needsManualCustomerSelectionのdual-readのみ
    // でブロック)は/code-reviewで「無関係な保存でも過確定されゲートを素通りする」「OCRが
    // 一意認識しても人間が触らなければ恒久ブロックされる」という2つの致命的破綻を指摘された。
    // 再設計後は「未確定」と判定された場合でも、実際に同名マスターが2件以上存在する
    // (customerAmbiguityGate.ts参照)場合のみブロックする。

    it('customerConfirmed:false + 同名マスター2件の場合はCustomerUnconfirmedErrorをthrowし、Drive/Firestore書込みは一切発生しない', async () => {
      const docId = await seedDocument({ customerConfirmed: false });
      await seedCollidingCustomers('鈴木花子', 2);
      await seedDriveSettings();
      const { drive, listCalls, createCalls } = makeFakeDrive({});

      try {
        await exportDocument(docId, TEST_RUN_ID, { drive, downloadFile: async () => Buffer.from('x') });
        expect.fail('CustomerUnconfirmedErrorがthrowされるべき');
      } catch (error) {
        expect(error).to.be.instanceOf(CustomerUnconfirmedError);
        expect((error as Error).message).to.include('利用者が未確定のため');
        expect((error as Error).message).to.include('鈴木花子');
      }
      expect(listCalls).to.have.length(0);
      expect(createCalls).to.have.length(0);
      const docSnap = await db.collection('documents').doc(docId).get();
      expect(docSnap.data()!.driveExportStatus).to.equal('exporting'); // seedDocumentの初期値のまま
    });

    it('利用者未確定のエラー文は、正式表記があればそれを出す(ADR-0034)', async () => {
      const docId = await seedDocument({ customerConfirmed: false });
      await seedCollidingCustomers('鈴木花子', 2);
      await db.doc(`${MASTER_PATHS.customers}/customer-1`).set({ name: '鈴木花子', officialName: '鈴木華子' });
      await db.doc(`${MASTER_PATHS.customers}/customer-2`).set({ name: '鈴木花子' });
      await seedDriveSettings();
      const { drive } = makeFakeDrive({});

      try {
        await exportDocument(docId, TEST_RUN_ID, { drive, downloadFile: async () => Buffer.from('x') });
        expect.fail('CustomerUnconfirmedErrorがthrowされるべき');
      } catch (error) {
        expect((error as Error).message).to.include('鈴木華子');
      }
    });

    it('customerConfirmed:false + 同名マスター1件のみの場合はゲートを通過する(過剰ブロックの解消、Finding 2)', async () => {
      const docId = await seedDocument({ customerConfirmed: false });
      await seedCustomer(); // 「鈴木花子」1件のみ、衝突なし
      await seedDriveSettings();
      const { drive, createCalls } = makeFakeDrive({ createdIds: ['created-folder', 'created-file'] });

      await exportDocument(docId, TEST_RUN_ID, { drive, downloadFile: async () => Buffer.from('x') });

      expect(createCalls.length).to.be.greaterThan(0);
      const docSnap = await db.collection('documents').doc(docId).get();
      expect(docSnap.data()!.driveExportStatus).to.equal('exported');
    });

    it('customerConfirmed:false + マスター未登録の自由入力名の場合はゲートを通過する(衝突マスターが実在しないため)', async () => {
      const docId = await seedDocument({
        customerConfirmed: false,
        customerId: null,
        customerName: '自由入力太郎',
      });
      await seedDriveSettings({ furiganaFallback: 'useNameInitial' }); // customerId無し→フリガナ欠損を頭文字代用で吸収
      const { drive, createCalls } = makeFakeDrive({ createdIds: ['created-folder', 'created-file'] });

      await exportDocument(docId, TEST_RUN_ID, { drive, downloadFile: async () => Buffer.from('x') });

      expect(createCalls.length).to.be.greaterThan(0);
    });

    it('needsManualCustomerSelection:true(レガシーdoc、customerConfirmed未設定) + 同名2件の場合はCustomerUnconfirmedErrorをthrowする', async () => {
      const docId = await seedDocument({ needsManualCustomerSelection: true });
      await seedCollidingCustomers('鈴木花子', 2);
      await seedDriveSettings();
      const { drive, listCalls, createCalls } = makeFakeDrive({});

      try {
        await exportDocument(docId, TEST_RUN_ID, { drive, downloadFile: async () => Buffer.from('x') });
        expect.fail('CustomerUnconfirmedErrorがthrowされるべき');
      } catch (error) {
        expect(error).to.be.instanceOf(CustomerUnconfirmedError);
      }
      expect(listCalls).to.have.length(0);
      expect(createCalls).to.have.length(0);
    });

    it('customerConfirmed:true + 同名2件の場合でもゲートを通過する(人間確定が曖昧性より優先)', async () => {
      const docId = await seedDocument({ customerConfirmed: true });
      await seedCollidingCustomers('鈴木花子', 2);
      await seedDriveSettings();
      const { drive, createCalls } = makeFakeDrive({ createdIds: ['created-folder', 'created-file'] });

      await exportDocument(docId, TEST_RUN_ID, { drive, downloadFile: async () => Buffer.from('x') });

      expect(createCalls.length).to.be.greaterThan(0);
      const docSnap = await db.collection('documents').doc(docId).get();
      expect(docSnap.data()!.driveExportStatus).to.equal('exported');
    });

    it('customerConfirmed:true + needsManualCustomerSelection:true(不整合状態) + 同名2件の場合はcustomerConfirmed優先でゲートを通過する(UIから復旧不能な永久ブロックを避けるための設計判断)', async () => {
      const docId = await seedDocument({ customerConfirmed: true, needsManualCustomerSelection: true });
      await seedCollidingCustomers('鈴木花子', 2);
      await seedDriveSettings();
      const { drive, createCalls } = makeFakeDrive({ createdIds: ['created-folder', 'created-file'] });

      await exportDocument(docId, TEST_RUN_ID, { drive, downloadFile: async () => Buffer.from('x') });

      expect(createCalls.length).to.be.greaterThan(0);
    });

    it('customerConfirmed/needsManualCustomerSelectionとも未設定(Phase 6以前のレガシーdoc)+ 衝突なしの場合はゲートを通過する(後方互換)', async () => {
      const docId = await seedDocument(); // 既定値には両フィールドとも含まれない
      await seedCustomer(); // 「鈴木花子」1件のみ、衝突なし
      await seedDriveSettings();
      const { drive, createCalls } = makeFakeDrive({ createdIds: ['created-folder', 'created-file'] });

      await exportDocument(docId, TEST_RUN_ID, { drive, downloadFile: async () => Buffer.from('x') });

      expect(createCalls.length).to.be.greaterThan(0);
    });

    it('customerConfirmed/needsManualCustomerSelectionとも未設定(レガシーdoc)でも、同名2件の場合はCustomerUnconfirmedErrorをthrowする(ambiguity-aware化に伴う仕様変更、ADR-0022参照)', async () => {
      const docId = await seedDocument(); // 既定値には両フィールドとも含まれない
      await seedCollidingCustomers('鈴木花子', 2);
      await seedDriveSettings();
      const { drive, listCalls, createCalls } = makeFakeDrive({});

      try {
        await exportDocument(docId, TEST_RUN_ID, { drive, downloadFile: async () => Buffer.from('x') });
        expect.fail('CustomerUnconfirmedErrorがthrowされるべき');
      } catch (error) {
        expect(error).to.be.instanceOf(CustomerUnconfirmedError);
      }
      expect(listCalls).to.have.length(0);
      expect(createCalls).to.have.length(0);
    });

    it('customerName:空文字の場合は生のFirestore/クエリエラーにならず未確定扱い(sentinel)でCustomerUnconfirmedErrorをthrowする', async () => {
      const docId = await seedDocument({ customerConfirmed: false, customerName: '' });
      await seedDriveSettings();
      const { drive, createCalls } = makeFakeDrive({});

      try {
        await exportDocument(docId, TEST_RUN_ID, { drive, downloadFile: async () => Buffer.from('x') });
        expect.fail('CustomerUnconfirmedErrorがthrowされるべき');
      } catch (error) {
        expect(error).to.be.instanceOf(CustomerUnconfirmedError);
      }
      expect(createCalls).to.have.length(0);
    });

    it('customerName:「不明顧客」(OCR未マッチsentinel)の場合はCustomerUnconfirmedErrorをthrowする', async () => {
      const docId = await seedDocument({
        customerConfirmed: false,
        customerId: null,
        customerName: '不明顧客',
      });
      await seedDriveSettings();
      const { drive, createCalls } = makeFakeDrive({});

      try {
        await exportDocument(docId, TEST_RUN_ID, { drive, downloadFile: async () => Buffer.from('x') });
        expect.fail('CustomerUnconfirmedErrorがthrowされるべき');
      } catch (error) {
        expect(error).to.be.instanceOf(CustomerUnconfirmedError);
      }
      expect(createCalls).to.have.length(0);
    });

    it('customerNameが前後空白付き(" 鈴木花子 ")でも、trimして同名衝突を正しく検出しCustomerUnconfirmedErrorをthrowする(folderPath.tsのtrim処理との整合)', async () => {
      const docId = await seedDocument({ customerConfirmed: false, customerName: ' 鈴木花子 ' });
      await seedCollidingCustomers('鈴木花子', 2);
      await seedDriveSettings();
      const { drive, createCalls } = makeFakeDrive({});

      try {
        await exportDocument(docId, TEST_RUN_ID, { drive, downloadFile: async () => Buffer.from('x') });
        expect.fail('CustomerUnconfirmedErrorがthrowされるべき');
      } catch (error) {
        expect(error).to.be.instanceOf(CustomerUnconfirmedError);
      }
      expect(createCalls).to.have.length(0);
    });

    it('customerId:trueで確定済みでも、customerIdの指すマスター名とdoc.customerNameが乖離している場合はCustomerUnconfirmedErrorをthrowする(マスター改名の取り残し検知)', async () => {
      const docId = await seedDocument({ customerConfirmed: true, customerName: '旧姓花子' });
      await seedCustomer(); // customer-1の実際のnameは「鈴木花子」(改名後)
      await seedDriveSettings();
      const { drive, createCalls } = makeFakeDrive({});

      try {
        await exportDocument(docId, TEST_RUN_ID, { drive, downloadFile: async () => Buffer.from('x') });
        expect.fail('CustomerUnconfirmedErrorがthrowされるべき');
      } catch (error) {
        expect(error).to.be.instanceOf(CustomerUnconfirmedError);
      }
      expect(createCalls).to.have.length(0);
    });

    it('ブロック後に衝突マスターを1件削除して再実行すると、ゲートを通過する(自己回復)', async () => {
      const docId = await seedDocument({ customerConfirmed: false });
      await seedCollidingCustomers('鈴木花子', 2);
      await seedDriveSettings();

      {
        const { drive } = makeFakeDrive({});
        try {
          await exportDocument(docId, TEST_RUN_ID, { drive, downloadFile: async () => Buffer.from('x') });
          expect.fail('1回目はCustomerUnconfirmedErrorがthrowされるべき');
        } catch (error) {
          expect(error).to.be.instanceOf(CustomerUnconfirmedError);
        }
      }

      // マスター統合(重複登録を削除)して衝突を解消
      await db.doc(`${MASTER_PATHS.customers}/customer-2`).delete();

      const { drive, createCalls } = makeFakeDrive({ createdIds: ['created-folder', 'created-file'] });
      await exportDocument(docId, TEST_RUN_ID, { drive, downloadFile: async () => Buffer.from('x') });
      expect(createCalls.length).to.be.greaterThan(0);
      const docSnap = await db.collection('documents').doc(docId).get();
      expect(docSnap.data()!.driveExportStatus).to.equal('exported');
    });
  });

  describe('成功時writeback transactionが無保護で失敗した場合のフォールバック(Issue #952)', () => {
    it('runTransaction自体が失敗しても、非transactionのフォールバック書込みでexported状態へ遷移する', async () => {
      const docId = await seedDocument();
      await seedCustomer();
      await seedDriveSettings();
      const { drive } = makeFakeDrive({
        createdIds: ['folder-office', 'folder-customer', 'exported-file-id'],
      });
      const failingFirestore = wrapFirestoreWithFailures(db, { failTransaction: true });

      await exportDocument(docId, TEST_RUN_ID, {
        drive,
        downloadFile: async () => Buffer.from('fake-pdf-bytes'),
        firestore: failingFirestore,
      });

      const data = (await db.doc(`documents/${docId}`).get()).data()!;
      expect(data.driveFileId).to.equal('exported-file-id');
      expect(data.driveExportStatus).to.equal('exported');
      expect(data.driveExportedAt).to.not.be.undefined;
    });

    it('runTransaction失敗後、フォールバック直前に他の実行に引き継がれていた(runId不一致)場合はフォールバックも上書きせず例外も投げない', async () => {
      // 別の実行(runId不一致)に既に所有権が引き継がれた状態を模す(line 493のsuperseded
      // テストと同型の前提だが、runTransaction自体が合成失敗してフォールバック経路を通る点が異なる)
      const docId = await seedDocument({ driveExportRunId: 'another-run-id' });
      await seedCustomer();
      await seedDriveSettings();
      const { drive } = makeFakeDrive({
        createdIds: ['folder-office', 'folder-customer', 'exported-file-id'],
      });
      const failingFirestore = wrapFirestoreWithFailures(db, { failTransaction: true });

      await exportDocument(docId, TEST_RUN_ID, {
        drive,
        downloadFile: async () => Buffer.from('x'),
        firestore: failingFirestore,
      });

      const data = (await db.doc(`documents/${docId}`).get()).data()!;
      expect(data.driveFileId).to.be.undefined;
      expect(data.driveExportStatus).to.equal('exporting');
      expect(data.driveExportRunId).to.equal('another-run-id');
    });

    it('runTransaction・フォールバックのdocRef.update()の両方が失敗した場合、driveExportStatusの\'exporting\'固着を防ぐため元の例外を呼び出し元へ再throwする(driveFileIdは喪失する)', async () => {
      const docId = await seedDocument();
      await seedCustomer();
      await seedDriveSettings();
      const { drive, createCalls } = makeFakeDrive({
        createdIds: ['folder-office', 'folder-customer', 'exported-file-id'],
      });
      const failingFirestore = wrapFirestoreWithFailures(db, {
        failTransaction: true,
        failDocUpdate: true,
      });

      try {
        await exportDocument(docId, TEST_RUN_ID, {
          drive,
          downloadFile: async () => Buffer.from('x'),
          firestore: failingFirestore,
        });
        expect.fail('両方の書戻しが失敗した場合は例外がthrowされるべき');
      } catch (error) {
        expect(error).to.be.instanceOf(Error);
        expect((error as Error).message).to.equal('simulated runTransaction failure');
      }

      // Drive側の操作(フォルダ作成2件+ファイルアップロード1件)自体は実行済み(Issue #952の核心状態:
      // Drive上には実体があるのにFirestore側は未反映)。呼び出し元executeDriveExport()の
      // エラー確定writebackがdriveExportStatus:'error'へ遷移させる、Firestore側はexportDocument()単体では未変化
      expect(createCalls).to.have.lengthOf(3);
      const data = (await db.doc(`documents/${docId}`).get()).data()!;
      expect(data.driveFileId).to.be.undefined;
      expect(data.driveExportStatus).to.equal('exporting'); // seedDocumentの初期値のまま(exportDocument()単体テストのためexecuteDriveExport()のエラー確定writebackは走らない)
    });
  });
});
