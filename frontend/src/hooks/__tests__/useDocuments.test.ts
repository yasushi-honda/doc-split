/**
 * firestoreToDocument 単体テスト
 *
 * TDD: 事業所同名対応バグ修正の検証
 * - officeConfirmed / officeCandidates フィールドが正しく変換されること
 */

import { describe, it, expect, vi } from 'vitest'
import type { QueryClient } from '@tanstack/react-query'
import { deleteField, Timestamp } from 'firebase/firestore'
import {
  firestoreToDocument,
  normalizeSummary,
  getReprocessClearFields,
  getReprocessDetailClearFields,
  getDriveExportClearFields,
  resolveDetailFields,
  computeDocumentRefetchInterval,
  applySearchTextFilter,
  invalidateDocumentAndGroupQueries,
  resetDocumentsInfiniteToFirstPage,
  documentsInfiniteQueryKey,
  markDocumentsInfiniteVariantsDirty,
  markDocumentsInfiniteStale,
  isDocumentsInfiniteVariantDirty,
  clearDocumentsInfiniteVariantDirty,
  resolveStatusConstraintValues,
  isSplitDocument,
  isReprocessBlockedStatus,
  excludeSplitIds,
  actionableSelectedIds,
} from '../useDocuments'
import type { Document } from '@shared/types'

