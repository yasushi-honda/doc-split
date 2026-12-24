/**
 * Google Drive エクスポート・オーケストレータ(ADR-0022 Phase 1)
 *
 * doc読込 → フォルダパス解決(folderPath.ts) → find-or-createで降りる
 * (findOrCreateFolder.ts) → StorageからPDF取得 → Driveファイルの解決
 * (resolveDriveFile、下記) → driveFileId等を書戻し、の一連を実行する。
 *
 * Driveファイルの解決は2段階(code-review xhigh指摘対応、2026-07-21。trashed
 * チェック・404判定・重複検知の再確認は/code-review high指摘対応、同日):
 * 1. `doc.driveFileId`が既にある場合(過去にエクスポート済みで、reprocessでも
 *    クリアされずに保持されている参照。`frontend/src/hooks/useDocuments.ts`の
 *    `getReprocessClearFields()`参照)は、そのファイルが生きていて(404でない)
 *    ゴミ箱移動もされていない(`trashed`でない)ことを確認したうえで、同じ
 *    `appProperties`を持つ他ファイルが無いか再確認(過去のTOCTOU競合による
 *    孤児ファイル検知)してから、`files.update()`で移動(フォルダパスが変わった
 *    場合)・リネーム・内容更新を直接行う。これにより、再処理でフォルダパスが
 *    変わっても旧フォルダに孤児ファイルが残らず、フォルダパスが変わらない訂正でも
 *    内容が最新化される。
 * 2. `driveFileId`が無い(初回エクスポート)、ユーザーがDrive上で手動削除した(404)、
 *    またはゴミ箱移動した(trashed)場合は、`findOrUploadFile()`(appProperties経由の
 *    冪等性チェック付きfind-or-create)にフォールバックする。
 *
 * `driveExportStatus`のexporting遷移とerror時の書込みは呼び出し元
 * (`executeDriveExport.ts`)の責務。本関数はFuriganaMissingError / CustomerNameMissingError /
 * CareManagerMissingError / DocumentCategoryMissingError / FileDateMissingError /
 * AmbiguousFolderError / FolderCreationInProgressError / AmbiguousFileError /
 * DriveSettingsIncompleteError / CustomerUnconfirmedErrorを
 * そのままthrowし、呼び出し元がdriveExportStatus:'error'への遷移に使う
 * (fail-visible、Drive書き込みは発生しない)。
 *
 * `runId`は呼び出し元が発行した所有権トークン。成功時の最終書戻しは、書戻し直前に
 * 再読込した`driveExportRunId`が`runId`と一致する場合のみ行う(並行実行時に
 * 古い実行が新しい実行の状態を上書きしないためのガード、`executeDriveExport.ts`参照)。
 * この成功時writeback transaction自体(Drive操作完了後のFirestore書込み)が失敗した
 * 場合は非transactionのフォールバック書込みを試み、それも失敗した場合のみ例外を
 * 呼び出し元へthrowする(Issue #952。driveFileIdは喪失するが、呼び出し元のエラー確定
 * writebackにdriveExportStatus:'error'への遷移を委ね、'exporting'固着を防ぐ)。
 */

import * as admin from 'firebase-admin';
import { Readable } from 'node:stream';
import { drive_v3 } from 'googleapis';
import { withRetry, RETRY_CONFIGS } from '../utils/retry';
import { getDriveClient, getDriveSettings } from '../utils/driveAuth';
import { SUPPORTS_ALL_DRIVES, escapeQueryValue } from './driveApiConstants';
import { resolveFolderSegments, FolderPathDocInput } from './folderPath';
import { findOrCreateFolder } from './findOrCreateFolder';
import { MASTER_PATHS } from '../utils/masterPaths';
import type { Document, CustomerMaster, DriveFolderTemplate } from '../../../shared/types';
import { buildCustomerUnconfirmedMessage } from './customerUnconfirmedMessage';
import { buildOfficialNameResolver } from '../../../shared/customerOfficialName';
import { isCustomerUnconfirmed } from './customerAmbiguityGate';
import { resolveDriveCustomerName } from './driveCustomerName';
import { isDriveExportPaused } from '../utils/featureFlags';

