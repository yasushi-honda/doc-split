/**
 * DocSplit 共通型定義
 * Firestoreスキーマに基づく型定義
 */

import { Timestamp } from 'firebase/firestore';

// ============================================
// ドキュメント（書類管理）
// ============================================

export type DocumentStatus = 'pending' | 'processing' | 'processed' | 'error' | 'split';

/**
 * Google Drive エクスポート状態 (ADR-0022, Phase 1)。
 * outboxパターン: (フィールド不在) → exporting → exported、失敗時は error（リトライで exporting に戻す）。
 * クレームは `driveExportRunId` による所有権トークンで保護され、並行実行時に古い実行の
 * 書戻しが新しい実行の状態を上書きしないようにする。
 */
export type DriveExportStatus = 'exporting' | 'exported' | 'error';

/**
 * `driveExportError`(人間可読メッセージ)とは別の機械可読なエラー分類(Issue #871計画書§7・
 * Issue #881)。'transient'(時間経過で自然に解消しうる)/'permanent'(人手介入が必要)。
 * `functions/src/drive/executeDriveExport.ts`の`classifyDriveExportErrorKind()`が判定し、
 * `functions/src/drive/driveExportScheduled.ts`が再試行閾値の短縮判定に使う。
 *
 * (type-design-analyzerレビュー指摘対応: `DriveExportStatus`と同じくfunctions側から
 * importして再利用する。以前は`executeDriveExport.ts`側にローカル定義し値集合を
 * ここへ文字列リテラルとして独立複製していたが、同一ファイル内で`DriveExportStatus`は
 * 逆方向(shared→functions importして再利用)なのに本型だけ非対称な解決策になっており、
 * 将来どちらかだけ値集合が変更された場合にコンパイラが検知できずドリフトするリスクが
 * あったため統一した)
 */
export type DriveExportErrorKind = 'transient' | 'permanent';

/** ドキュメントのソースタイプ */
export type SourceType = 'gmail' | 'upload';

/**
 * Summary フィールド (Issue #215)
 *
 * discriminated union で「truncated=true ⟹ originalLength 必須」を型レベル保証。
 * illegal state (truncated=true だが originalLength 欠落) を代入不可能にする。
 *
 * - 判別タグ: `truncated: boolean` (TypeScript の narrowing で分岐判定)
 * - truncated=false: `{ text, truncated }` のみ (originalLength は型に存在しない)
 * - truncated=true: `{ text, truncated, originalLength }` (originalLength 必須)
 *
 * 旧フラット形式 (summary/summaryTruncated/summaryOriginalLength) の既存 Firestore ドキュメントは
 * FE firestoreToDocument 側で後方互換読込 (フラット→ネスト変換) する。書込は常に本型。
 */
export type SummaryField =
  | { text: string; truncated: false }
  | { text: string; truncated: true; originalLength: number };

/**
 * `summaryState`の値集合 (ADR-0027 PR4)。`pending`=自動生成待ち(キュー投入済み)、
 * `processing`=claim済み(バッチまたは手動実行が処理中)、`done`=生成成功、
 * `error`=生成失敗(手動での再試行を促す)、`skipped`=OCR結果が短すぎる等の理由で
 * 自動生成の対象外(フィールド不在との違いは「一度評価してskippedと判定した」こと)。
 */
export type SummaryState = 'pending' | 'processing' | 'done' | 'error' | 'skipped';

/**
 * `summaryError`の機械可読な分類。UIの表示メッセージはこの値から選ぶ(`summaryError`
 * 本文はログ・診断用でPIIを含めない)。`fabrication_suspected`は固有名詞捏造スキャナ
 * (`shared/summaryFabricationScan.ts`)が検出した場合の専用値で、要約は保存しない。
 */
export type SummaryErrorKind = 'quota' | 'transient' | 'blocked' | 'unknown' | 'fabrication_suspected';

/** 要約を実際に生成したプロバイダ(ADR-0027)。`summaryProvider`フィールドの値集合。 */
export type SummaryProvider = 'sarashina' | 'gemini';

export interface Document {
  id: string;
  processedAt: Timestamp;
  fileId: string;
  fileName: string;
  displayFileName?: string;
  mimeType: string;
  /**
   * @deprecated ADR-0018 (Issue #547) Phase D: 読込は `documents/{id}/detail/main`
   * (`fetchDocumentDetail`/`resolveDetailFields`、`frontend/src/hooks/useDocuments.ts`)
   * に切替済み。Phase E (dual-write停止 + 削除実行) により、本フィールドは新規docの
   * 本体には書き込まれず undefined になる(review指摘反映: 以前は「Phase E後は常に
   * 空文字列になる」としていたが、実際に本体へ書込み自体が行われないためundefinedが
   * 正しい実態)。新規コードはこのフィールドを直接参照せず、必ず `resolveDetailFields()`
   * 経由で取得すること。
   */
  ocrResult?: string;
  ocrResultUrl?: string; // 長い場合はCloud Storage参照
  /**
   * OCR結果の軽量抜粋 (ADR-0018 Phase B、Issue #547)。
   * `ocrProcessor.ts` のメインtransaction内で算出・書込。`ocrResultUrl` セット時
   * (Storage offload済み) は既存のplaceholder文言をそのまま格納する。
   * Phase D以降、一覧系UI(`useProcessingHistory.getOcrExcerpt()`)の読込元をこちらに切替予定。
   */
  ocrExcerpt?: string;
  summary?: SummaryField; // AI生成の要約 (Issue #209/#215)
  documentType: string;
  customerName: string;
  officeName: string;
  fileUrl: string;
  fileDate: Timestamp;
  isDuplicateCustomer: boolean;
  allCustomerCandidates?: string;
  totalPages: number;
  targetPageNumber: number;
  status: DocumentStatus;
  sourceType?: SourceType;
  messageId?: string;            // Gmail messageId（重複チェック用）
  careManager?: string;
  category?: string;

  /**
   * ページ単位OCR結果（PDF分割用）
   * @deprecated ADR-0018 (Issue #547) Phase D: 読込は `documents/{id}/detail/main`
   * (`fetchDocumentDetail`/`resolveDetailFields`、`frontend/src/hooks/useDocuments.ts`)
   * に切替済み。本フィールドは書込互換のためPhase E完了まで残置するのみ。新規コードは
   * このフィールドを直接参照せず、`useDocumentDetail`/`resolveDetailFields` 経由で取得すること。
   */
  pageResults?: PageOcrResult[];
  splitSuggestions?: SplitSuggestion[];
  pageRotations?: PageRotation[];

