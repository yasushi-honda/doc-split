/**
 * 検索語の正式表記(officialName)への読み替え(ADR-0034)。
 *
 * 索引と書類の利用者名は保存名(新字体)なので、旧字体の語はそのままでは当たらない。
 * 画面に出る正式表記(表示と同じ解決規則)に語が含まれ、保存名には含まれない書類を、
 * その語に一致したとみなす。事業所名・ファイル名の照合には効かせない。
 */

import { getFirestore } from 'firebase-admin/firestore';
import { buildOfficialNameResolver, type OfficialNameSource } from '../../../shared/customerOfficialName';
import { normalizeForMatch, tokenizeQueryWordsForMatch } from '../utils/tokenizer';

export interface QueryWordAlias {
  /** この書類の利用者が、読み替えでこの語に一致するか */
  matches: (customerId: string | undefined, customerName: string) => boolean;
  /** 候補を索引から引くためのトークン */
  lookupTokens: string[];
}

const CACHE_TTL_MS = 10 * 60 * 1000;
let cache: { masters: OfficialNameSource[]; expiresAt: number } | null = null;

export function invalidateOfficialNameCache(): void {
  cache = null;
}

/**
 * 利用者の名前と正式表記を読む。同姓同名を画面と同じに扱うため、正式表記の無い利用者も読む。
 * 読み直しに失敗したら直前の一覧を stale: true で返す(呼出元は結果をキャッシュしない)。
 * 直前の一覧も無ければ失敗を投げる。
 */
export async function loadOfficialNameMasters(
  bypassCache: boolean
): Promise<{ masters: OfficialNameSource[]; stale: boolean }> {
  if (!bypassCache && cache && Date.now() <= cache.expiresAt) return { masters: cache.masters, stale: false };
  let snapshot: FirebaseFirestore.QuerySnapshot;
  try {
    snapshot = await getFirestore().collection('masters/customers/items').select('name', 'officialName').get();
  } catch (error) {
    if (!cache) throw error;
    console.error('[searchDocuments] official name reload failed, using previous list', { error: String(error) });
    return { masters: cache.masters, stale: true };
  }
  const masters = snapshot.docs.map((d) => ({ id: d.id, name: d.get('name'), officialName: d.get('officialName') }));
  cache = { masters, expiresAt: Date.now() + CACHE_TTL_MS };
  return { masters, stale: false };
}

/** 検索語(normalizeForMatch済み)ごとの読み替え。戻り値の並びは matchTexts と同じ */
export function buildQueryAliases(
  matchTexts: readonly string[],
  masters: readonly OfficialNameSource[]
): QueryWordAlias[] {
  const resolve = buildOfficialNameResolver(masters);
  const named = masters.flatMap((m) =>
    typeof m.name === 'string' && typeof m.officialName === 'string' && m.officialName
      ? [{ raw: m.name, name: normalizeForMatch(m.name), official: normalizeForMatch(m.officialName) }]
      : []
  );
  // 索引の2文字断片は空白を除いて作られる。「林 恵」は語ごとでは1文字ずつになり何も引けないため、詰めた形も引く
  const tokensOf = (value: string) => tokenizeQueryWordsForMatch(value).flatMap((w) => w.lookupTokens);

  return matchTexts.map((text) => {
    const hits = named.filter((m) => m.name && m.official.includes(text) && !m.name.includes(text));
    return {
      lookupTokens: [...new Set(hits.flatMap((m) => [...tokensOf(m.raw), ...tokensOf(m.raw.replace(/\s+/g, ''))]))],
      matches: (customerId, customerName) => {
        if (hits.length === 0 || normalizeForMatch(customerName).includes(text)) return false;
        const official = resolve(customerId, customerName);
        return official !== undefined && normalizeForMatch(official).includes(text);
      },
    };
  });
}
