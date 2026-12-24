#!/usr/bin/env ts-node
/**
 * Issue #811 Phase B Part A: Google Drive フォルダ重複統合の実行(承認制)
 *
 * `scripts/classify-drive-folder-duplicates.ts`が出力したPlanを読み、承認された
 * operationのみをGate chainで再評価してから実行する。`scripts/execute-collision-migration.ts`
 * (Issue #432、実装済み)の2-phase preflight(write-free)→write phase設計をそのまま踏襲する。
 *
 * ケアマネ・ルート階層の解決には`findOrCreateFolder.ts`(本番用、trashed=false固定検索)を
 * 一切使わない。canonicalFolderIdはPlanに固定値として記録されており、customer/
 * documentCategory階層は`childFolderResolver.ts`(Part A専用、trashed込み検索)で解決する。
 * これにより本スクリプトの実行は、findOrCreateFolder.tsの将来の修正(Part B)に一切依存しない
 * (4回の独立診断で確定した「循環依存回避」設計)。
 *
 * 使用方法:
 *   FIREBASE_PROJECT_ID=docsplit-kanameone npx ts-node scripts/execute-drive-folder-merge.ts \
 *     --plan plan-output.json --approval approval.json [--operations op-0001,op-0002] \
 *     [--execute] [--manifest-out manifest-output.json]
 *
 *   --execute なし: dry-run (Drive/Firestoreへの書込みゼロ、preflightのみ)
 *
 * 既知の残存リスク(codex review 9巡目P2指摘、意図的に見送り): drive.files.update()の
 * API成功とfileMoves.push()+manifest書込みの間はすべて同期的なJS処理(awaitを挟まない)
 * であり実質的なwindowはほぼ無いが、理論上はこの区間でプロセスがabruptに強制終了
 * (SIGKILL等)されるとそのfile移動がmanifestに記録されない可能性がゼロではない。
 * 完全な対処には書込み前にpending intentを別途journalする設計(write-ahead log)が
 * 必要だが、以下の理由で本Issueのスコープでは見送る: (1)各operationは移動直前に
 * fetchLiveSnapshot/checkFirestoreDrift/conflict再確認等、複数回のawaitを挟む
 * Drive/Firestore呼び出しを経るため、この極小windowで強制終了する確率は他のawait点
 * より著しく低い (2) 万一発生しても、次回classify実行時にそのfileは既にcanonical配下
 * にあるため`move-to-canonical`の対象から自然に外れる(idempotent、データの不整合や
 * 二重処理は起きない)。影響はその1fileがrollback manifestに載らない点のみに限定される。
 */

import * as admin from 'firebase-admin';
import * as fs from 'fs';
import type { drive_v3 } from 'googleapis';
import {
  FOLDER_MERGE_PLAN_SCHEMA_VERSION,
  verifyActionProvenanceInvariant,
  verifyFolderProvenanceCompleteness,
  verifyFolderProvenanceMatch,
  computeFirestoreSnapshotHash,
  buildDrivePath,
  type Approval,
  type FolderFileProvenance,
  type Operation,
  type Plan,
} from './lib/folderMergePlanTypes';
import { readDriveApiVersionSnapshot, verifyDriveApiVersionMatch } from './lib/driveApiVersionGate';
import type { FileMoveManifestEntry, FolderRenameManifestEntry, ExecutionManifest } from './lib/folderMergeManifest';
import { resolveExportCategory } from './lib/resolveExportCategory';
import { resolveDriveCustomerName } from '../functions/src/drive/driveCustomerName';

const DRIFT_RUNBOOK = `
[precondition drift 発生時の再開手順]
1. write phaseで停止したoperationは一切実行されていない(preflight通過後〜write到達までの
   間にDrive/Firestore側が変化した)。
2. 本manifestとログを保存する。
3. classify-drive-folder-duplicates.tsを再実行し、最新状態でPlanを再生成する。
4. 再生成されたPlanで、既にexecuted済みのoperationはidempotencyチェックによりskip
   (already migrated)される。未完了分のみ新しいapprovalで再承認・再実行する。
`.trim();

const projectId = process.env.FIREBASE_PROJECT_ID;
if (!projectId) {
  console.error('FIREBASE_PROJECT_ID を設定してください');
  process.exit(1);
}

function getOpt(name: string): string | null {
  const i = process.argv.indexOf(name);
  return i >= 0 && i + 1 < process.argv.length ? process.argv[i + 1] : null;
}

const planFile = getOpt('--plan');
const approvalFile = getOpt('--approval');
const operationsFilterRaw = getOpt('--operations');
const operationsFilter = operationsFilterRaw
  ? new Set(operationsFilterRaw.split(',').map((s) => s.trim()))
  : null;
