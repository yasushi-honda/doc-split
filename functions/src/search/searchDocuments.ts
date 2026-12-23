/**
 * ドキュメント検索 Callable Function
 *
 * 逆引きインデックス（search_index/{tokenId}）を使用した検索API
 * - トークンマッチング
 * - スコアリング（フィールド重み付け）
 * - インメモリキャッシュ（10分TTL）
 */

import { onCall, HttpsError } from 'firebase-functions/v2/https';
import { getFirestore, Timestamp, FieldValue } from 'firebase-admin/firestore';
import {
  tokenizeQueryWordsForMatch,
  normalizeForMatch,
  generateTokenId,
  FIELD_WEIGHTS,
  type TokenField,
} from '../utils/tokenizer';
import {
  buildQueryAliases,
  loadOfficialNameMasters,
  type QueryWordAlias,
} from './officialNameQuery';
import type { OfficialNameSource } from '../../../shared/customerOfficialName';
import {
  compareSearchResults,
  safeToMillis,
  type SortableSearchDoc,
} from './sortSearchResults';
import { extractDateFilters, type DateRangeMs } from './dateQuery';

const db = getFirestore();

// ============================================
// 型定義
// ============================================

/** 検索リクエスト */
interface SearchRequest {
  query: string;
  limit?: number;
  offset?: number;
  /**
   * 検索契約のバージョン。2 のとき、完全一致優先(語全体が含まれる書類を優先し、確認できた範囲に
   * 1件も無いときだけ従来の緩い一致にフォールバック)・結果集合の識別子(resultSetId)を有効にする。
   * 新しいフロントだけが付ける。未指定(旧クライアント・Functions先行配備中の旧タブ)は従来どおり。
   */
  contract?: number;
  /**
   * true のとき、サーバーのページ別キャッシュ(10分)を読まずに計算し直す(contract=2 のときだけ有効)。
   * ページごとにキャッシュされた結果が別時点のもので resultSetId が食い違ったとき、フロントが
   * 古いページを再利用せずに取り直すために使う。結果は通常どおりキャッシュに書き戻す。
   */
  noCache?: boolean;
}

/** 完全一致優先の検索契約のバージョン */
const CONTRACT_EXACT_MATCH = 2;

/** 検索結果 */
interface SearchResult {
  documents: SearchResultDocument[];
  total: number;
  hasMore: boolean;
  /**
   * Issue #402 段階2 OOM ガード発動時のみ true。FE は未読でも互換 (optional)。
   * true のとき total = MAX_GETALL (取得件数) で実マッチ件数は actualMatchedCount を参照。
   */
  truncated?: boolean;
  /**
   * Issue #402 段階2 OOM ガード発動時のみ存在。実マッチ件数 (truncate 前)。
   * FE で "上位 N 件のみ表示しています (実 M 件中)" バナー表示用 (follow-up PR で消費予定)。
   */
  actualMatchedCount?: number;
  /**
   * contract=2 のときだけ付く。返した結果の種類。
   * - 'exact': 検索語の全ての語が、利用者名・事業所名・書類種別・ファイル名のいずれかに(長音・表記差を
   *   揃えたうえで)含まれる書類だけ
   * - 'fuzzy': 確認できた範囲に完全一致が無く、従来の緩い一致(2文字断片のどれかが当たる)を返した
   */
  matchMode?: 'exact' | 'fuzzy';
  /**
   * contract=2 のときだけ付く。候補を全件照合し切ったか。false は候補が多く、上限(MAX_MATCH_SCAN)までの
   * 一部だけを確認した(画面で「一部のみ確認」と伝える)。
   */
  scanComplete?: boolean;
  /**
   * contract=2 のときだけ付く。この結果集合(絞り込み・並び順の確定後、ページ分割前のID列)を表す識別子。
   * ページごとにキャッシュされた結果が別時点のものだと変わるため、フロントが2ページ目以降で
   * 1ページ目と比べ、食い違ったら先頭から取り直す(offset の境界での重複・欠落を防ぐ)。
   */
  resultSetId?: string;
}

/** 検索結果ドキュメント */
interface SearchResultDocument {
  id: string;
  fileName: string;
  /** 画面が利用者の正式表記を解決するためのID(ADR-0034)。未設定の書類には付かない */
  customerId?: string;
  customerName: string;
  officeName: string;
  documentType: string;
  fileDate: string | null;
  score: number;
}

/** 逆引きインデックスのポスティング */
interface Posting {
  score: number;
  fieldsMask: number;
  updatedAt: Timestamp;
}

/** 逆引きインデックスドキュメント */
interface SearchIndex {
  token: string;
  df: number;  // Document Frequency
  updatedAt: Timestamp;
  postings: Record<string, Posting>;
}

// ============================================
// キャッシュ
// ============================================

interface CacheEntry {
  result: SearchResult;
  expiresAt: number;
}

const CACHE_TTL_MS = 10 * 60 * 1000;  // 10分
const cache = new Map<string, CacheEntry>();

