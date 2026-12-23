/**
 * useDocumentEdit 単体テスト
 *
 * TDD: #171 顧客手動選択時にcareManagerが自動補完されない
 * - EditableFieldsにcareManagerが含まれること
 * - saveChangesでcareManagerが更新データに含まれること
 * - careManager変更が監査ログに記録されること
 * - ロールバック時にcareManagerが復元されること
 */

import { describe, it, expect, vi, beforeEach } from 'vitest'
import { renderHook, act } from '@testing-library/react'
import { Timestamp } from 'firebase/firestore'
import type { Document } from '../../../../shared/types'

// Firebase mocks
const mockUpdateDoc = vi.fn().mockResolvedValue(undefined)
const mockAddDoc = vi.fn().mockResolvedValue({ id: 'log-001' })
const mockDoc = vi.fn().mockReturnValue({ id: 'doc-ref' })
const mockCollection = vi.fn().mockReturnValue({ id: 'col-ref' })

vi.mock('firebase/firestore', async () => {
  const actual = await vi.importActual('firebase/firestore')
  return {
    ...actual,
    doc: (...args: unknown[]) => mockDoc(...args),
    collection: (...args: unknown[]) => mockCollection(...args),
    updateDoc: (...args: unknown[]) => mockUpdateDoc(...args),
    addDoc: (...args: unknown[]) => mockAddDoc(...args),
    serverTimestamp: () => 'SERVER_TIMESTAMP',
  }
})

vi.mock('../../lib/firebase', () => ({
  db: { type: 'firestore' },
  auth: {
    currentUser: {
      uid: 'user-001',
      email: 'test@example.com',
    },
  },
}))

const mockInvalidateQueries = vi.fn()
vi.mock('@tanstack/react-query', () => ({
  useQueryClient: () => ({
    invalidateQueries: mockInvalidateQueries,
    // 2026-09-08追記: invalidateDocumentAndGroupQueriesが呼ぶ
    // markDocumentsInfiniteVariantsDirty(getQueryCache().findAll(...)を使う)向けの
    // 最小スタブ(実装は実物を使うため、getQueryCache欠如でTypeErrorになるのを防ぐ)
    getQueryCache: () => ({ findAll: () => [] }),
  }),
}))

vi.mock('../useDocuments', async (importOriginal) => {
  // invalidateDocumentAndGroupQueriesは実装をそのまま使う(モックでinvalidate対象キーの
  // リストを重複定義すると、実装変更時にテストと実装が非同期にドリフトするため)。
  // updateDocumentInListCacheのみ従来通りモック化する。
  const actual = await importOriginal<typeof import('../useDocuments')>()
  return {
    ...actual,
    updateDocumentInListCache: vi.fn(),
  }
})

const mockFetchCustomers = vi.fn(async () => [] as unknown[])
vi.mock('../useMasters', () => ({
  fetchCustomers: () => mockFetchCustomers(),
}))

import { useDocumentEdit } from '../useDocumentEdit'

const makeDocument = (overrides: Partial<Document> = {}): Document => ({
  id: 'doc-001',
  processedAt: Timestamp.now(),
  fileId: 'file-001',
  fileName: 'test.pdf',
  mimeType: 'application/pdf',
  ocrResult: '',
  documentType: '請求書',
  documentTypeConfirmed: true, // 既定は確定済み扱い（Issue #526で新設。未確定挙動は専用テストで明示override）
  customerName: '田村 勝義',
  officeName: 'テスト事業所',
  fileUrl: 'gs://bucket/test.pdf',
  fileDate: Timestamp.now(),
  isDuplicateCustomer: false,
  totalPages: 1,
  targetPageNumber: 1,
  status: 'processed',
  careManager: undefined,
  careManagerKey: '',
  ...overrides,
})

