import { describe, expect, it } from 'vitest'
import { isSortAvailable, resolveSort } from '../documentSort'

const none = { documentType: 'all', careManager: 'all' }
const narrowing = [
  { ...none, documentType: 'x' },
  { ...none, careManager: 'x' },
  { ...none, dateFrom: new Date('2026-01-01') },
  { ...none, dateTo: new Date('2026-12-31') },
]

describe('isSortAvailable (#1259)', () => {
  it.each(['processedAt', 'fileDate'] as const)('%s はどの絞り込みでも並べ替えできる', (field) => {
    for (const f of [none, ...narrowing]) expect(isSortAvailable(field, f)).toBe(true)
  })

  it.each(['fileName', 'customerName', 'officeName', 'status'] as const)(
    '%s は書類種別・担当CM・期間で絞っていないときだけ並べ替えできる',
    (field) => {
      expect(isSortAvailable(field, none)).toBe(true)
      for (const f of narrowing) expect(isSortAvailable(field, f)).toBe(false)
    }
  )
})

describe('resolveSort', () => {
  it('使える並べ替えはそのまま返す', () => {
    expect(resolveSort('fileName', 'asc', none)).toEqual({ sortField: 'fileName', sortOrder: 'asc' })
  })

  it('使えない並べ替えは登録日の新しい順にする', () => {
    expect(resolveSort('fileName', 'asc', narrowing[0]!)).toEqual({
      sortField: 'processedAt',
      sortOrder: 'desc',
    })
  })
})
