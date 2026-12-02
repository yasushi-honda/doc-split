/**
 * OCR 処理関連の定数。
 *
 * side-effect-free モジュール。test 側から `admin.firestore()` の top-level
 * 実行を避けて import できるよう、定数のみをここに集約する (#196)。
 */

/** リトライ上限: handleProcessingError / rescueStuckProcessingDocs の両方で参照 */
export const MAX_RETRY_COUNT = 5;

/**
 * rescue 時の retryAfter 待機時間 (ms): stuck = 高負荷/quota 相当と見做し
 * handleProcessingError の quota 値と同じ 3 分 (#196)。
 */
export const STUCK_RESCUE_RETRY_AFTER_MS = 3 * 60 * 1000;

/**
 * processOCR (functions/src/ocr/processOCR.ts) の onSchedule timeoutSeconds。
 * ADR-0023参照。900秒(15分)。gen2のscheduled functionは最大1800秒まで設定可能だが、
 * 1800秒を採ると STUCK_PROCESSING_THRESHOLD_MS 等の派生値が線形に伸び、スタック検知・
 * error確定までの総時間・ADR-0019メンテナンスゲートのドレイン待機がいずれも
 * 許容しがたいほど長くなるため中間値を採用した。
 */
export const PROCESS_OCR_TIMEOUT_SECONDS = 900;

/**
 * STUCK_PROCESSING_THRESHOLD_MS の安全マージン (ms): cold start・claim遅延・clock skew・
 * rescue scan cadence(1分)を吸収する。5分。
 */
export const STUCK_PROCESSING_MARGIN_MS = 5 * 60 * 1000;

/**
 * processingスタック救済の閾値 (ms): この時間を超えて processing 状態の
 * ドキュメントを rescue 対象とする。
 *
 * 【不変条件】必ず `PROCESS_OCR_TIMEOUT_SECONDS * 1000` より大きくなければならない。
 * tryStartProcessing が status:'processing' 書込み時に updatedAt を設定した後、処理中は
 * 一切ハートビート更新されない (次に updatedAt が動くのは完了 transaction 時)。そのため
 * この閾値が timeoutSeconds 以下だと、Cloud Functions 側でまだ正当に実行中の run を
 * rescueStuckProcessingDocs が誤って pending に戻してしまい、その run が最終
 * transaction の evaluateOcrRunOwnership で OcrRunSupersededError となって
 * 数百秒分の Gemini 呼出しコストが丸ごと破棄される (rescue 側は retryCount も +1 済み)。
 * `processOCREndpointContract.test.ts` がこの不変条件を契約テストとして固定している。
 */
export const STUCK_PROCESSING_THRESHOLD_MS =
  PROCESS_OCR_TIMEOUT_SECONDS * 1000 + STUCK_PROCESSING_MARGIN_MS;

/**
 * rescue の pending 分岐で書き込む lastErrorMessage。
 * ErrorsPage の UI 表示と Cloud Logging 検索で参照される文字列契約。
 * `as const` で literal 型を保持し、consumer が assert できるようにする。
 */
export const STUCK_RESCUE_PENDING_MESSAGE = 'Processing timed out, retrying' as const;

/**
 * rescue の error 分岐 lastErrorMessage prefix。
 * 実際の値は `${STUCK_RESCUE_FATAL_MESSAGE_PREFIX} (N/M)` の形式で書き込む。
 * 運用監視 (ErrorsPage フィルタ / Cloud Logging alert) がこの substring を参照するため、
 * 変更すると外部監視が壊れる。test で `.include()` lock-in してドリフトを検知する。
 */
export const STUCK_RESCUE_FATAL_MESSAGE_PREFIX = 'Processing timed out, max retries exceeded' as const;

/**
 * 429/RESOURCE_EXHAUSTED 専用リトライ上限。
 *
 * 既存 MAX_RETRY_COUNT (5) は他 transient (network/timeout 等) に使用継続。
 * 429 系のみ別カウンタで Vertex AI quota 長期枯渇 (数十分〜数時間) を吸収する。
 * 2026-06-11 kanameone で 39 分間 quota 枯渇 → 21 件 error 確定の事象を予防。
 */
export const MAX_RETRY_COUNT_429 = 8;

/**
 * 429 系 retry delay 配列 (ms)。index = retry attempt - 1。
 *
 * 合計 horizon 約 3.5 時間 (39 分 quota 枯渇に対し十分なマージン)。
 * 初回 1 min は軽微 rate spike からの早期復帰用。
 */
