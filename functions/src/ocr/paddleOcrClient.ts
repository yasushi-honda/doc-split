/**
 * PaddleOCR Cloud Runサービス(ADR-0025、`services/paddle-ocr/`)のHTTPクライアント。
 *
 * `buildPageResult.ts`と同じ規約: firebase-adminをimportしない純粋モジュールとし、
 * 単体テストから直接importしてもadmin初期化エラーが発生しないようにする。
 *
 * 認証はIDトークン(APIキー不使用)。Cloud Functions v2の実行環境では
 * google-auth-libraryがメタデータサーバー経由で自動的に資格情報を解決する
 * (`docs/context/gcp-migration-scope.md`のWorkload Identity方針と整合)。
 * `audience`はCloud RunサービスのベースURL(パス無し・末尾スラッシュ無し)。
 */

import { GoogleAuth } from 'google-auth-library';
import { withRetry, RETRY_CONFIGS, type RetryConfig } from '../utils/retry';
import { PADDLE_OCR_CONFIG } from '../utils/config';
import { OcrDeadlineExceededError } from './ocrCheckpoint';
import { OCR_MIN_ATTEMPT_MS } from './constants';

/** 旧Gemini経路と同一shape(inputTokens/outputTokens/thinkingTokens、永続化されるpageResultsの形)を維持しつつ、
 * プロバイダ来歴(engine/modelVersion)と処理時間(processingMs)を追加で保持する。
 * これを捨てるとPaddle移行後は監査上Geminiと誤記録され、実コストも不可視になるため
 * 呼出元(ocrProcessor.ts)がocrExtraction.version相当のフィールドへ転記する。
 */
export interface PaddleOcrResult {
  text: string;
  /** PaddleOCRはLLMではないため常に0(呼出元のコスト集計との型互換のため同一shapeを維持)。 */
  inputTokens: number;
  outputTokens: number;
  thinkingTokens: number;
  engine: string;
  modelVersion: string;
  processingMs: number;
}

interface PaddleOcrErrorPayload {
  error?: { code?: string; message?: string };
}

/** テスト時にHTTPクライアント/認証/設定をinjectできるようにする依存注入口。 */
export interface PaddleOcrDeps {
  fetchImpl?: typeof fetch;
  getAuthHeaders?: (audience: string) => Promise<Record<string, string>>;
  config?: { serviceUrl: string; requestTimeoutMs: number };
  /** テスト時にRETRY_CONFIGS.paddleOcrの実待機(backoff)を回避するためのinject口。 */
  retryConfig?: RetryConfig;
  /**
   * ハード期限(epoch ms)。指定時は各試行のタイムアウトを `min(requestTimeoutMs, 残り時間)` に制限し、
   * 残り時間が最低試行時間(minAttemptMs)未満なら試行せず OcrDeadlineExceededError で打ち切る
   * (長尺PDFの複数tick分割実行、ADR-0033)。未指定なら従来どおり。
   */
  deadlineMs?: number;
  /** 期限判定に使う最低試行時間(既定 OCR_MIN_ATTEMPT_MS)。テストで短縮するための注入口。 */
  minAttemptMs?: number;
}

