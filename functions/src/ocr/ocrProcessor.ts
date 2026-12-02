/**
 * OCR処理共通モジュール
 *
 * processOCR（ポーリング）から使用。processOCROnCreateは廃止（ADR-0010）。
 */

import * as admin from 'firebase-admin';
import { randomUUID } from 'node:crypto';
import { PDFDocument } from 'pdf-lib';
import {
  withRetry,
  RETRY_CONFIGS,
  isTransientError,
  is429Error,
  calculateRetryDelay429Ms,
  withBackoffRetry,
} from '../utils/retry';
import { isRetryableFirestoreError } from '../utils/firestoreErrors';
import { safeLogError } from '../utils/errorLogger';
import {
  evaluateOcrRunOwnership,
  OcrRunSupersededError,
  type OcrRunExpectation,
  type OcrRunOwnershipResult,
} from './ocrRunGuard';
import {
  SARASHINA_SUMMARY_CONFIG,
  type SummaryProviderSetting,
} from '../utils/config';
import { ocrWithPaddle } from './paddleOcrClient';
import { decideOcrCompletionSummaryState } from './summaryRunGuard';
import { buildOcrCompletionSummaryStateFields, buildOcrCompletionSummaryStateFieldsForNewDoc } from './summaryRunStore';
import {
  extractDocumentTypeEnhanced,
  extractCustomerCandidates,
  extractOfficeCandidates,
  extractDateEnhanced,
  extractFilenameInfo,
  normalizeForMatching,
  arbitrateDocumentType,
  arbitrateOfficeName,
  arbitrateCustomerName,
  arbitrateDate,
  type CustomerCandidate,
} from '../utils/extractors';
import { generateDisplayFileName } from '../../../shared/generateDisplayFileName';
import { findSameNameCollisionNames } from '../../../shared/customerIdentity';
import { loadMasterData } from '../utils/loadMasterData';
import {
  capPageResultsAggregate,
} from '../utils/textCap';
import { buildPageResult, type RawPageOcrResult } from './buildPageResult';
import {
  buildOcrExtractionUpdatePayload,
  type OcrExtractionUpdateFields,
} from './ocrUpdatePayloadBuilder';
import { validatePageResultsForReuse } from './pageResultsReuse';
import { resolveDetailFields } from './documentDetail';
import { applyConfirmedFieldProtection } from './confirmedFieldMerge';
import { buildOcrExcerpt } from './ocrExcerpt';
import { isFaxDuplicationEnabled } from '../utils/featureFlags';
import { isMultiCustomerDetectionEnabled } from '../utils/featureFlags';
import { getSarashinaSummaryGate } from '../utils/featureFlags';
import { planFaxDuplication, buildFaxDuplicationMemberOverride } from './faxDuplication';
import {
  buildMultiCustomerDetectionFields,
  type MultiCustomerCandidateLike,
  type MultiCustomerDetectionFields,
} from '../../../shared/multiCustomerDetection';
import {
  computeOcrResultObjectsToDelete,
  shouldSkipCompensatingDelete,
  shouldSkipSuccessCleanup,
  type OcrResultStorageAdapter,
} from './ocrResultCleanup';
import { runPdfPageLoop, type CheckpointStore } from './ocrPageLoop';
import type { OcrTickBudget } from './ocrCheckpoint';

// #267: buildPageResult / 型は ./buildPageResult モジュールに移設。
// #278: 型名 PageOcrResult → RawPageOcrResult にリネーム (shared/types.ts の post-processed
// PageOcrResult との 3 重定義衝突を解消)。ocrProcessor からは re-export のみ行い、import の
// 入口を 1 つに保つ。
export { buildPageResult, type RawPageOcrResult };

const db = admin.firestore();
const storage = admin.storage();

// 定数
const OCR_RESULT_MAX_LENGTH = 100000;

/** OCR処理結果 */
export interface OcrProcessingResult {
  pagesProcessed: number;
  inputTokens: number;
  outputTokens: number;
  /** Issue #546: usageMetadata.thoughtsTokenCount の合計。output単価で課金されるがコスト内訳可視化のため分離 */
  thinkingTokens: number;
}

/** tryStartProcessing成功時の戻り値 */
export interface OcrClaim {
  /** この実行の所有権トークン。processDocument/handleProcessingErrorに引き継ぐ (Issue #540) */
  ocrRunId: string;
  /**
   * claim transaction内(status:'processing'書込みと同一transaction)で読んだ最新のドキュメントデータ。
   * pending一覧取得からtryStartProcessing呼出しまでの間隔でfileUrl等が変化していても、
   * ここで返す値は常にocrRunId発行時点の実態と整合する (Issue #540 H1)。
   */
  docData: FirebaseFirestore.DocumentData;
}

/**
 * 排他制御付きでドキュメントの処理を開始
 * 既に処理中の場合、または存在しない場合はnullを返す
 *
 * Issue #958: transaction自体の一時的失敗(gRPC transientコード)を`withBackoffRetry`で
 * 防御する(Issue #957と同型パターン)。既存のcatch節はsilent-failure寄り(comment-analyzer
 * セカンドオピニオン指摘: `console.error`では記録するが`logError`等の構造化ログ・
 * アラート連携はしない)だが、全attempts失敗時はdocumentが`pending`のまま(commit自体が
 * 本当に失敗した場合)なので次cronで再試行され致命的固着はしないため、observability強化は
 * Issue #958のスコープ外として本PRでは対応しない。
 *
 * Issue #963: 「サーバー側はcommitに成功したがクライアントには失敗が返るambiguous commit」後の
 * 再実行(SDK内部リトライ・外側`withBackoffRetry`いずれも)は、`status !== 'pending'`により
 * 自分自身のclaimを「他プロセスがclaim済み」と誤認してnullを返し、発行済みの`ocrRunId`を
 * 誰も使わないまま`processing`で固着させていた(rescueStuckProcessingDocsが拾うまで放置)。
 * これを防ぐため`ocrRunId`はtransactionコールバックの**外側**で1回だけ発行し、再実行時に
 * `status === 'processing' && docData.ocrRunId === 自分が発行したocrRunId`なら自分のclaimが
 * 既にcommit済みとみなして同じclaimを返す(冪等)。ocrRunIdはこの呼び出しで生成した
 * UUIDのため、他プロセスのclaimや`ocrRunId`未設定のprocessing docとは衝突しない。
 */
export async function tryStartProcessing(docId: string): Promise<OcrClaim | null> {
  const docRef = db.doc(`documents/${docId}`);
  // Issue #963: リトライ(SDK内部・外側)をまたいで同一のトークンを使うため、transaction外で1回だけ発行する
  const ocrRunId = randomUUID();

  try {
    const claim = await withBackoffRetry(
      () =>
        db.runTransaction(async (transaction) => {
          const doc = await transaction.get(docRef);

          if (!doc.exists) {
            console.log(`Document ${docId} not found`);
            return null;
          }

          const docData = doc.data()!;

          // Issue #963: ambiguous commit後の再実行では、自分自身のclaimが既にcommit済み。
          // 「他プロセスがclaim済み」とは区別して、同じclaimを返す(processing固着の防止)。
          if (docData.status === 'processing' && docData.ocrRunId === ocrRunId) {
            console.log(`Document ${docId} already claimed by this run (ambiguous commit recovery)`);
            return { ocrRunId, docData };
          }

          // pending以外は処理しない（既に処理中または完了）
          if (docData.status !== 'pending') {
            console.log(`Document ${docId} is not pending (status: ${docData.status}), skipping`);
            return null;
          }

          // processingに更新、ocrRunIdを所有権トークンとして発行 (Issue #540)
          transaction.update(docRef, {
            status: 'processing',
            ocrRunId,
            updatedAt: admin.firestore.FieldValue.serverTimestamp(),
          });

          return { ocrRunId, docData };
        }),
      OCR_TX_RETRY_ATTEMPTS,
      OCR_TX_RETRY_BASE_DELAY_MS,
      isRetryableFirestoreError
    );

    return claim;
  } catch (error) {
    console.error(`Failed to start processing ${docId}:`, error);
    return null;
  }
}

/**
 * ドキュメントをOCR処理（コアロジック）
 */
