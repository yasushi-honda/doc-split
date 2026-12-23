/**
 * 利用者名の正式表記(officialName)の解決(ADR-0034)。画面とBEで共用する純粋関数。
 * 表示・ファイル名にだけ使い、照合・同姓同名判定・保存値には使わない。
 * 迷う場合は undefined(呼出側は customerName のまま)にして、別人の名前を出さない。
 */
import { stripInternalSpaces } from './customerIdentity';

export interface OfficialNameSource {
  id: string;
  name?: unknown;
  officialName?: unknown;
}

export type OfficialNameResolver = (
  customerId: string | null | undefined,
  customerName: string | null | undefined
) => string | undefined;

const nameKey = (value: unknown): string =>
  typeof value === 'string' ? stripInternalSpaces(value.trim()) : '';

export function buildOfficialNameResolver(masters: readonly OfficialNameSource[]): OfficialNameResolver {
  const byId = new Map<string, OfficialNameSource>();
  const byName = new Map<string, OfficialNameSource[]>();
  for (const master of masters) {
    byId.set(master.id, master);
    const key = nameKey(master.name);
    if (!key) continue;
    const group = byName.get(key);
    if (group) group.push(master);
    else byName.set(key, [master]);
  }

  return (customerId, customerName) => {
    const key = nameKey(customerName);
    if (!key) return undefined;
    let master: OfficialNameSource | undefined;
    if (customerId) {
      master = byId.get(customerId);
      if (master && nameKey(master.name) !== key) return undefined;
    } else {
      // IDの無い書類だけ、同名が1人に定まれば解決する
      const group = byName.get(key);
      master = group?.length === 1 ? group[0] : undefined;
    }
    return typeof master?.officialName === 'string' && master.officialName ? master.officialName : undefined;
  };
}
