/**
 * #1259: 一方の日付で期間を絞り、もう一方の日付で並べ替えるクエリに必要な複合インデックスの契約。
 * 等価条件(status / documentType / careManager)はFirestoreのインデックスマージで併用する。
 */
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

interface Index {
  collectionGroup: string
  fields: { fieldPath: string; order: string }[]
}

const { indexes } = JSON.parse(
  readFileSync(resolve(__dirname, '../../../../firestore.indexes.json'), 'utf8')
) as { indexes: Index[] }

const defined = new Set(
  indexes
    .filter((i) => i.collectionGroup === 'documents')
    .map((i) => i.fields.map((f) => `${f.fieldPath}:${f.order}`).join(','))
)

describe('書類一覧の日付並べ替え用インデックス', () => {
  const pairs = [['processedAt', 'fileDate'], ['fileDate', 'processedAt']] as const
  for (const equality of [null, 'status', 'documentType', 'careManager']) {
    for (const [sort, range] of pairs) {
      for (const order of ['ASCENDING', 'DESCENDING']) {
        const key = [equality && `${equality}:ASCENDING`, `${sort}:${order}`, `${range}:${order}`]
          .filter(Boolean)
          .join(',')
        it(key, () => expect(defined.has(key)).toBe(true))
      }
    }
  }
})

// 画面で並べ替えできる組み合わせが依存する、既存のインデックス
describe('書類一覧の並べ替えが依存する既存インデックス', () => {
  const required = [
    ...['status', 'documentType', 'careManager'].flatMap((equality) =>
      ['processedAt', 'fileDate'].map((sort) => [equality, sort])
    ),
    ...['fileName', 'customerName', 'officeName'].map((sort) => ['status', sort]),
  ]
  for (const [equality, sort] of required) {
    for (const order of ['ASCENDING', 'DESCENDING']) {
      const key = `${equality}:ASCENDING,${sort}:${order}`
      it(key, () => expect(defined.has(key)).toBe(true))
    }
  }
})
