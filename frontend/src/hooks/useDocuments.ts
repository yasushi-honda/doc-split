/**
 * Firestore書類データ連携フック
 * TanStack Queryを使用したリアクティブなデータ取得
 */

import { useQuery, useInfiniteQuery, useMutation, useQueryClient, type QueryClient } from '@tanstack/react-query'
import {
  collection,
  query,
  where,
  orderBy,
  limit,
  getDocs,
  doc,
  getDoc,
  getDocFromServer,
  updateDoc,
  writeBatch,
  type WriteBatch,
  deleteField,
  Timestamp,
  QueryConstraint,
  startAfter,
  DocumentSnapshot,
  getCountFromServer,
} from 'firebase/firestore'
import { useState } from 'react'
import { toast } from 'sonner'
import { isSplitDocument } from '@/lib/splitSource'
// 分割元の共通判定は純関数として lib/splitSource.ts に置き、ここから再公開する(既存の呼び出し元・テスト互換)
export { isSplitDocument, isReprocessBlockedStatus, excludeSplitIds, actionableSelectedIds } from '@/lib/splitSource'
import { db } from '@/lib/firebase'
import type { Document, DocumentStatus, DocumentMaster, OfficeMaster, SummaryField } from '@shared/types'
import { markGroupDocumentsStale } from './useDocumentGroups'
import { fetchCustomers } from './useMasters'

// ============================================
// Summary 後方互換読込 (Issue #215)
// ============================================

/**
 * 旧フラット形式 (summary:string + summaryTruncated + summaryOriginalLength) の既存
 * Firestore ドキュメントを新 discriminated union 型 SummaryField に変換する。
 *
 * 新形式: data.summary = { text, truncated, originalLength? }
 * 旧形式: data.summary = string, data.summaryTruncated = boolean, data.summaryOriginalLength = number
 *
 * 書込経路は常に新形式で保存するため、再処理されたドキュメントから順に自然にクリーン化される。
 * ただし **未再処理のドキュメントは旧フラット形式のまま残留** するため、後方互換読込は
 * 旧形式が実運用から消えるまで (最低 1-2 リリース) 維持が必要。
 * 旧フィールドは再処理時に FieldValue.delete() で明示削除される (ocrProcessor / regenerateSummary)。
 *
 * ## 旧データ不整合 (illegal state) への防御仕様
 *
 * 本来、新型 SummaryField では「truncated=true ⟹ originalLength 必須」が型レベル保証される。
 * しかし Firestore データには下記 3 通りの不整合が残存しうる:
 *
 * 1. 新形式で truncated=true だが originalLength 欠落 → undefined (summary 欠落扱い)
 * 2. 旧形式で summaryTruncated=true だが summaryOriginalLength 欠落
 *    → { text, truncated:false } にフォールバック (要約テキスト自体は保持)
 * 3. 新形式で text 欠落 / 型違い → undefined
 *
 * ケース 2 のみフォールバック挙動とする根拠: 旧形式は「3 フィールドの書込漏れ」が #178 教訓の
 * 元になった実害。要約本文を表示する方が無表示より実害が小さく、切り詰めメタは失われても
 * 要約本文は保持すべき、という仕様判断。ケース 1/3 の新形式は書込経路で型保証されるため到達不能
 * (防衛的コード)。
 */
export function normalizeSummary(data: Record<string, unknown>): SummaryField | undefined {
  const summary = data.summary

  // 新形式: オブジェクト
  if (summary && typeof summary === 'object' && 'text' in summary && 'truncated' in summary) {
    const obj = summary as { text: unknown; truncated: unknown; originalLength?: unknown }
    if (typeof obj.text === 'string' && typeof obj.truncated === 'boolean') {
      if (obj.truncated && typeof obj.originalLength === 'number') {
        return { text: obj.text, truncated: true, originalLength: obj.originalLength }
      }
      if (!obj.truncated) {
        return { text: obj.text, truncated: false }
      }
    }
    // illegal state: 新形式だが型違反 (手動編集 / 未来のスキーマドリフト等で到達可能)
    console.warn('[normalizeSummary] illegal state: new-format summary with invalid types', {
      truncated: obj.truncated,
      originalLengthType: typeof obj.originalLength,
    })
    return undefined
  }

  // 旧形式: string + サイドカー
  if (typeof summary === 'string') {
    const truncated = data.summaryTruncated === true
    const originalLength = data.summaryOriginalLength
    if (truncated && typeof originalLength === 'number') {
      return { text: summary, truncated: true, originalLength }
    }
    // 旧形式で truncated=true だが originalLength 欠落: 切り詰めバナーが表示できなくなる
    // (#209 切り詰め検出要件に対する silent degradation)。要約本文は保持して表示する。
    if (truncated) {
      console.warn(
        '[normalizeSummary] legacy-format summary with truncated=true but missing originalLength; truncation badge will not be shown'
      )
    }
    return { text: summary, truncated: false }
  }

  return undefined
}

// ============================================
// 型定義
// ============================================

// ソート可能なフィールド
export type SortField = 'fileName' | 'customerName' | 'officeName' | 'processedAt' | 'fileDate' | 'status'
export type SortOrder = 'asc' | 'desc'

export interface DocumentFilters {
  status?: DocumentStatus
  /** ON時は、選択中のステータスの書類に加えて分割元(status='split')も取得する(④「分割元も表示」) */
  includeSplit?: boolean
  customerName?: string
  documentType?: string
  careManager?: string
  dateFrom?: Date
  dateTo?: Date
  dateField?: 'fileDate' | 'processedAt'
  searchText?: string
  // ソート設定
  sortField?: SortField
  sortOrder?: SortOrder
}

export interface DocumentListResult {
  documents: Document[]
  lastDoc: DocumentSnapshot | null
  hasMore: boolean
}

interface UseDocumentsOptions {
  filters?: DocumentFilters
  pageSize?: number
  enabled?: boolean
}

// ============================================
// Firestore → Document 変換
// ============================================

