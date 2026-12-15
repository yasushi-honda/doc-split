/**
 * 検索トークナイザー
 *
 * メタデータ検索用のトークン生成ユーティリティ
 * - bi-gram生成
 * - キーワード抽出
 * - 日付トークン生成
 * - 正規化処理
 */

import { convertFullWidthToHalfWidth } from './textNormalizer';
import { extractFilenameInfo } from './extractors';

/** トークン情報 */
export interface TokenInfo {
  token: string;
  field: TokenField;
  weight: number;
}

/** トークンのフィールド種別 */
export type TokenField = 'customer' | 'office' | 'documentType' | 'date' | 'fileName';

/** フィールド別の重み（検索スコア計算用） */
export const FIELD_WEIGHTS: Record<TokenField, number> = {
  customer: 3,
  office: 2,
  documentType: 2,
  date: 2,
  fileName: 1,
};

/** ストップワード（検索対象外の一般的な単語） */
const STOP_WORDS = new Set([
  'の', 'に', 'は', 'を', 'が', 'と', 'で', 'て', 'から', 'まで',
  'です', 'ます', 'ある', 'いる', 'する', 'なる',
  '様', '殿', '御中',
  'pdf', 'PDF',
]);

/** 最小トークン長 */
const MIN_TOKEN_LENGTH = 2;

/** 最大トークン数（1フィールドあたり） */
const MAX_TOKENS_PER_FIELD = 20;

/**
 * 日付形のトークン (YYYY / YYYY-MM / YYYY-MM-DD)。年は 2000〜2099 に限定する。
 * search/dateQuery.ts が日付語として認識する範囲と必ず一致させること
 * （不一致だと、索引から除外された日付が範囲検索にも載らず 0 件になる。tokenizer.test.ts で固定）。
 */
const DATE_TOKEN_RE = /^20\d{2}(-(0[1-9]|1[0-2])(-(0[1-9]|[12]\d|3[01]))?)?$/;

/** 数字と `_` だけの 1〜2 文字 (`20` `02` `26` `60` `_2` `0_` 等。改名規則の YYYYMMDD 由来の bigram) */
const SHORT_NUMERIC_TOKEN_RE = /^[0-9_]{1,2}$/;

/**
 * 検索索引に登録しない（クエリでも使わない）トークンか。
 *
 * 日付由来のトークンは全書類の postings を抱えて Firestore の 1MiB 上限に達する
 * (Issue #984、ADR-0026)。日付語は documents.fileDate の範囲クエリで答える。
 * トークン文字列で判定する（tokenId は 32bit ハッシュで衝突するため、ID では正当な語を巻き込む）。
 */
export function isExcludedToken(token: string): boolean {
  return DATE_TOKEN_RE.test(token) || SHORT_NUMERIC_TOKEN_RE.test(token);
}

/**
 * テキストを検索用に正規化
 *
 * @param text 正規化対象テキスト
 * @returns 正規化後のテキスト
 */
export function normalizeForSearch(text: string): string {
  if (!text) return '';

  let normalized = convertFullWidthToHalfWidth(text);

  // 空白・記号を正規化
  normalized = normalized
    .replace(/[\s\u3000]+/g, ' ')  // 連続空白を1つに
    .replace(/[・．.。、，,]/g, ' ')  // 句読点をスペースに
    .replace(/[-－ー]/g, '')  // ハイフン・長音除去
    .replace(/[「」『』【】（）()[\]]/g, ' ')  // 括弧をスペースに
    .toLowerCase()
    .trim();

  return normalized;
}

/**
 * bi-gramトークンを生成
 *
 * @param text 対象テキスト
 * @returns bi-gramトークン配列
 */
export function generateBigrams(text: string): string[] {
  const normalized = normalizeForSearch(text);
  if (normalized.length < MIN_TOKEN_LENGTH) return [];

  const bigrams: string[] = [];
  const chars = [...normalized].filter(c => c !== ' ');  // 空白を除去

  for (let i = 0; i < chars.length - 1; i++) {
    const bigram = chars[i] + chars[i + 1];
    if (!STOP_WORDS.has(bigram)) {
      bigrams.push(bigram);
    }
  }

  // 重複除去
  return [...new Set(bigrams)];
}

/**
 * キーワードトークンを生成（単語単位）
 *
 * @param text 対象テキスト
 * @returns キーワードトークン配列
 */
