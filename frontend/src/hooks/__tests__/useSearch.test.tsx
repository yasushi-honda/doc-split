/**
 * useSearch テスト (かなめ様の相談①②: 完全一致優先)
 *
 * - 新契約(contract: 2)でリクエストする
 * - 「もっと見る」で先頭ページが消えたり重複したりしない(以前は2ページ目以降が蓄積と表示の両方に
 *   足され、1ページ目が消えて2ページ目が重複していた)
 * - matchMode / scanComplete は検索語ごとの1つの値(先頭ページのもの)として扱う
 * - ページ間で結果集合(resultSetId)が食い違ったら、サーバーのキャッシュを使わずに取り直す
 */

import { describe, it, expect, vi, beforeEach } from 'vitest'
import { renderHook, act, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { ReactNode } from 'react'

const mockCallFunction = vi.fn()
vi.mock('@/lib/callFunction', () => ({
  callFunction: (...args: unknown[]) => mockCallFunction(...args),
}))

import { useSearch } from '../useSearch'

function doc(id: string) {
  return { id, fileName: `${id}.pdf`, customerName: '', officeName: '事業所', documentType: '', fileDate: null, score: 1 }
}

function page(ids: string[], extra: Record<string, unknown> = {}) {
  return { documents: ids.map(doc), total: 4, hasMore: false, ...extra }
}

function createWrapper() {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: Infinity } },
  })
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  )
  return { wrapper, queryClient }
}

function requestOf(callIndex: number): Record<string, unknown> {
  return mockCallFunction.mock.calls[callIndex]![1] as Record<string, unknown>
}

