/**
 * 書類種別・事業所・ケアマネの編集/削除は、名前ではなくドキュメントIDで対象を指定する
 * (同名の2件目を操作したときに1件目が変わらないこと、対象外フィールドが不変なことを確認する)
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { createElement, type ReactNode } from 'react'
import { renderHook, act } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'

const fs = vi.hoisted(() => ({
  updateDoc: vi.fn(),
  setDoc: vi.fn(),
  deleteDoc: vi.fn(),
  getDoc: vi.fn(),
  txSet: vi.fn(),
  txDelete: vi.fn(),
  getDocs: vi.fn(),
}))

vi.mock('firebase/firestore', async () => ({
  ...(await vi.importActual('firebase/firestore')),
  // doc(db, path, id) はID指定、doc(collection) は自動採番
  doc: (...args: unknown[]) => ({ id: args.length === 3 ? (args[2] as string) : 'auto-id' }),
  collection: () => ({}),
  updateDoc: fs.updateDoc,
  setDoc: fs.setDoc,
  deleteDoc: fs.deleteDoc,
  getDoc: fs.getDoc,
  getDocs: fs.getDocs,
  runTransaction: (_db: unknown, fn: (tx: unknown) => unknown) =>
    fn({ get: fs.getDoc, set: fs.txSet, delete: fs.txDelete }),
}))
vi.mock('@/lib/firebase', () => ({ db: {} }))

import {
  useUpdateOffice,
  useDeleteOffice,
  useUpdateDocumentType,
  useDeleteDocumentType,
  useUpdateCareManager,
  useDeleteCareManager,
} from '../useMasters'

const wrapper = ({ children }: { children: ReactNode }) =>
  createElement(QueryClientProvider, { client: new QueryClient() }, children)

async function run(useHook: () => { mutateAsync: (v: never) => Promise<unknown> }, params: unknown) {
  const { result } = renderHook(useHook, { wrapper })
  let returned: unknown
  await act(async () => {
    returned = await result.current.mutateAsync(params as never)
  })
  return returned
}

const existing = { name: '旧名', aliases: ['別表記'], isDuplicate: true }
const snapshot = (data?: object) => ({ exists: () => !!data, data: () => data })

const cases = [
  ['事業所', useUpdateOffice, useDeleteOffice, { shortName: '略' }],
  ['書類種別', useUpdateDocumentType, useDeleteDocumentType, { dateMarker: '', category: '', keywords: '' }],
  ['ケアマネ', useUpdateCareManager, useDeleteCareManager, {}],
] as const

describe.each(cases)('%sの編集・削除', (_label, useUpdate, useDelete, extra) => {
  beforeEach(() => {
    vi.resetAllMocks()
    fs.getDocs.mockResolvedValue({ docs: [] })
  })

  it('削除は指定したIDのドキュメントを消す', async () => {
    await run(useDelete, 'second-id')
    expect(fs.deleteDoc).toHaveBeenCalledWith({ id: 'second-id' })
  })

  it('名前を変えない編集は、そのIDを部分更新する', async () => {
    const id = await run(useUpdate, { id: 'second-id', originalName: '旧名', name: '旧名', ...extra })
    expect(id).toBe('second-id')
    expect(fs.updateDoc).toHaveBeenCalledWith({ id: 'second-id' }, expect.any(Object))
    expect(fs.updateDoc.mock.calls[0]![1]).not.toHaveProperty('aliases')
    expect(fs.setDoc).not.toHaveBeenCalled()
    expect(fs.deleteDoc).not.toHaveBeenCalled()
  })

  it('名前を変える編集は、項目を引き継いで移し替える', async () => {
    fs.getDoc.mockImplementation(async (ref: { id: string }) =>
      snapshot(ref.id === '旧名' ? existing : undefined),
    )
    const id = await run(useUpdate, { id: '旧名', originalName: '旧名', name: '新名', ...extra })
    expect(id).toBe('新名')
    expect(fs.txSet).toHaveBeenCalledWith(
      { id: '新名' },
      expect.objectContaining({ name: '新名', aliases: ['別表記'] }),
    )
    expect(fs.txDelete).toHaveBeenCalledWith({ id: '旧名' })
  })

  it('本体の id 項目は移し替え先に合わせる', async () => {
    fs.getDoc.mockImplementation(async (ref: { id: string }) =>
      snapshot(ref.id === '旧名' ? { ...existing, id: '旧名' } : undefined),
    )
    await run(useUpdate, { id: '旧名', originalName: '旧名', name: '新名', ...extra })
    expect(fs.txSet.mock.calls[0]![1]).toHaveProperty('id', '新名')
  })

  it('移し替え元が既に無ければ、何も作らずに失敗する', async () => {
    fs.getDoc.mockResolvedValue(snapshot(undefined))
    await expect(
      run(useUpdate, { id: '旧名', originalName: '旧名', name: '新名', ...extra }),
    ).rejects.toThrow('再読み込み')
    expect(fs.txSet).not.toHaveBeenCalled()
  })

  it('移し替え先が使用中なら、何も書かずに失敗する', async () => {
    fs.getDoc.mockResolvedValue(snapshot(existing))
    await expect(
      run(useUpdate, { id: '旧名', originalName: '旧名', name: '新名', ...extra }),
    ).rejects.toThrow('既に登録されています')
    expect(fs.txSet).not.toHaveBeenCalled()
  })

  it('自動採番IDの行は、名前を変えてもIDを変えない', async () => {
    const id = await run(useUpdate, { id: 'auto-row', originalName: '旧名', name: '新名', ...extra })
    expect(id).toBe('auto-row')
    expect(fs.updateDoc).toHaveBeenCalledWith({ id: 'auto-row' }, expect.objectContaining({ name: '新名' }))
    expect(fs.deleteDoc).not.toHaveBeenCalled()
    expect(fs.txDelete).not.toHaveBeenCalled()
  })
})

describe('事業所の名前変更と重複フラグ', () => {
  it.each([
    ['同名が他にあれば立てる', [{ id: 'other', data: () => ({ name: '新名' }) }], true],
    ['同名が無ければ下ろす', [], false],
  ])('%s', async (_label, docs, expected) => {
    vi.resetAllMocks()
    fs.getDocs.mockResolvedValue({ docs })
    await run(useUpdateOffice, { id: 'auto-row', originalName: '旧名', name: '新名' })
    expect(fs.updateDoc.mock.calls[0]![1]).toHaveProperty('isDuplicate', expected)
  })
})

describe.each([
  ['書類種別', useUpdateDocumentType],
  ['ケアマネ', useUpdateCareManager],
] as const)('%sの同名拒否', (_label, useUpdate) => {
  it('自動採番IDの行を、別の行が使う名前には変えられない', async () => {
    vi.resetAllMocks()
    fs.getDocs.mockResolvedValue({ docs: [{ id: 'other', data: () => ({ name: '新名' }) }] })
    await expect(
      run(useUpdate, { id: 'auto-row', originalName: '旧名', name: '新名' }),
    ).rejects.toThrow('既に登録されています')
    expect(fs.updateDoc).not.toHaveBeenCalled()
  })
})
