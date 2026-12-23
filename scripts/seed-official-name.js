/**
 * 利用者の正式表記(ADR-0034)の画面確認用シード。合成データのみ、Firebase Emulator専用(fail-closed)。
 *   - 沢村恵(正式表記 澤村惠)、同姓同名の高橋一郎2人(片方だけ 髙橋一郎)、正式表記なしの田中太郎
 *
 * 使用方法(functions emulator を起動した状態で):
 *   FIRESTORE_EMULATOR_HOST=localhost:8085 FIREBASE_AUTH_EMULATOR_HOST=localhost:9099 \
 *     node scripts/seed-official-name.js
 */

const { initializeApp } = require('firebase-admin/app');
const { getFirestore, Timestamp } = require('firebase-admin/firestore');
const { getAuth } = require('firebase-admin/auth');

if (!process.env.FIRESTORE_EMULATOR_HOST || !process.env.FIREBASE_AUTH_EMULATOR_HOST) {
  throw new Error('FIRESTORE_EMULATOR_HOST / FIREBASE_AUTH_EMULATOR_HOST が未設定です。Emulator専用スクリプトのため実行しません');
}

const projectId = process.env.GCLOUD_PROJECT || 'doc-split-dev';
initializeApp({ projectId });
const db = getFirestore();
const auth = getAuth();

const TEST_USER = { uid: 'test-user-e2e', email: 'test@example.com', password: 'testpassword123' };

const CUSTOMERS = [
  { id: 'cust-sawa', name: '沢村恵', officialName: '澤村惠', furigana: 'サワムラメグミ' },
  { id: 'cust-taka1', name: '高橋一郎', officialName: '髙橋一郎', furigana: 'タカハシイチロウ' },
  { id: 'cust-taka2', name: '高橋一郎', furigana: 'タカハシイチロウ' },
  { id: 'cust-tanaka', name: '田中太郎', furigana: 'タナカタロウ' },
];

async function main() {
  try {
    await auth.deleteUser(TEST_USER.uid);
  } catch {
    // 無ければ無視
  }
  await auth.createUser({ ...TEST_USER, displayName: 'E2E Test User', emailVerified: true });
  await db.doc(`users/${TEST_USER.uid}`).set({ email: TEST_USER.email, role: 'admin', createdAt: Timestamp.now(), lastLoginAt: null });

  for (const { id, ...customer } of CUSTOMERS) {
    await db.doc(`masters/customers/items/${id}`).set({ ...customer, careManagerName: '検証ケアマネ' });
  }

  const now = Timestamp.now();
  for (const c of CUSTOMERS) {
    await db.doc(`documents/official-${c.id}`).set({
      mimeType: 'application/pdf',
      fileName: `E2E_正式表記_${c.id}.pdf`,
      fileUrl: `gs://doc-split-dev-documents/test/official-${c.id}.pdf`,
      customerId: c.id,
      customerName: c.name,
      customerKey: c.name,
      customerConfirmed: true,
      officeName: '北事業所',
      officeKey: '北事業所',
      officeConfirmed: true,
      careManager: '検証ケアマネ',
      careManagerKey: '検証ケアマネ',
      documentType: '請求書',
      documentTypeKey: '請求書',
      totalPages: 1,
      status: 'processed',
      verified: true,
      createdAt: now,
      processedAt: now,
      fileDate: now,
    });
  }
  console.log(`✅ シード完了: 利用者${CUSTOMERS.length}人 / 書類${CUSTOMERS.length}件 (project=${projectId})`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