describe('firestoreToDocument', () => {
  // 基本フィールドのモックデータ
  const baseFirestoreData = {
    processedAt: Timestamp.now(),
    fileId: 'file-001',
    fileName: 'test.pdf',
    mimeType: 'application/pdf',
    ocrResult: 'OCR結果テキスト',
    documentType: '請求書',
    customerName: '山田太郎',
    officeName: 'テスト事業所',
    fileUrl: 'gs://bucket/test.pdf',
    fileDate: Timestamp.now(),
    isDuplicateCustomer: false,
    totalPages: 1,
    targetPageNumber: 1,
    status: 'processed',
  }

  describe('基本フィールド変換', () => {
    it('IDと基本フィールドを正しく変換する', () => {
      const result = firestoreToDocument('doc-001', baseFirestoreData)

      expect(result.id).toBe('doc-001')
      expect(result.fileName).toBe('test.pdf')
      expect(result.customerName).toBe('山田太郎')
      expect(result.officeName).toBe('テスト事業所')
      expect(result.status).toBe('processed')
    })

    // ADR-0018 Phase B (Issue #547, #178教訓): ocrExcerptがfirestoreToDocument()で
    // マッピングされないと、Functions側が書込んでもFEで永久に読めなくなる
    it('ocrExcerpt を正しく変換する (ADR-0018 Phase B)', () => {
      const data = { ...baseFirestoreData, ocrExcerpt: '抜粋テキスト' }
      const result = firestoreToDocument('doc-001', data)
      expect(result.ocrExcerpt).toBe('抜粋テキスト')
    })

    it('ocrExcerpt が未設定の場合は undefined', () => {
      const result = firestoreToDocument('doc-001', baseFirestoreData)
      expect(result.ocrExcerpt).toBeUndefined()
    })

    // ADR-0022 Phase1 (code-review xhigh CONFIRMED指摘対応、#178教訓): Drive系5フィールドが
    // firestoreToDocument()でマッピングされないと、Functions側が書込んでもFEで永久に読めなくなる
    it('Google Drive エクスポート状態(driveExportStatus等)を正しく変換する (ADR-0022 Phase1)', () => {
      const data = {
        ...baseFirestoreData,
        driveExportStatus: 'exported',
        driveFileId: 'drive-file-id-1',
        driveExportedAt: Timestamp.now(),
        driveExportError: null,
        driveExportRunId: 'run-id-1',
        driveExportErrorKind: 'transient',
      }
      const result = firestoreToDocument('doc-001', data)
      expect(result.driveExportStatus).toBe('exported')
      expect(result.driveFileId).toBe('drive-file-id-1')
      expect(result.driveExportedAt).toBe(data.driveExportedAt)
      expect(result.driveExportError).toBeNull()
      expect(result.driveExportRunId).toBe('run-id-1')
      expect(result.driveExportErrorKind).toBe('transient')
    })

    it('Drive系フィールドが未設定の場合は undefined', () => {
      const result = firestoreToDocument('doc-001', baseFirestoreData)
      expect(result.driveExportStatus).toBeUndefined()
      expect(result.driveFileId).toBeUndefined()
      expect(result.driveExportedAt).toBeUndefined()
      expect(result.driveExportError).toBeUndefined()
      expect(result.driveExportRunId).toBeUndefined()
      expect(result.driveExportErrorKind).toBeUndefined()
    })

    // ADR-0027 PR4c: 要約7フィールドがfirestoreToDocument()でマッピングされないと、
    // generateSummaryBatch/regenerateSummaryが書込んでもFEで永久に読めなくなる(#178教訓)
    it('AI要約の状態フィールド7件を正しく変換する (ADR-0027 PR4c)', () => {
      const data = {
        ...baseFirestoreData,
        summaryState: 'pending',
        summaryRunId: 'run-id-1',
        summaryStateUpdatedAt: Timestamp.now(),
        summaryError: 'エラーメッセージ',
        summaryErrorKind: 'quota',
        summaryProvider: 'sarashina',
        summaryAttemptCount: 2,
      }
      const result = firestoreToDocument('doc-001', data)
      expect(result.summaryState).toBe('pending')
      expect(result.summaryRunId).toBe('run-id-1')
      expect(result.summaryStateUpdatedAt).toBe(data.summaryStateUpdatedAt)
      expect(result.summaryError).toBe('エラーメッセージ')
      expect(result.summaryErrorKind).toBe('quota')
      expect(result.summaryProvider).toBe('sarashina')
      expect(result.summaryAttemptCount).toBe(2)
    })

    it('summaryAttemptCount: 0 (falsy値)を正しく変換する (ADR-0027 PR4c、pr-test-analyzer指摘)', () => {
      const result = firestoreToDocument('doc-001', { ...baseFirestoreData, summaryAttemptCount: 0 })
      expect(result.summaryAttemptCount).toBe(0)
    })

    // 手動依頼の印(summaryManualRequestedAt)。マッピング漏れだとポーリング短縮の判定が常に偽になる(#178教訓)
    it('summaryManualRequestedAt(Timestamp)を変換し、未設定ならundefined、nullはnullのまま保持する', () => {
      const ts = Timestamp.now()
      expect(firestoreToDocument('doc-001', { ...baseFirestoreData, summaryManualRequestedAt: ts }).summaryManualRequestedAt).toBe(ts)
      expect(firestoreToDocument('doc-001', baseFirestoreData).summaryManualRequestedAt).toBeUndefined()
      expect(
        firestoreToDocument('doc-001', { ...baseFirestoreData, summaryManualRequestedAt: null }).summaryManualRequestedAt
      ).toBeNull()
    })

    it('AI要約の状態フィールド7件が未設定の場合は undefined (ADR-0027 PR4c)', () => {
      const result = firestoreToDocument('doc-001', baseFirestoreData)
      expect(result.summaryState).toBeUndefined()
      expect(result.summaryRunId).toBeUndefined()
      expect(result.summaryStateUpdatedAt).toBeUndefined()
      expect(result.summaryError).toBeUndefined()
      expect(result.summaryErrorKind).toBeUndefined()
      expect(result.summaryProvider).toBeUndefined()
      expect(result.summaryAttemptCount).toBeUndefined()
    })
  })

  describe('顧客確定フィールド（Phase 7）', () => {
    it('customerConfirmed: true を正しく変換する', () => {
      const data = {
        ...baseFirestoreData,
        customerId: 'customer-001',
        customerConfirmed: true,
        confirmedBy: 'user-001',
        confirmedAt: Timestamp.now(),
      }

      const result = firestoreToDocument('doc-001', data)

      expect(result.customerConfirmed).toBe(true)
      expect(result.customerId).toBe('customer-001')
      expect(result.confirmedBy).toBe('user-001')
    })

    it('customerConfirmed: false を正しく変換する', () => {
      const data = {
        ...baseFirestoreData,
        customerConfirmed: false,
        customerCandidates: [
          { customerId: 'c-001', customerName: '山田太郎A', score: 90 },
          { customerId: 'c-002', customerName: '山田太郎B', score: 85 },
        ],
      }

      const result = firestoreToDocument('doc-001', data)

      expect(result.customerConfirmed).toBe(false)
      expect(result.customerCandidates).toHaveLength(2)
      expect(result.customerCandidates?.[0]?.customerName).toBe('山田太郎A')
    })

    it('customerConfirmed が undefined の場合も正しく処理する', () => {
      const result = firestoreToDocument('doc-001', baseFirestoreData)

      expect(result.customerConfirmed).toBeUndefined()
    })
  })

  // Issue #253: 派生フィールド追加時の同期漏れ (#178 教訓) を防ぐ lock-in。
  // useProcessingHistory の劣化コピーを削除して useDocuments 版に集約した際に、
  // 旧 useProcessingHistory 固有だった needsManualCustomerSelection を取りこぼさないことを保証。
  describe('後方互換フィールド (#253)', () => {
    it('needsManualCustomerSelection: true を正しく変換する', () => {
      const data = {
        ...baseFirestoreData,
        needsManualCustomerSelection: true,
      }

      const result = firestoreToDocument('doc-001', data)

      expect(result.needsManualCustomerSelection).toBe(true)
    })

    it('needsManualCustomerSelection: false を正しく変換する', () => {
      const data = {
        ...baseFirestoreData,
        needsManualCustomerSelection: false,
      }

      const result = firestoreToDocument('doc-001', data)

      expect(result.needsManualCustomerSelection).toBe(false)
    })

    it('needsManualCustomerSelection が undefined (Phase 6 以前) の場合も正しく処理する', () => {
      const result = firestoreToDocument('doc-001', baseFirestoreData)

      expect(result.needsManualCustomerSelection).toBeUndefined()
    })
  })

  describe('事業所確定フィールド（Phase 8 同名対応）★重要', () => {
    it('officeConfirmed: true を正しく変換する', () => {
      const data = {
        ...baseFirestoreData,
        officeId: 'office-001',
        officeConfirmed: true,
        officeConfirmedBy: 'user-001',
        officeConfirmedAt: Timestamp.now(),
      }

      const result = firestoreToDocument('doc-001', data)

      expect(result.officeConfirmed).toBe(true)
      expect(result.officeId).toBe('office-001')
      expect(result.officeConfirmedBy).toBe('user-001')
    })

    it('officeConfirmed: false を正しく変換する（バグ修正確認）', () => {
      const data = {
        ...baseFirestoreData,
        officeConfirmed: false,
        officeCandidates: [
          {
            officeId: 'office-001',
            officeName: 'テスト第一事業所',
            shortName: 'テスト第一',
            isDuplicate: true,
            score: 90,
            matchType: 'partial',
          },
          {
            officeId: 'office-002',
            officeName: 'テスト第二事業所',
            shortName: 'テスト第二',
            isDuplicate: true,
            score: 85,
            matchType: 'partial',
          },
        ],
      }

      const result = firestoreToDocument('doc-001', data)

      // ★ これが以前のバグの根本原因だった
      // officeConfirmed と officeCandidates が undefined になっていた
      expect(result.officeConfirmed).toBe(false)
      expect(result.officeCandidates).toBeDefined()
      expect(result.officeCandidates).toHaveLength(2)
      expect(result.officeCandidates?.[0]?.officeName).toBe('テスト第一事業所')
      expect(result.officeCandidates?.[0]?.isDuplicate).toBe(true)
      expect(result.officeCandidates?.[1]?.officeName).toBe('テスト第二事業所')
    })

    it('officeConfirmed が undefined の場合も正しく処理する', () => {
      const result = firestoreToDocument('doc-001', baseFirestoreData)

      expect(result.officeConfirmed).toBeUndefined()
      expect(result.officeCandidates).toBeUndefined()
    })

    it('officeCandidates の各フィールドが正しく変換される', () => {
      const data = {
        ...baseFirestoreData,
        officeConfirmed: false,
        officeCandidates: [
          {
            officeId: 'office-abc',
            officeName: '詳細テスト事業所',
            shortName: '詳細テスト',
            isDuplicate: true,
            score: 95,
            matchType: 'exact',
          },
        ],
      }

      const result = firestoreToDocument('doc-001', data)

      const candidate = result.officeCandidates?.[0]
      expect(candidate?.officeId).toBe('office-abc')
      expect(candidate?.officeName).toBe('詳細テスト事業所')
      expect(candidate?.shortName).toBe('詳細テスト')
      expect(candidate?.isDuplicate).toBe(true)
      expect(candidate?.score).toBe(95)
      expect(candidate?.matchType).toBe('exact')
    })
  })

  describe('確認待ち判定用フィールド', () => {
    it('顧客未確定ドキュメントを正しく識別できる', () => {
      const data = {
        ...baseFirestoreData,
        customerConfirmed: false,
        officeConfirmed: true,
      }

      const result = firestoreToDocument('doc-001', data)

      // 確認待ち判定ロジック用
      const needsCustomerConfirmation = result.customerConfirmed === false
      const needsOfficeConfirmation = result.officeConfirmed === false

      expect(needsCustomerConfirmation).toBe(true)
      expect(needsOfficeConfirmation).toBe(false)
    })

    it('事業所未確定ドキュメントを正しく識別できる', () => {
      const data = {
        ...baseFirestoreData,
        customerConfirmed: true,
        officeConfirmed: false,
      }

      const result = firestoreToDocument('doc-001', data)

      const needsCustomerConfirmation = result.customerConfirmed === false
      const needsOfficeConfirmation = result.officeConfirmed === false

      expect(needsCustomerConfirmation).toBe(false)
      expect(needsOfficeConfirmation).toBe(true)
    })

    it('両方未確定のドキュメントを正しく識別できる', () => {
      const data = {
        ...baseFirestoreData,
        customerConfirmed: false,
        officeConfirmed: false,
        customerCandidates: [{ customerId: 'c1', customerName: 'A', score: 90 }],
        officeCandidates: [
          { officeId: 'o1', officeName: 'B', isDuplicate: true, score: 90 },
        ],
      }

      const result = firestoreToDocument('doc-001', data)

      expect(result.customerConfirmed).toBe(false)
      expect(result.officeConfirmed).toBe(false)
      expect(result.customerCandidates).toHaveLength(1)
      expect(result.officeCandidates).toHaveLength(1)
    })

    it('documentTypeConfirmed: false を正しく変換する (Issue #526)', () => {
      const data = {
        ...baseFirestoreData,
        documentTypeConfirmed: false,
      }

      const result = firestoreToDocument('doc-001', data)

      expect(result.documentTypeConfirmed).toBe(false)
    })

    it('documentTypeConfirmed: true を正しく変換する (Issue #526)', () => {
      const data = {
        ...baseFirestoreData,
        documentTypeConfirmed: true,
      }

      const result = firestoreToDocument('doc-001', data)

      expect(result.documentTypeConfirmed).toBe(true)
    })

    it('documentTypeConfirmed が undefined の場合も正しく処理する (Issue #526)', () => {
      const result = firestoreToDocument('doc-001', baseFirestoreData)

      expect(result.documentTypeConfirmed).toBeUndefined()
    })

    it('distributionId を正しく変換する (GOAL.md task 6-1, PR-C)', () => {
      const data = {
        ...baseFirestoreData,
        distributionId: 'orig-doc-1',
      }

      const result = firestoreToDocument('doc-001', data)

      expect(result.distributionId).toBe('orig-doc-1')
    })

    it('distributionId が undefined の場合も正しく処理する (GOAL.md task 6-1, PR-C)', () => {
      const result = firestoreToDocument('doc-001', baseFirestoreData)

      expect(result.distributionId).toBeUndefined()
    })

    it('multiCustomerDetected/multiCustomerCount を正しく変換する (PR-A/PR-B, 2026-08-30)', () => {
      const data = {
        ...baseFirestoreData,
        multiCustomerDetected: true,
        multiCustomerCount: 2,
      }

      const result = firestoreToDocument('doc-001', data)

      expect(result.multiCustomerDetected).toBe(true)
      expect(result.multiCustomerCount).toBe(2)
    })

    it('multiCustomerDetected/multiCustomerCount が undefined の場合も正しく処理する(multiCustomerDetectionフラグ無効テナント、PR-A/PR-B)', () => {
      const result = firestoreToDocument('doc-001', baseFirestoreData)

      expect(result.multiCustomerDetected).toBeUndefined()
      expect(result.multiCustomerCount).toBeUndefined()
    })
  })

  describe('summary フィールド (Issue #215 discriminated union + 後方互換読込)', () => {
    it('summary が存在しない場合は undefined を返す', () => {
      const result = firestoreToDocument('doc-001', baseFirestoreData)
      expect(result.summary).toBeUndefined()
    })

    it('新ネスト形式 (truncated=false) をそのまま SummaryField として返す', () => {
      const data = {
        ...baseFirestoreData,
        summary: { text: '要約テキスト', truncated: false },
      }
      const result = firestoreToDocument('doc-001', data)
      expect(result.summary).toEqual({ text: '要約テキスト', truncated: false })
    })

    it('新ネスト形式 (truncated=true) で originalLength を保持する', () => {
      const data = {
        ...baseFirestoreData,
        summary: { text: '切り詰め後', truncated: true, originalLength: 1_100_000 },
      }
      const result = firestoreToDocument('doc-001', data)
      expect(result.summary).toEqual({
        text: '切り詰め後',
        truncated: true,
        originalLength: 1_100_000,
      })
    })

    it('旧フラット形式 (summary: string + summaryTruncated: false) を新ネスト型に変換する', () => {
      const data = {
        ...baseFirestoreData,
        summary: '旧形式の要約',
        summaryTruncated: false,
        summaryOriginalLength: 50,
      }
      const result = firestoreToDocument('doc-001', data)
      // truncated=false では originalLength は不在 (型不変条件)
      expect(result.summary).toEqual({ text: '旧形式の要約', truncated: false })
    })

    it('旧フラット形式 (summary: string + summaryTruncated: true) を新ネスト型に変換し originalLength を保持する', () => {
      const data = {
        ...baseFirestoreData,
        summary: '旧形式の切り詰め要約',
        summaryTruncated: true,
        summaryOriginalLength: 1_100_000,
      }
      const result = firestoreToDocument('doc-001', data)
      expect(result.summary).toEqual({
        text: '旧形式の切り詰め要約',
        truncated: true,
        originalLength: 1_100_000,
      })
    })

    it('旧フラット形式で truncated=true だが originalLength 欠落の場合は truncated=false 扱いでフォールバック', () => {
      // 過去データ不整合への防御: truncated=true だが originalLength が無ければ非切り詰め扱いとする
      const data = {
        ...baseFirestoreData,
        summary: '不整合データ',
        summaryTruncated: true,
        // summaryOriginalLength は欠落
      }
      const result = firestoreToDocument('doc-001', data)
      expect(result.summary).toEqual({ text: '不整合データ', truncated: false })
    })

    it('不正な形式 (summary がオブジェクトだが text キー欠落) は undefined を返す', () => {
      const data = {
        ...baseFirestoreData,
        summary: { truncated: false },
      }
      const result = firestoreToDocument('doc-001', data)
      expect(result.summary).toBeUndefined()
    })
  })
})

