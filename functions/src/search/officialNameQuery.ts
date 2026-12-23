/**
 * 検索語の正式表記(officialName)への読み替え(ADR-0034)。
 *
 * 索引と書類の利用者名は保存名(新字体)なので、旧字体の語はそのままでは当たらない。
 * 語が正式表記に含まれ、保存名には含まれないときだけ、「利用者名がその保存名」の書類も
 * その語に一致したとみなす。事業所名・ファイル名の照合には効かせない。
 */

import { getFirestore } from 'firebase-admin/firestore';
import { normalizeForMatch, tokenizeQueryWordsForMatch } from '../utils/tokenizer';

export interface OfficialNameMaster {
  name: string;
  officialName: string;
}

export interface QueryWordAlias {
  /** この語に一致したとみなす利用者名(normalizeForMatch済み) */
  nameKeys: Set<string>;
  /** 候補を索引から引くためのトークン */
  lookupTokens: string[];
}

const CACHE_TTL_MS = 10 * 60 * 1000;
let cache: { masters: OfficialNameMaster[]; expiresAt: number } | null = null;

export function invalidateOfficialNameCache(): void {
  cache = null;
}

/** 正式表記を持つ利用者だけを読む。失敗は呼出元へ投げる(失敗結果はキャッシュしない) */
export async function loadOfficialNameMasters(bypassCache: boolean): Promise<OfficialNameMaster[]> {
  if (!bypassCache && cache && Date.now() <= cache.expiresAt) return cache.masters;
  const snapshot = await getFirestore()
    .collection('masters/customers/items')
    .where('officialName', '>', '')
    .select('name', 'officialName')
    .get();
  const masters = snapshot.docs
    .map((d) => d.data())
    .filter((d): d is OfficialNameMaster => typeof d.name === 'string' && typeof d.officialName === 'string');
  cache = { masters, expiresAt: Date.now() + CACHE_TTL_MS };
  return masters;
}

/** 検索語(normalizeForMatch済み)ごとの読み替え。戻り値の並びは matchTexts と同じ */
export function buildQueryAliases(
  matchTexts: readonly string[],
  masters: readonly OfficialNameMaster[]
): QueryWordAlias[] {
  const normalized = masters.map((m) => ({
    raw: m.name,
    name: normalizeForMatch(m.name),
    official: normalizeForMatch(m.officialName),
  }));
  return matchTexts.map((text) => {
    const hits = normalized.filter((m) => m.name && m.official.includes(text) && !m.name.includes(text));
    return {
      nameKeys: new Set(hits.map((m) => m.name)),
      lookupTokens: [
        ...new Set(hits.flatMap((m) => tokenizeQueryWordsForMatch(m.raw).flatMap((w) => w.lookupTokens))),
      ],
    };
  });
}