// OOM ガード上限 (Issue #402 段階2)。256MiB Functions で db.getAll() の戻りを安全に
// 保持できる件数の暫定値。document 1 件 ~ 数 KB × 500 = 数 MB 程度。段階1 計測ログの
// N 分布から見直す前提の暫定値で、段階3 (posting に fileDate 内包 or getAll chunk 分割)
// まで保持する。
// TODO(#402): 段階3 完了時に MAX_GETALL / truncatedBeforeCount / truncated / actualMatchedCount
// を撤去する。AC10 fixture (test/searchDocumentsIntegration.test.ts) は本定数に依存。
const MAX_GETALL = 500;

/**
 * 完全一致優先(contract=2)で、候補のうち照合する書類の上限(件数基準。時間基準にしないのは、結果を決定的にして
 * ページ間・インスタンス間で変わらないようにするため)。候補は「語の網羅率 → score → docId」の順に
 * 並べてから先頭を取る。「ピース」のようにトークンを1つしか持たない語は網羅率で区別できないため、
 * 従来の MAX_GETALL(500)より広げて拾う。値は仮置き(dev の合成データで応答時間・読み取り数を測って確定する)。
 */
const MAX_MATCH_SCAN = 3000;
/** 照合のための取得を分ける単位(1チャンクのスナップショットは照合後に捨てる) */
const MATCH_FETCH_CHUNK = 200;
/** 照合に使うフィールドだけを取得する(ocrResult 等の大きいフィールドで 256MiB を圧迫しない) */
const MATCH_FETCH_FIELDS = [
  'customerId', 'customerName', 'officeName', 'documentType', 'fileName', 'status', 'isSplitSource', 'fileDate',
  'processedAt',
] as const;

/** 正式表記の読み替えで索引を読むときの分割単位(searchIndexer.tsと同じ) */
const ALIAS_TOKEN_CHUNK = 10;

function getCacheKey(query: string, limit: number, offset: number, contract: number = 1): string {
  // 契約バージョンをキーに含める: 新旧クライアントで結果が混ざらないようにする
  return `${query}:${limit}:${offset}:c${contract}`;
}

function getFromCache(key: string): SearchResult | null {
  const entry = cache.get(key);
  if (!entry) return null;
  if (Date.now() > entry.expiresAt) {
    cache.delete(key);
    return null;
  }
  return entry.result;
}

function setCache(key: string, result: SearchResult, notAfter = Number.POSITIVE_INFINITY): void {
  // キャッシュサイズ制限（100エントリ）
  if (cache.size >= 100) {
    const oldestKey = cache.keys().next().value;
    if (oldestKey) cache.delete(oldestKey);
  }
  cache.set(key, {
    result,
    // 利用者の一覧を使った結果は、その一覧より長く持たない(正式表記の修正が古いまま残らないように)
    expiresAt: Math.min(Date.now() + CACHE_TTL_MS, notAfter),
  });
}

/**
 * 検索結果キャッシュ(10分TTL)を全消去する。
 *
 * Issue #810 codex review指摘(PR #818): ドキュメントがsplit等processed以外へ
 * 遷移する前にキャッシュされた検索結果は、split除外フィルタ(下記)を経由せず
 * そのままservedされ続けてしまう。searchIndexer.tsのprocessSearchIndexTriggerが
 * status遷移でインデックスを削除するのと同時にこれを呼び、混在情報の残留露出を防ぐ。
 */
export function invalidateSearchCache(): void {
  cache.clear();
}

// ============================================
// 検索ロジック
// ============================================

/** 索引1件のposting(正規の postings マップと、ルート直下の postings.docId 形式の両方) */
function forEachPosting(
  snapshot: FirebaseFirestore.DocumentSnapshot,
  process: (docId: string, posting: Posting) => void
): void {
  const indexData = snapshot.data() as SearchIndex;
  if (indexData.postings) {
    for (const [docId, posting] of Object.entries(indexData.postings)) {
      process(docId, posting);
    }
  }
  const rawData = snapshot.data() as Record<string, unknown>;
  for (const [key, value] of Object.entries(rawData)) {
    if (key.startsWith('postings.') && typeof value === 'object' && value !== null) {
      process(key.replace('postings.', ''), value as Posting);
    }
  }
}

/**
 * 正式表記の読み替えで増える、完全一致の照合専用の候補(ADR-0034)。
 * 緩い一致・切り詰め(truncated)の対象になる元の候補は変えない。
 */