describe('normalizeSummary (Issue #215 単体)', () => {
  it('summary フィールド欠落は undefined', () => {
    expect(normalizeSummary({})).toBeUndefined()
  })

  it('summary=null は undefined', () => {
    expect(normalizeSummary({ summary: null })).toBeUndefined()
  })

  it('新形式 truncated=false', () => {
    expect(normalizeSummary({ summary: { text: 'x', truncated: false } })).toEqual({
      text: 'x',
      truncated: false,
    })
  })

  it('新形式 truncated=true + originalLength', () => {
    expect(
      normalizeSummary({ summary: { text: 'x', truncated: true, originalLength: 100 } })
    ).toEqual({ text: 'x', truncated: true, originalLength: 100 })
  })

  it('新形式 truncated=true だが originalLength 欠落は undefined (illegal state)', () => {
    expect(normalizeSummary({ summary: { text: 'x', truncated: true } })).toBeUndefined()
  })

  it('旧形式 string + truncated メタなし → truncated=false', () => {
    expect(normalizeSummary({ summary: '旧要約' })).toEqual({
      text: '旧要約',
      truncated: false,
    })
  })

  it('旧形式 string + summaryTruncated=true + originalLength → truncated=true', () => {
    expect(
      normalizeSummary({
        summary: '旧要約',
        summaryTruncated: true,
        summaryOriginalLength: 500,
      })
    ).toEqual({ text: '旧要約', truncated: true, originalLength: 500 })
  })

  it('新形式で truncated が文字列 "true" の場合は undefined (型防御)', () => {
    // Firestore は型安全でないため、誤った書込で summary.truncated が文字列になるケースを想定
    expect(
      normalizeSummary({ summary: { text: 'x', truncated: 'true' } })
    ).toBeUndefined()
  })

  it('summary が数値の場合は undefined (不正型防御)', () => {
    expect(normalizeSummary({ summary: 42 })).toBeUndefined()
  })
})

