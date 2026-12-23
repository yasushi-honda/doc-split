#!/usr/bin/env ts-node
/**
 * 利用者名の旧字体対応(kanameone相談⑤)の事前調査(read-only、出力は件数のみ)
 *
 * GitHub Actions "Run Operations Script" から実行する(script: audit-customer-official-name)。
 */
import * as admin from 'firebase-admin';
import { auditCustomerOfficialName, summarizeDriveSettings } from './lib/customerOfficialNameAudit';

const projectId = process.env.FIREBASE_PROJECT_ID;
if (!projectId) {
  console.error('FIREBASE_PROJECT_ID を設定してください');
  process.exit(1);
}

admin.initializeApp({ projectId });
const db = admin.firestore();

async function main(): Promise<void> {
  const [masters, documents, drive, features] = await Promise.all([
    db.collection('masters/customers/items').select('name', 'aliases', 'officialName', 'furigana').get(),
    db.collection('documents').select('customerId', 'customerName', 'careManager', 'driveFileId').get(),
    db.doc('settings/drive').get(),
    db.doc('settings/features').get(),
  ]);

  const result = auditCustomerOfficialName(
    masters.docs.map((d) => ({ id: d.id, ...d.data() })),
    documents.docs.map((d) => d.data()),
  );

  console.log(
    JSON.stringify(
      {
        projectId,
        documentsTotal: documents.size,
        ...result,
        settings: summarizeDriveSettings(drive.data() ?? {}, features.data() ?? {}),
      },
      null,
      2,
    ),
  );
}

main().catch((error: unknown) => {
  // 例外のメッセージに書類の内容が含まれうるため、種類とコードだけを出す
  const e = error as { name?: string; code?: unknown };
  console.error(`調査に失敗しました: ${e.name ?? 'Error'} ${String(e.code ?? '')}`);
  process.exit(1);
});