/** Firestore DocumentData → Document 型変換（テスト用にエクスポート） */
export function firestoreToDocument(id: string, data: Record<string, unknown>): Document {
  return {
    id,
    processedAt: data.processedAt as Timestamp,
    fileId: data.fileId as string,
    fileName: data.fileName as string,
    displayFileName: data.displayFileName as string | undefined,
    mimeType: data.mimeType as string,
    // Phase E (Issue #547) 以降、新規docの本体にはocrResultが書き込まれずundefinedになる
    // (shared/types.ts Document.ocrResult は optional)。無条件キャストは実態と乖離するため
    // typeof guardで安全に変換する。
    ocrResult: typeof data.ocrResult === 'string' ? data.ocrResult : undefined,
    ocrResultUrl: data.ocrResultUrl as string | undefined,
    // 一覧表示用軽量抜粋 (ADR-0018 Phase B、Issue #547)
    ocrExcerpt: data.ocrExcerpt as string | undefined,
    // Issue #209/#215: 切り詰めメタ込みの discriminated union (旧フラット形式も互換読込)
    summary: normalizeSummary(data),
    documentType: data.documentType as string,
    customerName: data.customerName as string,
    officeName: data.officeName as string,
    fileUrl: data.fileUrl as string,
    fileDate: data.fileDate as Timestamp,
    isDuplicateCustomer: data.isDuplicateCustomer as boolean,
    allCustomerCandidates: data.allCustomerCandidates as string | undefined,
    totalPages: data.totalPages as number,
    targetPageNumber: data.targetPageNumber as number,
    status: data.status as DocumentStatus,
    careManager: data.careManager as string | undefined,
    category: data.category as string | undefined,
    pageResults: data.pageResults as Document['pageResults'],
    splitSuggestions: data.splitSuggestions as Document['splitSuggestions'],
    pageRotations: data.pageRotations as Document['pageRotations'],
    parentDocumentId: data.parentDocumentId as string | undefined,
    splitFromPages: data.splitFromPages as Document['splitFromPages'],
    // 顧客確定フィールド（Phase 7）
    customerId: data.customerId as string | null | undefined,
    customerConfirmed: data.customerConfirmed as boolean | undefined,
    customerCandidates: data.customerCandidates as Document['customerCandidates'],
    confirmedBy: data.confirmedBy as string | null | undefined,
    confirmedAt: data.confirmedAt as Timestamp | null | undefined,
    // 事業所確定フィールド（Phase 8 同名対応）
    officeId: data.officeId as string | null | undefined,
    officeConfirmed: data.officeConfirmed as boolean | undefined,
    officeCandidates: data.officeCandidates as Document['officeCandidates'],
    officeConfirmedBy: data.officeConfirmedBy as string | null | undefined,
    officeConfirmedAt: data.officeConfirmedAt as Timestamp | null | undefined,
    // ソースタイプ（gmail/upload）
    sourceType: data.sourceType as Document['sourceType'],
    messageId: data.messageId as string | undefined,
    // 分割元フラグ・分割先
    isSplitSource: data.isSplitSource as boolean | undefined,
    splitInto: data.splitInto as string[] | undefined,
    // エイリアス学習用キーフィールド
    customerKey: data.customerKey as string | undefined,
    officeKey: data.officeKey as string | undefined,
    documentTypeKey: data.documentTypeKey as string | undefined,
    careManagerKey: data.careManagerKey as string | undefined,
    // OCR抽出スナップショット
    ocrExtraction: data.ocrExtraction as Document['ocrExtraction'],
    // 抽出スコア・詳細
    extractionScores: data.extractionScores as Document['extractionScores'],
    extractionDetails: data.extractionDetails as Document['extractionDetails'],
    // Pass2昇格の可観測化 (ADR-0025 PR2、CLAUDE.md #178教訓対応: firestoreToDocument()に
    // マッピングしないとFEから読めなくなるため、現状FE表示用途は無くとも必ず追加する)
    pass2Promotion: data.pass2Promotion as Document['pass2Promotion'],
    // OCR結果確認ステータス
    verified: data.verified as boolean | undefined,
    verifiedBy: data.verifiedBy as string | null | undefined,
    verifiedAt: data.verifiedAt as Timestamp | null | undefined,
    // 後方互換: 顧客確定状態のレガシー表現。customerConfirmed と併読される。
    needsManualCustomerSelection: data.needsManualCustomerSelection as boolean | undefined,
    // 書類種別確定フィールド（Issue #526）
    documentTypeConfirmed: data.documentTypeConfirmed as boolean | undefined,
    // 複数顧客FAX複製機能 (GOAL.md D4): 元doc・全コピーに同一値を付与
    distributionId: data.distributionId as string | undefined,
    // 複数人記載検出 (PR-A「複数人記載FAX: 複製廃止→検出バッジへの置換」、2026-08-30):
    // multiCustomerDetectionフラグ有効テナントのみ書き込まれる。無効テナントではキー自体が
    // 存在しないためundefinedになる(codex review P1指摘対応でBE側の消去ロジックも実装済み)。
    multiCustomerDetected: data.multiCustomerDetected as boolean | undefined,
    multiCustomerCount: data.multiCustomerCount as number | undefined,
    // Google Drive エクスポート状態 (ADR-0022 Phase1)
    driveExportStatus: data.driveExportStatus as Document['driveExportStatus'],
    driveFileId: data.driveFileId as string | null | undefined,
    driveExportedAt: data.driveExportedAt as Timestamp | null | undefined,
    driveExportError: data.driveExportError as string | null | undefined,
    driveExportRunId: data.driveExportRunId as string | null | undefined,
    driveExportErrorKind: data.driveExportErrorKind as Document['driveExportErrorKind'],
    // AI要約の非同期生成状態 (ADR-0027 PR4)。FEからは書き込まない(admin SDK専有)ため
    // 素朴なキャストで十分(Drive系フィールドと同型)。
    summaryState: data.summaryState as Document['summaryState'],
    summaryRunId: data.summaryRunId as string | null | undefined,
    summaryStateUpdatedAt: data.summaryStateUpdatedAt as Timestamp | null | undefined,
    summaryError: data.summaryError as string | null | undefined,
    summaryErrorKind: data.summaryErrorKind as Document['summaryErrorKind'],
    summaryProvider: data.summaryProvider as Document['summaryProvider'],
    summaryAttemptCount: data.summaryAttemptCount as number | undefined,
    summaryManualRequestedAt: data.summaryManualRequestedAt as Timestamp | null | undefined,
  }
}

/**
 * distributionId兄弟doc(元doc+全コピー)の件数を取得するフック
 * (GOAL.md task 6-3, PR-C)。詳細画面の「同一FAXをN名に配信・要整理」表示用。
 * 件数のみ必要なため getCountFromServer の集計クエリを使い、ドキュメント本体の
 * ダウンロードコストを避ける。
 */
export function useDistributionSiblingCount(distributionId: string | undefined) {
  return useQuery({
    queryKey: ['distributionSiblingCount', distributionId],
    queryFn: async () => {
      const q = query(collection(db, 'documents'), where('distributionId', '==', distributionId))
      const snapshot = await getCountFromServer(q)
      return snapshot.data().count
    },
    enabled: !!distributionId,
    staleTime: 30 * 1000,
  })
}

// ============================================
// キャッシュ楽観的更新ユーティリティ
// ============================================

/**
 * ドキュメントの詳細キャッシュと一覧キャッシュを同時に楽観的更新する
 * useDocumentVerification, useDocumentEdit で共通利用（DRY）
 */
export function updateDocumentInListCache(
  queryClient: QueryClient,
  documentId: string,
  updates: Partial<Document>
) {
  // 個別ドキュメントのキャッシュを更新
  queryClient.setQueryData(['document', documentId], (old: Document | undefined) => {
    if (!old) return old
    return { ...old, ...updates }
  })

  // 一覧のキャッシュも更新（無限スクロール）
  queryClient.setQueriesData<{ pages: { documents: Document[] }[] }>(
    { queryKey: ['documentsInfinite'] },
    (old) => {
      if (!old) return old
      return {
        ...old,
        pages: old.pages.map(page => ({
          ...page,
          documents: page.documents.map(doc =>
            doc.id === documentId ? { ...doc, ...updates } : doc
          ),
        })),
      }
    }
  )
}

/**
 * 担当CM別・利用者別グループ表示が使う3種類のキャッシュ(documentGroups/groupDocuments/
 * groupStats)を無効化する。customerName/careManagerName等グルーピングキーに使われる
 * フィールドが変わりうる操作(単体編集・再処理・一括操作・削除)全てから共通で呼ぶ。
 *
 * 一覧の対象書類が1件に定まらない一括操作(一括再処理・一括削除、DocumentsPage.tsx)
 * ではdocumentIdを持たないため、単体操作用の`invalidateDocumentAndGroupQueries`とは
 * 別にこちらを直接呼ぶ(2026-08-06: PR #802のセカンドオピニオンレビューで、
 * DocumentsPage.tsxの一括再処理・一括削除・DocumentDetailModal.tsxの個別削除が
 * documentGroups等の一部または全部を無効化しておらず、単体編集/再処理と同型の
 * 表示崩れが残っていたと判明したため分離・共通化)。
 */
export function invalidateGroupQueries(queryClient: QueryClient): void {
  queryClient.invalidateQueries({ queryKey: ['documentGroups'] })
  // 2026-09-15 Issue #891修正: groupDocumentsはuseInfiniteQueryのため、通常の
  // invalidateQueries(refetchType未指定=デフォルト'active')を呼ぶと、開いている
  // グループの読み込み済み全ページが即座に再取得されるFirestore読み取り過大バグを
  // 引き起こす(documentsInfiniteで既に修正済みの問題と同型)。refetchType:'none'
  // + dirty化のみ行うmarkGroupDocumentsStale(useDocumentGroups.ts)を使う。
  markGroupDocumentsStale(queryClient)
  queryClient.invalidateQueries({ queryKey: ['groupStats'] })
}

