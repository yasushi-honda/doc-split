#!/usr/bin/env ts-node
/**
 * 表記ゆれ重複マスター統合スクリプト(2026-07-27)
 *
 * `check-customer-master-integrity.js`の[B]表記ゆれ重複候補(正規化後は一致するが生文字列は
 * 相違、姓名間スペースの有無等)を、1件のマスターへ統合する。明示的な`isDuplicate`フラグが
 * 立たない=同姓同名の別人ではないという判断(decision-maker確認済み、2026-07-27)による。
 *
 * ポリシー: 紐づく書類数が多い方を正式表記(canonical)として残し、書類の付け替え件数を
 * 最小化する。敗者側の生名は、既存の「許容表記」機構(`CustomerMaster.aliases`)へ追加する
 * (新規の仕組みは導入しない)。furigana/careManagerName/notesはcanonical側が欠損している
 * 場合のみ敗者から補完する(上書きしない)。
 *
 * 安全対策(evaluatorレビュー指摘対応、2026-07-27):
 * - 完全一致([A]、真の同姓同名候補)がグループ内に紛れ込んでいる場合は
 *   `groupNotationDuplicates`が丸ごと対象外にする。除外グループは`findExcludedNotationGroups`
 *   で可視化し、コンソールへ警告出力する(自動統合はせず手動確認へ回す)。
 * - `isDuplicate`フラグは自動統合を許可する側の唯一の安全網にはできない(force-addは衝突
 *   ペアの片側にしか付与せず、`updateCustomer`には重複チェックが一切ないことが
 *   `functions/src/drive/customerAmbiguityGate.ts`で既に文書化されている)ため、furigana
 *   (読み仮名)が2件以上で食い違うグループも対象外にする(code-review 5巡目指摘対応、
 *   2026-07-27)。
 * - `--execute`前に、`cleanup-ambiguous-collision-docs.ts`と同型の`--backup-out`で
 *   敗者マスターの全フィールド+付け替え対象書類IDをJSONへ書き出す(dry-runでも出力、
 *   レビュー材料兼復旧材料)。
 * - 敗者マスター削除の直前(書類付け替え・canonicalマスター更新の直後)に、そのcustomerId
 *   を参照するdocumentが新たに増えていないか再検証する(本番kanameoneはGmail取込が継続
 *   稼働中のため、書類再取得と削除の間に新規docがloserのcustomerIdへ割り当てられる
 *   レースを完全には排除できない)。検出した場合はその敗者の削除・マージのみスキップし、
 *   書類の付け替え自体は既に完了済みのため実害は限定的。再検証は必ず書類付け替えの
 *   「後」に行うこと(2026-07-27実装時に自己検出: 付け替えより前に行うと、まだ
 *   付け替えていない敗者自身の既知の書類を「新規レース」と誤検知してしまう)。
 * - 書類付け替えの書込み直前に、documentのcustomerIdが依然として敗者のままかを
 *   トランザクション内で再検証する(code-review 7巡目指摘対応、2026-07-27: 敗者削除直前の
 *   再検証は敗者へ新規docが増えたケースのみを検知し、Phase1の書類一覧取得〜Phase3の
 *   書込みの間に他プロセス(継続稼働中のGmail取込によるOCR再分類・人間による手動再割当)が
 *   documentのcustomerIdを敗者から第三者へ変更していた場合、それを検知せず誤って
 *   canonicalへ上書きしてしまう穴があった)。変化を検知した書類は付け替えをスキップし
 *   手動確認へ回す。
 * - 書類付け替え時のcareManager/careManagerKeyは、canonical自身の値があればそれを、
 *   なければPhase1時点(全敗者、confirmedLosers確定前)の補完値を使う(code-review指摘
 *   対応、2026-07-27: `functions/src/triggers/syncCareManager.ts`はcanonical自身の
 *   careManagerNameが変化した時のみ発火するトリガーのため、旧実装はcustomerId/
 *   customerNameのみ更新し敗者側の古い担当ケアマネの値が書類に残り続けていた)。canonical
 *   自身のcareManagerNameは、このグループのPhase3処理開始直前に再取得する(code-review
 *   10巡目指摘対応、2026-07-27: choice.canonicalはPhase1時点のスナップショットのため、
 *   複数グループ処理の間に運用者が管理画面でcanonicalのcareManagerNameを更新していても
 *   検知できず、古い値を書類へ焼き付けてしまっていた。canonicalマスター自身の更新(後述)
 *   は既にトランザクション再検証済みだったが、書類側のペイロード構築には未適用だった)。
 * - 計画(Phase1)→バックアップ書出し(Phase2)→実行(Phase3)の3段階構成(evaluator再指摘
 *   対応、2026-07-27: 旧実装はグループ単位のexecute直後にバックアップを書き出しており、
 *   途中のグループで例外が発生すると復旧材料が一切残らなかった)。この分離により、複数
 *   グループ実行時は「書類の読み取り」から「実際の付け替え書込み」までの間隔が旧実装より
 *   広がる(全グループのPhase1完了+バックアップ書出しを待つため)。ここでも上記の削除直前
 *   再検証が安全網として働くため、レースが起きても実害はマスター削除スキップ止まりで、
 *   データ消失やbroken referenceには至らない(evaluator確認済み)。
 *
 * 判定ロジックは`scripts/lib/notationDuplicateMerge.ts`の純粋関数を使用。
 *
 * 使用方法:
 *   FIREBASE_PROJECT_ID=docsplit-kanameone npx ts-node scripts/merge-notation-duplicate-masters.ts               # dry-run(既定)
 *   FIREBASE_PROJECT_ID=docsplit-kanameone npx ts-node scripts/merge-notation-duplicate-masters.ts --execute      # 実行
 *   FIREBASE_PROJECT_ID=docsplit-kanameone npx ts-node scripts/merge-notation-duplicate-masters.ts --backup-out <path>  # バックアップ出力先を明示指定
 */