describe('useDocumentEdit - careManager自動補完', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  describe('editedFieldsにcareManagerが含まれる', () => {
    it('startEditingでcareManagerの初期値がセットされる', () => {
      const doc = makeDocument({ careManager: '長谷川 由紀' })
      const { result } = renderHook(() => useDocumentEdit(doc))

      act(() => result.current.startEditing())

      expect(result.current.editedFields.careManager).toBe('長谷川 由紀')
    })

    it('careManagerが未設定の場合は空文字がセットされる', () => {
      const doc = makeDocument({ careManager: undefined })
      const { result } = renderHook(() => useDocumentEdit(doc))

      act(() => result.current.startEditing())

      expect(result.current.editedFields.careManager).toBe('')
    })

    it('updateFieldでcareManagerを更新できる', () => {
      const doc = makeDocument()
      const { result } = renderHook(() => useDocumentEdit(doc))

      act(() => result.current.startEditing())
      act(() => result.current.updateField('careManager', '長谷川 由紀'))

      expect(result.current.editedFields.careManager).toBe('長谷川 由紀')
    })
  })

  describe('saveChangesでcareManagerが保存される', () => {
    it('careManagerが変更された場合、Firestoreに保存される', async () => {
      const doc = makeDocument({ careManager: undefined })
      const { result } = renderHook(() => useDocumentEdit(doc))

      act(() => result.current.startEditing())
      act(() => result.current.updateField('careManager', '長谷川 由紀'))

      let success: boolean = false
      await act(async () => {
        success = await result.current.saveChanges()
      })

      expect(success).toBe(true)
      // updateDocの第2引数に careManager が含まれている
      const updateData = mockUpdateDoc.mock.calls[0]?.[1] as Record<string, unknown>
      expect(updateData.careManager).toBe('長谷川 由紀')
      expect(updateData.careManagerKey).toBe('長谷川 由紀')
    })

    it('careManager変更が監査ログに記録される', async () => {
      const doc = makeDocument({ careManager: undefined })
      const { result } = renderHook(() => useDocumentEdit(doc))

      act(() => result.current.startEditing())
      act(() => result.current.updateField('careManager', '長谷川 由紀'))

      await act(async () => {
        await result.current.saveChanges()
      })

      // addDocが careManager の変更ログを含んでいる
      const logCalls = mockAddDoc.mock.calls
      const careManagerLog = logCalls.find(
        (call: unknown[]) => (call[1] as Record<string, unknown>)?.fieldName === 'careManager'
      ) as unknown[] | undefined
      expect(careManagerLog).toBeDefined()
      expect((careManagerLog![1] as Record<string, unknown>).oldValue).toBeNull()
      expect((careManagerLog![1] as Record<string, unknown>).newValue).toBe('長谷川 由紀')
    })

    it('careManagerが変更されていない場合は保存に含まれない', async () => {
      const doc = makeDocument({ careManager: '板垣 亜紀子' })
      const { result } = renderHook(() => useDocumentEdit(doc))

      act(() => result.current.startEditing())
      // careManagerは変更しない、他のフィールドを変更
      act(() => result.current.updateField('documentType', '実績'))

      await act(async () => {
        await result.current.saveChanges()
      })

      const updateData = mockUpdateDoc.mock.calls[0]?.[1] as Record<string, unknown>
      expect(updateData.careManager).toBeUndefined()
    })

    // AC5 強化（Codex 指摘 R1 対応）: マスタ外既存値の保持
    // caremanagers マスタに登録されていない既存値（例: 過去取り込み時の手書きデータ）
    // が入っている書類で、他項目だけ編集して保存したときに、careManager の値が
    // 空クリアされたり書き換えられたりしないことを保証する。
    // 注: 実装上、careManagerKey は editedFields 経由で再書き込みされるが
    // 元値と同じ値が書かれるため値は不変（実害なし）。
    it('マスタ外既存値の書類で書類日付のみ編集 → careManager 値が保持される', async () => {
      const doc = makeDocument({
        careManager: 'マスタ未登録CM太郎',
        careManagerKey: 'マスタ未登録CM太郎',
        fileDate: Timestamp.fromDate(new Date('2026-01-01')),
      })
      const { result } = renderHook(() => useDocumentEdit(doc))

      act(() => result.current.startEditing())
      // 書類日付のみ変更、careManager は触らない
      act(() => result.current.updateField('fileDate', new Date('2026-02-15')))

      await act(async () => {
        await result.current.saveChanges()
      })

      const updateData = mockUpdateDoc.mock.calls[0]?.[1] as Record<string, unknown>
      expect(updateData.fileDate).toBeInstanceOf(Date)
      // careManager フィールド自体は updateData に含まれない（変更されていないため）
      expect('careManager' in updateData).toBe(false)
      // careManagerKey は再書き込みされるが値は元と同じ（実害なし）
      expect(updateData.careManagerKey).toBe('マスタ未登録CM太郎')
    })

    // AC6 補強: 既存 careManager から明示的に空に変更したケース
    // 「担当ケアマネを削除する」操作（例: マスタ外値を消去したい）の境界値。
    // editLogs には oldValue=元値, newValue=null が記録される。
    it('既存 careManager を空文字に変更 → updateData/editLogs に正しく反映される', async () => {
      const doc = makeDocument({ careManager: '板垣 亜紀子' })
      const { result } = renderHook(() => useDocumentEdit(doc))

      act(() => result.current.startEditing())
      act(() => result.current.updateField('careManager', ''))

      await act(async () => {
        await result.current.saveChanges()
      })

      const updateData = mockUpdateDoc.mock.calls[0]?.[1] as Record<string, unknown>
      expect(updateData.careManager).toBe('')
      expect(updateData.careManagerKey).toBe('')

      const careManagerLog = mockAddDoc.mock.calls.find(
        (call: unknown[]) => (call[1] as Record<string, unknown>)?.fieldName === 'careManager'
      ) as unknown[] | undefined
      expect(careManagerLog).toBeDefined()
      expect((careManagerLog![1] as Record<string, unknown>).oldValue).toBe('板垣 亜紀子')
      expect((careManagerLog![1] as Record<string, unknown>).newValue).toBeNull()
    })
  })

  describe('グループ表示キャッシュのinvalidate (Issue #793: 編集後にCM別・利用者別グループ表示から消える)', () => {
    it('careManager変更を保存すると、documentGroups/groupDocuments/groupStatsもinvalidateされる', async () => {
      const doc = makeDocument({ careManager: '板垣 亜紀子' })
      const { result } = renderHook(() => useDocumentEdit(doc))

      act(() => result.current.startEditing())
      act(() => result.current.updateField('careManager', '長谷川 由紀'))

      await act(async () => {
        await result.current.saveChanges()
      })

      const invalidatedKeys = mockInvalidateQueries.mock.calls.map(
        (call) => (call[0] as { queryKey: unknown[] }).queryKey[0]
      )
      expect(invalidatedKeys).toContain('documentGroups')
      expect(invalidatedKeys).toContain('groupDocuments')
      expect(invalidatedKeys).toContain('groupStats')
    })

    it('customerName変更を保存すると、documentGroups/groupDocuments/groupStatsもinvalidateされる', async () => {
      const doc = makeDocument({ customerName: '田村 勝義' })
      const { result } = renderHook(() => useDocumentEdit(doc))

      act(() => result.current.startEditing())
      act(() => result.current.updateField('customerName', '鈴木 花子'))

      await act(async () => {
        await result.current.saveChanges()
      })

      const invalidatedKeys = mockInvalidateQueries.mock.calls.map(
        (call) => (call[0] as { queryKey: unknown[] }).queryKey[0]
      )
      expect(invalidatedKeys).toContain('documentGroups')
      expect(invalidatedKeys).toContain('groupDocuments')
      expect(invalidatedKeys).toContain('groupStats')
    })
  })

  describe('ロールバック', () => {
    it('Firestore書き込み失敗時にcareManagerがロールバックされる', async () => {
      mockUpdateDoc.mockRejectedValueOnce(new Error('write failed'))
      const doc = makeDocument({ careManager: '板垣 亜紀子', careManagerKey: '板垣亜紀子' })
      const { result } = renderHook(() => useDocumentEdit(doc))

      act(() => result.current.startEditing())
      act(() => result.current.updateField('careManager', '長谷川 由紀'))

      await act(async () => {
        await result.current.saveChanges()
      })

      // updateDocumentInListCacheが2回呼ばれる（楽観的更新 + ロールバック）
      const { updateDocumentInListCache } = await import('../useDocuments')
      const calls = vi.mocked(updateDocumentInListCache).mock.calls
      expect(calls.length).toBe(2)
      // 2回目（ロールバック）でcareManagerが元の値に復元
      const rollbackData = calls[1]?.[2] as Record<string, unknown>
      expect(rollbackData.careManager).toBe('板垣 亜紀子')
      expect(rollbackData.careManagerKey).toBe('板垣亜紀子')
    })
  })
})

// ============================================
// 確定フラグ更新（Issue #396）
// ============================================
// 編集モーダルで顧客名・事業所名を選択して保存したとき、確定フラグ
// (customerConfirmed/officeConfirmed/needsManualCustomerSelection) を
// 適切に更新することを検証する。
//
// Acceptance Criteria（PR #397 で定義）:
// - AC1:   有効な顧客名選択 → customerConfirmed=true & needsManualCustomerSelection=false
// - AC2:   有効な事業所名選択 → officeConfirmed=true + officeConfirmedBy=uid + officeConfirmedAt
// - AC3:   invalid sentinel 選択 → 確定フラグを書き込まない
// - AC3.5: 既存 confirmed=true を invalid 値で false に上書きしない（regression 防止）
// - AC4:   既に両方 confirmed=true & 変更なし保存 → updateDoc/cache 更新/監査ログ全て呼ばれない
// - AC5:   confirmed=false の有効ドキュメント、変更なし保存 → 確定フラグのみ書き込み
// - AC5.5: optimisticData にも確定フラグを反映
// - AC6/7: dev 環境ホーム画面/編集モーダルの目視確認（テスト対象外、PR Test plan 参照）
// - AC8:   Firestore 書き込み失敗時、optimistic で立てた確定フラグをロールバック
// - AC9:   invalid 値・downgrade attempt の挙動 pin（review-pr 指摘 T2/T3/T4 対応）
// - AC10:  rollback 対称性 — optimistic で書き込んだ全 key が rollback で復元される（drift 防止）

