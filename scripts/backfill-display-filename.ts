#!/usr/bin/env ts-node
/**
 * displayFileName バックフィルスクリプト
 *
 * 既存の processed ドキュメントに displayFileName を一括設定する。
 * メタ情報（書類名・事業所・日付・顧客名）から自動生成。
 * Storage上の実ファイルは変更しない（表示用ラベルのみ）。
 *
 * #334 で shared/generateDisplayFileName + shared/timestampHelpers 統合済み。
 * 旧 inline は shared 化 (#181) の取りこぼしで、以下の silent bug を抱えていた:
 * - OS 禁止文字サニタイズ欠落 (#183 半角 + #335 全角) → shared 版で `_` 置換
 * - epoch (seconds=0) / NaN / Infinity の silent drop (#346) → shared 版で isFinite guard
 *
 * 使用方法:
 *   FIREBASE_PROJECT_ID=doc-split-dev npx ts-node scripts/backfill-display-filename.ts --dry-run
 *   FIREBASE_PROJECT_ID=doc-split-dev npx ts-node scripts/backfill-display-filename.ts
 *
 * オプション:
 *   --dry-run    変更を行わず対象と生成結果をプレビュー
 *   --force      既に displayFileName が設定済みのドキュメントも上書き
 *   --official-name  利用者の正式表記(ADR-0034)を持つ書類のうち、保存名で作られた値だけを作り直す
 *
 * ログは公開CIに出るため、書類IDと件数だけを出す(氏名・ファイル名を出さない)。
 */

import * as admin from 'firebase-admin';
import { generateDisplayFileName } from '../shared/generateDisplayFileName';
import { timestampToDateString, type TimestampLike } from '../shared/timestampHelpers';
import { detectDisplayFileNameChange } from '../shared/detectDisplayFileNameChange';
import { isCustomerHumanConfirmed } from '../shared/customerIdentity';
import { buildOfficialNameResolver, type OfficialNameResolver } from '../shared/customerOfficialName';
import {
  formatDocLine,
  formatOfficialNameSummary,
  planOfficialNameFileName,
  type OfficialNameCounts,
} from './lib/officialNameBackfill';

const projectId = process.env.FIREBASE_PROJECT_ID;
if (!projectId) {
  console.error('FIREBASE_PROJECT_ID 環境変数を設定してください');
  process.exit(1);
}

const dryRun = process.argv.includes('--dry-run');
const force = process.argv.includes('--force');
const officialNameOnly = process.argv.includes('--official-name');

admin.initializeApp({ projectId });
const db = admin.firestore();

const BATCH_SIZE = 500;
const TARGET_STATUSES = ['processed', 'split'];

async function loadOfficialNameResolver(): Promise<OfficialNameResolver> {
  const snapshot = await db.collection('masters/customers/items').select('name', 'officialName').get();
  return buildOfficialNameResolver(
    snapshot.docs.map((d) => ({ id: d.id, name: d.get('name'), officialName: d.get('officialName') }))
  );
}

/** 対象status の書類を順に渡す */
async function forEachTargetDocument(
  handle: (doc: FirebaseFirestore.QueryDocumentSnapshot) => Promise<void>
): Promise<void> {
  for (const status of TARGET_STATUSES) {
    let lastDoc: FirebaseFirestore.QueryDocumentSnapshot | null = null;
    for (;;) {
      let query = db.collection('documents').where('status', '==', status).orderBy('processedAt', 'desc').limit(BATCH_SIZE);
      if (lastDoc) query = query.startAfter(lastDoc);
      const snapshot = await query.get();
      for (const doc of snapshot.docs) await handle(doc);
      if (snapshot.docs.length < BATCH_SIZE) break;
      lastDoc = snapshot.docs[snapshot.docs.length - 1]!;
    }
  }
}

/**
 * --official-name: 全件ループとは別の経路。設定済みの値を、保存名で作られたものに限って作り直す。
 */