export async function processDocument(
  docId: string,
  docData: FirebaseFirestore.DocumentData,
  functionName: string,
  ocrRunId: string,
  /**
   * tickの時間予算(ADR-0033)。指定時、長尺PDF(OCR_CHECKPOINT_MIN_PAGES以上)はページ単位で
   * 途中保存し、予算が尽きたら OcrRunYieldError で自主中断する。未指定なら従来どおり。
   */
  budget?: OcrTickBudget
): Promise<OcrProcessingResult> {
  console.log(`Processing document: ${docId}`);
  const phaseStart = Date.now();
  const phaseTimingsMs: Record<string, number> = {};
  let lastPhaseMark = phaseStart;
  const markPhase = (phase: string): void => {
    const now = Date.now();
    phaseTimingsMs[phase] = now - lastPhaseMark;
    lastPhaseMark = now;
  };

  // Issue #626: PDFページOCRループ内で早期所有権チェックに使うため、最終transaction用
  // (元は363行目付近で定義)より前方に移動。db.doc()自体はFirestore read副作用を持たない
  // 参照生成のみなので、早期に定義しても安全。
  const docRef = db.doc(`documents/${docId}`);
  const ownershipExpectation: OcrRunExpectation = {
    ocrRunId,
    fileUrl: docData.fileUrl as string,
    mimeType: docData.mimeType as string,
  };

  // ocrExtraction.version相当のfirestore書込みフィールド。Pass1が実際に呼ばれた場合のみ後段で
  // PaddleOCRの modelVersion 文字列(例: "PP-OCRv6_medium/det:.../rec:...")へ上書きする。
  // 既存pageResults再利用時はOCR自体を呼ばないため、継承元の版があればそれを維持し、
  // 継承元にも版が無い場合は'unknown'のまま(=「OCRを実行しておらず、継承元の版も欠ける」を
  // 表す。実行していないエンジンの名前を偽って書かない。ADR-0029)。
  let pass1ModelVersion = 'unknown';

  // Issue #526 D3: 分割子ドキュメント(#445で確立済みのparentDocumentIdを持つ)が
  // 親から継承した有効なpageResultsを持つ場合、ページOCRを再実行せず再利用する(コスト削減)。
  // ADR-0018 Phase D (#1): 再利用元は detail/main を優先読み(親フォールバック付き)。
  // Phase E 後は親に pageResults が存在しなくなるため、切替しないと再利用が常に不成立になる。
  // detail read は分割子doc(parentDocumentId あり)に限定: validatePageResultsForReuse の
  // 第一条件と同値のゲートで、大多数(Gmail/upload由来)の doc に重量 detail read と
  // 新規失敗点を持ち込まない(code-review 4/5系統の独立指摘反映)
  let detailData: FirebaseFirestore.DocumentData | undefined;
  if (typeof docData.parentDocumentId === 'string' && docData.parentDocumentId) {
    const [detailSnap] = await db.getAll(db.doc(`documents/${docId}/detail/main`), {
      fieldMask: ['pageResults'],
    });
    detailData = detailSnap.data();
  }
  const existingPageResults: RawPageOcrResult[] | undefined = resolveDetailFields(
    detailData,
    docData
  ).pageResults;
  const reuseCheck = validatePageResultsForReuse(existingPageResults, docData.parentDocumentId);

  let pageResults: RawPageOcrResult[] = [];
  let totalPages = 1;
  let totalInputTokens = 0;
  let totalOutputTokens = 0;
  let totalThinkingTokens = 0;
  /** 完了後に削除するcheckpointオブジェクト名(ADR-0033)。再利用・画像経路では空。 */
  let checkpointObjectNames: string[] = [];

  if (reuseCheck.reusable && existingPageResults) {
    console.log(
      `Reusing existing pageResults for ${docId} (${existingPageResults.length} pages), skipping page OCR`
    );
    pageResults = existingPageResults;
    totalPages = existingPageResults.length;
    // このパスはocrPass1を一切呼ばないため、pass1ModelVersionを既定値('unknown')のまま放置すると、
    // PaddleOCRで処理された親のpageResultsを継承した分割子ドキュメントのocrExtraction.versionが
    // 'unknown'で上書きされる(実際に生成したエンジンの来歴を握りつぶす)。
    // 継承元の既存ocrExtraction.versionがあればそれを維持する。
    const inheritedModelVersion = (docData.ocrExtraction as { version?: unknown } | undefined)
      ?.version;
    if (typeof inheritedModelVersion === 'string' && inheritedModelVersion) {
      pass1ModelVersion = inheritedModelVersion;
    }
  } else {
    if (!reuseCheck.reusable && existingPageResults && existingPageResults.length > 0) {
      console.log(`pageResults reuse skipped for ${docId}: ${reuseCheck.reason}`);
    }

    // ファイル取得
    const fileUrl = docData.fileUrl as string;
    const bucket = storage.bucket();
    const filePath = fileUrl.replace(`gs://${bucket.name}/`, '');
    const file = bucket.file(filePath);

    // 入力PDFのgenerationを固定して読む(ADR-0033): checkpointの再利用可否を「同じ入力か」で判定する。
    // 取得できなければ空文字とし、checkpointを使わない(従来動作)。
    const [fileMetadata] = await withRetry(() => file.getMetadata(), RETRY_CONFIGS.storage);
    const inputGeneration = fileMetadata.generation !== undefined ? String(fileMetadata.generation) : '';
    const [buffer] = await withRetry(
      () => (inputGeneration ? bucket.file(filePath, { generation: inputGeneration }) : file).download(),
      RETRY_CONFIGS.storage
    );
    const mimeType = docData.mimeType as string;

    if (mimeType === 'application/pdf') {
      const pdfDoc = await PDFDocument.load(buffer);
      totalPages = pdfDoc.getPageCount();

      console.log(`PDF has ${totalPages} pages`);

      // ADR-0033: ページループは ocrPageLoop.ts に切り出した(OCR・時計・Storage・所有権確認を注入)。
      const loop = await runPdfPageLoop(
        {
          ocrPage: async (pageIndex, deadlineMs) => {
            const pageNumber = pageIndex + 1;
            const pageBuffer = await extractPdfPage(pdfDoc, pageIndex);
            return await ocrPass1(pageBuffer, 'application/pdf', pageNumber, deadlineMs);
          },
          assertStillOwned: async (pageNumber, usage) => {
            // Issue #626: 各ページのOCR呼出し前に軽量な所有権チェックを行う。最終transaction
            // (evaluateOcrRunOwnershipによる検証)と同じ判定基準だが、ここで先に検知することで
            // supersededされたrunが残りページ分のOCRコストを消費し切ってから最終
            // transactionで結果を破棄する無駄を防ぐ。最終transactionのガードは
            // defense-in-depthとして引き続き必要 (このチェックはbest-effort最適化)。
            const ownership = await checkOcrRunStillOwned(
              docRef,
              ownershipExpectation,
              docId,
              functionName
            );
            if (!ownership.ok) {
              throw new OcrRunSupersededError(
                `OCR run for document ${docId} superseded during page OCR loop (page ${pageNumber}/${totalPages}, reason: ${ownership.reason}), aborting remaining pages`,
                docId,
                ownership.reason,
                usage
              );
            }
          },
          now: () => Date.now(),
          store: inputGeneration ? createDefaultCheckpointStore(bucket) : undefined,
          log: (message, fields) => console.log(`[ocrCheckpoint] ${message}`, fields ?? {}),
        },
        {
          docId,
          ocrRunId,
          totalPages,
          expectation: { fileUrl, mimeType, inputGeneration },
          budget,
        }
      );
      pageResults = loop.pageResults;
      totalInputTokens = loop.totalInputTokens;
      totalOutputTokens = loop.totalOutputTokens;
      totalThinkingTokens = loop.totalThinkingTokens;
      if (loop.pass1ModelVersion !== null) pass1ModelVersion = loop.pass1ModelVersion;
      checkpointObjectNames = loop.checkpointObjectNames;
    } else {
      const result = await ocrPass1(buffer, mimeType);
      pass1ModelVersion = result.modelVersion;
      pageResults.push(buildPageResult(result, 1, 'Image'));
      totalInputTokens = result.inputTokens;
      totalOutputTokens = result.outputTokens;
      totalThinkingTokens = result.thinkingTokens;
    }
  }

  // aggregate cap (Issue #205): per-page後にも合計サイズで二段防御。
  const beforeAggregateChars = pageResults.reduce((sum, p) => sum + p.text.length, 0);
  // #288 item 6: invariant violation の errors collection triage のため docId を伝搬。
  // #297 (Codex HIGH): pendingInvariantLogs を渡して fire-and-forget を廃止、後段で drain する。
  // #304 naming: context field 名は drainSink (pendingLogs からリネーム)。caller ローカル変数名は
  //   drain 責務を明示する従来命名 pendingInvariantLogs を維持。
  // #293 (silent-failure-hunter S2): dev 環境での invariant throw を caller で捕捉し、
  //   rules/error-handling.md §1「状態復旧 > ログ記録」に従って他ページ処理を継続する。
  //   pageResults は cap 前のまま pass-through (per-page cap 適用済で暴走リスクなし)。
  //   prod 分岐は handleAggregateInvariantViolation 内で safeLogError emit するため throw しない。
  const pendingInvariantLogs: Promise<void>[] = [];
  try {
    pageResults = capPageResultsAggregate(pageResults, {
      documentId: docId,
      drainSink: pendingInvariantLogs,
    });
  } catch (err) {
    const baseError = err instanceof Error ? err : new Error(String(err));
    // catch boundary は広いため、既知 invariant (textCap.ts handleAggregateInvariantViolation 由来) と
    // 予期外エラー (TypeError 等の実装バグ) を suffix で分類して triage を容易にする。
    const isKnownInvariant = baseError.message.startsWith(
      'capPageResultsAggregate invariant violation:',
    );
    const suffix = isKnownInvariant ? 'aggregateCap:invariant' : 'aggregateCap:unexpected';
    // errors collection triage 文脈: pages 件数と合計 chars を message に含めて原因特定を容易に。
    const enriched = new Error(
      `${baseError.message} (pages=${pageResults.length}, totalChars=${beforeAggregateChars})`,
    );
    if (baseError.stack) enriched.stack = baseError.stack;
    await safeLogError({
      error: enriched,
      source: 'ocr',
      functionName: `${functionName}:${suffix}`,
      documentId: docId,
    });
  }
  // #297: invariant violation の safeLogError Firestore 書込を Cloud Functions handler 終了前に flush。
  // safeLogError 自体は reject しない設計 (errorLogger.ts:141-151) だが、将来 reject 経路が
  // 追加された場合に silent にならないよう rejected 件数を防御的に監視する。
  if (pendingInvariantLogs.length > 0) {
    const settled = await Promise.allSettled(pendingInvariantLogs);
    const rejected = settled.filter(
      (r): r is PromiseRejectedResult => r.status === 'rejected',
    );
    if (rejected.length > 0) {
      console.error(
        `[ocrProcessor] ${rejected.length}/${settled.length} invariant log(s) rejected for doc ${docId}:`,
        rejected.map((r) => r.reason),
      );
    }
  }
  const afterAggregateChars = pageResults.reduce((sum, p) => sum + p.text.length, 0);
  if (afterAggregateChars < beforeAggregateChars) {
    // #283: 集約サマリの observability を console.warn → safeLogError に格上げ。
    // warn level は Cloud Logging alert に拾われにくく、#209 型実害 (Vertex AI 暴走
    // 1.1M chars) の再発を運用側が認知できない silent failure 経路を塞ぐ。
    // safeLogError 内部の logError が console.error も出すため重複 warn は置かない。
    // per-page 粒度の可視性は textCap.capPageResultsAggregate 内部 console.warn でカバー。
    await safeLogError({
      error: new Error(
        `[OCR] Aggregate pageResults truncated: ${beforeAggregateChars} → ${afterAggregateChars} chars`
      ),
      source: 'ocr',
      functionName: `${functionName}:aggregateCap`,
      documentId: docId,
    });
  }
  markPhase('pageLoopMs');

  // OCR結果を結合
  const ocrResult = pageResults
    .map((p) => `--- Page ${p.pageNumber} ---\n${p.text}`)
    .join('\n\n');

  // マスターデータ取得
  const { documents, customers, offices } = await loadMasterData(db, {
    source: 'ocr',
    functionName: 'ocrProcessor',
  });
  markPhase('masterLoadMs');

  // ADR-0025 決定事項2: Pass2(LLM候補抽出、OCR全文を毎回Geminiへ送る第2呼出し)は廃止した。
  // 実データで採用0件(2026-10-03、kanameone 3,550・cocoro 140・dev 13の実行で全項目0件、
  // 廃止目安1%未満)。顧客データを外部AIへ送る経路を減らす方針でもある。arbitrateXxxは
  // 候補が全てnullのとき既存の全文ベース結果をそのまま返すため、候補の配線は変えずに
  // 空の候補を渡す(paddleOcrArbitrationRegression.test.tsが候補null時の安全性を検証済み)。
  const candidates: OcrCandidateExtractionResult = { ...EMPTY_CANDIDATE_RESULT };

  // 情報抽出（強化版エクストラクター使用）+ タスクC実装済みのarbitrateXxxで候補抽出結果を
  // 統合。既存の全文ベース結果に何らかのマッチがあれば候補側で絶対に上書きしない
  // (保守的arbitration、既存動作へのフォールバックを兼ねる)。
  const documentTypeBase = extractDocumentTypeEnhanced(ocrResult, documents);
  const documentTypeResult = arbitrateDocumentType(
    documentTypeBase,
    candidates.documentTypeCandidate,
    documents,
    ocrResult
  );
  markPhase('documentTypeMs');
  const customerBase = extractCustomerCandidates(ocrResult, customers);
  const customerResult = arbitrateCustomerName(
    customerBase,
    candidates.customerNameCandidate,
    customers,
    ocrResult
  );
  markPhase('customerMatchMs');

  // ファイル名から事業所情報を抽出
  const fileName = docData.fileName as string | undefined;
  const filenameInfo = fileName ? extractFilenameInfo(fileName) : undefined;
  console.log(`Filename info: ${JSON.stringify(filenameInfo)}`);

  // 事業所候補抽出
  const officeBase = extractOfficeCandidates(ocrResult, offices, { filenameInfo });
  const officeResult = arbitrateOfficeName(
    officeBase,
    candidates.officeNameCandidate,
    offices,
    ocrResult,
    { filenameInfo }
  );

  // ファイル名からの事業所登録提案 (arbitration後のofficeResultを使用。候補昇格で
  // 既にマッチ済みの場合に誤って新規事業所登録を提案しないため)
  let suggestedNewOffice: string | null = null;
  if (filenameInfo?.prefixType === 'office_name' && filenameInfo.normalizedPrefix) {
    const ocrTextNormalized = normalizeForMatching(ocrResult);
    const existsInOcrText = ocrTextNormalized.includes(filenameInfo.normalizedPrefix);
    const noGoodMatch = !officeResult.bestMatch || officeResult.bestMatch.score < 80;

    if (existsInOcrText && noGoodMatch) {
      suggestedNewOffice = filenameInfo.prefix;
      console.log(`Suggested new office from filename: ${suggestedNewOffice}`);
    }
  }
  markPhase('officeMatchMs');

  // dateMarker は型崩れしていても undefined に正規化済み (sanitizeDocumentMasters)。
  // documentTypeResultはarbitration後の値のため、候補昇格が発生した場合はそちらの
  // dateMarkerが優先される。
  const matchedDoc = documents.find((d) => d.name === documentTypeResult.documentType);
  const dateMarker = matchedDoc?.dateMarker;
  const firstPageText = pageResults.length > 0 ? pageResults[0]?.text : undefined;
  const dateBase = extractDateEnhanced(ocrResult, dateMarker, firstPageText);
  const dateResult = arbitrateDate(dateBase, candidates.dateCandidate, ocrResult);
  markPhase('dateMs');

  // OCR結果が長い場合はCloud Storageに保存
  let ocrResultUrl: string | null = null;
  let savedOcrResult = ocrResult;

  if (ocrResult.length > OCR_RESULT_MAX_LENGTH) {
    ocrResultUrl = await saveOcrResult(docId, ocrRunId, ocrResult);
    savedOcrResult = '';
  }
  markPhase('saveOcrResultMs');

  // ADR-0018 (Issue #547) Phase B: 一覧系UI用の軽量抜粋。算出式は Phase C backfill と
  // 共有するため ocrExcerpt.ts に抽出済み (詳細は同ファイルの doc comment 参照)。
  const ocrExcerpt = buildOcrExcerpt(ocrResult, ocrResultUrl);

  // Issue #526 D1: 抽出結果の集約ロジックは ocrUpdatePayloadBuilder.ts の純粋関数に
  // 切り出し済み(挙動不変、ユニットテストで契約をlock-in)。displayFileNameはここでは
  // 生成しない(Issue #526 D2: confirmed保護マージ後の最終メタから生成する順序に変更)。
  const extractionFields = buildOcrExtractionUpdatePayload({
    documentTypeResult,
    customerResult,
    officeResult,
    dateResult,
    ocrResultUrl,
    totalPages,
    suggestedNewOffice,
    modelId: pass1ModelVersion,
    extractedAt: admin.firestore.FieldValue.serverTimestamp(),
  });

  // Issue #526 D2: confirmed保護マージはFirestore transaction内で最新ドキュメントを
  // 読み直してから行う。OCR/抽出処理は数秒〜数十秒かかるため、docData(呼出時点の
  // スナップショット)をそのまま使うと、処理中にユーザーが編集した内容と競合する
  // stale snapshot問題が起きる(Issue #526本文の設計要件)。docRef自体は関数冒頭
  // (Issue #626)で早期定義済みのためここでは再定義しない。

  // PR1計測: 最終transaction呼出直前の時点でフェーズ内訳を出しておく。tx中に強制終了された
  // 場合でもこのログは残るため、"Filename info"止まりだった今回のような事象で
  // どのフェーズが予算を消費したかを次回以降は実測で特定できる。try節の外に置くのは、
  // このオブジェクトリテラルの閉じ括弧がtry/catch配線契約テスト
  // (ocrProcessorOcrResultCleanupWiringContract.test.ts)の単純な字句マッチングを
  // 誤検出させないため。
  console.log(`[ocrProcessor] phaseTimingsPreCommit for ${docId}`, {
    operation: 'ocrProcessor',
    event: 'phaseTimingsPreCommit',
    documentId: docId,
    pages: totalPages,
    ocrChars: ocrResult.length,
    customersCount: customers.length,
    officesCount: offices.length,
    documentsCount: documents.length,
    ...phaseTimingsMs,
  });

  try {
    // kanameone現場要件「複数顧客FAX複製機能」(GOAL.md D3)。flagはtx開始前に1回だけ読む
    // (トランザクション再試行のたびに読み直す必要はない、config読取に過ぎず docRef のスナップ
    // ショットとの整合性は不要なため)。try内に置くのはIssue #625の補償削除保護を
    // このFirestore読取にも及ぼすため(code-review指摘: tryの外に置くとこの読取が失敗
    // した場合にocrResultUrlのStorage孤児がcompensateDeleteOnFailureされずに残る)。
    const faxDuplicationEnabled = await isFaxDuplicationEnabled(db);
    // 複数人記載検出(kanameone現場要件、PR-A「複数人記載FAX: 複製廃止→検出バッジへの置換」、
    // 2026-08-30)。faxDuplication(人数分複製)とは意図的に独立したフラグ。複製発火条件と
    // 厳密に同一の検出基準(shared/multiCustomerDetection.ts)を使う。flag OFF時は
    // multiCustomerFieldsが空オブジェクトになりキー自体を書き込まないため、無効テナント
    // (cocoro/dev)の書込みペイロードは従来と完全に同一のまま。
    const multiCustomerDetectionEnabled = await isMultiCustomerDetectionEnabled(db);
    // 要約の自動生成(PR-C): 既定は手動のみ。tx再試行のたびに読み直さないようtx開始前に1回読む。
    const summaryAutoEnabled = await resolveSummaryAutoEnabled(db, docId);
    // ADR-0022顧客未確定ゲート再設計(2026-07-25、Plan agent検証で発覚した致命的な穴への
    // 対応): マスターの`isDuplicate`フラグは事後の追加・改名で更新されないため信用せず、
    // 既にロード済みの`customers`(:346)からライブに同名衝突を数え直す(追加読み込みなし)。
    const sameNameCollisionNames = findSameNameCollisionNames(customers);
    // Issue #625配線契約(ocrProcessorOcrResultCleanupWiringContract.test.ts)が、tryブロック
    // 開始からこのtransaction呼出までの間に閉じ中括弧が現れないことをソース文字列レベルで
    // 検証しているため(該当文字そのものをこのコメントに書くとテストが誤検出するため引用しない)、
    // この2行は中括弧を含まない関数呼び出しのみで完結させている(実体はshared側、ocrProcessor.ts
    // 側のヘルパーはprocessDocument関数の外で定義)。
    const multiCustomerCandidates = customerResult.candidates.map(toMultiCustomerCandidateLike);
    const multiCustomerFields = buildMultiCustomerDetectionFields(
      multiCustomerCandidates,
      sameNameCollisionNames,
      multiCustomerDetectionEnabled
    );
    await applyOcrCompletionTransaction({
      db,
      docRef,
      docId,
      ownershipExpectation,
      extractionFields: { ...extractionFields, ...multiCustomerFields },
      customerCandidates: customerResult.candidates,
      sameNameCollisionNames,
      fileDateFormatted: dateResult.formattedDate ?? undefined,
      savedOcrResult,
      pageResults,
      ocrExcerpt,
      faxDuplicationEnabled,
      multiCustomerDetectionEnabled,
      tokenCounts: {
        inputTokens: totalInputTokens,
        outputTokens: totalOutputTokens,
        thinkingTokens: totalThinkingTokens,
        pagesProcessed: totalPages,
      },
      // ADR-0027 PR4: L1のみ渡す(L2はここでは意図的に読まない、summaryRunGuard.tsの
      // decideOcrCompletionSummaryStateのdocコメント参照)。ocrResultLengthは
      // savedOcrResult(オフロード時は'')ではなく元のocrResult.lengthを渡す。
      summaryProviderL1: SARASHINA_SUMMARY_CONFIG.provider,
      summaryAutoEnabled,
      ocrResultLength: ocrResult.length,
    });
  } catch (err) {
    // Issue #625: 最終transaction失敗時(supersede/ドキュメント削除/その他エラー)、
    // 今回このrunがStorageに新規作成したオブジェクトをbest-effortで補償削除してから、
    // 元のエラーをそのままre-throwする(呼出元processOCR.tsのsupersede/エラー処理は
    // 一切変更しない)。
    if (ocrResultUrl) {
      await compensateDeleteOnFailure(docId, ocrRunId, functionName);
    }
    throw err;
  }
  markPhase('txMs');

  // Issue #625: transaction成功後(=確実にcommit済み)、ocr-results/{docId}/配下を
  // 正規化する。今回Storageに保存した場合はそのrunのみ残し、保存しなかった場合は
  // (OCR結果がFirestore本体にインライン保持されている)配下の全オブジェクトを孤児と
  // みなして削除する。
  await cleanupOrphanedOcrResultObjects(docId, ocrRunId, ocrResultUrl ? ocrRunId : null, functionName);
  // ADR-0033: 確定後、この処理で採用・保存したcheckpointだけを削除する(best-effort)。prefix全体は
  // 消さない: 後続の再処理runが保存した進捗を巻き込まないため。取り残された孤児は有効期限で採用されなくなる。
  await deleteCheckpointObjects(docId, checkpointObjectNames, functionName);
  markPhase('cleanupMs');

  console.log(`[ocrProcessor] phaseTimings for ${docId}`, {
    operation: 'ocrProcessor',
    event: 'phaseTimings',
    documentId: docId,
    pages: totalPages,
    ocrChars: ocrResult.length,
    customersCount: customers.length,
    officesCount: offices.length,
    documentsCount: documents.length,
    totalMs: Date.now() - phaseStart,
    ...phaseTimingsMs,
  });

  return {
    pagesProcessed: totalPages,
    inputTokens: totalInputTokens,
    outputTokens: totalOutputTokens,
    thinkingTokens: totalThinkingTokens,
  };
}

