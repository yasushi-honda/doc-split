/**
 * 検索の完全一致優先(MAX_MATCH_SCAN)を決めるための、dev 専用の合成データ投入・削除スクリプト
 *
 * 実PIIは一切使わない(名前・ファイル名はすべてダミー)。書き込み先は `doc-split-dev` に固定し、
 * それ以外のプロジェクトでは実行しない(fail-closed)。ADC(gcloud auth application-default login)で動く。
 *
 *   node scripts/synth-search-load.js count  <runId>                 # 件数だけ確認(書き込みなし)
 *   node scripts/synth-search-load.js create <runId> [件数=3200]      # 投入。作成IDを scripts/.synth-<runId>.ids に記録
 *   node scripts/synth-search-load.js delete <runId>                 # 記録したIDと抽出結果が一致したときだけ削除
 *
 * 書類IDは `synth-<runId>-<連番>`。すべてに `synthRunId` を付ける。
 * 投入する書類は status='processed'・verified=false(Drive出力を起動しない)・OCR対象外。
 * 索引は本番と同じ onDocumentWriteSearchIndex トリガーが作る。
 *
 * 注意: `create` の完了や `count` の件数は、検索索引の完成を意味しない(索引は非同期で、同じ語を数千件が
 * 共有すると索引トリガーがメモリ不足になり、一部しか載らないことがある)。測定の前に、検索で実際に
 * 返る件数を確認すること。
 * 書類種別は合成専用(既存の書類種別グループの最新日時・最新書類を書き換えないため)。
 */

const fs = require('fs');
const path = require('path');
const { initializeApp } = require('firebase-admin/app');
const { getFirestore, Timestamp } = require('firebase-admin/firestore');

const PROJECT_ID = 'doc-split-dev';
const [, , mode, runId, countArg] = process.argv;

if (!['count', 'create', 'delete'].includes(mode) || !/^[a-z0-9]{4,12}$/.test(runId || '')) {
  console.error('使い方: node scripts/synth-search-load.js <count|create|delete> <runId(英小文字数字4〜12)> [件数]');
  process.exit(1);
}
if (process.env.FIRESTORE_EMULATOR_HOST) {
  throw new Error('エミュレーター指定があるため実行しません(このスクリプトは実 dev 専用)');
}
if (process.env.FIREBASE_PROJECT_ID && process.env.FIREBASE_PROJECT_ID !== PROJECT_ID) {
  throw new Error(`FIREBASE_PROJECT_ID=${process.env.FIREBASE_PROJECT_ID} は ${PROJECT_ID} 以外のため実行しません`);
}

initializeApp({ projectId: PROJECT_ID });
const db = getFirestore();
const prefix = `synth-${runId}-`;
const idsFile = path.join(__dirname, `.synth-${runId}.ids`);

// 合成する地区名(すべてダミー)。クエリ例:
//   「テスト甲クリニック」= 完全一致あり(全クリニックが断片「クリニック」で候補に入る)
//   「テスト巳クリニック」= 完全一致なし(上限まで走査して fuzzy)
const AREAS = ['テスト甲', 'テスト乙', 'テスト丙', 'テスト丁', 'テスト戊', 'テスト己', 'テスト庚', 'テスト辛', 'テスト壬', 'テスト癸'];

async function countByPrefix() {
  const snap = await db
    .collection('documents')
    .where('__name__', '>=', db.collection('documents').doc(prefix))
    .where('__name__', '<', db.collection('documents').doc(`synth-${runId}.`))
    .select('synthRunId')
    .get();
  return snap.docs;
}

async function create() {
  const total = Number(countArg || 3200);
  if (!Number.isInteger(total) || total < 1 || total > 5000) throw new Error('件数は 1〜5000');
  const existing = await countByPrefix();
  if (existing.length > 0) throw new Error(`runId=${runId} の書類が既に ${existing.length} 件あります`);

  console.log(`[create] project=${PROJECT_ID} runId=${runId} 件数=${total}`);
  // 最初の書き込みの前に、作成予定のIDを記録する(途中で止まっても delete で回収できるようにする)
  const planned = Array.from({ length: total }, (_, i) => `${prefix}${String(i).padStart(5, '0')}`);
  fs.writeFileSync(idsFile, planned.join('\n') + '\n');
  const ids = [];
  const now = Timestamp.now();
  let batch = db.batch();
  let inBatch = 0;
  for (let i = 0; i < total; i++) {
    const id = `${prefix}${String(i).padStart(5, '0')}`;
    const area = AREAS[i % AREAS.length];
    batch.set(db.collection('documents').doc(id), {
      synthRunId: runId,
      mimeType: 'application/pdf',
      fileName: `synth_${runId}_${i}.pdf`,
      fileUrl: `gs://doc-split-dev-documents/synth/${runId}/${i}.pdf`,
      customerName: `合成利用者${String(i).padStart(5, '0')}`,
      customerConfirmed: true,
      officeName: `${area}クリニック`,
      officeConfirmed: true,
      careManager: '合成ケアマネ',
      documentType: i % 2 === 0 ? '合成書類種別A' : '合成書類種別B',
      totalPages: 1,
      status: 'processed',
      verified: false,
      fileDate: Timestamp.fromDate(new Date(2026, i % 12, 1 + (i % 28))),
      processedAt: now,
      createdAt: now,
      updatedAt: now,
    });
    ids.push(id);
    inBatch++;
    if (inBatch === 400) {
      await batch.commit();
      batch = db.batch();
      inBatch = 0;
      console.log(`  ${ids.length}/${total}`);
    }
  }
  if (inBatch > 0) await batch.commit();
  console.log(`[create] 完了 ${ids.length} 件。ID一覧: ${idsFile}`);
}

async function del() {
  if (!fs.existsSync(idsFile)) throw new Error(`ID一覧がありません: ${idsFile}`);
  const recorded = fs.readFileSync(idsFile, 'utf8').split('\n').filter(Boolean);
  const found = await countByPrefix();
  // 件数アサーション: 抽出結果は、すべて作成IDの記録に含まれていなければならない
  // (途中で止まった create / delete のため、記録にあって実在しないIDは許容する。記録にない実在書類があれば止める)
  const recordedSet = new Set(recorded);
  const unrecorded = found.filter((d) => !recordedSet.has(d.id));
  if (unrecorded.length > 0) {
    throw new Error(`記録にない書類が ${unrecorded.length} 件あるため削除を止めます`);
  }
  if (found.some((d) => d.data().synthRunId !== runId || !d.id.startsWith(prefix))) {
    throw new Error('synthRunId / 接頭辞が一致しない書類があるため削除を止めます');
  }
  console.log(`[delete] project=${PROJECT_ID} runId=${runId} 件数=${found.length}`);
  let batch = db.batch();
  let n = 0;
  for (const d of found) {
    batch.delete(d.ref);
    n++;
    if (n % 400 === 0) {
      await batch.commit();
      batch = db.batch();
      console.log(`  ${n}/${found.length}`);
    }
  }
  if (n % 400 !== 0) await batch.commit();
  const left = await countByPrefix();
  console.log(`[delete] 完了。残り ${left.length} 件`);
  if (left.length !== 0) process.exitCode = 2;
}

(async () => {
  if (mode === 'count') {
    const docs = await countByPrefix();
    console.log(`[count] project=${PROJECT_ID} runId=${runId} 件数=${docs.length}`);
  } else if (mode === 'create') {
    await create();
  } else {
    await del();
  }
})().catch((e) => {
  console.error(e.message || e);
  process.exit(1);
});