async function backfillOfficialName(): Promise<void> {
  const resolve = await loadOfficialNameResolver();
  const counts: OfficialNameCounts = { update: 0, already: 0, mismatch: 0, conflict: 0 };

  await forEachTargetDocument(async (docSnap) => {
    const data = docSnap.data();
    const officialName = resolve(data.customerId, data.customerName, isCustomerHumanConfirmed(data));
    if (!officialName) return;
    const plan = planOfficialNameFileName(data, officialName);
    if (plan.kind !== 'update') {
      counts[plan.kind]++;
      return;
    }
    if (!dryRun) {
      try {
        // 読んだ後に編集された書類は、古い情報で上書きしない
        await docSnap.ref.update(
          { displayFileName: plan.next, updatedAt: admin.firestore.FieldValue.serverTimestamp() },
          { lastUpdateTime: docSnap.updateTime }
        );
      } catch (error) {
        if ((error as { code?: number }).code !== 9) throw error; // 9 = FAILED_PRECONDITION
        console.log(formatDocLine('CONFLICT', docSnap.id));
        counts.conflict++;
        return;
      }
    }
    console.log(formatDocLine('CHANGE', docSnap.id));
    counts.update++;
  });

  console.log('\n--- 結果 ---');
  for (const line of formatOfficialNameSummary(counts, dryRun)) console.log(line);
}

