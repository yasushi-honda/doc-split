/**
 * 長尺PDFのOCR途中保存(checkpoint)の純粋ロジック (ADR-0033)
 *
 * processOCRのtick(900秒)に収まらない書類を、ページ単位の途中保存と時間予算による自主中断
 * (yield)で複数tickにまたいで完了させるための、副作用の無い部分を集約する。
 * firebase-adminをimportせず、単体テストから直接importできる(buildPageResult.tsと同じ規約)。
 *
 * 保存形式: `ocr-checkpoints/{docId}/{ocrRunId}/p{N}.json` に1ページ1オブジェクト。
 * run単位・ページ単位で別オブジェクトにすることで、旧runの遅延書込みが新runの進捗を
 * 上書きして後退させる競合を構造的に避ける(各オブジェクトは作成後に更新されない)。
 */

import type { RawPageOcrResult } from './buildPageResult';
import {
  OCR_CHECKPOINT_MAX_AGE_MS,
  OCR_CHECKPOINT_READ_CONCURRENCY,
  OCR_CLAIM_MIN_BUDGET_MS,
  OCR_HARD_CUTOFF_MARGIN_MS,
  OCR_YIELD_RESERVE_MS,
  PROCESS_OCR_TIMEOUT_SECONDS,
} from './constants';

/** 1ページ分のcheckpointレコード(Storageに保存するJSON) */
export interface CheckpointPageRecord {
  version: 1;
  pageNumber: number;
  fileUrl: string;
  mimeType: string;
  /** 入力PDFのCloud Storage generation。同じURLの上書きで別内容になった場合の再利用を防ぐ。 */
  inputGeneration: string;
  totalPages: number;
  /** PaddleOCRのmodelVersion。版が違うページを混ぜない(ocrExtraction.versionを偽らない、ADR-0029)。 */
  modelVersion: string;
  page: RawPageOcrResult;
  /** 保存時刻(epoch ms) */
  savedAt: number;
}

/** 再開に使うcheckpointが満たすべき入力条件 */
export interface CheckpointExpectation {
  fileUrl: string;
  mimeType: string;
  inputGeneration: string;
  totalPages: number;
}

export function checkpointPrefix(docId: string): string {
  return `ocr-checkpoints/${docId}/`;
}

export function checkpointObjectName(docId: string, ocrRunId: string, pageNumber: number): string {
  return `${checkpointPrefix(docId)}${ocrRunId}/p${pageNumber}.json`;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function isFiniteNumber(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v);
}

function isPositiveInteger(v: unknown): v is number {
  return typeof v === 'number' && Number.isInteger(v) && v >= 1;
}

/**
 * Storageから読んだJSON(unknown)をcheckpointレコードとして検証する。不正なら null。
 * ページ本文は string であることのみ要求する(空文字=空白ページは有効)。
 */
export function parseCheckpointRecord(raw: unknown): CheckpointPageRecord | null {
  if (!isPlainObject(raw)) return null;
  if (raw.version !== 1) return null;
  if (!isPositiveInteger(raw.pageNumber)) return null;
  if (!isPositiveInteger(raw.totalPages)) return null;
  if (typeof raw.fileUrl !== 'string' || typeof raw.mimeType !== 'string') return null;
  if (typeof raw.inputGeneration !== 'string' || typeof raw.modelVersion !== 'string') return null;
  if (!isFiniteNumber(raw.savedAt)) return null;

  const page = raw.page;
  if (!isPlainObject(page)) return null;
  if (typeof page.text !== 'string') return null;
  if (page.pageNumber !== raw.pageNumber) return null;
  if (!isFiniteNumber(page.inputTokens) || !isFiniteNumber(page.outputTokens)) return null;
  if (typeof page.truncated !== 'boolean') return null;
  if (page.truncated === true && !isFiniteNumber(page.originalLength)) return null;

  return raw as unknown as CheckpointPageRecord;
}

/** checkpointオブジェクトのlist/delete操作の注入口(書類削除時の後始末・棄却時の削除で共用) */
export interface CheckpointDeleter {
  listObjectNames(prefix: string): Promise<string[]>;
  deleteObject(objectName: string): Promise<void>;
}