  // 分割元ドキュメントへの参照（分割で生成された場合）
  parentDocumentId?: string;
  splitFromPages?: { start: number; end: number };
  // 分割元としてのフラグ・分割先ドキュメントID
  isSplitSource?: boolean;
  splitInto?: string[];

  /**
   * 分割 PDF の identity / provenance fields (ADR-0016 / Issue #445)
   *
   * 移行期間中は optional。lifecycle:
   * - PR-D1 (本 PR): 型定義のみ、書込なし
   * - PR-D2: 新規分割 PDF (splitPdf 改修後) で必須書込 (10 fields 全て)
   * - PR-D3: rotatePdfPages 改修後の rotation 結果で derived 4 fields のみ更新 (source 5 + createdAt は base から完全保持、ADR-0016 MUST 3 / AC14)
   * - PR-D4: 既存 docs への best-effort backfill (親 PDF 現存 + sha256 計算可能ケースのみ)
   * - PR-D5: optional → required 格上げを評価
   *
   * 詳細は docs/adr/0016-document-identity-and-provenance.md 参照
   */
  provenance?: DocumentProvenance;

  /**
   * legacy backfill metadata (ADR-0016 MUST 6 / Issue #445 PR-D4)
   *
   * 意味論:
   * - field absent = PR-D2/D3 で生成された verified provenance (split 完了時刻の正当 bytes 証拠)
   * - field exists = PR-D4 backfill で書込まれた legacy doc (split 時点正当ではない)
   *
   * Consumer は provenance 単独で "verified split-time origin" と判定してはならない (ADR MUST 6 Consumer contract)。
   * rotate gate は backfilled doc を confidence === 'derived-bytes-verified' のみ許可 (ADR MUST 3 拡張)。
   *
   * **判定方法 (Codex 4th review Low 1 反映)**: TypeScript 上の型表面は `undefined` を absence として扱う
   * (`strictNullChecks` 下で `null` 不可)。一方 Firestore 経由で読み込んだ document に `provenanceBackfill: null`
   * が混入する可能性がある (古い書込経路 / 手動修復等)。Consumer は `provenanceBackfill === undefined`
   * ではなく **field 存在チェック** (`'provenanceBackfill' in doc` または等価) または `!= null` (loose) で判定し、
   * truthiness check (`if (provenanceBackfill)`) は **使わない** (空オブジェクト判定の事故を防ぐ)。
   */
  provenanceBackfill?: ProvenanceBackfillMetadata;

  /**
   * genesis provenance metadata (ADR-0016 MUST 8 / 非分割 doc の回転対応)
   *
   * 意味論:
   * - field absent = 通常の split-time / backfill 由来 provenance、またはそもそも provenance 自体が無い
   * - field exists = `rotatePdfPages` が「分割を経ていない doc (`original/` 直下、provenance 不在)」に対し
   *   回転時点の実バイトを実測して起点 provenance をその場で合成したことを示す
   *
   * `provenanceBackfill` (品質が低い可能性のある legacy backfill) とは意味論が正反対 (品質は最高だが
   * 祖先情報が無い) のため、別フィールドとして扱う。`rotateGate.ts` の判定には一切関与しない
   * (provenanceOrigin exists でも provenanceBackfill が absent なら通常の split-time 相当として allow)。
   */
  provenanceOrigin?: ProvenanceOriginMetadata;

  // Phase 7: 顧客確定機能
  //
  // customerConfirmed/officeConfirmed/documentTypeConfirmed 共通の注意点（2026-07-04訂正）:
  // 「デフォルト: true」という値は書込元によって成立しない。通常OCR取り込み(ocrProcessor.ts)は
  // 抽出確信度に応じてtrue/falseを書き分け、手動分割(splitDocumentBuilder.ts)はユーザーが
  // 実際に選択したフィールドのみtrue・未送信時はfalseにフォールバックする。一方で一覧・詳細画面の
  // 一部UIはundefinedを「対応不要」扱いし`=== false`のみで再確認バナーを出す（本フィールド自体は
  // undefinedを確定済み相当として黙って許容する設計、この非対称性は既知のものとして扱うこと）。
  customerId?: string | null;                    // 顧客ID（「該当なし」選択時はnull）
  customerCandidates?: CustomerCandidateInfo[];  // 構造化された候補リスト
  customerConfirmed?: boolean;                   // 確定済みフラグ（上記注意点を参照）
  confirmedBy?: string | null;                   // 確定者UID（システム自動確定時・未確定時はnull）
  confirmedAt?: Timestamp | null;                // 確定日時（システム自動確定時・未確定時はnull）
  needsManualCustomerSelection?: boolean;        // 後方互換用（Phase 6以前）

  // 事業所確定機能
  officeId?: string | null;                      // 事業所ID（「該当なし」選択時はnull）
  officeCandidates?: OfficeCandidateInfo[];      // 構造化された候補リスト
  officeConfirmed?: boolean;                     // 確定済みフラグ（上記注意点を参照）
  officeConfirmedBy?: string | null;             // 確定者UID（システム自動確定時・未確定時はnull）
  officeConfirmedAt?: Timestamp | null;          // 確定日時（システム自動確定時・未確定時はnull）
  suggestedNewOffice?: string | null;            // ファイル名から抽出された事業所名（登録提案用）

  // 書類種別確定機能 (Issue #526: 手動分割時の確定入力をOCR再解析から保護するため)
  documentTypeConfirmed?: boolean;               // 確定済みフラグ（上記注意点を参照。By/Atは持たない）

  // Phase 8: グループ化用正規化キー（Cloud Functionsで自動設定）
  customerKey?: string;       // customerName正規化版
  officeKey?: string;         // officeName正規化版
  documentTypeKey?: string;   // documentType正規化版
  careManagerKey?: string;    // careManager正規化版

  // Phase 9: OCR抽出スナップショット（正解フィードバック用）
  ocrExtraction?: OcrExtraction;

  // 抽出スコア（各フィールドの信頼度）
  extractionScores?: ExtractionScores;
  // 抽出詳細（マッチ方法・キーワード等）
  extractionDetails?: ExtractionDetails;
  // Pass2昇格の可観測化 (ADR-0025 PR2)
  pass2Promotion?: Pass2Promotion;

  // OCR結果確認ステータス（人によるチェック状態）
  verified?: boolean;           // 確認済みフラグ（デフォルト: false）
  verifiedBy?: string | null;   // 確認者UID
  verifiedAt?: Timestamp | null; // 確認日時

