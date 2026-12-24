/**
 * 利用者名の正式表記(officialName、ADR-0034)の書込みと照合
 * 氏名はすべて架空
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { renderHook, act } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import React from 'react'

const mockGetDocs = vi.fn()
const mockGetDoc = vi.fn()
const mockUpdateDoc = vi.fn()
const mockSetDoc = vi.fn()

vi.mock('firebase/firestore', async () => {
  const actual = await vi.importActual('firebase/firestore')
  return {
    ...actual,
    doc: vi.fn(() => ({ id: 'mock-doc-ref' })),
    collection: vi.fn(() => ({})),
    getDocs: (...a: unknown[]) => mockGetDocs(...a),
    getDoc: (...a: unknown[]) => mockGetDoc(...a),
    updateDoc: (...a: unknown[]) => mockUpdateDoc(...a),
    setDoc: (...a: unknown[]) => mockSetDoc(...a),
    deleteField: () => 'DELETE',
  }
})
vi.mock('@/lib/firebase', () => ({ db: {} }))

import {
  checkCustomerDuplicatesWithDetails,
  useAddCustomer,
  useBulkImportCustomersWithActions,
  useUpdateCustomer,
} from '../useMasters'

const snapshotOf = (docs: { id: string; data: Record<string, unknown> }[]) => ({
  docs: docs.map((d) => ({ id: d.id, data: () => d.data })),
})

const wrapper = ({ children }: { children: React.ReactNode }) =>
  React.createElement(QueryClientProvider, { client: new QueryClient() }, children)

async function bulkImport(items: Parameters<ReturnType<typeof useBulkImportCustomersWithActions>['mutateAsync']>[0]) {
  const { result } = renderHook(() => useBulkImportCustomersWithActions(), { wrapper })
  let output!: Awaited<ReturnType<typeof result.current.mutateAsync>>
  await act(async () => {
    output = await result.current.mutateAsync(items)
  })
  return output
}

const existing = { id: 'cust-1', data: { name: '沢村恵', furigana: 'サワムラメグミ', aliases: ['澤村惠'] } }

beforeEach(() => {
  vi.clearAllMocks()
  mockGetDocs.mockResolvedValue(snapshotOf([existing]))
  mockUpdateDoc.mockResolvedValue(undefined)
  mockGetDoc.mockResolvedValue({ data: () => existing.data })
  mockSetDoc.mockResolvedValue(undefined)
})

describe('CSV取込の書込み', () => {
  const data = { name: '沢村恵', originalName: '澤村惠', officialName: '澤村惠', furigana: 'ｻﾜﾑﾗﾒｸﾞﾐ' }

  it('正式表記だけが差分の行は officialName だけを送る(照合に使う値を変えない)', async () => {
    const result = await bulkImport([{ data, existingId: 'cust-1', action: 'overwrite', officialNameOnly: true }])
    expect(mockUpdateDoc.mock.calls[0]?.[1]).toEqual({ officialName: '澤村惠' })
    expect(result.overwritten).toBe(1)
  })

  it('ほかの差分がある上書きは、従来の項目に officialName を足す', async () => {
    await bulkImport([{ data, existingId: 'cust-1', action: 'overwrite' }])
    expect(mockUpdateDoc.mock.calls[0]?.[1]).toMatchObject({ name: '沢村恵', officialName: '澤村惠' })
  })

  it('officialName を持たない上書き行には、originalName があっても付けない', async () => {
    await bulkImport([
      { data: { name: '沢村恵', originalName: '澤村惠', furigana: '' }, existingId: 'cust-1', action: 'overwrite' },
    ])
    expect('officialName' in (mockUpdateDoc.mock.calls[0]?.[1] as object)).toBe(false)
  })

  it('新規追加は originalName から導出する', async () => {
    mockGetDocs.mockResolvedValue(snapshotOf([]))
    await bulkImport([{ data: { name: '澤村惠', originalName: '澤村惠', furigana: '' }, action: 'add' }])
    expect(mockSetDoc.mock.calls[0]?.[1]).toMatchObject({ name: '沢村恵', officialName: '澤村惠' })
  })

  it('プレビュー後に改名された行は、ほかの項目も書かずに失敗として返す', async () => {
    mockGetDocs.mockResolvedValue(snapshotOf([{ id: 'cust-1', data: { name: '鈴木花子' } }]))
    const result = await bulkImport([{ data, existingId: 'cust-1', action: 'overwrite' }])
    expect(mockUpdateDoc).not.toHaveBeenCalled()
    expect(result.failedNames).toEqual(['沢村恵'])
  })

  it('書込み時点の保存名と合わなければ書かず、手入力対象として返す', async () => {
    mockGetDocs.mockResolvedValue(snapshotOf([{ id: 'cust-1', data: { name: '沢村恵　' } }]))
    const result = await bulkImport([{ data, existingId: 'cust-1', action: 'overwrite', officialNameOnly: true }])
    expect(mockUpdateDoc).not.toHaveBeenCalled()
    expect(result.officialNameRejected).toEqual(['澤村惠'])
    expect(result.skipped).toBe(1)
  })
})

describe('追加・編集', () => {
  const params = { id: 'cust-1', name: '沢村恵', furigana: 'サワムラメグミ', isDuplicate: false }

  async function update(extra: object) {
    const { result } = renderHook(() => useUpdateCustomer(), { wrapper })
    await act(async () => {
      await result.current.mutateAsync({ ...params, ...extra })
    })
    return mockUpdateDoc.mock.calls[0]?.[1] as Record<string, unknown>
  }

  it('set は値を送る', async () => {
    expect((await update({ officialNameUpdate: { type: 'set', value: '澤村惠' } })).officialName).toBe('澤村惠')
  })
  it('clear は欄を削除する', async () => {
    expect((await update({ officialNameUpdate: { type: 'clear' } })).officialName).toBe('DELETE')
  })
  it('keep と未指定はキーを送らない', async () => {
    expect('officialName' in (await update({ officialNameUpdate: { type: 'keep' } }))).toBe(false)
    mockUpdateDoc.mockClear()
    expect('officialName' in (await update({}))).toBe(false)
  })

  async function add(extra: object) {
    const { result } = renderHook(() => useAddCustomer(), { wrapper })
    await act(async () => {
      await result.current.mutateAsync({ name: '澤村惠', furigana: '', force: true, ...extra })
    })
    return mockSetDoc.mock.calls[0]?.[1] as Record<string, unknown>
  }

  it('追加で欄が空なら、名前の入力から導出する', async () => {
    expect(await add({})).toMatchObject({ name: '沢村恵', officialName: '澤村惠' })
  })
  it('追加で欄に値があれば、その値を使う', async () => {
    expect((await add({ officialName: '澤邨 惠' })).officialName).toBe('澤邨 惠')
  })
})

describe('CSV取込の照合', () => {
  it('名前が合わない行は、フリガナが同じ既存利用者を候補として返す(かなの表記差を吸収)', async () => {
    const [row] = await checkCustomerDuplicatesWithDetails([{ name: '沢邨恵', furigana: 'さわむら　めぐみ' }])
    expect(row?.isDuplicate).toBe(false)
    expect(row?.possibleSamePerson).toEqual([{ id: 'cust-1', name: '沢村恵', officialName: '' }])
  })

  it('フリガナが空の行には候補を返さない', async () => {
    const [row] = await checkCustomerDuplicatesWithDetails([{ name: '沢邨恵', furigana: '' }])
    expect(row?.possibleSamePerson).toBeUndefined()
  })

  it('名前が合う行は、同じ読みの同名がいるかを返し、既存の officialName を含める', async () => {
    mockGetDocs.mockResolvedValue(
      snapshotOf([{ id: 'cust-1', data: { ...existing.data, officialName: '澤村惠' } }])
    )
    const [row] = await checkCustomerDuplicatesWithDetails([{ name: '澤村惠', furigana: 'ｻﾜﾑﾗﾒｸﾞﾐ' }])
    expect(row?.sameReadingExisting).toBe(true)
    expect(row?.existingData?.officialName).toBe('澤村惠')
    expect(row?.csvData.originalName).toBe('澤村惠')
  })
})

describe('Driveの利用者フォルダ名(driveFolderName、ADR-0034 PR4)', () => {
  const base = { id: 'cust-1', furigana: 'サワムラメグミ', isDuplicate: false }

  async function update(extra: { name: string }) {
    const { result } = renderHook(() => useUpdateCustomer(), { wrapper })
    await act(async () => {
      await result.current.mutateAsync({ ...base, ...extra })
    })
    return mockUpdateDoc.mock.calls[0]?.[1] as Record<string, unknown>
  }

  it('名前を変えた保存では消す', async () => {
    expect((await update({ name: '沢村花' })).driveFolderName).toBe('DELETE')
  })

  it('名前を変えない保存では送らない', async () => {
    expect('driveFolderName' in (await update({ name: '沢村恵' }))).toBe(false)
  })

  const data = { name: '沢村恵', furigana: '' }

  it('CSVの上書きで名前が変わる行は消す', async () => {
    mockGetDocs.mockResolvedValue(snapshotOf([{ id: 'cust-1', data: { name: '鈴木花子' } }]))
    await bulkImport([{ data, existingId: 'cust-1', action: 'overwrite' }])
    expect(mockUpdateDoc.mock.calls[0]?.[1]).toMatchObject({ driveFolderName: 'DELETE' })
  })

  it('保存値が正規化前の字なら、書込みで名前が変わるので消す', async () => {
    mockGetDocs.mockResolvedValue(snapshotOf([{ id: 'cust-1', data: { name: '澤村惠' } }]))
    await bulkImport([{ data, existingId: 'cust-1', action: 'overwrite' }])
    expect(mockUpdateDoc.mock.calls[0]?.[1]).toMatchObject({ driveFolderName: 'DELETE' })
  })

  it('CSVの上書きで名前が同じ行は送らない', async () => {
    await bulkImport([{ data, existingId: 'cust-1', action: 'overwrite' }])
    expect('driveFolderName' in (mockUpdateDoc.mock.calls[0]?.[1] as object)).toBe(false)
  })
})