describe('getReprocessClearFields (Issue #215: 旧3キー + 新summary 全て delete)', () => {
  it('summary + 旧 summaryTruncated + 旧 summaryOriginalLength を含む', () => {
    const fields = getReprocessClearFields()
    // Issue #215: 新ネスト summary と旧フラット3キーを同時にクリア
    // (再処理時に Firestore に残存する旧フィールドも明示削除)
    expect(fields).toHaveProperty('summary')
    expect(fields).toHaveProperty('summaryTruncated')
    expect(fields).toHaveProperty('summaryOriginalLength')
  })

  it('OCR結果 / ocrResult / pageResults / ocrExtraction も含む', () => {
    const fields = getReprocessClearFields()
    expect(fields).toHaveProperty('ocrResult')
    expect(fields).toHaveProperty('ocrResultUrl')
    expect(fields).toHaveProperty('pageResults')
    expect(fields).toHaveProperty('ocrExtraction')
  })

  // ADR-0018 Phase B (Issue #547): 一覧表示用軽量抜粋も再処理時にクリアしないと、
  // OCR完了までの間、古いocrExcerptが一覧に残存する
  it('ocrExcerpt も含む (ADR-0018 Phase B)', () => {
    const fields = getReprocessClearFields()
    expect(fields).toHaveProperty('ocrExcerpt')
  })

  it('確認ステータスのリセット値 (customerConfirmed=false, verified=false 等) を含む', () => {
    const fields = getReprocessClearFields()
    expect(fields.customerConfirmed).toBe(false)
    expect(fields.officeConfirmed).toBe(false)
    expect(fields.verified).toBe(false)
    expect(fields.confirmedBy).toBeNull()
    expect(fields.verifiedBy).toBeNull()
  })

  // #360 code-reviewer I3: PR #359 で rescue が error/pending 両経路で retryCount/retryAfter を
  // 扱うようになった。reprocess (FE 手動再処理) でも古い値を残さずクリアすることで、
  // 再処理後の monitor (retryCount が古い値から始まる等) を防ぐ。
  it('retryCount / retryAfter を含む (#360)', () => {
    const fields = getReprocessClearFields()
    expect(fields).toHaveProperty('retryCount')
    expect(fields).toHaveProperty('retryAfter')
  })

  it('documentTypeConfirmed を false にリセットする (Issue #526)', () => {
    const fields = getReprocessClearFields()
    expect(fields.documentTypeConfirmed).toBe(false)
  })

  // ADR-0025 PR2: Pass2昇格の可観測化フィールド。再処理が失敗/pendingのまま残ると
  // 前回実行時の昇格結果が残存し昇格率の計測が汚染されるため、他の抽出メタデータ
  // (extractionScores等)と同様にクリアする(codex review指摘)
  it('pass2Promotion も含む (ADR-0025 PR2)', () => {
    const fields = getReprocessClearFields()
    expect(fields).toHaveProperty('pass2Promotion')
  })

  // ADR-0016 MUST 8 (genesis provenance): provenance と provenanceOrigin は同時にクリアしないと
  // 「マーカーだけ残るが provenance は無い」不整合な中間状態が生じる
  it('provenance / provenanceOrigin を含む (ADR-0016 MUST 8)', () => {
    const fields = getReprocessClearFields()
    expect(fields).toHaveProperty('provenance')
    expect(fields).toHaveProperty('provenanceOrigin')
  })

  // ADR-0022 Phase1 code-review CONFIRMED指摘対応: エクスポート済み(driveExportStatus:
  // 'exported')docを再処理してもクレーム状態が残存すると、訂正後の再確認でトリガーの
  // クレームが既存ステータスを検知しスキップしてしまい、二度と再エクスポートされない
  it('Drive エクスポートのクレーム状態5フィールドを含む (ADR-0022、Issue #881でdriveExportErrorKind追加)', () => {
    const fields = getReprocessClearFields()
    expect(fields).toHaveProperty('driveExportStatus')
    expect(fields).toHaveProperty('driveExportedAt')
    expect(fields).toHaveProperty('driveExportError')
    expect(fields).toHaveProperty('driveExportRunId')
    expect(fields).toHaveProperty('driveExportErrorKind')
  })

  // ADR-0027 PR4 (AI要約の非同期生成、codex review P1指摘対応): summaryRunId等の
  // claim状態を残したままreprocessすると、新OCR完了までの間ocrRunIdが未更新のため
  // 古いバッチ/手動claimの所有権チェックを通過してしまい、reprocessの意図と無関係な
  // 古いsummary結果が書き込まれうる。他の派生フィールドと同様に無条件でクリアする。
  it('AI要約の状態フィールド7件を含む (ADR-0027 PR4)', () => {
    const fields = getReprocessClearFields()
    expect(fields).toHaveProperty('summaryState')
    expect(fields).toHaveProperty('summaryRunId')
    expect(fields).toHaveProperty('summaryStateUpdatedAt')
    expect(fields).toHaveProperty('summaryError')
    expect(fields).toHaveProperty('summaryErrorKind')
    expect(fields).toHaveProperty('summaryProvider')
    expect(fields).toHaveProperty('summaryAttemptCount')
  })

  // 手動要約依頼の印は再処理(OCRやり直し)で残すと、古い依頼が新OCR結果に対する依頼として
  // 残りポーリング間隔・表示に影響するため他のsummary状態と同様にクリアする
  it('summaryManualRequestedAtをクリア対象に含む(deleteField)', () => {
    const fields = getReprocessClearFields()
    expect(fields).toHaveProperty('summaryManualRequestedAt')
  })

  // ADR-0022 Phase1 code-review xhigh指摘対応(2026-07-21): driveFileId は意図的に
  // クリア対象から除外する。削除すると再エクスポート時に旧Driveファイルへの参照が
  // 失われ、フォルダパスが変わる訂正で旧フォルダに孤児ファイルが残置される(誤配置)。
  // exportDocument.ts が driveFileId を直接参照し files.update() で移動/内容更新する
  // 設計のため、この値は再処理を跨いで保持される必要がある。
  it('driveFileId はクリア対象に含まない (ADR-0022 code-review xhigh対応)', () => {
    const fields = getReprocessClearFields()
    expect(fields).not.toHaveProperty('driveFileId')
  })

  // GOAL.md task 6-2 (PR-C): distributionId保持docは顧客系フィールドを再処理で
  // 上書きしてはならない(BE側confirmedFieldMerge保護が機能する前提を崩さないため)
  describe('preserveDistributionFields (GOAL.md task 6-2, PR-C)', () => {
    it('デフォルト(引数省略)では customerId/customerName/customerConfirmed/careManager をクリア対象に含む', () => {
      const fields = getReprocessClearFields()
      expect(fields).toHaveProperty('customerId')
      expect(fields).toHaveProperty('customerName')
      expect(fields).toHaveProperty('careManager')
      expect(fields.customerConfirmed).toBe(false)
    })

    it('preserveDistributionFields=false では通常どおりクリア対象に含む', () => {
      const fields = getReprocessClearFields(false)
      expect(fields).toHaveProperty('customerId')
      expect(fields).toHaveProperty('customerName')
      expect(fields).toHaveProperty('careManager')
      expect(fields.customerConfirmed).toBe(false)
    })

    it('preserveDistributionFields=true では customerId/customerName/customerConfirmed/careManager をクリア対象から除外する', () => {
      const fields = getReprocessClearFields(true)
      expect(fields).not.toHaveProperty('customerId')
      expect(fields).not.toHaveProperty('customerName')
      expect(fields).not.toHaveProperty('careManager')
      expect(fields).not.toHaveProperty('customerConfirmed')
    })

    it('preserveDistributionFields=true でも他の顧客系フィールド(officeId等)は通常どおりクリア対象に含む', () => {
      const fields = getReprocessClearFields(true)
      expect(fields).toHaveProperty('officeId')
      expect(fields).toHaveProperty('officeName')
      expect(fields.officeConfirmed).toBe(false)
      expect(fields.verified).toBe(false)
    })

    it('multiCustomerDetected/multiCustomerCount は preserveDistributionFields の値によらず常にクリア対象に含む(PR-A/PR-B, 2026-08-30: 検出結果は配信で確定した識別子ではなく毎回再計算されるべきOCR由来の事実のため)', () => {
      const preserved = getReprocessClearFields(true)
      const notPreserved = getReprocessClearFields(false)
      expect(deleteField().isEqual(preserved.multiCustomerDetected)).toBe(true)
      expect(deleteField().isEqual(preserved.multiCustomerCount)).toBe(true)
      expect(deleteField().isEqual(notPreserved.multiCustomerDetected)).toBe(true)
      expect(deleteField().isEqual(notPreserved.multiCustomerCount)).toBe(true)
    })
  })
})