async function addAliasCandidates(
  base: MatchCandidate[],
  docMatchInfo: ReadonlyMap<string, { score: number; matchedWords: Set<number>; matchedTokenIds: Set<string> }>,
  aliases: QueryWordAlias[],
  requiredWordIndices: number[],
  groupIndexByWord: number[]
): Promise<MatchCandidate[]> {
  // 1文字の語は候補を引かない(他の語で集めた候補の照合にだけ読み替えを使う)
  const required = new Set(requiredWordIndices);
  const tokenIds = [
    ...new Set(aliases.flatMap((a, i) => (required.has(i) ? a.lookupTokens.map(generateTokenId) : []))),
  ];
  if (tokenIds.length === 0) return base;
  // 該当する利用者が多いとトークン数は検索語の長さで抑えられないため、分けて読み、都度捨てる(Issue #217のOOM)
  const postingsByToken = new Map<string, string[]>();
  for (let start = 0; start < tokenIds.length; start += ALIAS_TOKEN_CHUNK) {
    const chunk = tokenIds.slice(start, start + ALIAS_TOKEN_CHUNK);
    const snapshots = await db.getAll(...chunk.map((id) => db.collection('search_index').doc(id)));
    snapshots.forEach((snapshot, i) => {
      if (!snapshot.exists) return;
      const docIds: string[] = [];
      forEachPosting(snapshot, (docId, posting) => {
        // 利用者名に載っている語だけを対象にする
        if (getFieldsFromMask(posting.fieldsMask).includes('customer')) docIds.push(docId);
      });
      postingsByToken.set(chunk[i]!, docIds);
    });
  }

  // docId → 読み替えで満たせる語と、当たったトークン
  const hits = new Map<string, { words: Set<number>; tokenIds: Set<string> }>();
  aliases.forEach((alias, wordIndex) => {
    if (!required.has(wordIndex)) return;
    for (const tokenId of alias.lookupTokens.map(generateTokenId)) {
      for (const docId of postingsByToken.get(tokenId) ?? []) {
        const hit = hits.get(docId) ?? { words: new Set<number>(), tokenIds: new Set<string>() };
        hit.words.add(wordIndex);
        hit.tokenIds.add(tokenId);
        hits.set(docId, hit);
      }
    }
  });

  const known = new Set(base.map((c) => c.docId));
  const added: MatchCandidate[] = [];
  for (const [docId, hit] of hits) {
    if (known.has(docId)) continue;
    const original = docMatchInfo.get(docId);
    const satisfied = requiredWordIndices.every(
      (wordIndex) => hit.words.has(wordIndex) || original?.matchedWords.has(groupIndexByWord[wordIndex]!)
    );
    if (!satisfied) continue;
    added.push({
      aliasOnly: true,
      docId,
      score: original?.score ?? 0,
      coverage: new Set([...(original?.matchedTokenIds ?? []), ...hit.tokenIds]).size,
    });
  }
  return [...base, ...added];
}

/** フィールドマスクからフィールドを取得 */
function getFieldsFromMask(mask: number): TokenField[] {
  const fields: TokenField[] = [];
  if (mask & 1) fields.push('customer');
  if (mask & 2) fields.push('office');
  if (mask & 4) fields.push('documentType');
  if (mask & 8) fields.push('fileName');
  if (mask & 16) fields.push('date');
  return fields;
}

/** IDF（逆文書頻度）を計算 */
function calculateIdf(df: number, totalDocs: number): number {
  return Math.log((totalDocs + 1) / (df + 1));
}

/** 検索結果ドキュメントへの変換 (索引検索・日付範囲検索で共通) */
function toSearchResultDocument(
  docId: string,
  data: FirebaseFirestore.DocumentData,
  score: number
): SearchResultDocument {
  return {
    id: docId,
    fileName: data.fileName || '',
    ...(data.customerId ? { customerId: data.customerId as string } : {}),
    customerName: data.customerName || '',
    officeName: data.officeName || '',
    documentType: data.documentType || '',
    fileDate: data.fileDate?.toDate?.()?.toISOString?.().split('T')[0] || null,
    score: Math.round(score * 100) / 100,
  };
}

/**
 * 日付語のみのクエリ (Issue #984 段階2a)。search_index を使わず documents.fileDate の
 * UTC 範囲で答える。日付トークンは索引に持たない (ADR-0026)。
 *
 * - 既存の複合インデックス (status × fileDate) で `where status + fileDate 範囲 + orderBy
 *   fileDate desc` と count() を賄う。新しいインデックスは追加しない。
 * - 索引検索と同じ OOM ガード契約に合わせ、先頭 MAX_GETALL 件のみを対象にする。
 *   total > MAX_GETALL のとき truncated=true / actualMatchedCount=実件数、total=MAX_GETALL。
 *   深い offset (MAX_GETALL 以降) は約束しない。
 * - 並びは Firestore の native 順 (fileDate desc → docId desc)。limit(offset+limit) を
 *   ページごとに変えても先頭からの接頭辞が一致するため、同日内でもページ境界で重複・欠落しない
 *   (compareSearchResults で再ソートすると境界日の並びがページ間でずれる)。
 */
