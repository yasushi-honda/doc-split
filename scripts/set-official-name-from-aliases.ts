#!/usr/bin/env ts-node
/**
 * 別表記に残っている旧字体を、利用者の正式表記(officialName)に設定する(ADR-0034)。
 *
 * 対象は、正式表記が未設定で、旧字体の別表記が1つに定まる利用者だけ。name・別表記は変えない。
 * 既定はdry-run。--execute には --expected-count が必須(件数が違えば1件も書かずに中断)。
 * 戻すときは、SET行の利用者の officialName を削除する(実行前は未設定)。
 * ログは公開CIに出るため、利用者IDと件数だけを出す。
 *
 * 実行は Run Operations Script(GitHub Actions)から。
 */
import * as admin from 'firebase-admin';
import { assertExpectedCount } from './lib/driveExportBackfillHelpers';
import {
  formatAliasSummary,
  formatPlanLine,
  planOfficialNamesFromAliases,
  type AliasCounts,
} from './lib/officialNameFromAliases';

const projectId = process.env.FIREBASE_PROJECT_ID;
if (!projectId) {
  console.error('FIREBASE_PROJECT_ID 環境変数を設定してください');
  process.exit(1);
}

const args = process.argv.slice(2);
const execute = args.includes('--execute');
const countIndex = args.indexOf('--expected-count');
const expectedCount = countIndex >= 0 ? Number(args[countIndex + 1]) : undefined;
if (execute && (expectedCount === undefined || !Number.isInteger(expectedCount) || expectedCount < 0)) {
  console.error('--execute には --expected-count <件数> が必要です');
  process.exit(1);
}

admin.initializeApp({ projectId });
const db = admin.firestore();

async function main(): Promise<void> {
  console.log(`プロジェクト: ${projectId}`);
  console.log(`モード: ${execute ? '実行' : 'DRY RUN（変更なし）'}`);

  const snapshot = await db.collection('masters/customers/items').select('name', 'aliases', 'officialName').get();
  const byId = new Map(snapshot.docs.map((d) => [d.id, d]));
  const { targets, ambiguous } = planOfficialNamesFromAliases(
    snapshot.docs.map((d) => ({ id: d.id, ...d.data() }))
  );
  const counts: AliasCounts = { target: targets.length, ambiguous, updated: 0, conflict: 0 };
  assertExpectedCount(targets.length, expectedCount);

  for (const target of targets) {
    if (!execute) {
      console.log(formatPlanLine('SET', target.id));
      continue;
    }
    const doc = byId.get(target.id)!;
    try {
      // 読んだ後に編集された利用者は、上書きしない
      await doc.ref.update({ officialName: target.officialName }, { lastUpdateTime: doc.updateTime });
    } catch (error) {
      if ((error as { code?: number }).code !== 9) throw error; // 9 = FAILED_PRECONDITION
      console.log(formatPlanLine('CONFLICT', target.id));
      counts.conflict++;
      continue;
    }
    console.log(formatPlanLine('SET', target.id));
    counts.updated++;
  }

  console.log('\n--- 結果 ---');
  for (const line of formatAliasSummary(counts, !execute)) console.log(line);
}

main()
  .then(() => process.exit(0))
  .catch((error) => {
    // 例外の本文には書込み値が含まれうるため、種別と件数不一致の説明だけを出す
    const e = error as { name?: string; code?: unknown; message?: string };
    console.error(e.name === 'ExpectedCountMismatchError' ? e.message : `失敗: ${e.name} code=${String(e.code)}`);
    process.exit(1);
  });