/**
 * OCR確定commit(`applyOcrCompletionTransaction`)・エラーハンドリング
 * (`handleProcessingError`)のtransaction自体の一時的失敗(gRPC transientコード)を
 * 外側リトライで防御するための回数・基準バックオフ(Issue #957)。
 *
 * `driveFolderClaim.ts`の`FOLDER_CLAIM_TX_RETRY_ATTEMPTS`/`FOLDER_CLAIM_TX_RETRY_BASE_DELAY_MS`
 * と同値(Issue #871/#954で実績のある値)を踏襲する。本ファイルのCloud Functions
 * timeout(`PROCESS_OCR_TIMEOUT_SECONDS`=900秒)はdriveFolderClaim.ts側のホットパス
 * (`onDocumentWriteDriveExport`の`timeoutSeconds:120`)よりはるかに長く、外側リトライの
 * 追加遅延がtimeoutに接近するリスクは無視できる(fable-reviewセカンドオピニオン指摘L1:
 * 外側sleep自体は300+600ms=900ms未満だが、外側1回ごとにFirestore SDK内部リトライ
 * (最大5回、コードによっては`resetToMax()`で数十秒規模)も再度フルで走りうるため、
 * 実質的な追加時間は最悪数十秒規模になりうる。それでも900秒のtimeoutに対しては
 * 引き続き無視できるオーダー)。
 */
