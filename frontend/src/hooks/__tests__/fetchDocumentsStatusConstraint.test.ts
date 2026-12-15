/**
 * fetchDocuments の status 制約の組み立てテスト (④ 分割元も表示)
 *
 * resolveStatusConstraintValues(純関数)の戻り値が、実際の Firestore where() 呼び出しに
 * 配線されていることを固定する。純関数だけのテストでは、`==` に戻したり `in` に要素を
 * 渡したりする回帰を検知できない。
 */

import { describe, it, expect, vi, beforeEach } from 'vitest'

const mockWhere = vi.fn((...args: unknown[]) => ({ __where: args }))
const mockGetDocs = vi.fn().mockResolvedValue({ docs: [] })

vi.mock('firebase/firestore', async () => {
  const actual = await vi.importActual<typeof import('firebase/firestore')>('firebase/firestore')
  return {
    ...actual,
    collection: vi.fn(() => ({ id: 'col' })),
    query: vi.fn((...args: unknown[]) => ({ __query: args })),
    where: (...args: unknown[]) => mockWhere(...args),
    orderBy: vi.fn(() => ({ __orderBy: true })),
    limit: vi.fn(() => ({ __limit: true })),
    startAfter: vi.fn(() => ({ __startAfter: true })),
    getDocs: (...args: unknown[]) => mockGetDocs(...args),
  }
})

vi.mock('../../lib/firebase', () => ({
  db: { type: 'firestore' },
}))

import { fetchDocuments } from '../useDocuments'

function statusWhereCalls(): unknown[][] {
  return mockWhere.mock.calls.filter((call) => call[0] === 'status')
}

describe('fetchDocuments の status 制約', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockGetDocs.mockResolvedValue({ docs: [] })
  })

  it('status 指定・includeSplit なしは従来どおり == 1本', async () => {
    await fetchDocuments({ status: 'processed' }, 100)
    expect(statusWhereCalls()).toEqual([['status', '==', 'processed']])
  })

  it('includeSplit=true は in [選択中, split] 1本(配列で渡す)', async () => {
    await fetchDocuments({ status: 'processed', includeSplit: true }, 100)
    expect(statusWhereCalls()).toEqual([['status', 'in', ['processed', 'split']]])
  })

  it('エラー選択でも includeSplit=true なら in [error, split]', async () => {
    await fetchDocuments({ status: 'error', includeSplit: true }, 100)
    expect(statusWhereCalls()).toEqual([['status', 'in', ['error', 'split']]])
  })

  it('status 未指定(すべて)は status 制約を付けない(includeSplit の有無に関わらず)', async () => {
    await fetchDocuments({}, 100)
    await fetchDocuments({ includeSplit: true }, 100)
    expect(statusWhereCalls()).toEqual([])
  })

  it('他の絞り込み(書類種別)と併用しても status の制約は1本だけ', async () => {
    await fetchDocuments({ status: 'processed', includeSplit: true, documentType: '請求書' }, 100)
    expect(statusWhereCalls()).toHaveLength(1)
    expect(mockWhere).toHaveBeenCalledWith('documentType', '==', '請求書')
  })
})