const db = admin.firestore();
const storage = admin.storage();

/** テスト時に外部依存(Drive API / Storage / Firestore)を差し替えるための注入ポイント。 */
export interface ExportDocumentDeps {
  drive: drive_v3.Drive;
  downloadFile: (fileUrl: string) => Promise<Buffer>;
  /**
   * 主にIssue #952回帰テスト用: 成功時writeback transaction(docRef/runTransaction)と
   * 顧客未確定ゲート・furigana取得の読み込みに使う。省略時はモジュール既定の`db`を使う。
   * documentCategory解決(masters/documents参照)・findOrCreateFolder()へ渡すFirestore
   * インスタンスは本フィールドの対象外で、常にモジュール既定の`db`を使う(fable-review
   * セカンドオピニオン指摘、スコープ外拡張を避けるため今回は据え置き)。
   */
  firestore: admin.firestore.Firestore;
  /**
   * 再試行は出力権を取るtransaction(executeDriveExport)で停止を確認済み。その後に停止が入っても
   * 完走させる(停止側は実行中の処理を10分待つ)。途中で断ると元のerrorが失われるため
   */
  pauseCheckedAtClaim?: boolean;
}

async function defaultDownloadFile(fileUrl: string): Promise<Buffer> {
  const bucket = storage.bucket();
  const filePath = fileUrl.replace(`gs://${bucket.name}/`, '');
  const file = bucket.file(filePath);
  const [buffer] = await withRetry(() => file.download(), RETRY_CONFIGS.storage);
  return buffer;
}

/**
 * `settings/drive`が未接続/未設定の状態で呼ばれた場合にthrow。
 * 呼び出し元（トリガー）はこれを捕捉し `driveExportStatus: 'error'` に遷移させる。
 */
export class DriveSettingsIncompleteError extends Error {
  constructor(missingField: string) {
    super(`Google Drive連携の設定が未完了です(${missingField}が未設定)`);
    this.name = 'DriveSettingsIncompleteError';
  }
}

/**
 * 顧客が未確定(顧客名未設定/sentinel値・customerId↔name乖離・同姓同名マスターの衝突が実在し
 * 人間による明示的選択が確認できない、のいずれか)のままエクスポートが試みられた場合にthrow
 * (同姓同名リスク対応、2026-07-25)。Driveフォルダ名は`doc.customerName`文字列のみで決まり
 * customerIdを参照しないため、顧客未確定のままエクスポートすると、OCRが任意に選んだ顧客情報の
 * まま外部Driveへ書類が渡ってしまう。
 *
 * OCRが別名(例:「田中一郎」/「田中一朗」)をスコア僅差で取り違えるケースは対象外(既存のOCR精度
 * 課題として別途扱う、ADR-0022参照)。判定の詳細は`customerAmbiguityGate.ts`を参照
 * (2026-07-25追記: 当初「守備範囲は同姓同名マスターの衝突のみ」と要約していたが、実データ監査で
 * 要約が実態と乖離していたと判明し訂正)。
 *
 * 呼び出し元（トリガー）はこれを捕捉し `driveExportStatus: 'error'` に遷移させる。
 * ユーザーが書類詳細で顧客を確定・保存すれば、次回の定期リトライ(または手動リトライ)で
 * 自動的に再試行される(fail-visible、Drive書き込みは発生しない)。
 */
export class CustomerUnconfirmedError extends Error {
  constructor(customerName: string) {
    super(buildCustomerUnconfirmedMessage(customerName));
    this.name = 'CustomerUnconfirmedError';
  }
}

/**
 * フォルダ名の整理中(ADR-0034)。時間が経てば解消するためtransientで、定期リトライが出し直す。
 * 文面はエラー一覧にそのまま出る。
 */
export class DriveExportPausedError extends Error {
  constructor() {
    super('フォルダ名の整理中のため一時停止しています。自動で再開します');
    this.name = 'DriveExportPausedError';
  }
}

/**
 * 同一docId(`appProperties.docSplitDocId`)のファイルが親フォルダ内に2件以上見つかった
 * 場合にthrow。フォルダの`AmbiguousFolderError`と同じくfail-visibleを優先する。
 */