const manifestOutFile = getOpt('--manifest-out') ?? 'manifest-output.json';
const execute = process.argv.includes('--execute');

if (!planFile || !approvalFile) {
  console.error('--plan <plan.json> と --approval <approval.json> は必須です');
  process.exit(1);
}

const plan: Plan = JSON.parse(fs.readFileSync(planFile, 'utf8'));
const approval: Approval = JSON.parse(fs.readFileSync(approvalFile, 'utf8'));

// === schemaVersion gate ===
if (plan.schemaVersion !== FOLDER_MERGE_PLAN_SCHEMA_VERSION) {
  console.error(
    `FATAL: unsupported plan schemaVersion (got '${plan.schemaVersion ?? '<missing>'}', expected '${FOLDER_MERGE_PLAN_SCHEMA_VERSION}'). Re-run classify-drive-folder-duplicates.ts.`
  );
  process.exit(2);
}
// === Gate 1: planId 一致 ===
if (approval.planId !== plan.planId) {
  console.error(`FATAL: approval.planId (${approval.planId}) !== plan.planId (${plan.planId})`);
  process.exit(2);
}
// === Gate 4-env: projectId 一致 ===
if (plan.projectId !== projectId) {
  console.error(`FATAL: plan.projectId (${plan.projectId}) !== runtime FIREBASE_PROJECT_ID (${projectId})`);
  process.exit(2);
}
// === driveApiVersionGate ===
const runtimeDriveApiVersion = readDriveApiVersionSnapshot();
const driveApiVersionResult = verifyDriveApiVersionMatch(
  { lockfileHash: plan.lockfileHash, googleapisLockfileVersion: plan.googleapisLockfileVersion },
  runtimeDriveApiVersion
);
if (!driveApiVersionResult.ok) {
  console.error(`FATAL: ${driveApiVersionResult.reason}`);
  process.exit(2);
}

const approvedOpIds = new Set(approval.approvedOperationIds);
const approvedPaths = new Set(approval.approvedPaths);

admin.initializeApp({ projectId });
const db = admin.firestore();

interface OperationOutcome {
  operationId: string;
  docId: string;
  action: Operation['recommendedAction'];
  status: 'executed' | 'dry-run' | 'skipped' | 'gate-rejected' | 'error';
  reason: string;
  details?: Record<string, unknown>;
}

interface LiveSnapshot {
  parents: string[];
  trashed: boolean;
  name: string;
  version: string;
  md5Checksum: string | null;
  headRevisionId: string | null;
}

async function fetchLiveSnapshot(
  drive: drive_v3.Drive,
  fileId: string,
  SUPPORTS_ALL_DRIVES: Record<string, boolean>
): Promise<LiveSnapshot> {
  const res = await drive.files.get({
    fileId,
    fields: 'parents, trashed, name, version, md5Checksum, headRevisionId',
    ...SUPPORTS_ALL_DRIVES,
  });
  return {
    parents: res.data.parents ?? [],
    trashed: !!res.data.trashed,
    name: res.data.name ?? '',
    version: res.data.version ?? '',
    md5Checksum: res.data.md5Checksum ?? null,
    headRevisionId: res.data.headRevisionId ?? null,
  };
}

/**
 * codex review 6巡目P1指摘対応: `folderId`(通常はfileの直接の親)から親を辿り、
 * `ancestorId`(duplicateフォルダroot=op.sourceFolderId)に到達するか確認する。
 * classify後に中間フォルダ(顧客/カテゴリ階層)が別の場所へ移動された場合、file自身の
 * parents/trashed/nameは変化しないためGate5のdrift検知をすり抜けてしまう。
 * その場合でもfileが「本当にこのduplicate root配下にまだ属しているか」を
 * 実行直前に再確認するための独立ゲート。
 */
async function isDescendantOfOrEqual(
  drive: drive_v3.Drive,
  folderId: string,
  ancestorId: string,
  SUPPORTS_ALL_DRIVES: Record<string, boolean>,
  maxDepth = 10
): Promise<boolean> {
  let currentId: string | null = folderId;
  for (let i = 0; i < maxDepth && currentId; i++) {
    if (currentId === ancestorId) return true;
    const fileId: string = currentId;
    const res: { data: { parents?: string[] | null } } = await drive.files.get({
      fileId,
      fields: 'parents',
      ...SUPPORTS_ALL_DRIVES,
    });
    const parents = res.data.parents ?? [];
    currentId = parents[0] ?? null;
  }
  return false;
}

/**
 * 統合済みduplicateフォルダの終端rename処理が付与する末尾サフィックス
 * (`"<元名> (統合済み_YYYYMMDD)"`)を検出・除去するための共有パターン。
 * plan.sourceFolderProvenance[].nameがサフィックス付き/なしのどちらの状態で
 * 記録されていても、両者からサフィックスを剥がして比較すれば「本質的に同じ名前か」
 * を一貫して判定できる(codex review指摘対応、2重サフィックス付与バグの修正)。
 */