/**
 * 書類のcheckpointを全て削除する(書類削除時の後始末)。checkpointはOCR本文を含むため、書類が
 * 消えた後に残さない。1件の削除失敗で残りを止めず、成功/失敗の件数を返す。
 * 失敗した分は、呼出元が警告として記録する(書類削除自体は失敗させない)。
 */
export interface CheckpointDeleteResult {
  deleted: number;
  failed: number;
  /** 削除に失敗したオブジェクト名(先頭5件まで)。OCR本文を含むオブジェクトが残った原因を追えるようにする。 */
  failedNames: string[];
  /** 最初に失敗したときのエラーメッセージ */
  firstError: string | undefined;
}

export async function deleteAllCheckpointsForDocument(
  deleter: CheckpointDeleter,
  docId: string
): Promise<CheckpointDeleteResult> {
  const names = await deleter.listObjectNames(checkpointPrefix(docId));
  let deleted = 0;
  let failed = 0;
  const failedNames: string[] = [];
  let firstError: string | undefined;
  // 並列数を制限して削除する(最大500件を逐次に削除するとcallableのtimeoutに近づくため)
  let next = 0;
  const workers = Array.from({ length: Math.min(OCR_CHECKPOINT_READ_CONCURRENCY, names.length) }, async () => {
    while (true) {
      const i = next++;
      if (i >= names.length) return;
      try {
        await deleter.deleteObject(names[i]!);
        deleted++;
      } catch (err) {
        failed++;
        if (failedNames.length < 5) failedNames.push(names[i]!);
        if (firstError === undefined) firstError = err instanceof Error ? err.message : String(err);
      }
    }
  });
  await Promise.all(workers);
  return { deleted, failed, failedNames, firstError };
}

/**
 * 書類削除時のcheckpoint後始末(best-effort)。例外は投げず、失敗は警告メッセージの配列で返す
 * (書類削除自体は失敗させない)。呼出元(deleteDocument)が警告としてクライアントに返し、ログにも残す。
 */
export async function cleanupCheckpointsBestEffort(
  deleter: CheckpointDeleter,
  docId: string
): Promise<string[]> {
  try {
    const result = await deleteAllCheckpointsForDocument(deleter, docId);
    if (result.failed > 0) {
      return [
        `OCR checkpoint deletion failed for ${result.failed} object(s): ${result.firstError ?? 'unknown error'} (e.g. ${result.failedNames.join(', ')})`,
      ];
    }
    return [];
  } catch (err) {
    return [`OCR checkpoint deletion failed: ${err instanceof Error ? err.message : String(err)}`];
  }
}

export interface CheckpointEntry {
  name: string;
  record: CheckpointPageRecord;
}

export interface ResumeSelection {
  /** 1ページ目から連続して揃ったページ(ページ番号順) */
  pages: RawPageOcrResult[];
  /** 採用したページのmodelVersion(採用無しなら null) */
  modelVersion: string | null;
  /** 採用したページのオブジェクト名(完了後の削除対象) */
  objectNames: string[];
}

const EMPTY_SELECTION: ResumeSelection = { pages: [], modelVersion: null, objectNames: [] };

/**
 * 再開に使うページを選ぶ。
 *
 * - 入力条件(fileUrl/mimeType/inputGeneration/totalPages)が一致するレコードだけを対象にする
 * - modelVersionごとにグループ化し、1ページ目から連続して揃う範囲が最長のグループを採用する
 *   (同点なら範囲内で最も新しい保存時刻のグループ)。旧版の孤児が1件あっても、新版の有効な
 *   進捗を捨てない
 * - 同じページの候補が複数(run違い)あれば、保存時刻が最新のものを使う
 * - 有効期間は進捗全体で判定する: 採用範囲で最も新しい保存時刻が OCR_CHECKPOINT_MAX_AGE_MS
 *   以内なら有効。途中のページが古くても先頭が失効して1ページ目に戻ることはない
 */