/**
 * 書類本体を更新する全mutation(編集保存/再処理/汎用更新)が共通で呼ぶキャッシュ
 * invalidateヘルパー。document本体・`invalidateGroupQueries`は引き続きここで
 * 無効化する(1件読み取りで安価、詳細モーダルに確定値を渡すため必要)。
 *
 * `documentsInfinite`と`groupDocuments`(2026-09-15、Issue #891修正で追加)は
 * `refetchType:'none'`を指定する(2026-09-08、Firestore読み取り過大バグ修正、
 * docs/handoff/GOAL.md「【要修正・2026-09-08】」参照)。理由:
 * どちらも`useInfiniteQuery`でrefetchOnWindowFocus/refetchOnMount/refetchOnReconnectを
 * 全て無効化しており(全ページ再取得を絶対に自動発火させないため)、通常の
 * `invalidateQueries`(refetchType未指定=デフォルト'active')を呼ぶとここが
 * その場で全ページ再取得の引き金になってしまう。`documentsInfinite`は呼び出し元が
 * 一覧キャッシュを`updateDocumentInListCache`等で事前にパッチする(このファイルの
 * `useReprocessDocument`が実例)のに対し、`groupDocuments`はパッチを行わず
 * dirty化+バナー経由のユーザー起点再取得のみに委ねる(grouping keyの変更を伴う
 * 操作が多く、値の書換えだけのパッチでは誤ったグループ残留を招くため、詳細は
 * `useGroupDocumentListRefresh.ts`参照)。
 */
export function invalidateDocumentAndGroupQueries(queryClient: QueryClient, documentId: string): void {
  // `invalidateQueries(refetchType:'none')`のisInvalidatedは、呼び出し元が併せて行う
  // updateDocumentInListCache(setQueriesData)で暗黙にクリアされてしまう(全variant
  // 一律、実機検証で確認済み。公式ドキュメントに明記された契約ではなく本コードベースでの
  // 実機観測に基づく)。フィルタ切替検知用のシグナルはmarkDocumentsInfiniteStale内の
  // markDocumentsInfiniteVariantsDirty(独立トラッキング、アクティブなvariantも含めて
  // 全variantをdirty化する。バナー押下時にrefetch成功を確認してから呼び出し側が
  // アクティブなvariantのみ明示的に解除する)を正とする。
  markDocumentsInfiniteStale(queryClient)
  queryClient.invalidateQueries({ queryKey: ['document', documentId] })
  invalidateGroupQueries(queryClient)
}

// ============================================
// 再処理時クリアフィールド
// ============================================

/**
 * Google Driveエクスポート状態フィールドのクリア用ファクトリ関数(ADR-0022 Phase1、
 * code-review指摘#42対応、2026-07-22)。`getReprocessClearFields()`(再処理時)と
 * `useDocumentVerification.ts`の`markAsUnverified`(未確認に戻す時)の両方から呼ばれる
 * 共通ロジック。deleteField()を毎回生成する理由・`driveFileId`を意図的にクリアしない
 * 理由は`getReprocessClearFields()`本体のDrive系フィールドのコメント参照。
 *
 * 戻り値の5フィールド(driveExportStatus/driveExportedAt/driveExportError/driveExportRunId/
 * driveExportErrorKind、Issue #881でdriveExportErrorKind追加)は、firestore.rules側でそれぞれ
 * 「削除(deleteField)または無変更のみ許可」の専用ガードを持つため、値の新規設定・上書きには
 * ならないこの関数の戻り値はそのままupdate()に渡せる(rules変更不要)。driveFileIdは意図的に
 * このクリア対象から除外されており(下記コメント参照)、firestore.rules側も「削除自体を禁止」
 * という別型のガードを持つ(fable-review指摘Low-5: 旧コメントの「6フィールド」という表現は
 * この関数が返す5キーとdriveFileIdの合計を指していたが、driveFileIdのガード種別が異なる点が
 * 埋もれて紛らわしかったため、返す5キーとdriveFileIdを明示的に分けて記述するよう訂正)。
 */
export function getDriveExportClearFields() {
  const df = deleteField()
  return {
    driveExportStatus: df,
    driveExportedAt: df,
    driveExportError: df,
    driveExportRunId: df,
    driveExportErrorKind: df,
  }
}

/**
 * 再処理時にリセットすべき親docの全フィールドを返すファクトリ関数
 * 直接の呼出元は appendReprocessClearToBatch のみ（再処理3経路は
 * ヘルパー経由で間接利用）。deleteField() はファクトリ関数内で毎回生成（安全性）
 *
 * GOAL.md task 6-2 (PR-C): distributionIdを持つdoc(複製元・複製コピー)の
 * customerId/customerName/customerConfirmed/careManagerは「OCRが自動抽出した提案値」
 * ではなく「配信によって確定した顧客の識別子」のため、`preserveDistributionFields`
 * がtrueの場合はこの4フィールドをクリア対象から除外する。customerConfirmedが
 * trueのまま残ることで、BE側(functions/src/ocr/confirmedFieldMerge.ts)の既存
 * confirmed保護マージがそのまま働き、次回OCR完了時にcustomerIdが上書きされるのを防ぐ
 * (Codexセカンドオピニオンで指摘済みのギャップへの対応)。
 *
 * distributionId自体はこの関数の戻り値に一切含めない(deleteField()もしない/常に
 * 保持もしない)。update()にキーとして含まれないフィールドはFirestore側の既存値が
 * そのまま残るため、意図的な省略により再処理を跨いで自然に保持される。
 */