async function searchByDateRange(range: DateRangeMs, limit: number, offset: number): Promise<SearchResult> {
  const base = db
    .collection('documents')
    .where('status', '==', 'processed')
    .where('fileDate', '>=', Timestamp.fromMillis(range.startMs))
    .where('fileDate', '<', Timestamp.fromMillis(range.endMs));

  let matched: number;
  let snapshot: FirebaseFirestore.QuerySnapshot | null = null;
  try {
    matched = (await base.count().get()).data().count;
    if (matched > 0 && offset < Math.min(matched, MAX_GETALL)) {
      // 結果に使う 5 フィールドだけ読む (ocrResult 等の大きいフィールドで 256MiB を圧迫しない)
      snapshot = await base
        .orderBy('fileDate', 'desc')
        .select('fileName', 'customerId', 'customerName', 'officeName', 'documentType', 'fileDate')
        .limit(Math.min(offset + limit, MAX_GETALL))
        .get();
    }
  } catch (error) {
    // 複合インデックス (status × fileDate) が環境に未デプロイの場合は FAILED_PRECONDITION
    // (メッセージに作成 URL を含む)。原因に辿り着けるよう範囲・offset・limit と併せて記録する
    // (クエリ文字列は個人情報を含みうるため出力しない)。
    console.error('[searchDocuments] date range query failed', {
      startMs: range.startMs,
      endMs: range.endMs,
      offset,
      limit,
      error: String(error),
    });
    throw error;
  }
  if (matched === 0) {
    return { documents: [], total: 0, hasMore: false };
  }

  const total = Math.min(matched, MAX_GETALL);
  const truncated = matched > MAX_GETALL;
  const truncationFields = truncated
    ? { truncated: true as const, actualMatchedCount: matched }
    : {};

  if (offset >= total) {
    return { documents: [], total, hasMore: false, ...truncationFields };
  }

  const documents = (snapshot?.docs ?? [])
    .slice(offset, offset + limit)
    .map((doc) => toSearchResultDocument(doc.id, doc.data(), 0));

  return {
    documents,
    total,
    hasMore: offset + limit < total,
    ...truncationFields,
  };
}

/** 結果集合(絞り込み・並び順の確定後、ページ分割前のID列)を表す識別子 */
function computeResultSetId(orderedDocIds: string[]): string {
  return generateTokenId(orderedDocIds.join('|'));
}

/** 候補1件分(score は従来どおりの重み付き得点、coverage は当たったトークンの種類数) */
export interface MatchCandidate {
  /** 正式表記の読み替えだけで増えた候補。照合の上限で元の候補を押し出さないよう後に回す */
  aliasOnly?: boolean;
  docId: string;
  score: number;
  coverage: number;
}

/**
 * 完全一致の照合: 候補を「語の網羅率 → score → docId」の順に並べ、上限(MAX_MATCH_SCAN)まで
 * 必要なフィールドだけを分割取得して、全ての語が利用者名・事業所名・書類種別・ファイル名の
 * いずれかに(長音・表記差を揃えたうえで)含まれる書類を集める。
 *
 * 並べ方の意図: 語全体を含む書類は、その語のトークン(単語・断片)をほぼ全て持つため網羅率が高く、
 * 先頭に来る。score はトークン1つの語では IDF=0 で全件同点になり、完全一致と無関係なため使わない。
 * 打ち切りは件数基準のみ(時間基準にしない)で、同じ入力なら同じ結果になる(ページ間で変わらない)。
 */
export async function scanForExactMatches(
  candidates: MatchCandidate[],
  matchTexts: string[],
  dateRange: DateRangeMs | null,
  maxScan: number = MAX_MATCH_SCAN, // テストで上限を小さくするための引数。本番呼び出しは既定値
  aliases: ReadonlyArray<QueryWordAlias> = []
): Promise<{ matches: SortableSearchDoc[]; scanComplete: boolean }> {
  const ordered = [...candidates].sort(
    (a, b) => Number(a.aliasOnly ?? false) - Number(b.aliasOnly ?? false) || b.coverage - a.coverage || b.score - a.score || (a.docId < b.docId ? -1 : a.docId > b.docId ? 1 : 0)
  );
  const targets = ordered.slice(0, maxScan);
  const matches: SortableSearchDoc[] = [];

  for (let start = 0; start < targets.length; start += MATCH_FETCH_CHUNK) {
    const chunk = targets.slice(start, start + MATCH_FETCH_CHUNK);
    const refs = chunk.map((c) => db.collection('documents').doc(c.docId));
    const snapshots = await db.getAll(...refs, { fieldMask: [...MATCH_FETCH_FIELDS] });
    for (let i = 0; i < chunk.length; i++) {
      const snapshot = snapshots[i]!;
      if (!snapshot.exists) continue; // 孤児(documents 側で削除済み)
      const data = snapshot.data()!;
      // 分割元(複数利用者が混在した複合PDF)は完全一致としても返さない
      if (data.status === 'split' || data.isSplitSource === true) continue;
      const fileDateMs = safeToMillis(data.fileDate, chunk[i]!.docId, 'fileDate');
      if (dateRange && (fileDateMs === null || fileDateMs < dateRange.startMs || fileDateMs >= dateRange.endMs)) continue;

      const fields = [data.customerName, data.officeName, data.documentType, data.fileName].map((v) =>
        normalizeForMatch(typeof v === 'string' ? v : '')
      );
      // 語は、いずれかの項目に含まれるか、利用者の正式表記への読み替え(ADR-0034)で一致
      const customerId = typeof data.customerId === 'string' ? data.customerId : undefined;
      const customerName = typeof data.customerName === 'string' ? data.customerName : '';
      const matched = matchTexts.every(
        (text, w) => fields.some((f) => f.includes(text)) || aliases[w]?.matches(customerId, customerName)
      );
      if (!matched) continue;

      matches.push({
        docId: chunk[i]!.docId,
        score: chunk[i]!.score,
        fileDateMs,
        processedAtMs: safeToMillis(data.processedAt, chunk[i]!.docId, 'processedAt') ?? 0,
        data,
      });
    }
  }
  return { matches, scanComplete: ordered.length <= maxScan };
}