// ADR-0022 Phase1、code-review指摘#42対応(2026-07-22): getReprocessClearFields()と
// useDocumentVerification.tsのmarkAsUnverifiedの両方から呼ばれる共通ヘルパー
describe('getDriveExportClearFields (ADR-0022 code-review指摘#42対応)', () => {
  it('Drive系5フィールド(driveExportStatus/driveExportedAt/driveExportError/driveExportRunId/driveExportErrorKind)のみを返す(Issue #881でdriveExportErrorKind追加)', () => {
    const fields = getDriveExportClearFields()
    expect(Object.keys(fields).sort()).toEqual([
      'driveExportError',
      'driveExportErrorKind',
      'driveExportRunId',
      'driveExportStatus',
      'driveExportedAt',
    ])
  })

  it('driveFileId は含まない(旧Driveファイルへの参照を保持する必要があるため)', () => {
    const fields = getDriveExportClearFields()
    expect(fields).not.toHaveProperty('driveFileId')
  })

  it('5フィールドとも deleteField sentinel (firestore.rulesは削除または無変更のみ許可)', () => {
    const fields = getDriveExportClearFields()
    expect(deleteField().isEqual(fields.driveExportStatus)).toBe(true)
    expect(deleteField().isEqual(fields.driveExportedAt)).toBe(true)
    expect(deleteField().isEqual(fields.driveExportError)).toBe(true)
    expect(deleteField().isEqual(fields.driveExportRunId)).toBe(true)
    expect(deleteField().isEqual(fields.driveExportErrorKind)).toBe(true)
  })
})

describe('getReprocessDetailClearFields (ADR-0018 Phase D PR4b, Issue #547)', () => {
  it('detail/main の update 対象は ocrResult / pageResults の2キーのみ (更新対象外フィールドに触れない)', () => {
    const fields = getReprocessDetailClearFields()
    // firestore.rules は affectedKeys().hasOnly(['ocrResult', 'pageResults']) を要求する。
    // キーが増減すると permission-denied で再処理 batch 全体が失敗する
    expect(Object.keys(fields).sort()).toEqual(['ocrResult', 'pageResults'])
  })

  it('両フィールドとも deleteField sentinel (値の設定は rules が拒否するため不可)', () => {
    const fields = getReprocessDetailClearFields()
    // rules は「フィールド削除または無変更」のみ許可。'' や null の設定は
    // 値の上書きとして permission-denied になる
    expect(deleteField().isEqual(fields.ocrResult)).toBe(true)
    expect(deleteField().isEqual(fields.pageResults)).toBe(true)
  })
})

describe('resolveDetailFields (ADR-0018 Phase D PR-D3, Issue #547 — FE版、BE resolveDetailFields とペア不変条件)', () => {
  it('detail優先: detailに両フィールドがあれば親の値は使わない', () => {
    const r = resolveDetailFields(
      { ocrResult: 'detail-text', pageResults: [{ pageNumber: 1 }] as Document['pageResults'] },
      { ocrResult: 'parent-text', pageResults: [{ pageNumber: 99 }] as Document['pageResults'] }
    )
    expect(r.ocrResult).toBe('detail-text')
    expect(r.pageResults).toEqual([{ pageNumber: 1 }])
  })

  it('親フォールバック: detail不在(undefined)なら親の値を使う', () => {
    const r = resolveDetailFields(undefined, {
      ocrResult: 'parent-text',
      pageResults: [{ pageNumber: 2 }] as Document['pageResults'],
    })
    expect(r.ocrResult).toBe('parent-text')
    expect(r.pageResults).toEqual([{ pageNumber: 2 }])
  })

  it('フィールド単位フォールバック: detail存在・フィールド不在(reprocess-clear後)は親を参照', () => {
    const r = resolveDetailFields({}, { ocrResult: 'parent-text', pageResults: [] })
    expect(r.ocrResult).toBe('parent-text')
    expect(r.pageResults).toEqual([])
  })

  it("detailのocrResult=''は有効値(Storage offload済み): 親へフォールバックしない", () => {
    const r = resolveDetailFields({ ocrResult: '' }, { ocrResult: 'stale-parent-text' })
    expect(r.ocrResult).toBe('')
  })

  it('親がnull(loading中): detail優先値のみで解決する', () => {
    const r = resolveDetailFields({ ocrResult: 'detail-text' }, null)
    expect(r.ocrResult).toBe('detail-text')
  })

  it('両方欠落: フィールドはundefined(捏造しない、Phase E後の想定挙動)', () => {
    const r = resolveDetailFields(undefined, undefined)
    expect(r.ocrResult).toBeUndefined()
    expect(r.pageResults).toBeUndefined()
  })

  it('空配列のpageResultsは有効値: 親へフォールバックしない', () => {
    const r = resolveDetailFields(
      { pageResults: [] },
      { ocrResult: 'parent-text', pageResults: [{ pageNumber: 1 }] as Document['pageResults'] }
    )
    expect(r.pageResults).toEqual([])
  })
})

