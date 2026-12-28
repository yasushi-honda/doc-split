/**
 * Google Drive エクスポート 定期リトライ Cloud Function(ADR-0022 Phase 1 Task8)
 *
 * `driveExportStatus==='error'`(恒久エラーのバックストップ)、または`'exporting'`のまま
 * Functionクラッシュ等で長時間滞留したdocを再エンキューする。outboxパターンの
 * クラッシュ回復用(`functions/src/ocr/processOCR.ts`のstuck rescueと同じ思想)。
 *
 * `driveExportStatus`は単一フィールドの`in`クエリのみで絞り込み(複合indexが不要な
 * equality query)、`updatedAt`によるスタック判定はアプリ側でフィルタする
 * (件数が少ない想定のため、複合indexデプロイの運用負荷を避ける設計選択)。
 *
 * ページネーション(code-review high指摘#44対応、2026-07-22): 旧実装は`.limit(40)`
 * のみで`orderBy`が無く、backlogが40件を超えると同じ~40件(Firestoreの既定順序)が
 * 毎回返り続け、それ以降のdocumentが永久に処理されない(starvation)。
 * `orderBy(FieldPath.documentId())`はFirestoreの既定順序と一致し、`in`フィルタと
 * 組み合わせても複合indexが不要なため、`internal/driveExportSweepState`に持続する
 * カーソル(`lastDocId`)でページを進める。ページ末尾(スキャン件数がPAGE_SIZE未満)に
 * 達したらカーソルをリセットし、次回実行は先頭から周回する。
 */

import { onSchedule } from 'firebase-functions/v2/scheduler';
import * as admin from 'firebase-admin';
import { isDriveExportEnabled, isDriveExportPaused } from '../utils/featureFlags';
import { executeDriveExport } from './executeDriveExport';
import type { ExportDocumentDeps } from './exportDocument';
import type { DriveExportStatus } from '../../../shared/types';

const db = admin.firestore();

/** 1回のスケジュール実行で再エンキューする最大件数 */
export const DRIVE_EXPORT_SCHEDULED_BATCH_SIZE = 10;

/** 1回のスケジュール実行でスキャンする件数(ページサイズ)。旧`.limit(40)`と同じ値を維持。 */
export const DRIVE_EXPORT_SCHEDULED_PAGE_SIZE = DRIVE_EXPORT_SCHEDULED_BATCH_SIZE * 4;

/** ページネーションカーソルの永続化先。Admin SDK専有(firestore.rules変更不要)。 */
const SWEEP_STATE_DOC_PATH = 'internal/driveExportSweepState';

async function readSweepCursor(firestore: admin.firestore.Firestore): Promise<string | null> {
  const snap = await firestore.doc(SWEEP_STATE_DOC_PATH).get();
  return (snap.data()?.lastDocId as string | undefined) ?? null;
}

async function writeSweepCursor(
  firestore: admin.firestore.Firestore,
  lastDocId: string | null
): Promise<void> {
  await firestore.doc(SWEEP_STATE_DOC_PATH).set({
    lastDocId,
    updatedAt: admin.firestore.FieldValue.serverTimestamp(),
  });
}

/**
 * `error`滞留の再試行間隔。直後の連続リトライ(手動リトライ直後の二重実行等)を避ける。
 * (`processOCR.ts`の`ERROR_RESCUE_THRESHOLD_MS`と同型: 1時間)
 *
 * `driveExportErrorKind`が`'permanent'`または未設定(本フィールド導入前に発生したエラー、
 * Issue #881)の場合にこの閾値を使う。安全側デフォルト(移行不要でバックフィル不要)。
 */
export const DRIVE_EXPORT_ERROR_RETRY_THRESHOLD_MS = 60 * 60 * 1000;

/**
 * `driveExportErrorKind==='transient'`(時間経過で自然に解消しうるエラー、Issue #871計画書§7・
 * Issue #881)の再試行間隔。`RECONCILE_GRACE_MS`(`driveFolderClaim.ts`、10分)・
 * `DRIVE_EXPORT_STUCK_EXPORTING_THRESHOLD_MS`と同値にそろえ、`FolderCreationInProgressError`
 * のreconcile猶予が明けるタイミングと自然に一致させる。
 *
 * **待ち時間の実際の見積り(fable-review指摘Medium-3で訂正)**: 本関数は15分間隔のcronで
 * 実行され、`now - updatedAtMs < threshold`でスキップ判定するため、エラー発生からの実際の
 * 待ち時間はcron tickとの位相に依存する。閾値をcron間隔未満に保っても「次の1 tick以内で
 * 確実に再試行される」保証は無く(位相が悪いと2 tick待つケースが残る)、最悪ケースの待ち時間は
 * おおよそ「閾値 + cron間隔」(現状10分+15分=最大約25分)になる。それでも閾値をcron間隔以上
 * (例: 15分)にした場合の最悪ケース(約2×cron間隔=30分)よりは短くなるため、cron間隔未満に
 * 保つこと自体には意味がある。10分という具体的な値の根拠は上記の`RECONCILE_GRACE_MS`等との
 * 整合であり、「1 tick以内保証」ではない。
 */
export const DRIVE_EXPORT_TRANSIENT_ERROR_RETRY_THRESHOLD_MS = 10 * 60 * 1000;

/**
 * `exporting`滞留の停止判定閾値。トリガー/リトライのtimeoutSeconds(120s)より
 * 十分大きく取り、真にクラッシュしたdocのみを対象にする。
 */
export const DRIVE_EXPORT_STUCK_EXPORTING_THRESHOLD_MS = 10 * 60 * 1000;