describe('useDocumentEdit - 確定フラグ更新 (#396)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  describe('AC1: 有効な顧客名選択時は customerConfirmed=true を書き込む', () => {
    it('customerName を有効値に変更 → customerConfirmed=true & needsManualCustomerSelection=false', async () => {
      const doc = makeDocument({
        customerName: '未判定',
        customerConfirmed: false,
        needsManualCustomerSelection: true,
      })
      const { result } = renderHook(() => useDocumentEdit(doc))

      act(() => result.current.startEditing())
      act(() => result.current.updateField('customerName', '河野 文江'))

      await act(async () => {
        await result.current.saveChanges()
      })

      const updateData = mockUpdateDoc.mock.calls[0]?.[1] as Record<string, unknown>
      expect(updateData.customerConfirmed).toBe(true)
      expect(updateData.needsManualCustomerSelection).toBe(false)
    })
  })

  describe('AC2: 有効な事業所名選択時は officeConfirmed=true + By/At を書き込む', () => {
    it('officeName を有効値に変更 → officeConfirmed=true & officeConfirmedBy=uid & officeConfirmedAt=serverTimestamp', async () => {
      const doc = makeDocument({
        officeName: '未判定',
        officeConfirmed: false,
      })
      const { result } = renderHook(() => useDocumentEdit(doc))

      act(() => result.current.startEditing())
      act(() => result.current.updateField('officeName', 'ケアサポートきらり'))

      await act(async () => {
        await result.current.saveChanges()
      })

      const updateData = mockUpdateDoc.mock.calls[0]?.[1] as Record<string, unknown>
      expect(updateData.officeConfirmed).toBe(true)
      expect(updateData.officeConfirmedBy).toBe('user-001')
      expect(updateData.officeConfirmedAt).toBe('SERVER_TIMESTAMP')
    })
  })

  describe('AC3: invalid 値選択時はフラグを書き込まない', () => {
    it.each([
      ['空文字', ''],
      ['未判定', '未判定'],
      ['不明顧客', '不明顧客'],
    ])('customerName を "%s" に変更 → customerConfirmed が updateData に含まれない', async (_label, invalidValue) => {
      const doc = makeDocument({
        customerName: '田村 勝義',
        customerConfirmed: false,
      })
      const { result } = renderHook(() => useDocumentEdit(doc))

      act(() => result.current.startEditing())
      act(() => result.current.updateField('customerName', invalidValue))

      await act(async () => {
        await result.current.saveChanges()
      })

      const updateData = mockUpdateDoc.mock.calls[0]?.[1] as Record<string, unknown>
      expect(updateData.customerConfirmed).toBeUndefined()
      expect(updateData.needsManualCustomerSelection).toBeUndefined()
    })

    it.each([
      ['空文字', ''],
      ['未判定', '未判定'],
      ['不明事業所', '不明事業所'],
    ])('officeName を "%s" に変更 → officeConfirmed が updateData に含まれない', async (_label, invalidValue) => {
      const doc = makeDocument({
        officeName: 'テスト事業所',
        officeConfirmed: false,
      })
      const { result } = renderHook(() => useDocumentEdit(doc))

      act(() => result.current.startEditing())
      act(() => result.current.updateField('officeName', invalidValue))

      await act(async () => {
        await result.current.saveChanges()
      })

      const updateData = mockUpdateDoc.mock.calls[0]?.[1] as Record<string, unknown>
      expect(updateData.officeConfirmed).toBeUndefined()
      expect(updateData.officeConfirmedBy).toBeUndefined()
      expect(updateData.officeConfirmedAt).toBeUndefined()
    })
  })

  describe('AC3.5: 既存 confirmed=true を invalid 値で false に戻さない', () => {
    it('customerConfirmed=true のドキュメントで invalid 値選択 → customerConfirmed が updateData に含まれない', async () => {
      const doc = makeDocument({
        customerName: '田村 勝義',
        customerConfirmed: true,
      })
      const { result } = renderHook(() => useDocumentEdit(doc))

      act(() => result.current.startEditing())
      act(() => result.current.updateField('customerName', '未判定'))

      await act(async () => {
        await result.current.saveChanges()
      })

      const updateData = mockUpdateDoc.mock.calls[0]?.[1] as Record<string, unknown>
      // customerConfirmed が updateData に含まれない（false に上書きされない）
      expect('customerConfirmed' in updateData).toBe(false)
    })

    it('officeConfirmed=true のドキュメントで invalid 値選択 → officeConfirmed/By/At が updateData に含まれない', async () => {
      const doc = makeDocument({
        officeName: 'テスト事業所',
        officeConfirmed: true,
        officeConfirmedBy: 'previous-user',
      })
      const { result } = renderHook(() => useDocumentEdit(doc))

      act(() => result.current.startEditing())
      act(() => result.current.updateField('officeName', '未判定'))

      await act(async () => {
        await result.current.saveChanges()
      })

      const updateData = mockUpdateDoc.mock.calls[0]?.[1] as Record<string, unknown>
      expect('officeConfirmed' in updateData).toBe(false)
      expect('officeConfirmedBy' in updateData).toBe(false)
      expect('officeConfirmedAt' in updateData).toBe(false)
    })
  })

  describe('AC4: 既に両方 confirmed=true で変更なし保存 → updateDoc 呼ばない', () => {
    it('両方 confirmed=true、編集モードを開いて何も変更せず保存 → updateDoc/cache/監査ログ全て呼ばれない', async () => {
      const doc = makeDocument({
        customerName: '田村 勝義',
        customerConfirmed: true,
        officeName: 'テスト事業所',
        officeConfirmed: true,
      })
      const { result } = renderHook(() => useDocumentEdit(doc))

      act(() => result.current.startEditing())

      await act(async () => {
        await result.current.saveChanges()
      })

      // early-return が cache 更新前に走っていることを保証（AC4 強化、review-pr T1）
      expect(mockUpdateDoc).not.toHaveBeenCalled()
      expect(mockAddDoc).not.toHaveBeenCalled()
      const { updateDocumentInListCache } = await import('../useDocuments')
      expect(updateDocumentInListCache).not.toHaveBeenCalled()
    })
  })

  describe('AC5: customerConfirmed=false で変更なし保存（現在値が有効）→ confirmed のみ書き込み', () => {
    it('既存 needsManualCustomerSelection=true のドキュメント、変更なし保存 → customerConfirmed=true & needsManualCustomerSelection=false', async () => {
      const doc = makeDocument({
        customerName: '田村 勝義',
        customerConfirmed: false,
        needsManualCustomerSelection: true,  // 既存値あり → 同期更新対象
        officeName: 'テスト事業所',
        officeConfirmed: true,
      })
      const { result } = renderHook(() => useDocumentEdit(doc))

      act(() => result.current.startEditing())

      await act(async () => {
        await result.current.saveChanges()
      })

      expect(mockUpdateDoc).toHaveBeenCalledTimes(1)
      const updateData = mockUpdateDoc.mock.calls[0]?.[1] as Record<string, unknown>
      expect(updateData.customerConfirmed).toBe(true)
      expect(updateData.needsManualCustomerSelection).toBe(false)
      expect('officeConfirmed' in updateData).toBe(false)
      // #398: 確定フラグ変更は editLogs に記録される（customerConfirmed + needsManualCustomerSelection の2件）
      expect(mockAddDoc).toHaveBeenCalledTimes(2)
    })

    it('needsManualCustomerSelection=undefined のドキュメント、変更なし保存 → customerConfirmed=true のみ書き込み（needsManualCustomerSelection は新規作成しない）', async () => {
      const doc = makeDocument({
        customerName: '田村 勝義',
        customerConfirmed: false,
        // needsManualCustomerSelection: undefined（明示しない）
        officeName: 'テスト事業所',
        officeConfirmed: true,
      })
      const { result } = renderHook(() => useDocumentEdit(doc))

      act(() => result.current.startEditing())

      await act(async () => {
        await result.current.saveChanges()
      })

      expect(mockUpdateDoc).toHaveBeenCalledTimes(1)
      const updateData = mockUpdateDoc.mock.calls[0]?.[1] as Record<string, unknown>
      expect(updateData.customerConfirmed).toBe(true)
      // 新規フィールドを生成しない（不要な書き込みを避ける）
      expect('needsManualCustomerSelection' in updateData).toBe(false)
    })
  })

  describe('AC8: Firestore 書き込み失敗時、確定フラグもロールバックされる', () => {
    it('customerConfirmed のロールバック: write 失敗 → optimisticData の true を元の false に復元', async () => {
      mockUpdateDoc.mockRejectedValueOnce(new Error('write failed'))
      const doc = makeDocument({
        customerName: '未判定',
        customerConfirmed: false,
        needsManualCustomerSelection: true,
      })
      const { result } = renderHook(() => useDocumentEdit(doc))

      act(() => result.current.startEditing())
      act(() => result.current.updateField('customerName', '河野 文江'))

      await act(async () => {
        await result.current.saveChanges()
      })

      const { updateDocumentInListCache } = await import('../useDocuments')
      const calls = vi.mocked(updateDocumentInListCache).mock.calls
      // 楽観的更新 + ロールバックで 2 回呼ばれる
      expect(calls.length).toBe(2)
      const rollbackData = calls[1]?.[2] as Record<string, unknown>
      expect(rollbackData.customerConfirmed).toBe(false)
      expect(rollbackData.needsManualCustomerSelection).toBe(true)
    })

    it('officeConfirmed のロールバック: write 失敗 → optimisticData の true/By/At を元の値に復元', async () => {
      mockUpdateDoc.mockRejectedValueOnce(new Error('write failed'))
      const doc = makeDocument({
        officeName: '未判定',
        officeConfirmed: false,
        officeConfirmedBy: null,
        officeConfirmedAt: null,
      })
      const { result } = renderHook(() => useDocumentEdit(doc))

      act(() => result.current.startEditing())
      act(() => result.current.updateField('officeName', 'ケアサポートきらり'))

      await act(async () => {
        await result.current.saveChanges()
      })

      const { updateDocumentInListCache } = await import('../useDocuments')
      const calls = vi.mocked(updateDocumentInListCache).mock.calls
      expect(calls.length).toBe(2)
      const rollbackData = calls[1]?.[2] as Record<string, unknown>
      expect(rollbackData.officeConfirmed).toBe(false)
      expect(rollbackData.officeConfirmedBy).toBeNull()
      expect(rollbackData.officeConfirmedAt).toBeNull()
    })
  })

  describe('AC5.5: optimisticData にも confirmed フラグを反映', () => {
    it('AC1 実行時、updateDocumentInListCache に customerConfirmed=true が渡される', async () => {
      const doc = makeDocument({
        customerName: '未判定',
        customerConfirmed: false,
        needsManualCustomerSelection: true,
      })
      const { result } = renderHook(() => useDocumentEdit(doc))

      act(() => result.current.startEditing())
      act(() => result.current.updateField('customerName', '河野 文江'))

      await act(async () => {
        await result.current.saveChanges()
      })

      const { updateDocumentInListCache } = await import('../useDocuments')
      const calls = vi.mocked(updateDocumentInListCache).mock.calls
      expect(calls.length).toBeGreaterThanOrEqual(1)
      const optimistic = calls[0]?.[2] as Record<string, unknown>
      expect(optimistic.customerConfirmed).toBe(true)
      expect(optimistic.needsManualCustomerSelection).toBe(false)
    })

    it('AC2 実行時、updateDocumentInListCache に officeConfirmed=true & officeConfirmedBy & officeConfirmedAt が渡される', async () => {
      const doc = makeDocument({
        officeName: '未判定',
        officeConfirmed: false,
      })
      const { result } = renderHook(() => useDocumentEdit(doc))

      act(() => result.current.startEditing())
      act(() => result.current.updateField('officeName', 'ケアサポートきらり'))

      await act(async () => {
        await result.current.saveChanges()
      })

      const { updateDocumentInListCache } = await import('../useDocuments')
      const calls = vi.mocked(updateDocumentInListCache).mock.calls
      expect(calls.length).toBeGreaterThanOrEqual(1)
      const optimistic = calls[0]?.[2] as Record<string, unknown>
      expect(optimistic.officeConfirmed).toBe(true)
      expect(optimistic.officeConfirmedBy).toBe('user-001')
      // optimisticData は Timestamp.now() を使う（serverTimestamp はサーバー側のみ）
      expect(optimistic.officeConfirmedAt).toBeInstanceOf(Timestamp)
    })
  })

  describe('AC9: invalid 値・downgrade attempt の挙動 pin', () => {
    it('whitespace-only 入力（空白3つ）で保存 → customerName は trim せず書き込み、確定フラグは立てない', async () => {
      // ユーザーが半角空白のみ入力したケース。isValidCustomerSelection は trim 後判定で
      // false を返すため確定フラグは立たない一方、customerName 自体は editedFields の値が
      // そのまま書き込まれる（既存の挙動 = MasterSelectField から空白文字列が来ても許容）。
      // 将来この挙動を変える場合（例: バリデーションで弾く）、このテストが先に落ちて意図が伝わる。
      const doc = makeDocument({
        customerName: '河野 文江',
        customerConfirmed: false,
      })
      const { result } = renderHook(() => useDocumentEdit(doc))

      act(() => result.current.startEditing())
      act(() => result.current.updateField('customerName', '   '))

      await act(async () => {
        await result.current.saveChanges()
      })

      const updateData = mockUpdateDoc.mock.calls[0]?.[1] as Record<string, unknown>
      expect(updateData.customerName).toBe('   ')
      expect('customerConfirmed' in updateData).toBe(false)
    })

    it('混合変更: documentType 変更 + customerName を未判定に → customerName 書き込み + customerConfirmed は立てない', async () => {
      // 他フィールドの変更と invalid sentinel 選択が同時に発生するケース。
      // changes.length > 0 で updateDoc は呼ばれるが、customerConfirmed フラグは
      // invalid 値のため書き込まれない。
      const doc = makeDocument({
        customerName: '河野 文江',
        customerConfirmed: false,
        documentType: '請求書',
      })
      const { result } = renderHook(() => useDocumentEdit(doc))

      act(() => result.current.startEditing())
      act(() => result.current.updateField('documentType', '実績'))
      act(() => result.current.updateField('customerName', '未判定'))

      await act(async () => {
        await result.current.saveChanges()
      })

      const updateData = mockUpdateDoc.mock.calls[0]?.[1] as Record<string, unknown>
      expect(updateData.documentType).toBe('実績')
      expect(updateData.customerName).toBe('未判定')
      expect('customerConfirmed' in updateData).toBe(false)
    })

    it('downgrade attempt: customerConfirmed=false + 名前を未判定に変更 → customerName 書き込み・確定フラグ立てない', async () => {
      // 既に customerConfirmed=false のドキュメントで invalid 値を選ぶケース。
      // customerName 自体は書き込まれるが、確定フラグは false のままで上書きしない。
      const doc = makeDocument({
        customerName: '河野 文江',
        customerConfirmed: false,
      })
      const { result } = renderHook(() => useDocumentEdit(doc))

      act(() => result.current.startEditing())
      act(() => result.current.updateField('customerName', '未判定'))

      await act(async () => {
        await result.current.saveChanges()
      })

      const updateData = mockUpdateDoc.mock.calls[0]?.[1] as Record<string, unknown>
      expect(updateData.customerName).toBe('未判定')
      expect('customerConfirmed' in updateData).toBe(false)
      expect('needsManualCustomerSelection' in updateData).toBe(false)
    })
  })

  describe('AC10: rollback 対称性 — optimistic で書き込んだ確定フラグ全 key が rollback で復元される', () => {
    // review-pr S2 (rollback drift-prone) 対応。
    // 次に確定フラグが追加されたとき、optimistic に書いて rollback に追加し忘れる
    // ケースを検出するための「対称性テスト」。AC8 がフラグ値を検証するのに対し、
    // ここでは optimistic で書いた key 集合 ⊆ rollback で復元した key 集合 を保証する。
    it('write 失敗時、optimistic 側で書いた確定フラグ key 全てが rollback の対象に含まれる', async () => {
      mockUpdateDoc.mockRejectedValueOnce(new Error('write failed'))
      const doc = makeDocument({
        customerName: '未判定',
        customerConfirmed: false,
        needsManualCustomerSelection: true,
        officeName: '未判定',
        officeConfirmed: false,
        officeConfirmedBy: null,
        officeConfirmedAt: null,
        documentType: '未判定',
        documentTypeConfirmed: false,
      })
      const { result } = renderHook(() => useDocumentEdit(doc))

      act(() => result.current.startEditing())
      act(() => result.current.updateField('customerName', '河野 文江'))
      act(() => result.current.updateField('officeName', 'ケアサポートきらり'))
      act(() => result.current.updateField('documentType', '実績'))

      await act(async () => {
        await result.current.saveChanges()
      })

      const { updateDocumentInListCache } = await import('../useDocuments')
      const calls = vi.mocked(updateDocumentInListCache).mock.calls
      expect(calls.length).toBe(2)
      const optimisticData = calls[0]?.[2] as Record<string, unknown>
      const rollbackData = calls[1]?.[2] as Record<string, unknown>

      // 確定フラグ系の key を抽出（他フィールドの差分は AC8 / 既存テストでカバー済み）
      const confirmedFlagKeys = [
        'customerConfirmed',
        'needsManualCustomerSelection',
        'officeConfirmed',
        'officeConfirmedBy',
        'officeConfirmedAt',
        'documentTypeConfirmed',
      ]
      const optimisticFlagKeys = confirmedFlagKeys.filter((k) => k in optimisticData)
      const rollbackFlagKeys = confirmedFlagKeys.filter((k) => k in rollbackData)

      // optimistic で書いた確定フラグ key は全て rollback でも復元対象になっていること
      expect(optimisticFlagKeys.sort()).toEqual(rollbackFlagKeys.sort())
      // 念のため空集合でないことも確認（optimistic 自体が機能しているか）
      expect(optimisticFlagKeys.length).toBeGreaterThan(0)
    })
  })

  // Issue #526: 手動分割後のOCR再処理連携で、documentTypeも customerConfirmed/
  // officeConfirmed と同じ「保護対象フィールド」として扱うために新設。
  // customer/office と異なりBy/Atは持たない（booleanのみ、Codexセカンドオピニオンで
  // 過剰設計と判断）。
  describe('AC11: 書類種別確定フラグ (documentTypeConfirmed, Issue #526)', () => {
    it('documentType を有効値に変更 → documentTypeConfirmed=true を書き込む', async () => {
      const doc = makeDocument({
        documentType: '未判定',
        documentTypeConfirmed: false,
      })
      const { result } = renderHook(() => useDocumentEdit(doc))

      act(() => result.current.startEditing())
      act(() => result.current.updateField('documentType', '実績'))

      await act(async () => {
        await result.current.saveChanges()
      })

      const updateData = mockUpdateDoc.mock.calls[0]?.[1] as Record<string, unknown>
      expect(updateData.documentTypeConfirmed).toBe(true)
    })

    // pr-test-analyzerレビュー指摘: customerConfirmed/officeConfirmedのAC5と同型の
    // auto-heal(既存値が有効ならdocumentType自体を編集しなくても他フィールドの保存で
    // 確定させる)挙動がdocumentTypeにも意図的に存在することをpinする。
    // この挙動が本当に望ましいかはIssue #526の設計判断だが、現状customer/officeと
    // 対称にする方針を採用しているため、その挙動自体を明示的にテストで固定する。
    it('AC5相当: documentType自体は編集せず他フィールドのみ編集して保存 → 既存値が有効ならdocumentTypeConfirmed=trueが書き込まれる', async () => {
      const doc = makeDocument({
        documentType: '実績', // 既に有効値だが確定はしていない
        documentTypeConfirmed: false,
        careManager: '',
      })
      const { result } = renderHook(() => useDocumentEdit(doc))

      act(() => result.current.startEditing())
      act(() => result.current.updateField('careManager', '五十嵐恵')) // documentTypeには一切触れない

      await act(async () => {
        await result.current.saveChanges()
      })

      const updateData = mockUpdateDoc.mock.calls[0]?.[1] as Record<string, unknown>
      expect(updateData.documentTypeConfirmed).toBe(true)
    })

    it('documentType を "未判定" に変更 → documentTypeConfirmed は書き込まない', async () => {
      const doc = makeDocument({
        documentType: '実績',
        documentTypeConfirmed: false,
      })
      const { result } = renderHook(() => useDocumentEdit(doc))

      act(() => result.current.startEditing())
      act(() => result.current.updateField('documentType', '未判定'))

      await act(async () => {
        await result.current.saveChanges()
      })

      const updateData = mockUpdateDoc.mock.calls[0]?.[1] as Record<string, unknown>
      expect('documentTypeConfirmed' in updateData).toBe(false)
    })

    it('既存 documentTypeConfirmed=true のドキュメントで "未判定" に変更 → false に退行させない', async () => {
      const doc = makeDocument({
        documentType: '実績',
        documentTypeConfirmed: true,
      })
      const { result } = renderHook(() => useDocumentEdit(doc))

      act(() => result.current.startEditing())
      act(() => result.current.updateField('documentType', '未判定'))

      await act(async () => {
        await result.current.saveChanges()
      })

      const updateData = mockUpdateDoc.mock.calls[0]?.[1] as Record<string, unknown>
      expect('documentTypeConfirmed' in updateData).toBe(false)
    })

    it('write 失敗時、documentTypeConfirmed の optimistic 更新がロールバックされる', async () => {
      mockUpdateDoc.mockRejectedValueOnce(new Error('write failed'))
      const doc = makeDocument({
        documentType: '未判定',
        documentTypeConfirmed: false,
      })
      const { result } = renderHook(() => useDocumentEdit(doc))

      act(() => result.current.startEditing())
      act(() => result.current.updateField('documentType', '実績'))

      await act(async () => {
        await result.current.saveChanges()
      })

      const { updateDocumentInListCache } = await import('../useDocuments')
      const calls = vi.mocked(updateDocumentInListCache).mock.calls
      expect(calls.length).toBe(2)
      const rollbackData = calls[1]?.[2] as Record<string, unknown>
      expect(rollbackData.documentTypeConfirmed).toBe(false)
    })
  })
})