export function getReprocessClearFields(preserveDistributionFields: boolean = false) {
  const df = deleteField()
  return {
    // OCR結果
    ocrResult: df,
    ocrResultUrl: df,
    // 一覧表示用軽量抜粋 (ADR-0018 Phase B、Issue #547)
    ocrExcerpt: df,
    // Issue #215: summary は discriminated union ネスト型に統一。旧フラット3フィールド
    // (summaryTruncated / summaryOriginalLength) は後方互換のため同時に delete し、
    // 既存 Firestore ドキュメントに残存する旧フィールドも再処理時にクリーン化する。
    summary: df,
    summaryTruncated: df,
    summaryOriginalLength: df,
    // ADR-0027 PR4 (AI要約の非同期生成): claimの所有権トークン(summaryRunId)を
    // クリアしないと、reprocess中に古いバッチ/手動claimがまだ生きていた場合、
    // ocrRunIdが未更新の間(新OCR実行がstatus:'processingへ遷移するまで)は
    // 所有権チェック(evaluateSummaryRunOwnership)を通過してしまい、reprocess後の
    // 意図と無関係な古いsummary結果が書き込まれうる(codex review P1指摘)。
    // 新OCR完了時にocrProcessor.ts側で改めて確定される値のため、無条件クリアしてよい。
    summaryState: df,
    summaryRunId: df,
    summaryStateUpdatedAt: df,
    summaryError: df,
    summaryErrorKind: df,
    summaryProvider: df,
    summaryAttemptCount: df,
    // 手動要約依頼の印。再処理で残すと古い依頼がポーリング間隔・表示に影響するため消す
    // (firestore.rulesはdeleteFieldのみ許可、値の書込みは不可)
    summaryManualRequestedAt: df,
    ocrExtraction: df,
    pageResults: df,
    // 表示用ファイル名（#178 displayFileName自動生成）
    displayFileName: df,
    // 分割 PDF provenance (#445 ADR-0016): 再処理時に古い snapshot を残すと
    // derivedObjectPath と実 Storage state が不整合になるため必ずクリアする
    provenance: df,
    // genesis provenance marker (ADR-0016 MUST 8): provenance と同時にクリアしないと
    // 「マーカーだけ残るが provenance は無い」不整合な中間状態が生じる
    provenanceOrigin: df,
    // メタ情報
    ...(preserveDistributionFields ? {} : { customerName: df, customerId: df }),
    officeName: df,
    officeId: df,
    documentType: df,
    fileDate: df,
    fileDateFormatted: df,
    ...(preserveDistributionFields ? {} : { careManager: df }),
    category: df,
    // 候補・スコア
    customerCandidates: df,
    officeCandidates: df,
    extractionScores: df,
    extractionDetails: df,
    // ADR-0025 PR2: Pass2昇格の可観測化フィールド。再処理が失敗/pendingのまま
    // 残ると前回実行時の昇格結果が残存し、昇格率の計測が汚染されるため他の
    // 抽出メタデータ(extractionScores等)と同様にクリアする(codex review指摘)。
    pass2Promotion: df,
    // フラグ
    isDuplicateCustomer: df,
    needsManualCustomerSelection: df,
    allCustomerCandidates: df,
    suggestedNewOffice: df,
    // 確認ステータス
    ...(preserveDistributionFields ? {} : { customerConfirmed: false }),
    confirmedBy: null,
    confirmedAt: null,
    officeConfirmed: false,
    officeConfirmedBy: null,
    officeConfirmedAt: null,
    documentTypeConfirmed: false,
    // OCR確認ステータス
    verified: false,
    verifiedBy: null,
    verifiedAt: null,
    // エラー
    error: df,
    lastErrorMessage: df,
    lastErrorId: df,
    // リトライ状態 (#360 code-reviewer I3): PR #359 で rescue が error/pending 両経路で
    // retryCount/retryAfter を扱うようになったため、手動再処理 (FE reprocess) でも
    // 古い値を残さずクリアする。#178 教訓 (派生フィールド drift 防止) の延長。
    retryCount: df,
    retryAfter: df,
    // 429 系 error 自動 rescue 状態 (2026-06-12 vertex 429 resilience):
    // 手動 reprocess 時もクリアして「自動 rescue 諦め (MAX_ERROR_RESCUE_COUNT 到達)」を
    // user 操作で解除可能にする。残存すると次回 429 で即「対象外」判定されてしまう。
    errorRescueCount: df,
    lastRescuedAt: df,
    // Google Drive エクスポート状態 (ADR-0022 Phase1、#178教訓の延長): 再処理前の内容で
    // エクスポート済み(driveExportStatus:'exported')のまま残ると、訂正後に再確認しても
    // functions/src/drive/driveExportTrigger.ts のクレームが既存ステータスを検知して
    // 再エクスポートをスキップしてしまう。firestore.rules 側は削除(deleteField)のみ許可
    // する専用ガードを追加済み。
    //
    // driveFileId は意図的にクリアしない(code-review xhigh指摘対応、2026-07-21): 削除する
    // と functions/src/drive/exportDocument.ts が再エクスポート時に旧Driveファイルへの
    // 参照を失い、フォルダパスが変わる訂正では新フォルダへの新規アップロードになり旧フォルダ
    // に孤児ファイルが残置される(誤配置)。フォルダパスが変わらない訂正では内容が更新されない
    // (stale content)。driveFileId を保持したまま渡すことで、exportDocument() が
    // drive.files.update() でその実体を直接 移動/リネーム/内容更新 できるようにする。
    ...getDriveExportClearFields(),
    // 複数人記載検出 (PR-A、2026-08-30): distributionId系フィールドと異なり
    // `preserveDistributionFields` による分岐はしない。検出結果はOCRのたびに再計算される
    // べき事実であり、「配信によって確定した識別子」ではないため常に無条件でクリアする
    // (BE側は再処理完了時に multiCustomerDetectionEnabled の現在値で書き直す。
    // functions/src/ocr/ocrProcessor.ts の cleanup ロジックとは独立した経路だが、
    // ここで先にクリアしておくことで再処理中は一時的にバッジが消え、完了後に再計算された
    // 値で再表示される。customerCandidates 等の他の派生フィールドと同じ挙動)。
    multiCustomerDetected: df,
    multiCustomerCount: df,
  }
}

/**
 * 再処理時に detail/main サブコレクションからクリアすべきフィールドを返すファクトリ関数
 * (ADR-0018 Phase D PR4b、Issue #547)。親docと同じく3経路(useReprocessDocument /
 * useErrors / DocumentsPage)で共通利用し、親クリアと同一 writeBatch に含めて
 * 原子的にコミットする(片側だけクリアされた doc を作らない)。
 *
 * firestore.rules は detail/main の update を「フィールド削除または無変更」のみ許可
 * している(値の上書きは Functions 専有)ため、deleteField() のみで構成する。
 * `ocrResult: ''` のような値の設定は permission-denied で batch 全体が失敗する。
 *
 * detail/main が不在の doc への挙動は appendReprocessClearToBatch の存在ガード参照
 * (不在時は skip)。不在 detail の充填自体は backfill 再実行(冪等)で行う。
 */
export function getReprocessDetailClearFields() {
  const df = deleteField()
  return {
    ocrResult: df,
    pageResults: df,
  }
}

/**
 * 再処理クリア一式（親doc + detail/main）を writeBatch に積む共通ヘルパー
 * (ADR-0018 Phase D PR4b、Issue #547)。3経路(useReprocessDocument / useErrors /
 * DocumentsPage)はすべて本ヘルパー経由でクリアする — 経路ごとの手書き重複だと
 * detail クリア漏れ(= stale detail 再発)を経路追加時に作り込みやすいため、
 * ペア不変条件をこの1点に集約する。
 *
 * detail/main は存在確認してから update に積む: 不在 doc への update() は
 * not-found で batch 全体を落とす(Firestore 仕様)。rules が create を禁止している
 * ため set() での upsert 回避も不可 — よって存在確認 → 条件付き update が必須。
 * 不在 = クリアすべきコンテンツが最初から無い(望む終端状態が既に成立)ので、
 * skip が意味的にも正しい。
 * 確認と commit の間に detail が作成されるレース(並行OCR完了)はあり得るが、その場合も
 * 親クリアで status:'pending' になった doc を次の OCR パイプラインが dual-write で
 * 上書きするため自己修復する。
 *
 * distributionId (GOAL.md task 6-2, PR-C) の有無を判定するため親docを事前読込する。
 * detail存在確認と同様に、読込と commit の間のレース(並行OCR完了によるdistributionId
 * 付与)は次のOCRパイプラインが再度dual-writeで上書きするため自己修復する。
 * 戻り値のhasDistributionIdは呼出元の楽観的更新(customerName等をブランクにしない)に使う。
 * 戻り値 null は「分割元(status='split')のためスキップした」で、
 * 呼出元は成功件数・楽観更新・エラー状態の書き換えに含めてはならない。
 */
export async function appendReprocessClearToBatch(
  batch: WriteBatch,
  documentId: string
): Promise<boolean | null> {
  const docRef = doc(db, 'documents', documentId)
  // 親書類の状態はキャッシュでなくサーバーから読む。オフライン時の古い 'processed' で
  // 分割済み(split)の書類を pending に戻す書き込みを組まないため(読めなければ例外=書き込みを組まない)
  const docSnap = await getDocFromServer(docRef)
  // 分割元は再処理しない(スキップ=null。配信IDなしの false とは区別する)。pending/processing は
  // ここでは止めない: 個別再処理・エラー画面は、processing のまま固着した書類の復旧にも使われる
  // (一括再処理だけは画面側で pending/processing も事前に除外する。PR #677)
  if (isSplitDocument(docSnap.data() ?? {})) return null
  const distributionId = docSnap.data()?.distributionId
  const hasDistributionId = typeof distributionId === 'string' && distributionId.length > 0
  batch.update(docRef, {
    status: 'pending',
    ...getReprocessClearFields(hasDistributionId),
  })
  const detailRef = doc(db, 'documents', documentId, 'detail', 'main')
  const detailSnap = await getDoc(detailRef)
  if (detailSnap.exists()) {
    batch.update(detailRef, getReprocessDetailClearFields())
  }
  return hasDistributionId
}