export const OCR_TX_RETRY_ATTEMPTS = 3;
export const OCR_TX_RETRY_BASE_DELAY_MS = 300;

/**
 * OCR完了時の最終Firestore書込み(confirmed保護マージ・複数顧客FAX複製・detail/main
 * dual-write)を行う。processDocument()から抽出済み(Issue #626以前の巨大関数から分離)。
 *
 * OCR(Gemini呼出)・Storageダウンロードを一切含まないため、既にOCR抽出済みの入力さえ
 * 与えれば単体でintegration test可能(emulatorのみで完結、AC-b/AC-c/AC-h参照)。
 */
export async function applyOcrCompletionTransaction(input: {
  db: admin.firestore.Firestore;
  docRef: FirebaseFirestore.DocumentReference;
  docId: string;
  ownershipExpectation: OcrRunExpectation;
  /**
   * 複数人記載検出フィールド(multiCustomerDetected/multiCustomerCount)は
   * `OcrExtractionUpdateFields` 自体には含めない(ocrUpdatePayloadBuilder.tsは検出ロジックを
   * 知らない、責務分離)。呼出元(ocrProcessor.ts)がflag有効時のみ`Partial<...>`をspreadで
   * 合成して渡す。`applyConfirmedFieldProtection`は`{...proposed}`のoverride方式のため
   * 余剰フィールドもそのまま`merged`へ伝播する(functions/src/ocr/confirmedFieldMerge.ts参照)。
   */
  extractionFields: OcrExtractionUpdateFields & Partial<MultiCustomerDetectionFields>;
  customerCandidates: CustomerCandidate[];
  /** `shared/customerIdentity.ts`の`findSameNameCollisionNames()`で計算済みの同名衝突集合。 */
  sameNameCollisionNames: ReadonlySet<string>;
  fileDateFormatted: string | undefined;
  savedOcrResult: string;
  pageResults: RawPageOcrResult[];
  ocrExcerpt: string;
  faxDuplicationEnabled: boolean;
  /**
   * 複数人記載検出(PR-A)フラグ。トランザクション内で「以前はフラグONで検出済みだったが
   * 今はOFFになっているdoc」を検知し、古い検出結果を消去する(codex review P1指摘対応、
   * 2026-08-30: 「flag OFF時はキーを書かない」設計だけでは、既にフィールドを持つdocが
   * 再処理されても古い値がFirestoreに残り続けてしまう。FEはsettings/featuresを読まない
   * 設計のため、この消去はBE側の責務にする必要がある)。
   */
  multiCustomerDetectionEnabled: boolean;
  tokenCounts: {
    inputTokens: number;
    outputTokens: number;
    thinkingTokens: number;
    pagesProcessed: number;
  };
  /**
   * OCR完了時点のL1(`SUMMARY_PROVIDER`環境変数)値(ADR-0027 PR4)。'none'の間は
   * `summaryState`フィールド自体を書かない(バックフィル防止、主要な設計判断4)。
   * L2(Firestoreフラグ)はここでは意図的に読まない(呼出元processOCR.tsを参照)。
   */
  summaryProviderL1: SummaryProviderSetting;
  /** `settings/features.autoSummaryOnOcr === true`か(PR-C、既定は偽=手動のみ)。 */
  summaryAutoEnabled: boolean;
  /**
   * 要約生成対象になるかどうかの判定に使うOCR結果の文字数。`savedOcrResult`
   * (Storageオフロード時は`''`)ではなく、常に元の`ocrResult.length`を渡すこと。
   */
  ocrResultLength: number;
}): Promise<void> {
  const {
    db,
    docRef,
    docId,
    ownershipExpectation,
    extractionFields,
    customerCandidates,
    sameNameCollisionNames,
    fileDateFormatted,
    savedOcrResult,
    pageResults,
    ocrExcerpt,
    faxDuplicationEnabled,
    multiCustomerDetectionEnabled,
    tokenCounts,
    summaryProviderL1,
    summaryAutoEnabled,
    ocrResultLength,
  } = input;

  // L1+文字数+自動生成フラグのみに依存する純粋な判定のため、transaction再試行をまたいで1回だけ計算すればよい。
  const summaryStateDecision = decideOcrCompletionSummaryState(summaryProviderL1, ocrResultLength, summaryAutoEnabled);

  await withBackoffRetry(
    () =>
      db.runTransaction(async (tx) => {
          const freshSnap = await tx.get(docRef);
          // tryStartProcessing() と同じ存在チェックパターン。
          // ドキュメントが処理中に削除されると tx.update() は NOT_FOUND を投げるが、
          // ここで明示的に検知することで handleProcessingError() の lastErrorMessage に
          // 原因不明な NOT_FOUND ではなく具体的な状況が残る(silent-failure-hunter指摘)。
          if (!freshSnap.exists) {
            throw new Error(
              `Document ${docId} was deleted during OCR processing, aborting confirmed-merge update`
            );
          }
          const freshData = freshSnap.data()!;

          // Issue #540: 所有権(ocrRunId)・入力世代(fileUrl/mimeType)検証。処理開始からOCR完了
          // までの間(最大PROCESS_OCR_TIMEOUT_SECONDS、ADR-0023)に、reprocess等で別の実行が
          // 同一docIdに対して開始されている、
          // またはfileUrl/mimeTypeが変化している場合、この実行の抽出結果はもはや正しい対象を
          // 表していない。書込みを一切行わずOcrRunSupersededErrorをthrowしてabortする
          // (呼出元processOCR.tsはこれをエラーではなく正常なsupersedeとして扱う)。
          const ownership = evaluateOcrRunOwnership(freshData, ownershipExpectation);
          if (!ownership.ok) {
            throw new OcrRunSupersededError(
              `OCR run for document ${docId} superseded (reason: ${ownership.reason}), skipping write`,
              docId,
              ownership.reason,
              {
                inputTokens: tokenCounts.inputTokens,
                outputTokens: tokenCounts.outputTokens,
                thinkingTokens: tokenCounts.thinkingTokens,
                pagesProcessed: tokenCounts.pagesProcessed,
              }
            );
          }

          const merged = applyConfirmedFieldProtection(extractionFields, {
            customerConfirmed: freshData.customerConfirmed,
            officeConfirmed: freshData.officeConfirmed,
            documentTypeConfirmed: freshData.documentTypeConfirmed,
            customerName: freshData.customerName,
            customerId: freshData.customerId,
            careManager: freshData.careManager,
            isDuplicateCustomer: freshData.isDuplicateCustomer,
            needsManualCustomerSelection: freshData.needsManualCustomerSelection,
            confirmedBy: freshData.confirmedBy,
            confirmedAt: freshData.confirmedAt,
            officeName: freshData.officeName,
            officeId: freshData.officeId,
            officeConfirmedBy: freshData.officeConfirmedBy,
            officeConfirmedAt: freshData.officeConfirmedAt,
            documentType: freshData.documentType,
            category: freshData.category,
          });

          // 複数人記載検出(PR-A)フラグがOFFへ切り替わった後にdocが再処理された場合、以前ONの
          // ときに書き込まれた古い検出結果をここで消去する(codex review P1指摘対応、2026-08-30:
          // 「flag OFF時はキーを書かない」設計だけでは、既にフィールドを持つdocが再処理されても
          // Firestore上の古い値がそのまま残ってしまう。FEはsettings/featuresを読まない設計の
          // ため、この消去はBE側の責務にする必要がある)。flag ON時・またはfreshDataに元々
          // フィールドが存在しない場合は空オブジェクト(余計な書込みを増やさない)。
          // 注意: FieldValue.delete()は`tx.update()`でのみ有効で、複製コピー用の`tx.set()`
          // (mergeなし新規作成)に混ぜると実行時エラーになるため、update呼出にのみ適用すること。
          const multiCustomerCleanup: Record<string, FirebaseFirestore.FieldValue> =
            !multiCustomerDetectionEnabled && freshData.multiCustomerDetected !== undefined
              ? {
                  multiCustomerDetected: admin.firestore.FieldValue.delete(),
                  multiCustomerCount: admin.firestore.FieldValue.delete(),
                }
              : {};

          // displayFileName生成のヘルパー(通常/複製メンバー双方で使う。#178 Stage 1、Issue #526 D2で
          // マージ後の最終メタから生成する規約はメンバー単位でも同様)。
          const buildMemberDisplayFileName = (fields: {
            documentType: string;
            customerName: string;
            officeName: string;
          }) =>
            generateDisplayFileName({
              documentType: fields.documentType,
              customerName: fields.customerName,
              officeName: fields.officeName,
              fileDate: fileDateFormatted,
            });

          // kanameone現場要件「複数顧客FAX複製機能」(GOAL.md D1-D5)。exact一致&&非isDuplicateの
          // 顧客候補をcustomerId重複排除した結果が2件以上の場合、検出人数分の複製を生成し各コピー
          // へ異なるcustomerIdを割り当てる。既にdistributionIdを持つdoc(複製元・複製コピー自身の
          // 再処理)は対象外(再複製の無限ループ防止、AC-c)。flag OFF・候補1件以下時は現行の
          // 手動選択フロー(needsManualCustomerSelection)のまま(下のelse節、既存挙動を完全維持)。
          const alreadyDistributed =
            typeof freshData.distributionId === 'string' && freshData.distributionId.length > 0;
          // code-review high指摘(CONFIRMED): 人間が既に顧客を確定/確認済み(customerConfirmed
          // またはverified)のdocは、ops script経由の再処理(customerConfirmedをクリアしない
          // 経路)等で再度OCRが走っても複製対象にしてはならない。confirmedFieldMerge.tsの
          // 保護と同じ精神で、確定済み割当の無条件上書き・意図しない分割を防ぐ。
          const alreadyConfirmedOrVerified =
            freshData.customerConfirmed === true || freshData.verified === true;
          const distributionPlan = planFaxDuplication({
            flagEnabled: faxDuplicationEnabled,
            alreadyDistributed,
            alreadyConfirmedOrVerified,
            candidates: customerCandidates,
            sameNameCollisionNames,
          });
          console.log(`[ocrProcessor] faxDuplication plan for ${docId}: ${distributionPlan.reason}`, {
            operation: 'ocrProcessor',
            event: 'faxDuplicationPlan',
            documentId: docId,
            reason: distributionPlan.reason,
            distributedCount: distributionPlan.assignments.length,
            consideredCandidates: distributionPlan.consideredCandidates,
          });

          if (distributionPlan.shouldDuplicate) {
            const [firstAssignment, ...restAssignments] = distributionPlan.assignments;
            const originalMember = {
              ...merged,
              ...buildFaxDuplicationMemberOverride(firstAssignment!, docId),
            };
            const originalDisplayFileName = buildMemberDisplayFileName(originalMember);

            tx.update(docRef, {
              ...originalMember,
              ...multiCustomerCleanup,
              ...(originalDisplayFileName ? { displayFileName: originalDisplayFileName } : {}),
              summary: admin.firestore.FieldValue.delete(),
              summaryTruncated: admin.firestore.FieldValue.delete(),
              summaryOriginalLength: admin.firestore.FieldValue.delete(),
              ...buildOcrCompletionSummaryStateFields(summaryStateDecision, freshData),
              ocrExcerpt,
              status: 'processed',
              updatedAt: admin.firestore.FieldValue.serverTimestamp(),
            });
            tx.set(docRef.collection('detail').doc('main'), {
              ocrResult: savedOcrResult,
              pageResults,
            });

            // コピーpayload構築 = allowlist方式(GOAL.md): 分割フロー(pdfOperations.tsのbatch.set+
            // detail dual-write)を踏襲するが、ocrRunId/retry・error状態/search/集計キー/split系
            // フィールド(isSplitSource等)/provenanceは引き継がない(mergedはこれらを元々含まない
            // ため自然に除外される)。Storage実体は共有(D2)のためfileId/fileUrl/mimeType/fileName
            // はfreshDataから引き継ぎ、新規Storageコピーは作成しない。
            //
            // ただしOCRテキストのoffload実体(ocrResultUrl)はD2の共有対象外(Codexセカンド
            // オピニオン指摘 P1): 元docのocrRunId配下を指したままだと、元docの以降の
            // 再処理でIssue #625成功パスcleanupが削除し、コピー側のgetOcrTextが
            // not-foundになる。各コピー専用のStorageパスへ複製し独立させる。
            //
            // 複製先キーはnewDocRef.id(トランザクション再試行毎に新規採番される非決定値)
            // ではなく、`${docId}(元doc自身のid)-${assignment.customerId}`という再試行に
            // 対して安定な値にする(CodeRabbit指摘: newDocRef.idを使うと、Firestore書込み
            // 競合によるtransaction自動リトライ時にStorageコピーだけ複数回実行され、
            // 前回試行分が孤児オブジェクトとして残る)。docId+customerIdは共に
            // トランザクション開始前から確定済みの入力(customerCandidatesはFirestore
            // read非依存の静的引数)のため、リトライで再実行されても同一パスに冪等に
            // 上書きされるだけで済む。
            for (const assignment of restAssignments) {
              const newDocRef = db.collection('documents').doc();
              const memberOcrResultUrl = merged.ocrResultUrl
                ? await copyOcrResultForDistributionMember(
                    merged.ocrResultUrl,
                    `${docId}-${assignment.customerId}`,
                    ownershipExpectation.ocrRunId
                  )
                : merged.ocrResultUrl;
              const memberFields = {
                ...merged,
                ...buildFaxDuplicationMemberOverride(assignment, docId),
                ocrResultUrl: memberOcrResultUrl,
              };
              const memberDisplayFileName = buildMemberDisplayFileName(memberFields);

              tx.set(newDocRef, {
                ...memberFields,
                ...(memberDisplayFileName ? { displayFileName: memberDisplayFileName } : {}),
                id: newDocRef.id,
                fileId: freshData.fileId,
                fileName: freshData.fileName,
                mimeType: freshData.mimeType,
                fileUrl: freshData.fileUrl,
                targetPageNumber: freshData.targetPageNumber,
                ...(freshData.sourceType !== undefined ? { sourceType: freshData.sourceType } : {}),
                ...(freshData.messageId !== undefined ? { messageId: freshData.messageId } : {}),
                ...buildOcrCompletionSummaryStateFieldsForNewDoc(summaryStateDecision),
                ocrExcerpt,
                status: 'processed',
                processedAt: admin.firestore.FieldValue.serverTimestamp(),
                updatedAt: admin.firestore.FieldValue.serverTimestamp(),
              });
              tx.set(newDocRef.collection('detail').doc('main'), {
                ocrResult: savedOcrResult,
                pageResults,
              });
            }

            console.log(
              `Document ${docId} distributed to ${distributionPlan.assignments.length} customers (faxDuplication)`
            );
            return;
          }

          // displayFileName 生成 (#178 Stage 1、Issue #526 D2でマージ後の最終メタから生成)
          // 「未判定」「不明顧客」等のデフォルト値・日付のみでの識別不能な名前生成の抑制は
          // generateDisplayFileName内部で行うため、ここでは merged の値をそのまま渡す。
          const displayFileName = buildMemberDisplayFileName(merged);

          // ドキュメント更新
          // Issue #548-B1: 要約は自動生成しない (regenerateSummary onCall 経由の手動生成のみ)。
          // OCR再実行のたびに summary を無効化することで、documentType/customerName/officeName等が
          // 更新されたのに古い内容の要約が残存する不整合 (429自動rescue・fix-stuck-documents.js等、
          // getReprocessClearFields()を経由しない再処理経路でも発生しうる) を構造的に防ぐ。
          // summary/summaryTruncated/summaryOriginalLengthの3フィールドを同時削除する。
          // 後2者はIssue #215以前の旧フラット形式の残骸クリーンアップ(前方互換とは無関係)。
          tx.update(docRef, {
            ...merged,
            ...multiCustomerCleanup,
            ...(displayFileName ? { displayFileName } : {}),
            summary: admin.firestore.FieldValue.delete(),
            summaryTruncated: admin.firestore.FieldValue.delete(),
            summaryOriginalLength: admin.firestore.FieldValue.delete(),
            ...buildOcrCompletionSummaryStateFields(summaryStateDecision, freshData),
            ocrExcerpt,
            status: 'processed',
            updatedAt: admin.firestore.FieldValue.serverTimestamp(),
          });

          // ADR-0018 (Issue #547) Phase E: ocrResult/pageResultsはdetail/mainにのみ書く
          // (本体updateの`merged`は型レベルでこれらを含まない、ocrUpdatePayloadBuilder.ts参照)。
          // 本体updateと同一transactionでのdetail/main書込みはMUST: 原子性(2回の独立書込は禁止)。
          tx.set(docRef.collection('detail').doc('main'), {
            ocrResult: savedOcrResult,
            pageResults,
          });

          console.log(
            `Document ${docId} processed: ${merged.documentType}, ${merged.customerName}`
          );
        }),
    OCR_TX_RETRY_ATTEMPTS,
    OCR_TX_RETRY_BASE_DELAY_MS,
    isRetryableFirestoreError
  );
}

