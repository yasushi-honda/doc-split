/**
 * 利用者IDで1件だけ読んで正式表記を解決する(ADR-0034)。全件を持たない生成箇所用。
 * ファイル名の表記だけの違いなので、読めなければ保存名で続ける。
 */
import type { Firestore } from 'firebase-admin/firestore';
import { buildOfficialNameResolver } from '../../../shared/customerOfficialName';
import { MASTER_PATHS } from './masterPaths';

export async function resolveOfficialNameById(
  db: Firestore,
  customerId: string | null | undefined,
  customerName: string
): Promise<string | undefined> {
  // IDの無いものは解決しない(分割後の書類はOCRで作り直される)
  if (!customerId) return undefined;
  try {
    const snap = await db.doc(`${MASTER_PATHS.customers}/${customerId}`).get();
    if (!snap.exists) return undefined;
    const master = { id: customerId, name: snap.get('name'), officialName: snap.get('officialName') };
    return buildOfficialNameResolver([master])(customerId, customerName);
  } catch (error) {
    console.warn('[resolveOfficialNameById] failed to read customer master', { customerId, error: String(error) });
    return undefined;
  }
}