import * as admin from 'firebase-admin';
import * as fs from 'fs';
import * as path from 'path';
import {
  CustomerRecord,
  partitionNotationGroups,
  pickCanonical,
  buildMergedMasterUpdate,
  buildDocumentRepointPayload,
  resolveConfirmedLosers,
  resolveInitialCareManagerName,
  resolveFinalCareManagerName,
} from './lib/notationDuplicateMerge';

const projectId = process.env.FIREBASE_PROJECT_ID;
if (!projectId) {
  console.error('FIREBASE_PROJECT_ID を設定してください');
  process.exit(1);
}

const execute = process.argv.includes('--execute');

function getOpt(flag: string): string | undefined {
  const idx = process.argv.indexOf(flag);
  if (idx === -1) return undefined;
  return process.argv[idx + 1];
}
const backupOut =
  getOpt('--backup-out') || path.join(process.cwd(), `merge-notation-duplicate-masters-backup-${projectId}.json`);

admin.initializeApp({ projectId });
const db = admin.firestore();

function asString(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

async function fetchAllCustomers(): Promise<CustomerRecord[]> {
  const snap = await db.collection('masters/customers/items').get();
  return snap.docs.map((d) => {
    const data = d.data();
    return {
      id: d.id,
      name: asString(data.name).trim(),
      furigana: asString(data.furigana).trim(),
      careManagerName: asString(data.careManagerName).trim(),
      notes: asString(data.notes).trim(),
      aliases: Array.isArray(data.aliases) ? data.aliases.filter((a: unknown) => typeof a === 'string') : [],
      isDuplicate: data.isDuplicate === true,
      driveFolderName: asString(data.driveFolderName).trim(),
    };
  });
}

async function countDocumentsByCustomerId(customerId: string): Promise<number> {
  const snap = await db.collection('documents').where('customerId', '==', customerId).count().get();
  return snap.data().count;
}

/**
 * documentのcustomerIdが書込み直前時点でも依然として`expectedCustomerId`のままであれば
 * `payload`を書込み、そうでなければ何もせずfalseを返す(純粋なcustomerId一致判定+書込みの
 * 組)。書類付け替え・careManagerName再補正の両方で同一の「書込み直前トランザクション
 * 再検証」パターンを使っていたため、1箇所に集約する(code-review 11巡目指摘対応、
 * 2026-07-27: 重複実装のままだと、将来の再検証ロジック変更(precondition追加・リトライ等)を
 * 片方だけに適用してしまうリスクがあった。実際、round7で書類付け替えループに追加した
 * 再検証がround8まで補正ループへ適用漏れになっていた前例がある)。
 */
async function repointDocumentIfCustomerIdMatches(
  docRef: FirebaseFirestore.DocumentReference,
  expectedCustomerId: string,
  payload: ReturnType<typeof buildDocumentRepointPayload>
): Promise<boolean> {
  return db.runTransaction(async (tx) => {
    const snap = await tx.get(docRef);
    if (!snap.exists || snap.data()?.customerId !== expectedCustomerId) {
      return false;
    }
    tx.update(docRef, payload);
    return true;
  });
}

interface BackupGroupEntry {
  canonical: CustomerRecord;
  losers: Array<{ master: CustomerRecord; affectedDocumentIds: string[] }>;
  update: ReturnType<typeof buildMergedMasterUpdate>;
  // Phase 3実行後にのみ設定される。Phase1の`update`(全敗者ベースの計画)とは異なり、
  // 削除直前の再検証で確定したconfirmedLosersを基準にした「実際に適用された」内容
  // (code-review 4巡目指摘対応、2026-07-27)。グループ処理中に例外が発生した場合も
  // 必ず設定する(error/repointedDocumentIdsのみ入る)。未設定のままだと、バックアップ
  // JSON(復旧材料)だけを見た運用者が「Phase3が実行されなかった」のか「実行され途中で
  // 失敗した」のか区別できない(code-review 6巡目指摘対応、2026-07-27)。
  appliedResult?: {
    confirmedLoserIds: string[];
    skippedLoserIds: string[];
    appliedUpdate: ReturnType<typeof buildMergedMasterUpdate> | null;
    error?: string;
    repointedDocumentIds?: string[];
  };
}

async function main(): Promise<void> {
  console.log(`プロジェクト: ${projectId}`);
  console.log(`モード: ${execute ? '実行(書込みあり)' : 'dry-run(書込みゼロ)'}`);
  console.log('---\n');

  const customers = await fetchAllCustomers();
  // partitionNotationGroups()は1回のグルーピングでincluded/excludedを同時に返す
  // (code-review指摘対応、2026-07-27: groupNotationDuplicates/findExcludedNotationGroupsを
  // 続けて呼ぶと同じグルーピング処理が2回走っていた)。
  const { included: groups, excluded: excludedGroups } = partitionNotationGroups(customers);

  if (excludedGroups.length > 0) {
    // 除外理由は完全一致サブグループ混在/isDuplicateフラグ/furigana食い違いのいずれか
    // (partitionNotationGroupsのisExcluded参照)。手動確認しやすいよう、check-customer
    // -master-integrity.jsの[A]診断出力と同様にfurigana/isDuplicateを併記する
    // (code-review 5巡目指摘対応、2026-07-27: furigana食い違い安全網の追加により
    // 除外理由が「完全一致サブグループ」固定のメッセージでは不正確になったため)。
    console.log(
      `⚠️ ${excludedGroups.length}組は自動統合の対象外です(完全一致の同姓同名候補混在/isDuplicateフラグ/Driveのフォルダ名あり/furigana食い違いのいずれか)。手動確認してください:`
    );
    for (const g of excludedGroups) {
      console.log(
        `  ${g.members
          .map(
            (m) =>
              `「${m.name}」(id=${m.id.slice(0, 12)}…, isDuplicate=${m.isDuplicate}, フリガナ=${m.furigana || '(欠損)'})`
          )
          .join(' / ')}`
      );
    }
    console.log('');
  }

  console.log(`[B] 表記ゆれ重複候補: ${groups.length}組\n`);

  if (groups.length === 0) {
    // ここでprocess.exit()して早期returnしない。excludedGroups(手動確認が必要な候補)が
    // 存在する場合、Phase2のバックアップ書き出しをスキップすると唯一の永続的なレビュー
    // 材料が失われる(code-review 6巡目指摘対応、2026-07-27: run-ops-script.ymlの
    // upload-artifactは`if-no-files-found: warn`のためファイル未生成時は警告のみで
    // 継続し、stdoutはCI上のsecret maskingで欠落しうるためレビュー材料として信頼できない、
    // 既存の`--backup-out`採用理由と同じ)。Phase1のループは0件のため実質no-opで、
    // Phase2は空のgroups(または既存のexcludedGroups)を含むバックアップを書き出す。
    console.log('対象なし(自動統合可能な表記ゆれグループはありません)。');
  }

  // Phase 1: 計画フェーズ。全グループの統合計画(canonical/losers/付け替え対象書類ID)を
  // 読み取り専用で確定させる。書込みは一切行わない。
  let totalDocsRepointed = 0;
  const plannedGroups: Array<{ choice: ReturnType<typeof pickCanonical>; entry: BackupGroupEntry }> = [];

  for (const group of groups) {
    // 全メンバーの書類一覧を`.get()`で1回だけ取得し、件数(canonical選定用)と
    // 実際のdocument ID一覧(敗者の付け替え用)の両方をここから導出する
    // (code-review指摘対応、2026-07-27: 旧実装は全メンバーにcount()を実行した後、
    // 敗者についてのみ同一条件で改めて`.get()`しており、敗者分は毎回二重クエリだった)。
    // メンバー間のクエリは互いに独立(読み取り専用・書込みなし)のため並列実行する
    // (code-review 5巡目指摘対応、2026-07-27: 旧実装はfor文内でawaitしておりN件の
    // メンバーがいるグループではN回分のラウンドトリップが直列に積み上がっていた)。
    const counts = new Map<string, number>();
    const docsByMemberId = new Map<string, string[]>();
    const memberDocs = await Promise.all(
      group.members.map(async (member) => {
        const docsSnap = await db.collection('documents').where('customerId', '==', member.id).get();
        return { memberId: member.id, docIds: docsSnap.docs.map((d) => d.id) };
      })
    );
    for (const { memberId, docIds } of memberDocs) {
      counts.set(memberId, docIds.length);
      docsByMemberId.set(memberId, docIds);
    }

    const choice = pickCanonical(group, counts);
    const update = buildMergedMasterUpdate(choice);

    console.log(`グループ: ${group.members.map((m) => `「${m.name}」(${counts.get(m.id)}件)`).join(' / ')}`);
    console.log(`  → canonical: 「${choice.canonical.name}」(id=${choice.canonical.id.slice(0, 12)}…)`);

    const loserEntries: BackupGroupEntry['losers'] = [];
    for (const loser of choice.losers) {
      const affectedDocumentIds = docsByMemberId.get(loser.id) ?? [];
      loserEntries.push({ master: loser, affectedDocumentIds });
      console.log(
        `  → 敗者: 「${loser.name}」(id=${loser.id.slice(0, 12)}…, 書類${affectedDocumentIds.length}件を付け替え)`
      );
      totalDocsRepointed += affectedDocumentIds.length;
    }
    if (update.aliasesToAdd.length > 0) {
      console.log(`  → aliases追加: ${update.aliasesToAdd.map((a) => `「${a}」`).join(', ')}`);
    }
    if (update.furigana) console.log(`  → furigana補完: 「${update.furigana}」`);
    if (update.careManagerName) console.log(`  → careManagerName補完: 「${update.careManagerName}」`);
    if (update.notes) console.log(`  → notes補完: 「${update.notes}」`);
    console.log('');

    plannedGroups.push({ choice, entry: { canonical: choice.canonical, losers: loserEntries, update } });
  }

  // Phase 2: バックアップ書き出し。破壊的な書込み(Phase 3)より必ず前に行う
  // (evaluator指摘対応、2026-07-27: 従来はグループ単位のexecute直後に書き出しており、
  // 途中のグループで例外が発生すると復旧材料が一切残らなかった)。dry-runでも出力され
  // レビュー材料として使える。
  const backupPayload: {
    exportedAt: string;
    appliedAt?: string;
    projectId: string | undefined;
    mode: string;
    excludedGroups: Array<{ members: CustomerRecord[] }>;
    groups: BackupGroupEntry[];
  } = {
    exportedAt: new Date().toISOString(),
    projectId,
    mode: execute ? 'execute' : 'dry-run',
    excludedGroups: excludedGroups.map((g) => ({ members: g.members })),
    groups: plannedGroups.map((p) => p.entry),
  };
  fs.writeFileSync(backupOut, JSON.stringify(backupPayload, null, 2));
  console.log(`バックアップ/レビュー用JSONを保存しました: ${backupOut}\n`);

  // Phase 3: 実行フェーズ(--executeのみ)。Phase 1で確定済みの計画に基づき書込みを行う。
  // グループ単位でtry/catchし、1グループの失敗が残り全グループを無音で巻き込まないように
  // する(code-review指摘対応、2026-07-27: 旧実装は例外がmain().catch()まで伝播し
  // process.exit(1)するのみで、途中グループの成功/失敗が要約されなかった)。
  let succeededGroupCount = 0;
  const failedGroups: string[] = [];

  if (execute) {
    for (const { choice, entry } of plannedGroups) {
      // try/catchの外で宣言し、例外発生時もcatch節から参照できるようにする
      // (code-review 6巡目指摘対応、2026-07-27: 途中まで書類が付け替え済みの状態で
      // 例外が発生した場合、appliedResultに記録がないと復旧材料(バックアップJSON)から
      // 「どの書類が既に付け替え済みか」を判別できなかった)。
      const repointedDocumentIds = new Set<string>();
      // 敗者マスター削除は複数件を順次実行するため、途中で例外が発生すると一部の敗者は
      // 既に削除済み(不可逆)という状態になりうる。canonicalマスター自身への更新は削除
      // ループより前に完了しているため、例外発生時点で「canonical更新は完了済みか」
      // 「どの敗者まで削除が完了したか」を正確に記録する必要がある(code-review 9巡目
      // 指摘対応、2026-07-27: 未修正だと途中で例外が発生した場合にappliedResult.
      // confirmedLoserIdsが空配列になり、実際には削除済みの敗者マスターが「削除されて
      // いない」ものとしてバックアップJSONに記録されてしまっていた)。
      const deletedLoserIds = new Set<string>();
      let canonicalMasterUpdateApplied: ReturnType<typeof buildMergedMasterUpdate> | null = null;
      try {
        // 書類付け替え。canonical自身のcareManagerNameが既に設定されていればそれを、
        // 未設定ならPhase1で全敗者(entry.update、confirmedLosers確定前)から計算した
        // 補完値を使う(code-review指摘対応、2026-07-27: 旧実装はcustomerId/customerName
        // のみ更新しcareManager/careManagerKeyへ触れず、敗者側の古い担当ケアマネの値が
        // 付け替え後も残ってしまっていた。functions/src/triggers/syncCareManager.tsは
        // canonical自身のcareManagerName値が変化した時のみ発火するため、既に値が設定済み
        // のcanonicalへ統合する場合はトリガーが発火せず書類側が永久に古いままになりえた)。
        // ここでconfirmedLosers確定前のPhase1計算値を使うのは、削除直前の再検証(後述)を
        // 書類付け替えの「後」・削除の直前という一等最小の間隔に保つため(1回目の
        // 再検証を書類付け替えより先に行うと、まだ付け替えていない敗者自身の既知の書類を
        // 「新規レース」と誤検知してしまう設計上の罠があった、2026-07-27実装時に自己検出)。
        // canonical自身のcareManagerNameは、Phase1(全グループの計画読み取り)からこの
        // グループのPhase3処理開始までの間に、運用者が管理画面から更新している可能性が
        // ある。choice.canonical(Phase1スナップショット)をそのまま使うと、canonicalマスター
        // 自身の更新(下記、code-review 9巡目指摘対応でトランザクション再検証済み)とは
        // 異なり、書類へ古い値を焼き付けてしまう(code-review 10巡目指摘対応、2026-07-27)。
        // ここで取得した値をこのグループの付け替え・補正の両方で一貫して使う。
        const canonicalRef = db.doc(`masters/customers/items/${choice.canonical.id}`);
        const freshCanonicalSnap = await canonicalRef.get();
        const freshCanonical = {
          ...choice.canonical,
          careManagerName: asString(freshCanonicalSnap.data()?.careManagerName),
        };
        const initialCareManagerName = resolveInitialCareManagerName(freshCanonical, entry.update);
        const payload = buildDocumentRepointPayload({
          ...choice.canonical,
          careManagerName: initialCareManagerName,
        });
        // Phase1の書類一覧取得(上記)からこの書込みまでの間に、他プロセス(継続稼働中の
        // Gmail取込によるOCR再分類・人間による手動再割当)がdocumentのcustomerIdを敗者から
        // 第三者(canonical/敗者いずれでもない別顧客)へ変更している可能性がある。書込み
        // 直前にトランザクション内でcustomerIdが依然として敗者のままかを再検証し、
        // 変化していれば付け替えをスキップする(code-review 7巡目指摘対応、2026-07-27:
        // 唯一実装済みの再検証(削除直前のconfirmedLosers判定)は敗者へ新規docが増えた
        // ケースのみを検知し、敗者から離れたdocumentの誤った付け替え上書きは検知外だった)。
        for (const loserEntry of entry.losers) {
          let repointedCount = 0;
          let skippedCount = 0;
          for (const docId of loserEntry.affectedDocumentIds) {
            const docRef = db.doc(`documents/${docId}`);
            const wasRepointed = await repointDocumentIfCustomerIdMatches(docRef, loserEntry.master.id, payload);
            if (wasRepointed) {
              repointedDocumentIds.add(docId);
              repointedCount++;
            } else {
              skippedCount++;
            }
          }
          console.log(
            `  ✔ 「${loserEntry.master.name}」の書類${repointedCount}件を付け替え済み` +
              (skippedCount > 0
                ? `(${skippedCount}件は書込み直前の再検証でcustomerIdが敗者から変化していたためスキップ、手動確認要)`
                : '')
          );
        }

        // 削除直前の再検証: 書類再取得〜削除の間に新規docがこのcustomerIdへ割り当て
        // られていないか確認する。書類付け替えの直後・削除の直前に行うことで、
        // 「まだ付け替えていない自分自身の既知の書類」を誤って検知しない
        // (evaluator指摘対応、2026-07-27)。確定した敗者(confirmedLosers)のみをマージ・
        // 削除対象にする(code-review指摘対応、2026-07-27: 旧実装はPhase1時点の全敗者
        // からマージ内容を計算して無条件でcanonicalへ反映した後に削除可否を個別判定して
        // いたため、削除がスキップされた敗者の生名/furigana等がcanonicalへ既に取り込まれ、
        // 削除されず生き残った敗者マスターとcanonicalの両方が同一人物のデータを保持する
        // 不整合が生じえた)。敗者間のクエリは互いに独立(読み取り専用)のため並列実行する
        // (code-review 8巡目指摘対応、2026-07-27: Phase1の同型クエリ(code-review 5巡目
        // 指摘対応)は並列化済みだったが、この再検証ループは適用漏れで直列のままだった)。
        const recheckEntries = await Promise.all(
          choice.losers.map(async (loser) => [loser.id, await countDocumentsByCustomerId(loser.id)] as const)
        );
        const recheckCounts = new Map<string, number>(recheckEntries);
        const { confirmedLosers, skippedLosers } = resolveConfirmedLosers(choice, recheckCounts);
        for (const loser of skippedLosers) {
          console.log(
            `  ⚠️ 敗者マスター(${loser.id.slice(0, 12)}…)は削除直前の再検証で${recheckCounts.get(loser.id)}件の書類が新たに検出されたため、削除・マージ双方をスキップしました(手動確認要)`
          );
        }

        const confirmedUpdate =
          confirmedLosers.length > 0
            ? buildMergedMasterUpdate({ canonical: choice.canonical, losers: confirmedLosers })
            : null;

        // 再検証でcareManagerName補完元の敗者がskipされた場合、書類付け替え時(上記)に
        // 使ったPhase1時点の値(initialCareManagerName)とconfirmedLosers確定後の値が
        // 食い違いうる(code-review 4巡目指摘対応、2026-07-27: 未修正だと書類側のcareManager
        // とcanonicalマスター自身のcareManagerNameが異なる値のまま残ってしまっていた)。
        // 既に付け替え済みの書類をconfirmedLosers確定後の最終値へ再補正する。
        const finalCareManagerName = resolveFinalCareManagerName(freshCanonical, confirmedUpdate);
        if (finalCareManagerName !== initialCareManagerName) {
          const correctedPayload = buildDocumentRepointPayload({
            ...choice.canonical,
            careManagerName: finalCareManagerName,
          });
          // 上記の再検証でスキップされた書類(既に敗者から離れている)は対象に含めない。
          // 実際に付け替え済み(repointedDocumentIds)の書類のみを補正する。ここでも書込み
          // 直前にcustomerIdがcanonicalのままかをトランザクション内で再検証する
          // (code-review 8巡目指摘対応、2026-07-27: 直前の付け替えループはトランザクション
          // 再検証を追加済みだったが、この補正ループは素の.update()のままで、同じレース
          // クラス(第三者への再割当を上書きしてしまう)が残っていた)。
          let correctedCount = 0;
          let correctionSkippedCount = 0;
          for (const docId of repointedDocumentIds) {
            const docRef = db.doc(`documents/${docId}`);
            const wasCorrected = await repointDocumentIfCustomerIdMatches(docRef, choice.canonical.id, correctedPayload);
            if (wasCorrected) {
              correctedCount++;
            } else {
              correctionSkippedCount++;
            }
          }
          console.log(
            `  ⚠️ 再検証でcareManagerName補完元が変わったため、付け替え済み書類${correctedCount}件のcareManagerを再補正しました(「${initialCareManagerName || '(空)'}」→「${finalCareManagerName || '(空)'}」)` +
              (correctionSkippedCount > 0
                ? `(${correctionSkippedCount}件は再補正直前の再検証でcustomerIdがcanonicalから変化していたためスキップ)`
                : '')
          );
        }

        if (confirmedUpdate) {
          // furigana/careManagerName/notesは、書込み直前時点でcanonicalが依然として
          // 欠損している場合のみ適用する(code-review 9巡目指摘対応、2026-07-27: Phase1
          // 時点のスナップショット(choice.canonical)だけを基準に無条件で上書きすると、
          // Phase1〜Phase3の間に運用者が管理画面から正当にfurigana等を設定していた場合、
          // その値をこのスクリプトが黙って上書きしてしまう。documentのcustomerId再検証
          // (上記)と同じ理由でトランザクション内の再読込みに基づき判定する)。aliasesは
          // FieldValue.arrayUnionが並行書込みに対して安全なため再検証不要。
          // canonicalRefは書類付け替えループ冒頭で既に宣言済み(code-review 10巡目指摘対応)。
          const wasCanonicalUpdated = await db.runTransaction(async (tx) => {
            const snap = await tx.get(canonicalRef);
            if (!snap.exists) return false;
            const current = snap.data() ?? {};
            const masterUpdate: admin.firestore.UpdateData<admin.firestore.DocumentData> = {};
            if (confirmedUpdate.aliasesToAdd.length > 0) {
              masterUpdate.aliases = admin.firestore.FieldValue.arrayUnion(...confirmedUpdate.aliasesToAdd);
            }
            if (!asString(current.furigana) && confirmedUpdate.furigana) masterUpdate.furigana = confirmedUpdate.furigana;
            if (!asString(current.careManagerName) && confirmedUpdate.careManagerName) {
              masterUpdate.careManagerName = confirmedUpdate.careManagerName;
            }
            if (!asString(current.notes) && confirmedUpdate.notes) masterUpdate.notes = confirmedUpdate.notes;
            if (Object.keys(masterUpdate).length === 0) return false;
            tx.update(canonicalRef, masterUpdate);
            return true;
          });
          canonicalMasterUpdateApplied = confirmedUpdate;
          if (wasCanonicalUpdated) {
            console.log(`  ✔ 「${choice.canonical.name}」のcanonicalマスターを更新済み`);
          }

          for (const loser of confirmedLosers) {
            await db.doc(`masters/customers/items/${loser.id}`).delete();
            deletedLoserIds.add(loser.id);
            console.log(`  ✔ 敗者マスター(${loser.id.slice(0, 12)}…)を削除済み`);
          }
        }

        // Phase2時点のバックアップ(entry.update)はPhase1計画(全敗者ベース)のみを記録して
        // いるため、再検証結果(confirmedLosers/skippedLosers)とPhase3で実際に適用した内容を
        // 追記する(code-review 4巡目指摘対応、2026-07-27: 未修正だと、再検証でconfirmed
        // Losersから除外された敗者のaliases/furigana/careManagerName/notesが「適用された」
        // ものとしてバックアップ上に見えてしまい、手動確認の材料として誤解を招いていた)。
        entry.appliedResult = {
          // deletedLoserIdsを使う(confirmedLosers.map(...)と成功時は同一集合になるはずだが、
          // 実際に削除できた敗者のみを記録する一意な情報源として統一する)。
          confirmedLoserIds: [...deletedLoserIds],
          skippedLoserIds: skippedLosers.map((l) => l.id),
          appliedUpdate: confirmedUpdate,
          // Phase1計画(entry.losers[].affectedDocumentIds)より少ない場合、書込み直前の
          // customerId再検証でスキップされた書類が存在することを示す。
          repointedDocumentIds: [...repointedDocumentIds],
        };
        succeededGroupCount++;
      } catch (err) {
        failedGroups.push(choice.canonical.name);
        console.error(`  ❌ 「${choice.canonical.name}」グループの処理中にエラーが発生しました:`, err);
        // 例外発生時もappliedResultを必ず設定する(code-review 6巡目指摘対応、2026-07-27)。
        // repointedDocumentIds/deletedLoserIds/canonicalMasterUpdateAppliedにより、例外
        // 発生までに完了していた処理(書類付け替え・canonicalマスター更新・敗者削除の
        // 一部)を復旧材料(バックアップJSON)から判別できるようにする(code-review 9巡目
        // 指摘対応、2026-07-27: 未修正だと、複数敗者の削除ループ途中で例外が発生した場合、
        // 既に削除済み(不可逆)の敗者もconfirmedLoserIds:[]として記録され、バックアップJSON
        // だけを見た運用者が「その敗者マスターはまだ存在する」と誤認しえた)。
        entry.appliedResult = {
          confirmedLoserIds: [...deletedLoserIds],
          skippedLoserIds: [],
          appliedUpdate: canonicalMasterUpdateApplied,
          error: err instanceof Error ? err.message : String(err),
          repointedDocumentIds: [...repointedDocumentIds],
        };
      }
      console.log('');
    }

    // Phase3完了後、実際に適用された結果(appliedResult)をバックアップJSONへ反映する
    // (code-review 4巡目指摘対応、2026-07-27)。Phase2時点の初回書き出しは例外発生時の
    // 復旧材料として残したままにし、ここでは実行結果を追記した最終版として上書きする。
    backupPayload.appliedAt = new Date().toISOString();
    fs.writeFileSync(backupOut, JSON.stringify(backupPayload, null, 2));
    console.log(`実行結果を反映したバックアップ/レビュー用JSONを再保存しました: ${backupOut}\n`);
  }

  // execute時はtotalDocsRepointed(Phase1計画値)ではなく実際に付け替えた件数を表示する
  // (code-review 10巡目指摘対応、2026-07-27: 書込み直前のcustomerId再検証でスキップされた
  // 書類がある場合、Phase1計画値のままだと実際より多く書類を付け替えたかのように見えていた)。
  const totalDocsActuallyRepointed = plannedGroups.reduce(
    (sum, p) => sum + (p.entry.appliedResult?.repointedDocumentIds?.length ?? 0),
    0
  );
  const reportedDocsCount = execute ? totalDocsActuallyRepointed : totalDocsRepointed;
  console.log(
    `合計: ${groups.length}組、書類${reportedDocsCount}件${execute ? 'を付け替え' : 'が付け替え対象'}` +
      (execute && totalDocsActuallyRepointed !== totalDocsRepointed
        ? `(Phase1計画時点は${totalDocsRepointed}件、書込み直前の再検証でスキップされた分は除く)`
        : '')
  );
  if (execute) {
    console.log(`実行結果: 成功${succeededGroupCount}組 / 失敗${failedGroups.length}組`);
    if (failedGroups.length > 0) {
      console.log(`失敗したグループ: ${failedGroups.map((n) => `「${n}」`).join(', ')}(バックアップJSONから復旧・再実行してください)`);
    }
  }
  console.log(`\n=== ${projectId} ${execute ? '実行完了' : 'dry-run完了(書き込みゼロ)'} ===`);
  process.exit(execute && failedGroups.length > 0 ? 1 : 0);
}

main().catch((err) => {
  console.error('エラー:', err);
  process.exit(1);
});