const CONSOLIDATED_SUFFIX_PATTERN = /^(.*) \(統合済み_\d{8}\)$/;

function stripConsolidatedSuffix(name: string): string {
  const m = CONSOLIDATED_SUFFIX_PATTERN.exec(name);
  return m ? m[1] : name;
}

function sameStringSet(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false;
  const sa = [...a].sort();
  const sb = [...b].sort();
  return sa.every((v, i) => v === sb[i]);
}

async function checkFirestoreDrift(
  op: Operation
): Promise<{ ok: boolean; reason: string }> {
  if (op.expectedFirestoreSnapshotHash === null) {
    return { ok: true, reason: 'no firestore snapshot expected' };
  }
  const snap = await db.doc(`documents/${op.docId}`).get();
  if (!snap.exists) {
    return { ok: false, reason: 'firestore doc no longer exists' };
  }
  const data = snap.data()!;
  // classify側(resolveExportCategory + customer furigana取得)と完全に同一のロジックで
  // 再計算する(codex review P1/P2指摘対応: 生のdoc.categoryや、customerId/furigana抜きの
  // hashだと、documentType手動訂正・同姓同名customer付け替え・furigana訂正を見逃す)。
  const documentTypeRaw = (data.documentType as string | undefined) ?? '';
  const documentCategory = await resolveExportCategory(db, documentTypeRaw);
  const customerId = (data.customerId as string | null | undefined) ?? null;
  let customerFurigana: string | null = null;
  let driveFolderName: string | undefined;
  if (customerId) {
    const customerSnap = await db.doc(`masters/customers/items/${customerId}`).get();
    customerFurigana = customerSnap.exists ? ((customerSnap.data() as { furigana?: string }).furigana ?? null) : null;
    driveFolderName = (customerSnap.data() as { driveFolderName?: string } | undefined)?.driveFolderName;
  }
  const currentHash = computeFirestoreSnapshotHash({
    careManager: (data.careManager as string | undefined) ?? '',
    customerName: resolveDriveCustomerName((data.customerName as string | undefined) ?? '', { driveFolderName }),
    customerId,
    customerFurigana,
    documentCategory,
    documentType: documentTypeRaw,
    fileDateIso: data.fileDate ? (data.fileDate as admin.firestore.Timestamp).toDate().toISOString() : null,
  });
  if (currentHash !== op.expectedFirestoreSnapshotHash) {
    return { ok: false, reason: 'firestore snapshot drift (careManager/customerName/customerId/customerFurigana/category/fileDate changed since classify)' };
  }
  return { ok: true, reason: 'firestore snapshot matched' };
}