// MAX_RETRY_COUNT は side-effect-free な constants.ts から re-export (#196)。
// ここを直接 const として定義すると test 側 import で admin.firestore() top-level 実行が走る。
export { MAX_RETRY_COUNT } from './constants';
import { MAX_RETRY_COUNT, MAX_RETRY_COUNT_429 } from './constants';

/**
 * エラー時の処理
 *
 * transient エラー (429 等) の場合は status:pending に戻して自動リトライ。
 * - 429/RESOURCE_EXHAUSTED 系: MAX_RETRY_COUNT_429 (8) + exponential delay + jitter
 *   (Vertex AI quota 数十分〜数時間の枯渇を吸収、kanameone 2026-06-11 事象予防)
 * - その他 transient (network/timeout 等): MAX_RETRY_COUNT (5) + 1 分 delay (既存挙動維持)
 *
 * リトライ上限超過 or 非 transient エラーは status:error 確定。
 */
export async function handleProcessingError(
  docId: string,
  error: Error,
  functionName: string,
  expectedOcrRunId: string
): Promise<void> {
  console.error(`Error processing document ${docId}:`, error.message);

  const docRef = db.doc(`documents/${docId}`);
  // Issue #960: applyOcrCompletionTransactionの外側リトライ(withBackoffRetry)が尽きた場合、
  // ここに渡ってくるerrorはFirestoreのgRPC transientコード(1/2/4/13/14/16)を持ちうるが、
  // isTransientErrorはgRPC ABORTED(10)以外の数値コードを認識しない。isRetryableFirestoreErrorを
  // OR条件で加え、OCR抽出結果が既に計算済みなのにstatus:'error'へ誤確定するのを防ぐ
  // (両関数の統合はしない、driveFolderClaim.ts由来の既存方針を維持)。
  const transient = isTransientError(error) || isRetryableFirestoreError(error);
  const isQuotaError = is429Error(error);
  const maxRetries = isQuotaError ? MAX_RETRY_COUNT_429 : MAX_RETRY_COUNT;

  // ステータス更新を最優先（トランザクションでretryCountをアトミックに管理）
  try {
    await withBackoffRetry(
      () =>
        db.runTransaction(async (tx) => {
          const doc = await tx.get(docRef);

          // ドキュメント削除時は更新対象が無いためtx.updateは行わない。
          if (!doc.exists) {
            return;
          }
          const freshData = doc.data()!;

          // Issue #540 H2: このエラーを起こした実行が既に別の実行(reprocess後の新run等)に
          // 所有権を奪われている場合、retryCount/statusを変更すると新runの状態を壊す。
          // 状態更新のみスキップする(/review-pr silent-failure-hunter指摘: このerrorは
          // processOCR.ts側のOcrRunSupersededError専用分岐を経ずにここへ渡ってきた「所有権と
          // 無関係な本物のエラー」でありうるため、末尾safeLogErrorでの記録まで抑制してはならない。
          // 修正前は所有権不一致時にsafeLogError自体をskipしていたが、それは削除ケースだけでなく
          // このケースでも観測性の回帰だった)。
          if (freshData.status !== 'processing' || freshData.ocrRunId !== expectedOcrRunId) {
            console.log(
              `Skipping state update for ${docId}: ownership no longer held (expected ocrRunId ${expectedOcrRunId})`
            );
            return;
          }

          const currentRetryCount = (freshData.retryCount as number) || 0;
          const newRetryCount = currentRetryCount + 1;

          if (transient && newRetryCount < maxRetries) {
            // transientエラーかつ上限未満 → pendingに戻して自動リトライ
            const retryAfterMs = isQuotaError
              ? calculateRetryDelay429Ms(newRetryCount)
              : 1 * 60 * 1000;
            console.log(
              `Transient error for ${docId}, retrying (${newRetryCount}/${maxRetries}), ` +
                `retryAfter: ${Math.round(retryAfterMs / 1000)}s (quota: ${isQuotaError})`
            );
            tx.update(docRef, {
              status: 'pending',
              retryCount: newRetryCount,
              retryAfter: admin.firestore.Timestamp.fromMillis(Date.now() + retryAfterMs),
              lastErrorMessage: error.message.slice(0, 500),
              updatedAt: admin.firestore.FieldValue.serverTimestamp(),
            });
          } else {
            // 非transientエラーまたはリトライ上限超過 → error確定
            console.error(
              `Fatal/max-retry error for ${docId} (retryCount: ${newRetryCount}/${maxRetries}, ` +
                `transient: ${transient}, quota: ${isQuotaError})`
            );
            // retryAfter は直前 retry で書き込まれた値が残存しうる → delete で一貫性確保
            // (rescueStuckProcessingDocs の fatal 分岐 #196 と同じパターン)
            tx.update(docRef, {
              status: 'error',
              retryCount: newRetryCount,
              retryAfter: admin.firestore.FieldValue.delete(),
              lastErrorMessage: error.message.slice(0, 500),
              updatedAt: admin.firestore.FieldValue.serverTimestamp(),
            });
          }
        }),
      OCR_TX_RETRY_ATTEMPTS,
      OCR_TX_RETRY_BASE_DELAY_MS,
      isRetryableFirestoreError
    );
  } catch (updateErr) {
    console.error(`Failed to update document ${docId} status:`, updateErr);
    // トランザクション失敗時のフォールバック(所有権を確認してから書込む、Issue #540 H2)
    try {
      const snap = await docRef.get();
      const data = snap.data();
      if (data?.status === 'processing' && data?.ocrRunId === expectedOcrRunId) {
        await docRef.update({
          status: 'error',
          lastErrorMessage: error.message.slice(0, 500),
          updatedAt: admin.firestore.FieldValue.serverTimestamp(),
        });
      } else {
        console.log(`Skipping fallback state update for ${docId}: ownership no longer held or document missing`);
      }
    } catch (fallbackErr) {
      console.error(`Fallback update also failed for ${docId}:`, fallbackErr);
    }

    // Issue #962: 状態更新自体のリトライ(OCR_TX_RETRY_ATTEMPTS回)が尽きたケースは、
    // PR #961でouter 3 x inner 5 = 最大15回まで閾値が上がった分、以前より発生頻度は下がるが
    // 発生時はより深刻(持続的なFirestore不安定)。console.errorのみでは末尾のsafeLogError
    // (元のerror用、functionNameは呼出元のまま)と区別できずSentyへ届かないため、
    // updateErr発生を示す専用タグ付きで別途送信する。
    await safeLogError({
      error: updateErr instanceof Error ? updateErr : new Error(String(updateErr)),
      source: 'ocr',
      functionName: `${functionName}.handleProcessingError.updateErr`,
      documentId: docId,
    });
  }

  // 状態更新の成否・所有権の有無に関わらず、エラー自体は必ずerrors/へ記録する
  // (/review-pr silent-failure-hunter指摘反映: 所有権喪失はstate更新を止める理由にはなっても、
  // エラー自体の観測性を止める理由にはならない)。
  await safeLogError({
    error,
    source: 'ocr',
    functionName,
    documentId: docId,
  });
}