  /**
   * 複数顧客FAX複製機能 (kanameone現場要件, ADR未採番 / GOAL.md D4, 2026-07-16)。
   * OCRで複数顧客候補を検出したFAXの元doc・全コピーに同一値(元docのid)を付与する。
   * `doc.id === doc.distributionId` で元doc判定。双方向配列(duplicatedFrom/duplicatedInto)は
   * 削除時の孤児化を避けるため持たない。兄弟一覧は `where('distributionId','==',X)` で導出。
   * 手動分割で生成される子docへは伝播しない(配信マーカーの役目は完了、子は顧客固有の精製物)。
   * 「自動配信・要整理」の識別は `distributionId && !verified` から導出する。
   */
  distributionId?: string;

  /**
   * 複数人記載検出(kanameone現場要件、PR-A「複数人記載FAX: 複製廃止→検出バッジへの置換」、
   * 2026-08-30)。`multiCustomerDetection` feature flag が有効なテナントのみ、OCR完了の都度
   * `shared/multiCustomerDetection.ts` の `selectDistinctExactCandidates()` で再計算して
   * 書き込む(`distributionId` を使う複製機能と全く同じ検出基準)。フラグ無効テナントでは
   * キー自体を書き込まない(false すら書かない、書込みペイロードを従来と完全一致させるため)。
   * 検出時 `multiCustomerDetected: true` を明示的に書く(非検出時も `false` を明示し、
   * フィールド不在にしない — フロント側の `where`/フィルタ実装がフィールド不在docを
   * 除外してしまう問題を避けるため)。再処理時は毎回OCRから再計算される値のため、
   * `frontend/src/hooks/useDocuments.ts` の `getReprocessClearFields()` で無条件に
   * `deleteField()` する(`customerConfirmed`等と異なり確定保護の対象ではない)。
   */
  multiCustomerDetected?: boolean;
  /** `multiCustomerDetected` の元になった distinct-exact 候補数。不変条件: `multiCustomerDetected === (multiCustomerCount >= 2)`。 */
  multiCustomerCount?: number;

  /**
   * Google Drive エクスポート状態 (ADR-0022, Phase 1)。
   * `verified` が false→true になった瞬間、Cloud Functions トリガー
   * (`functions/src/drive/driveExportTrigger.ts`) が自動エクスポートを開始する。
   * FE から直接書き込まない（Admin SDK専有。firestore.rules の documents update
   * 許可リストを汚染しない設計。エラー時の再送は Callable `retryDriveExport` 経由）。
   */
  driveExportStatus?: DriveExportStatus;
  driveFileId?: string | null;       // Drive上のfileId（重複防止・再送先の一意キー）
  driveExportedAt?: Timestamp | null;
  driveExportError?: string | null;  // エラー一覧UI表示用の日本語メッセージ
  /** クレーム時に発行される所有権トークン(randomUUID)。並行実行時の書戻し保護に使用。 */
  driveExportRunId?: string | null;
  /**
   * 未設定(本フィールド導入前に発生したエラー)は'permanent'相当として扱われる
   * (安全側デフォルト、`driveExportScheduled.ts`参照)。型定義は`DriveExportErrorKind`参照。
   */
  driveExportErrorKind?: DriveExportErrorKind | null;

  /**
   * AI要約の非同期生成状態 (ADR-0027 PR4)。
   * outboxパターン: (フィールド不在) → pending → processing → done/error/skipped。
   * フィールド不在は「この文書に対して要約を依頼・試行したことがない」ことを意味する。
   * 要約は「手動を基本」(PR-C、2026-10-04)で、OCR完了時には`summaryState`を書かない
   * (`settings/features.autoSummaryOnOcr`が有効な環境のみ例外。バックフィル防止、
   * ADR-0027「主要な設計判断4」参照)。
   * FE から直接書き込まない（Admin SDK専有。firestore.rules の documents update
   * 許可リストを汚染しない設計。依頼は Callable `regenerateSummary` が`pending`と
   * `summaryManualRequestedAt`を書いて受け付け、生成は`generateSummaryBatch`が直列に実行する)。
   */
  summaryState?: SummaryState;
  /** クレーム時に発行される所有権トークン(randomUUID)。並行実行(バッチ/手動)時の書戻し保護に使用。 */
  summaryRunId?: string | null;
  summaryStateUpdatedAt?: Timestamp | null;
  /** エラー一覧表示用の短い診断文字列。PIIは含めない(`summaryErrorKind`で分類し、UIメッセージはkind側から選ぶ)。 */
  summaryError?: string | null;
  summaryErrorKind?: SummaryErrorKind | null;
  /** 直近の要約生成に使用したプロバイダ。`done`時のみ有効値を持つ。 */
  summaryProvider?: SummaryProvider;
  /** 生成試行回数。stuck rescueの上限判定に使用。 */
  summaryAttemptCount?: number;
  /**
   * 手動依頼の受付時刻(PR-C)。手動依頼由来のキュー(`pending`〜生成中)の間だけ存在し、
   * 終端(done/error/skipped)で削除される。バッチはこの印のある文書を優先して処理し、
   * 計測ログ(`summary_manual_result`)の経過時間の起点にする。FEは読み取り専用。
   */
  summaryManualRequestedAt?: Timestamp | null;
}

/**
 * `CustomerUnconfirmedError`(`functions/src/drive/exportDocument.ts`)の
 * `driveExportError`メッセージprefix。`scripts/drive-export-status-report.ts`が
 * このprefixで「顧客未確定によるブロック」と「実際のDrive APIエラー」を分類する
 * 安定文字列として、functions/scripts双方から参照できるsharedに定数化する。
 */
export const DRIVE_EXPORT_CUSTOMER_UNCONFIRMED_MESSAGE_PREFIX = '利用者が未確定のため';

/**
 * 画面表記を「顧客」から「利用者」へ統一する前に保存された`driveExportError`のprefix。
 * Firestoreには旧文言のまま残るため、分類では新旧どちらも受け付ける。
 */
export const DRIVE_EXPORT_CUSTOMER_UNCONFIRMED_LEGACY_MESSAGE_PREFIX = '顧客が未確定のため';

/** `driveExportError`が「利用者未確定によるブロック」か(新旧どちらのprefixも対象) */
export function isCustomerUnconfirmedDriveExportError(message: unknown): boolean {
  return (
    typeof message === 'string' &&
    (message.startsWith(DRIVE_EXPORT_CUSTOMER_UNCONFIRMED_MESSAGE_PREFIX) ||
      message.startsWith(DRIVE_EXPORT_CUSTOMER_UNCONFIRMED_LEGACY_MESSAGE_PREFIX))
  );
}

