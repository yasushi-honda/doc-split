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
  let snapshot: FirebaseFirestore.QuerySnapshot;
  try {
    snapshot = await getFirestore()
      .collection('masters/customers/items')
      .where('officialName', '>', '')
      .select('name', 'officialName')
      .get();
  } catch (error) {
    // 直前に読めた一覧があれば、読み替えを止めずにそれを使う
    if (!cache) throw error;
    console.error('[searchDocuments] official name reload failed, using previous list', { error: String(error) });
    return cache.masters;
  }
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
    // 索引の2文字断片は空白を除いて作られる。「林 恵」は語ごとでは1文字ずつになり何も引けないため、詰めた形も引く
    const tokensOf = (value: string) => tokenizeQueryWordsForMatch(value).flatMap((w) => w.lookupTokens);
    return {
      nameKeys: new Set(hits.map((m) => m.name)),
      lookupTokens: [...new Set(hits.flatMap((m) => [...tokensOf(m.raw), ...tokensOf(m.raw.replace(/\s+/g, ''))]))],
    };
  });
}