/**
 * PDFから単一ページを抽出
 *
 * PR3 (ADR-0023関連): 呼び出し元(processDocument)が既にページ数取得のためロード済みの
 * PDFDocument を受け取る形に変更した(挙動不変)。旧実装はページごとに `PDFDocument.load()`
 * でPDF全体を再パースしており、71ページなら71回のフルパースが発生していた。
 */
async function extractPdfPage(pdfDoc: PDFDocument, pageIndex: number): Promise<Buffer> {
  const newPdf = await PDFDocument.create();
  const [copiedPage] = await newPdf.copyPages(pdfDoc, [pageIndex]);
  newPdf.addPage(copiedPage);
  const pdfBytes = await newPdf.save();
  return Buffer.from(pdfBytes);
}

/** ocrPass1の戻り値shape。インライン型にすると`Promise<{...}>`の`{`が関数本体の`{`より
 * 先に来てしまい、grep/brace-nestingベースの契約テスト(extractBraceBlock)が関数本体の
 * 抽出に失敗するため、名前付き型として切り出す。 */
interface OcrPass1Result {
  text: string;
  inputTokens: number;
  outputTokens: number;
  thinkingTokens: number;
  modelVersion: string;
}

/**
 * Pass1(画像/PDF→テキスト)。PaddleOCR(自前のCloud Run、ADR-0025)のみを呼ぶ。
 * Geminiは緊急用経路も含めて廃止した(ADR-0029)。戻り値のトークン数はPaddleでは常に0だが、
 * 永続化されるpageResultsの形(PersistedPageOcrResult)を変えないため項目を残している。
 * `engine`は保持しない: modelVersion文字列("PP-OCRv6_medium/det:.../rec:...")自体が判別可能。
 */
