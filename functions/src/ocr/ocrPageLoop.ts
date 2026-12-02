/**
 * PDFページOCRループ(ページ単位checkpoint・再開・自主中断つき) (ADR-0033)
 *
 * ocrProcessor.ts の processDocument から切り出した、依存(OCR・時計・Storage・所有権確認)を
 * 注入できるループ。firebase-adminをimportしないため、単体テストで時計・OCR・Storageを偽にして
 * 「yield → 次の呼出しで保存済みページの続きから再開」を決定的に検証できる。
 *
 * 不変条件:
 *  - ページは「OCR → checkpoint保存 → 結果配列へ追加」の順。保存に失敗したページは配列に入らず、
 *    元のエラーをそのまま投げる(分類を落とさない。保存障害のまま無限に同じ位置でyieldしない)
 *  - yieldは「保存済みの進捗がある(このrunで1ページ以上前進した)」ときだけ。claim直後に予算が
 *    少なくても最低1ページは処理するため、先頭の書類が毎回0ページでyieldして飢える状態を防ぐ
 *  - checkpointのlist/read失敗は握りつぶさず投げる(障害中に毎回1ページ目から再計算しない)
 */

import { buildPageResult, type RawPageOcrResult } from './buildPageResult';
import {
  OcrDeadlineExceededError,
  OcrRunYieldError,
  checkpointObjectName,
  checkpointPrefix,
  parseCheckpointRecord,
  selectResumablePages,
  type CheckpointDeleter,
  type CheckpointEntry,
  type CheckpointExpectation,
  type CheckpointPageRecord,
  type OcrTickBudget,
} from './ocrCheckpoint';
import {
  OCR_CHECKPOINT_MAX_PAGES,
  OCR_CHECKPOINT_MIN_PAGES,
  OCR_CHECKPOINT_READ_CONCURRENCY,
  OCR_FINALIZE_MIN_MS,
} from './constants';

/** 1ページのOCR結果(ocrPass1の戻り値と同じshape) */
export interface PageOcrOutput {
  text: string;
  inputTokens: number;
  outputTokens: number;
  thinkingTokens: number;
  modelVersion: string;
}

/** checkpoint用Storageの注入口。readObjectは「存在しない/破損」をnullで返し、一時障害は投げる。 */
export interface CheckpointStore extends CheckpointDeleter {
  readObject(name: string): Promise<unknown | null>;
  /** 作成のみ(上書きしない)。既存オブジェクトとの衝突は成功扱いにする実装を想定する。 */
  createObject(name: string, body: string): Promise<void>;
}

/** 所有権喪失(superseded)エラーに載せる、ここまでの消費量 */
export interface PageLoopUsage {
  inputTokens: number;
  outputTokens: number;
  thinkingTokens: number;
  pagesProcessed: number;
}

export interface PageLoopDeps {
  /** 1ページをOCRする。deadlineMsはハード期限(epoch ms)で、checkpoint対象の書類にだけ渡す。 */
  ocrPage(pageIndex: number, deadlineMs: number | undefined): Promise<PageOcrOutput>;
  /** 各ページの前の所有権確認。失われていれば OcrRunSupersededError を投げる。 */
  assertStillOwned(pageNumber: number, usage: PageLoopUsage): Promise<void>;
  now(): number;
  /** 未指定ならcheckpointを使わない */
  store?: CheckpointStore;
  log?: (message: string, fields?: Record<string, unknown>) => void;
}

export interface PageLoopParams {
  docId: string;
  ocrRunId: string;
  totalPages: number;
  expectation: Omit<CheckpointExpectation, 'totalPages'>;
  /** 未指定なら期限判定・yieldを行わない(従来動作) */
  budget?: OcrTickBudget;
}

export interface PageLoopResult {
  pageResults: RawPageOcrResult[];
  totalInputTokens: number;
  totalOutputTokens: number;
  totalThinkingTokens: number;
  /** 最後に使ったOCRのmodelVersion(再開したのみでOCRを呼ばなかった場合はcheckpointの版) */
  pass1ModelVersion: string | null;
  /** 再開時に採用した保存済みページ数(再開しなければ 0) */
  resumedFromPage: number;
  /** このrunで新たにOCRしたページ数 */
  newPages: number;
  /** 完了後に削除してよいcheckpointオブジェクト名(採用・破棄・このrunが保存したもの) */
  checkpointObjectNames: string[];
}

