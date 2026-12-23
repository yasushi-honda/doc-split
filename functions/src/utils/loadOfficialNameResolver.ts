/**
 * 利用者の名前と正式表記だけを読んで解決関数を作る(ADR-0034)。分割の表示ファイル名用。
 * 空白の違いを含む同姓同名を見分けるため、全件を読む(分割1回につき1度)。
 * ファイル名の表記だけの違いなので、読めなければ保存名で続ける。
 */
import type { Firestore } from 'firebase-admin/firestore';
import { buildOfficialNameResolver, type OfficialNameResolver } from '../../../shared/customerOfficialName';
import { MASTER_PATHS } from './masterPaths';

export async function loadOfficialNameResolver(db: Firestore): Promise<OfficialNameResolver> {
  try {
    const snapshot = await db.collection(MASTER_PATHS.customers).select('name', 'officialName').get();
    return buildOfficialNameResolver(
      snapshot.docs.map((d) => ({ id: d.id, name: d.get('name'), officialName: d.get('officialName') }))
    );
  } catch (error) {
    console.warn('[loadOfficialNameResolver] failed to read customer masters', { error: String(error) });
    return () => undefined;
  }
}