// =================================================================
// #398: 確定フラグ書き込みを editLogs に記録（#396 follow-up）
// =================================================================
//
// 背景: PR #397 (Closes #396) で saveChanges に customerConfirmed /
// officeConfirmed / needsManualCustomerSelection の書き込みを追加したが、
// これらの確定フラグ変更は editLogs に記録されていなかった。
// silent-failure-hunter HIGH 指摘: 同じバグが再発しても気づけない。
//
// 本ブロックでは、確定フラグの遷移が editLogs に監査ログとして記録される
// ことを担保する（既存の addDoc(editLogsRef) ループに乗せる）。

describe('useDocumentEdit - 確定フラグ editLogs 記録 (#398)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  const findLog = (fieldName: string) => {
    const calls = mockAddDoc.mock.calls
    return calls.find(
      (call: unknown[]) => (call[1] as Record<string, unknown>)?.fieldName === fieldName
    ) as unknown[] | undefined
  }

  describe('AC1: customerConfirmed=true 書き込み時に editLogs エントリ作成', () => {
    it('既存 customerConfirmed=false → true 遷移で editLogs に oldValue:"false", newValue:"true" を記録', async () => {
      const doc = makeDocument({
        customerName: '未判定',
        customerConfirmed: false,
        needsManualCustomerSelection: true,
      })
      const { result } = renderHook(() => useDocumentEdit(doc))

      act(() => result.current.startEditing())
      act(() => result.current.updateField('customerName', '河野 文江'))

      await act(async () => {
        await result.current.saveChanges()
      })

      const log = findLog('customerConfirmed')
      expect(log).toBeDefined()
      const payload = log![1] as Record<string, unknown>
      expect(payload.oldValue).toBe('false')
      expect(payload.newValue).toBe('true')
      expect(payload.documentId).toBe(doc.id)
    })

    it('既存 customerConfirmed=undefined → true 遷移で editLogs に oldValue:null, newValue:"true" を記録', async () => {
      const doc = makeDocument({
        customerName: '未判定',
        customerConfirmed: undefined,
      })
      const { result } = renderHook(() => useDocumentEdit(doc))

      act(() => result.current.startEditing())
      act(() => result.current.updateField('customerName', '河野 文江'))

      await act(async () => {
        await result.current.saveChanges()
      })

      const log = findLog('customerConfirmed')
      expect(log).toBeDefined()
      const payload = log![1] as Record<string, unknown>
      expect(payload.oldValue).toBeNull()
      expect(payload.newValue).toBe('true')
    })
  })

  describe('AC2: officeConfirmed=true 書き込み時に editLogs エントリ作成', () => {
    it('既存 officeConfirmed=false → true 遷移で editLogs に oldValue:"false", newValue:"true" を記録', async () => {
      const doc = makeDocument({
        officeName: '未判定',
        officeConfirmed: false,
      })
      const { result } = renderHook(() => useDocumentEdit(doc))

      act(() => result.current.startEditing())
      act(() => result.current.updateField('officeName', 'ケアサポートきらり'))

      await act(async () => {
        await result.current.saveChanges()
      })

      const log = findLog('officeConfirmed')
      expect(log).toBeDefined()
      const payload = log![1] as Record<string, unknown>
      expect(payload.oldValue).toBe('false')
      expect(payload.newValue).toBe('true')
    })
  })

  describe('AC3: 確定フラグが書き込まれないケースでは editLogs エントリ未作成', () => {
    it('既に customerConfirmed=true のドキュメントで invalid 値選択 → editLogs に customerConfirmed エントリなし', async () => {
      const doc = makeDocument({
        customerName: '田村 勝義',
        customerConfirmed: true,
      })
      const { result } = renderHook(() => useDocumentEdit(doc))

      act(() => result.current.startEditing())
      act(() => result.current.updateField('customerName', '未判定'))

      await act(async () => {
        await result.current.saveChanges()
      })

      // customerConfirmed の editLogs エントリは作成されない（書き込み自体スキップ）
      expect(findLog('customerConfirmed')).toBeUndefined()
    })

    it('invalid 値（"未判定"）に変更 → editLogs に customerConfirmed エントリなし', async () => {
      const doc = makeDocument({
        customerName: '田村 勝義',
        customerConfirmed: false,
      })
      const { result } = renderHook(() => useDocumentEdit(doc))

      act(() => result.current.startEditing())
      act(() => result.current.updateField('customerName', '未判定'))

      await act(async () => {
        await result.current.saveChanges()
      })

      expect(findLog('customerConfirmed')).toBeUndefined()
    })
  })

  describe('AC4: 混合変更で customerName と customerConfirmed が並列に記録', () => {
    it('customerName 変更 + customerConfirmed=false→true → editLogs に両エントリが含まれる', async () => {
      const doc = makeDocument({
        customerName: '未判定',
        customerConfirmed: false,
      })
      const { result } = renderHook(() => useDocumentEdit(doc))

      act(() => result.current.startEditing())
      act(() => result.current.updateField('customerName', '河野 文江'))

      await act(async () => {
        await result.current.saveChanges()
      })

      // customerName エントリ
      const nameLog = findLog('customerName')
      expect(nameLog).toBeDefined()
      const namePayload = nameLog![1] as Record<string, unknown>
      expect(namePayload.oldValue).toBe('未判定')
      expect(namePayload.newValue).toBe('河野 文江')

      // customerConfirmed エントリ（同じ documentId に対して並列記録）
      const confirmedLog = findLog('customerConfirmed')
      expect(confirmedLog).toBeDefined()
      const confirmedPayload = confirmedLog![1] as Record<string, unknown>
      expect(confirmedPayload.documentId).toBe(doc.id)
      expect(confirmedPayload.oldValue).toBe('false')
      expect(confirmedPayload.newValue).toBe('true')
    })
  })

  describe('AC5: needsManualCustomerSelection の独立 editLogs エントリ', () => {
    it('既存 needsManualCustomerSelection=true → false 遷移で独立エントリ記録', async () => {
      const doc = makeDocument({
        customerName: '未判定',
        customerConfirmed: false,
        needsManualCustomerSelection: true,
      })
      const { result } = renderHook(() => useDocumentEdit(doc))

      act(() => result.current.startEditing())
      act(() => result.current.updateField('customerName', '河野 文江'))

      await act(async () => {
        await result.current.saveChanges()
      })

      const log = findLog('needsManualCustomerSelection')
      expect(log).toBeDefined()
      const payload = log![1] as Record<string, unknown>
      expect(payload.oldValue).toBe('true')
      expect(payload.newValue).toBe('false')
    })

    it('needsManualCustomerSelection=undefined のドキュメント → editLogs に当該エントリなし（書き込み自体スキップ）', async () => {
      const doc = makeDocument({
        customerName: '未判定',
        customerConfirmed: false,
        needsManualCustomerSelection: undefined,
      })
      const { result } = renderHook(() => useDocumentEdit(doc))

      act(() => result.current.startEditing())
      act(() => result.current.updateField('customerName', '河野 文江'))

      await act(async () => {
        await result.current.saveChanges()
      })

      // customerConfirmed は記録される
      expect(findLog('customerConfirmed')).toBeDefined()
      // needsManualCustomerSelection は undefined のため書き込みスキップ → editLogs エントリも未作成
      expect(findLog('needsManualCustomerSelection')).toBeUndefined()
    })

    // CodeRabbit 指摘2: needsManualCustomerSelection=false のドキュメントで no-op 監査ログを避ける
    it('needsManualCustomerSelection=false のドキュメント → editLogs に当該エントリなし（false→false の no-op 防止）', async () => {
      const doc = makeDocument({
        customerName: '未判定',
        customerConfirmed: false,
        needsManualCustomerSelection: false,
      })
      const { result } = renderHook(() => useDocumentEdit(doc))

      act(() => result.current.startEditing())
      act(() => result.current.updateField('customerName', '河野 文江'))

      await act(async () => {
        await result.current.saveChanges()
      })

      // customerConfirmed は記録される
      expect(findLog('customerConfirmed')).toBeDefined()
      // needsManualCustomerSelection は false のため書き込み・記録ともスキップ（no-op エントリ防止）
      expect(findLog('needsManualCustomerSelection')).toBeUndefined()

      // updateData にも needsManualCustomerSelection が含まれないこと（Firestore write 削減）
      const updateData = mockUpdateDoc.mock.calls[0]?.[1] as Record<string, unknown>
      expect('needsManualCustomerSelection' in updateData).toBe(false)
    })
  })

  describe('AC12: documentTypeConfirmed=true 書き込み時に editLogs エントリ作成 (Issue #526)', () => {
    // #398の教訓（確定フラグ変更がeditLogsに記録されないsilent failure）が
    // documentTypeConfirmedにも再発しないことを確認する（pr-test-analyzerレビュー指摘）。
    it('既存 documentTypeConfirmed=false → true 遷移で editLogs に oldValue:"false", newValue:"true" を記録', async () => {
      const doc = makeDocument({
        documentType: '未判定',
        documentTypeConfirmed: false,
      })
      const { result } = renderHook(() => useDocumentEdit(doc))

      act(() => result.current.startEditing())
      act(() => result.current.updateField('documentType', '実績'))

      await act(async () => {
        await result.current.saveChanges()
      })

      const log = findLog('documentTypeConfirmed')
      expect(log).toBeDefined()
      const payload = log![1] as Record<string, unknown>
      expect(payload.oldValue).toBe('false')
      expect(payload.newValue).toBe('true')
      expect(payload.documentId).toBe(doc.id)
    })
  })
})

