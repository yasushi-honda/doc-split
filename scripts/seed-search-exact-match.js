/**
 * 検索の完全一致優先(かなめ様の相談①②)の実機検証用シードスクリプト
 *
 * Firebase Emulator専用(fail-closed)。functions emulator を起動した状態で実行すると、書類の作成で
 * 索引トリガー(onDocumentWriteSearchIndex)が動き、検索の索引ができる。
 *   - 事業所名の違うクリニック3件(北名古屋・正翔会・春日井)
 *   - 事業所名「ピース居宅介護支援事業所」1件と、長音を除いた「ピス居宅介護支援事業所」2件
 *
 * 使用方法:
 *   FIRESTORE_EMULATOR_HOST=localhost:8085 FIREBASE_AUTH_EMULATOR_HOST=localhost:9099 \
 *     node scripts/seed-search-exact-match.js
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

const OFFICES = [
  ['kita', '北名古屋クリニック', '請求書'],
  ['sho', '正翔会クリニック', 'ケアプラン'],
  ['kasu', '春日井クリニック', '請求書'],
  ['peace', 'ピース居宅介護支援事業所', 'ケアプラン'],
  ['pisu-1', 'ピス居宅介護支援事業所', '請求書'],
  ['pisu-2', 'ピス訪問看護ステーション', '請求書'],
];

async function main() {
  try {
    await auth.deleteUser(TEST_USER.uid);
  } catch {
    // 無ければ無視
  }
  await auth.createUser({ ...TEST_USER, displayName: 'E2E Test User', emailVerified: true });
  await db.collection('users').doc(TEST_USER.uid).set({ email: TEST_USER.email, role: 'admin', createdAt: Timestamp.now(), lastLoginAt: null });

  const now = Timestamp.now();
  for (const [id, officeName, documentType] of OFFICES) {
    await db.collection('documents').doc(`search-${id}`).set({
      mimeType: 'application/pdf',
      fileName: `E2E_検索_${id}.pdf`,
      fileUrl: `gs://doc-split-dev-documents/test/search-${id}.pdf`,
      customerName: '検索確認太郎',
      customerConfirmed: true,
      officeName,
      officeConfirmed: true,
      careManager: '検証ケアマネ',
      documentType,
      totalPages: 1,
      status: 'processed',
      verified: true,
      createdAt: now,
      processedAt: now,
      fileDate: now,
    });
  }
  console.log(`✅ シード完了: ユーザー1件 / 書類${OFFICES.length}件 (project=${projectId})`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