// ============================================
// 個別再処理フック (#524)
// ============================================

/**
 * 書類 1 件を再処理 (status: pending + メタ全クリア) するフック。
 * DocumentDetailModal とグループビュー行の「再試行」で共通利用。
 *
 * 一覧・グループビューの両キャッシュを invalidate する
 * (メタクリアで customerKey/careManagerKey が空になり、再処理中は
 * グループ集計から外れるため、グループ側の再取得が必須)。
 *
 * 2026-09-08追記: `updateDocumentInListCache`によるこの楽観的パッチは、以前は
 * 「invalidateQueriesによる再取得完了までの見た目上の演出」に過ぎなかったが、
 * Firestore読み取り過大バグ修正で`invalidateDocumentAndGroupQueries`の
 * `documentsInfinite`invalidateが`refetchType:'none'`になった(再取得しない)ため、
 * 今やこのパッチ自体が一覧の表示更新を担う必須の仕組みになっている。
 */
export function useReprocessDocument() {
  const queryClient = useQueryClient()
  const [reprocessingId, setReprocessingId] = useState<string | null>(null)

  const reprocess = async (documentId: string): Promise<boolean> => {
    if (!documentId || reprocessingId) return false
    setReprocessingId(documentId)
    try {
      // ADR-0018 Phase D PR4b (Issue #547): 親docクリアと detail/main クリアを
      // 単一batchで原子的にコミット(他2箇所 useErrors/DocumentsPage と同一ヘルパー)
      const batch = writeBatch(db)
      const hasDistributionId = await appendReprocessClearToBatch(batch, documentId)
      if (hasDistributionId === null) {
        // 分割元は再処理できない(何も書かずにスキップ)
        toast.error('分割済みの書類は再処理できません')
        return false
      }
      await batch.commit()
      // 楽観的更新（即時UI反映）。distributionId保持docはcustomerName/customerConfirmedを
      // 実際にはクリアしない(GOAL.md task 6-2)ため、楽観的更新でも空表示にしない。
      updateDocumentInListCache(queryClient, documentId, {
        status: 'pending',
        ocrResult: '',
        officeName: '',
        documentType: '',
        officeConfirmed: false,
        verified: false,
        ...(hasDistributionId ? {} : { customerName: '', customerConfirmed: false }),
      })
      // detail/main もクリア対象 (appendReprocessClearToBatch) のため、キャッシュ済み
      // detailの古いOCR内容がポーリング再開(3秒後)まで表示され続けるのを防ぐ
      queryClient.invalidateQueries({ queryKey: ['documentDetail', documentId] })
      invalidateDocumentAndGroupQueries(queryClient, documentId)
      // 2026-09-08修正: Firestore読み取り過大バグ修正で一覧の自動再取得を全廃したため、
      // 「画面が自動更新されます」は実態と乖離する(一覧上のこの行はこの直後の
      // updateDocumentInListCacheパッチで即時反映されるが、OCR完了時の状態遷移
      // (pending→processed)は一覧上には自動反映されない。バナー経由の明示更新が必要)。
      toast.success('再処理をリクエストしました。処理完了後は一覧の更新バナーからご確認ください。', { duration: 5000 })
      return true
    } catch (err) {
      console.error('Failed to reprocess:', err)
      toast.error('再処理リクエストに失敗しました')
      return false
    } finally {
      setReprocessingId(null)
    }
  }

  return { reprocess, reprocessingId }
}

// ============================================
// 書類一覧取得
// ============================================

/**
 * ファイル名/顧客名/書類種別のクライアントサイド検索（一覧取得後の後処理）
 *
 * ADR-0018 Phase D (Issue #547): `doc.ocrResult` 条件は除外する。一覧クエリは
 * `ocrResult`/`pageResults` を含まない軽量化がPhase Dの趣旨であり、Phase E完了後は
 * 本体から `ocrResult` フィールド自体が削除されるため `.toLowerCase()` が undefined
 * 呼出で例外を投げる。OCR全文検索という機能自体の要否は本ADRのスコープ外
 * (decision-maker確認事項、ADR-0018 書込・読込箇所表 #12参照)。
 */
export function applySearchTextFilter(documents: Document[], searchText: string | undefined): Document[] {
  if (!searchText) return documents
  const searchLower = searchText.toLowerCase()
  return documents.filter(
    (doc) =>
      doc.fileName.toLowerCase().includes(searchLower) ||
      doc.customerName.toLowerCase().includes(searchLower) ||
      doc.documentType.toLowerCase().includes(searchLower)
  )
}

/**
 * 一覧クエリの status 制約値を決める(④「分割元も表示」)。
 * - status 未指定(すべて/処理中を含む): 絞り込まない(null。分割元は元々含まれる)
 * - includeSplit=true: [選択中のステータス, 'split']。既定の「完了」でも分割元が取得される
 * - それ以外: [選択中のステータス]
 * 以前は status=='processed' がクエリ側に付いたままチェックボックスが取得後の除外にしか
 * 効かず、「分割元も表示」をONにしても分割元が一覧に出なかった。
 */
export function resolveStatusConstraintValues(
  filters: Pick<DocumentFilters, 'status' | 'includeSplit'>
): DocumentStatus[] | null {
  if (!filters.status) return null
  if (filters.includeSplit && filters.status !== 'split') return [filters.status, 'split']
  return [filters.status]
}

export async function fetchDocuments(
  filters: DocumentFilters,
  pageSize: number,
  afterDoc?: DocumentSnapshot
): Promise<DocumentListResult> {
  const constraints: QueryConstraint[] = []

  // ステータスフィルター(includeSplit のときは [選択中, 'split'] の in。単一なら従来どおり ==)
  const statusValues = resolveStatusConstraintValues(filters)
  if (statusValues) {
    constraints.push(
      statusValues.length === 1
        ? where('status', '==', statusValues[0])
        : where('status', 'in', statusValues)
    )
  }

  // 顧客名フィルター
  if (filters.customerName) {
    constraints.push(where('customerName', '==', filters.customerName))
  }

  // 書類種別フィルター
  if (filters.documentType) {
    constraints.push(where('documentType', '==', filters.documentType))
  }

  // ケアマネジャーフィルター
  if (filters.careManager) {
    constraints.push(where('careManager', '==', filters.careManager))
  }

  // 日付範囲フィルター（dateFieldで対象フィールドを切替）
  const dateField = filters.dateField || 'fileDate'
  if (filters.dateFrom) {
    constraints.push(where(dateField, '>=', Timestamp.fromDate(filters.dateFrom)))
  }
  if (filters.dateTo) {
    constraints.push(where(dateField, '<=', Timestamp.fromDate(filters.dateTo)))
  }

  // ソート（デフォルト: 処理日時降順）
  const sortField = filters.sortField || 'processedAt'
  const sortOrder = filters.sortOrder || 'desc'
  constraints.push(orderBy(sortField, sortOrder))

  // ページネーション
  if (afterDoc) {
    constraints.push(startAfter(afterDoc))
  }
  constraints.push(limit(pageSize + 1)) // +1 for hasMore check

  const q = query(collection(db, 'documents'), ...constraints)
  const snapshot = await getDocs(q)

  const documents: Document[] = []
  let lastDoc: DocumentSnapshot | null = null

  snapshot.docs.slice(0, pageSize).forEach((docSnap) => {
    documents.push(firestoreToDocument(docSnap.id, docSnap.data()))
    lastDoc = docSnap
  })

  return {
    documents: applySearchTextFilter(documents, filters.searchText),
    lastDoc,
    hasMore: snapshot.docs.length > pageSize,
  }
}