async function main(): Promise<void> {
  const { getDriveClient } = await import('../functions/src/utils/driveAuth');
  const { SUPPORTS_ALL_DRIVES, escapeQueryValue } = await import('../functions/src/drive/driveApiConstants');
  const { resolveChildFolderPath, resolveChildFolderPathReadOnly, PartialChildFolderPathError } = await import(
    '../functions/src/drive/childFolderResolver'
  );

  const drive: drive_v3.Drive = await getDriveClient();

  // === canonicalフォルダの再健全性確認(codex review P1指摘対応) ===
  // classify時点の健全性確認(active・rootFolderId直下)はPlanに記録されるだけで、
  // execute時には再検証されていなかった。承認からexecute実行までの間にcanonicalが
  // 移動・trashed化された場合、無効な場所へファイルを移動し続けてしまうリスクがあった。
  {
    const canonicalCheck = await drive.files.get({
      fileId: plan.canonicalFolderId,
      fields: 'id, name, parents, trashed',
      ...SUPPORTS_ALL_DRIVES,
    });
    if (canonicalCheck.data.trashed) {
      console.error(`FATAL: canonicalFolderId (${plan.canonicalFolderId}) is now trashed. Re-run classify to confirm current state.`);
      process.exit(2);
    }
    if (canonicalCheck.data.name !== plan.canonicalProvenance.name) {
      console.error(
        `FATAL: canonicalFolderId name drift (plan="${plan.canonicalProvenance.name}", runtime="${canonicalCheck.data.name}"). Re-run classify.`
      );
      process.exit(2);
    }
    if (!sameStringSet(canonicalCheck.data.parents ?? [], plan.canonicalProvenance.parents)) {
      console.error(
        `FATAL: canonicalFolderId parents drift (plan=${JSON.stringify(plan.canonicalProvenance.parents)}, runtime=${JSON.stringify(canonicalCheck.data.parents)}). Re-run classify.`
      );
      process.exit(2);
    }
  }

  // === duplicateフォルダ(root)群の再健全性確認(codex review P1指摘対応) ===
  // 個々のfile移動のGate5(precondition drift)はfile自身のparents/trashed/nameしか見ない
  // ため、file の直接の親フォルダ「ID」さえ変わらなければ、その祖先(duplicateフォルダ
  // root自体)がclassify後にrename/移動/復元されていても検知できない。特に末尾の
  // 統合済みリネーム処理は`dupProvenance.name`(classify時点の古い名前)を前提に動くため、
  // 全rootを事前に再検証しfail-closedにする。
  //
  // devリハーサル2周目(冪等性確認)で発覚した相互作用バグへの対応: 1周目のexecuteが
  // このrootを空判定→「(統合済み_YYYYMMDD)」へリネームした場合、同じplanを使った
  // 2周目はこのgateが無条件でFATALしてしまい、Gate5の per-file idempotency チェック
  // (「already migrated」skip)へ到達できなかった。「(統合済み_8桁日付)」という末尾
  // サフィックスの有無で「本質的に同じ名前」かを判定する(codex review追加指摘対応:
  // 当初はdupProvenance.nameが常に無サフィックスの前提で`${dupProvenance.name} (統合済み_...)$`
  // という固定パターンのみ許容していたが、これだと「1周目execute実行後に再classifyし、
  // 既にサフィックス付きの名前がplanへ記録された」ケースを考慮できず、2重サフィックス
  // 付与のバグを生んでいた。両方の名前からサフィックスを剥がして比較することで、
  // planの記録がサフィックス付き/なしのどちらでも同じ判定になるようにする)。
  const alreadyConsolidatedNameByDupId = new Map<string, boolean>();
  for (const dupProvenance of plan.sourceFolderProvenance) {
    const dupCheck = await drive.files.get({
      fileId: dupProvenance.id,
      fields: 'id, name, parents, trashed',
      ...SUPPORTS_ALL_DRIVES,
    });
    const liveName = dupCheck.data.name ?? '';
    const isAlreadyConsolidated =
      CONSOLIDATED_SUFFIX_PATTERN.test(liveName) &&
      stripConsolidatedSuffix(liveName) === stripConsolidatedSuffix(dupProvenance.name);
    alreadyConsolidatedNameByDupId.set(dupProvenance.id, isAlreadyConsolidated);
    const nameOk = liveName === dupProvenance.name || isAlreadyConsolidated;
    if (
      !nameOk ||
      dupCheck.data.trashed !== dupProvenance.trashed ||
      !sameStringSet(dupCheck.data.parents ?? [], dupProvenance.parents)
    ) {
      console.error(
        `FATAL: duplicateFolderId ${dupProvenance.id} drift since classify ` +
          `(plan: name="${dupProvenance.name}" trashed=${dupProvenance.trashed} parents=${JSON.stringify(dupProvenance.parents)}, ` +
          `runtime: name="${liveName}" trashed=${dupCheck.data.trashed} parents=${JSON.stringify(dupCheck.data.parents)}). Re-run classify.`
      );
      process.exit(2);
    }
  }

  const fileMoves: FileMoveManifestEntry[] = [];
  const folderRenames: FolderRenameManifestEntry[] = [];
  const restoredTargetFolderIdSet = new Set<string>();
  const createdTargetFolderIdSet = new Set<string>();

  async function processOperation(op: Operation, currentlyExecuting: boolean): Promise<OperationOutcome> {
    // Gate 0 (defense-in-depth)
    if (op.classification === 'ManualReviewRequired' && op.recommendedAction !== 'manual-review') {
      return {
        operationId: op.operationId,
        docId: op.docId,
        action: op.recommendedAction,
        status: 'gate-rejected',
        reason: `defense-in-depth: ManualReviewRequired classification must use manual-review action (got ${op.recommendedAction})`,
      };
    }

    // Gate 8: action ↔ provenanceRequired invariant
    const invariantResult = verifyActionProvenanceInvariant(op.recommendedAction, op.provenanceRequired);
    if (!invariantResult.ok) {
      return {
        operationId: op.operationId,
        docId: op.docId,
        action: op.recommendedAction,
        status: 'gate-rejected',
        reason: invariantResult.reason,
      };
    }

    // Gate 2: operationId 認可
    if (!approvedOpIds.has(op.operationId)) {
      return {
        operationId: op.operationId,
        docId: op.docId,
        action: op.recommendedAction,
        status: 'gate-rejected',
        reason: 'operationId not in approvedOperationIds',
      };
    }

    if (op.recommendedAction === 'manual-review') {
      return {
        operationId: op.operationId,
        docId: op.docId,
        action: op.recommendedAction,
        status: 'skipped',
        reason: 'manual-review action: no automated execution',
      };
    }

    // Gate 3: path 認可(実際の現在の親フォルダ基準)
    const sourceParent = op.expectedParents[0];
    const approvedPath = sourceParent ? buildDrivePath(sourceParent, op.driveFileId) : null;
    if (!approvedPath || !approvedPaths.has(approvedPath)) {
      return {
        operationId: op.operationId,
        docId: op.docId,
        action: op.recommendedAction,
        status: 'gate-rejected',
        reason: `path not in approvedPaths: ${approvedPath ?? '<no source parent>'}`,
      };
    }

    // 冪等性チェック(precondition評価より前。既に完了済みの移動をdriftとして
    // silent skipしないため、collision版のF-A3と同じ順序)
    const readOnlyTargetId = await resolveChildFolderPathReadOnly(drive, plan.canonicalFolderId, op.targetSegments);
    const liveForIdempotency = await fetchLiveSnapshot(drive, op.driveFileId, SUPPORTS_ALL_DRIVES);
    if (readOnlyTargetId !== null && liveForIdempotency.parents.includes(readOnlyTargetId)) {
      return {
        operationId: op.operationId,
        docId: op.docId,
        action: op.recommendedAction,
        status: 'skipped',
        reason: 'already migrated (idempotent)',
      };
    }

    // Gate 5: precondition drift(Drive側 + Firestore側、同一のfetch結果を再利用)
    const parentsMatch = sameStringSet(liveForIdempotency.parents, op.expectedParents);
    if (!parentsMatch || liveForIdempotency.trashed !== op.expectedTrashed || liveForIdempotency.name !== op.expectedName) {
      return {
        operationId: op.operationId,
        docId: op.docId,
        action: op.recommendedAction,
        status: 'skipped',
        reason: `precondition mismatch: drive drift (parents=${JSON.stringify(liveForIdempotency.parents)} vs expected=${JSON.stringify(op.expectedParents)}, trashed=${liveForIdempotency.trashed} vs expected=${op.expectedTrashed}, name="${liveForIdempotency.name}" vs expected="${op.expectedName}")`,
      };
    }

    // codex review 6巡目P1指摘対応: 上のparentsMatchはfile自身のparentsが
    // classify時点と同一かのみを見る。classify後に中間フォルダ(顧客/カテゴリ階層)
    // 自体がduplicate root配下から別の場所へ移動された場合、file自身のparentsは
    // 変化しないためこのdrift検知をすり抜ける。fileの直接の親が今も
    // op.sourceFolderId配下に実在するか、親を辿って再確認する。
    const directParent = liveForIdempotency.parents[0];
    if (directParent) {
      const stillUnderSource = await isDescendantOfOrEqual(
        drive,
        directParent,
        op.sourceFolderId,
        SUPPORTS_ALL_DRIVES
      );
      if (!stillUnderSource) {
        return {
          operationId: op.operationId,
          docId: op.docId,
          action: op.recommendedAction,
          status: 'skipped',
          reason: `precondition mismatch: file's containing folder ${directParent} is no longer nested under source duplicate root ${op.sourceFolderId} (an intermediate folder may have been reparented since classification)`,
        };
      }
    }

    const firestoreDrift = await checkFirestoreDrift(op);
    if (!firestoreDrift.ok) {
      return {
        operationId: op.operationId,
        docId: op.docId,
        action: op.recommendedAction,
        status: 'skipped',
        reason: `precondition mismatch: ${firestoreDrift.reason}`,
      };
    }

    // 移動先の競合を再確認(codex review P1指摘対応): classify時点では競合なしと
    // 判定されていても、承認からexecute実行までの間に別のエクスポート等が同一
    // docSplitDocIdのファイルを移動先へ作成している可能性がある。readOnlyTargetIdが
    // 既に存在する場合のみ、そこに他ファイルが無いか再確認する。
    if (readOnlyTargetId !== null && op.docId !== '<unresolved>') {
      const conflictCheck = await drive.files.list({
        q: `'${readOnlyTargetId}' in parents and appProperties has { key='docSplitDocId' and value='${escapeQueryValue(op.docId)}' }`,
        fields: 'files(id)',
        includeItemsFromAllDrives: true,
        ...SUPPORTS_ALL_DRIVES,
      });
      const conflictingFiles = (conflictCheck.data.files ?? []).filter((f) => f.id !== op.driveFileId);
      if (conflictingFiles.length > 0) {
        return {
          operationId: op.operationId,
          docId: op.docId,
          action: op.recommendedAction,
          status: 'skipped',
          reason: `precondition mismatch: destination conflict detected at execution time (${conflictingFiles.length} other file(s) with same docSplitDocId already at target)`,
        };
      }
    }

    // Gate 9a/9b: provenance completeness + runtime再照合(Gate5と同一fetch結果を再利用、
    // Driveメタデータ取得は軽量なためPDF版のような二重ダウンロード回避の必要がない)
    if (op.provenanceRequired) {
      const completeness = verifyFolderProvenanceCompleteness(op.provenance);
      if (!completeness.ok) {
        return {
          operationId: op.operationId,
          docId: op.docId,
          action: op.recommendedAction,
          status: 'gate-rejected',
          reason: `provenance: ${completeness.reason}`,
        };
      }
      const runtimeProvenance: FolderFileProvenance = {
        fileId: op.driveFileId,
        version: liveForIdempotency.version,
        md5Checksum: liveForIdempotency.md5Checksum,
        headRevisionId: liveForIdempotency.headRevisionId,
      };
      const matchResult = verifyFolderProvenanceMatch(op.provenance as FolderFileProvenance, runtimeProvenance);
      if (!matchResult.ok) {
        return {
          operationId: op.operationId,
          docId: op.docId,
          action: op.recommendedAction,
          status: 'gate-rejected',
          reason: `provenance: ${matchResult.reason}`,
        };
      }
    }

    if (!currentlyExecuting) {
      return {
        operationId: op.operationId,
        docId: op.docId,
        action: op.recommendedAction,
        status: 'dry-run',
        reason: 'all gates passed; would execute',
        details: { targetSegments: op.targetSegments },
      };
    }

    // === 実行 ===
    try {
      const { id: targetFolderId, restoredFolderIds, createdFolderIds } = await resolveChildFolderPath(
        drive,
        db,
        plan.canonicalFolderId,
        op.targetSegments
      );
      for (const id of restoredFolderIds) restoredTargetFolderIdSet.add(id);
      for (const id of createdFolderIds) createdTargetFolderIdSet.add(id);

      // 書込み直前の最終競合再確認(codex review 3巡目P2指摘対応): 上のGate5後の競合
      // チェックはreadOnlyTargetIdがnull(移動先パス未作成)の場合skipしていた。
      // resolveChildFolderPathがこの間にパスを新規作成した場合、その一瞬の隙間で
      // 別プロセスが同一docSplitDocIdのファイルを同じ場所へ作成している可能性を
      // 排除できないため、実際の書込み直前にtargetFolderId基準で再確認する。
      if (op.docId !== '<unresolved>') {
        const finalConflictCheck = await drive.files.list({
          q: `'${targetFolderId}' in parents and appProperties has { key='docSplitDocId' and value='${escapeQueryValue(op.docId)}' }`,
          fields: 'files(id)',
          includeItemsFromAllDrives: true,
          ...SUPPORTS_ALL_DRIVES,
        });
        const finalConflicts = (finalConflictCheck.data.files ?? []).filter((f) => f.id !== op.driveFileId);
        if (finalConflicts.length > 0) {
          return {
            operationId: op.operationId,
            docId: op.docId,
            action: op.recommendedAction,
            status: 'skipped',
            reason: `precondition mismatch: destination conflict detected immediately before write (${finalConflicts.length} other file(s) with same docSplitDocId already at target)`,
          };
        }
      }

      try {
        await drive.files.update({
          fileId: op.driveFileId,
          addParents: targetFolderId,
          removeParents: liveForIdempotency.parents.join(','),
          requestBody: { trashed: false },
          fields: 'id, parents, trashed',
          ...SUPPORTS_ALL_DRIVES,
        });
      } catch (updateErr) {
        // codex review 8巡目P1指摘対応: タイムアウト/切断でawaitが例外を投げても、
        // Drive側では実際に移動が成功している可能性がある(server-sideの変更は適用済み
        // だがclient側がレスポンスを受け取れなかったケース)。この場合そのままerror扱い
        // にすると、fileMovesへ記録されない「rollback不能な成功move」が発生し、後続の
        // 空判定によるフォルダrenameも誤爆しうる。例外を即座に再送出せず、まず現在の
        // 実際の状態を再確認し、既に移動が成功していれば通常のexecuted経路へ合流させる。
        const reconciled = await fetchLiveSnapshot(drive, op.driveFileId, SUPPORTS_ALL_DRIVES).catch(() => null);
        const alreadyMoved =
          reconciled !== null && reconciled.parents.includes(targetFolderId) && reconciled.trashed === false;
        if (!alreadyMoved) {
          throw updateErr;
        }
        console.log(
          `⚠️  ${op.operationId} ${op.docId}: drive.files.update()がclient側で例外を返しましたが、再確認の結果Drive側では移動が成功していました(reconciled)`
        );
      }
      fileMoves.push({
        operationId: op.operationId,
        docId: op.docId,
        driveFileId: op.driveFileId,
        sourceRootId: op.sourceFolderId,
        oldParents: liveForIdempotency.parents,
        oldTrashed: liveForIdempotency.trashed,
        oldName: liveForIdempotency.name,
        newParentId: targetFolderId,
        timestamp: new Date().toISOString(),
      });
      return {
        operationId: op.operationId,
        docId: op.docId,
        action: op.recommendedAction,
        status: 'executed',
        reason: 'moved to canonical subtree',
        details: { newParentId: targetFolderId },
      };
    } catch (err) {
      // codex review 4巡目P2指摘対応: 階層の途中でresolveChildFolderPathが失敗した
      // 場合でも、それまでにDrive上でuntrash/作成済みのフォルダはPartialChildFolderPathError
      // 経由で伝搬されるため、失敗理由をerror outcomeにする前にmanifestへ確実に記録する
      // (記録漏れがあるとrollbackで復元できない孤立フォルダになる)。
      if (err instanceof PartialChildFolderPathError) {
        for (const id of err.restoredFolderIds) restoredTargetFolderIdSet.add(id);
        for (const id of err.createdFolderIds) createdTargetFolderIdSet.add(id);
      }
      return {
        operationId: op.operationId,
        docId: op.docId,
        action: op.recommendedAction,
        status: 'error',
        reason: (err as Error).message,
      };
    }
  }

  const OUTCOME_SYMBOLS: Record<string, string> = {
    executed: '✅',
    'dry-run': '📋',
    skipped: '⏭️ ',
    'gate-rejected': '🚫',
    error: '❌',
  };

  function summarize(outcomes: OperationOutcome[]): Record<string, number> {
    return outcomes.reduce(
      (acc, o) => {
        acc[o.status] = (acc[o.status] || 0) + 1;
        return acc;
      },
      {} as Record<string, number>
    );
  }

  console.log(`Project: ${projectId}`);
  console.log(`Plan   : ${planFile} (planId=${plan.planId}, schemaVersion=${plan.schemaVersion})`);
  console.log(`Approval: ${approvalFile}`);
  console.log(`Mode   : ${execute ? 'EXECUTE (preflight + write)' : 'DRY-RUN (preflight only)'}`);
  if (operationsFilter) {
    console.log(`Filter : ${[...operationsFilter].join(', ')}`);
  }

  const ops = operationsFilter
    ? plan.operations.filter((op) => operationsFilter.has(op.operationId))
    : plan.operations;
  console.log(`Processing ${ops.length}/${plan.operations.length} operations...`);

  console.log('\n[Phase 1/2] Preflight (write-free gate evaluation)\n');
  const preflightOutcomes: OperationOutcome[] = [];
  for (const op of ops) {
    const outcome = await processOperation(op, false);
    preflightOutcomes.push(outcome);
    console.log(`${OUTCOME_SYMBOLS[outcome.status] ?? '?'} ${outcome.operationId} ${outcome.docId}: ${outcome.reason}`);
  }
  const preflightSummary = summarize(preflightOutcomes);
  console.log('\n=== Preflight Summary ===');
  console.log(JSON.stringify(preflightSummary, null, 2));

  const hasPreflightFailure =
    (preflightSummary['gate-rejected'] ?? 0) > 0 || (preflightSummary['error'] ?? 0) > 0;

  if (hasPreflightFailure || !execute) {
    await admin.app().delete();
    if (hasPreflightFailure) {
      console.error('\nFATAL: preflight phase had gate-rejected or error outcomes. Write phase aborted.');
      process.exit(1);
    }
    process.exit(0);
  }

  console.log('\n[Phase 2/2] Write (preflight passed, executing destructive actions)\n');
  const writeOutcomes: OperationOutcome[] = [];
  for (const op of ops) {
    const outcome = await processOperation(op, true);
    writeOutcomes.push(outcome);
    console.log(`${OUTCOME_SYMBOLS[outcome.status] ?? '?'} ${outcome.operationId} ${outcome.docId}: ${outcome.reason}`);
    // codex review 4巡目P1指摘対応: writeループはsequentialなので(Promise.allしていない)、
    // 各file移動の直後にmanifestを永続化して安全(このoutcomeがexecutedでなくても
    // 冪等な上書きなのでコスト無視できる)。ループの途中でプロセスがクラッシュ/kill
    // された場合でも、それまでに成功したfile移動をrollback可能な状態にする。
    fs.writeFileSync(manifestOutFile, JSON.stringify(buildManifest(), null, 2));
  }
  const writeSummary = summarize(writeOutcomes);
  console.log('\n=== Write Summary ===');
  console.log(JSON.stringify(writeSummary, null, 2));

  function buildManifest(): ExecutionManifest {
    return {
      planId: plan.planId,
      environment: plan.environment,
      fileMoves,
      folderRenames,
      restoredTargetFolderIds: [...restoredTargetFolderIdSet],
      createdTargetFolderIds: [...createdTargetFolderIdSet],
    };
  }

  // チェックポイント書き込み(codex review P1指摘対応): 後続の統合済みリネーム走査
  // (isFolderTreeEmptyの再帰列挙)が一時的なDrive APIエラー等でthrowした場合でも、
  // ここまでに成功したfile移動のmanifestを確実に残す(rollbackに必須の記録)。
  fs.writeFileSync(manifestOutFile, JSON.stringify(buildManifest(), null, 2));

  const writeSkippedDrift = writeOutcomes.filter(
    (o) => o.status === 'skipped' && o.reason.startsWith('precondition mismatch')
  );
  if (writeSkippedDrift.length > 0) {
    console.error(`\nFATAL: ${writeSkippedDrift.length} op(s) had precondition drift between preflight and write phase. These ops were NOT executed:`);
    for (const o of writeSkippedDrift) {
      console.error(`  - ${o.operationId} ${o.docId}: ${o.reason}`);
    }
    console.error('');
    console.error(DRIFT_RUNBOOK);
    fs.writeFileSync(manifestOutFile, JSON.stringify(buildManifest(), null, 2));
    await admin.app().delete();
    process.exit(1);
  }

  // ─── 統合済みduplicateフォルダの終端処理(全ファイル移動済みならrename) ────
  // write phaseでdriftが1件もなかった場合のみ実施(部分的な状態でrenameしない)。
  async function isFolderTreeEmpty(folderId: string): Promise<boolean> {
    let pageToken: string | undefined;
    do {
      const res = await drive.files.list({
        q: `'${folderId}' in parents`,
        fields: 'nextPageToken, files(id, mimeType)',
        includeItemsFromAllDrives: true,
        pageSize: 100,
        pageToken,
        ...SUPPORTS_ALL_DRIVES,
      });
      for (const f of res.data.files ?? []) {
        if (f.mimeType === 'application/vnd.google-apps.folder') {
          if (f.id && !(await isFolderTreeEmpty(f.id))) return false;
        } else {
          return false;
        }
      }
      pageToken = res.data.nextPageToken ?? undefined;
    } while (pageToken);
    return true;
  }

  const renameStamp = new Date().toISOString().slice(0, 10).replace(/-/g, '');
  for (const dupProvenance of plan.sourceFolderProvenance) {
    // codex review P1指摘対応: isFolderTreeEmpty自体のthrow(一時的なDrive APIエラー等)も
    // このtry/catchで吸収し、1フォルダの失敗が後続フォルダのリネーム処理や、既に
    // 書き込み済みのmanifest(上のチェックポイント参照)を失わせないようにする。
    try {
      // 冪等性対応: 前回runで既に「(統合済み_YYYYMMDD)」へリネーム済みのrootは、
      // 二重サフィックス付与や無駄なDrive書込みを避けるため再リネームしない。
      if (alreadyConsolidatedNameByDupId.get(dupProvenance.id)) continue;
      const empty = await isFolderTreeEmpty(dupProvenance.id);
      if (!empty) continue;
      const newName = `${stripConsolidatedSuffix(dupProvenance.name)} (統合済み_${renameStamp})`;
      await drive.files.update({
        fileId: dupProvenance.id,
        requestBody: { name: newName },
        fields: 'id',
        ...SUPPORTS_ALL_DRIVES,
      });
      folderRenames.push({
        folderId: dupProvenance.id,
        oldName: dupProvenance.name,
        newName,
        timestamp: new Date().toISOString(),
      });
      console.log(`📁 統合済みリネーム: ${dupProvenance.id} "${dupProvenance.name}" → "${newName}"`);
    } catch (err) {
      console.error(`⚠️  duplicateフォルダ ${dupProvenance.id} の空判定/リネームに失敗: ${(err as Error).message}`);
    }
  }

  fs.writeFileSync(manifestOutFile, JSON.stringify(buildManifest(), null, 2));
  console.log(
    `\nManifest written to ${manifestOutFile} (${fileMoves.length} file moves, ${folderRenames.length} folder renames, ${restoredTargetFolderIdSet.size} restored target folders, ${createdTargetFolderIdSet.size} created target folders)`
  );

  await admin.app().delete();

  if ((writeSummary['error'] ?? 0) > 0) {
    process.exit(1);
  }
}

main().catch(async (err) => {
  console.error('Failed:', err);
  try {
    await admin.app().delete();
  } catch {
    /* ignore */
  }
  process.exit(1);
});