// 同姓同名の別人が同一Driveフォルダへ合流するリスク対応(2026-07-25):
// 手動選択UIが選んだマスターのcustomerIdを保存し、かつcustomerConfirmed=trueの
// 書類でcustomerNameが不変のままID-onlyで付け替える保存が早期returnで
// silentにスキップされないことを担保する。
describe('useDocumentEdit - customerId保存(同姓同名リスク対応、2026-07-25)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  const findLog = (fieldName: string) => {
    const calls = mockAddDoc.mock.calls
    return calls.find(
      (call: unknown[]) => (call[1] as Record<string, unknown>)?.fieldName === fieldName
    ) as unknown[] | undefined
  }

  it('customerIdを選択(更新)すると、updateDocのcustomerIdに反映されeditLogsに記録される', async () => {
    const doc = makeDocument({ customerName: '田村 勝義', customerId: 'master-A', customerConfirmed: true })
    const { result } = renderHook(() => useDocumentEdit(doc))

    act(() => result.current.startEditing())
    act(() => result.current.updateField('customerId', 'master-B'))

    let success = false
    await act(async () => {
      success = await result.current.saveChanges()
    })

    expect(success).toBe(true)
    expect(mockUpdateDoc).toHaveBeenCalledTimes(1)
    const updateData = mockUpdateDoc.mock.calls[0]?.[1] as Record<string, unknown>
    expect(updateData.customerId).toBe('master-B')

    const log = findLog('customerId')
    expect(log).toBeDefined()
    const payload = log![1] as Record<string, unknown>
    expect(payload.oldValue).toBe('master-A')
    expect(payload.newValue).toBe('master-B')
  })

  it('確定済み書類(customerConfirmed:true)でcustomerNameが不変のままcustomerIdだけ付け替える保存でも、早期returnでスキップされずupdateDocが呼ばれる(early-return回帰)', async () => {
    // officeConfirmed/documentTypeConfirmedを明示的にtrueにする(GOAL.md Finding 4対応):
    // makeDocument()の既定値はofficeConfirmedが未設定(undefined)のため、明示しないと
    // shouldSetOfficeConfirmedが独立にtrueになり、customerId変更を検知するchanges.push
    // (useDocumentEdit.ts:117-123)を外してもこのテストが偽陽性で通ってしまう。
    const doc = makeDocument({
      customerName: '末田 俊雄',
      customerId: 'master-A',
      customerConfirmed: true,
      officeConfirmed: true,
      documentTypeConfirmed: true,
    })
    const { result } = renderHook(() => useDocumentEdit(doc))

    act(() => result.current.startEditing())
    // customerNameは変更せず、同姓同名の別マスターのIDだけ選び直す想定
    act(() => result.current.updateField('customerId', 'master-B'))

    let success = false
    await act(async () => {
      success = await result.current.saveChanges()
    })

    expect(success).toBe(true)
    expect(mockUpdateDoc).toHaveBeenCalledTimes(1) // 早期return(未修正時はここが0回)
    const updateData = mockUpdateDoc.mock.calls[0]?.[1] as Record<string, unknown>
    expect(updateData.customerId).toBe('master-B')
  })

  it('customerIdを変更せず他フィールドのみ編集した場合、editLogsにcustomerIdエントリは記録されない', async () => {
    const doc = makeDocument({ customerName: '田村 勝義', customerId: 'master-A', customerConfirmed: true })
    const { result } = renderHook(() => useDocumentEdit(doc))

    act(() => result.current.startEditing())
    act(() => result.current.updateField('careManager', '長谷川 由紀'))

    await act(async () => {
      await result.current.saveChanges()
    })

    expect(findLog('customerId')).toBeUndefined()
  })

  it('customerIdがnullのドキュメントで他フィールドのみ編集しても、null vs ""の差異でcustomerId変更が誤検知されない', async () => {
    const doc = makeDocument({ customerName: '田村 勝義', customerId: null, customerConfirmed: true })
    const { result } = renderHook(() => useDocumentEdit(doc))

    act(() => result.current.startEditing())
    act(() => result.current.updateField('careManager', '長谷川 由紀'))

    await act(async () => {
      await result.current.saveChanges()
    })

    expect(findLog('customerId')).toBeUndefined()
  })

  it('Firestore書き込み失敗時、キャッシュのcustomerIdが元の値にロールバックされる', async () => {
    mockUpdateDoc.mockRejectedValueOnce(new Error('network error'))
    const doc = makeDocument({ customerName: '田村 勝義', customerId: 'master-A', customerConfirmed: true })
    const { result } = renderHook(() => useDocumentEdit(doc))

    act(() => result.current.startEditing())
    act(() => result.current.updateField('customerId', 'master-B'))

    await act(async () => {
      await result.current.saveChanges()
    })

    // updateDocumentInListCacheが2回呼ばれる（楽観的更新 + ロールバック）
    const { updateDocumentInListCache } = await import('../useDocuments')
    const calls = vi.mocked(updateDocumentInListCache).mock.calls
    expect(calls.length).toBe(2)
    // 2回目（ロールバック）でcustomerIdが元の値に復元
    const rollbackData = calls[1]?.[2] as Record<string, unknown>
    expect(rollbackData.customerId).toBe('master-A')
  })
})