/**
 * 一覧のqueryKeyを組み立てるヘルパー。`useInfiniteDocuments`本体と
 * `resetDocumentsInfiniteToFirstPage`呼び出し元(DocumentsPage.tsx)の両方が
 * 完全に同じ形のqueryKeyを組み立てられるよう共通化する(2026-09-08)。
 */
export function documentsInfiniteQueryKey(filters: DocumentFilters, pageSize: number) {
  return ['documentsInfinite', filters, pageSize] as const
}

// ============================================
// documentsInfinite variant「dirty(要更新)」トラッキング
// ============================================
//
// 2026-09-08追記(/plan-crossreview経由のcodex review 3周にわたる指摘、実機検証で確認):
// TanStack Query v5の`setQueryData`/`setQueriesData`は、書込み成功時に対象queryの
// `isInvalidated`を暗黙にfalseへリセットする。これは`updateDocumentInListCache`
// (編集保存・単体/一括再処理・一括確認等、非常に高頻度に呼ばれる)が`['documentsInfinite']`
// 部分一致で全variantへ`setQueriesData`するたびに、無関係な操作で他variantの
// staleマーク(invalidateQueries(...,{refetchType:'none'})によるフィルタ切替検知用の
// シグナル)を意図せず消してしまうことを意味する。TanStack内部のisInvalidated/isStale
// はこの用途の永続的なシグナルとして信頼できないため、意図的に独立させた
// 軽量トラッキングを用意する。
//
// 設計方針(単純化): 当初は`query.isActive()`でアクティブなvariant(画面表示中)を
// dirty化の対象から除外していたが、これは「アクティブなvariantは対応するミューテーションが
// updateDocumentInListCacheで既にパッチ済み」という前提に依存しており、実際には
// 値の書換えのみでメンバーシップ変更(例: statusフィルタ中の書類を再処理してstatusが
// 変わった場合、そのフィルタから外れるべきだが行としては残り続ける)を反映できない
// ケースで、表示中の一覧が古いまま気付かれない不具合を生んだ(codex review 3周目 P1指摘)。
// **「documentsInfiniteに影響しうる操作は、アクティブ/非アクティブを問わず全variantを
// dirty化する。dirtyフラグは対象variantの実際のfetchが成功したことを呼び出し側
// (DocumentsPage.tsx `refreshDocumentList`)が確認してから明示的に解除する」という
// 単純だが安全側に倒したルールに統一する**。トレードオフとして、自分で行った編集の
// 直後にも「更新があります」バナーが出ることがあるが、バナー押下は1ページ分の
// 軽量な再取得に過ぎず、これは許容する(cf. 今回のバグ本体である「読み込み済み全ページの
// 自動再取得」とは全く異なるコスト規模)。

// 既知の限界(second-opinionレビュー指摘、2026-09-08): このSetはqueryがgcTimeで
// QueryClientのキャッシュから破棄された後もエントリを自動削除しない(pruning未実装)。
// 単一QueryClientインスタンス・ブラウザタブ単位のセッション(ページリロードでリセット)
// というこのアプリの実運用では、フィルタの組み合わせ数は現実的に有限で、文字列キー
// 1件のメモリコストも軽微なため実害はないと判断しているが、将来的にフィルタの
// 組み合わせが動的に無制限生成されるような変更が入る場合は要再検討。
type DirtyStoreListener = () => void

const dirtyDocumentsInfiniteVariants = new Set<string>()
const dirtyStoreListeners = new Set<DirtyStoreListener>()

function dirtyKeyOf(queryKey: readonly unknown[]): string {
  return JSON.stringify(queryKey)
}

function notifyDirtyStoreListeners(): void {
  dirtyStoreListeners.forEach((listener) => listener())
}

/**
 * `['documentsInfinite']`部分一致の全variant(画面表示中のものを含む)をdirty化する。
 * 単体編集・単体/一括再処理・一括確認・PDF分割・Driveエクスポート再試行等、
 * `documentsInfinite`へ影響しうる全てのミューテーション成功/失敗ハンドラから呼ぶ。
 *
 * この関数は**絶対に例外を投げない**(second-opinionレビュー指摘反映、2026-09-08):
 * 呼び出し元の多くは`useMutation`の`onSuccess`内であり、TanStack Query v5の
 * `Mutation`実装は`mutationFn`と`onSuccess`を同一tryブロックで囲むため、
 * `onSuccess`内で例外が発生するとFirestore/Cloud Functionの処理自体は成功していても
 * mutation全体が"error"扱いになり、ユーザーに誤った失敗通知が出てしまう
 * (実際に`@tanstack/query-core`のソースで確認済み)。一覧更新バナーの表示是非という
 * 補助的なUXシグナルのために、本体の成功報告を壊すことがあってはならないため、
 * 内部で例外を捕捉してconsole.errorに留める(呼び出し元には伝播させない)。
 */
export function markDocumentsInfiniteVariantsDirty(queryClient: QueryClient): void {
  try {
    const queries = queryClient.getQueryCache().findAll({ queryKey: ['documentsInfinite'] })
    let changed = false
    queries.forEach((q) => {
      const key = dirtyKeyOf(q.queryKey)
      if (!dirtyDocumentsInfiniteVariants.has(key)) {
        dirtyDocumentsInfiniteVariants.add(key)
        changed = true
      }
    })
    if (changed) notifyDirtyStoreListeners()
  } catch (err) {
    console.error('[markDocumentsInfiniteVariantsDirty] unexpected error (ignored, banner UX only):', err)
  }
}

/**
 * `documentsInfinite`を「即時再取得しないがstale化する」ための定型2行
 * (`invalidateQueries(refetchType:'none')` + `markDocumentsInfiniteVariantsDirty`)を
 * 1箇所にまとめたヘルパー(second-opinionレビュー指摘反映、2026-09-08)。
 *
 * この2行は本来別々の目的を持つ: `invalidateQueries`はTanStack内部の`isInvalidated`を
 * 立てる(現状これを読む本番コードは無いが、将来`refetchOnMount`等を再度有効化する
 * 変更が入った場合に備えた保険として残す)。実際にバナー表示を駆動するのは
 * `markDocumentsInfiniteVariantsDirty`(独立トラッキング)の方。
 *
 * 呼び出し元がこの2行を個別に手書きすると、`invalidateDocumentAndGroupQueries`が
 * かつて複数箇所で個別にinvalidateQueriesを手書きしていた頃と同じ「1箇所だけ書き漏れる」
 * 再発リスクを抱える(このファイルの`invalidateDocumentAndGroupQueries`のコメント参照)ため、
 * 単一ヘルパーに統一する。
 */
export function markDocumentsInfiniteStale(queryClient: QueryClient): void {
  queryClient.invalidateQueries({ queryKey: ['documentsInfinite'], refetchType: 'none' })
  markDocumentsInfiniteVariantsDirty(queryClient)
}

/**
 * 指定したqueryKeyのdirtyフラグを解除する。
 * **呼び出し側は対象variantの実際のfetchが成功したことを確認してから呼ぶこと**
 * (2026-09-08追記、codex review 3周目 P2指摘: refetch失敗時にdirtyフラグだけ先に
 * 解除してしまうと、自動再取得を全て無効化した現設計では他に「要更新」を知らせる
 * 手段がなくなり、バナーが永久に出なくなる)。
 */
export function clearDocumentsInfiniteVariantDirty(queryKey: readonly unknown[]): void {
  if (dirtyDocumentsInfiniteVariants.delete(dirtyKeyOf(queryKey))) {
    notifyDirtyStoreListeners()
  }
}

export function isDocumentsInfiniteVariantDirty(queryKey: readonly unknown[]): boolean {
  return dirtyDocumentsInfiniteVariants.has(dirtyKeyOf(queryKey))
}

/** `useSyncExternalStore`用のsubscribe関数(`useDocumentListRefresh.ts`が使用) */
export function subscribeDocumentsInfiniteDirtyStore(listener: DirtyStoreListener): () => void {
  dirtyStoreListeners.add(listener)
  return () => {
    dirtyStoreListeners.delete(listener)
  }
}