async function ocrPass1(
  buffer: Buffer,
  mimeType: string,
  pageNumber?: number,
  /** ハード期限(epoch ms、ADR-0033)。長尺PDFの複数tick分割実行でのみ渡される。 */
  deadlineMs?: number
): Promise<OcrPass1Result> {
  const result = await ocrWithPaddle(buffer, mimeType, pageNumber, { deadlineMs });
  return {
    text: result.text,
    inputTokens: result.inputTokens,
    outputTokens: result.outputTokens,
    thinkingTokens: result.thinkingTokens,
    modelVersion: result.modelVersion,
  };
}

/** OCR突合エンティティ候補(documentType/customerName/officeName/dateの4候補)。Pass2廃止後は常に全てnull(arbitrateXxxの入力型として残す) */
export interface OcrCandidateExtractionResult {
  documentTypeCandidate: string | null;
  customerNameCandidate: string | null;
  officeNameCandidate: string | null;
  dateCandidate: string | null;
  inputTokens: number;
  outputTokens: number;
  thinkingTokens: number;
}

const EMPTY_CANDIDATE_RESULT: OcrCandidateExtractionResult = {
  documentTypeCandidate: null,
  customerNameCandidate: null,
  officeNameCandidate: null,
  dateCandidate: null,
  inputTokens: 0,
  outputTokens: 0,
  thinkingTokens: 0,
};

/**
 * 長いOCR結果をCloud Storageに保存
 *
 * Issue #540 H4: 保存先はrun毎(ocrRunId)に分離する。固定パス(docId基準)のままだと、
 * Firestore書込みをOcrRunSupersededErrorでガードしても、supersededされた実行の
 * Storage書込み自体は無条件に行われるため、後から本文だけが上書きされうる。
 */
async function saveOcrResult(docId: string, ocrRunId: string, ocrResult: string): Promise<string> {
  const bucket = storage.bucket();
  const objectPath = `ocr-results/${docId}/${ocrRunId}.txt`;
  const file = bucket.file(objectPath);

  await withRetry(
    () =>
      file.save(ocrResult, {
        contentType: 'text/plain; charset=utf-8',
        metadata: {
          documentId: docId,
          createdAt: new Date().toISOString(),
        },
      }),
    RETRY_CONFIGS.storage
  );

  return `gs://${bucket.name}/${objectPath}`;
}

/**
 * 複製配信メンバー用に、offload済みOCR結果オブジェクトを自身専用のStorageパスへ複製する
 * (Codexセカンドオピニオン指摘 P1: 複製コピーが元docのStorage実体(ocr-results/{元docId}/...)
 * をそのまま参照すると、元docが後で再処理された際の成功パスcleanup(Issue #625、
 * `ocr-results/{docId}/`をdocId単位で所有する前提)が旧オブジェクトを削除してしまい、
 * コピー側のgetOcrTextがnot-foundになる)。GCSのserver-side copyでバイト再アップロードを
 * 避けつつ、「1 doc = 1 Storage実体」の前提を複製メンバーにも適用し、Issue #625の
 * cleanupロジック自体には一切手を入れない。
 *
 * destinationKeyは呼出元でnewDocRef.id(トランザクション再試行毎に非決定に変わる値)
 * ではなく`${元docId}-${customerId}`を渡すこと(CodeRabbit指摘: destination pathが
 * リトライ非決定だと、transaction自動リトライ時にStorageコピーだけ複数回実行され
 * 前回試行分が孤児化する)。
 */
export async function copyOcrResultForDistributionMember(
  sourceUrl: string,
  destinationKey: string,
  ocrRunId: string
): Promise<string> {
  const bucket = storage.bucket();
  const sourcePath = sourceUrl.replace(`gs://${bucket.name}/`, '');
  const destPath = `ocr-results/${destinationKey}/${ocrRunId}.txt`;

  await withRetry(
    () => bucket.file(sourcePath).copy(bucket.file(destPath)),
    RETRY_CONFIGS.storage
  );

  return `gs://${bucket.name}/${destPath}`;
}

/**
 * `CustomerCandidate`(extractors.ts) → `MultiCustomerCandidateLike`(shared/multiCustomerDetection.ts)
 * への変換(複数人記載検出用、PR-A)。`processDocument` 関数の外で定義しているのは、
 * Issue #625配線契約テスト(ocrProcessorOcrResultCleanupWiringContract.test.ts)が
 * try{からapplyOcrCompletionTransaction呼出までの間に`}`(インラインアロー関数の
 * オブジェクトリテラル等)が現れないことをソース文字列レベルで検証しているため、
 * 呼出側は`.map(toMultiCustomerCandidateLike)`という中括弧を含まない1行で完結させる必要がある。
 */
/**
 * OCR完了時の要約自動生成が有効か(`settings/features.autoSummaryOnOcr === true`、PR-C)。
 * L1が'none'のときはFirestoreを読まない。読取失敗は安全側(手動のみ=偽)に倒し、OCR処理自体は
 * 止めない(要約は派生データで、手動依頼でいつでも作れるため)。
 */
async function resolveSummaryAutoEnabled(db: admin.firestore.Firestore, docId: string): Promise<boolean> {
  if (SARASHINA_SUMMARY_CONFIG.provider === 'none') return false;
  try {
    return (await getSarashinaSummaryGate(db)).autoOnOcr;
  } catch (err) {
    console.error('[ocrProcessor] autoSummaryOnOcrの読取に失敗したため、要約の自動生成は無効として扱います:', err);
    // 自動生成が有効な環境では、この文書は要約キューに載らないまま確定する(手動依頼でいつでも作れる)。
    // 一過性の読取失敗に気づけるよう、errorsコレクション+通知にも残す。
    await safeLogError({
      error: err instanceof Error ? err : new Error(String(err)),
      source: 'ocr',
      functionName: 'resolveSummaryAutoEnabled',
      documentId: docId,
    });
    return false;
  }
}

function toMultiCustomerCandidateLike(c: CustomerCandidate): MultiCustomerCandidateLike {
  return {
    customerId: c.id,
    customerName: c.name,
    score: c.score,
    matchType: c.matchType,
    isDuplicate: c.isDuplicate,
  };
}

function createDefaultOcrResultStorageAdapter(): OcrResultStorageAdapter {
  const bucket = storage.bucket();
  return {
    async listObjectNames(prefix: string): Promise<string[]> {
      const [files] = await bucket.getFiles({ prefix });
      return files.map((f) => f.name);
    },
    async deleteObject(objectName: string): Promise<void> {
      await withRetry(
        () => bucket.file(objectName).delete({ ignoreNotFound: true }),
        RETRY_CONFIGS.storage
      );
    },
  };
}

/**
 * checkpoint(ADR-0033)用のStorageアダプタ。readObjectは「存在しない・JSONとして不正」をnullで返し、
 * 一時障害は既存のstorageリトライ設定で再試行したうえで投げる(握りつぶして1ページ目からやり直さない)。
 * createObjectは `ifGenerationMatch: 0` での作成のみ。既に存在する(412)場合は、応答喪失後の
 * 再試行など同じrunによる同一内容の再作成とみなして成功扱いにする。
 */
function createDefaultCheckpointStore(bucket: ReturnType<typeof storage.bucket>): CheckpointStore {
  return {
    async listObjectNames(prefix: string): Promise<string[]> {
      const [files] = await withRetry(() => bucket.getFiles({ prefix }), RETRY_CONFIGS.storage);
      return files.map((f) => f.name);
    },
    async readObject(name: string): Promise<unknown | null> {
      let contents: Buffer;
      try {
        [contents] = await withRetry(() => bucket.file(name).download(), RETRY_CONFIGS.storage);
      } catch (err) {
        if ((err as { code?: number }).code === 404) return null;
        throw err;
      }
      try {
        return JSON.parse(contents.toString('utf-8')) as unknown;
      } catch {
        return null;
      }
    },
    async deleteObject(name: string): Promise<void> {
      await withRetry(() => bucket.file(name).delete({ ignoreNotFound: true }), RETRY_CONFIGS.storage);
    },
    async createObject(name: string, body: string): Promise<void> {
      try {
        await withRetry(
          () =>
            bucket.file(name).save(body, {
              contentType: 'application/json',
              resumable: false,
              preconditionOpts: { ifGenerationMatch: 0 },
            }),
          RETRY_CONFIGS.storage
        );
      } catch (err) {
        if ((err as { code?: number }).code === 412) return;
        throw err;
      }
    },
  };
}