// ============================================
// ADR-0018: Firestore egress削減のためのサブコレクション分離 (Issue #547)
// ============================================

/**
 * pageResults として実際に永続化される shape。
 *
 * `functions/src/ocr/buildPageResult.ts` の `RawPageOcrResult` と同一だが、
 * shared/types.ts は functions/ 配下の型を import できない（shared/ の独立性）ため
 * ここに複製定義する。shared/types.ts の `PageOcrResult`(`PageOcrMeta & SummaryField`、
 * detectedDocumentType 等の検出メタ合成後の post-processed shape) とは
 * **structurally incompatible**(Issue #278 で意図的に分離された別 shape)。
 * `Document.pageResults` フィールドの型宣言(`PageOcrResult[]`)はこの不一致を
 * 引き継いだ既存の型不正確さであり、新設する `DocumentDetail` では実際に
 * 書き込まれる shape に合わせて正しく型付けする(Codex review #556 P2 反映)。
 *
 * **既知の限界(Codex review #556 5th round 反映、ADR-0018参照)**: 分割子ドキュメント
 * (`pdfOperations.ts:609-615`)にコピーされる pageResults は本型にない `originalPageNumber`
 * を追加で持つ。また Issue #205(OCR暴走対策・per-page cap)以前に書かれた古いレコードは
 * `truncated` フィールド自体を持たない可能性がある(本型の `SummaryField` 由来の discriminated
 * union は `truncated: boolean` を必須とする)。これらはサブコレクション分離が原因ではなく
 * 既存データの経年による schema drift であり、本 ADR のスコープでは是正しない
 * (Phase C の監査で実データの分布を確認し、必要なら別途データクレンジングを検討する)。
 */
export type PersistedPageOcrResult = SummaryField & {
  pageNumber: number;
  inputTokens: number;
  outputTokens: number;
};

/**
 * `documents/{docId}/detail/main` サブコレクションドキュメントの型。
 *
 * Issue #547 (Firestore egress削減) の対応として、`Document` 本体から
 * `ocrResult` / `pageResults` の2フィールドのみを分離する（Phase E完了後、
 * 本体からは削除される）。他の重フィールド（customerCandidates等）は
 * FE複数箇所（ExtractionInfoPopover / 一覧バッジ判定）が依存するため
 * 本体に残置する（ADR-0018 Alternatives Considered A案 参照）。
 *
 * 移行フェーズ（ADR-0016 PR-D1〜D5パターン踏襲）:
 * - Phase A (本型定義): 書込ロジック変更なし
 * - Phase B (dual-write): 本体 + 本サブコレクションへ同一transaction/batchで同時書込
 * - Phase C (backfill): 既存docへの一括作成
 * - Phase D (dual-read cutover): FE/Functions双方の読込先切替
 * - Phase E (destructive): 本体からocrResult/pageResultsを削除（egress削減の本丸）
 *
 * 詳細: docs/adr/0018-document-detail-subcollection-separation.md
 *
 * `ocrResult` が optional な理由(Codex 2nd review P2反映): 再処理時
 * `getReprocessClearFields()` が `writeBatch()` で本体+本ドキュメントを
 * 原子的に `deleteField()` するため、OCR完了までの間 `detail/main` は
 * 存在するが `ocrResult` フィールドを持たない状態になる。
 */
export interface DocumentDetail {
  ocrResult?: string;
  pageResults?: PersistedPageOcrResult[];
}

// ============================================
// ADR-0016: 分割 PDF Identity / Provenance (Issue #445)
// ============================================

/**
 * 分割 PDF の provenance fields (ADR-0016 / Issue #445)
 *
 * 親 PDF identity (source*) + 子 object identity (derived*) + audit (createdAt) の 10 fields。
 *
 * 書込タイミング:
 * - PR-D2 (splitPdf 改修後): 新規分割 PDF で 10 fields 全て必須書込
 * - PR-D3 (rotatePdfPages 改修後): rotation 結果で derived 4 fields のみ更新 (source 5 + createdAt は base から完全保持、AC14 / ADR-0016 MUST 3)
 * - PR-D4 (backfill): 既存 docs に対し best-effort で書込 (親 PDF 現存 + sha256 計算可能ケースのみ)
 *
 * MUST 5 (ADR-0016): sourceSha256 / sourceGeneration / sourceMetageneration は
 * 「実際に split に使用した parent PDF bytes」と同一 read snapshot で取得・整合検証する。
 *
 * 注意: createdAt は audit / トレース用途のみで、bytes identity 照合対象ではない。
 * PR-C3c (PR #452) の自動復旧 gate (6-field provenance) と混同しない。
 *
 * 詳細: docs/adr/0016-document-identity-and-provenance.md
 */
export interface DocumentProvenance {
  /** 親 Storage object generation (split 時点の同一 read snapshot で取得) */
  sourceGeneration: string;
  /** 親 Storage object metageneration */
  sourceMetageneration: string;
  /** 親 PDF bytes の sha256 (hex)、実際に split に使用した buffer から計算 (MUST 5) */
  sourceSha256: string;
  /** 親 Storage bucket 内 object name (split 時点、`gs://` prefix は含まない) */
  sourcePath: string;
  /** 親 Storage bucket 名 */
  sourceBucket: string;
  /** 子 (本 doc) の canonical Storage path (`processed/{docId}/{fileName}`) */
  derivedObjectPath: string;
  /** 子 Storage object 書込後の generation */
  derivedGeneration: string;
  /** 子 Storage object 書込後の metageneration */
  derivedMetageneration: string;
  /** 子 PDF bytes の sha256 (hex)、子 object 書込後に compute / metadata 取得 */
  derivedSha256: string;
  /** provenance 書込時刻 (= split 完了時刻)。audit field、bytes identity 照合対象ではない */
  createdAt: Timestamp;
}

/**
 * Backfill confidence 階層 (ADR-0016 MUST 6)
 *
 * 高 → 低:
 * - `derived-bytes-verified`: parent + child 現存、再 split で sha256 一致 (Issue #432 silent corruption 被害なし)
 * - `child-snapshot-only`: 現 child sha256/generation 実計算記録のみ、parent 不在 or 再 split 不一致
 *   (壊れた legacy bytes の可能性あり、dev/test fixture のみで作成、本番 Phase C では原則記録しない)
 * - `metadata-only`: child GCS metadata のみで sha256 実計算スキップ (PR-D4 では原則禁止、明示 approval 必要)
 *
 * rotate gate 動作 (ADR MUST 3 拡張):
 * - `derived-bytes-verified`: allow
 * - `child-snapshot-only` / `metadata-only`: failed-precondition reject
 */