/** promiseが期限(ms)内に完了しなければ DeadlineAbort で打ち切る。元のpromiseの後続のrejectは無害化する。 */
function raceWithDeadline<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new DeadlineAbort(`PaddleOCR authentication exceeded the hard deadline`)), Math.max(0, ms));
  });
  promise.catch(() => undefined);
  return Promise.race([promise, timeout]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

/** 期限による打切りをwithRetryに再試行させないための内部マーカー(codeを持たず非一時的エラーとして扱われる)。 */
class DeadlineAbort extends Error {}

let cachedAuth: GoogleAuth | undefined;
function getDefaultAuth(): GoogleAuth {
  if (!cachedAuth) cachedAuth = new GoogleAuth();
  return cachedAuth;
}

async function getDefaultAuthHeaders(audience: string): Promise<Record<string, string>> {
  const client = await getDefaultAuth().getIdTokenClient(audience);
  return (await client.getRequestHeaders()) as Record<string, string>;
}

/**
 * PaddleOCR Cloud Runサービスの`POST /ocr`へリクエストし、OCR結果を返す。
 *
 * `PADDLE_OCR_CONFIG.serviceUrl`が空の場合、Geminiへのサイレントフォールバックはせず
 * fail-loudする(設定不備でコスト削減効果が無言で無効化されるのを防ぐ)。
 *
 * リトライ判定は既存の`isTransientError`(status 429/500/502/503/504のみ対象)を
 * そのまま利用する。403(IAM不備、`roles/run.invoker`未付与)・400/413/415/422
 * (入力不正・サイズ超過・PaddleOCR側の入力データ問題、`services/paddle-ocr/README.md`
 * のエラーコード表参照)はTRANSIENT_STATUS_CODESに含まれないため自動的に非リトライ
 * (即座にfail-loud)になる。
 */
export async function ocrWithPaddle(
  buffer: Buffer,
  mimeType: string,
  pageNumber?: number,
  deps: PaddleOcrDeps = {}
): Promise<PaddleOcrResult> {
  const { serviceUrl, requestTimeoutMs } = deps.config ?? PADDLE_OCR_CONFIG;
  if (!serviceUrl) {
    throw new Error(
      'OCR_PROVIDER=paddle ですが PADDLE_OCR_URL が未設定です。Geminiへの暗黙のフォールバックはしません(設定不備を隠蔽しないため)。'
    );
  }

  const audience = serviceUrl.replace(/\/+$/, '');
  const endpoint = `${audience}/ocr`;
  const fetchImpl = deps.fetchImpl ?? fetch;
  const getAuthHeaders = deps.getAuthHeaders ?? getDefaultAuthHeaders;

  const { deadlineMs } = deps;
  const minAttemptMs = deps.minAttemptMs ?? OCR_MIN_ATTEMPT_MS;

  try {
    return await withRetry(async () => {
      // ハード期限: 残り時間が最低試行時間未満なら、試行(認証取得を含む)を始めずに打ち切る
      if (deadlineMs !== undefined) {
        const remainingMs = deadlineMs - Date.now();
        if (remainingMs < minAttemptMs) {
          throw new DeadlineAbort(`PaddleOCR deadline reached before attempt (remaining ${Math.max(0, remainingMs)}ms)`);
        }
      }

      // 認証(IDトークン取得)もハード期限に含める: 遅れた場合に、期限後にリクエストを始めたり、
      // yield時の状態更新のために確保した時間に食い込んだりしないようにする。
      const authHeaders =
        deadlineMs !== undefined
          ? await raceWithDeadline(getAuthHeaders(audience), deadlineMs - Date.now())
          : await getAuthHeaders(audience);

      // 認証の後に、残り時間で各試行のタイムアウトを決める
      let attemptTimeoutMs = requestTimeoutMs;
      if (deadlineMs !== undefined) {
        const remainingMs = deadlineMs - Date.now();
        if (remainingMs < minAttemptMs) {
          throw new DeadlineAbort(`PaddleOCR deadline reached after authentication (remaining ${Math.max(0, remainingMs)}ms)`);
        }
        attemptTimeoutMs = Math.min(requestTimeoutMs, remainingMs);
      }

      /** AbortSignal.timeout()由来の中断(DOMException name==='TimeoutError')を分類して投げ直す。 */
      const rethrowTimeout = (err: unknown): never => {
        // AbortSignal.timeout()由来の中断はDOMException(name==='TimeoutError')として
        // 投げられる(Node 20実測確認済み)。isTransientError()のTRANSIENT_ERROR_CODES
        // ('ETIMEDOUT'含む)に載せるため変換する。
        if (err instanceof Error && err.name === 'TimeoutError') {
          // 期限で短縮されたタイムアウトが原因なら、通常のタイムアウトではなく期限切れとして扱う。
          // 最終試行では次の試行で期限判定されないため、ここで変換しないと一時的エラーとして
          // retryCountを消費してしまう(保存済みの進捗がある場合はyieldに変換できる)。
          if (deadlineMs !== undefined && attemptTimeoutMs < requestTimeoutMs) {
            throw new DeadlineAbort(
              `PaddleOCR attempt hit the hard deadline after ${attemptTimeoutMs}ms (page ${pageNumber ?? 1})`
            );
          }
          const timeoutError = new Error(
            `PaddleOCR request timed out after ${attemptTimeoutMs}ms (page ${pageNumber ?? 1})`
          ) as Error & { code: string };
          timeoutError.code = 'ETIMEDOUT';
          throw timeoutError;
        }
        throw err;
      };

      // ヘッダ受信後のレスポンス本文の読み取り中にも、同じシグナルが発火しうる
      // (その場合はfetchのcatchの外で拒否されるため、ここでも同じ分類を適用する)
      const signal = AbortSignal.timeout(attemptTimeoutMs);
      let response: Response;
      try {
        response = await fetchImpl(endpoint, {
          method: 'POST',
          headers: { ...authHeaders, 'Content-Type': mimeType },
          body: buffer,
          signal,
        });
      } catch (err) {
        return rethrowTimeout(err);
      }

      if (!response.ok) {
        const payload: PaddleOcrErrorPayload = await response.json().catch((err: unknown) => {
          if (err instanceof Error && err.name === 'TimeoutError') return rethrowTimeout(err);
          return {};
        });
        const message = [
          `PaddleOCR request failed: ${response.status}`,
          payload.error?.code,
          payload.error?.message,
        ]
          .filter(Boolean)
          .join(' ');
        const httpError = new Error(message) as Error & { status: number };
        httpError.status = response.status;
        throw httpError;
      }

      let json: { text: string; engine: string; modelVersion: string; processingMs: number };
      try {
        json = (await response.json()) as typeof json;
      } catch (err) {
        return rethrowTimeout(err);
      }

      return {
        text: json.text,
        inputTokens: 0,
        outputTokens: 0,
        thinkingTokens: 0,
        engine: json.engine,
        modelVersion: json.modelVersion,
        processingMs: json.processingMs,
      };
    }, deps.retryConfig ?? RETRY_CONFIGS.paddleOcr);
  } catch (err) {
    if (err instanceof DeadlineAbort) {
      // retry の外側で変換する(一時的エラー扱いのまま、withRetryには再試行させない)
      throw new OcrDeadlineExceededError(`${err.message} (page ${pageNumber ?? 1})`);
    }
    throw err;
  }
}