export interface SweepResult {
  /** exportDocument()が実際に成功しexportedへ遷移した件数(BATCH_SIZE上限の判定対象)。 */
  requeued: number;
  /** claimには成功したがexportDocument()が失敗し再度errorへ戻った件数。 */
  failed: number;
  skipped: number;
}

/**
 * スケジュール実行の本体ロジック。`onSchedule`のCloudEvent配管から独立させることで
 * テスト容易性を確保する(`rescueStuckProcessingDocs`と同型パターン)。
 */
export async function sweepStuckDriveExports(
  firestore: admin.firestore.Firestore,
  exportDeps: Partial<ExportDocumentDeps> = {}
): Promise<SweepResult> {
  // フォルダ名の整理中は、停止前からのerrorを書き換えないよう何もしない(ADR-0034)
  if (await isDriveExportPaused(firestore)) {
    // 停止が残ったままでも「対象なし」と区別できるようにする
    console.warn('[driveExportScheduled] driveExportPaused のため何もしません(settings/features)');
    return { requeued: 0, failed: 0, skipped: 0 };
  }

  const cursor = await readSweepCursor(firestore);

  let query = firestore
    .collection('documents')
    .where('driveExportStatus', 'in', ['error', 'exporting'])
    .orderBy(admin.firestore.FieldPath.documentId())
    .limit(DRIVE_EXPORT_SCHEDULED_PAGE_SIZE);
  if (cursor) {
    query = query.startAfter(cursor);
  }
  const candidates = await query.get();

  const result: SweepResult = { requeued: 0, failed: 0, skipped: 0 };
  if (candidates.empty) {
    // ページ末尾(または対象0件)。次回実行は先頭から周回する。
    if (cursor) {
      await writeSweepCursor(firestore, null);
    }
    return result;
  }

  const now = Date.now();
  // 実際に走査した最後のdocId(取得しただけで未走査のdocは含まない)。
  // カーソルはこの値まで進める(code-review xhigh指摘#1対応、2026-07-22):
  // 取得ページ全体の最後のdocIdを使うと、BATCH_SIZE到達で早期breakした際に
  // 走査されなかった中間のdocが恒久的に読み飛ばされてしまう(starvation再発)。
  let lastVisitedId: string | null = null;

  for (const docSnapshot of candidates.docs) {
    if (result.requeued >= DRIVE_EXPORT_SCHEDULED_BATCH_SIZE) {
      break;
    }
    lastVisitedId = docSnapshot.id;

    const data = docSnapshot.data();
    const status = data.driveExportStatus as DriveExportStatus;
    const updatedAtMs = (data.updatedAt as admin.firestore.Timestamp | undefined)?.toMillis?.() ?? 0;
    const threshold =
      status === 'error'
        ? data.driveExportErrorKind === 'transient'
          ? DRIVE_EXPORT_TRANSIENT_ERROR_RETRY_THRESHOLD_MS
          : DRIVE_EXPORT_ERROR_RETRY_THRESHOLD_MS
        : DRIVE_EXPORT_STUCK_EXPORTING_THRESHOLD_MS;

    if (now - updatedAtMs < threshold) {
      result.skipped++;
      continue; // まだ猶予期間内(直近の失敗/実行中の可能性)
    }

    try {
      // eslint-disable-next-line no-await-in-loop
      const claimed = await executeDriveExport(firestore, docSnapshot.id, exportDeps, status);
      if (!claimed) {
        result.skipped++; // クレーム失敗(並行して他呼び出しが処理済み等)
        continue;
      }
      // executeDriveExport()はexportDocument()が失敗してもclaim成立のみでtrueを返すため、
      // claimed(試行)とexported(成功)を混同するとBATCH_SIZE上限が恒久的に失敗し続ける
      // doc(顧客未確定等)だけで消費され、その先の正常docに永久に到達できない
      // (starvation、kanameone本番でbackfillマーカー20件が滞留した実障害の根本原因)。
      // requeuedは実際にexportedへ遷移した件数のみを数える。
      // eslint-disable-next-line no-await-in-loop
      const finalSnap = await docSnapshot.ref.get();
      if (finalSnap.data()?.driveExportStatus === 'exported') {
        result.requeued++;
      } else {
        result.failed++;
      }
    } catch (error) {
      console.error(`[driveExportScheduled] requeue failed for ${docSnapshot.id}:`, error);
      result.skipped++;
    }
  }

  // カーソルは「実際に走査した最後のdocId」まで進める(requeue成否に関わらず)。
  // これにより非staleなdocが毎回スキャンされ続けることを避け、前進を保証する。
  // ページが丸ごとPAGE_SIZE未満(=末尾に到達)なら次回周回のためリセットする。
  await writeSweepCursor(
    firestore,
    candidates.size < DRIVE_EXPORT_SCHEDULED_PAGE_SIZE ? null : lastVisitedId
  );

  return result;
}

export const driveExportScheduled = onSchedule(
  {
    schedule: 'every 15 minutes',
    region: 'asia-northeast1',
    timeoutSeconds: 540,
    maxInstances: 1,
    // 256MiB では待機時の使用量だけで約90%を占め、余裕がなかった(kanameone 実測)
    memory: '512MiB',
  },
  async () => {
    if (!(await isDriveExportEnabled(db))) {
      console.log('[driveExportScheduled] driveExport flag OFF, skipping');
      return;
    }

    const result = await sweepStuckDriveExports(db);
    console.log(
      `[driveExportScheduled] completed: requeued=${result.requeued}, failed=${result.failed}, skipped=${result.skipped}`
    );
  }
);