/**
 * 無限スクロール対応版の書類一覧取得
 *
 * 2026-09-08 Firestore読み取り過大バグ修正 (docs/handoff/GOAL.md「【要修正・2026-09-08】」):
 * kanameone環境で月4.6億回のFirestore読み取りが発生していた根本原因が本フックの
 * `refetchInterval: 30000`だった。TanStack Query v5の`useInfiniteQuery`は自動再取得の
 * たびに「読み込み済みの全ページ」を再取得する仕様のため、深くスクロールするほど
 * 定常的なコストが線形に増加していた(ローカルFirebaseエミュレータでの実機再現、
 * `@tanstack/query-core`ソースコード直接確認で確定)。
 *
 * 対策として一覧の自動再取得経路を完全に塞ぐ:
 * - `refetchInterval`を削除(そもそもの発火源)
 * - `refetchOnWindowFocus`/`refetchOnMount`/`refetchOnReconnect`を無効化
 *   (これらを無効化しないと、`invalidateQueries(..., {refetchType:'none'})`で
 *   即時再取得を止めても、次にウィンドウへフォーカスが戻った瞬間や再マウント時に
 *   同じ「全ページ再取得」が起きる。TanStack Query v4時代の`refetchPage`述語による
 *   「特定ページのみ再取得」はv5で公式に廃止されており使用不可)
 * - `staleTime: Infinity`で`isStale`を「invalidateされたか」の純粋なシグナルにする
 * - `gcTime: 60_000`で、一覧画面がunmountしてから1分経過後はキャッシュを破棄する
 *   (再訪時は必ず1ページ目のみの取得になる)
 *
 * 更新の反映は「ミューテーションがキャッシュを直接パッチする」か「更新通知バナー経由の
 * ユーザー起点の明示的リセット」のいずれかに委ねる(`DocumentsPage.tsx`
 * `refreshDocumentList`/`resetDocumentsInfiniteToFirstPage`参照)。
 */
export function useInfiniteDocuments(options: UseDocumentsOptions = {}) {
  const { filters = {}, pageSize = 100, enabled = true } = options

  return useInfiniteQuery({
    queryKey: documentsInfiniteQueryKey(filters, pageSize),
    queryFn: ({ pageParam }) => fetchDocuments(filters, pageSize, pageParam as DocumentSnapshot | undefined),
    initialPageParam: undefined as DocumentSnapshot | undefined,
    getNextPageParam: (lastPage) => lastPage.hasMore ? lastPage.lastDoc : undefined,
    enabled,
    staleTime: Infinity,
    gcTime: 60_000,
    refetchOnWindowFocus: false,
    refetchOnMount: false,
    refetchOnReconnect: false,
  })
}

/**
 * バナー押下(またはアップロード成功・一括削除部分失敗)によるユーザー起点の明示的
 * 一覧リセット。カーソルベースページネーション(`startAfter`)の下では部分的な再取得は
 * 境界での重複・欠落を生みうるため、「アクティブなvariantは全ページ破棄→1ページ目のみ
 * 再取得」「非アクティブな他variantはデータを書き換えずstaleマークのみ」という設計にする
 * (2026-09-08、/plan-crossreview経由のCodexレビューで、全variant一律切り詰めだと
 * 非アクティブvariantが「staleマークなしの古い1ページデータ」のまま固着する
 * High指摘を受けて設計変更)。
 *
 * 呼び出し手順(DocumentsPage.tsx `refreshDocumentList`が実行する):
 * 1. 本関数を呼ぶ前に画面を先頭へスクロールしておくこと(呼び出し側の責務。切り詰め後に
 *    画面が下にスクロールされたままだと`IntersectionObserver`が反応し次ページ取得が
 *    再発火するため、呼び出し側は`useInfiniteScroll`の`disabled`をtrueにした上で呼ぶ)
 * 2. 本関数を呼ぶ(cancelQueries→全variant一律stale化→アクティブvariantのみ切り詰め)
 * 3. 呼び出し側が`refetch()`をアクティブなvariantに対して実行し、**成功を確認してから**
 *    `clearDocumentsInfiniteVariantDirty(activeQueryKey)`を呼ぶ(本関数はこのvariantの
 *    dirtyフラグをここでは解除しない。2026-09-08追記、codex review 3周目 P2指摘:
 *    refetch失敗時にフラグだけ先に解除すると、自動再取得を全廃した現設計では
 *    「要更新」を知らせる手段が失われバナーが永久に出なくなる)
 *
 * `activeQueryKey`は`documentsInfiniteQueryKey(filters, pageSize)`で組み立てた、
 * 現在表示中のvariantと完全一致するqueryKey。
 */
export async function resetDocumentsInfiniteToFirstPage(
  queryClient: QueryClient,
  activeQueryKey: readonly [string, DocumentFilters, number]
): Promise<void> {
  // 1. 進行中のfetchNextPage(無限スクロールの次ページ取得)を破棄する。TanStack Queryは
  //    cancelQueriesでマークしたフェッチの結果を無視するため、この後の切り詰めに
  //    その結果が再合流してページが復活する事故を防げる。Firestore側への実際の
  //    ネットワークリクエスト自体は中断されないため、その分の読み取りは一度だけ発生する
  //    (これは「毎回全ページ再取得される」定常コストとは異なる一回限りの残余コスト)。
  await queryClient.cancelQueries({ queryKey: activeQueryKey })

  // 2. ['documentsInfinite']部分一致の全variant(アクティブなものも含む)を一律stale化する。
  //    TanStack内部のisInvalidatedは他のミューテーションのsetQueriesData呼び出しで
  //    後から意図せず消えうるため、フィルタ切替検知の主シグナルとしては信頼せず、
  //    markDocumentsInfiniteStale内のmarkDocumentsInfiniteVariantsDirty(独立トラッキング)
  //    を正とする。呼び出し側がrefetch成功を確認した後にアクティブなvariantのみ
  //    明示的に解除する(上記の呼び出し手順3参照)。
  markDocumentsInfiniteStale(queryClient)

  // 3. アクティブなvariantのみ、pages/pageParamsとも先頭1件に切り詰める。他のvariantの
  //    データは一切書き換えない。
  queryClient.setQueryData(
    activeQueryKey,
    (old: { pages: DocumentListResult[]; pageParams: unknown[] } | undefined) => {
      if (!old?.pages?.length) return old
      return {
        ...old,
        pages: old.pages.slice(0, 1),
        pageParams: old.pageParams.slice(0, 1),
      }
    }
  )
}

// ============================================
// 単一書類取得
// ============================================

async function fetchDocument(documentId: string): Promise<Document | null> {
  const docRef = doc(db, 'documents', documentId)
  const docSnap = await getDoc(docRef)

  if (!docSnap.exists()) {
    return null
  }

  return firestoreToDocument(docSnap.id, docSnap.data())
}

/**
 * useDocument()のポーリング間隔決定(ADR-0027 PR4c)。OCR側の`status`(pending/processing)
 * を最優先する防御的規則(通常到達しないが、同時成立時にOCR完了直後の再取得を遅らせないため)。
 * OCR完了と同一トランザクションで`summaryState`が確定するため、`status`がpending/processing
 * のまま`summaryState`だけpending/processingという状態は通常フローでは到達しない。
 */
export function computeDocumentRefetchInterval(doc: Document | null): number | false {
  if (!doc) return false
  if (doc.status === 'pending' || doc.status === 'processing') {
    return 3000 // 3秒ごとにポーリング（処理中のみ、現状維持）
  }
  if (doc.summaryState === 'processing') {
    return 5000 // バッチclaim/手動生成中(ADR-0027 PR4c)
  }
  if (doc.summaryState === 'pending') {
    // 手動依頼中(summaryManualRequestedAtあり)はバッチ(1分ごと、直列)が拾うまで数分〜10分で
    // 完了するため10秒間隔で追従する。印のない自動由来のpendingは従来どおり60秒(頻繁なポーリング不要)。
    return doc.summaryManualRequestedAt ? 10000 : 60000
  }
  return false
}