export type BackfillConfidence =
  | 'derived-bytes-verified'
  | 'child-snapshot-only'
  | 'metadata-only';

/**
 * Backfill 時に記録する 5 分類カテゴリ (ADR-0016 MUST 6 evidence.classifierCategory、Codex 2nd review I7 反映)。
 *
 * 内訳:
 * - PR-C3c classifier 4 メンバー (`scripts/lib/collisionClassifier.ts` の `Classification`):
 *   `MatchedByHash | RepairableMissingFile | Ambiguous | LostOrUnrecoverable`
 * - PR-D4 で追加した classifier 通過不能ケースのフォールバック: `NeedsManualReview`
 *   (splitFromPages 不在 / dual parent 等で classifier に渡せない doc を記録するための値、
 *   impl-plan §8 fixture 拡張表参照)
 *
 * `Classification` を直接 import せず別定義する理由: `shared/` は `scripts/` に依存できない
 * (frontend bundle 経路 + layer 規約)。drift 防止は doc-audit と PR review でカバーする。
 */
export type BackfillClassifierCategory =
  | 'MatchedByHash'
  | 'RepairableMissingFile'
  | 'Ambiguous'
  | 'LostOrUnrecoverable'
  | 'NeedsManualReview';

/**
 * 既存 docs への legacy backfill metadata (ADR-0016 MUST 6 / PR-D4)
 *
 * 必須記録項目:
 * - `method`: enum で将来別 method を追加する余地を残す
 * - `confidence`: 階層化された信頼度 (rotate gate 動作と連動)
 * - `backfilledAt`: backfill 実行時刻 (≠ provenance.createdAt = split 完了時刻、Codex 1st Critical 2 反映)
 * - `evidence`: 再現性 / 監査用の現物計算情報
 *
 * MUST 7 (ADR-0016): provenance exists + provenanceBackfill absent な doc は immutable skip。
 * 既存 verified provenance を低信頼度 backfill で破壊する経路を構造的に閉鎖する。
 */
export interface ProvenanceBackfillMetadata {
  /** backfill 方法 (enum、将来拡張余地) */
  method: 'legacy-observed';
  /** rotate gate 動作と連動する confidence 階層 */
  confidence: BackfillConfidence;
  /** backfill 実行時刻 (≠ provenance.createdAt) */
  backfilledAt: Timestamp;
  /** 再現性 / 監査用の現物計算情報 */
  evidence: {
    /** 親 Storage object が backfill 時点で存在したか */
    parentExists: boolean;
    /** 再 split で sha256 一致を検証した場合 true、未検証 null */
    parentSha256MatchedAtBackfill: boolean | null;
    /** child object から sha256 を実計算したか */
    childSha256ComputedAtBackfill: boolean;
    /** 例: 'pr-d4-v1.0' (script 改修で再 backfill 区別) */
    backfillScriptVersion: string;
    /** PR-C3c classifier 出力 (Codex 2nd review I7 反映) */
    classifierCategory: BackfillClassifierCategory;
  };
}

/**
 * genesis provenance metadata (ADR-0016 MUST 8)
 *
 * 分割を経ていない doc (`original/` 直下、`provenance` 不在、`parentDocumentId` 不在) の初回回転時に、
 * `rotatePdfPages` がその場で観測した起点証拠を記録する。source* = derived* (自己参照) の
 * `DocumentProvenance` と併記され、2回目以降の回転は通常の identity drift 検証にそのまま乗る。
 */
export interface ProvenanceOriginMetadata {
  /** genesis 合成方法 (enum、将来拡張余地) */
  method: 'rotate-genesis';
  /** genesis provenance 観測・合成時刻 */
  observedAt: Timestamp;
  /** 観測時点の fileUrl object name (bucket 内、`gs://` prefix 含まない) */
  observedObjectPath: string;
  /** 観測時点の Storage object generation */
  observedGeneration: string;
  /** 観測時点で `parentDocumentId` を保持していたか (監査用、常に false 想定) */
  hadParentDocumentId: boolean;
  /** genesis 合成ロジックのバージョン (例: 'rotate-genesis-v1') */
  callableVersion: string;
}

// ============================================
// Phase 9: OCR抽出スナップショット
// ============================================

/** OCRフィールド単位の抽出情報 */
export interface OcrFieldExtraction {
  suggestedValue: string;      // OCRが提案した値
  suggestedId?: string | null; // マッチしたマスターID（あれば）
  confidence: number;          // 信頼度スコア (0-100)
  matchType: string;           // マッチタイプ (exact/partial/fuzzy/none)
}

/** OCR抽出スナップショット（正解フィードバック用） */
export interface OcrExtraction {
  version: string;             // OCRモデルバージョン (例: "gemini-2.5-flash")
  extractedAt: Timestamp;      // 抽出日時
  customer?: OcrFieldExtraction;
  office?: OcrFieldExtraction;
  documentType?: OcrFieldExtraction;
}

// ============================================
// 抽出スコア・詳細情報
// ============================================

/** 各フィールドの抽出信頼度スコア */
export interface ExtractionScores {
  documentType: number;   // 書類種別スコア (0-100)
  customerName: number;   // 顧客名スコア (0-100)
  officeName: number;     // 事業所名スコア (0-100)
  date: number;           // 日付スコア (0-100)
}

/** 抽出方法の詳細情報 */
export interface ExtractionDetails {
  documentMatchType: string;     // 書類種別のマッチタイプ
  documentKeywords?: string[];   // マッチしたキーワード
  customerMatchType: string;     // 顧客名のマッチタイプ
  officeMatchType: string;       // 事業所名のマッチタイプ
  datePattern?: string | null;   // 日付の抽出パターン
  dateSource?: string | null;    // 日付の抽出元
}

/**
 * Pass2(LLM候補抽出)の候補がarbitrationで昇格したか(=全文ベース抽出を上書きしたか)を
 * フィールドごとに記録する(ADR-0025 PR2)。個人情報は一切含まない(昇格有無のブール値のみ)。
 * Pass2廃止の可否判断に必要な実データ(昇格率)を実運用ログから計測するための可観測化。
 *
 * 複数顧客FAX複製機能(faxDuplication、ADR-0024)有効時は、1回のOCR/Pass2実行の結果が
 * distributionIdを共有する複数documentsエントリ(元doc+顧客ごとの複製)に同一値でコピー
 * される。集計時は distributionId (無ければ doc.id) でグルーピングして重複計上を避けること
 * (`scripts/inspect-ocr-volume-stats.js` の totalPages 集計と同じ扱い)。
 */