describe('computeDocumentRefetchInterval (ADR-0027 PR4c: OCR + AI要約状態の統合ポーリング間隔)', () => {
  const baseDoc = { status: 'processed' } as Document

  it('docがnullの場合はfalse(ポーリングしない)', () => {
    expect(computeDocumentRefetchInterval(null)).toBe(false)
  })

  it('status===pendingの場合は3000ms(現状維持)', () => {
    expect(computeDocumentRefetchInterval({ ...baseDoc, status: 'pending' })).toBe(3000)
  })

  it('status===processingの場合は3000ms(現状維持)', () => {
    expect(computeDocumentRefetchInterval({ ...baseDoc, status: 'processing' })).toBe(3000)
  })

  it('summaryState===processingの場合は5000ms', () => {
    expect(computeDocumentRefetchInterval({ ...baseDoc, summaryState: 'processing' })).toBe(5000)
  })

  it('summaryState===pendingかつ手動依頼の印なし(自動由来)の場合は従来どおり60000ms', () => {
    expect(computeDocumentRefetchInterval({ ...baseDoc, summaryState: 'pending' })).toBe(60000)
    expect(computeDocumentRefetchInterval({ ...baseDoc, summaryState: 'pending', summaryManualRequestedAt: null })).toBe(60000)
  })

  it('summaryState===pendingかつsummaryManualRequestedAtあり(手動依頼中)の場合は10000ms', () => {
    expect(
      computeDocumentRefetchInterval({ ...baseDoc, summaryState: 'pending', summaryManualRequestedAt: Timestamp.now() })
    ).toBe(10000)
  })

  it('手動依頼の印があってもsummaryState===processingなら5000ms、終端(done)なら印が残っていてもfalse', () => {
    const ts = Timestamp.now()
    expect(computeDocumentRefetchInterval({ ...baseDoc, summaryState: 'processing', summaryManualRequestedAt: ts })).toBe(5000)
    expect(computeDocumentRefetchInterval({ ...baseDoc, summaryState: 'done', summaryManualRequestedAt: ts })).toBe(false)
  })

  it('OCR完了かつsummaryStateがdone/error/skipped/未設定の場合はfalse', () => {
    expect(computeDocumentRefetchInterval({ ...baseDoc, summaryState: 'done' })).toBe(false)
    expect(computeDocumentRefetchInterval({ ...baseDoc, summaryState: 'error' })).toBe(false)
    expect(computeDocumentRefetchInterval({ ...baseDoc, summaryState: 'skipped' })).toBe(false)
    expect(computeDocumentRefetchInterval(baseDoc)).toBe(false)
  })

  it('status===processingとsummaryState===pendingが同時に成立する場合、OCR側の3000msを優先する(防御的規則、通常到達しない)', () => {
    expect(computeDocumentRefetchInterval({ ...baseDoc, status: 'processing', summaryState: 'pending' })).toBe(3000)
  })
})

describe('applySearchTextFilter (ADR-0018 Phase D、Issue #547: ocrResult条件除去)', () => {
  const docs = [
    { fileName: 'invoice.pdf', customerName: '山田太郎', documentType: '請求書' },
    { fileName: 'careplan.pdf', customerName: '佐藤花子', documentType: 'ケアプラン' },
  ] as Document[]

  it('searchText未指定なら全件そのまま返す', () => {
    expect(applySearchTextFilter(docs, undefined)).toEqual(docs)
  })

  it('fileName / customerName / documentType の部分一致でフィルタする', () => {
    expect(applySearchTextFilter(docs, '山田')).toEqual([docs[0]])
    expect(applySearchTextFilter(docs, 'ケアプラン')).toEqual([docs[1]])
    expect(applySearchTextFilter(docs, 'invoice')).toEqual([docs[0]])
  })

  it('ocrResultがundefinedでも例外を投げない (Phase E後、本体からocrResultが削除された状態を再現)', () => {
    const docsWithoutOcrResult = docs.map((d) => {
      const withoutOcr = { ...d } as unknown as Record<string, unknown>
      delete withoutOcr.ocrResult
      return withoutOcr as unknown as Document
    })
    expect(() => applySearchTextFilter(docsWithoutOcrResult, '山田')).not.toThrow()
    expect(applySearchTextFilter(docsWithoutOcrResult, '山田')).toEqual([docsWithoutOcrResult[0]])
  })
})

// markDocumentsInfiniteVariantsDirty(queryClient.getQueryCache().findAll(...)を使う)向けの
// 最小スタブ。invalidateDocumentAndGroupQueries等、内部でこれを呼ぶ関数のテストで共通利用する。
function withGetQueryCacheStub(invalidateQueries: ReturnType<typeof vi.fn>): QueryClient {
  return {
    invalidateQueries,
    // subscribe: markGroupDocumentsVariantsDirty(useDocumentGroups.ts)が内部で
    // getQueryCache().subscribe(...)を呼ぶ(GCイベント購読、2026-09-15 Issue #891修正)
    // ため、スタブにも用意しておく。
    getQueryCache: () => ({ findAll: () => [], subscribe: () => () => {} }),
  } as unknown as QueryClient
}

describe('invalidateDocumentAndGroupQueries (2026-08-06: useDocumentEdit/useReprocessDocument/useUpdateDocument/useReprocessErrorで独立に発生していたグループ表示キャッシュinvalidate漏れの一本化)', () => {
  it('documentsInfinite/document本体/documentGroups/groupDocuments/groupStatsの5種類を全てinvalidateする', () => {
    const invalidateQueries = vi.fn()
    const queryClient = withGetQueryCacheStub(invalidateQueries)

    invalidateDocumentAndGroupQueries(queryClient, 'doc-123')

    const calls = invalidateQueries.mock.calls.map(
      (call) => call[0] as { queryKey: unknown[]; refetchType?: string }
    )
    const invalidatedKeys = calls.map((c) => c.queryKey)
    expect(invalidatedKeys).toContainEqual(['documentsInfinite'])
    expect(invalidatedKeys).toContainEqual(['document', 'doc-123'])
    expect(invalidatedKeys).toContainEqual(['documentGroups'])
    expect(invalidatedKeys).toContainEqual(['groupDocuments'])
    expect(invalidatedKeys).toContainEqual(['groupStats'])
    expect(invalidateQueries).toHaveBeenCalledTimes(5)
  })

  it('documentsInfiniteとgroupDocumentsはrefetchType:noneを指定し、それ以外は指定しない(2026-09-08/2026-09-15: Firestore読み取り過大バグ修正。全ページ再取得を自動発火させないため)', () => {
    const invalidateQueries = vi.fn()
    const queryClient = withGetQueryCacheStub(invalidateQueries)

    invalidateDocumentAndGroupQueries(queryClient, 'doc-123')

    const calls = invalidateQueries.mock.calls.map(
      (call) => call[0] as { queryKey: unknown[]; refetchType?: string }
    )
    const findCall = (key: unknown[]) =>
      calls.find((c) => JSON.stringify(c.queryKey) === JSON.stringify(key))

    // 2026-09-15 Issue #891修正: groupDocumentsもuseInfiniteQueryのため
    // documentsInfiniteと同じくrefetchType:'none'が必要(plan-crossreview対応)
    expect(findCall(['documentsInfinite'])?.refetchType).toBe('none')
    expect(findCall(['groupDocuments'])?.refetchType).toBe('none')

    const noneKeys = [JSON.stringify(['documentsInfinite']), JSON.stringify(['groupDocuments'])]
    const otherCalls = calls.filter((c) => !noneKeys.includes(JSON.stringify(c.queryKey)))
    otherCalls.forEach((c) => {
      expect(c.refetchType).toBeUndefined()
    })
  })
})

