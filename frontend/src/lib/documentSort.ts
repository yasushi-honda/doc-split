/**
 * 書類一覧の並べ替え可否 (#1259)
 *
 * Firestoreは絞り込みと並べ替えの組み合わせごとに複合インデックスが要る。
 * 登録日・書類日付の並べ替えは firestore.indexes.json で全ての絞り込みに対応する。
 * ほかの列は組み合わせが多すぎるため、書類種別・担当CM・期間で絞っている間は使えなくする
 * (ステータスのみの絞り込みは既存のインデックスで動く)。
 */
import type { SortField, SortOrder } from '@/hooks/useDocuments'

export interface SortNarrowingFilters {
  documentType: string
  careManager: string
  dateFrom?: Date
  dateTo?: Date
}

export function isSortAvailable(field: SortField, filters: SortNarrowingFilters): boolean {
  if (field === 'processedAt' || field === 'fileDate') return true
  const { documentType, careManager, dateFrom, dateTo } = filters
  return documentType === 'all' && careManager === 'all' && !dateFrom && !dateTo
}

/** 選択中の並べ替えが使えないときは、登録日の新しい順にする(選択状態は保持する) */
export function resolveSort(
  sortField: SortField,
  sortOrder: SortOrder,
  filters: SortNarrowingFilters
): { sortField: SortField; sortOrder: SortOrder } {
  return isSortAvailable(sortField, filters)
    ? { sortField, sortOrder }
    : { sortField: 'processedAt', sortOrder: 'desc' }
}