export interface Pass2Promotion {
  documentType: boolean;
  customerName: boolean;
  officeName: boolean;
  date: boolean;
}

// ============================================
// Phase 8: グループ化ビュー
// ============================================

/** グループ化タイプ */
export type GroupType = 'customer' | 'office' | 'documentType' | 'careManager';

/** グループ内のプレビュードキュメント */
export interface GroupPreviewDoc {
  id: string;
  fileName: string;
  documentType: string;
  processedAt: Timestamp;
}

/** ドキュメントグループ（サマリー情報） */
export interface DocumentGroup {
  id: string;                   // グループID: {groupType}_{groupKey}
  groupType: GroupType;         // グループ化タイプ
  groupKey: string;             // グループキー（正規化された値）
  displayName: string;          // 表示名（元の値）
  count: number;                // グループ内ドキュメント数
  latestAt: Timestamp;          // 最新処理日時
  latestDocs: GroupPreviewDoc[]; // プレビュー用（最新3件）
  updatedAt: Timestamp;         // 集計更新日時
}

// ============================================
// マスターデータ
// ============================================

/**
 * マスターデータ共通型 (#338 統合)
 *
 * Firestore 実態に合わせて optionality を統一。書き込み時に欠落するケース (CSV import 前の
 * partial / 旧スキーマ移行中) や sanitize*Masters (functions/src/utils/sanitizeMasterData.ts)
 * で undefined 正規化されるケースがあるため、reader 側は optional 前提でアクセスする。
 *
 * 履歴: #337 で BE/FE で optionality 乖離 (BE extractors.ts は既に optional) が判明、#338 で shared 側を
 * optional に寄せて一本化。FE で required 前提アクセスがあった箇所は `?? fallback` で防御 (MastersPage.tsx)。
 */
export interface DocumentMaster {
  id?: string;        // FirestoreドキュメントID（フロントエンド取得時に設定）
  name: string;
  dateMarker?: string; // 日付抽出の目印（例: "発行日"）。Firestore 実態で欠損するケースあり (#338)
  category?: string;   // 分類（例: "医療"）。Firestore 実態で欠損するケースあり (#338)
  keywords?: string[]; // 照合用キーワード（例: ["被保険者証", "介護保険"]）
  aliases?: string[];  // 許容される別表記（例: ["介護保険被保険者証", "被保険者証明書"]）
}

export interface CustomerMaster {
  id: string;
  name: string;
  isDuplicate?: boolean; // 同姓同名フラグ。sanitize で欠損ケースあり (#338)
  furigana?: string;     // Firestore 実態で欠損ケースあり、sanitize で undefined 正規化 (#338)
  officialName?: string; // 正式表記(旧字体など)。表示用で、照合・同姓同名判定には使わない(ADR-0034)
  driveFolderName?: string; // Driveの利用者フォルダに使う氏名。フォルダの改名が済んだ利用者だけが持つ(ADR-0034)
  careManagerName?: string; // 担当ケアマネジャー名
  aliases?: string[];  // 許容される別表記（例: ["田中　太郎", "たなか太郎"]）
  kaipokeNames?: string[]; // カイポケ取込で同じ方と確認した元の名前。取込時の本人確認にだけ使う(ADR-0035)
  notes?: string;      // 区別用補足情報（例: "北名古屋在住"）
  isContractEnded?: boolean; // 契約終了フラグ。未設定は契約中扱い（Issue #1033）
}

export interface OfficeMaster {
  id: string;              // ドキュメントID
  name: string;
  nameKey?: string;        // 正規化キー（検索用）
  shortName?: string;
  isDuplicate?: boolean;   // 同名フラグ。sanitize で欠損ケースあり (#338)
  aliases?: string[];      // 許容される別表記（例: ["北名古屋市東部地域包括支援センター"]）
  notes?: string;          // 区別用補足情報（例: "東部"）
}

export interface CareManagerMaster {
  id?: string;           // ドキュメントID
  name: string;          // 氏名
  email?: string;        // メールアドレス（Google Workspace）
  aliases?: string[];    // 別表記（例: ["田中 太郎", "たなか太郎"]）
}

// ============================================
// Phase 7: 顧客候補情報
// ============================================

/** 顧客候補のマッチタイプ */
export type CustomerMatchType = 'exact' | 'partial' | 'fuzzy';

/** 顧客候補情報（processOCRで生成、同姓同名解決モーダルで表示） */
export interface CustomerCandidateInfo {
  customerId: string;          // CustomerMaster.id からコピー
  customerName: string;        // CustomerMaster.name からコピー
  customerNameKana?: string;   // CustomerMaster.furigana からコピー
  isDuplicate: boolean;        // CustomerMaster.isDuplicate からコピー
  officeId?: string;           // 将来拡張用
  officeName?: string;         // 将来拡張用
  careManagerName?: string;    // 将来拡張用
  notes?: string;              // 区別用補足情報
  score: number;               // 類似度スコア (0-100)
  matchType: CustomerMatchType;
}

// ============================================
// 事業所候補情報
// ============================================

/** 事業所候補のマッチタイプ */
export type OfficeMatchType = 'exact' | 'partial' | 'fuzzy';

/** 事業所候補情報（processOCRで生成、同名解決モーダルで表示） */
export interface OfficeCandidateInfo {
  officeId: string;            // OfficeMaster.id からコピー
  officeName: string;          // OfficeMaster.name からコピー
  shortName?: string;          // OfficeMaster.shortName からコピー
  isDuplicate: boolean;        // OfficeMaster.isDuplicate からコピー
  notes?: string;              // 区別用補足情報
  score: number;               // 類似度スコア (0-100)
  matchType: OfficeMatchType;
}

// ============================================
// Phase 7: 顧客解決監査ログ
// ============================================

/** 顧客解決監査ログ */
export interface CustomerResolutionLog {
  documentId: string;               // 対象書類ID
  previousCustomerId: string | null; // 変更前の顧客ID（初回確定時はnull）
  newCustomerId: string | null;     // 変更後の顧客ID（「該当なし」選択時はnull）
  newCustomerName: string;          // 変更後の顧客名（「該当なし」時は"不明顧客"）
  resolvedBy: string;               // 確定者UID
  resolvedByEmail: string;          // 確定者メールアドレス
  resolvedAt: Timestamp;            // 確定日時
  reason?: string;                  // 任意のメモ（「該当なし」時は"該当なし選択"）
}