/** 確定後に、この処理で採用・保存したcheckpointオブジェクトを削除する。失敗しても結果は巻き戻さない。 */
async function deleteCheckpointObjects(
  docId: string,
  objectNames: string[],
  functionName: string
): Promise<void> {
  if (objectNames.length === 0) return;
  const bucket = storage.bucket();
  for (const name of objectNames) {
    try {
      await withRetry(() => bucket.file(name).delete({ ignoreNotFound: true }), RETRY_CONFIGS.storage);
    } catch (err) {
      await safeLogError({
        error: err instanceof Error ? err : new Error(String(err)),
        source: 'ocr',
        functionName: `${functionName}:checkpointCleanup`,
        documentId: docId,
      });
    }
  }
}

/** applyOcrYieldTransaction の結果 */
export type OcrYieldOutcome = 'applied' | 'not-owner' | 'failed';

/**
 * OcrRunYieldError(時間予算による自主中断)を受けて、書類を processing から pending に戻す (ADR-0033)。
 *
 * この実行がまだ所有者(evaluateOcrRunOwnership が ok)のときだけ書く。retryCount・retryAfter・
 * lastErrorMessage は触らない(正常な中断であり、リトライを消費しない)。一時的なFirestore失敗は
 * 既存の外側リトライで防御する。結果を区別して返し、呼出元は 'applied' のときだけ yield を
 * 記録する。'failed' のときは書類が processing のまま残り、rescueStuckProcessingDocs が救済する。
 */
export async function applyOcrYieldTransaction(
  docId: string,
  expectation: OcrRunExpectation
): Promise<OcrYieldOutcome> {
  const docRef = db.doc(`documents/${docId}`);
  try {
    return await withBackoffRetry(
      () =>
        db.runTransaction(async (tx): Promise<OcrYieldOutcome> => {
          const snap = await tx.get(docRef);
          if (!snap.exists) return 'not-owner';
          const ownership = evaluateOcrRunOwnership(snap.data() ?? {}, expectation);
          if (!ownership.ok) return 'not-owner';
          tx.update(docRef, {
            status: 'pending',
            updatedAt: admin.firestore.FieldValue.serverTimestamp(),
          });
          return 'applied';
        }),
      OCR_TX_RETRY_ATTEMPTS,
      OCR_TX_RETRY_BASE_DELAY_MS,
      isRetryableFirestoreError
    );
  } catch (err) {
    await safeLogError({
      error: err instanceof Error ? err : new Error(String(err)),
      source: 'ocr',
      functionName: 'processOCR:ocrYieldTransaction',
      documentId: docId,
    });
    return 'failed';
  }
}

/**
 * PDFページOCRループの各イテレーション開始前に呼ぶ、軽量な所有権チェック (Issue #626)。
 * 最終transactionと同じ evaluateOcrRunOwnership の判定基準(ocrRunId→status→fileUrl→
 * mimeType)をそのまま使い、Firestore再読みの結果を渡すだけの薄いラッパー。
 *
 * Firestore read自体が失敗した場合は `{ ok: true }` (継続) を返す。cleanup用の
 * isStillCurrentOwner (失敗時false=安全側でスキップ、実害はorphan object残存のみ)とは
 * 判断基準が異なる意図的な選択: 本チェックはbest-effort最適化でありdata整合性は最終
 * transactionが最終的に担保するため、read失敗で誤って正当な処理を中断するfalse positiveの
 * コストの方が高いと判断した。
 */
export async function checkOcrRunStillOwned(
  docRef: FirebaseFirestore.DocumentReference,
  expected: OcrRunExpectation,
  docId: string,
  functionName: string
): Promise<OcrRunOwnershipResult> {
  try {
    const snap = await docRef.get();
    return evaluateOcrRunOwnership(snap.data() ?? {}, expected);
  } catch (err) {
    await safeLogError({
      error: err instanceof Error ? err : new Error(String(err)),
      source: 'ocr',
      functionName: `${functionName}:ocrRunOwnershipEarlyCheck`,
      documentId: docId,
    });
    return { ok: true };
  }
}

/**
 * 現在もこのrun(ocrRunId)がドキュメントの所有者であるかをFirestore再読みで確認する。
 * 確認自体が失敗した場合は安全側に倒しfalse(=もはや現在のrunではない扱い)を返す。
 */
async function isStillCurrentOwner(
  docRef: FirebaseFirestore.DocumentReference,
  ocrRunId: string,
  docId: string,
  functionName: string
): Promise<boolean> {
  try {
    const snap = await docRef.get();
    return !shouldSkipSuccessCleanup(snap.exists, snap.data()?.ocrRunId, ocrRunId);
  } catch (err) {
    await safeLogError({
      error: err instanceof Error ? err : new Error(String(err)),
      source: 'ocr',
      functionName: `${functionName}:ocrResultCleanupVerify`,
      documentId: docId,
    });
    return false;
  }
}

/**
 * `ocr-results/{docId}/` 配下をlistingし、keepOcrRunId(あれば)に対応するオブジェクト
 * 以外をbest-effortで削除する (Issue #625)。
 *
 * FE側のreprocessクリア処理(getReprocessClearFields、reprocess開始時にocrResultUrlを
 * 即座にdeleteFieldする)のタイミングに依存せず、Storage自体をsource of truthとして
 * 扱うことで、通常のreprocessサイクルで生じる孤児オブジェクトを解消する(Codexセカンド
 * オピニオンでの指摘: Firestoreのフィールド値を頼りに旧URLを特定する設計は、reprocess
 * クリア処理と競合して機能しない)。呼出しは最終transaction成功後(=確実にcommit済み)に
 * 限定すること。
 *
 * /code-review low 指摘反映: listing前に`isStillCurrentOwner`でドキュメントを再読みし、
 * `ocrRunId`(このrun自身の所有権トークン)が依然最新であることを確認してからcleanupする。
 * 再読み時点で既に後続runにownershipが移っている場合はcleanup自体をスキップし、後続run
 * 自身の成功パスcleanupに委ねる(でなければ後続runが直近書き込んだ有効なオブジェクトを、
 * 先行runの古い視点でのcleanupが誤削除しうる)。
 *
 * CodeRabbit指摘反映(PR #629): listing〜複数回delete の間にも同じレースが起こりうるため、
 * 削除の都度`isStillCurrentOwner`で再検証し、supersedeを検知した時点で残りの削除を
 * 中断する(レースウィンドウを「削除1件ごと」まで縮小する。完全な排除ではなくbest-effort
 * 設計の残存リスク低減)。listing/削除いずれの失敗もOCR処理結果を巻き戻さず、
 * safeLogErrorにのみ記録する。
 */
async function cleanupOrphanedOcrResultObjects(
  docId: string,
  ocrRunId: string,
  keepOcrRunId: string | null,
  functionName: string,
  adapter: OcrResultStorageAdapter = createDefaultOcrResultStorageAdapter()
): Promise<void> {
  const docRef = db.doc(`documents/${docId}`);

  if (!(await isStillCurrentOwner(docRef, ocrRunId, docId, functionName))) {
    console.log(
      `Skipping success-path cleanup for ${docId}: run ${ocrRunId} no longer current (superseded or document deleted)`
    );
    return;
  }

  const prefix = `ocr-results/${docId}/`;
  const keepObjectName = keepOcrRunId ? `${prefix}${keepOcrRunId}.txt` : null;

  try {
    const allObjectNames = await adapter.listObjectNames(prefix);
    const toDelete = computeOcrResultObjectsToDelete(allObjectNames, keepObjectName);

    for (const objectName of toDelete) {
      if (!(await isStillCurrentOwner(docRef, ocrRunId, docId, functionName))) {
        console.log(
          `Aborting remaining cleanup for ${docId}: run ${ocrRunId} superseded mid-cleanup`
        );
        break;
      }

      try {
        await adapter.deleteObject(objectName);
        console.log(`Deleted orphaned OCR result object: ${objectName}`);
      } catch (err) {
        await safeLogError({
          error: err instanceof Error ? err : new Error(String(err)),
          source: 'ocr',
          functionName: `${functionName}:ocrResultCleanup`,
          documentId: docId,
        });
      }
    }
  } catch (err) {
    await safeLogError({
      error: err instanceof Error ? err : new Error(String(err)),
      source: 'ocr',
      functionName: `${functionName}:ocrResultCleanupListing`,
      documentId: docId,
    });
  }
}

/**
 * 最終transaction失敗時、今回のrunがStorageに新規作成したオブジェクトを
 * best-effortで補償削除する (Issue #625)。
 *
 * 削除前にドキュメントを再読みし `shouldSkipCompensatingDelete` で安全確認する。
 * 確認自体が失敗した場合は安全側に倒し削除をスキップする(リーク許容)。
 */
async function compensateDeleteOnFailure(
  docId: string,
  ocrRunId: string,
  functionName: string,
  adapter: OcrResultStorageAdapter = createDefaultOcrResultStorageAdapter()
): Promise<void> {
  const docRef = db.doc(`documents/${docId}`);
  const objectName = `ocr-results/${docId}/${ocrRunId}.txt`;

  let skip: boolean;
  try {
    const snap = await docRef.get();
    const data = snap.data();
    skip = shouldSkipCompensatingDelete(snap.exists, data?.status, data?.ocrRunId, ocrRunId);
  } catch (err) {
    await safeLogError({
      error: err instanceof Error ? err : new Error(String(err)),
      source: 'ocr',
      functionName: `${functionName}:ocrResultCompensateVerify`,
      documentId: docId,
    });
    return;
  }

  if (skip) {
    console.log(`Skipping compensating delete for ${docId}: run ${ocrRunId} was actually adopted`);
    return;
  }

  try {
    await adapter.deleteObject(objectName);
    console.log(`Compensating delete of orphaned OCR result object: ${objectName}`);
  } catch (err) {
    await safeLogError({
      error: err instanceof Error ? err : new Error(String(err)),
      source: 'ocr',
      functionName: `${functionName}:ocrResultCleanup`,
      documentId: docId,
    });
  }
}