export function generateKeywords(text: string): string[] {
  const normalized = normalizeForSearch(text);
  if (!normalized) return [];

  // スペースで分割
  const words = normalized.split(/\s+/).filter(w => w.length >= MIN_TOKEN_LENGTH);

  // ストップワード除去
  const keywords = words.filter(w => !STOP_WORDS.has(w));

  // 重複除去
  return [...new Set(keywords)];
}

/**
 * 日付トークンを生成
 *
 * @param date 日付オブジェクト
 * @returns 日付トークン配列（YYYY, YYYY-MM, YYYY-MM-DD）
 */
export function generateDateTokens(date: Date | null): string[] {
  if (!date || !(date instanceof Date) || isNaN(date.getTime())) {
    return [];
  }

  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');

  return [
    String(year),  // YYYY
    `${year}-${month}`,  // YYYY-MM
    `${year}-${month}-${day}`,  // YYYY-MM-DD
  ];
}

/**
 * 日付文字列からトークンを生成
 *
 * @param dateStr 日付文字列（YYYY/MM/DD, YYYY-MM-DD, YYYY年MM月, YYYY年MM月DD日 など）
 * @returns 日付トークン配列
 */
export function generateDateTokensFromString(dateStr: string | null): string[] {
  if (!dateStr) return [];

  // YYYY/MM/DD または YYYY-MM-DD 形式を解析
  const match = dateStr.match(/(\d{4})[\/\-](\d{1,2})[\/\-](\d{1,2})/);
  if (match) {
    const year = parseInt(match[1]!, 10);
    const month = parseInt(match[2]!, 10);
    const day = parseInt(match[3]!, 10);
    return generateDateTokens(new Date(year, month - 1, day));
  }

  // YYYY年MM月DD日 形式
  const jpFullMatch = dateStr.match(/(\d{4})年(\d{1,2})月(\d{1,2})日/);
  if (jpFullMatch) {
    const year = parseInt(jpFullMatch[1]!, 10);
    const month = parseInt(jpFullMatch[2]!, 10);
    const day = parseInt(jpFullMatch[3]!, 10);
    return generateDateTokens(new Date(year, month - 1, day));
  }

  // YYYY年MM月 形式（日なし）- 月の最初の日として扱う
  const jpMonthMatch = dateStr.match(/(\d{4})年(\d{1,2})月/);
  if (jpMonthMatch) {
    const year = parseInt(jpMonthMatch[1]!, 10);
    const month = parseInt(jpMonthMatch[2]!, 10);
    // 年月トークンを直接生成（日は含まない）
    const monthStr = String(month).padStart(2, '0');
    return [
      String(year),  // YYYY
      `${year}-${monthStr}`,  // YYYY-MM
    ];
  }

  // YYYY/MM 形式（日なし）
  const slashMonthMatch = dateStr.match(/(\d{4})\/(\d{1,2})(?!\/\d)/);
  if (slashMonthMatch) {
    const year = parseInt(slashMonthMatch[1]!, 10);
    const month = parseInt(slashMonthMatch[2]!, 10);
    const monthStr = String(month).padStart(2, '0');
    return [
      String(year),  // YYYY
      `${year}-${monthStr}`,  // YYYY-MM
    ];
  }

  return [];
}

/**
 * ドキュメントメタデータからトークンを生成
 *
 * @param metadata ドキュメントメタデータ
 * @returns トークン情報配列
 */
export interface DocumentMetadata {
  customerName?: string | null;
  officeName?: string | null;
  documentType?: string | null;
  fileDate?: Date | null;
  fileName?: string | null;
}