export class AmbiguousFileError extends Error {
  constructor(docId: string, parentId: string, count: number) {
    super(
      `過去にアップロード済みのファイルが重複しているため解決できません(${count}件): docId=${docId}（親フォルダ: ${parentId}）`
    );
    this.name = 'AmbiguousFileError';
  }
}

/**
 * `resolveDriveFile()`のフォールバック経路。`parentId`直下から
 * `appProperties.docSplitDocId===docId`のファイルを検索し、見つかればそのidを
 * 再利用(アップロードをスキップ)、0件なら新規アップロードする。
 *
 * 過去の実行がDriveへのアップロードに成功したがFirestoreへの書戻し前にクラッシュ/
 * 失敗した場合、`driveFileId`はFirestore側に記録されないため通常は再アップロードの
 * 判断材料がない。`appProperties`にdocId自身を刻んでおくことで、そのdocの過去の
 * 孤児アップロードのみを安全に再利用できる(ファイル名は同一顧客・同一書類種別・
 * 同一年月で複数docが衝突しうる生成値のため、名前ベースの検索は別docのファイルを
 * 誤って採用するリスクがあり採用しない)。
 */
async function findOrUploadFile(
  drive: drive_v3.Drive,
  parentId: string,
  docId: string,
  doc: Document,
  deps: Partial<ExportDocumentDeps>
): Promise<string> {
  const q =
    `'${parentId}' in parents and appProperties has ` +
    `{ key='docSplitDocId' and value='${escapeQueryValue(docId)}' } and trashed=false`;

  const listResponse = await drive.files.list({
    q,
    fields: 'files(id, name)',
    includeItemsFromAllDrives: true,
    ...SUPPORTS_ALL_DRIVES,
  });

  const files = listResponse.data.files ?? [];

  if (files.length > 1) {
    throw new AmbiguousFileError(docId, parentId, files.length);
  }

  if (files.length === 1) {
    const existingId = files[0].id;
    if (!existingId) {
      throw new Error(`既存ファイルのidが取得できません: docId=${docId}`);
    }
    // idは再利用しつつ内容(media)は最新化する(#54対応、2026-07-22): この分岐は
    // resolveDriveFile()のtrashed/404フォールバック経由でも到達しうるため、
    // 見つかった孤児ファイルが現在のfileUrlの内容と一致する保証がない
    // (過去の失敗実行時点の内容のまま古くなっている可能性がある)。
    const downloadFile = deps.downloadFile ?? defaultDownloadFile;
    const buffer = await downloadFile(doc.fileUrl);
    await drive.files.update({
      fileId: existingId,
      requestBody: { name: doc.displayFileName || doc.fileName },
      media: {
        mimeType: doc.mimeType,
        body: Readable.from(buffer),
      },
      fields: 'id',
      ...SUPPORTS_ALL_DRIVES,
    });
    return existingId;
  }

  const downloadFile = deps.downloadFile ?? defaultDownloadFile;
  const buffer = await downloadFile(doc.fileUrl);

  const createResponse = await drive.files.create({
    requestBody: {
      name: doc.displayFileName || doc.fileName,
      parents: [parentId],
      appProperties: { docSplitDocId: docId },
    },
    media: {
      mimeType: doc.mimeType,
      body: Readable.from(buffer),
    },
    fields: 'id',
    ...SUPPORTS_ALL_DRIVES,
  });

  const driveFileId = createResponse.data.id;
  if (!driveFileId) {
    throw new Error(`Drive上のファイル作成に失敗しました(idが返却されませんでした): ${docId}`);
  }
  return driveFileId;
}

/**
 * Drive APIの`files.get()`がファイル参照切れ(404)を返したかどうかを判定する。
 *
 * googleapis/gaxiosのエラーオブジェクトは、HTTPステータスを`error.status`
 * (まれに`error.response.status`)に設定し、`error.code`はnetwork層エラー
 * (例:'ECONNRESET')専用でHTTPステータスには使われない(実機のgaxios実装で確認済み)。
 * `error.code`のみを見る単純な数値比較では本番で常にfalseになり、意図した
 * フォールバックが機能しない(`is429Error`/`functions/src/utils/retry.ts`と同じ懸念)。
 */
