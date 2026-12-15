/**
 * useDocumentVerification 単体テスト
 *
 * ADR-0022 Phase1、code-review指摘#42対応(2026-07-22):
 * markAsUnverified が Drive エクスポート状態(driveExportStatus等)をクリアしないと、
 * 訂正のために未確認へ戻し→再確認するフローで、driveExportTrigger.tsのクレーム
 * (driveExportStatus不在のdocのみ対象)が古い'exported'値を検知してスキップされ、
 * 二度と再エクスポートされなくなる。この回帰を防ぐテスト。
 *
 * Issue #1034 + codexレビュー指摘(P1、2026-09-23): markAsVerifiedはruntTransaction経由で
 * Firestoreから直前に再読込した最新データに対して確定判定・書込みを行う(モーダルを開いた
 * 時点のpropの`document`が古い可能性があるため)。テストのrunTransactionモックは、
 * `tx.get()`の戻り値を明示指定しない限りフックへ渡した`doc`をそのまま返す
 * (「再読込しても内容は変わっていない」通常ケースを既定値とする)。
 */

import { describe, it, expect, vi, beforeEach } from 'vitest'
import { renderHook, act } from '@testing-library/react'
import { deleteField, Timestamp } from 'firebase/firestore'
import type { Document } from '../../../../shared/types'

const mockUpdateDoc = vi.fn().mockResolvedValue(undefined)
const mockDoc = vi.fn().mockReturnValue({ id: 'doc-ref' })
const mockTxUpdate = vi.fn()
const mockTxSet = vi.fn()
const mockCollection = vi.fn().mockReturnValue({ id: 'editLogs-ref' })

// runTransactionのtx.get()が返す文書データ。nullなら「フックへ渡したdocument」を返す
// (通常ケース)。テストごとに上書きして「再読込したら中身が違っていた」競合を再現する。
let txGetOverride: Document | null = null
let txGetExists = true
const mockRunTransaction = vi.fn(async (_db: unknown, updateFn: (tx: unknown) => Promise<unknown>) => {
  const tx = {
    get: async (_ref: unknown) => ({
      exists: () => txGetExists,
      data: () => txGetOverride,
    }),
    update: (...args: unknown[]) => mockTxUpdate(...args),
    set: (...args: unknown[]) => mockTxSet(...args),
  }
  return await updateFn(tx)
})