describe('documentsInfiniteQueryKey', () => {
  it('["documentsInfinite", filters, pageSize]の形でqueryKeyを組み立てる', () => {
    const filters = { status: 'processed' as const }
    expect(documentsInfiniteQueryKey(filters, 100)).toEqual(['documentsInfinite', filters, 100])
  })
})

// 2026-09-08 Firestore読み取り過大バグ修正、/plan-crossreview経由のCodexレビュー
// High #3の回帰テスト: 全variant一律切り詰めをやめ、アクティブなvariantのみ切り詰め、
// 他のvariantはデータを書き換えずstaleマークのみにする設計に変更した。
describe('resetDocumentsInfiniteToFirstPage (crossreview High #3反映)', () => {
  function createMockQueryClient() {
    return {
      cancelQueries: vi.fn().mockResolvedValue(undefined),
      invalidateQueries: vi.fn(),
      setQueryData: vi.fn(),
      // markDocumentsInfiniteVariantsDirty/clearDocumentsInfiniteVariantDirty
      // (独立トラッキング、crossreview codex review P1指摘反映)向けの最小スタブ
      getQueryCache: () => ({ findAll: () => [] }),
    } as unknown as QueryClient & {
      cancelQueries: ReturnType<typeof vi.fn>
      invalidateQueries: ReturnType<typeof vi.fn>
      setQueryData: ReturnType<typeof vi.fn>
    }
  }

  const activeKey = documentsInfiniteQueryKey({ status: 'processed' as const }, 100)

  it('アクティブなqueryKeyに対してcancelQueriesを呼ぶ(進行中のfetchNextPage結果を破棄するため)', async () => {
    const queryClient = createMockQueryClient()
    await resetDocumentsInfiniteToFirstPage(queryClient, activeKey)
    expect(queryClient.cancelQueries).toHaveBeenCalledWith({ queryKey: activeKey })
  })

  it('["documentsInfinite"]部分一致の全variantをrefetchType:noneでstale化する(アクティブなものも含む)', async () => {
    const queryClient = createMockQueryClient()
    await resetDocumentsInfiniteToFirstPage(queryClient, activeKey)
    expect(queryClient.invalidateQueries).toHaveBeenCalledWith({
      queryKey: ['documentsInfinite'],
      refetchType: 'none',
    })
  })

  it('アクティブなqueryKeyに対してのみsetQueryDataを呼ぶ(他のvariantのデータは書き換えない)', async () => {
    const queryClient = createMockQueryClient()
    await resetDocumentsInfiniteToFirstPage(queryClient, activeKey)
    expect(queryClient.setQueryData).toHaveBeenCalledTimes(1)
    expect(queryClient.setQueryData.mock.calls[0]![0]).toEqual(activeKey)
  })

  it('setQueryDataのupdater関数はpages/pageParamsを先頭1件のみに切り詰める', async () => {
    const queryClient = createMockQueryClient()
    await resetDocumentsInfiniteToFirstPage(queryClient, activeKey)

    const updater = queryClient.setQueryData.mock.calls[0]![1] as (old: unknown) => unknown
    const oldData = {
      pages: [{ documents: ['doc-1'] }, { documents: ['doc-2'] }, { documents: ['doc-3'] }],
      pageParams: [undefined, 'cursor-1', 'cursor-2'],
    }
    const result = updater(oldData) as typeof oldData

    expect(result.pages).toEqual([{ documents: ['doc-1'] }])
    expect(result.pageParams).toEqual([undefined])
  })

  it('setQueryDataのupdater関数はキャッシュ未存在(undefined)の場合はundefinedのまま返す', async () => {
    const queryClient = createMockQueryClient()
    await resetDocumentsInfiniteToFirstPage(queryClient, activeKey)

    const updater = queryClient.setQueryData.mock.calls[0]![1] as (old: unknown) => unknown
    expect(updater(undefined)).toBeUndefined()
  })

  it('呼び出し順序はcancelQueries→invalidateQueries→setQueryDataの順(競合防止のため)', async () => {
    const queryClient = createMockQueryClient()
    const callOrder: string[] = []
    queryClient.cancelQueries.mockImplementation(async () => {
      callOrder.push('cancelQueries')
    })
    queryClient.invalidateQueries.mockImplementation(() => {
      callOrder.push('invalidateQueries')
    })
    queryClient.setQueryData.mockImplementation(() => {
      callOrder.push('setQueryData')
    })

    await resetDocumentsInfiniteToFirstPage(queryClient, activeKey)

    expect(callOrder).toEqual(['cancelQueries', 'invalidateQueries', 'setQueryData'])
  })
})

