/**
 * 一括インポート(上書き)の部分更新 単体テスト(Issue #1036)
 *
 * CLAUDE.md MUST: DB Partial Update関数の追加/変更 → 更新対象外フィールドが不変であることを
 * テストに含める。事業所/書類種別/ケアマネの上書きがsetDoc(非merge)のためCSV列に無い
 * フィールドが消えていた既存バグを、updateDoc(CSVに値がある列のみ送信)へ修正したことを検証する。
 * ケアマネは実doc ID(existingId)で上書きされること、途中の1件が失敗しても後続行は
 * 処理が続行されfailedNamesに記録されることもあわせて確認する(/plan-crossreview反映#4・#5)。
 */

import { describe, it, expect, vi, beforeEach } from 'vitest'

const mockGetDocs = vi.fn()
const mockUpdateDoc = vi.fn()
const mockSetDoc = vi.fn()
const mockDoc = vi.fn((..._args: unknown[]) => ({ id: 'mock-doc-ref' }))
const mockCollection = vi.fn((..._args: unknown[]) => ({ _collection: true }))
const mockServerTimestamp = vi.fn(() => 'SERVER_TIMESTAMP')

vi.mock('firebase/firestore', async () => {
  const actual = await vi.importActual('firebase/firestore')
  return {
    ...actual,
    doc: (...args: unknown[]) => mockDoc(...args),
    collection: (...args: unknown[]) => mockCollection(...args),
    getDocs: (...args: unknown[]) => mockGetDocs(...args),
    updateDoc: (...args: unknown[]) => mockUpdateDoc(...args),
    setDoc: (...args: unknown[]) => mockSetDoc(...args),
    serverTimestamp: () => mockServerTimestamp(),
  }
})

vi.mock('@/lib/firebase', () => ({
  db: { type: 'firestore' },
}))

function emptySnapshot() {
  return { docs: [] }
}