async function main(): Promise<void> {
  console.log(`プロジェクト: ${projectId}`);
  console.log(`モード: ${dryRun ? 'DRY RUN（変更なし）' : '実行'}`);
  if (officialNameOnly) {
    console.log('対象: 利用者の正式表記(ADR-0034)への作り直しのみ');
    await backfillOfficialName();
    process.exit(0);
  }
  const resolveOfficialName = await loadOfficialNameResolver();
  console.log(`上書き: ${force ? 'あり（既存displayFileNameも再生成）' : 'なし（未設定のみ対象）'}`);
  if (force) {
    // #334: shared 版サニタイズ (半角 \ / : * ? " < > | + 全角相当 + 制御文字 → "_") を適用。
    // 詳細は shared/generateDisplayFileName.ts 参照。operator が変化を把握できるよう 対象の書類IDを CHANGE ログで出す。
    console.log('⚠️  --force: 既存 displayFileName を shared 版サニタイズで再生成します。');
    console.log('    禁止文字 (\\ / : * ? " < > |) や全角相当・制御文字を含む既存値は変換されます（shared 版サニタイズ適用のため）。');
  }
  console.log('---');

  let totalProcessed = 0;
  let totalUpdated = 0;
  // #365: totalSkipped を 2 カウンタに分割 (--force 時の冗長 write 削減量を運用で個別可視化するため)。
  // - totalSkippedExisting: --force なしで既存 displayFileName があるためスキップ
  // - totalSkippedNoop: --force ありで既存値 === 新生成値のため書き込み不要でスキップ
  // 合計値 (totalSkippedExisting + totalSkippedNoop) は _migrations.skippedCount で後方互換維持。
  let totalSkippedExisting = 0;
  let totalSkippedNoop = 0;
  let totalNoMeta = 0;
  let totalChanged = 0;

  for (const status of TARGET_STATUSES) {
    let lastDoc: FirebaseFirestore.QueryDocumentSnapshot | null = null;
    let hasMore = true;

    while (hasMore) {
      let query = db
        .collection('documents')
        .where('status', '==', status)
        .orderBy('processedAt', 'desc')
        .limit(BATCH_SIZE);

      if (lastDoc) {
        query = query.startAfter(lastDoc);
      }

      const snapshot = await query.get();
      if (snapshot.empty) {
        hasMore = false;
        break;
      }

      const batch = db.batch();
      let batchCount = 0;

      for (const docSnap of snapshot.docs) {
        totalProcessed++;
        const data = docSnap.data();

        if (data.displayFileName && !force) {
          totalSkippedExisting++;
          continue;
        }

        const displayFileName = generateDisplayFileName({
          documentType: data.documentType || undefined,
          customerName:
            resolveOfficialName(data.customerId, data.customerName, isCustomerHumanConfirmed(data)) ??
            (data.customerName || undefined),
          officeName: data.officeName || undefined,
          fileDate: timestampToDateString(data.fileDate as TimestampLike | null | undefined),
        });

        if (!displayFileName) {
          totalNoMeta++;
          if (dryRun) {
            console.log(formatDocLine('SKIP', docSnap.id));
          }
          continue;
        }

        // #334: --force 時の silent 書き換え検知用。判定は純粋関数 detectDisplayFileNameChange
        // に委譲 (#358 I1 でテスト lock-in 済み)。
        const oldDisplayFileName: string | undefined = data.displayFileName;
        const action = detectDisplayFileNameChange(oldDisplayFileName, displayFileName);

        if (action === 'noop') {
          // 既存 displayFileName が新生成値と一致 → 書き込み不要
          totalSkippedNoop++;
          continue;
        }
        // noop 以降は 'change' | 'set' のみ。将来の enum 拡張で silent に SET に落ちるのを
        // 防ぐため exhaustive 判定で assertNever する。
        if (action === 'change') {
          console.log(formatDocLine('CHANGE', docSnap.id));
        } else if (action === 'set') {
          console.log(formatDocLine('SET', docSnap.id));
        } else {
          // 未知の enum 値到達時は部分 batch commit 前で止めて、operator が partial-apply を
          // 把握できるよう進捗サマリーを error log に出す (#358 silent-failure-hunter Critical)。
          console.error(
            `[FATAL] Unexpected DisplayFileNameChange: ${String(action)}. ` +
            `Progress (before abort): processed=${totalProcessed}, updated=${totalUpdated}, ` +
            `skippedExisting=${totalSkippedExisting}, skippedNoop=${totalSkippedNoop}, changed=${totalChanged}. ` +
            `Uncommitted batch (size=${batchCount}) will be LOST.`
          );
          const _exhaustive: never = action;
          throw new Error(`Unexpected DisplayFileNameChange: ${String(_exhaustive)}`);
        }

        if (!dryRun) {
          batch.update(docSnap.ref, {
            displayFileName,
            updatedAt: admin.firestore.FieldValue.serverTimestamp(),
          });
          batchCount++;
        }
        // totalChanged は totalUpdated の subset (change + set の合計 = totalUpdated)。
        if (action === 'change') totalChanged++;
        totalUpdated++;
      }

      if (!dryRun && batchCount > 0) {
        await batch.commit();
        console.log(`  ${batchCount}件を更新（${status}）`);
      }

      lastDoc = snapshot.docs[snapshot.docs.length - 1];
      hasMore = snapshot.docs.length === BATCH_SIZE;
    }
  }

  // #365 silent-failure-hunter I4: --force=false 経路で noop は到達不能 (L94 early return で
  // 既存値あり doc は既に totalSkippedExisting に集約されるため)。invariant が破れた場合は
  // _migrations への silent 汚染を防ぎ、operator の audit 証跡を保つために abort する。
  if (!force && totalSkippedNoop > 0) {
    console.error(
      `[FATAL] invariant violation: totalSkippedNoop=${totalSkippedNoop} with force=false. ` +
      'noop path must be reachable only via --force. Aborting before _migrations write to preserve audit trail.'
    );
    process.exit(1);
  }

  if (!dryRun && totalUpdated > 0) {
    await db.collection('_migrations').doc('display_filename_backfill').set({
      status: 'completed',
      processedCount: totalProcessed,
      updatedCount: totalUpdated,
      // #365: 後方互換で skippedCount = 合計値を維持。新 field は分割カウンタ。
      skippedCount: totalSkippedExisting + totalSkippedNoop,
      skippedExistingCount: totalSkippedExisting,
      skippedNoopCount: totalSkippedNoop,
      noMetaCount: totalNoMeta,
      changedCount: totalChanged,
      force,
      completedAt: admin.firestore.FieldValue.serverTimestamp(),
    }, { merge: true });
  }

  console.log('\n--- 結果 ---');
  console.log(`検査: ${totalProcessed}件`);
  console.log(`更新${dryRun ? '予定' : '済み'}: ${totalUpdated}件`);
  if (force) {
    console.log(`  うち既存値からの変更: ${totalChanged}件`);
  }
  console.log(`スキップ（設定済み・--forceなし）: ${totalSkippedExisting}件`);
  if (force) {
    // --force 時のみ意味がある (noop は --force 経路でのみ発生、L94 の early return が保証)
    console.log(`スキップ（既存値 === 新生成値・noop）: ${totalSkippedNoop}件`);
  }
  console.log(`スキップ（メタ不足）: ${totalNoMeta}件`);

  if (dryRun) {
    console.log('\n--dry-run モードのため変更なし。実行するには --dry-run を外してください。');
  }

  process.exit(0);
}

main().catch((err) => {
  console.error('エラー:', err);
  process.exit(1);
});