// 2026-09-08追記: codex reviewが3周にわたって発見した指摘(古いisStale依存、
// アクティブvariant除外によるメンバーシップ変更見落とし、refetch失敗時の早すぎるdirty解除)を
// 踏まえ、「documentsInfiniteに影響しうる操作は全variantを一律dirty化し、解除は対象
// variantの実際のfetch成功を確認してから呼び出し側が行う」という単純なルールに統一した。
// ここではその単純化されたルール自体を実際のQueryClientで検証する(モックの
// getQueryCacheスタブでは検証できないため、実物を使う)。
describe('markDocumentsInfiniteVariantsDirty / isDocumentsInfiniteVariantDirty / clearDocumentsInfiniteVariantDirty (crossreview codex review 3周目反映)', () => {
  // 注意: dirtyDocumentsInfiniteVariantsはモジュールレベルの共有状態のため、他describe
  // ブロック(resetDocumentsInfiniteToFirstPage等)と衝突しないよう、ここでのみ使う
  // 一意なfiltersを使う(customerNameにマーカー文字列を仕込む)。
  it('["documentsInfinite"]部分一致の全variantをdirty化する(画面表示中かどうかを問わない)', async () => {
    const { QueryClient } = await import('@tanstack/react-query')
    const queryClient = new QueryClient()
    const keyA = documentsInfiniteQueryKey({ customerName: 'dirty-store-test-marker-a' as const }, 100)
    const keyB = documentsInfiniteQueryKey({ customerName: 'dirty-store-test-marker-b' as const }, 100)
    queryClient.setQueryData(keyA, { pages: [], pageParams: [] })
    queryClient.setQueryData(keyB, { pages: [], pageParams: [] })

    markDocumentsInfiniteVariantsDirty(queryClient)

    expect(isDocumentsInfiniteVariantDirty(keyA)).toBe(true)
    expect(isDocumentsInfiniteVariantDirty(keyB)).toBe(true)

    queryClient.clear()
  })

  it('dirty化されたvariantはclearDocumentsInfiniteVariantDirtyを呼ぶまでdirtyのまま残る(refetch失敗時にバナーが消えないことの根拠)', async () => {
    const { QueryClient } = await import('@tanstack/react-query')
    const queryClient = new QueryClient()
    const key = documentsInfiniteQueryKey({ customerName: 'dirty-store-test-marker-c' as const }, 100)
    queryClient.setQueryData(key, { pages: [], pageParams: [] })

    markDocumentsInfiniteVariantsDirty(queryClient)
    expect(isDocumentsInfiniteVariantDirty(key)).toBe(true)

    // refetch失敗を模して、あえてclearを呼ばない → dirtyのまま
    expect(isDocumentsInfiniteVariantDirty(key)).toBe(true)

    // refetch成功を模して明示的にclearを呼ぶ → dirty解除
    clearDocumentsInfiniteVariantDirty(key)
    expect(isDocumentsInfiniteVariantDirty(key)).toBe(false)

    queryClient.clear()
  })

  // 2026-09-08追記(second-opinionレビュー指摘): markDocumentsInfiniteVariantsDirtyの
  // 呼び出し元の多くはuseMutationのonSuccess内であり、TanStack Query v5は
  // mutationFnとonSuccessを同一tryブロックで囲むため、onSuccess内の例外はmutation全体を
  // "error"扱いにしてしまう(実際に@tanstack/query-coreのソースで確認済み)。この関数は
  // 一覧更新バナー表示という補助的なUXシグナルのためだけに存在するため、本体の成功報告を
  // 壊してはならない。内部で例外を握り潰すことを検証する。
  it('queryClient.getQueryCache()が例外を投げても、markDocumentsInfiniteVariantsDirty自体は例外を伝播しない', () => {
    const brokenQueryClient = {
      getQueryCache: () => {
        throw new Error('queryCache is broken')
      },
    } as unknown as QueryClient

    expect(() => markDocumentsInfiniteVariantsDirty(brokenQueryClient)).not.toThrow()
  })
})

describe('markDocumentsInfiniteStale (second-opinionレビュー指摘: 定型2行の重複解消)', () => {
  it('invalidateQueries(refetchType:none)とmarkDocumentsInfiniteVariantsDirtyの両方を実行する', async () => {
    const { QueryClient } = await import('@tanstack/react-query')
    const queryClient = new QueryClient()
    const invalidateSpy = vi.spyOn(queryClient, 'invalidateQueries')
    const key = documentsInfiniteQueryKey({ customerName: 'mark-stale-test-marker' as const }, 100)
    queryClient.setQueryData(key, { pages: [], pageParams: [] })

    markDocumentsInfiniteStale(queryClient)

    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['documentsInfinite'], refetchType: 'none' })
    expect(isDocumentsInfiniteVariantDirty(key)).toBe(true)

    queryClient.clear()
  })
})

describe('resolveStatusConstraintValues (④ 分割元も表示: 取得条件のステータス集合)', () => {
  it('status未指定(すべて/処理中を含む)は絞り込まない(null)。分割元は元々含まれる', () => {
    expect(resolveStatusConstraintValues({})).toBeNull()
    expect(resolveStatusConstraintValues({ includeSplit: true })).toBeNull()
  })

  it('includeSplit未指定・false なら選択中のステータスだけ', () => {
    expect(resolveStatusConstraintValues({ status: 'processed' })).toEqual(['processed'])
    expect(resolveStatusConstraintValues({ status: 'processed', includeSplit: false })).toEqual(['processed'])
  })

  it('includeSplit=true なら、選択中のステータスに split を加える(完了・エラー・待機中・処理中すべて)', () => {
    for (const status of ['processed', 'error', 'pending', 'processing'] as const) {
      expect(resolveStatusConstraintValues({ status, includeSplit: true })).toEqual([status, 'split'])
    }
  })

  it('status=split のときは重複させない(防御。UIからは選べない)', () => {
    expect(resolveStatusConstraintValues({ status: 'split', includeSplit: true })).toEqual(['split'])
    expect(resolveStatusConstraintValues({ status: 'split' })).toEqual(['split'])
  })
})

describe('isSplitDocument / isReprocessBlockedStatus (分割元は一括操作・再処理の対象外)', () => {
  it('status===split だけが分割元', () => {
    expect(isSplitDocument({ status: 'split' })).toBe(true)
    for (const status of ['processed', 'error', 'pending', 'processing'] as const) {
      expect(isSplitDocument({ status })).toBe(false)
    }
  })

  it('一括再処理の事前除外の対象は split / pending / processing。processed と error は再処理できる', () => {
    for (const status of ['split', 'pending', 'processing']) {
      expect(isReprocessBlockedStatus(status)).toBe(true)
    }
    for (const status of ['processed', 'error']) {
      expect(isReprocessBlockedStatus(status)).toBe(false)
    }
    // 欠損(不在doc・status未設定)は従来どおり再処理を妨げない(クリア対象が無い扱い)
    expect(isReprocessBlockedStatus(undefined)).toBe(false)
  })
})

describe('excludeSplitIds (一括操作の対象から分割元を除く)', () => {
  const docs = [
    { id: 'a', status: 'processed' },
    { id: 'b', status: 'split' },
    { id: 'c', status: 'error' },
  ]

  it('一覧の最新状態で split と分かるIDだけを除く(選択後に分割された書類も含む)', () => {
    expect(excludeSplitIds(['a', 'b', 'c'], docs)).toEqual(['a', 'c'])
    expect(excludeSplitIds(new Set(['b']), docs)).toEqual([])
  })

  it('一覧に無いIDはそのまま残す。空入力は空', () => {
    expect(excludeSplitIds(['zzz'], docs)).toEqual(['zzz'])
    expect(excludeSplitIds([], docs)).toEqual([])
    expect(excludeSplitIds(['a'], [])).toEqual(['a'])
  })
})

describe('actionableSelectedIds (一括確認済み・一括削除の対象ID。一覧にあり、分割元でないものだけ)', () => {
  const docs = [
    { id: 'a', status: 'processed' },
    { id: 'b', status: 'split' },
  ]

  it('一覧に載っていて分割元でないIDだけを返す', () => {
    expect(actionableSelectedIds(['a', 'b'], docs)).toEqual(['a'])
  })

  it('一覧に無いID(再読込後に消えた書類=その間に分割された可能性)は操作しない', () => {
    expect(actionableSelectedIds(['a', 'zzz'], docs)).toEqual(['a'])
    expect(actionableSelectedIds(['zzz'], docs)).toEqual([])
  })
})