export function generateDocumentTokens(metadata: DocumentMetadata): TokenInfo[] {
  const tokens: TokenInfo[] = [];

  // 顧客名トークン
  if (metadata.customerName) {
    const customerTokens = generateFieldTokens(metadata.customerName, 'customer');
    tokens.push(...customerTokens.slice(0, MAX_TOKENS_PER_FIELD));
  }

  // 事業所名トークン
  if (metadata.officeName) {
    const officeTokens = generateFieldTokens(metadata.officeName, 'office');
    tokens.push(...officeTokens.slice(0, MAX_TOKENS_PER_FIELD));
  }

  // 書類種別トークン
  if (metadata.documentType) {
    const docTypeTokens = generateFieldTokens(metadata.documentType, 'documentType');
    tokens.push(...docTypeTokens.slice(0, MAX_TOKENS_PER_FIELD));
  }

  // 日付トークンは索引に持たない (Issue #984 段階2a)。日付語は fileDate の範囲クエリで答える。
  // metadata.fileDate は互換のため受け取るが、トークン生成には使わない。

  // ファイル名トークン（Issue #680: 生fileNameでなくextractFilenameInfo()のprefix経由。
  // fax gateway命名規則(`{prefix}-L{レーン番号}-{YYYYMMDDHHMMSS}.pdf`)の時刻断片を除去し、
  // prefixTypeが'office_name'(日本語テキスト)の場合のみbigram化する。'phone_number'/
  // 'document_id'/'unknown'は短い数字bigramが検索汚染源になりやすいためkeywordのみ）
  if (metadata.fileName) {
    const { prefix, prefixType } = extractFilenameInfo(metadata.fileName);
    const fileNameTokens = generateFieldTokens(prefix, 'fileName', {
      includeBigrams: prefixType === 'office_name',
    });
    tokens.push(...fileNameTokens.slice(0, MAX_TOKENS_PER_FIELD));
  }

  return tokens;
}

/**
 * フィールド値からトークンを生成（bi-gram + キーワード）
 *
 * @param value フィールド値
 * @param field フィールド種別
 * @param options.includeBigrams bi-gramトークンも生成するか（既定true）。Issue #680:
 *   fileNameのdocument_id/phone_number/unknown prefixは短い数字bigramが検索インデックス
 *   肥大化の汚染源になりやすいため、呼び出し側でfalseを渡してkeywordのみにする
 * @returns トークン情報配列
 */
function generateFieldTokens(
  value: string,
  field: TokenField,
  options: { includeBigrams?: boolean } = {}
): TokenInfo[] {
  const { includeBigrams = true } = options;
  const tokens: TokenInfo[] = [];
  const weight = FIELD_WEIGHTS[field];

  // キーワードトークン
  const keywords = generateKeywords(value);
  for (const keyword of keywords) {
    if (isExcludedToken(keyword)) continue;
    tokens.push({ token: keyword, field, weight });
  }

  // bi-gramトークン（キーワードより低い重み）
  if (includeBigrams) {
    const bigrams = generateBigrams(value);
    for (const bigram of bigrams) {
      if (isExcludedToken(bigram)) continue;
      tokens.push({ token: bigram, field, weight: weight * 0.5 });
    }
  }

  return tokens;
}

/**
 * 検索クエリからトークンを生成
 *
 * @param query 検索クエリ
 * @returns トークン配列
 */
export function tokenizeQuery(query: string): string[] {
  if (!query) return [];

  const normalized = normalizeForSearch(query);
  const tokens: string[] = [];

  // キーワードトークン
  const keywords = generateKeywords(normalized);
  tokens.push(...keywords);

  // bi-gramトークン
  const bigrams = generateBigrams(normalized);
  tokens.push(...bigrams);

  // 日付トークン（クエリに日付が含まれる場合）
  const dateTokens = generateDateTokensFromString(query);
  tokens.push(...dateTokens);

  // 重複除去
  return [...new Set(tokens)];
}

/**
 * 完全一致優先の照合用に、テキストを正規化する。
 *
 * `normalizeForSearch` は長音(ー)とハイフン類を**除去**するため、「ピース」と「ピス」が同じに
 * なってしまう(索引・候補取得にはそれで良いが、完全一致の判定には使えない)。ここでは
 * 長音・ハイフン・ダッシュ・マイナス類を「ー」に**統一して残し**、空白・句読点・括弧だけを除く。
 * NFKC で半角カナ・全角英数・互換文字も揃える。
 */
export function normalizeForMatch(text: string): string {
  if (!text) return '';
  return text
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[-\u2010-\u2015\u2212\u30fc\uff0d\uff70]/g, 'ー')
    .replace(/[\s・.。、,，()[\]「」『』【】]/g, '');
}

/** 検索クエリの1語分: 候補取得用トークンと、完全一致の照合用文字列 */
export interface QueryWordForMatch {
  /** 候補取得(索引引き)に使うトークン。1文字語・除外トークンのみの語では空になる */
  tokens: string[];
  /**
   * 候補取得(契約2)用トークン。`tokens` に加え、NFKC・ハイフン類統一をかけた表記からも作る
   * (半角カナ「ﾋﾟｰｽ」や別種のダッシュ「ピ—ス」でも、全角の索引トークンに当たるようにする)
   */
  lookupTokens: string[];
  /** 照合用に正規化した語(長音を残す) */
  matchText: string;
}

