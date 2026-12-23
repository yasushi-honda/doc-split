/**
 * 全件を持たない生成箇所(分割)用の正式表記の解決(ADR-0034)。同じ名前の利用者を最大2件と、
 * 指定IDの1件だけを読む。ファイル名の表記だけの違いなので、読めなければ保存名で続ける。
 */
import type { Firestore } from 'firebase-admin/firestore';
import { buildOfficialNameResolver } from '../../../shared/customerOfficialName';
import { MASTER_PATHS } from './masterPaths';

export async function resolveOfficialNameById(
  db: Firestore,
  customerId: string | null | undefined,
  customerName: string,
  customerConfirmed: boolean
): Promise<string | undefined> {
  if (!customerName) return undefined;
  try {
    // 画面が名前の先頭一致でIDを補うことがあるため、同姓同名かどうかも確かめる
    const [sameName, byId] = await Promise.all([
      db.collection(MASTER_PATHS.customers).where('name', '==', customerName).limit(2).get(),
      customerId ? db.doc(`${MASTER_PATHS.customers}/${customerId}`).get() : undefined,
    ]);
    const docs = new Map(sameName.docs.map((d) => [d.id, d]));
    if (byId?.exists) docs.set(byId.id, byId as FirebaseFirestore.QueryDocumentSnapshot);
    const masters = [...docs.values()].map((d) => ({ id: d.id, name: d.get('name'), officialName: d.get('officialName') }));
    return buildOfficialNameResolver(masters)(customerId, customerName, customerConfirmed);
  } catch (error) {
    console.warn('[resolveOfficialNameById] failed to read customer master', { customerId, error: String(error) });
    return undefined;
  }
}