// ADR-0022顧客未確定ゲート再設計(2026-07-25): Finding 1(過確定・素通り)の根本修正。
// 曖昧な顧客名(同名マスターが2件以上存在する)の場合のみ、顧客欄への明示的なtouchを
// 要求する。曖昧でない場合(customerMasters未指定/衝突なし)は上記までの全テストが示す
// 通りAC5「保存=確定」挙動を維持する(非破壊)。
describe('useDocumentEdit - 曖昧な顧客名のtouch要件(ADR-0022顧客未確定ゲート再設計)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  const AMBIGUOUS_MASTERS = [{ name: '鈴木花子' }, { name: '鈴木花子' }]

  it('曖昧な顧客名+ 顧客欄をtouchせず他フィールドのみ変更した場合、customerConfirmedはupdateDataに含まれない(Finding 1回帰テスト)', async () => {
    const doc = makeDocument({ customerName: '鈴木花子', customerConfirmed: false })
    const { result } = renderHook(() => useDocumentEdit(doc, AMBIGUOUS_MASTERS))

    act(() => result.current.startEditing())
    act(() => result.current.updateField('fileName', 'renamed.pdf')) // 顧客欄は触らない

    await act(async () => {
      await result.current.saveChanges()
    })

    const updateData = mockUpdateDoc.mock.calls[0]?.[1] as Record<string, unknown>
    expect(updateData.customerConfirmed).toBeUndefined()
    expect(updateData.confirmedBy).toBeUndefined()
  })

  it('曖昧な顧客名+顧客欄を同じ値で再選択(touch)して保存すると、customerConfirmed:true + confirmedBy/confirmedAtが書き込まれる(ブロック解除の唯一経路)', async () => {
    const doc = makeDocument({ customerName: '鈴木花子', customerConfirmed: false })
    const { result } = renderHook(() => useDocumentEdit(doc, AMBIGUOUS_MASTERS))

    act(() => result.current.startEditing())
    act(() => result.current.updateField('customerName', '鈴木花子')) // 同じ値でも明示的に選び直す
    act(() => result.current.updateField('customerId', 'master-selected'))

    await act(async () => {
      await result.current.saveChanges()
    })

    const updateData = mockUpdateDoc.mock.calls[0]?.[1] as Record<string, unknown>
    expect(updateData.customerConfirmed).toBe(true)
    expect(updateData.confirmedBy).toBe('user-001')
    expect(updateData.confirmedAt).toBe('SERVER_TIMESTAMP')
  })

  it('曖昧でない顧客名(customerMasters未指定)なら、顧客欄をtouchしない保存でも従来通りcustomerConfirmed:trueになる(AC5非破壊の確認)', async () => {
    const doc = makeDocument({ customerName: '田村 勝義', customerConfirmed: false })
    const { result } = renderHook(() => useDocumentEdit(doc)) // customerMasters省略

    act(() => result.current.startEditing())
    act(() => result.current.updateField('fileName', 'renamed.pdf'))

    await act(async () => {
      await result.current.saveChanges()
    })

    const updateData = mockUpdateDoc.mock.calls[0]?.[1] as Record<string, unknown>
    expect(updateData.customerConfirmed).toBe(true)
  })

  it('別docへの切替(documentプロパティ変更)で前docのtouched状態が引き継がれない(モーダル継続マウント対策)', async () => {
    const docA = makeDocument({ id: 'doc-A', customerName: '鈴木花子', customerConfirmed: false })
    const docB = makeDocument({ id: 'doc-B', customerName: '鈴木花子', customerConfirmed: false })
    const { result, rerender } = renderHook(
      ({ document }) => useDocumentEdit(document, AMBIGUOUS_MASTERS),
      { initialProps: { document: docA as Document | null } }
    )

    // doc Aで顧客欄をtouchして保存(成功)
    act(() => result.current.startEditing())
    act(() => result.current.updateField('customerName', '鈴木花子'))
    act(() => result.current.updateField('customerId', 'master-a-selected'))
    await act(async () => {
      await result.current.saveChanges()
    })
    mockUpdateDoc.mockClear()

    // 同一モーダルインスタンスのままdoc Bへ切替(documentプロパティのみ変更、unmountしない)
    rerender({ document: docB })

    act(() => result.current.startEditing())
    act(() => result.current.updateField('fileName', 'renamed-b.pdf')) // doc Bの顧客欄は触らない
    await act(async () => {
      await result.current.saveChanges()
    })

    const updateData = mockUpdateDoc.mock.calls[0]?.[1] as Record<string, unknown>
    // doc Aのtouchedがリークしていれば誤ってtrueになる
    expect(updateData.customerConfirmed).toBeUndefined()
  })

  it('document.id変更時のリセットeffect単体の検証: startEditing()を再度呼ばずに切替後すぐ保存しても、前docのtouchedが引き継がれない', async () => {
    const docA = makeDocument({ id: 'doc-A', customerName: '鈴木花子', customerConfirmed: false })
    const docB = makeDocument({ id: 'doc-B', customerName: '鈴木花子', customerConfirmed: false })
    const { result, rerender } = renderHook(
      ({ document }) => useDocumentEdit(document, AMBIGUOUS_MASTERS),
      { initialProps: { document: docA as Document | null } }
    )

    // doc Aで顧客欄をtouchする(保存はしない、touchedFieldsに残った状態を作る)
    act(() => result.current.startEditing())
    act(() => result.current.updateField('customerName', '鈴木花子'))
    act(() => result.current.updateField('customerId', 'master-a-selected'))

    // startEditing()を再度呼ばずにdoc Bへ切替(document.id変更検知effectのみに依存)
    rerender({ document: docB })

    act(() => result.current.updateField('fileName', 'renamed-b.pdf'))
    await act(async () => {
      await result.current.saveChanges()
    })

    const updateData = mockUpdateDoc.mock.calls[0]?.[1] as Record<string, unknown>
    expect(updateData.customerConfirmed).toBeUndefined()
    expect(updateData.fileName).toBe('renamed-b.pdf')
  })

  // /code-review high 指摘(2026-07-25)の回帰テスト
  it('customerNameが前後空白付き(" 鈴木花子 ")でも、trim後のマスター名と照合して同名衝突として検出される(Finding 1: BEのcustomerAmbiguityGate.tsはtrimして照合するのに対しFEが未trimで照合していた非対称の解消)', async () => {
    const doc = makeDocument({ customerName: ' 鈴木花子 ', customerConfirmed: false })
    const { result } = renderHook(() => useDocumentEdit(doc, AMBIGUOUS_MASTERS))

    act(() => result.current.startEditing())
    act(() => result.current.updateField('fileName', 'renamed.pdf')) // 顧客欄は触らない

    await act(async () => {
      await result.current.saveChanges()
    })

    const updateData = mockUpdateDoc.mock.calls[0]?.[1] as Record<string, unknown>
    expect(updateData.customerConfirmed).toBeUndefined()
  })
})