vi.mock('firebase/firestore', async () => {
  const actual = await vi.importActual('firebase/firestore')
  return {
    ...actual,
    doc: (...args: unknown[]) => mockDoc(...args),
    updateDoc: (...args: unknown[]) => mockUpdateDoc(...args),
    collection: (...args: unknown[]) => mockCollection(...args),
    runTransaction: (...args: [unknown, (tx: unknown) => Promise<unknown>]) => mockRunTransaction(...args),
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

const mockToastWarning = vi.fn()
vi.mock('sonner', () => ({
  toast: { warning: (...args: unknown[]) => mockToastWarning(...args) },
}))

vi.mock('@tanstack/react-query', () => ({
  useQueryClient: () => ({
    invalidateQueries: vi.fn(),
  }),
}))

const mockUpdateDocumentInListCache = vi.fn()
const mockMarkDocumentsInfiniteVariantsDirty = vi.fn()
const mockInvalidateGroupQueries = vi.fn()
vi.mock('../useDocuments', () => ({
  updateDocumentInListCache: (...args: unknown[]) => mockUpdateDocumentInListCache(...args),
  markDocumentsInfiniteVariantsDirty: (...args: unknown[]) => mockMarkDocumentsInfiniteVariantsDirty(...args),
  invalidateGroupQueries: (...args: unknown[]) => mockInvalidateGroupQueries(...args),
  getDriveExportClearFields: vi.fn(() => {
    const df = deleteField()
    return {
      driveExportStatus: df,
      driveExportedAt: df,
      driveExportError: df,
      driveExportRunId: df,
    }
  }),
}))

// fetchFreshCustomerIdentityLookup()のモック。codexレビュー指摘(P1・2回目)対応で
// markAsVerifiedが確定判定の直前にこれを呼ぶようになったため、テストごとに
// `freshLookupOverride`を設定してマスター内容を差し替える(既定はマスター0件)。
let freshLookupOverride: { sameNameCollisionNames: ReadonlySet<string>; customerMasterNameById: ReadonlyMap<string, string | null> } = {
  sameNameCollisionNames: new Set(),
  customerMasterNameById: new Map(),
}
const mockFetchFreshCustomerIdentityLookup = vi.fn(async () => freshLookupOverride)

vi.mock('../useMasters', () => ({
  fetchFreshCustomerIdentityLookup: () => mockFetchFreshCustomerIdentityLookup(),
}))

import { useDocumentVerification } from '../useDocumentVerification'
import type { CustomerIdentityLookup } from '../useMasters'

const makeDocument = (overrides: Partial<Document> = {}): Document => ({
  id: 'doc-001',
  processedAt: Timestamp.now(),
  fileId: 'file-001',
  fileName: 'test.pdf',
  mimeType: 'application/pdf',
  ocrResult: '',
  documentType: '請求書',
  customerName: '田村 勝義',
  officeName: 'テスト事業所',
  fileUrl: 'gs://bucket/test.pdf',
  fileDate: Timestamp.now(),
  isDuplicateCustomer: false,
  totalPages: 1,
  targetPageNumber: 1,
  status: 'processed',
  verified: false,
  ...overrides,
})

/** markAsVerifiedのtx.update()に渡された更新データを取得するヘルパー。 */
function getTxUpdateData(): Record<string, unknown> {
  return mockTxUpdate.mock.calls[0]?.[1] as Record<string, unknown>
}

describe('useDocumentVerification', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    txGetOverride = null
    txGetExists = true
    freshLookupOverride = { sameNameCollisionNames: new Set(), customerMasterNameById: new Map() }
  })

  describe('markAsUnverified (#42: Drive状態クリア)', () => {
    it('updateDocにDrive系4フィールド(deleteField sentinel)が含まれる', async () => {
      const doc = makeDocument({ verified: true })
      txGetOverride = doc
      const { result } = renderHook(() => useDocumentVerification(doc))

      await act(async () => {
        await result.current.markAsUnverified()
      })

      expect(mockUpdateDoc).toHaveBeenCalledTimes(1)
      const updateData = mockUpdateDoc.mock.calls[0]?.[1] as Record<string, unknown>
      expect(deleteField().isEqual(updateData.driveExportStatus as ReturnType<typeof deleteField>)).toBe(true)
      expect(deleteField().isEqual(updateData.driveExportedAt as ReturnType<typeof deleteField>)).toBe(true)
      expect(deleteField().isEqual(updateData.driveExportError as ReturnType<typeof deleteField>)).toBe(true)
      expect(deleteField().isEqual(updateData.driveExportRunId as ReturnType<typeof deleteField>)).toBe(true)
    })

    it('driveFileId は含まない(旧Driveファイルへの参照を保持する必要があるため)', async () => {
      const doc = makeDocument({ verified: true })
      txGetOverride = doc
      const { result } = renderHook(() => useDocumentVerification(doc))

      await act(async () => {
        await result.current.markAsUnverified()
      })

      const updateData = mockUpdateDoc.mock.calls[0]?.[1] as Record<string, unknown>
      expect('driveFileId' in updateData).toBe(false)
    })

    it('verified/verifiedBy/verifiedAt/updatedAtの既存フィールドも引き続き更新される(回帰防止)', async () => {
      const doc = makeDocument({ verified: true })
      txGetOverride = doc
      const { result } = renderHook(() => useDocumentVerification(doc))

      await act(async () => {
        await result.current.markAsUnverified()
      })

      const updateData = mockUpdateDoc.mock.calls[0]?.[1] as Record<string, unknown>
      expect(updateData.verified).toBe(false)
      expect(updateData.verifiedBy).toBeNull()
      expect(updateData.verifiedAt).toBeNull()
      expect(updateData.updatedAt).toBe('SERVER_TIMESTAMP')
    })
  })

  describe('markAsVerified (Drive状態は触らない、変更不要範囲の確認)', () => {
    it('tx.updateにDrive系フィールドを含めない(未確認→確認済みではDrive状態は既にクリア済みの前提)', async () => {
      const doc = makeDocument({ verified: false })
      txGetOverride = doc
      const { result } = renderHook(() => useDocumentVerification(doc))

      await act(async () => {
        await result.current.markAsVerified()
      })

      expect(mockRunTransaction).toHaveBeenCalledTimes(1)
      expect(mockTxUpdate).toHaveBeenCalledTimes(1)
      const updateData = getTxUpdateData()
      expect('driveExportStatus' in updateData).toBe(false)
      expect('driveExportedAt' in updateData).toBe(false)
      expect('driveExportError' in updateData).toBe(false)
      expect('driveExportRunId' in updateData).toBe(false)
    })
  })

  describe('markAsVerified: 分割元は確認済みにしない(Drive出力の起動を防ぐ)', () => {
    it('トランザクション内で読み直した status が split なら何も書かず false を返す(モーダルを開いた後に分割された場合も含む)', async () => {
      // 画面上の document は processed でも、トランザクション内の最新状態が split
      const shown = makeDocument({ verified: false, status: 'processed' })
      txGetOverride = makeDocument({ verified: false, status: 'split' })
      const { result } = renderHook(() => useDocumentVerification(shown))

      let ok: boolean | undefined
      await act(async () => {
        ok = await result.current.markAsVerified()
      })

      expect(ok).toBe(false)
      expect(mockTxUpdate).not.toHaveBeenCalled()
    })
  })

  // 2026-09-08追記(second-opinionレビュー指摘、Firestore読み取り過大バグ修正):
  // この書類がdocumentsInfiniteのどのvariantにもキャッシュされていない場合(グループ
  // 表示やdeep linkから開いた場合等)、updateDocumentInListCacheのパッチは無言のno-opに
  // なる。また確認状態の変更はdocumentStatsに反映されないクライアント側フィルタ
  // (「未確認のみ表示」)対象のため、markDocumentsInfiniteVariantsDirtyを呼ばない限り
  // 更新バナーの検知シグナルが一切発火しない回帰テスト。
  describe('markDocumentsInfiniteVariantsDirtyの呼び出し(更新バナー検知シグナル)', () => {
    it('markAsVerified成功時、確認・ロールバックいずれの経路でもdirty化する', async () => {
      const doc = makeDocument({ verified: false })
      txGetOverride = doc
      const { result } = renderHook(() => useDocumentVerification(doc))

      await act(async () => {
        await result.current.markAsVerified()
      })

      expect(mockMarkDocumentsInfiniteVariantsDirty).toHaveBeenCalled()
    })

    it('markAsUnverified成功時もdirty化する', async () => {
      const doc = makeDocument({ verified: true })
      txGetOverride = doc
      const { result } = renderHook(() => useDocumentVerification(doc))

      await act(async () => {
        await result.current.markAsUnverified()
      })

      expect(mockMarkDocumentsInfiniteVariantsDirty).toHaveBeenCalled()
    })
  })

  // 2026-09-08追記(second-opinionレビュー指摘): 楽観的更新(optimisticUpdate、内部で
  // updateDocumentInListCache/markDocumentsInfiniteVariantsDirtyを呼ぶ)がtryブロックの
  // 外にあると、これらが例外を投げた場合にfinally(isUpdatingのリセット)が実行されず、
  // 確認トグルが永久disabledになる回帰テスト。
  describe('optimisticUpdate失敗時もisUpdatingが固着しない', () => {
    it('markAsVerified: 楽観的更新(updateDocumentInListCache)が例外を投げても、isUpdatingがfalseに戻りfalseを返す(rejectしない)', async () => {
      mockUpdateDocumentInListCache.mockImplementationOnce(() => {
        throw new Error('unexpected cache error')
      })
      const doc = makeDocument({ verified: false })
      txGetOverride = doc
      const { result } = renderHook(() => useDocumentVerification(doc))

      let returned: boolean | undefined
      await act(async () => {
        returned = await result.current.markAsVerified()
      })

      // tryブロック内に移動したため例外はcatchで捕捉され、finally(isUpdating=false)が
      // 必ず実行される。ここでrejectしてしまう(=finallyがスキップされる)のが
      // 修正前の不具合だった。
      expect(returned).toBe(false)
      expect(result.current.isUpdating).toBe(false)
      // Firestoreへの書込み自体は行われていないはず(optimisticUpdate段階で失敗したため)
      expect(mockRunTransaction).not.toHaveBeenCalled()
    })

    it('markAsUnverified: 楽観的更新(updateDocumentInListCache)が例外を投げても、isUpdatingがfalseに戻りfalseを返す(rejectしない)', async () => {
      mockUpdateDocumentInListCache.mockImplementationOnce(() => {
        throw new Error('unexpected cache error')
      })
      const doc = makeDocument({ verified: true })
      txGetOverride = doc
      const { result } = renderHook(() => useDocumentVerification(doc))

      let returned: boolean | undefined
      await act(async () => {
        returned = await result.current.markAsUnverified()
      })

      expect(returned).toBe(false)
      expect(result.current.isUpdating).toBe(false)
      expect(mockUpdateDoc).not.toHaveBeenCalled()
    })
  })

  // Issue #1034: 「確認済み」にする操作がcustomerConfirmed/officeConfirmedも
  // 同時に確定するようになった(shared/confirmOnVerify.ts経由)。
  describe('markAsVerified (#1034: 確定フラグの統合)', () => {
    const readyLookup: CustomerIdentityLookup = {
      isReady: true,
      sameNameCollisionNames: new Set(),
      customerMasterNameById: new Map([['customer-1', '田村 勝義']]),
    }

    // codexレビュー指摘(P2、5回目、2026-09-23): 以前はidentityLookup.isReady(useCustomers()
    // キャッシュの初回ロード完了)がfalseの間、確定判定を丸ごとスキップしていた。しかし
    // 単体トグルは一括確認済みと違いこの間disabledにならず、ユーザーが気付かないまま
    // verifiedのみ更新されてしまう恐れがあった。fetchFreshCustomerIdentityLookup()は
    // キャッシュを経由しない独立取得のため、isReadyの状態に関わらず常に呼び出す設計に
    // 変更した(そのため本フックはidentityLookupを引数に取らなくなった)。ここでは
    // フレッシュ取得自体が失敗した場合のフォールバック(verifiedのみ更新、クラッシュしない)
    // を検証する。
    it('fetchFreshCustomerIdentityLookupが失敗した場合はverifiedのみ更新し、確定フラグは書き込まない(失敗をもみ消さない)', async () => {
      mockFetchFreshCustomerIdentityLookup.mockRejectedValueOnce(new Error('network error'))
      const doc = makeDocument({ verified: false, customerId: 'customer-1' })
      txGetOverride = doc
      const { result } = renderHook(() => useDocumentVerification(doc))

      let returned: boolean | undefined
      await act(async () => {
        returned = await result.current.markAsVerified()
      })

      expect(returned).toBe(true)
      const updateData = getTxUpdateData()
      expect(updateData.verified).toBe(true)
      expect('customerConfirmed' in updateData).toBe(false)
      expect('officeConfirmed' in updateData).toBe(false)
      expect(mockTxSet).not.toHaveBeenCalled()
    })

    // Issue #1042: 上記の「確定フラグがサイレントにスキップされる」問題自体はそのまま
    // (fail-closed設計のため意図的)だが、console.errorのみでユーザーに一切通知されない点が
    // バグだった。markAsVerifiedはtrue(成功)を返しつつ、非ブロッキングの警告をerror状態に
    // 出すことで、モーダルの既存バナー表示経路(DocumentDetailModal.tsxのverifyError)経由で
    // ユーザーが気付けるようにする。
    describe('確定判定スキップ時のユーザー通知(Issue #1042)', () => {
      it('fetchFreshCustomerIdentityLookupが失敗し、確定していないフィールドがある場合は警告を出す(成功はtrueのまま)', async () => {
        mockFetchFreshCustomerIdentityLookup.mockRejectedValueOnce(new Error('network error'))
        const doc = makeDocument({
          verified: false,
          customerId: 'customer-1',
          customerConfirmed: false,
          officeConfirmed: false,
        })
        txGetOverride = doc
        const { result } = renderHook(() => useDocumentVerification(doc))

        let returned: boolean | undefined
        await act(async () => {
          returned = await result.current.markAsVerified()
        })

        expect(returned).toBe(true)
        expect(result.current.error).toBe(
          '確認済みにしましたが、利用者/事業所マスターの取得に失敗したため確定処理はスキップされました。再実行してください'
        )
        // codex review指摘(P2): 「確認済みにして閉じる/ダウンロード」フローはmarkAsVerified()
        // 直後にモーダルを閉じるため、error状態のインラインバナー(モーダル内)だけでは
        // ユーザーが見る前に消えてしまう。モーダルの開閉に関わらず気付けるtoastも出す。
        expect(mockToastWarning).toHaveBeenCalledWith(
          '確認済みにしましたが、利用者/事業所マスターの取得に失敗したため確定処理はスキップされました。再実行してください'
        )
      })

      it('取得成功時は警告を出さない(errorはnullのまま、toastも呼ばない)', async () => {
        const doc = makeDocument({
          verified: false,
          customerId: 'customer-1',
          customerConfirmed: false,
          officeConfirmed: false,
        })
        txGetOverride = doc
        freshLookupOverride = readyLookup
        const { result } = renderHook(() => useDocumentVerification(doc))

        await act(async () => {
          await result.current.markAsVerified()
        })

        expect(result.current.error).toBeNull()
        expect(mockToastWarning).not.toHaveBeenCalled()
      })

      it('取得失敗でも、顧客/事業所とも既に確定済みの書類では警告を出さない(何も変わらないため実害なし)', async () => {
        mockFetchFreshCustomerIdentityLookup.mockRejectedValueOnce(new Error('network error'))
        const doc = makeDocument({
          verified: false,
          customerId: 'customer-1',
          customerConfirmed: true,
          officeConfirmed: true,
        })
        txGetOverride = doc
        const { result } = renderHook(() => useDocumentVerification(doc))

        let returned: boolean | undefined
        await act(async () => {
          returned = await result.current.markAsVerified()
        })

        expect(returned).toBe(true)
        expect(result.current.error).toBeNull()
        expect(mockToastWarning).not.toHaveBeenCalled()
      })

      // pr-test-analyzerレビュー指摘: customerConfirmed/officeConfirmedの境界値
      // (「片方だけtrue」)が未テストだった(CLAUDE.md「境界値を必ず含める」MUST)。
      it('取得失敗時、顧客/事業所の片方のみ確定済みでも警告を出す(境界値: 両方trueでなければ警告)', async () => {
        mockFetchFreshCustomerIdentityLookup.mockRejectedValueOnce(new Error('network error'))
        const doc = makeDocument({
          verified: false,
          customerId: 'customer-1',
          customerConfirmed: true,
          officeConfirmed: false,
        })
        txGetOverride = doc
        const { result } = renderHook(() => useDocumentVerification(doc))

        let returned: boolean | undefined
        await act(async () => {
          returned = await result.current.markAsVerified()
        })

        expect(returned).toBe(true)
        expect(result.current.error).not.toBeNull()
        expect(mockToastWarning).toHaveBeenCalledTimes(1)
      })

      // silent-failure-hunterレビュー指摘(MEDIUM)の修正確認: 「既に両方確定済みか」の判定は
      // モーダルを開いた時点のstale propではなく、トランザクション内で再読込した最新状態
      // (freshDoc)を基準にする。再処理操作はcustomerConfirmed/officeConfirmedをfalseへ
      // 戻す既存パスがあるため、propとFirestore側の最新状態が食い違いうる。
      it('propは両方確定済みでも、トランザクション内で読み込んだ最新状態が未確定なら警告を出す(stale prop対応、MEDIUM修正の回帰テスト)', async () => {
        mockFetchFreshCustomerIdentityLookup.mockRejectedValueOnce(new Error('network error'))
        // フックへ渡すdocument(モーダルを開いた時点のprop)は両方確定済みに見える。
        const staleDoc = makeDocument({
          verified: false,
          customerId: 'customer-1',
          customerConfirmed: true,
          officeConfirmed: true,
        })
        // しかしFirestore側は、他者の再処理操作等で既にofficeConfirmedがfalseへ
        // リセットされている(propとは食い違う)。
        txGetOverride = makeDocument({
          verified: false,
          customerId: 'customer-1',
          customerConfirmed: true,
          officeConfirmed: false,
        })
        const { result } = renderHook(() => useDocumentVerification(staleDoc))

        let returned: boolean | undefined
        await act(async () => {
          returned = await result.current.markAsVerified()
        })

        expect(returned).toBe(true)
        // staleなdocument propの値(両方true)だけで判定していれば警告は出ないはずだった。
        expect(result.current.error).not.toBeNull()
        expect(mockToastWarning).toHaveBeenCalledTimes(1)
      })
    })

    it('同姓同名でない有効な顧客・事業所名ならcustomerConfirmed/officeConfirmedもtrueにする', async () => {
      const doc = makeDocument({ verified: false, customerId: 'customer-1' })
      txGetOverride = doc
      freshLookupOverride = readyLookup
      const { result } = renderHook(() => useDocumentVerification(doc))

      await act(async () => {
        await result.current.markAsVerified()
      })

      const updateData = getTxUpdateData()
      expect(updateData.customerConfirmed).toBe(true)
      expect(updateData.confirmedBy).toBe('user-001')
      expect(updateData.officeConfirmed).toBe(true)
      expect(updateData.officeConfirmedBy).toBe('user-001')
      // 監査ログ(editLogs)も同一トランザクション内でtx.set()される(Issue #398と同じ規約)
      expect(mockTxSet).toHaveBeenCalledTimes(2)
    })

    it('同姓同名の顧客は確定しない(ADR-0022の安全装置を維持)', async () => {
      const collisionLookup: CustomerIdentityLookup = {
        isReady: true,
        sameNameCollisionNames: new Set(['田村 勝義']),
        customerMasterNameById: new Map([['customer-1', '田村 勝義']]),
      }
      const doc = makeDocument({ verified: false, customerId: 'customer-1' })
      txGetOverride = doc
      freshLookupOverride = collisionLookup
      const { result } = renderHook(() => useDocumentVerification(doc))

      await act(async () => {
        await result.current.markAsVerified()
      })

      const updateData = getTxUpdateData()
      expect('customerConfirmed' in updateData).toBe(false)
      // 事業所側は顧客の同姓同名と無関係に確定される
      expect(updateData.officeConfirmed).toBe(true)
    })

    it('customerId・customerName・officeId・officeNameは更新データに含まれない', async () => {
      const doc = makeDocument({ verified: false, customerId: 'customer-1' })
      txGetOverride = doc
      freshLookupOverride = readyLookup
      const { result } = renderHook(() => useDocumentVerification(doc))

      await act(async () => {
        await result.current.markAsVerified()
      })

      const updateData = getTxUpdateData()
      for (const key of ['customerId', 'customerName', 'officeId', 'officeName']) {
        expect(key in updateData).toBe(false)
      }
    })

    it('既にcustomerConfirmed:trueの書類は再確定しない(already-confirmedでskip)', async () => {
      const doc = makeDocument({
        verified: false,
        customerId: 'customer-1',
        customerConfirmed: true,
        officeConfirmed: false,
      })
      txGetOverride = doc
      freshLookupOverride = readyLookup
      const { result } = renderHook(() => useDocumentVerification(doc))

      await act(async () => {
        await result.current.markAsVerified()
      })

      const updateData = getTxUpdateData()
      expect('customerConfirmed' in updateData).toBe(false)
      expect(updateData.officeConfirmed).toBe(true)
    })

    // codexレビュー指摘(P2、2026-09-23、修正済み): editLogsの書込み(tx.set)がドキュメント本体の
    // 更新(tx.update)と同一トランザクションに含まれるため、監査ログ書込みが失敗すると
    // トランザクション全体が失敗し、Firestoreの状態とUIの食い違いは発生しない
    // (以前はupdateDoc成功後に独立したaddDocが失敗しうる構造だった)。
    it('トランザクションが失敗した場合はverifiedのみロールバックし、確定フラグは書き込まれていない', async () => {
      mockRunTransaction.mockRejectedValueOnce(new Error('transaction failed'))
      const doc = makeDocument({ verified: false, customerId: 'customer-1' })
      txGetOverride = doc
      const { result } = renderHook(() => useDocumentVerification(doc))

      let returned: boolean | undefined
      await act(async () => {
        returned = await result.current.markAsVerified()
      })

      expect(returned).toBe(false)
      // 最後の呼び出し(catchでのロールバック)がverifiedをfalseへ戻していること
      const lastCall = mockUpdateDocumentInListCache.mock.calls.at(-1)
      const rollbackPatch = lastCall?.[2] as Record<string, unknown>
      expect(rollbackPatch.verified).toBe(false)
    })

    // codexレビュー指摘(P1、2026-09-23): モーダルを開いた時点のpropの`document`が古い場合、
    // トランザクション内でFirestoreから再読込した最新データを使って判定すること
    // (古いスナップショットのまま確定してしまわないこと)を検証する。
    it('propのdocumentが古くても、トランザクション内で再読込した最新データで確定可否を判定する(P1回帰テスト)', async () => {
      // フックへ渡すdocumentは「同姓同名なし」の状態(確定できそうに見える)。
      const staleDoc = makeDocument({ verified: false, customerId: 'customer-1', customerName: '田村 勝義' })
      // しかしFirestore側は既に同姓同名の別名に変更されている(他者による編集を想定)。
      txGetOverride = makeDocument({
        verified: false,
        customerId: 'customer-1',
        customerName: '鈴木花子',
        officeName: '未判定',
      })
      const collisionOnFreshRead: CustomerIdentityLookup = {
        isReady: true,
        sameNameCollisionNames: new Set(['鈴木花子']),
        customerMasterNameById: new Map([['customer-1', '鈴木花子']]),
      }
      freshLookupOverride = collisionOnFreshRead
      const { result } = renderHook(() => useDocumentVerification(staleDoc))

      await act(async () => {
        await result.current.markAsVerified()
      })

      const updateData = getTxUpdateData()
      // 最新データ(鈴木花子、同姓同名あり)で判定した結果、顧客側は確定されない。
      // 古いプロパティ(田村勝義、同姓同名なし)のまま判定していれば誤って確定していたはず。
      expect('customerConfirmed' in updateData).toBe(false)
      // 事業所側も最新データ(未判定=invalid-name)で判定されるため確定されない。
      expect('officeConfirmed' in updateData).toBe(false)
    })

    // codexレビュー指摘(P1、2回目、2026-09-23): 文書自体はtx.get()で再読込していても、
    // 同姓同名判定に使う顧客マスター側がuseCustomers()のキャッシュ(最大5分古い)のままだと、
    // 直近に追加された同姓同名マスターを見逃して誤確定してしまう。fetchFreshCustomerIdentityLookup()
    // (キャッシュを経由しない新規取得)の結果を使っていることを検証する。
    it('fetchFreshCustomerIdentityLookupが返す同姓同名情報が確定判定にそのまま使われる(マスター鮮度のP1回帰テスト)', async () => {
      const doc = makeDocument({ verified: false, customerId: 'customer-1', customerName: '田村 勝義' })
      txGetOverride = doc // 文書自体は最新
      // 直前に新規取得したマスター一覧(フレッシュ取得)で、同姓同名マスターが判明している。
      freshLookupOverride = {
        sameNameCollisionNames: new Set(['田村 勝義']),
        customerMasterNameById: new Map([['customer-1', '田村 勝義']]),
      }
      const { result } = renderHook(() => useDocumentVerification(doc))

      await act(async () => {
        await result.current.markAsVerified()
      })

      expect(mockFetchFreshCustomerIdentityLookup).toHaveBeenCalled()
      const updateData = getTxUpdateData()
      // フレッシュ取得の同姓同名情報が使われていれば確定しない。
      expect('customerConfirmed' in updateData).toBe(false)
    })

    // codexレビュー指摘(P2、5回目、2026-09-23): グループ表示(担当CM別・利用者別)を
    // 開いたまま詳細モーダルで確認済みにすると、customerConfirmed/officeConfirmedの
    // 変更がgroupDocuments系キャッシュ(staleTime:Infinity)に反映されず古いバッジが
    // 残り続けていた。他の単体書類更新と同じくinvalidateGroupQueriesを呼ぶことを検証する。
    it('成功時にinvalidateGroupQueriesを呼び、グループ表示キャッシュをdirty化する', async () => {
      const doc = makeDocument({ verified: false, customerId: 'customer-1' })
      txGetOverride = doc
      freshLookupOverride = readyLookup
      const { result } = renderHook(() => useDocumentVerification(doc))

      await act(async () => {
        await result.current.markAsVerified()
      })

      expect(mockInvalidateGroupQueries).toHaveBeenCalledTimes(1)
    })
  })
})