export const RETRY_DELAYS_429_MS = [
  1 * 60 * 1000, //   1 min
  3 * 60 * 1000, //   3 min
  6 * 60 * 1000, //   6 min
  12 * 60 * 1000, //  12 min
  24 * 60 * 1000, //  24 min
  48 * 60 * 1000, //  48 min
  60 * 60 * 1000, //  60 min
  60 * 60 * 1000, //  60 min
] as const;

/**
 * 429 系 retry delay の jitter factor (±20%)。
 *
 * 複数 doc が同時に 429 を踏んだ際の thundering herd (一斉再 retry で再衝突) を防止。
 */
export const RETRY_JITTER_FACTOR = 0.2;

/**
 * error 状態を rescue 対象とする最低経過時間 (ms)。
 *
 * 1 時間未満の error は handleProcessingError 直後の可能性があり、
 * 429 retry policy で粘っている最中と誤認しないよう猶予を持たせる。
 */
export const ERROR_RESCUE_THRESHOLD_MS = 60 * 60 * 1000;

/**
 * error rescue 試行回数上限 (永続ループ防止)。
 *
 * 3 回 rescue しても回復しない doc は構造的問題ありとみなし手動介入。
 * 既存フィールド名衝突回避のため `errorRescueCount` を新規導入 (未定義は 0 扱い)。
 */
export const MAX_ERROR_RESCUE_COUNT = 3;

/**
 * error rescue scan の最小実行間隔 (ms)。
 *
 * 既存 processOCR (1 min cadence) 内で 1 時間に 1 回だけ scan 実行。
 * `meta/ocrRescueState` doc の lastErrorRescueAt で制御。
 */
export const ERROR_RESCUE_SCAN_INTERVAL_MS = 60 * 60 * 1000;

/**
 * error rescue 後の retryAfter 待機時間 (ms)。
 *
 * rescue 直後の再 429 を回避するため pending 戻し時に retryAfter=now+10min を設定。
 */
export const ERROR_RESCUE_RETRY_AFTER_MS = 10 * 60 * 1000;

/**
 * error rescue 状態管理 doc path (Firestore)。
 *
 * lastErrorRescueAt timestamp を保持。1 時間 interval 制御に使用。
 */
export const RESCUE_STATE_DOC_PATH = 'meta/ocrRescueState' as const;

/**
 * 長尺PDFの複数tick分割実行(ADR-0033)。processOCRのtick(900秒)に収まらない書類を、
 * ページ単位の途中保存(checkpoint)と時間予算による自主中断(yield)で複数tickにまたいで完了させる。
 *
 * 新規ページの着手期限: tick終了時刻のこの時間前。PaddleOCRの1ページは実測11〜35秒
 * (2026-12-02 kanameone 57ページ書類)だが、認証取得・保存・状態更新の余裕を見込む。
 */
export const OCR_YIELD_RESERVE_MS = 300_000;

/**
 * 外部呼出し(PaddleOCR試行・バックオフ)のハード期限: tick終了時刻のこの時間前。
 * yield時のFirestore状態更新に使う時間を確保する。
 */
export const OCR_HARD_CUTOFF_MARGIN_MS = 60_000;

/**
 * 書類をclaimする最低残り時間。これ未満ならclaimせずtickを終える。
 * claim後のPDFダウンロード・checkpoint読込の後でも、最低1ページは処理できる余裕。
 */
export const OCR_CLAIM_MIN_BUDGET_MS = 360_000;

/** 全ページ保存済み(OCR完了・確定待ち)の確定処理(マスター読込→結果保存→Firestore確定)に必要な残り時間の目安。 */
export const OCR_FINALIZE_MIN_MS = 90_000;

/** checkpointを再開に使える最大経過時間(採用範囲で最も新しい保存時刻から)。 */
export const OCR_CHECKPOINT_MAX_AGE_MS = 3 * 60 * 60 * 1000;

/** checkpoint対象のページ数の範囲。短い書類は1tickで終わるためStorage書込みを省く。上限超は従来動作。 */
export const OCR_CHECKPOINT_MIN_PAGES = 8;
export const OCR_CHECKPOINT_MAX_PAGES = 500;

/** checkpoint読込の並列数。 */
export const OCR_CHECKPOINT_READ_CONCURRENCY = 8;

/** PaddleOCR 1回の試行に最低限必要な残り時間。これ未満なら試行せずyieldへ倒す(1ページの実測は11〜35秒)。 */
export const OCR_MIN_ATTEMPT_MS = 20_000;
