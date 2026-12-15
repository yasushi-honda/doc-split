/**
 * 検索の完全一致優先・分割元表示の本番反映前に行う、読み取り専用の件数集計(件数のみ)
 *
 * CLAUDE.md「既存データへの新規ゲート追加時の注意」に沿い、反映前に実データの規模を把握する。
 *   1. isSplitSource=true の書類数(status 別)と、status='split' の書類数・うち Drive出力エラーの件数
 *   2. 候補が多くなりそうな語の索引の df(その語を含む書類数)
 *
 * 取得するのは件数集計(count())と、索引文書の df フィールドだけ(fieldMask)。
 * 書類本体・postings(書類IDの一覧)・書類名・利用者名は取得も出力もしない。出力は件数と一般語のみ。
 * 書き込みは一切しない。ADC(gcloud auth application-default login)で動く。
 *
 * 使用方法(決裁者が ! で実行):
 *   FIREBASE_PROJECT_ID=docsplit-kanameone npx ts-node scripts/preflight-search-counts.ts
 */

import { initializeApp } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';
import { generateTokenId } from '../functions/src/utils/tokenizer';

const projectId = process.env.FIREBASE_PROJECT_ID;
if (!projectId) {
  console.error('FIREBASE_PROJECT_ID を指定してください(例: docsplit-kanameone)');
  process.exit(1);
}
if (process.env.FIRESTORE_EMULATOR_HOST) {
  console.error('エミュレーター指定があるため実行しません');
  process.exit(1);
}

initializeApp({ projectId });
const db = getFirestore();

// 一般語のみ(個人名・事業所名は含めない)。日本語の2文字トークン
const TOKENS = [
  'クリ', 'リニ', 'ニッ', 'ック', 'ピス',
  '事業', '業所', '居宅', '介護', '支援', '訪問', '看護', 'ステ', 'テー', 'ーシ', 'ショ', 'ョン',
  '請求', '求書', 'ケア', 'アプ', 'プラ', 'ラン', '計画', '報告', '利用', '用者',
];

async function main(): Promise<void> {
  console.log(`[preflight] project=${projectId}(読み取りのみ・件数のみ)`);
  const docs = db.collection('documents');
  const count = async (q: FirebaseFirestore.Query): Promise<number> => (await q.count().get()).data().count;

  console.log('\n## 分割元');
  console.log(`status=split: ${await count(docs.where('status', '==', 'split'))}`);
  console.log(
    `status=split かつ driveExportStatus=error: ${await count(
      docs.where('status', '==', 'split').where('driveExportStatus', '==', 'error')
    )}`
  );
  console.log(`isSplitSource=true(全体): ${await count(docs.where('isSplitSource', '==', true))}`);
  for (const status of ['processed', 'error', 'pending', 'processing', 'split']) {
    console.log(`  isSplitSource=true かつ status=${status}: ${await count(docs.where('isSplitSource', '==', true).where('status', '==', status))}`);
  }

  console.log('\n## 書類の総数(status別)');
  for (const status of ['processed', 'error', 'pending', 'processing', 'split']) {
    console.log(`status=${status}: ${await count(docs.where('status', '==', status))}`);
  }

  console.log('\n## 索引の df(その語を含む書類数。fieldMask で df のみ取得)');
  const refs = TOKENS.map((t) => db.collection('search_index').doc(generateTokenId(t)));
  const snaps = await db.getAll(...refs, { fieldMask: ['df'] });
  snaps.forEach((s, i) => {
    console.log(`${TOKENS[i]}: ${s.exists ? (s.data() as { df?: number }).df ?? '(dfなし)' : '(索引なし)'}`);
  });
  console.log('\n[preflight] 完了(書き込みなし)');
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
