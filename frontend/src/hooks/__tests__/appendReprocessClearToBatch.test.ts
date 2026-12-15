/**
 * appendReprocessClearToBatch 単体テスト (GOAL.md task 6-2, PR-C)
 *
 * distributionId保持doc(複製元・複製コピー)の再処理時、customerId/customerName/
 * customerConfirmed/careManagerがクリア対象から除外されることを検証する。
 * BE側(functions/src/ocr/confirmedFieldMerge.ts)の既存confirmed保護マージが
 * customerConfirmed:trueのまま機能する前提を崩さないための分岐。
 */

import { describe, it, expect, vi, beforeEach } from 'vitest'
import type { WriteBatch } from 'firebase/firestore'

const mockGetDoc = vi.fn()
const mockGetDocFromServer = vi.fn()
const mockDoc = vi.fn((...args: unknown[]) => ({ __ref: args }))
const mockBatchUpdate = vi.fn()

vi.mock('firebase/firestore', async () => {
  const actual = await vi.importActual('firebase/firestore')
  return {
    ...actual,
    doc: (...args: unknown[]) => mockDoc(...args),
    getDoc: (...args: unknown[]) => mockGetDoc(...args),
    // 親書類の読み取りは getDocFromServer(オフラインの古いキャッシュで通さない)。detail/main は getDoc
    getDocFromServer: (...args: unknown[]) => mockGetDocFromServer(...args),
  }
})

vi.mock('../../lib/firebase', () => ({
  db: { type: 'firestore' },
}))

import { appendReprocessClearToBatch } from '../useDocuments'

describe('appendReprocessClearToBatch', () => {
  const batch = { update: mockBatchUpdate } as unknown as WriteBatch

  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('distributionId保持docは customerId/customerName/customerConfirmed/careManager をクリア対象から除外し、true を返す', async () => {
    mockGetDocFromServer.mockResolvedValueOnce({ data: () => ({ distributionId: 'orig-doc-1' }) }) // 親doc
    mockGetDoc.mockResolvedValueOnce({ exists: () => false }) // detail/main
    const hasDistributionId = await appendReprocessClearToBatch(batch, 'doc-1')

    expect(hasDistributionId).toBe(true)
    const [, updatePayload] = mockBatchUpdate.mock.calls[0]!
    expect(updatePayload).not.toHaveProperty('customerId')
    expect(updatePayload).not.toHaveProperty('customerName')
    expect(updatePayload).not.toHaveProperty('careManager')
    expect(updatePayload).not.toHaveProperty('customerConfirmed')
    // 顧客系以外は通常どおりクリア対象に含む
    expect(updatePayload).toHaveProperty('officeId')
    expect(updatePayload.officeConfirmed).toBe(false)
    expect(updatePayload.status).toBe('pending')
  })

  it('distributionId未保持docは通常どおり全顧客フィールドをクリア対象に含め、false を返す', async () => {
    mockGetDocFromServer.mockResolvedValueOnce({ data: () => ({}) })
    mockGetDoc.mockResolvedValueOnce({ exists: () => false })
    const hasDistributionId = await appendReprocessClearToBatch(batch, 'doc-2')

    expect(hasDistributionId).toBe(false)
    const [, updatePayload] = mockBatchUpdate.mock.calls[0]!
    expect(updatePayload).toHaveProperty('customerId')
    expect(updatePayload).toHaveProperty('customerName')
    expect(updatePayload).toHaveProperty('careManager')
    expect(updatePayload.customerConfirmed).toBe(false)
  })

  it('distributionIdが空文字の場合は保持doc扱いしない(異常系)', async () => {
    mockGetDocFromServer.mockResolvedValueOnce({ data: () => ({ distributionId: '' }) })
    mockGetDoc.mockResolvedValueOnce({ exists: () => false })
    const hasDistributionId = await appendReprocessClearToBatch(batch, 'doc-3')

    expect(hasDistributionId).toBe(false)
  })

  it('detail/mainが存在する場合、detailクリアもbatchに積む', async () => {
    mockGetDocFromServer.mockResolvedValueOnce({ data: () => ({}) })
    mockGetDoc.mockResolvedValueOnce({ exists: () => true })
    await appendReprocessClearToBatch(batch, 'doc-4')

    expect(mockBatchUpdate).toHaveBeenCalledTimes(2)
  })

  it('detail/mainが不在の場合、detailクリアはbatchに積まない', async () => {
    mockGetDocFromServer.mockResolvedValueOnce({ data: () => ({}) })
    mockGetDoc.mockResolvedValueOnce({ exists: () => false })
    await appendReprocessClearToBatch(batch, 'doc-5')

    expect(mockBatchUpdate).toHaveBeenCalledTimes(1)
  })

  describe('分割元の書類はスキップする (④ 分割元も表示)', () => {
    it.each(['split'])('status=%s は何も書かず null(スキップ)を返す。配信IDなしの false とは区別される', async (status) => {
      mockGetDocFromServer.mockResolvedValueOnce({ data: () => ({ status, distributionId: 'orig-doc-1' }) })
      const result = await appendReprocessClearToBatch(batch, 'doc-skip')

      expect(result).toBeNull()
      expect(mockBatchUpdate).not.toHaveBeenCalled()
      // 親docの読み取りだけで detail/main には触れない
      expect(mockGetDocFromServer).toHaveBeenCalledTimes(1)
      expect(mockGetDoc).not.toHaveBeenCalled()
    })

    // pending/processing は止めない(processing のまま固着した書類の復旧にエラー画面・個別再処理が使われる)
    it.each(['processed', 'error', 'pending', 'processing'])('status=%s は従来どおりクリアを積む', async (status) => {
      mockGetDocFromServer.mockResolvedValueOnce({ data: () => ({ status }) })
      mockGetDoc.mockResolvedValueOnce({ exists: () => false })
      const result = await appendReprocessClearToBatch(batch, 'doc-ok')

      expect(result).toBe(false)
      expect(mockBatchUpdate).toHaveBeenCalledTimes(1)
    })
  })
})