/**
 * 検索クエリを語ごとに分け、候補取得用トークンと照合用文字列を**対で**返す。
 *
 * 語の分け方は `normalizeForSearch` と同じ(全角半角変換のあと、空白・句読点・括弧で分割。長音・ハイフンは
 * 分割に影響しない)。候補取得と照合で語数・対応がずれないよう、同じ分割から両方を作る。
 * トークンが空になる語(1文字語・日付形の除外トークンのみ)も、照合用の語としては残す
 * (落とすと「ピース 東」の東を無視して「ピース西」が完全一致になってしまう)。
 * 長音・ハイフンだけの語など、正規化すると空になる語は除く。
 */
export function tokenizeQueryWordsForMatch(query: string): QueryWordForMatch[] {
  if (!query) return [];

  // 語の分割のみ。normalizeForSearch は長音・ハイフンを除去するだけで空白は増減させないため、
  // 同じ文字種の区切りで分ければ tokenizeQueryByWords の語と一致する
  const segments = convertFullWidthToHalfWidth(query)
    .replace(/[\s\u3000]+/g, ' ')
    .replace(/[・．.。、，,]/g, ' ')
    .replace(/[「」『』【】（）()[\]]/g, ' ')
    .split(/\s+/)
    .filter((w) => w.length > 0);

  const result: QueryWordForMatch[] = [];
  for (const segment of segments) {
    const normalized = normalizeForSearch(segment);
    if (!normalized) continue; // 長音・ハイフンだけの語

    const wordTokens: string[] = [];
    // 単語自体（2文字以上）
    if (normalized.length >= MIN_TOKEN_LENGTH && !STOP_WORDS.has(normalized)) {
      wordTokens.push(normalized);
    }
    // bi-gramトークン
    wordTokens.push(...generateBigrams(normalized));
    // 日付語は search/dateQuery.ts が fileDate の範囲で処理する。索引に無い除外トークンは引かない
    const tokens = [...new Set(wordTokens)].filter((t) => !isExcludedToken(t));

    const matchText = normalizeForMatch(segment);
    // 照合用に正規化した表記からも候補取得トークンを作る(表記ゆれ吸収)
    const altNormalized = normalizeForSearch(matchText);
    const altTokens: string[] = [];
    if (altNormalized && altNormalized !== normalized) {
      if (altNormalized.length >= MIN_TOKEN_LENGTH && !STOP_WORDS.has(altNormalized)) {
        altTokens.push(altNormalized);
      }
      altTokens.push(...generateBigrams(altNormalized));
    }
    const lookupTokens = [...new Set([...tokens, ...altTokens.filter((t) => !isExcludedToken(t))])];

    result.push({ tokens, lookupTokens, matchText });
  }
  return result.filter((w) => w.matchText.length > 0);
}

/**
 * 検索クエリを単語ごとにトークン化（AND検索用）
 *
 * @param query 検索クエリ
 * @returns 単語ごとのトークン配列（外側配列=単語、内側配列=その単語のトークン）
 */
export function tokenizeQueryByWords(query: string): string[][] {
  return tokenizeQueryWordsForMatch(query)
    .map((w) => w.tokens)
    .filter((tokens) => tokens.length > 0);
}

/**
 * トークンIDを生成（FirestoreドキュメントID用）
 *
 * @param token トークン文字列
 * @returns トークンID（ハッシュ）
 */
export function generateTokenId(token: string): string {
  // シンプルなハッシュ関数（本番ではcrypto.createHashを使用可能）
  let hash = 0;
  for (let i = 0; i < token.length; i++) {
    const char = token.charCodeAt(i);
    hash = ((hash << 5) - hash) + char;
    hash = hash & hash;  // 32bit整数に変換
  }
  // 負の値を正の値に変換してhex文字列に
  const positiveHash = hash >>> 0;
  return positiveHash.toString(16).padStart(8, '0');
}

/**
 * トークン配列からハッシュを生成（idempotent用）
 *
 * @param tokens トークン配列
 * @returns ハッシュ文字列
 */
export function generateTokensHash(tokens: TokenInfo[]): string {
  const sortedTokens = tokens
    .map(t => t.token)
    .sort()
    .join('|');
  return generateTokenId(sortedTokens);
}