export function useDocument(documentId: string | null) {
  return useQuery({
    queryKey: ['document', documentId],
    queryFn: () => (documentId ? fetchDocument(documentId) : null),
    enabled: !!documentId,
    refetchInterval: (query) => computeDocumentRefetchInterval(query.state.data as Document | null),
  })
}

// ============================================
// 書類詳細(detail/main)取得 — オンデマンド (ADR-0018 Phase D PR-D3、Issue #547)
// ============================================

export interface DocumentDetailFields {
  ocrResult?: string
  pageResults?: Document['pageResults']
}

async function fetchDocumentDetail(documentId: string): Promise<DocumentDetailFields> {
  const detailSnap = await getDoc(doc(db, 'documents', documentId, 'detail', 'main'))
  if (!detailSnap.exists()) return {}
  const data = detailSnap.data()
  return {
    ocrResult: data.ocrResult as string | undefined,
    pageResults: data.pageResults as Document['pageResults'],
  }
}

/**
 * detail優先 + 親フォールバックで dual-read を解決する (ADR-0018 Phase D)。
 * Functions側 `resolveDetailFields` (functions/src/ocr/documentDetail.ts) のFE版
 * ペア不変条件: 両実装は同一のフィールド単位フォールバック規則を維持する。
 *
 * フィールド単位で判定し型が合う値のみ採用する(FE reprocess-clear (PR-D1 #598) は
 * detailのocrResult/pageResultsのみdeleteFieldで消すため、「detail doc は存在するが
 * フィールド不在」の形がある)。detailの ocrResult=''/pageResults=[] は有効値として
 * そのまま返す(親へフォールバックしない — offload doc の真値は ''+ocrResultUrl)。
 */
export function resolveDetailFields(
  detail: DocumentDetailFields | undefined,
  parent: Pick<Document, 'ocrResult' | 'pageResults'> | undefined | null
): DocumentDetailFields {
  const resolved: DocumentDetailFields = {}
  if (typeof detail?.ocrResult === 'string') {
    resolved.ocrResult = detail.ocrResult
  } else if (typeof parent?.ocrResult === 'string') {
    resolved.ocrResult = parent.ocrResult
  }
  if (Array.isArray(detail?.pageResults)) {
    resolved.pageResults = detail.pageResults
  } else if (Array.isArray(parent?.pageResults)) {
    resolved.pageResults = parent.pageResults
  }
  return resolved
}

/**
 * documents/{id}/detail/main のオンデマンド取得。一覧・処理履歴では呼ばない
 * (egress削減がPhase Dの趣旨) — DocumentDetailModal/PdfSplitModal が開いている
 * 間のみ `enabled` で取得する。`status` はOCR処理中(pending/processing)の間
 * useDocument と同じ3秒間隔でポーリングするために親から渡す。
 */
export function useDocumentDetail(
  documentId: string | null,
  options: { enabled: boolean; status?: DocumentStatus }
) {
  return useQuery({
    queryKey: ['documentDetail', documentId],
    queryFn: () => fetchDocumentDetail(documentId as string),
    enabled: options.enabled && !!documentId,
    staleTime: 30000,
    refetchInterval: () =>
      options.status === 'pending' || options.status === 'processing' ? 3000 : false,
  })
}

// ============================================
// 書類更新
// ============================================

interface UpdateDocumentParams {
  documentId: string
  updates: Partial<Omit<Document, 'id'>>
}

async function updateDocument({ documentId, updates }: UpdateDocumentParams): Promise<void> {
  const docRef = doc(db, 'documents', documentId)
  await updateDoc(docRef, updates)
}

export function useUpdateDocument() {
  const queryClient = useQueryClient()

  return useMutation({
    mutationFn: updateDocument,
    onSuccess: (_, { documentId }) => {
      // 関連キャッシュを無効化(グループ表示キャッシュも含む、invalidateDocumentAndGroupQueries参照)
      invalidateDocumentAndGroupQueries(queryClient, documentId)
    },
  })
}

// ============================================
// マスターデータ取得
// ============================================

async function fetchDocumentMasters(): Promise<DocumentMaster[]> {
  const snapshot = await getDocs(collection(db, 'masters/documents/items'))
  return snapshot.docs.map((doc) => ({
    id: doc.id,
    name: doc.data().name as string,
    // #338: shared 側 optional と整合させる honesty cast (silent-failure-hunter I2/I3 対応)
    dateMarker: doc.data().dateMarker as string | undefined,
    category: doc.data().category as string | undefined,
  }))
}

export function useDocumentMasters() {
  return useQuery({
    queryKey: ['masters', 'documents'],
    queryFn: fetchDocumentMasters,
    staleTime: 5 * 60 * 1000, // 5分間キャッシュ
  })
}

export function useCustomerMasters() {
  // Issue #1033: 以前はここに別の取得関数(フィールド構成が異なる簡易マッピング)を
  // 持っていたが、useMasters.tsのuseCustomers()と同じqueryKey ['masters','customers']を
  // 共有しているため、fetchCustomers(useMasters.ts)に一本化した。どちらが先にキャッシュを
  // 埋めてもisContractEnded等のフィールドが欠落しないようにするため。
  return useQuery({
    queryKey: ['masters', 'customers'],
    queryFn: fetchCustomers,
    staleTime: 5 * 60 * 1000,
  })
}

async function fetchOfficeMasters(): Promise<OfficeMaster[]> {
  const snapshot = await getDocs(collection(db, 'masters/offices/items'))
  return snapshot.docs.map((doc) => ({
    id: doc.id,
    name: doc.data().name as string,
    // #338: shared 側 optional と整合。旧 `?? false` は caller 側で行う方が optional 契約を隠蔽せず明瞭。
    isDuplicate: doc.data().isDuplicate as boolean | undefined,
    shortName: doc.data().shortName as string | undefined,
  }))
}

export function useOfficeMasters() {
  return useQuery({
    queryKey: ['masters', 'offices'],
    queryFn: fetchOfficeMasters,
    staleTime: 5 * 60 * 1000,
  })
}

// ============================================
// 統計情報取得
// ============================================

export interface DocumentStats {
  total: number
  pending: number
  processing: number
  processed: number
  error: number
  split: number
}

/**
 * ステータス別件数を取得する(Issue #816)。従来は`getDocs()`(全件フェッチ)×5並列で
 * `.size`を数えるだけの実装だったため、processedの累積件数が多いほど全文書データを
 * ダウンロードしてしまい、TOP画面ロード毎(+30秒毎の自動再取得)に不要な通信コストが
 * 発生していた。`getCountFromServer()`（`useDistributionSiblingCount`と同じ集計クエリ、
 * :234-235参照）に置き換え、ドキュメント本体のダウンロードを回避する。
 */
async function fetchDocumentStats(): Promise<DocumentStats> {
  const stats: DocumentStats = {
    total: 0,
    pending: 0,
    processing: 0,
    processed: 0,
    error: 0,
    split: 0,
  }

  const statuses: DocumentStatus[] = ['pending', 'processing', 'processed', 'error', 'split']

  await Promise.all(
    statuses.map(async (status) => {
      const q = query(collection(db, 'documents'), where('status', '==', status))
      const snapshot = await getCountFromServer(q)
      const count = snapshot.data().count
      stats[status] = count
      stats.total += count
    })
  )

  return stats
}

export function useDocumentStats() {
  return useQuery({
    queryKey: ['documentStats'],
    queryFn: fetchDocumentStats,
    staleTime: 30000, // 30秒間キャッシュ
    refetchInterval: 30000, // 30秒ごとに自動再取得
  })
}
