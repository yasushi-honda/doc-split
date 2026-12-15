/**
 * useReprocessError (requestReprocess) 単体テスト
 *
 * code-review high指摘(CONFIRMED): 複数顧客FAX複製機能により同一fileIdを複数documentが
 * 共有しうるようになったため、fileId単独の`where('fileId','==',fileId).limit(1)`検索は
 * 兄弟docのどれかを誤って再処理・クリア対象にしてしまう恐れがあった。error記録に
 * documentIdが記録されている場合はそれを最優先で使い、fileId検索は旧error記録
 * (documentId未記録)へのフォールバックとしてのみ使う設計に修正した。本テストはその
 * 分岐を直接検証する。
 */

import { describe, it, expect, vi, beforeEach } from 'vitest'
import { renderHook, act } from '@testing-library/react'

const mockGetDoc = vi.fn()
const mockGetDocs = vi.fn()
const mockDoc = vi.fn((...args: unknown[]) => ({ __ref: args }))
const mockCollection = vi.fn().mockReturnValue({ id: 'col-ref' })
const mockQuery = vi.fn().mockReturnValue({ id: 'query-ref' })
const mockWhere = vi.fn()
const mockLimit = vi.fn()
const mockBatchUpdate = vi.fn()
const mockBatchCommit = vi.fn().mockResolvedValue(undefined)
const mockWriteBatch = vi.fn().mockReturnValue({ update: mockBatchUpdate, commit: mockBatchCommit })

vi.mock('firebase/firestore', async () => {
  const actual = await vi.importActual('firebase/firestore')
  return {
    ...actual,
    doc: (...args: unknown[]) => mockDoc(...args),
    collection: (...args: unknown[]) => mockCollection(...args),
    query: (...args: unknown[]) => mockQuery(...args),
    where: (...args: unknown[]) => mockWhere(...args),
    limit: (...args: unknown[]) => mockLimit(...args),
    getDoc: (...args: unknown[]) => mockGetDoc(...args),
    getDocs: (...args: unknown[]) => mockGetDocs(...args),
    writeBatch: (...args: unknown[]) => mockWriteBatch(...args),
  }
})

vi.mock('../../lib/firebase', () => ({
  db: { type: 'firestore' },
}))

const mockToastError = vi.fn()
vi.mock('sonner', () => ({ toast: { error: (...args: unknown[]) => mockToastError(...args), success: vi.fn() } }))

const mockAppendReprocessClearToBatch = vi.fn().mockResolvedValue(false)
const mockInvalidateDocumentAndGroupQueries = vi.fn()
const mockUpdateDocumentInListCache = vi.fn()
const mockMarkDocumentsInfiniteStale = vi.fn()
vi.mock('../useDocuments', () => ({
  appendReprocessClearToBatch: (...args: unknown[]) => mockAppendReprocessClearToBatch(...args),
  invalidateDocumentAndGroupQueries: (...args: unknown[]) => mockInvalidateDocumentAndGroupQueries(...args),
  updateDocumentInListCache: (...args: unknown[]) => mockUpdateDocumentInListCache(...args),
  markDocumentsInfiniteStale: (...args: unknown[]) => mockMarkDocumentsInfiniteStale(...args),
}))

const mockInvalidateQueries = vi.fn()
vi.mock('@tanstack/react-query', () => ({
  useQueryClient: () => ({ invalidateQueries: mockInvalidateQueries }),
  // 実際のreact-queryと同様、mutationFn成功後にonSuccessを呼ぶ(2026-08-06: onSuccessでの
  // グループキャッシュinvalidate漏れ(useErrors.ts)を検証するため、旧実装のonSuccessバイパス
  // を修正)
  useMutation: (opts: {
    mutationFn: (params: unknown) => Promise<unknown>
    onSuccess?: (data: unknown) => void
  }) => ({
    mutateAsync: async (params: unknown) => {
      const result = await opts.mutationFn(params)
      opts.onSuccess?.(result)
      return result
    },
  }),
}))

import { useReprocessError } from '../useErrors'