async function mapWithConcurrency<T, R>(
  items: T[],
  limit: number,
  fn: (item: T) => Promise<R>
): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (true) {
      const i = next++;
      if (i >= items.length) return;
      results[i] = await fn(items[i]!);
    }
  });
  await Promise.all(workers);
  return results;
}

async function loadCheckpointEntries(
  store: CheckpointStore,
  docId: string,
  log: (message: string, fields?: Record<string, unknown>) => void
): Promise<CheckpointEntry[]> {
  const names = await store.listObjectNames(checkpointPrefix(docId));
  const entries = await mapWithConcurrency(names, OCR_CHECKPOINT_READ_CONCURRENCY, async (name) => {
    const raw = await store.readObject(name);
    const record = parseCheckpointRecord(raw);
    if (!record) {
      log('checkpoint object skipped (missing or invalid)', { documentId: docId, name });
      return null;
    }
    return { name, record } satisfies CheckpointEntry;
  });
  return entries.filter((e): e is CheckpointEntry => e !== null);
}

export async function runPdfPageLoop(deps: PageLoopDeps, params: PageLoopParams): Promise<PageLoopResult> {
  const { docId, ocrRunId, totalPages, expectation, budget } = params;
  const log = deps.log ?? (() => undefined);
  const store = deps.store;
  const checkpointEnabled =
    !!store && totalPages >= OCR_CHECKPOINT_MIN_PAGES && totalPages <= OCR_CHECKPOINT_MAX_PAGES;
  const fullExpectation: CheckpointExpectation = { ...expectation, totalPages };

  let pageResults: RawPageOcrResult[] = [];
  let totalInputTokens = 0;
  let totalOutputTokens = 0;
  let totalThinkingTokens = 0;
  let pass1ModelVersion: string | null = null;
  let resumedFromPage = 0;
  let newPages = 0;
  const checkpointObjectNames: string[] = [];

  // checkpointから再開位置を決める(list/readの一時障害は握りつぶさず投げる)
  let resumeVersion: string | null = null;
  let resumeVerified = true;
  /** 再開に採用したcheckpointのオブジェクト名。modelVersion不一致で棄却するときに削除する。 */
  let discardableNames: string[] = [];
  if (checkpointEnabled && store) {
    const entries = await loadCheckpointEntries(store, docId, log);
    const selection = selectResumablePages(entries, fullExpectation, deps.now());
    if (selection.pages.length > 0) {
      pageResults = selection.pages.slice();
      resumeVersion = selection.modelVersion;
      pass1ModelVersion = selection.modelVersion;
      resumedFromPage = selection.pages.length;
      checkpointObjectNames.push(...selection.objectNames);
      // 棄却時は、採用した複製だけでなく、同じ版の全オブジェクトを削除対象にする。選ばれなかった
      // 古い複製(別runが同じページを保存したもの)が残ると、次のtickでそれが再び選ばれて棄却される。
      discardableNames = entries
        .filter((e) => e.record.modelVersion === selection.modelVersion)
        .map((e) => e.name);
      totalInputTokens = pageResults.reduce((s, p) => s + p.inputTokens, 0);
      totalOutputTokens = pageResults.reduce((s, p) => s + p.outputTokens, 0);
      // 新しいOCR応答のmodelVersionと照合できるまで、再開分は「未検証」とする
      resumeVerified = false;
      log('ocrResume', { documentId: docId, resumedFromPage, totalPages });
    }
  }

  const usage = (): PageLoopUsage => ({
    inputTokens: totalInputTokens,
    outputTokens: totalOutputTokens,
    thinkingTokens: totalThinkingTokens,
    pagesProcessed: pageResults.length,
  });

  const finalizeBudgetShort = (): boolean =>
    !!budget && budget.hardCutoffMs - deps.now() < OCR_FINALIZE_MIN_MS;

  // 全ページ保存済み(OCR完了・確定待ち): 確定の時間が足りなければ次のtickへ持ち越す
  if (checkpointEnabled && pageResults.length === totalPages && finalizeBudgetShort()) {
    throw new OcrRunYieldError(
      `OCR pages all saved but finalization budget is short for ${docId}; yielding`,
      docId,
      pageResults.length,
      totalPages
    );
  }

  let index = pageResults.length;
  while (index < totalPages) {
    const pageNumber = index + 1;
    await deps.assertStillOwned(pageNumber, usage());

    // 新規ページの着手期限。このrunで1ページ以上前進していなければ、期限を過ぎていても処理する
    if (checkpointEnabled && budget && newPages >= 1 && deps.now() >= budget.startCutoffMs) {
      throw new OcrRunYieldError(
        `OCR time budget reached for ${docId} at page ${pageNumber}/${totalPages}; yielding`,
        docId,
        pageResults.length,
        totalPages
      );
    }

    let result: PageOcrOutput;
    try {
      result = await deps.ocrPage(index, checkpointEnabled ? budget?.hardCutoffMs : undefined);
    } catch (err) {
      // ハード期限切れをyieldに変換するのは、このrunで1ページ以上前進したときだけ。
      // 再開直後(newPages === 0)の期限切れをyieldにすると、retryCountを消費しないまま毎tick
      // 進捗なしでyieldし続ける(無音のlivelock)おそれがある。その場合は一時的エラー(ETIMEDOUT)として
      // そのまま投げ、handleProcessingErrorでretryCountを消費して上限で止める(失敗が見える方を選ぶ)。
      if (err instanceof OcrDeadlineExceededError && checkpointEnabled && newPages >= 1) {
        throw new OcrRunYieldError(
          `OCR call hit the hard deadline for ${docId} at page ${pageNumber}/${totalPages}; yielding`,
          docId,
          pageResults.length,
          totalPages
        );
      }
      throw err;
    }

    // 再開分と新しいOCRのmodelVersionが違えば、互換性の無い結果を混ぜないため破棄してやり直す
    if (!resumeVerified) {
      if (result.modelVersion !== resumeVersion) {
        log('checkpoint discarded: modelVersion mismatch', {
          documentId: docId,
          checkpointVersion: resumeVersion,
          currentVersion: result.modelVersion,
        });
        // 棄却をメモリ上だけで済ませると、次のtickで同じ(長い)旧版の範囲が再び選ばれて棄却され、
        // 新版の進捗が積み上がらない。棄却したオブジェクトは即座に削除して、次のtickへ持ち越す。
        // 削除に失敗しても処理は続行する(失敗はログに残す。有効期限が来れば採用されなくなる)。
        if (store) {
          for (const name of discardableNames) {
            try {
              await store.deleteObject(name);
            } catch (err) {
              log('checkpoint discard cleanup failed', {
                documentId: docId,
                name,
                error: err instanceof Error ? err.message : String(err),
              });
            }
          }
        }
        pageResults = [];
        totalInputTokens = 0;
        totalOutputTokens = 0;
        totalThinkingTokens = 0;
        resumedFromPage = 0;
        resumeVerified = true;
        index = 0;
        continue;
      }
      resumeVerified = true;
    }

    pass1ModelVersion = result.modelVersion;
    const pageResult = buildPageResult(result, pageNumber, `Page ${pageNumber}/${totalPages}`);

    if (checkpointEnabled && store) {
      // 保存の直前にも所有権を再確認する。書類が削除された・別runに移った後に、中断前のrunが
      // ページを保存して(OCR本文を含む)孤児を作る窓を、1ページ分の遅れまで狭める。
      await deps.assertStillOwned(pageNumber, usage());
      const record: CheckpointPageRecord = {
        version: 1,
        pageNumber,
        ...fullExpectation,
        modelVersion: result.modelVersion,
        page: pageResult,
        savedAt: deps.now(),
      };
      const name = checkpointObjectName(docId, ocrRunId, pageNumber);
      // 保存失敗は握りつぶさず元のエラーをそのまま投げる(このページは結果配列に入れない)
      await store.createObject(name, JSON.stringify(record));
      checkpointObjectNames.push(name);
    }

    pageResults.push(pageResult);
    totalInputTokens += result.inputTokens;
    totalOutputTokens += result.outputTokens;
    totalThinkingTokens += result.thinkingTokens;
    newPages++;
    index++;
  }

  // 最後のページをOCRした直後に確定の時間が足りない場合も、保存済みの状態で次のtickへ持ち越す
  if (checkpointEnabled && newPages >= 1 && finalizeBudgetShort()) {
    throw new OcrRunYieldError(
      `OCR pages all saved but finalization budget is short for ${docId}; yielding`,
      docId,
      pageResults.length,
      totalPages
    );
  }

  return {
    pageResults,
    totalInputTokens,
    totalOutputTokens,
    totalThinkingTokens,
    pass1ModelVersion,
    resumedFromPage,
    newPages,
    checkpointObjectNames,
  };
}
