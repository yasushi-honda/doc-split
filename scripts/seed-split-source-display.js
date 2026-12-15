/**
 * 「分割元も表示」(④)・分割元の一括操作/詳細画面ガードの実機検証用シードスクリプト
 *
 * Firebase Emulator専用(fail-closed: FIRESTORE_EMULATOR_HOST未設定なら実行しない)。
 * テストユーザー(test@example.com / admin)と、次の書類を作る:
 *   - 完了(processed)2件 / エラー(error)1件 / 分割元(split)1件 / 分割先(processed)2件
 * 書類の status が違っても同じ一覧で比較できるよう、ファイル名の先頭で種別を示す。
 *
 * 使用方法:
 *   FIRESTORE_EMULATOR_HOST=localhost:8085 FIREBASE_AUTH_EMULATOR_HOST=localhost:9099 \
 *     node scripts/seed-split-source-display.js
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

async function main() {
  try {
    await auth.deleteUser(TEST_USER.uid);
  } catch {
    // 存在しなければ無視
  }
  await auth.createUser({ ...TEST_USER, displayName: 'E2E Test User', emailVerified: true });
  await db.collection('users').doc(TEST_USER.uid).set({
    email: TEST_USER.email,
    role: 'admin',
    createdAt: Timestamp.now(),
    lastLoginAt: null,
  });

  const now = Timestamp.now();
  const base = {
    mimeType: 'application/pdf',
    officeId: 'office-split-1',
    officeName: '分割検証事業所',
    officeConfirmed: true,
    careManager: '検証ケアマネ',
    totalPages: 2,
    createdAt: now,
    processedAt: now,
    fileDate: now,
  };

  const docs = [
    { id: 'split-src-1', fileName: 'E2E_分割元_複合PDF.pdf', status: 'split', isSplitSource: true, customerName: '分割元太郎', customerConfirmed: true, documentType: '請求書', verified: false, splitInto: ['split-child-1', 'split-child-2'] },
    { id: 'split-child-1', fileName: 'E2E_分割先_1.pdf', status: 'processed', customerName: '分割元太郎', customerConfirmed: true, documentType: '請求書', verified: true, totalPages: 1 },
    { id: 'split-child-2', fileName: 'E2E_分割先_2.pdf', status: 'processed', customerName: '別の利用者花子', customerConfirmed: true, documentType: '請求書', verified: true, totalPages: 1 },
    { id: 'plain-done-1', fileName: 'E2E_完了_通常1.pdf', status: 'processed', customerName: '通常次郎', customerConfirmed: true, documentType: 'ケアプラン', verified: false },
    { id: 'plain-done-2', fileName: 'E2E_完了_通常2.pdf', status: 'processed', customerName: '通常三郎', customerConfirmed: true, documentType: 'ケアプラン', verified: false },
    { id: 'plain-error-1', fileName: 'E2E_エラー_書類.pdf', status: 'error', customerName: 'エラー四郎', customerConfirmed: false, documentType: 'その他', verified: false },
  ];
  for (const { id, ...rest } of docs) {
    await db.collection('documents').doc(id).set({
      ...base,
      fileUrl: `gs://doc-split-dev-documents/test/${id}.pdf`,
      ...rest,
    });
  }
  console.log(`✅ シード完了: ユーザー1件 / 書類${docs.length}件 (project=${projectId})`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