// /code-review high 指摘(2026-07-25)の回帰テスト: Finding 3
describe('useDocumentEdit - エラー状態のリセット(code-review high Finding 3)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('保存失敗でerrorがセットされた後、別docへ切替(document.id変更)するとerrorがリセットされる(前docのエラーが別docの詳細表示に漏れるのを防止)', async () => {
    mockUpdateDoc.mockRejectedValueOnce(new Error('network error'))
    const docA = makeDocument({ id: 'doc-A' })
    const docB = makeDocument({ id: 'doc-B' })
    const { result, rerender } = renderHook(
      ({ document }) => useDocumentEdit(document),
      { initialProps: { document: docA as Document | null } }
    )

    act(() => result.current.startEditing())
    act(() => result.current.updateField('fileName', 'renamed.pdf'))
    await act(async () => {
      await result.current.saveChanges()
    })
    expect(result.current.error).not.toBeNull()

    rerender({ document: docB })

    expect(result.current.error).toBeNull()
  })
})

describe('useDocumentEdit - ファイル名の正式表記(ADR-0034)', () => {
  const masters = [
    { id: 't1', name: '高橋一郎', officialName: '髙橋一郎' },
    { id: 't2', name: '高橋一郎' },
  ]
  const fileNameAfter = async (from: string, to: string, known: typeof masters | undefined) => {
    vi.clearAllMocks()
    const doc = makeDocument({ customerName: '高橋一郎', customerId: from, customerConfirmed: true, officeConfirmed: true })
    const { result } = renderHook(() => useDocumentEdit(doc, known))
    act(() => result.current.startEditing())
    act(() => result.current.updateField('customerId', to))
    await act(async () => { await result.current.saveChanges() })
    return mockUpdateDoc.mock.calls[0]![1] as { displayFileName: string; customerName: string }
  }

  it('同姓同名の別人へ選び直すと(customerIdだけの変更)、その方の表記で作り直す', async () => {
    const saved = await fileNameAfter('t2', 't1', masters)
    expect(saved.displayFileName).toContain('髙橋一郎')
    expect(saved.customerName).toBe('高橋一郎')
  })

  it('正式表記の無い方を選んだときは保存名', async () => {
    expect((await fileNameAfter('t1', 't2', masters)).displayFileName).toContain('高橋一郎')
  })

  it('推定の利用者を選び直して確定しただけでも、その方の表記で作り直す', async () => {
    vi.clearAllMocks()
    const doc = makeDocument({ customerName: '高橋一郎', customerId: 't1', customerConfirmed: false, officeConfirmed: true })
    const { result } = renderHook(() => useDocumentEdit(doc, masters))
    act(() => result.current.startEditing())
    act(() => result.current.updateField('customerId', 't1'))
    await act(async () => { await result.current.saveChanges() })
    expect((mockUpdateDoc.mock.calls[0]![1] as { displayFileName: string }).displayFileName).toContain('髙橋一郎')
  })

  it('正式表記が無い利用者どうしの選び直しでは、ファイル名を書き換えない', async () => {
    const saved = await fileNameAfter('t2', 't1', [{ id: 't1', name: '高橋一郎' }, { id: 't2', name: '高橋一郎' }] as typeof masters)
    expect(saved).not.toHaveProperty('displayFileName')
  })

  it('一覧が未取得なら保存前に取りに行く', async () => {
    mockFetchCustomers.mockResolvedValueOnce(masters)
    expect((await fileNameAfter('t2', 't1', undefined)).displayFileName).toContain('髙橋一郎')
  })
})