/**
 * ドキュメント検索 Callable Function
 */
export const searchDocuments = onCall<SearchRequest>(
  {
    region: 'asia-northeast1',
    memory: '256MiB',
    timeoutSeconds: 30,
    cors: true,
  },
  async (request): Promise<SearchResult> => {
    // 認証チェック
    if (!request.auth) {
      throw new HttpsError('unauthenticated', '認証が必要です');
    }
    const userDoc = await db.doc(`users/${request.auth.uid}`).get();
    if (!userDoc.exists) {
      throw new HttpsError('permission-denied', 'User not in whitelist');
    }

    const { query, limit = 20, offset = 0 } = request.data;

    // 入力検証
    if (!query || typeof query !== 'string') {
      throw new HttpsError('invalid-argument', '検索クエリが必要です');
    }

    if (query.length > 100) {
      throw new HttpsError('invalid-argument', '検索クエリが長すぎます（最大100文字）');
    }

    if (!Number.isInteger(limit) || limit < 1 || limit > 50) {
      throw new HttpsError('invalid-argument', 'limitは1-50の整数で指定してください');
    }

    // 日付範囲検索は Firestore の limit(offset + limit) を使うため、負値・非整数は
    // 内部エラーになる。索引検索と共通で入力段階で弾く。
    if (!Number.isInteger(offset) || offset < 0) {
      throw new HttpsError('invalid-argument', 'offsetは0以上の整数で指定してください');
    }

    // キャッシュチェック
    const useExactMatch = request.data.contract === CONTRACT_EXACT_MATCH;
    const cacheKey = getCacheKey(query, limit, offset, useExactMatch ? CONTRACT_EXACT_MATCH : 1);
    const cached = useExactMatch && request.data.noCache === true ? null : getFromCache(cacheKey);
    if (cached) {
      return cached;
    }

    // perf 計測開始 (cache miss 時のみ。Issue #402 段階1)
    const startMs = Date.now();

    // 日付語 (年・年月・年月日) は索引ではなく fileDate の範囲で答える (Issue #984 段階2a)。
    // 日付語を除いた残りの語だけを索引検索 (AND) に渡す。
    const dateFilters = extractDateFilters(query);
    if (dateFilters.isEmptyRange) {
      const empty: SearchResult = { documents: [], total: 0, hasMore: false };
      setCache(cacheKey, empty);
      return empty;
    }
    const dateRange = dateFilters.dateRange;

    // クエリを単語ごとにトークン化（AND検索用）
    // 候補取得用トークンと、完全一致の照合用文字列は、同じ分割から語ごとに対で作る
    const queryWords = tokenizeQueryWordsForMatch(dateFilters.remainingQuery);
    const wordsWithTokens = queryWords
      .map((w, wordIndex) => ({ wordIndex, tokens: useExactMatch ? w.lookupTokens : w.tokens }))
      .filter((w) => w.tokens.length > 0);
    const wordTokenGroups = wordsWithTokens.map((w) => w.tokens);
    if (wordTokenGroups.length === 0) {
      if (!dateRange) {
        return { documents: [], total: 0, hasMore: false };
      }
      // 日付語のみ: documents.fileDate の範囲クエリで答える
      const dateOnlyResult = await searchByDateRange(dateRange, limit, offset);
      // 日付語のほかに語があるのに、すべて索引用トークンを持たない(例: 「2026 東」の東)場合は、その語を
      // 照合できないまま日付だけで答えることになる。完全一致とは言えないので fuzzy として返す
      const result: SearchResult =
        useExactMatch && queryWords.length > 0
          ? { ...dateOnlyResult, matchMode: 'fuzzy', scanComplete: true }
          : dateOnlyResult;
      setCache(cacheKey, result);
      return result;
    }

    // 全トークンのIDを収集
    const allTokenIds: string[] = [];
    const tokenIdToWordIndex = new Map<string, number[]>(); // tokenId -> どの単語に属するか

    for (let wordIndex = 0; wordIndex < wordTokenGroups.length; wordIndex++) {
      const tokens = wordTokenGroups[wordIndex]!;
      for (const token of tokens) {
        const tokenId = generateTokenId(token);
        allTokenIds.push(tokenId);
        const existing = tokenIdToWordIndex.get(tokenId) || [];
        existing.push(wordIndex);
        tokenIdToWordIndex.set(tokenId, existing);
      }
    }

    // 重複除去
    const uniqueTokenIds = [...new Set(allTokenIds)];

    // 逆引きインデックスを取得
    const indexRefs = uniqueTokenIds.map(id => db.collection('search_index').doc(id));
    const indexSnapshots = await db.getAll(...indexRefs);

    // ドキュメントごとにマッチした単語とスコアを追跡
    const docMatchInfo = new Map<string, {
      score: number;
      matchedWords: Set<number>; // マッチした単語のインデックス
      matchedTokenIds: Set<string>; // マッチしたトークン(網羅率。完全一致の照合順に使う)
    }>();
    let totalDocs = 0;

    for (let i = 0; i < indexSnapshots.length; i++) {
      const snapshot = indexSnapshots[i];
      if (!snapshot.exists) continue;

      const indexData = snapshot.data() as SearchIndex;
      totalDocs = Math.max(totalDocs, indexData.df);
      const idf = calculateIdf(indexData.df, totalDocs || 1000);

      // このトークンがどの単語に属するか
      const tokenId = uniqueTokenIds[i]!;
      const wordIndices = tokenIdToWordIndex.get(tokenId) || [];

      // postingsを処理する関数
      const processPosting = (docId: string, posting: Posting) => {
        const fields = getFieldsFromMask(posting.fieldsMask);
        const fieldWeight = Math.max(...fields.map(f => FIELD_WEIGHTS[f]));
        const tokenScore = posting.score * idf * fieldWeight;

        const existing = docMatchInfo.get(docId);
        if (existing) {
          existing.score += tokenScore;
          existing.matchedTokenIds.add(tokenId);
          for (const wi of wordIndices) {
            existing.matchedWords.add(wi);
          }
        } else {
          const matchedWords = new Set<number>();
          for (const wi of wordIndices) {
            matchedWords.add(wi);
          }
          docMatchInfo.set(docId, { score: tokenScore, matchedWords, matchedTokenIds: new Set([tokenId]) });
        }
      };

      forEachPosting(snapshot, processPosting);
    }

    // AND検索: すべての単語にマッチしたドキュメントのみを結果に含める
    const requiredWordCount = wordTokenGroups.length;
    const filteredDocs = Array.from(docMatchInfo.entries())
      .filter(([, data]) => data.matchedWords.size === requiredWordCount)
      .map(([docId, data]) => ({ docId, score: data.score, coverage: data.matchedTokenIds.size }));

    // 正式表記の読み替え(ADR-0034、contract=2のみ)。読めないときは読み替え無しで続け、結果はキャッシュしない
    let aliases: QueryWordAlias[] = [];
    let aliasLoadFailed = false;
    let mastersExpiresAt: number | undefined;
    if (useExactMatch) {
      let masters: OfficialNameSource[] = [];
      try {
        const loaded = await loadOfficialNameMasters(request.data.noCache === true);
        masters = loaded.masters;
        aliasLoadFailed = loaded.stale;
        mastersExpiresAt = loaded.expiresAt;
      } catch (error) {
        aliasLoadFailed = true;
        console.error('[searchDocuments] official name load failed', { queryLength: query.length, error: String(error) });
      }
      aliases = buildQueryAliases(queryWords.map((w) => w.matchText), masters);
    }
    const remember = (result: SearchResult): void => {
      if (!aliasLoadFailed) setCache(cacheKey, result, mastersExpiresAt);
    };
    const groupIndexByWord: number[] = [];
    wordsWithTokens.forEach((w, groupIndex) => {
      groupIndexByWord[w.wordIndex] = groupIndex;
    });
    const exactCandidates = aliases.some((a) => a.lookupTokens.length > 0)
      ? await addAliasCandidates(
          filteredDocs,
          docMatchInfo,
          aliases,
          wordsWithTokens.map((w) => w.wordIndex),
          groupIndexByWord
        )
      : filteredDocs;

    if (exactCandidates.length === 0) {
      const result: SearchResult = { documents: [], total: 0, hasMore: false };
      remember(result);
      return result;
    }

    // 完全一致優先 (contract=2): 語全体が含まれる書類だけを返す。確認できた範囲に1件も無いときだけ、
    // 下の従来経路(語内の2文字断片のどれかが当たれば一致)にフォールバックする。
    // 従来候補は照合の結果から作らず、0件と判明した時点で従来の経路をそのまま使う(AC10・AC12の挙動と
    // truncated/actualMatchedCount の契約は不変)。
    let exactScanComplete = true;
    if (useExactMatch) {
      const scan = await scanForExactMatches(
        exactCandidates,
        queryWords.map((w) => w.matchText),
        dateRange,
        MAX_MATCH_SCAN,
        aliases
      );
      exactScanComplete = scan.scanComplete;
      if (scan.matches.length > 0) {
        const matches = scan.matches;
        // 多段ソート: fileDate desc nulls last → score desc → processedAt desc → docId asc
        matches.sort(compareSearchResults);
        const exactResult: SearchResult = {
          documents: matches.slice(offset, offset + limit).map(({ docId, score, data }) =>
            toSearchResultDocument(docId, data, score)
          ),
          total: matches.length,
          hasMore: offset + limit < matches.length,
          matchMode: 'exact',
          scanComplete: scan.scanComplete,
          resultSetId: computeResultSetId(matches.map((m) => m.docId)),
        };
        remember(exactResult);
        return exactResult;
      }
    }
    // 読み替えの候補しか無く、完全一致も無かった場合(緩い一致の対象は元の候補だけ)
    if (filteredDocs.length === 0) {
      // 読み替えの候補を一部しか確認していないときは「該当なし」と断定しない
      const result: SearchResult = {
        documents: [],
        total: 0,
        hasMore: false,
        matchMode: 'fuzzy',
        scanComplete: exactScanComplete,
        resultSetId: computeResultSetId([]),
      };
      remember(result);
      return result;
    }

    // OOM ガード暫定 (Issue #402 段階2)。256MiB Functions で getAll の戻りメモリを
    // 安全圏に抑えるため、マッチ全件が MAX_GETALL を超えた場合は score 降順で上位 N
    // 件のみ getAll する。fileDate ソートは MAX_GETALL 件の範囲内に限定 (= 全体ソート
    // の部分犠牲)。query は PII リスク (顧客名・ファイル名等) のため warn 出力に含めず
    // queryLength のみ記録 (段階1 perf ログと整合)。真の対応 (段階3 = posting に
    // fileDate 内包) は段階1 計測ログの N 分布データに基づき後続 Issue で判断する。
    const truncatedBeforeCount = filteredDocs.length;
    let truncated = false;
    if (truncatedBeforeCount > MAX_GETALL) {
      filteredDocs.sort((a, b) => b.score - a.score);
      filteredDocs.length = MAX_GETALL;
      truncated = true;
      console.warn('[searchDocuments] filteredDocs exceeds safe getAll limit', {
        queryLength: query.length,
        matchedCount: truncatedBeforeCount,
        limit: MAX_GETALL,
      });
    }

    // マッチ全件の documents を取得（fileDate / processedAt をソートキーに使用するため）
    // db.getAll() の戻り順は ref 渡し順と一致するため、filteredDocs と index で対応する
    const allDocRefs = filteredDocs.map(d => db.collection('documents').doc(d.docId));
    const allDocSnapshots = await db.getAll(...allDocRefs);

    const sortableDocs: SortableSearchDoc[] = [];
    const orphanedDocIds: string[] = [];
    let splitExcludedCount = 0;
    for (let i = 0; i < filteredDocs.length; i++) {
      const snapshot = allDocSnapshots[i]!;
      const docId = filteredDocs[i]!.docId;
      if (!snapshot.exists) {
        // search_index に posting が残っているが documents 側で削除済み（孤児）
        orphanedDocIds.push(docId);
        continue;
      }
      const data = snapshot.data()!;
      // Issue #810: 分割元ドキュメント(status='split')は他利用者情報が混在した
      // 複合PDFであり検索結果に露出させてはならない。onDocumentWriteSearchIndex
      // トリガー側でも新規遷移時にインデックス削除するが、遷移前に登録済みの
      // 滞留エントリを確実に除外するため取得後にも防御的にフィルタする。
      // isSplitSource=true は、再処理で status が processed に戻った分割元(別Issueで扱う既存の穴)。
      // 全文を読んでいる従来経路でも、読めるものは除外する
      if (data.status === 'split' || data.isSplitSource === true) {
        splitExcludedCount++;
        continue;
      }
      sortableDocs.push({
        docId,
        score: filteredDocs[i]!.score,
        fileDateMs: safeToMillis(data.fileDate, docId, 'fileDate'),
        processedAtMs: safeToMillis(data.processedAt, docId, 'processedAt') ?? 0,
        data,
      });
    }
    if (orphanedDocIds.length > 0) {
      console.warn(
        `[searchDocuments] Orphaned index entries detected: ${orphanedDocIds.length}/${filteredDocs.length}`,
        { queryLength: query.length, splitExcludedCount, sampleDocIds: orphanedDocIds.slice(0, 10) }
      );
    }

    // 日付語との混在クエリ: 候補 (MAX_GETALL 件以内) を fileDate の範囲でメモリ内フィルタ。
    // fileDate は documents 側にしか無く、切り詰め前には絞れないため、候補から日付に合う
    // 書類が漏れうる (truncated=true で通知。段階3 = posting に fileDate 内包は別判断)。
    // fileDate 不明 (null) は日付指定の検索に該当しない。
    const rangedDocs = dateRange
      ? sortableDocs.filter(
          (d) => d.fileDateMs !== null && d.fileDateMs >= dateRange.startMs && d.fileDateMs < dateRange.endMs
        )
      : sortableDocs;

    // 多段ソート: fileDate desc nulls last → score desc → processedAt desc → docId asc
    rangedDocs.sort(compareSearchResults);

    const total = rangedDocs.length;
    const paginatedDocs = rangedDocs.slice(offset, offset + limit);

    const documents: SearchResultDocument[] = paginatedDocs.map(({ docId, score, data }) =>
      toSearchResultDocument(docId, data, score)
    );

    const result: SearchResult = {
      documents,
      total,
      hasMore: offset + limit < total,
      // OOM ガード発動時のみ truncated / actualMatchedCount を露出 (Issue #402 段階2)。
      // silent loss 防止: FE は optional field として未読でも互換、follow-up PR でバナー表示。
      // 日付語との混在では、切り詰め前の候補数 (truncatedBeforeCount) は日付で絞る前の数で、
      // FE バナー「上位 {total} 件のみ表示（{actualMatchedCount} 件中）」が日付一致件数と
      // 誤読される。日付で絞った後の件数 (=total) を返す。切り詰めにより日付に合う書類が
      // 候補から漏れうる事実は truncated=true で維持する (件数の精緻化は段階3 = posting に
      // fileDate 内包で別判断)。
      ...(truncated && {
        truncated: true as const,
        actualMatchedCount: dateRange ? total : truncatedBeforeCount,
      }),
      // 完全一致優先 (contract=2) で完全一致が無く、従来の緩い一致を返した場合の付帯情報
      ...(useExactMatch && {
        matchMode: 'fuzzy' as const,
        scanComplete: exactScanComplete,
        resultSetId: computeResultSetId(rangedDocs.map((d) => d.docId)),
      }),
    };

    remember(result);

    // perf observability ログ (Issue #402 段階1)
    // 閾値超過時のみ出力。query 自体は PII リスク (顧客名・ファイル名等が含まれ得る) のため
    // queryLength のみ記録。N の分布・elapsedMs から OOM ガード移行判断 (#402 段階3) を行う。
    // matchedCount は OOM ガード暫定 (段階2) 発動後の値ではなく実マッチ件数 (truncatedBeforeCount)
    // を記録し、N 分布の正確な観測を継続する。truncated=true は段階2 ガード発動を示す。
    const elapsedMs = Date.now() - startMs;
    if (truncatedBeforeCount > 100 || elapsedMs > 1000) {
      console.info('[searchDocuments] perf', {
        queryLength: query.length,
        matchedCount: truncatedBeforeCount,
        fetchedCount: sortableDocs.length,
        orphanCount: orphanedDocIds.length,
        truncated,
        elapsedMs,
      });
    }

    return result;
  }
);