describe('useReprocessError / requestReprocess', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockWriteBatch.mockReturnValue({ update: mockBatchUpdate, commit: mockBatchCommit })
  })

  it('documentIdが渡された場合、fileId検索を行わずdocumentIdを直接使う(複製配信の兄弟doc誤操作防止)', async () => {
    mockGetDoc.mockResolvedValue({ exists: () => true })
    const { result } = renderHook(() => useReprocessError())

    const response = await act(async () =>
      result.current.mutateAsync({ errorId: 'err-1', fileId: 'shared-file-1', documentId: 'the-actual-doc' })
    )

    expect(mockGetDoc).toHaveBeenCalledTimes(1)
    expect(mockGetDocs).not.toHaveBeenCalled()
    expect(mockAppendReprocessClearToBatch).toHaveBeenCalledWith(expect.anything(), 'the-actual-doc')
    expect(response).toEqual({ documentId: 'the-actual-doc', hasDistributionId: false })
  })

  it('documentId未指定(旧error記録)の場合のみ、fileIdでの検索にフォールバックする', async () => {
    mockGetDocs.mockResolvedValue({ docs: [{ id: 'fallback-doc' }] })
    const { result } = renderHook(() => useReprocessError())

    const response = await act(async () =>
      result.current.mutateAsync({ errorId: 'err-2', fileId: 'legacy-file-1' })
    )

    expect(mockGetDocs).toHaveBeenCalledTimes(1)
    expect(mockGetDoc).not.toHaveBeenCalled()
    expect(mockAppendReprocessClearToBatch).toHaveBeenCalledWith(expect.anything(), 'fallback-doc')
    expect(response).toEqual({ documentId: 'fallback-doc', hasDistributionId: false })
  })

  it('documentIdが渡されたがdocが存在しない場合、クリア対象なしでerror status更新のみ行う(クラッシュしない)', async () => {
    mockGetDoc.mockResolvedValue({ exists: () => false })
    const { result } = renderHook(() => useReprocessError())

    const response = await act(async () =>
      result.current.mutateAsync({ errorId: 'err-3', fileId: 'shared-file-1', documentId: 'deleted-doc' })
    )

    expect(mockAppendReprocessClearToBatch).not.toHaveBeenCalled()
    expect(mockBatchCommit).toHaveBeenCalledTimes(1)
    expect(response).toEqual({ documentId: null, hasDistributionId: false })
  })

  it('対象書類が再処理できない状態(分割元・処理中)でスキップされた場合、エラー記録の更新もコミットせず、キャッシュもいじらず、利用者に通知する', async () => {
    mockGetDoc.mockResolvedValue({ exists: () => true })
    mockAppendReprocessClearToBatch.mockResolvedValueOnce(null)
    const { result } = renderHook(() => useReprocessError())

    const response = await act(async () =>
      result.current.mutateAsync({ errorId: 'err-skip', fileId: 'f', documentId: 'split-doc' })
    )

    expect(mockBatchCommit).not.toHaveBeenCalled()
    expect(response).toEqual({ documentId: null, hasDistributionId: false, skipped: true })
    expect(mockUpdateDocumentInListCache).not.toHaveBeenCalled()
    expect(mockInvalidateDocumentAndGroupQueries).not.toHaveBeenCalled()
    expect(mockToastError).toHaveBeenCalledTimes(1)
  })

  describe('グループ表示キャッシュのinvalidate (2026-08-06: useDocumentEdit/useReprocessDocumentと同型の漏れを解消)', () => {
    it('documentIdが取得できた場合、document本体・グループ表示キャッシュ(documentGroups/groupDocuments/groupStats)もinvalidateされる', async () => {
      mockGetDoc.mockResolvedValue({ exists: () => true })
      const { result } = renderHook(() => useReprocessError())

      await act(async () =>
        result.current.mutateAsync({ errorId: 'err-1', fileId: 'shared-file-1', documentId: 'the-actual-doc' })
      )

      expect(mockInvalidateDocumentAndGroupQueries).toHaveBeenCalledWith(expect.anything(), 'the-actual-doc')
      expect(mockInvalidateQueries).toHaveBeenCalledWith({ queryKey: ['documentDetail', 'the-actual-doc'] })
    })

    // 2026-09-08 Firestore読み取り過大バグ修正: invalidateDocumentAndGroupQueriesの
    // documentsInfinite部分がrefetchType:'none'(即時再取得しない)になったため、
    // 一覧の表示更新は本来updateDocumentInListCacheのパッチが担う必要がある
    // (以前はこの呼び出し自体が漏れており、再処理後に一覧が古いステータスのまま
    // 止まっていたバグの回帰テスト)。
    it('documentIdが取得できた場合、一覧キャッシュもstatus:pendingへパッチする(パッチ漏れの回帰テスト)', async () => {
      mockGetDoc.mockResolvedValue({ exists: () => true })
      mockAppendReprocessClearToBatch.mockResolvedValueOnce(false)
      const { result } = renderHook(() => useReprocessError())

      await act(async () =>
        result.current.mutateAsync({ errorId: 'err-1', fileId: 'shared-file-1', documentId: 'the-actual-doc' })
      )

      expect(mockUpdateDocumentInListCache).toHaveBeenCalledWith(
        expect.anything(),
        'the-actual-doc',
        expect.objectContaining({ status: 'pending', customerName: '', customerConfirmed: false })
      )
    })

    it('distributionId保持docの場合、一覧キャッシュパッチはcustomerName/customerConfirmedをクリアしない', async () => {
      mockGetDoc.mockResolvedValue({ exists: () => true })
      mockAppendReprocessClearToBatch.mockResolvedValueOnce(true)
      const { result } = renderHook(() => useReprocessError())

      await act(async () =>
        result.current.mutateAsync({ errorId: 'err-1', fileId: 'shared-file-1', documentId: 'dist-doc' })
      )

      const patch = mockUpdateDocumentInListCache.mock.calls[0]![2]
      expect(patch).not.toHaveProperty('customerName')
      expect(patch).not.toHaveProperty('customerConfirmed')
      expect(patch.status).toBe('pending')
    })

    it('documentIdが取得できない場合(doc削除済み等)、グループキャッシュのinvalidateもパッチも呼ばれない(documentsInfiniteのstaleマークのみ)', async () => {
      mockGetDoc.mockResolvedValue({ exists: () => false })
      const { result } = renderHook(() => useReprocessError())

      await act(async () =>
        result.current.mutateAsync({ errorId: 'err-3', fileId: 'shared-file-1', documentId: 'deleted-doc' })
      )

      expect(mockInvalidateDocumentAndGroupQueries).not.toHaveBeenCalled()
      expect(mockUpdateDocumentInListCache).not.toHaveBeenCalled()
      expect(mockMarkDocumentsInfiniteStale).toHaveBeenCalledWith(expect.anything())
    })
  })
})