/** 事業所解決監査ログ */
export interface OfficeResolutionLog {
  documentId: string;               // 対象書類ID
  previousOfficeId: string | null;  // 変更前の事業所ID（初回確定時はnull）
  newOfficeId: string | null;       // 変更後の事業所ID（「該当なし」選択時はnull）
  newOfficeName: string;            // 変更後の事業所名（「該当なし」時は"不明事業所"）
  resolvedBy: string;               // 確定者UID
  resolvedByEmail: string;          // 確定者メールアドレス
  resolvedAt: Timestamp;            // 確定日時
  reason?: string;                  // 任意のメモ（「該当なし」時は"該当なし選択"）
}

// ============================================
// エイリアス学習履歴
// ============================================

export type AliasLearningMasterType = 'office' | 'customer' | 'document';

export interface AliasLearningLog {
  id: string;
  masterType: AliasLearningMasterType;
  masterId: string;
  masterName: string;
  alias: string;
  learnedBy: string;
  learnedByEmail: string;
  learnedAt: Timestamp;
}

// ============================================
// エラー履歴
// ============================================

export type ErrorType =
  | 'OCR完全失敗'
  | 'OCR部分失敗'
  | '情報抽出エラー'
  | 'ファイル処理エラー'
  | 'システムエラー';

export type ErrorStatus = '未対応' | '対応中' | '完了';

export interface ErrorRecord {
  errorId: string;
  errorDate: Timestamp;
  errorType: ErrorType;
  fileName: string;
  fileId: string;
  /**
   * このエラーを実際に発生させたdocumentId(BEのerrors.documentIdをそのまま透過)。
   * 複数顧客FAX複製機能(kanameone現場要件)により同一fileIdを複数documentが共有し
   * うるため、再処理対象docの特定はfileIdではなくこちらを優先して使うこと
   * (fileId単独では兄弟docのどれかを誤って再処理・クリアしてしまう、GOAL.md AC-h関連)。
   * 古いerror記録ではdocumentIdが存在しない場合がある(BE側はoptional)。
   */
  documentId?: string;
  totalPages: number;
  successPages: number;
  failedPages: number;
  failedPageNumbers: string[];
  errorDetails: string;
  fileUrl: string;
  status: ErrorStatus;
}

// ============================================
// Gmail受信ログ
// ============================================

export interface GmailLog {
  fileName: string;
  hash: string; // MD5ハッシュ（重複検知用）
  fileSizeKB: number;
  emailSubject: string;
  processedAt: Timestamp;
  fileUrl: string;
  emailBody: string;
}

// ============================================
// アップロードログ
// ============================================

export interface UploadLog {
  fileName: string;
  hash: string; // MD5ハッシュ（重複検知用）
  fileSizeKB: number;
  uploadedAt: Timestamp;
  uploadedBy: string; // UID
  uploadedByEmail: string;
  fileUrl: string;
}

// ============================================
// アプリ設定
// ============================================

export type LabelSearchOperator = 'AND' | 'OR';

export interface AppSettings {
  targetLabels: string[]; // 監視対象Gmailラベル
  targetSenders: string[]; // 監視対象送信元メールアドレス
  labelSearchOperator: LabelSearchOperator;
  errorNotificationEmails: string[];
  gmailAccount?: string; // 監視対象Gmailアカウント
  showContractEndedCustomers?: boolean; // 契約終了利用者を書類画面で表示するか（既定: 非表示、Issue #1033）
}

// ============================================
// Google Drive 連携 (ADR-0022, Phase 1)
// ============================================

/**
 * フォルダ階層の1セグメントの定義。テナントごとに `DriveFolderTemplate`
 * (このunion型の配列、順序=階層) として `settings/drive.template` に保存する。
 * 判別可能union: `type` フィールドで分岐する。
 */
export type DriveFolderSegment =
  | { type: 'fixed'; value: string }
  | { type: 'careManager'; format: 'surnameInitialSpaceName' | 'nameOnly'; separator?: 'half' | 'full' }
  | { type: 'customer'; format: 'furiganaInitialSpaceName' | 'nameOnly'; separator?: 'half' | 'full' }
  | { type: 'documentCategory' }
  | { type: 'date'; format: 'YYYY年MM月'; onlyForCategories: string[] };

export type DriveFolderTemplate = DriveFolderSegment[];

/**
 * `careManager`/`customer`セグメントの`separator`未設定時のデフォルト値。
 * `functions/src/drive/folderPath.ts`の実解決ロジックとFE編集UI(プレビュー表示)の
 * 双方から参照する単一の真実源（非対称: careManagerは半角、customerは全角）。
 */
export const DRIVE_SEGMENT_SEPARATOR_DEFAULT: { careManager: 'half'; customer: 'full' } = {
  careManager: 'half',
  customer: 'full',
}

/**
 * `settings/drive` ドキュメントのスキーマ。Gmail連携 (`GmailSettings`,
 * `functions/src/utils/gmailAuth.ts`) とは独立した接続として管理する
 * （同一Googleアカウントもデフォルトで選べるが、別アカウントでの接続も想定）。
 * clientSecret/refreshToken は Secret Manager 専有のためここには含めないが、
 * oauthClientId は公開値であり FE の接続(code flow)/Picker(token flow)が必要と
 * するため Firestore にも保持する（`settings/gmail.oauthClientId` と同型。
 * Secret Manager `drive-oauth-client-id` と同一値であること — FEが送るcodeを
 * BEが異なるclientの秘密鍵で交換するとinvalid_grantになるため）。
 */
export interface DriveSettings {
  authMode?: 'oauth'; // Phase2でservice_account拡張
  connectedEmail?: string; // 接続済みGoogleアカウント表示用
  oauthClientId?: string; // FE接続(code flow)+Picker(token flow)用のOAuth Web クライアントID
  rootFolderId?: string; // Picker で選択したエクスポート先ルートフォルダ
  rootFolderName?: string;
  template?: DriveFolderTemplate;
  /**
   * `CustomerMaster.furigana` が欠損している利用者のフォルダ名を解決できない場合の挙動。
   * デフォルト 'stop'（fail-visible: エクスポートを停止しエラー一覧に表示）。
   * 'useNameInitial' は明示的にopt-inした場合のみ、氏名の先頭文字で代替する。
   */
  furiganaFallback?: 'stop' | 'useNameInitial';
  /**
   * バックエンド永続token(code flow)のOAuth交換時にGoogleが実際に付与したスコープ一覧。
   * `exchangeDriveAuthCode`のみが書き込む(BE専有、firestore.rulesでadmin書込みを禁止)。
   * Issue #1028対応(ADR-0028)で`drive`フルスコープへ拡張した際、実際に付与されたか
   * どうかを検証するために追加。Picker用token(`initTokenClient`)は`drive.file`のまま
   * のため、Picker側の付与スコープはここに含めない。
   */
  grantedScopes?: string[];
}