export function selectResumablePages(
  entries: CheckpointEntry[],
  expected: CheckpointExpectation,
  nowMs: number
): ResumeSelection {
  const byVersion = new Map<string, Map<number, CheckpointEntry>>();
  for (const entry of entries) {
    const r = entry.record;
    if (
      r.fileUrl !== expected.fileUrl ||
      r.mimeType !== expected.mimeType ||
      r.inputGeneration !== expected.inputGeneration ||
      r.totalPages !== expected.totalPages ||
      r.pageNumber > expected.totalPages
    ) {
      continue;
    }
    let pages = byVersion.get(r.modelVersion);
    if (!pages) {
      pages = new Map();
      byVersion.set(r.modelVersion, pages);
    }
    const existing = pages.get(r.pageNumber);
    if (!existing || r.savedAt > existing.record.savedAt) {
      pages.set(r.pageNumber, entry);
    }
  }

  let best: { version: string; chosen: CheckpointEntry[]; newestSavedAt: number } | null = null;
  for (const [version, pages] of byVersion) {
    const chosen: CheckpointEntry[] = [];
    for (let n = 1; n <= expected.totalPages; n++) {
      const e = pages.get(n);
      if (!e) break;
      chosen.push(e);
    }
    if (chosen.length === 0) continue;
    const newestSavedAt = Math.max(...chosen.map((e) => e.record.savedAt));
    if (nowMs - newestSavedAt > OCR_CHECKPOINT_MAX_AGE_MS) continue;
    if (
      !best ||
      chosen.length > best.chosen.length ||
      (chosen.length === best.chosen.length && newestSavedAt > best.newestSavedAt)
    ) {
      best = { version, chosen, newestSavedAt };
    }
  }

  if (!best) return EMPTY_SELECTION;
  return {
    pages: best.chosen.map((e) => e.record.page),
    modelVersion: best.version,
    objectNames: best.chosen.map((e) => e.name),
  };
}

/** processOCRの1tickの時間予算(すべて epoch ms) */
export interface OcrTickBudget {
  /** tick終了時刻: Cloud Runのrequest timeoutに達する時刻 */
  tickEndMs: number;
  /** 新規ページに着手してよい最終時刻 */
  startCutoffMs: number;
  /** 外部呼出し(PaddleOCR試行・バックオフ)を打ち切る時刻 */
  hardCutoffMs: number;
}

/**
 * tick開始時の時間予算を計算する。
 *
 * request timeoutはリクエスト受付から数えるため、scheduleTime(Schedulerの予定時刻。
 * 再試行でも元の値を保持する)とhandler開始時刻の早い方を基準にし、保守的に見積もる。
 * scheduleTimeが未定義・不正ならhandler開始時刻を使う。
 */
export function computeTickBudget(scheduleTimeIso: string | undefined, handlerStartMs: number): OcrTickBudget {
  const parsed = scheduleTimeIso ? Date.parse(scheduleTimeIso) : NaN;
  const baseMs = Number.isFinite(parsed) ? Math.min(parsed, handlerStartMs) : handlerStartMs;
  const tickEndMs = baseMs + PROCESS_OCR_TIMEOUT_SECONDS * 1000;
  return {
    tickEndMs,
    startCutoffMs: tickEndMs - OCR_YIELD_RESERVE_MS,
    hardCutoffMs: tickEndMs - OCR_HARD_CUTOFF_MARGIN_MS,
  };
}

/** 書類をclaimするだけの残り時間があるか */
export function canClaimWithBudget(budget: OcrTickBudget, nowMs: number): boolean {
  return budget.tickEndMs - nowMs >= OCR_CLAIM_MIN_BUDGET_MS;
}

/**
 * 時間予算の都合でOCRを自主中断(yield)することを表すマーカーエラー。
 * OcrRunSupersededError(ocrRunGuard.ts)と同じ instanceof 判定パターン: 呼出元(processOCR.ts)は
 * このエラーを「正常な中断」として扱い、retryCountを消費せず status:'error' 化もしない。
 */
export class OcrRunYieldError extends Error {
  constructor(
    message: string,
    public readonly docId: string,
    public readonly pagesSaved: number,
    public readonly totalPages: number
  ) {
    super(message);
    this.name = 'OcrRunYieldError';
  }
}

/**
 * PaddleOCR呼出しがハード期限に達して打ち切られたことを表すエラー。
 * handleProcessingErrorで一時的エラー(isTransientError)として分類されるよう code='ETIMEDOUT' を持つ。
 * 保存済みの位置が正しければページループ側がyieldに変換する。
 */
export class OcrDeadlineExceededError extends Error {
  public readonly code = 'ETIMEDOUT';
  constructor(message: string) {
    super(message);
    this.name = 'OcrDeadlineExceededError';
  }
}