describe('一括インポート(上書き)の部分更新', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockUpdateDoc.mockResolvedValue(undefined)
    mockSetDoc.mockResolvedValue(undefined)
    mockGetDocs.mockResolvedValue(emptySnapshot())
  })

  describe('顧客(bulkImportCustomersWithActions)', () => {
    it('overwriteでupdateDocが呼ばれ、既存IDのdocを指定する', async () => {
      const { useBulkImportCustomersWithActions } = await import('../useMasters')
      const { renderHook, act } = await import('@testing-library/react')
      const { QueryClient, QueryClientProvider } = await import('@tanstack/react-query')
      const React = await import('react')
      const queryClient = new QueryClient()
      const wrapper = ({ children }: { children: React.ReactNode }) =>
        React.createElement(QueryClientProvider, { client: queryClient }, children)

      const { result } = renderHook(() => useBulkImportCustomersWithActions(), { wrapper })
      await act(async () => {
        await result.current.mutateAsync([
          {
            data: { name: '田中太郎', furigana: 'タナカタロウ', notes: '北区在住' },
            existingId: 'cust-1',
            action: 'overwrite',
          },
        ])
      })

      expect(mockUpdateDoc).toHaveBeenCalledTimes(1)
      expect(mockSetDoc).not.toHaveBeenCalled()
      const [, data] = mockUpdateDoc.mock.calls[0] as [unknown, Record<string, unknown>]
      expect(data.notes).toBe('北区在住')
      // CSVテンプレートに無いフィールド(isContractEnded・isDuplicate)は送信されない
      expect('isContractEnded' in data).toBe(false)
      expect('isDuplicate' in data).toBe(false)
    })

    it('空欄のnotes・aliasesは送信データにキー自体が含まれない(空欄=変更しない)', async () => {
      const { useBulkImportCustomersWithActions } = await import('../useMasters')
      const { renderHook, act } = await import('@testing-library/react')
      const { QueryClient, QueryClientProvider } = await import('@tanstack/react-query')
      const React = await import('react')
      const queryClient = new QueryClient()
      const wrapper = ({ children }: { children: React.ReactNode }) =>
        React.createElement(QueryClientProvider, { client: queryClient }, children)

      const { result } = renderHook(() => useBulkImportCustomersWithActions(), { wrapper })
      await act(async () => {
        await result.current.mutateAsync([
          { data: { name: '田中太郎', furigana: 'タナカタロウ' }, existingId: 'cust-1', action: 'overwrite' },
        ])
      })

      const [, data] = mockUpdateDoc.mock.calls[0] as [unknown, Record<string, unknown>]
      expect('notes' in data).toBe(false)
      expect('aliases' in data).toBe(false)
    })

    it('空欄のfuriganaは送信データにキー自体が含まれない(既存値を消さない、codex review指摘の回帰)', async () => {
      const { useBulkImportCustomersWithActions } = await import('../useMasters')
      const { renderHook, act } = await import('@testing-library/react')
      const { QueryClient, QueryClientProvider } = await import('@tanstack/react-query')
      const React = await import('react')
      const queryClient = new QueryClient()
      const wrapper = ({ children }: { children: React.ReactNode }) =>
        React.createElement(QueryClientProvider, { client: queryClient }, children)

      const { result } = renderHook(() => useBulkImportCustomersWithActions(), { wrapper })
      await act(async () => {
        await result.current.mutateAsync([
          { data: { name: '田中太郎', furigana: '', notes: '北区在住' }, existingId: 'cust-1', action: 'overwrite' },
        ])
      })

      const [, data] = mockUpdateDoc.mock.calls[0] as [unknown, Record<string, unknown>]
      expect('furigana' in data).toBe(false)
      expect(data.notes).toBe('北区在住')
    })

    it('addは従来通りsetDocであること', async () => {
      const { useBulkImportCustomersWithActions } = await import('../useMasters')
      const { renderHook, act } = await import('@testing-library/react')
      const { QueryClient, QueryClientProvider } = await import('@tanstack/react-query')
      const React = await import('react')
      const queryClient = new QueryClient()
      const wrapper = ({ children }: { children: React.ReactNode }) =>
        React.createElement(QueryClientProvider, { client: queryClient }, children)

      const { result } = renderHook(() => useBulkImportCustomersWithActions(), { wrapper })
      await act(async () => {
        await result.current.mutateAsync([
          { data: { name: '新規太郎', furigana: 'シンキタロウ' }, action: 'add' },
        ])
      })

      expect(mockSetDoc).toHaveBeenCalledTimes(1)
      expect(mockUpdateDoc).not.toHaveBeenCalled()
    })

    it('旧字体の名前は新字体で保存され、元の表記が別表記に残る(新規追加。かなめ様の相談⑤)', async () => {
      const { useBulkImportCustomersWithActions } = await import('../useMasters')
      const { renderHook, act } = await import('@testing-library/react')
      const { QueryClient, QueryClientProvider } = await import('@tanstack/react-query')
      const React = await import('react')
      const wrapper = ({ children }: { children: React.ReactNode }) =>
        React.createElement(QueryClientProvider, { client: new QueryClient() }, children)

      const { result } = renderHook(() => useBulkImportCustomersWithActions(), { wrapper })
      await act(async () => {
        await result.current.mutateAsync([
          { data: { name: '澤村惠', furigana: 'サワムラメグミ' }, action: 'add' },
        ])
      })

      const [, data] = mockSetDoc.mock.calls[0] as [unknown, Record<string, unknown>]
      expect(data.name).toBe('沢村恵') // 保存名は従来どおり新字体
      expect(data.aliases).toEqual(['澤村惠']) // 元の表記が別表記に残る
    })

    it('上書きでは、既存の別表記を消さずに、元の表記を足す(更新対象外フィールドは不変)', async () => {
      mockGetDocs.mockResolvedValue({
        docs: [{ id: 'cust-1', data: () => ({ name: '沢村恵', aliases: ['旧姓A'] }) }],
      })
      const { useBulkImportCustomersWithActions } = await import('../useMasters')
      const { renderHook, act } = await import('@testing-library/react')
      const { QueryClient, QueryClientProvider } = await import('@tanstack/react-query')
      const React = await import('react')
      const wrapper = ({ children }: { children: React.ReactNode }) =>
        React.createElement(QueryClientProvider, { client: new QueryClient() }, children)

      const { result } = renderHook(() => useBulkImportCustomersWithActions(), { wrapper })
      await act(async () => {
        await result.current.mutateAsync([
          { data: { name: '澤村惠', furigana: 'サワムラメグミ' }, existingId: 'cust-1', action: 'overwrite' },
        ])
      })

      const [, data] = mockUpdateDoc.mock.calls[0] as [unknown, Record<string, unknown>]
      expect(data.aliases).toEqual(['旧姓A', '澤村惠'])
      expect('isContractEnded' in data).toBe(false)
      expect('isDuplicate' in data).toBe(false)
    })

    it('add では、照合された既存利用者(existingId付き)の別表記を引き継がない(別人として追加する場合)', async () => {
      mockGetDocs.mockResolvedValue({
        docs: [{ id: 'cust-1', data: () => ({ name: '山田太郎', aliases: ['他人の別表記'] }) }],
      })
      const { useBulkImportCustomersWithActions } = await import('../useMasters')
      const { renderHook, act } = await import('@testing-library/react')
      const { QueryClient, QueryClientProvider } = await import('@tanstack/react-query')
      const React = await import('react')
      const wrapper = ({ children }: { children: React.ReactNode }) =>
        React.createElement(QueryClientProvider, { client: new QueryClient() }, children)

      const { result } = renderHook(() => useBulkImportCustomersWithActions(), { wrapper })
      await act(async () => {
        await result.current.mutateAsync([
          { data: { name: '澤村惠', furigana: 'サワムラメグミ' }, existingId: 'cust-1', action: 'add' },
        ])
      })

      const [, data] = mockSetDoc.mock.calls[0] as [unknown, Record<string, unknown>]
      expect(data.aliases).toEqual(['澤村惠'])
    })

    it('元の名前(originalName)が渡されたとき、正規化後の保存名と一致するなら別表記に残す(取込画面の実際の経路)', async () => {
      const { useBulkImportCustomersWithActions } = await import('../useMasters')
      const { renderHook, act } = await import('@testing-library/react')
      const { QueryClient, QueryClientProvider } = await import('@tanstack/react-query')
      const React = await import('react')
      const wrapper = ({ children }: { children: React.ReactNode }) =>
        React.createElement(QueryClientProvider, { client: new QueryClient() }, children)

      const { result } = renderHook(() => useBulkImportCustomersWithActions(), { wrapper })
      await act(async () => {
        await result.current.mutateAsync([
          // 取込画面は、照合時に name を正規化済みで渡し、元の表記は originalName に持ち回る
          { data: { name: '沢村恵', originalName: '澤村惠', furigana: 'サワムラメグミ' }, action: 'add' },
        ])
      })

      const [, data] = mockSetDoc.mock.calls[0] as [unknown, Record<string, unknown>]
      expect(data.name).toBe('沢村恵')
      expect(data.aliases).toEqual(['澤村惠'])
    })

    it('ID照合の行で、CSVの名前が別の名前(改名の試み)のときは、別表記に足さない(OCRの割り当てを変えない)', async () => {
      mockGetDocs.mockResolvedValue({
        docs: [{ id: 'cust-1', data: () => ({ name: '山田太郎', aliases: ['旧姓A'] }) }],
      })
      const { useBulkImportCustomersWithActions } = await import('../useMasters')
      const { renderHook, act } = await import('@testing-library/react')
      const { QueryClient, QueryClientProvider } = await import('@tanstack/react-query')
      const React = await import('react')
      const wrapper = ({ children }: { children: React.ReactNode }) =>
        React.createElement(QueryClientProvider, { client: new QueryClient() }, children)

      const { result } = renderHook(() => useBulkImportCustomersWithActions(), { wrapper })
      await act(async () => {
        await result.current.mutateAsync([
          // 名前は既存値に固定され、CSVに書かれていた別の名前は originalName に残る
          { data: { name: '山田太郎', originalName: '鈴木花子', furigana: 'ヤマダタロウ' }, existingId: 'cust-1', action: 'overwrite' },
        ])
      })

      const [, data] = mockUpdateDoc.mock.calls[0] as [unknown, Record<string, unknown>]
      expect('aliases' in data).toBe(false)
    })

    it('書き換わらない名前では、別表記を送信しない(既存の別表記を変更しない)', async () => {
      mockGetDocs.mockResolvedValue({
        docs: [{ id: 'cust-1', data: () => ({ name: '山田太郎', aliases: ['旧姓A'] }) }],
      })
      const { useBulkImportCustomersWithActions } = await import('../useMasters')
      const { renderHook, act } = await import('@testing-library/react')
      const { QueryClient, QueryClientProvider } = await import('@tanstack/react-query')
      const React = await import('react')
      const wrapper = ({ children }: { children: React.ReactNode }) =>
        React.createElement(QueryClientProvider, { client: new QueryClient() }, children)

      const { result } = renderHook(() => useBulkImportCustomersWithActions(), { wrapper })
      await act(async () => {
        await result.current.mutateAsync([
          { data: { name: '山田太郎', furigana: 'ヤマダタロウ' }, existingId: 'cust-1', action: 'overwrite' },
        ])
      })

      const [, data] = mockUpdateDoc.mock.calls[0] as [unknown, Record<string, unknown>]
      expect('aliases' in data).toBe(false)
    })

    it('途中の1件が失敗しても後続行は処理され、失敗行はfailedNamesに記録される', async () => {
      mockUpdateDoc.mockRejectedValueOnce(new Error('no document to update')).mockResolvedValueOnce(undefined)

      const { useBulkImportCustomersWithActions } = await import('../useMasters')
      const { renderHook, act } = await import('@testing-library/react')
      const { QueryClient, QueryClientProvider } = await import('@tanstack/react-query')
      const React = await import('react')
      const queryClient = new QueryClient()
      const wrapper = ({ children }: { children: React.ReactNode }) =>
        React.createElement(QueryClientProvider, { client: queryClient }, children)

      const { result } = renderHook(() => useBulkImportCustomersWithActions(), { wrapper })
      let importResult: Awaited<ReturnType<typeof result.current.mutateAsync>> | undefined
      await act(async () => {
        importResult = await result.current.mutateAsync([
          { data: { name: '失敗太郎', furigana: '' }, existingId: 'cust-fail', action: 'overwrite' },
          { data: { name: '成功太郎', furigana: '' }, existingId: 'cust-ok', action: 'overwrite' },
        ])
      })

      expect(mockUpdateDoc).toHaveBeenCalledTimes(2)
      expect(importResult?.failedNames).toEqual(['失敗太郎'])
      expect(importResult?.overwritten).toBe(1)
    })

    it('overwrite指定だがexistingIdが無い場合、addへ無警告フォールバックせずfailedNamesに記録される(silent-failure-hunter指摘の回帰)', async () => {
      const { useBulkImportCustomersWithActions } = await import('../useMasters')
      const { renderHook, act } = await import('@testing-library/react')
      const { QueryClient, QueryClientProvider } = await import('@tanstack/react-query')
      const React = await import('react')
      const queryClient = new QueryClient()
      const wrapper = ({ children }: { children: React.ReactNode }) =>
        React.createElement(QueryClientProvider, { client: queryClient }, children)

      const { result } = renderHook(() => useBulkImportCustomersWithActions(), { wrapper })
      let importResult: Awaited<ReturnType<typeof result.current.mutateAsync>> | undefined
      await act(async () => {
        importResult = await result.current.mutateAsync([
          { data: { name: '異常太郎', furigana: '' }, action: 'overwrite' }, // existingIdなし
        ])
      })

      expect(mockUpdateDoc).not.toHaveBeenCalled()
      expect(mockSetDoc).not.toHaveBeenCalled()
      expect(importResult?.failedNames).toEqual(['異常太郎'])
      expect(importResult?.added).toBe(0)
      expect(importResult?.overwritten).toBe(0)
    })
  })

  describe('事業所(bulkImportOfficesWithActions)', () => {
    it('overwriteでupdateDocが呼ばれ、空欄のnotes・aliasesは送信されない', async () => {
      const { useBulkImportOfficesWithActions } = await import('../useMasters')
      const { renderHook, act } = await import('@testing-library/react')
      const { QueryClient, QueryClientProvider } = await import('@tanstack/react-query')
      const React = await import('react')
      const queryClient = new QueryClient()
      const wrapper = ({ children }: { children: React.ReactNode }) =>
        React.createElement(QueryClientProvider, { client: queryClient }, children)

      const { result } = renderHook(() => useBulkImportOfficesWithActions(), { wrapper })
      await act(async () => {
        await result.current.mutateAsync([
          {
            data: { name: '〇〇訪問介護ステーション', shortName: '', aliases: '〇〇訪問介護|○○訪問介護' },
            existingId: 'office-1',
            action: 'overwrite',
          },
        ])
      })

      expect(mockUpdateDoc).toHaveBeenCalledTimes(1)
      expect(mockSetDoc).not.toHaveBeenCalled()
      const [, data] = mockUpdateDoc.mock.calls[0] as [unknown, Record<string, unknown>]
      expect(data.aliases).toEqual(['〇〇訪問介護', '○○訪問介護'])
      expect('shortName' in data).toBe(false)
      expect('notes' in data).toBe(false)
    })

    it('addは従来通りsetDocであること', async () => {
      const { useBulkImportOfficesWithActions } = await import('../useMasters')
      const { renderHook, act } = await import('@testing-library/react')
      const { QueryClient, QueryClientProvider } = await import('@tanstack/react-query')
      const React = await import('react')
      const queryClient = new QueryClient()
      const wrapper = ({ children }: { children: React.ReactNode }) =>
        React.createElement(QueryClientProvider, { client: queryClient }, children)

      const { result } = renderHook(() => useBulkImportOfficesWithActions(), { wrapper })
      await act(async () => {
        await result.current.mutateAsync([
          { data: { name: '新規事業所', shortName: '' }, action: 'add' },
        ])
      })

      expect(mockSetDoc).toHaveBeenCalledTimes(1)
      expect(mockUpdateDoc).not.toHaveBeenCalled()
    })

    it('途中の1件が失敗しても後続行は処理され、失敗行はfailedNamesに記録される', async () => {
      mockUpdateDoc.mockRejectedValueOnce(new Error('permission denied')).mockResolvedValueOnce(undefined)

      const { useBulkImportOfficesWithActions } = await import('../useMasters')
      const { renderHook, act } = await import('@testing-library/react')
      const { QueryClient, QueryClientProvider } = await import('@tanstack/react-query')
      const React = await import('react')
      const queryClient = new QueryClient()
      const wrapper = ({ children }: { children: React.ReactNode }) =>
        React.createElement(QueryClientProvider, { client: queryClient }, children)

      const { result } = renderHook(() => useBulkImportOfficesWithActions(), { wrapper })
      let importResult: Awaited<ReturnType<typeof result.current.mutateAsync>> | undefined
      await act(async () => {
        importResult = await result.current.mutateAsync([
          { data: { name: '失敗事業所', shortName: '' }, existingId: 'office-fail', action: 'overwrite' },
          { data: { name: '成功事業所', shortName: '' }, existingId: 'office-ok', action: 'overwrite' },
        ])
      })

      expect(mockUpdateDoc).toHaveBeenCalledTimes(2)
      expect(importResult?.failedNames).toEqual(['失敗事業所'])
      expect(importResult?.overwritten).toBe(1)
    })

    it('overwrite指定だがexistingIdが無い場合、addへ無警告フォールバックせずfailedNamesに記録される(silent-failure-hunter指摘の回帰)', async () => {
      const { useBulkImportOfficesWithActions } = await import('../useMasters')
      const { renderHook, act } = await import('@testing-library/react')
      const { QueryClient, QueryClientProvider } = await import('@tanstack/react-query')
      const React = await import('react')
      const queryClient = new QueryClient()
      const wrapper = ({ children }: { children: React.ReactNode }) =>
        React.createElement(QueryClientProvider, { client: queryClient }, children)

      const { result } = renderHook(() => useBulkImportOfficesWithActions(), { wrapper })
      let importResult: Awaited<ReturnType<typeof result.current.mutateAsync>> | undefined
      await act(async () => {
        importResult = await result.current.mutateAsync([
          { data: { name: '異常事業所', shortName: '' }, action: 'overwrite' }, // existingIdなし
        ])
      })

      expect(mockUpdateDoc).not.toHaveBeenCalled()
      expect(mockSetDoc).not.toHaveBeenCalled()
      expect(importResult?.failedNames).toEqual(['異常事業所'])
    })
  })

  describe('書類種別(bulkImportDocumentTypesWithActions)', () => {
    it('overwriteでupdateDocが呼ばれ、値がある別表記は送信される', async () => {
      const { useBulkImportDocumentTypesWithActions } = await import('../useMasters')
      const { renderHook, act } = await import('@testing-library/react')
      const { QueryClient, QueryClientProvider } = await import('@tanstack/react-query')
      const React = await import('react')
      const queryClient = new QueryClient()
      const wrapper = ({ children }: { children: React.ReactNode }) =>
        React.createElement(QueryClientProvider, { client: queryClient }, children)

      const { result } = renderHook(() => useBulkImportDocumentTypesWithActions(), { wrapper })
      await act(async () => {
        await result.current.mutateAsync([
          {
            data: { name: '介護保険被保険者証', dateMarker: '', category: '', keywords: '', aliases: '被保険者証|介護保険証' },
            action: 'overwrite',
          },
        ])
      })

      expect(mockUpdateDoc).toHaveBeenCalledTimes(1)
      expect(mockSetDoc).not.toHaveBeenCalled()
      const [, data] = mockUpdateDoc.mock.calls[0] as [unknown, Record<string, unknown>]
      expect(data.aliases).toEqual(['被保険者証', '介護保険証'])
      expect('dateMarker' in data).toBe(false)
      expect('category' in data).toBe(false)
      expect('keywords' in data).toBe(false)
    })

    it('addは従来通りsetDocであること', async () => {
      const { useBulkImportDocumentTypesWithActions } = await import('../useMasters')
      const { renderHook, act } = await import('@testing-library/react')
      const { QueryClient, QueryClientProvider } = await import('@tanstack/react-query')
      const React = await import('react')
      const queryClient = new QueryClient()
      const wrapper = ({ children }: { children: React.ReactNode }) =>
        React.createElement(QueryClientProvider, { client: queryClient }, children)

      const { result } = renderHook(() => useBulkImportDocumentTypesWithActions(), { wrapper })
      await act(async () => {
        await result.current.mutateAsync([
          { data: { name: '新規書類種別', dateMarker: '', category: '', keywords: '' }, action: 'add' },
        ])
      })

      expect(mockSetDoc).toHaveBeenCalledTimes(1)
      expect(mockUpdateDoc).not.toHaveBeenCalled()
    })

    it('途中の1件が失敗しても後続行は処理され、失敗行はfailedNamesに記録される', async () => {
      mockUpdateDoc.mockRejectedValueOnce(new Error('permission denied')).mockResolvedValueOnce(undefined)

      const { useBulkImportDocumentTypesWithActions } = await import('../useMasters')
      const { renderHook, act } = await import('@testing-library/react')
      const { QueryClient, QueryClientProvider } = await import('@tanstack/react-query')
      const React = await import('react')
      const queryClient = new QueryClient()
      const wrapper = ({ children }: { children: React.ReactNode }) =>
        React.createElement(QueryClientProvider, { client: queryClient }, children)

      const { result } = renderHook(() => useBulkImportDocumentTypesWithActions(), { wrapper })
      let importResult: Awaited<ReturnType<typeof result.current.mutateAsync>> | undefined
      await act(async () => {
        importResult = await result.current.mutateAsync([
          { data: { name: '失敗書類種別', dateMarker: '', category: '', keywords: '' }, action: 'overwrite' },
          { data: { name: '成功書類種別', dateMarker: '', category: '', keywords: '' }, action: 'overwrite' },
        ])
      })

      expect(mockUpdateDoc).toHaveBeenCalledTimes(2)
      expect(importResult?.failedNames).toEqual(['失敗書類種別'])
      expect(importResult?.overwritten).toBe(1)
    })
  })

  describe('ケアマネ(bulkImportCareManagersWithActions)', () => {
    it('overwriteは実doc ID(existingId)でupdateDocを呼ぶ(名前ではない)', async () => {
      const { useBulkImportCareManagersWithActions } = await import('../useMasters')
      const { renderHook, act } = await import('@testing-library/react')
      const { QueryClient, QueryClientProvider } = await import('@tanstack/react-query')
      const React = await import('react')
      const queryClient = new QueryClient()
      const wrapper = ({ children }: { children: React.ReactNode }) =>
        React.createElement(QueryClientProvider, { client: queryClient }, children)

      const { result } = renderHook(() => useBulkImportCareManagersWithActions(), { wrapper })
      await act(async () => {
        await result.current.mutateAsync([
          {
            data: { name: '佐藤花子', email: 'sato@example.com' },
            existingId: 'auto-generated-id-from-cli', // CLI(import-masters.js)由来の自動採番IDを模したフィクスチャ
            action: 'overwrite',
          },
        ])
      })

      expect(mockUpdateDoc).toHaveBeenCalledTimes(1)
      expect(mockSetDoc).not.toHaveBeenCalled()
      // doc()が実doc ID(existingId)で呼ばれていること(名前ではない)
      expect(mockDoc).toHaveBeenCalledWith(expect.anything(), 'masters/caremanagers/items', 'auto-generated-id-from-cli')
      const [, data] = mockUpdateDoc.mock.calls[0] as [unknown, Record<string, unknown>]
      expect(data.email).toBe('sato@example.com')
    })

    it('addは従来通り名前ベースのdocへsetDocすること', async () => {
      const { useBulkImportCareManagersWithActions } = await import('../useMasters')
      const { renderHook, act } = await import('@testing-library/react')
      const { QueryClient, QueryClientProvider } = await import('@tanstack/react-query')
      const React = await import('react')
      const queryClient = new QueryClient()
      const wrapper = ({ children }: { children: React.ReactNode }) =>
        React.createElement(QueryClientProvider, { client: queryClient }, children)

      const { result } = renderHook(() => useBulkImportCareManagersWithActions(), { wrapper })
      await act(async () => {
        await result.current.mutateAsync([
          { data: { name: '新規花子' }, action: 'add' },
        ])
      })

      expect(mockSetDoc).toHaveBeenCalledTimes(1)
      expect(mockUpdateDoc).not.toHaveBeenCalled()
    })

    it('overwrite指定だがexistingIdが無い場合、addへ無警告フォールバックせずfailedNamesに記録される(ケアマネはdoc IDがUI作成分/CLI作成分で混在するため、顧客・事業所と同様の防御が必要。pr-review-toolkit指摘の回帰)', async () => {
      const { useBulkImportCareManagersWithActions } = await import('../useMasters')
      const { renderHook, act } = await import('@testing-library/react')
      const { QueryClient, QueryClientProvider } = await import('@tanstack/react-query')
      const React = await import('react')
      const queryClient = new QueryClient()
      const wrapper = ({ children }: { children: React.ReactNode }) =>
        React.createElement(QueryClientProvider, { client: queryClient }, children)

      const { result } = renderHook(() => useBulkImportCareManagersWithActions(), { wrapper })
      let importResult: Awaited<ReturnType<typeof result.current.mutateAsync>> | undefined
      await act(async () => {
        importResult = await result.current.mutateAsync([
          { data: { name: '異常花子' }, action: 'overwrite' }, // existingIdなし
        ])
      })

      expect(mockUpdateDoc).not.toHaveBeenCalled()
      expect(mockSetDoc).not.toHaveBeenCalled()
      expect(importResult?.failedNames).toEqual(['異常花子'])
    })
  })
})