export function isDriveFileNotFoundError(error: unknown): boolean {
  const err = error as { code?: number | string; status?: number; response?: { status?: number } };
  return err?.status === 404 || err?.code === 404 || err?.response?.status === 404;
}

/**
 * `parentId`直下に`docId`の`appProperties.docSplitDocId`と一致する`knownFileId`
 * 以外のファイルが存在する場合、`AmbiguousFileError`をthrowする。
 *
 * `driveFileId`優先パス(`resolveDriveFile()`)は、`findOrUploadFile()`が持つ
 * appPropertiesベースの重複検知を経由しないため、driveFileId確定後の全ての
 * エクスポートで重複検知が恒久的にスキップされてしまう(過去のTOCTOU競合等で
 * 生成された孤児ファイルが未検知のまま放置される)。ADRのfail-visible方針
 * (「以後AmbiguousFileErrorで恒久停止」)を毎回再確認する。
 */
async function assertNoDuplicateFile(
  drive: drive_v3.Drive,
  parentId: string,
  docId: string,
  knownFileId: string
): Promise<void> {
  const q =
    `'${parentId}' in parents and appProperties has ` +
    `{ key='docSplitDocId' and value='${escapeQueryValue(docId)}' } and trashed=false`;

  const listResponse = await drive.files.list({
    q,
    fields: 'files(id, name)',
    includeItemsFromAllDrives: true,
    ...SUPPORTS_ALL_DRIVES,
  });

  const files = listResponse.data.files ?? [];
  const others = files.filter((file) => file.id !== knownFileId);
  if (others.length > 0) {
    throw new AmbiguousFileError(docId, parentId, files.length);
  }
}

/**
 * `doc.driveFileId`(過去にエクスポート済みの実体への参照。reprocessでもクリアされない)
 * があれば、そのファイルへ移動(フォルダパスが変わった場合)・リネーム・内容更新を
 * 1回の`files.update()`で行い、同じidを返す(code-review xhigh指摘対応、2026-07-21)。
 * ファイルがDrive上で見つからない(手動削除、404)場合や、ゴミ箱移動済み(`trashed`)
 * の場合は`findOrUploadFile()`(appProperties経由のfind-or-create)にフォールバック
 * する(`drive.file`スコープでは完全削除不可・ゴミ箱移動のみ許可のため、ADR-0022
 * Decision2、trashedを見逃すとゴミ箱内ファイルへ不可視のまま上書きし続けるsilent
 * failureになる)。404以外のエラーはfail-visible方針のためそのままthrowする
 * (呼び出し元がdriveExportStatus:'error'に遷移させる)。
 */
async function resolveDriveFile(
  drive: drive_v3.Drive,
  parentId: string,
  docId: string,
  doc: Document,
  deps: Partial<ExportDocumentDeps>
): Promise<string> {
  if (doc.driveFileId) {
    let currentParents: string[] | undefined;
    try {
      const getResponse = await drive.files.get({
        fileId: doc.driveFileId,
        fields: 'parents, trashed',
        supportsAllDrives: true,
      });
      if (!getResponse.data.trashed) {
        currentParents = getResponse.data.parents ?? [];
      }
      // trashed: currentParentsをundefinedのまま残し、下のfindOrUploadFile()へフォールバックする
    } catch (error) {
      if (!isDriveFileNotFoundError(error)) {
        throw error;
      }
      // 404: ユーザーがDrive上で手動削除した等 → 新規アップロードにフォールバックする
    }

    if (currentParents) {
      await assertNoDuplicateFile(drive, parentId, docId, doc.driveFileId);
      const removeParents = currentParents.filter((parent) => parent !== parentId);
      const downloadFile = deps.downloadFile ?? defaultDownloadFile;
      const buffer = await downloadFile(doc.fileUrl);
      await drive.files.update({
        fileId: doc.driveFileId,
        addParents: parentId,
        ...(removeParents.length > 0 ? { removeParents: removeParents.join(',') } : {}),
        requestBody: { name: doc.displayFileName || doc.fileName },
        media: {
          mimeType: doc.mimeType,
          body: Readable.from(buffer),
        },
        fields: 'id',
        ...SUPPORTS_ALL_DRIVES,
      });
      return doc.driveFileId;
    }
  }

  return findOrUploadFile(drive, parentId, docId, doc, deps);
}