describe('useSearch', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('新契約(contract: 2)・limit 20・offset 0 で検索する。2文字未満では検索しない', async () => {
    mockCallFunction.mockResolvedValue(page(['a']))
    const { wrapper } = createWrapper()
    const { result } = renderHook(() => useSearch(), { wrapper })

    act(() => result.current.search('北'))
    expect(mockCallFunction).not.toHaveBeenCalled()

    act(() => result.current.search('北名古屋クリニック'))
    await waitFor(() => expect(result.current.results).toHaveLength(1))
    expect(mockCallFunction).toHaveBeenCalledTimes(1)
    expect(requestOf(0)).toMatchObject({ query: '北名古屋クリニック', limit: 20, offset: 0, contract: 2 })
    expect(requestOf(0).noCache).toBeUndefined()
  })

  it('「もっと見る」で2ページ目を足すと、1ページ目を残したまま、順序どおり・重複なく並ぶ', async () => {
    mockCallFunction
      .mockResolvedValueOnce(page(['a', 'b'], { hasMore: true, matchMode: 'exact', scanComplete: true, resultSetId: 'S1' }))
      .mockResolvedValueOnce(page(['c', 'd'], { hasMore: false, matchMode: 'exact', scanComplete: true, resultSetId: 'S1' }))
    const { wrapper } = createWrapper()
    const { result } = renderHook(() => useSearch(), { wrapper })

    act(() => result.current.search('北名古屋クリニック'))
    await waitFor(() => expect(result.current.results.map((d) => d.id)).toEqual(['a', 'b']))
    expect(result.current.hasMore).toBe(true)

    act(() => result.current.loadMore())
    await waitFor(() => expect(result.current.results.map((d) => d.id)).toEqual(['a', 'b', 'c', 'd']))
    expect(result.current.hasMore).toBe(false)
    expect(requestOf(1)).toMatchObject({ offset: 20, contract: 2 })
  })

  it('matchMode / scanComplete は先頭ページの値を、検索語ごとに1つだけ返す', async () => {
    mockCallFunction.mockResolvedValue(page(['a'], { matchMode: 'fuzzy', scanComplete: false, resultSetId: 'S1' }))
    const { wrapper } = createWrapper()
    const { result } = renderHook(() => useSearch(), { wrapper })

    act(() => result.current.search('北名古屋クリニック'))
    await waitFor(() => expect(result.current.results).toHaveLength(1))

    expect(result.current.matchMode).toBe('fuzzy')
    expect(result.current.scanComplete).toBe(false)
  })

  it('旧サーバー(matchMode を返さない)でも壊れない: matchMode は undefined、scanComplete は完了扱い', async () => {
    mockCallFunction.mockResolvedValue(page(['a']))
    const { wrapper } = createWrapper()
    const { result } = renderHook(() => useSearch(), { wrapper })

    act(() => result.current.search('北名古屋クリニック'))
    await waitFor(() => expect(result.current.results).toHaveLength(1))

    expect(result.current.matchMode).toBeUndefined()
    expect(result.current.scanComplete).toBe(true)
  })

  it('ページ間で resultSetId が食い違ったら、キャッシュを使わず(noCache)全ページを取り直し、一致したら表示する', async () => {
    mockCallFunction
      // 1ページ目(古い結果集合 S1)
      .mockResolvedValueOnce(page(['a', 'b'], { hasMore: true, matchMode: 'exact', resultSetId: 'S1' }))
      // 2ページ目は別時点の結果集合 S2 (食い違い)
      .mockResolvedValueOnce(page(['x', 'y'], { hasMore: false, matchMode: 'exact', resultSetId: 'S2' }))
      // 取り直し(noCache): 先頭ページ・2ページ目とも新しい S2
      .mockResolvedValueOnce(page(['n', 'a'], { hasMore: true, matchMode: 'exact', resultSetId: 'S2' }))
      .mockResolvedValueOnce(page(['x', 'y'], { hasMore: false, matchMode: 'exact', resultSetId: 'S2' }))
    const { wrapper } = createWrapper()
    const { result } = renderHook(() => useSearch(), { wrapper })

    act(() => result.current.search('北名古屋クリニック'))
    await waitFor(() => expect(result.current.results).toHaveLength(2))
    act(() => result.current.loadMore())

    await waitFor(() => expect(mockCallFunction).toHaveBeenCalledTimes(4))
    await waitFor(() => expect(result.current.results.map((d) => d.id)).toEqual(['n', 'a', 'x', 'y']))
    expect(requestOf(2).noCache).toBe(true)
    expect(requestOf(3).noCache).toBe(true)
  })

  it('取り直しても食い違う場合は無限に繰り返さない(1検索につき1回まで)', async () => {
    let n = 0
    mockCallFunction.mockImplementation(async () => {
      n += 1
      // 呼び出しごとに別の結果集合を返し続ける
      return page(['a'], { hasMore: n % 2 === 1, matchMode: 'exact', resultSetId: `S${n}` })
    })
    const { wrapper } = createWrapper()
    const { result } = renderHook(() => useSearch(), { wrapper })

    act(() => result.current.search('北名古屋クリニック'))
    await waitFor(() => expect(result.current.results).toHaveLength(1))
    act(() => result.current.loadMore())

    await waitFor(() => expect(mockCallFunction.mock.calls.length).toBeGreaterThanOrEqual(4))
    // 十分待っても、取り直しは1回(先頭+2ページ目の2リクエスト)だけ
    await new Promise((r) => setTimeout(r, 200))
    expect(mockCallFunction.mock.calls.length).toBeLessThanOrEqual(4)
  })

  it('取り直しても食い違ったままなら、先頭ページと同じ結果集合のページだけを表示する(混在表示を出さない)', async () => {
    let n = 0
    mockCallFunction.mockImplementation(async () => {
      n += 1
      return page([`d${n}`], { hasMore: n % 2 === 1, matchMode: 'exact', resultSetId: `S${n}` })
    })
    const { wrapper } = createWrapper()
    const { result } = renderHook(() => useSearch(), { wrapper })

    act(() => result.current.search('北名古屋クリニック'))
    await waitFor(() => expect(result.current.results).toHaveLength(1))
    act(() => result.current.loadMore())
    await waitFor(() => expect(mockCallFunction.mock.calls.length).toBeGreaterThanOrEqual(4))
    await new Promise((r) => setTimeout(r, 200))

    // 先頭ページ(1件)のみ。食い違った2ページ目は混ぜない
    expect(result.current.results).toHaveLength(1)
  })

  it('検索語を変えると、先頭から検索し直す(前の結果を引きずらない)', async () => {
    mockCallFunction
      .mockResolvedValueOnce(page(['a'], { matchMode: 'exact', resultSetId: 'S1' }))
      .mockResolvedValueOnce(page(['z'], { matchMode: 'exact', resultSetId: 'S9' }))
    const { wrapper } = createWrapper()
    const { result } = renderHook(() => useSearch(), { wrapper })

    act(() => result.current.search('北名古屋クリニック'))
    await waitFor(() => expect(result.current.results.map((d) => d.id)).toEqual(['a']))

    act(() => result.current.search('正翔会クリニック'))
    await waitFor(() => expect(result.current.results.map((d) => d.id)).toEqual(['z']))
    expect(requestOf(1)).toMatchObject({ query: '正翔会クリニック', offset: 0 })
  })
})