// ============================================
// インデックス更新ユーティリティ
// ============================================

/**
 * ドキュメントの検索インデックスを更新
 *
 * @param docId ドキュメントID
 * @param tokens トークン情報配列
 */
export async function updateSearchIndex(
  docId: string,
  tokens: Array<{ token: string; field: TokenField; weight: number }>
): Promise<void> {
  const batch = db.batch();
  const now = Timestamp.now();

  // フィールドをマスクに変換
  const fieldToMask: Record<TokenField, number> = {
    customer: 1,
    office: 2,
    documentType: 4,
    fileName: 8,
    date: 16,
  };

  // トークンごとにインデックスを更新
  const tokenMap = new Map<string, { score: number; fieldsMask: number }>();

  for (const { token, field, weight } of tokens) {
    const tokenId = generateTokenId(token);
    const existing = tokenMap.get(tokenId);
    if (existing) {
      existing.score += weight;
      existing.fieldsMask |= fieldToMask[field];
    } else {
      tokenMap.set(tokenId, {
        score: weight,
        fieldsMask: fieldToMask[field],
      });
    }
  }

  for (const [tokenId, data] of tokenMap) {
    const indexRef = db.collection('search_index').doc(tokenId);
    batch.set(
      indexRef,
      {
        updatedAt: now,
        [`postings.${docId}`]: {
          score: data.score,
          fieldsMask: data.fieldsMask,
          updatedAt: now,
        },
        df: FieldValue.increment(0),  // 初回作成時のみカウント
      },
      { merge: true }
    );
  }

  await batch.commit();
}

/**
 * ドキュメントの検索インデックスを削除
 *
 * @param docId ドキュメントID
 * @param tokenIds 削除するトークンIDのリスト
 */
export async function removeFromSearchIndex(
  docId: string,
  tokenIds: string[]
): Promise<void> {
  const batch = db.batch();

  for (const tokenId of tokenIds) {
    const indexRef = db.collection('search_index').doc(tokenId);
    batch.update(indexRef, {
      [`postings.${docId}`]: FieldValue.delete(),
      df: FieldValue.increment(-1),
    });
  }

  await batch.commit();
}