/**
 * 1件のdocumentをGoogle Driveへエクスポートする。
 */
export async function exportDocument(
  docId: string,
  runId: string,
  deps: Partial<ExportDocumentDeps> = {}
): Promise<void> {
  const firestore = deps.firestore ?? db;
  const docRef = firestore.doc(`documents/${docId}`);
  const docSnap = await docRef.get();
  if (!docSnap.exists) {
    throw new Error(`document not found: ${docId}`);
  }
  const doc = docSnap.data() as Document;

  if (!deps.pauseCheckedAtClaim && (await isDriveExportPaused(firestore))) {
    throw new DriveExportPausedError();
  }

  // 元の並び(settings確認が最初)を維持する: 顧客確定ゲート導入前はここでgetDriveSettings()
  // を呼んでいた。並行実行の所有権テスト(executeDriveExportIntegration.test.tsの「並行実行」
  // 系)はexportDocument()内のawaitの相対位置に依存した厳密なタイミングを前提にしており、
  // ゲート挿入位置を早めるとレースの発現有無が変わってしまうことが実測で判明したため、
  // settings確認 → マスター読み込み(furigana取得と共用) → ゲート、の順を保つ。
  const settings = await getDriveSettings();
  const { rootFolderId } = settings;
  if (!rootFolderId) {
    throw new DriveSettingsIncompleteError('rootFolderId');
  }
  const template: DriveFolderTemplate | undefined = settings.template;
  if (!template || template.length === 0) {
    throw new DriveSettingsIncompleteError('template');
  }

  // furigana取得と同じ1回のマスター読み込みを、顧客未確定ゲートのname↔id乖離チェック
  // (customerAmbiguityGate.ts参照)にも再利用する(追加読み込みコストゼロ)。
  let customerFurigana: string | undefined;
  let customerMasterName: string | null = null;
  let officialName: string | undefined;
  let folderCustomerName = doc.customerName;
  if (doc.customerId) {
    const customerSnap = await firestore.doc(`${MASTER_PATHS.customers}/${doc.customerId}`).get();
    const customerMaster = customerSnap.data() as CustomerMaster | undefined;
    customerFurigana = customerMaster?.furigana;
    customerMasterName = customerMaster?.name ?? null;
    if (customerMaster) {
      folderCustomerName = resolveDriveCustomerName(doc.customerName, customerMaster);
      // エラー文の表示用(ADR-0034)。照合・フォルダ名には使わない
      officialName = buildOfficialNameResolver([{ ...customerMaster, id: doc.customerId }])(
        doc.customerId,
        doc.customerName
      );
    }
  }

  if (await isCustomerUnconfirmed(doc, { firestore, customerMasterName })) {
    throw new CustomerUnconfirmedError(officialName ?? (doc.customerName || '未判定'));
  }

  // documentCategoryセグメントのフォルダ名は、doc.category(OCR実行時点のmastersスナップショット)
  // ではなく、export実行時点のmasters/documents/itemsを都度引いて解決する(codex review P1指摘対応、
  // 2026-08-05)。doc.categoryはOCR完了後にユーザーが書類詳細でdocumentTypeのみを手動訂正しても
  // 追従して更新されない(`useDocumentEdit.ts`はdocumentType/documentTypeKeyのみ更新)ため、
  // doc.categoryをそのまま使うと訂正前の書類種別に対応する古いカテゴリでエクスポートされてしまう。
  let resolvedCategory: string | undefined;
  if (doc.documentType) {
    const documentMasterSnap = await db
      .collection(MASTER_PATHS.documents)
      .where('name', '==', doc.documentType)
      .limit(1)
      .get();
    const masterCategory = documentMasterSnap.empty
      ? undefined
      : (documentMasterSnap.docs[0].data() as { category?: string }).category;
    resolvedCategory = masterCategory?.trim() || undefined;
  }

  const docInput: FolderPathDocInput = {
    careManagerName: doc.careManager ?? '',
    customerName: folderCustomerName,
    customerFurigana,
    // masters側にcategory未設定/該当マスターなしの場合はdocumentType(書類種別)へフォールバック
    // する(#338同型、categoryはmasters実データでも欠損しうる)。既存の成功エクスポートが
    // 新規にfail-closedになる回帰を防ぐ(codex review P2指摘対応、resolvedCategoryは
    // trim済みの非空文字列のみ)。
    documentCategory: resolvedCategory || doc.documentType,
    // dateセグメントのonlyForCategoriesは書類種別名の配列として運用されており、表示用の
    // documentCategory(masters由来のcategory優先)とは別概念のため独立して渡す
    // (folderPath.tsのFolderPathDocInput.documentTypeコメント参照)。
    documentType: doc.documentType,
    // doc.fileDateは型上Timestamp必須だが、UIから書類日付をクリア保存する経路が実在し
    // 実行時にnull/undefinedになりうる(searchIndexer.ts等の既存箇所と同じ防御的読み取り)。
    // .toDate()の無条件呼び出しによるTypeError回避、欠損時の扱いはfolderPath.tsの
    // resolveDateSegment()がFileDateMissingErrorとしてfail-visibleに処理する。
    fileDate: doc.fileDate ? doc.fileDate.toDate() : null,
  };

  const segments = resolveFolderSegments(docInput, template, {
    furiganaFallback: settings.furiganaFallback,
  });

  const drive = deps.drive ?? (await getDriveClient());
  let parentId = rootFolderId;
  for (const segmentName of segments) {
    parentId = await findOrCreateFolder(drive, db, parentId, segmentName);
  }

  const driveFileId = await resolveDriveFile(drive, parentId, docId, doc, deps);

  const successPatch = {
    driveFileId,
    driveExportedAt: admin.firestore.FieldValue.serverTimestamp(),
    driveExportStatus: 'exported' as const,
  };
  try {
    await firestore.runTransaction(async (tx) => {
      const snap = await tx.get(docRef);
      if (!snap.exists || snap.data()?.driveExportRunId !== runId) {
        return; // 他の実行に引き継がれている(superseded) → 新しい状態を上書きしない
      }
      tx.update(docRef, successPatch);
    });
  } catch (writebackError) {
    // このtransaction自体(tx.get()/tx.update())が失敗すると、Drive上には既にファイルが
    // 作成済み(resolveDriveFile()完了後)なのにFirestore側へdriveFileIdが反映されず、
    // 参照が食い違ったまま呼び出し元executeDriveExport()のcatch節にも捕捉されない
    // (Issue #952)。所有権チェック(driveExportRunId一致)を維持したまま、`lastUpdateTime`
    // precondition(Issue #539/EFF-M2、PR #951のエラー確定writebackと同一パターン)で
    // get→updateの間のTOCTOUを防ぎつつ非transactionのbest-effort書込みへフォールバックする。
    const writebackMessage =
      writebackError instanceof Error ? writebackError.message : String(writebackError);
    console.error(
      `Drive export success writeback failed for document ${docId}: ${writebackMessage}`
    );
    try {
      const snap = await docRef.get();
      if (snap.exists && snap.data()?.driveExportRunId === runId) {
        await docRef.update(successPatch, { lastUpdateTime: snap.updateTime! });
      } // else: 他の実行に引き継がれている(superseded) → 新しい状態を上書きしない
    } catch (fallbackError) {
      // フォールバックも失敗した場合、ここで例外を握り潰すとdriveExportStatusが
      // 'exporting'のまま固着し(#947と同じ症状)ユーザーからは失敗にすら見えなくなる。
      // driveFileId(Drive上の実ファイルへの参照)は喪失するが、元のwritebackErrorを
      // 再throwして呼び出し元executeDriveExport()の(PR #951で保護済みの)エラー確定
      // writebackへ委ね、driveExportStatus:'error'として状態不整合を解消する
      // (再試行時はresolveDriveFile()のappProperties経由idempotencyチェックに委ねる)。
      const fallbackMessage =
        fallbackError instanceof Error ? fallbackError.message : String(fallbackError);
      console.error(
        `Drive export success writeback fallback also failed for document ${docId}: ${fallbackMessage}`
      );
      throw writebackError;
    }
  }
}