// ============================================
// ユーザー管理
// ============================================

export type UserRole = 'admin' | 'user';

export interface User {
  uid: string;
  email: string;
  displayName?: string;
  role: UserRole;
  createdAt: Timestamp;
  lastLoginAt: Timestamp;
}

// ============================================
// 定数（ビジネスロジック設定値）
// ============================================

export const CONSTANTS = {
  /** 顧客名・事業所名の類似度閾値（0-100） */
  CUSTOMER_SIMILARITY_THRESHOLD: 70,

  /** 書類名検索時のOCRテキスト先頭文字数 */
  DOCUMENT_NAME_SEARCH_RANGE_CHARS: 200,

  /** 日付マーカー後の検索文字数 */
  DATE_MARKER_SEARCH_RANGE_CHARS: 50,

  /** 未識別情報の代替文字列 */
  STATUS_UNDETERMINED: '未判定',

  /** 不明書類の代替文字列 */
  FILE_NAME_UNKNOWN_DOCUMENT: '不明文書',

  /** 不明顧客の代替文字列 */
  FILE_NAME_UNKNOWN_CUSTOMER: '不明顧客',

  /**
   * 担当CM未設定グループの予約key。normalizeGroupKey()は常に小文字化するため、
   * 大文字を含むこの予約keyは実在CM名の正規化結果と理論的に衝突しない。
   */
  UNASSIGNED_CARE_MANAGER_KEY: '__UNASSIGNED_CARE_MANAGER__',

  /** 担当CM未設定グループの表示名 */
  UNASSIGNED_CARE_MANAGER_DISPLAY_NAME: 'CM未設定',
} as const;

// ============================================
// ページ単位OCR結果（PDF分割用）
// ============================================

/**
 * ページ単位OCR結果のメタ情報（分割判定用）。
 * #258: SummaryField (text/truncated/originalLength) を合成して discriminated union 化することで、
 * truncated=true ⟹ originalLength 必須を型レベル保証。
 * meta 部のみを参照したい caller (split 判定など) のために export。
 */
export type PageOcrMeta = {
  pageNumber: number;
  detectedDocumentType: string | null;
  detectedCustomerName: string | null;
  detectedOfficeName: string | null;
  detectedDate: Date | null;
  matchScore: number; // マッチ精度スコア（0-100）
  matchType: 'exact' | 'partial' | 'none';
};

export type PageOcrResult = PageOcrMeta & SummaryField;

export interface SplitSuggestion {
  afterPageNumber: number; // このページの後で分割
  reason: SplitReason;
  confidence: number; // 確信度（0-100）
  newDocumentType: string | null;
  newCustomerName: string | null;
}

export type SplitReason =
  | 'new_customer' // 新しい顧客が検出された
  | 'new_document_type' // 新しい書類種別が検出された
  | 'content_break' // 内容の明確な区切り
  | 'manual'; // ユーザーが手動で追加

export interface SplitPreview {
  segments: SplitSegment[];
}

export interface SplitSegment {
  startPage: number;
  endPage: number;
  suggestedFileName: string;
  documentType: string;
  customerName: string;
  customerId?: string | null;
  officeName: string;
  officeId?: string | null;
  fileDate: Date | null;
  /** 顧客候補リスト */
  customerCandidates?: Array<{
    id: string;
    name: string;
    score: number;
    isDuplicate: boolean;
    careManagerName?: string;
  }>;
  /** 事業所候補リスト */
  officeCandidates?: Array<{
    id: string;
    name: string;
    score: number;
    isDuplicate: boolean;
  }>;
  /** 手動選択が必要か（顧客） */
  needsManualCustomerSelection?: boolean;
  /** 手動選択が必要か（事業所） */
  needsManualOfficeSelection?: boolean;
  /** 同姓同名の顧客か */
  isDuplicateCustomer?: boolean;
  /** 担当ケアマネ名 */
  careManagerName?: string | null;
  /**
   * 確定フラグ（Issue #526）: 分割画面でユーザーが実際に選択した値かどうか。
   * サーバー側ではID有無から推測しない（自動検出候補にもIDが付くため誤判定しうる）。
   * フロントエンドが `isValidCustomerSelection` 等の判定結果をそのまま送信する。
   */
  customerConfirmed?: boolean;
  officeConfirmed?: boolean;
  documentTypeConfirmed?: boolean;
}

// ============================================
// PDF編集操作
// ============================================

export interface PageRotation {
  pageNumber: number;
  rotation: 0 | 90 | 180 | 270;
}

export interface PdfEditRequest {
  documentId: string;
  operations: PdfOperation[];
}

export type PdfOperation =
  | { type: 'rotate'; pageNumber: number; degrees: 90 | 180 | 270 }
  | { type: 'split'; afterPageNumber: number }
  | { type: 'delete'; pageNumber: number };


// ============================================
// 複数名FAXの手動複製 (ADR-0032)
// Callable `duplicateDocumentForCustomers` のリクエスト/レスポンス。FE/BEで同じ型を参照する。
// ============================================

/**
 * 1グループ（元の書類＋複製）の合計人数の上限（decision-maker決定。先方の想定は3名）。
 * BEはトランザクション内で強制し、FEは1回の選択数の上限（この値−1＝元の書類の分を除く）に使う。
 */
export const MANUAL_DUPLICATION_MAX_GROUP_SIZE = 5;

/** 複製を作らなかった理由（エラーではなく「作成済み」として扱う） */
export type ManualDuplicationSkipReason =
  /** 決定的ID（`{元docId}_dup_{customerId}`）の書類が既にある。複製後に利用者を変えた場合も含む */
  | 'already-exists'
  /** 同じ配信グループに同じ利用者の書類が既にある（以前の自動複製の分を含む） */
  | 'already-in-group'
  /**
   * 決定的IDの書類はあるが、複製後に別の利用者へ付け替えられている。「作成済み」と伝えると、この利用者用の
   * 書類は実際には存在しないため、削除してから複製し直す手順を案内できるよう別の理由で返す
   */
  | 'reassigned';

export interface DuplicateDocumentRequest {
  documentId: string;
  /** 複製先の利用者（マスターのID）。1回に最大4名（グループ合計は元の書類を含め5名まで） */
  customerIds: string[];
}

export interface DuplicateDocumentResponse {
  created: Array<{ customerId: string; documentId: string }>;
  skipped: Array<{ customerId: string; reason: ManualDuplicationSkipReason }>;
}
