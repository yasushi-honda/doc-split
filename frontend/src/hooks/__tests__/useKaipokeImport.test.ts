import { describe, it, expect, vi, beforeEach } from 'vitest'
import type { CustomerMaster } from '@shared/types'
import type { KaipokeRow } from '@/lib/kaipokeCsv'
import { planKaipokeImport, type RowDecision } from '@/lib/kaipokeImportPlan'

const mockFromServer = vi.fn()
const mockDocuments = vi.fn()
const mockSetDoc = vi.fn()
const mockUpdateDoc = vi.fn()
const mockCommit = vi.fn()
const mockTxGet = vi.fn()
const mockTxUpdate = vi.fn()

vi.mock('firebase/firestore', () => ({
  collection: () => ({}),
  doc: () => ({}),
  query: () => ({ documents: true }),
  where: () => ({}),
  limit: () => ({}),
  // 1回目の呼び出しは利用者一覧、担当を書くときは書類の確認
  getDocsFromServer: (ref: { documents?: boolean }) => (ref.documents ? mockDocuments() : mockFromServer()),
  writeBatch: () => ({
    set: (...a: unknown[]) => mockSetDoc(...a),
    update: (...a: unknown[]) => mockUpdateDoc(...a),
    commit: () => mockCommit(),
  }),
  runTransaction: (_db: unknown, run: (tx: unknown) => Promise<unknown>) => run({ get: mockTxGet, update: mockTxUpdate }),
}))
vi.mock('@/lib/firebase', () => ({ db: {} }))

import { commitKaipokeImport } from '../useKaipokeImport'

const sawa: CustomerMaster = { id: 'c1', name: '沢村恵', furigana: 'サワムラメグミ', notes: 'メモ' }
const row = (name: string, kana: string, line = 2): KaipokeRow => ({ line, name, kana, state: '利用中', birth: '' })
const server = (list: CustomerMaster[]) =>
  mockFromServer.mockResolvedValue({ docs: list.map(({ id, ...data }) => ({ id, data: () => data })) })

function commit(rows: KaipokeRow[], shown: CustomerMaster[], decisions: [number, RowDecision][] = []) {
  const map = new Map(decisions)
  return commitKaipokeImport(rows, map, planKaipokeImport(rows, shown, map))
}

beforeEach(() => {
  vi.clearAllMocks()
  server([sawa])
  mockTxGet.mockResolvedValue({ data: () => sawa })
  mockDocuments.mockResolvedValue({ empty: true })
  mockCommit.mockResolvedValue(undefined)
})

describe('commitKaipokeImport', () => {
  it('更新は変える項目だけを送る(name・notes・担当・契約状態は送らない)', async () => {
    const result = await commit([row('澤村惠', 'サワムラメグミ')], [sawa])
    expect(mockTxUpdate.mock.calls[0]?.[1]).toEqual({ officialName: '澤村惠', aliases: ['澤村惠'] })
    expect(result.updated).toBe(1)
  })

  it('確定時の読み直しで区分が変わった行は書かない', async () => {
    server([{ ...sawa, furigana: 'ベツ' }])
    const result = await commit([row('澤村惠', 'サワムラメグミ')], [sawa])
    expect(mockTxUpdate).not.toHaveBeenCalled()
    expect(result.changed).toEqual(['澤村惠'])
  })

  it('他の人が先に登録した新規の行は、追加しない', async () => {
    server([sawa, { id: 'n', name: '新規花子', furigana: 'シンキハナコ' }])
    const result = await commit([row('新規花子', 'シンキハナコ')], [sawa])
    expect(mockSetDoc).not.toHaveBeenCalled()
    expect(result.changed).toEqual(['新規花子'])
  })

  it('表示の後に値が手で直されていたら書かない', async () => {
    mockTxGet.mockResolvedValue({ data: () => ({ ...sawa, officialName: '手入力' }) })
    const result = await commit([row('澤村惠', 'サワムラメグミ')], [sawa])
    expect(mockTxUpdate).not.toHaveBeenCalled()
    expect(result.changed).toEqual(['澤村惠'])
  })

  it('同じ名前の書類がある新規は、担当を書かずに知らせる', async () => {
    mockDocuments.mockResolvedValue({ empty: false })
    const result = await commit([row('新規花子', 'シンキハナコ')], [sawa], [[2, { careManagerName: '担当甲' }]])
    expect(mockSetDoc.mock.calls[0]?.[1]).not.toHaveProperty('careManagerName')
    expect(result.careManagerSkipped).toEqual(['新規花子'])
  })

  it('同名の人を追加すると、既存の人にも同姓同名の印を付ける', async () => {
    await commit([row('沢村恵', 'サワムラメグミ')], [sawa], [[2, { choice: { type: 'new' } }]])
    expect(mockSetDoc.mock.calls[0]?.[1]).toMatchObject({ isDuplicate: true })
    expect(mockUpdateDoc.mock.calls[0]?.[1]).toEqual({ isDuplicate: true })
  })

  it('1件が失敗しても残りを続ける', async () => {
    mockCommit.mockRejectedValueOnce(new Error('boom'))
    const rows = [row('新規一', 'シンキイチ', 2), row('新規二', 'シンキニ', 3)]
    const result = await commit(rows, [sawa])
    expect(result).toMatchObject({ added: 1, failed: ['新規一'] })
  })
})
