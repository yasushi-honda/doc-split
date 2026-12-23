/**
 * カイポケ取込の書込み(ADR-0035)。
 * 確定時にサーバーから読み直して分け直し、プレビューと結果が変わった行は書かない。
 */
import { useMutation, useQueryClient } from '@tanstack/react-query'
import {
  collection,
  doc,
  getDocsFromServer,
  limit,
  query,
  runTransaction,
  where,
  writeBatch,
} from 'firebase/firestore'
import { db } from '@/lib/firebase'
import type { CustomerMaster } from '@shared/types'
import type { KaipokeRow } from '@/lib/kaipokeCsv'
import { nameKey, planKaipokeImport, type PlannedRow, type RowDecision } from '@/lib/kaipokeImportPlan'

const CUSTOMERS = 'masters/customers/items'
// プレビューの後に変わっていたら書かない項目
const WATCHED = ['name', 'furigana', 'officialName', 'aliases', 'kaipokeNames'] as const

export interface KaipokeImportResult {
  added: number
  updated: number
  /** 確定時の読み直しで状況が変わっていたため書かなかった行 */
  changed: string[]
  failed: string[]
  /** 同じ名前の書類があるため担当を書かなかった新規の利用者 */
  careManagerSkipped: string[]
}

const same = (a: unknown, b: unknown) => JSON.stringify(a || null) === JSON.stringify(b || null)

export async function commitKaipokeImport(
  rows: KaipokeRow[],
  decisions: ReadonlyMap<number, RowDecision>,
  preview: PlannedRow[]
): Promise<KaipokeImportResult> {
  const snapshot = await getDocsFromServer(collection(db, CUSTOMERS))
  const customers = snapshot.docs.map(d => ({ ...d.data(), id: d.id }) as CustomerMaster)
  const fresh = new Map(planKaipokeImport(rows, customers, decisions).map(p => [p.row.line, p]))
  const result: KaipokeImportResult = { added: 0, updated: 0, changed: [], failed: [], careManagerSkipped: [] }

  for (const shown of preview) {
    if (shown.action === 'none') continue
    const label = shown.row.name
    const now = fresh.get(shown.row.line)
    // 書く内容(同姓同名の印や担当を含む)まで同じでなければ、確認し直してもらう
    if (!now || now.action !== shown.action || now.target?.id !== shown.target?.id || !same(now.write, shown.write)) {
      result.changed.push(label)
      continue
    }
    try {
      if (shown.action === 'update') {
        const ref = doc(db, CUSTOMERS, shown.target!.id)
        const written = await runTransaction(db, async tx => {
          const current = (await tx.get(ref)).data()
          if (!current || WATCHED.some(key => !same(current[key], shown.target![key]))) return false
          tx.update(ref, { ...now.write })
          return true
        })
        if (written) result.updated++
        else result.changed.push(label)
        continue
      }
      const data = { ...now.write }
      if (data.careManagerName) {
        // 利用者IDで書類がないと、同じ名前の書類すべての担当が書き換わる(syncCareManager)
        // 端末の控えではなくサーバーで確かめる(通信できなければ失敗にする)
        const documents = await getDocsFromServer(
          query(collection(db, 'documents'), where('customerName', '==', data.name), limit(1))
        )
        if (!documents.empty) {
          delete data.careManagerName
          result.careManagerSkipped.push(label)
        }
      }
      // 追加と、既存の同姓同名の印は、まとめて書く(片方だけ残らないように)
      const batch = writeBatch(db)
      batch.set(doc(collection(db, CUSTOMERS)), data)
      const flagged = data.isDuplicate
        ? customers.filter(c => !c.isDuplicate && nameKey(c.name) === nameKey(data.name))
        : []
      for (const c of flagged) batch.update(doc(db, CUSTOMERS, c.id), { isDuplicate: true })
      await batch.commit()
      for (const c of flagged) c.isDuplicate = true
      result.added++
    } catch (err) {
      console.error(`[commitKaipokeImport] ${shown.row.line}行目の書込みに失敗しました`, err)
      result.failed.push(label)
    }
  }
  return result
}

export function useKaipokeImport() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (input: { rows: KaipokeRow[]; decisions: ReadonlyMap<number, RowDecision>; preview: PlannedRow[] }) =>
      commitKaipokeImport(input.rows, input.decisions, input.preview),
    onSettled: () => queryClient.invalidateQueries({ queryKey: ['masters', 'customers'] }),
  })
}
