/**
 * 分割元(status='split')まわりの共通判定。副作用なしの純関数だけを置く
 * (useDocuments / useDocumentVerification / bulkVerifyTransaction / DocumentsPage から共有)。
 */

/**
 * 分割元(複数利用者が混在した複合PDF)か。一括操作・詳細画面の確認/削除/回転・Drive出力の
 * 対象外にする判定の共通定義(2026-12-15、決裁者合意: 本対応では status==='split' のみ。
 * 再処理で status が processed に戻った分割元(isSplitSource===true)は別Issueで扱う)。
 */
export function isSplitDocument(doc: { status?: string }): boolean {
  return doc.status === 'split'
}

/**
 * 一括操作(再処理・確認済み・削除)の対象IDから分割元を除く。
 * 選択後に別タブ等で分割が確定しても、手元の一覧の最新状態で分割元と分かるIDは操作しない。
 * (一覧に出ていないIDは一覧の最新状態から判定できないためそのまま残す。サーバー側の完全な
 * 競合防止は別PR)
 */
export function excludeSplitIds(ids: Iterable<string>, docs: ReadonlyArray<{ id: string; status?: string }>): string[] {
  const splitIds = new Set(docs.filter(isSplitDocument).map((d) => d.id))
  return Array.from(ids).filter((id) => !splitIds.has(id))
}

/**
 * 再処理(status を pending に戻してOCRをやり直す)できない状態か。
 * split: 分割元を再処理すると processed に戻り検索索引へ再登録されうる。
 * pending/processing: distributionId読込とOCR完了トランザクションが競合しうる(PR #677)。
 * status が読めない書類(不在・未設定)は従来どおり妨げない。
 */
export function isReprocessBlockedStatus(status: string | undefined): boolean {
  return status === 'split' || status === 'pending' || status === 'processing'
}

/**
 * 一括確認済み・一括削除の対象ID: 「現在の一覧に載っていて、分割元でない」ものだけ。
 * 一覧を再読込した後も選択IDだけが残っていると、その間に分割された書類(再読込後の一覧には
 * 載らない)を、一覧の最新状態で判定できないまま操作してしまう。一覧に無いIDは操作しない。
 * (サーバー側の完全な競合防止は別PR)
 */
export function actionableSelectedIds(ids: Iterable<string>, docs: ReadonlyArray<{ id: string; status?: string }>): string[] {
  const listedIds = new Set(docs.map((d) => d.id))
  return excludeSplitIds(ids, docs).filter((id) => listedIds.has(id))
}
