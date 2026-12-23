/**
 * 書類詳細モーダル
 * PDFビューアーとメタ情報を表示
 */

import { useState, useEffect, useRef, useMemo } from 'react'
import { format } from 'date-fns'
import { ref, getDownloadURL } from 'firebase/storage'
import { Download, ExternalLink, Loader2, FileText, User, UserCheck, Building, Calendar, Tag, AlertCircle, Info, Scissors, Pencil, Save, X, BookMarked, History, ChevronUp, ChevronDown, Sparkles, RefreshCw, CheckCircle, XCircle, Trash2, Copy } from 'lucide-react'
import { toast } from 'sonner'
import { storage } from '@/lib/firebase'
import { callFunction, getCallableErrorMessage } from '@/lib/callFunction'
import { formatTimestamp, formatCustomerNameForDisplay } from '@/lib/documentUtils'
import { buildOfficialNameResolver } from '@shared/customerOfficialName'
import { useQueryClient } from '@tanstack/react-query'
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { VisuallyHidden } from '@/components/ui/visually-hidden'
import { Button } from '@/components/ui/button'
import { Badge } from '@/components/ui/badge'
import { Input } from '@/components/ui/input'
import { Checkbox } from '@/components/ui/checkbox'
import { Switch } from '@/components/ui/switch'
import { PdfViewer } from '@/components/PdfViewer'
import { PdfSplitModal } from '@/components/PdfSplitModal'
import { DuplicateDocumentModal } from '@/components/DuplicateDocumentModal'
import { MasterSelectField } from '@/components/MasterSelectField'
import { ExtractionInfoPopover } from '@/components/ExtractionInfoPopover'
import {
  useDocument,
  useDocumentDetail,
  useReprocessDocument,
  useDistributionSiblingCount,
  resolveDetailFields,
  isSplitDocument,
  invalidateGroupQueries,
  markDocumentsInfiniteStale,
} from '@/hooks/useDocuments'
import { useDocumentEdit } from '@/hooks/useDocumentEdit'
import { useCustomers, useOffices, useDocumentTypes, useCareManagers, useCustomerIdentityLookup } from '@/hooks/useMasters'
import { resolveCustomerUnconfirmedReason, stripInternalSpaces } from '@shared/customerIdentity'
import { useMasterAlias } from '@/hooks/useMasterAlias'
import { useAliasLearningHistory, useInvalidateAliasLearningHistory } from '@/hooks/useAliasLearningHistory'
import { isCustomerConfirmed } from '@/hooks/useProcessingHistory'
import { useDocumentVerification } from '@/hooks/useDocumentVerification'
import { resolveCareManager } from '@/utils/resolveCareManager'
import { getDisplayFileName } from '@/utils/getDisplayFileName'
import type { DocumentStatus } from '@shared/types'
import {
  deriveSummaryDisplayState,
  shouldShowSummaryTruncationNotice,
  SUMMARY_AI_REVIEW_LABEL,
  SUMMARY_PREVIOUS_FAILED_MESSAGE,
  SUMMARY_QUEUED_MESSAGE,
  SUMMARY_TRUNCATION_NOTICE,
  SUMMARY_SAFETY_NOTICE,
  SUMMARY_QUEUED_TITLE,
  SUMMARY_QUEUED_DETAIL,
  type SummaryDisplayState,
} from '@/lib/summaryDisplayState'

// 閉じる確認ダイアログ用のAlertDialog
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog'

interface DocumentDetailModalProps {
  documentId: string | null
  open: boolean
  onOpenChange: (open: boolean) => void
}

// モバイル用ポップアップコンポーネント（Vanilla JS DOM操作でRadix UIを完全にバイパス）
function MobileContentPopup({
  type,
  ocrResult,
  isDetailError,
  summaryDisplay,
  showSummaryTruncationNotice,
  onClose,
  onGenerateSummary,
}: {
  type: 'summary' | 'ocr'
  ocrResult?: string
  isDetailError: boolean
  summaryDisplay: SummaryDisplayState
  /** OCR全文が8,000字超(またはオフロード文書)の場合の「先頭約8,000字を要約」注記表示 */
  showSummaryTruncationNotice: boolean
  onClose: () => void
  onGenerateSummary: () => void
}) {
  const containerRef = useRef<HTMLDivElement | null>(null)

  useEffect(() => {
    // Vanilla JSでDOM要素を作成（Reactのイベントシステムをバイパス）
    const container = globalThis.document.createElement('div')
    container.id = 'mobile-popup-container'
    container.style.cssText = `
      position: fixed;
      inset: 0;
      z-index: 99999;
      display: flex;
      align-items: flex-end;
      justify-content: center;
      background: rgba(0,0,0,0.5);
      pointer-events: auto !important;
    `
    containerRef.current = container

    const content = globalThis.document.createElement('div')
    content.style.cssText = `
      width: 100%;
      height: 70vh;
      background: white;
      border-radius: 16px 16px 0 0;
      box-shadow: 0 -4px 20px rgba(0,0,0,0.15);
      display: flex;
      flex-direction: column;
      pointer-events: auto !important;
      overflow: hidden;
    `
    // コンテンツ部分のクリックは背景に伝播させない
    content.onclick = (e) => {
      e.stopPropagation()
    }

    // ヘッダー
    const header = globalThis.document.createElement('div')
    header.style.cssText = `
      display: flex;
      align-items: center;
      justify-content: space-between;
      padding: 12px 16px;
      border-bottom: 1px solid #e5e7eb;
      background: ${type === 'summary' ? '#faf5ff' : '#f8fafc'};
      flex-shrink: 0;
      pointer-events: auto;
    `

    const title = globalThis.document.createElement('span')
    title.style.cssText = 'font-weight: 500; color: #111827;'
    title.textContent = type === 'summary' ? '✨ AI要約' : '📄 OCR結果'
    if (type === 'ocr' && ocrResult) {
      title.textContent += ` (${ocrResult.length.toLocaleString()}文字)`
    }

    const closeBtn = globalThis.document.createElement('button')
    closeBtn.style.cssText = `
      width: 40px;
      height: 40px;
      border-radius: 50%;
      background: #e5e7eb;
      border: none;
      font-size: 24px;
      cursor: pointer;
      display: flex;
      align-items: center;
      justify-content: center;
      pointer-events: auto !important;
    `
    closeBtn.textContent = '✕'
    closeBtn.onclick = (e) => {
      e.preventDefault()
      e.stopPropagation()
      onClose()
    }

    header.appendChild(title)
    header.appendChild(closeBtn)

    // スクロールコンテナ（高さ固定）
    const scrollContainer = globalThis.document.createElement('div')
    scrollContainer.id = 'mobile-popup-scroll-container'
    scrollContainer.style.cssText = `
      flex: 1;
      overflow: hidden;
      position: relative;
      pointer-events: auto;
    `

    // コンテンツエリア（スクロール可能）
    const contentArea = globalThis.document.createElement('div')
    contentArea.id = 'mobile-popup-content-area'
    contentArea.style.cssText = `
      position: absolute;
      top: 0;
      left: 0;
      right: 0;
      bottom: 0;
      padding: 16px;
      overflow-y: auto;
      -webkit-overflow-scrolling: touch;
      pointer-events: auto;
    `

    // modal={false} により Radix のイベントキャプチャが無効化されるため
    // ネイティブスクロールがそのまま動作する

    scrollContainer.appendChild(contentArea)

    if (type === 'summary') {
      // ADR-0027 PR4c: 8状態(+detail-error)をkindベースで描画する。summaryDisplayは
      // isDetailError/summaryState/summary.text/OCR結果長を1箇所(deriveSummaryDisplayState)で
      // 判定済みのため、ここでは分岐条件を再実装しない(#193型の食い違い防止)。
      // 文言はsummaryDisplayState.tsの定数を使いデスクトップと共通化する。
      // #215: XSS 経路排除のため innerHTML ではなく createElement + textContent を使う。
      const doc = globalThis.document
      const makeText = (tag: 'p' | 'div' | 'span', css: string, text: string) => {
        const el = doc.createElement(tag)
        el.style.cssText = css
        el.textContent = text
        return el
      }
      const makeGenerateButton = (label: string, css: string) => {
        const btn = doc.createElement('button')
        btn.id = 'generate-summary-btn'
        btn.style.cssText = css
        btn.textContent = label
        return btn
      }
      if (summaryDisplay.kind === 'generating' || summaryDisplay.kind === 'queued') {
        // generating: 生成中表示 / queued: 受付案内。いずれも再生成依頼中は旧要約を薄く見せ続ける
        const wrap = doc.createElement('div')
        wrap.style.cssText = 'text-align: center; padding: 16px;'
        wrap.appendChild(
          summaryDisplay.kind === 'generating'
            ? makeText('p', 'font-size: 14px; color: #7c3aed; margin: 0;', '⏳ 生成中...')
            : makeText('p', 'font-size: 14px; color: #6b7280; margin: 0; line-height: 1.6;', SUMMARY_QUEUED_MESSAGE)
        )
        if (summaryDisplay.kind === 'queued') {
          // 処理が遅い理由(要配慮個人情報を安全に守るため)を併記して、納得して待てるようにする
          wrap.appendChild(
            makeText('p', 'font-size: 12px; color: #6b7280; margin: 8px 0 0; line-height: 1.6;', SUMMARY_SAFETY_NOTICE)
          )
        }
        if (summaryDisplay.summaryText) {
          wrap.appendChild(
            makeText(
              'div',
              'font-size: 14px; color: #9ca3af; line-height: 1.6; margin-top: 12px; text-align: left;',
              summaryDisplay.summaryText
            )
          )
        }
        contentArea.replaceChildren(wrap)
      } else if (summaryDisplay.kind === 'generated' || summaryDisplay.kind === 'generated-with-failure') {
        const nodes: HTMLElement[] = []
        if (summaryDisplay.kind === 'generated-with-failure') {
          const failure = doc.createElement('div')
          failure.style.cssText = 'font-size: 12px; color: #ef4444; margin-bottom: 8px; line-height: 1.5;'
          failure.appendChild(makeText('p', 'margin: 0; font-weight: 500;', SUMMARY_PREVIOUS_FAILED_MESSAGE))
          failure.appendChild(makeText('p', 'margin: 0;', summaryDisplay.errorMessage ?? ''))
          nodes.push(failure)
        }
        nodes.push(
          makeText(
            'span',
            'display: inline-block; font-size: 11px; color: #7c3aed; background: #f3e8ff; border-radius: 4px; padding: 2px 6px; margin-bottom: 8px;',
            SUMMARY_AI_REVIEW_LABEL
          )
        )
        nodes.push(makeText('div', 'font-size: 14px; color: #374151; line-height: 1.6;', summaryDisplay.summaryText ?? ''))
        if (showSummaryTruncationNotice) {
          nodes.push(makeText('p', 'font-size: 12px; color: #6b7280; margin: 8px 0 0;', SUMMARY_TRUNCATION_NOTICE))
        }
        const btnWrap = doc.createElement('div')
        btnWrap.style.cssText = 'text-align: center; margin-top: 12px;'
        btnWrap.appendChild(
          makeGenerateButton(
            summaryDisplay.kind === 'generated-with-failure' ? '🔄 再試行' : '🔄 再生成',
            'padding: 6px 12px; background: #f3e8ff; color: #7c3aed; border: 1px solid #c4b5fd; border-radius: 6px; cursor: pointer; font-size: 12px;'
          )
        )
        nodes.push(btnWrap)
        contentArea.replaceChildren(...nodes)
      } else if (summaryDisplay.kind === 'unavailable') {
        contentArea.replaceChildren(
          makeText('p', 'font-size: 14px; color: #9ca3af; text-align: center; padding: 16px;', 'OCR結果が短いため要約を生成できません')
        )
      } else if (summaryDisplay.kind === 'detail-error') {
        contentArea.replaceChildren(
          makeText('p', 'font-size: 14px; color: #ef4444; text-align: center; padding: 16px;', 'OCR結果の取得に失敗したため要約を生成できません')
        )
      } else {
        // failed / absent: メッセージ(あれば) + ボタン(同じonGenerateSummaryを呼ぶ)
        const wrap = doc.createElement('div')
        wrap.style.cssText = 'text-align: center; padding: 16px;'
        if (summaryDisplay.kind === 'failed') {
          wrap.appendChild(
            makeText(
              'p',
              'font-size: 14px; color: #ef4444; margin-bottom: 12px;',
              summaryDisplay.errorMessage ?? '要約の生成に失敗しました'
            )
          )
        } else if (summaryDisplay.errorMessage) {
          // absent(要約なしで依頼がskippedになった): 理由を伝えてボタンを残す
          wrap.appendChild(
            makeText('p', 'font-size: 13px; color: #6b7280; margin-bottom: 12px;', summaryDisplay.errorMessage)
          )
        }
        wrap.appendChild(
          makeGenerateButton(
            summaryDisplay.kind === 'failed' ? '🔄 再試行' : '🔄 AI要約を生成',
            'padding: 8px 16px; background: #f3e8ff; color: #7c3aed; border: 1px solid #c4b5fd; border-radius: 6px; cursor: pointer;'
          )
        )
        contentArea.replaceChildren(wrap)
      }
    } else {
      // #215: XSS 経路排除のため innerHTML → createElement + textContent (summary 修正と整合)。
      // OCR 結果は改行や文字制御を保持する必要があるため <pre> を使用。
      const ocrPre = globalThis.document.createElement('pre')
      ocrPre.style.fontSize = '12px'
      ocrPre.style.whiteSpace = 'pre-wrap'
      ocrPre.style.fontFamily = 'monospace'
      ocrPre.style.lineHeight = '1.5'
      ocrPre.style.margin = '0'
      if (isDetailError) {
        ocrPre.style.color = '#ef4444'
        ocrPre.textContent = 'OCR結果の取得に失敗しました'
      } else {
        ocrPre.style.color = '#4b5563'
        ocrPre.textContent = ocrResult || 'OCR結果なし'
      }
      contentArea.replaceChildren(ocrPre)
    }

    content.appendChild(header)
    content.appendChild(scrollContainer)
    container.appendChild(content)

    // 背景クリックで閉じる（イベント伝播は必ず止める）
    container.onclick = (e) => {
      e.stopPropagation()
      e.preventDefault()
      if (e.target === container) {
        onClose()
      }
    }
    container.onmousedown = (e) => {
      e.stopPropagation()
    }
    container.ontouchstart = (e) => {
      // 背景タッチの場合のみ閉じる
      if (e.target === container) {
        e.preventDefault()
        onClose()
      }
    }

    // AI要約生成ボタン
    const generateBtn = contentArea.querySelector<HTMLElement>('#generate-summary-btn')
    if (generateBtn) {
      generateBtn.onclick = (e) => {
        e.preventDefault()
        e.stopPropagation()
        onGenerateSummary()
      }
    }

    // body に追加
    globalThis.document.body.appendChild(container)

    // body スクロール防止
    const originalOverflow = globalThis.document.body.style.overflow
    globalThis.document.body.style.overflow = 'hidden'

    return () => {
      globalThis.document.body.style.overflow = originalOverflow
      if (container.parentNode) {
        container.parentNode.removeChild(container)
      }
    }
    // ADR-0027 PR4c(crossreview反映): 依存配列をsummaryDisplay.kind/summaryText/errorMessageに
    // 変更し、生成中表示もkind==='generating'の分岐で描画することで、旧来「isGeneratingSummary
    // 専用の別effect」を廃止した。旧実装ではhandleGenerateSummaryがuseCallback化されておらず
    // 親レンダーのたびに新しい関数参照になるため、主effect(依存配列にonGenerateSummaryを含む)が
    // 再実行されてDOMを再構築する一方、専用effect(isGeneratingSummaryの値が不変なら再実行され
    // ない)がボタン文言を追従できず、生成中でも「生成中」表示が消えうる構造的バグがあった
    // (codex crossreviewで実装確認済み)。kindを主effectの依存に含めることで一本化する。
    // 新規に描画へ使う値(showSummaryTruncationNotice)も依存配列へ含めないと、OCR全文の遅延取得後に
    // 注記が反映されない(effect内で参照する外部値は全て依存配列に入れる)。
  }, [type, ocrResult, isDetailError, summaryDisplay.kind, summaryDisplay.summaryText, summaryDisplay.errorMessage, showSummaryTruncationNotice, onClose, onGenerateSummary])

  return null // DOMはuseEffectで直接操作
}


// ステータス設定
const STATUS_CONFIG: Record<DocumentStatus, { label: string; variant: 'default' | 'secondary' | 'success' | 'warning' | 'destructive' }> = {
  pending: { label: '待機中', variant: 'secondary' },
  processing: { label: '処理中', variant: 'warning' },
  processed: { label: '完了', variant: 'success' },
  error: { label: 'エラー', variant: 'destructive' },
  split: { label: '分割済', variant: 'default' },
}

// メタ情報行
function MetaRow({ icon: Icon, label, value }: { icon: React.ElementType; label: string; value: React.ReactNode }) {
  return (
    <div className="flex items-start gap-3 py-2">
      <Icon className="mt-0.5 h-4 w-4 flex-shrink-0 text-gray-400" />
      <div className="min-w-0 flex-1">
        <p className="text-xs text-gray-500">{label}</p>
        <p className="truncate text-sm text-gray-900">{value || '-'}</p>
      </div>
    </div>
  )
}

// 編集可能メタ情報行
function EditableMetaRow({
  icon: Icon,
  label,
  value,
  editValue,
  isEditing,
  onChange,
  type = 'text',
}: {
  icon: React.ElementType
  label: string
  value: React.ReactNode
  editValue?: string
  isEditing: boolean
  onChange?: (value: string) => void
  type?: 'text' | 'date'
}) {
  return (
    <div className="flex items-start gap-3 py-2">
      <Icon className="mt-0.5 h-4 w-4 flex-shrink-0 text-gray-400" />
      <div className="min-w-0 flex-1">
        <p className="text-xs text-gray-500">{label}</p>
        {isEditing && onChange ? (
          <Input
            type={type}
            value={editValue || ''}
            onChange={(e) => onChange(e.target.value)}
            className="mt-1 h-8 text-sm"
          />
        ) : (
          <p className="truncate text-sm text-gray-900">{value || '-'}</p>
        )}
      </div>
    </div>
  )
}

export function DocumentDetailModal({ documentId, open, onOpenChange }: DocumentDetailModalProps) {
  const { data: document, isLoading, isError, error, refetch } = useDocument(documentId)
  // オンデマンドdetail取得 (ADR-0018 Phase D PR-D3、Issue #547): モーダルが開いている
  // 間のみ documents/{id}/detail/main を読む。一覧・処理履歴では読まない(egress削減)
  // isLoading/isError は Phase E 事前調査の既知リスク対応で取得: detail取得が
  // 未完了・失敗のまま PdfSplitModal を操作すると pageResults 欠落により
  // documentType/customerName が黙って「未判定」化するため、状態をUIに反映する。
  const {
    data: detailFields,
    isLoading: isDetailLoading,
    isError: isDetailError,
    error: detailError,
  } = useDocumentDetail(documentId, {
    enabled: open,
    status: document?.status,
  })
  const resolved = resolveDetailFields(detailFields, document)
  const [isSplitModalOpen, setIsSplitModalOpen] = useState(false)
  const [isDuplicateModalOpen, setIsDuplicateModalOpen] = useState(false) // 他の利用者用に複製 (ADR-0032)
  const [downloadUrl, setDownloadUrl] = useState<string | null>(null)
  const [urlLoading, setUrlLoading] = useState(false)
  const [urlRefreshKey, setUrlRefreshKey] = useState(0) // URL強制リフレッシュ用
  const [isMetadataCollapsed, setIsMetadataCollapsed] = useState(true) // モバイルでメタ情報を折りたたみ（初期は折りたたみ）
  const [isGeneratingSummary, setIsGeneratingSummary] = useState(false) // AI要約生成中
  // 要約の依頼を受け付けた案内ダイアログ(トーストはすぐ消えて読めないため、OKで閉じるダイアログにする)
  const [showSummaryQueuedDialog, setShowSummaryQueuedDialog] = useState(false)
  // 現在開いている書類のID(閉じている間はnull)。要約の依頼は非同期のため、応答が返る頃には書類が閉じられている/
  // 別の書類に切り替わっていることがある。その場合に受付ダイアログを別の画面へ出さないために使う。
  const openDocumentIdRef = useRef<string | null>(null)
  useEffect(() => {
    openDocumentIdRef.current = open ? documentId : null
    // 閉じた・別の書類に切り替わった場合は、前の書類の受付ダイアログを残さない
    setShowSummaryQueuedDialog(false)
  }, [open, documentId])
  // ADR-0027 PR4c: 7 kindの判定を1箇所で計算し、デスクトップ・モバイル双方へ渡す
  // (#193型の食い違い防止)。
  const summaryDisplay = deriveSummaryDisplayState({
    summary: document?.summary,
    summaryState: document?.summaryState,
    summaryErrorKind: document?.summaryErrorKind,
    ocrResult: resolved.ocrResult,
    ocrResultUrl: document?.ocrResultUrl,
    isDetailError,
    isGeneratingSummary,
  })
  // OCR全文が8,000字超(オフロード文書は常に)の場合の「先頭約8,000字を要約」注記(backendは先頭のみ送る)
  const showSummaryTruncationNotice = shouldShowSummaryTruncationNotice(resolved.ocrResult, document?.ocrResultUrl)
  // デスクトップ用: 排他的アコーディオン
  const [expandedSection, setExpandedSection] = useState<'summary' | 'ocr' | null>('summary')
  // モバイル用: ポップアップ表示
  const [mobilePopup, setMobilePopup] = useState<'summary' | 'ocr' | null>(null)
  // 閉じる確認ダイアログ
  const [showCloseDialog, setShowCloseDialog] = useState(false)
  // 編集モードで閉じる確認ダイアログ
  const [showEditCloseDialog, setShowEditCloseDialog] = useState(false)
  // ダウンロード確認ダイアログ
  const [showDownloadDialog, setShowDownloadDialog] = useState(false)
  // 再処理確認ダイアログ
  const [showReprocessDialog, setShowReprocessDialog] = useState(false)
  const { reprocess, reprocessingId } = useReprocessDocument()
  const isReprocessing = reprocessingId !== null && reprocessingId === documentId
  // 複数顧客FAX複製機能 (GOAL.md D4): 「自動配信・要整理」の識別は distributionId && !verified
  const isUnorganizedDistribution = !!document?.distributionId && !document?.verified
  const { data: distributionSiblingCount } = useDistributionSiblingCount(
    isUnorganizedDistribution ? document?.distributionId : undefined
  )
  // 削除確認ダイアログ
  const [showDeleteDialog, setShowDeleteDialog] = useState(false)
  const [isDeleting, setIsDeleting] = useState(false)

  const queryClient = useQueryClient()

  // useDocument(3秒ポーリング)とuseDocumentDetail(同じく3秒だが独立タイマー)は
  // 非同期のため、OCR完了(status: pending/processing → 確定)を親側のpollが先に
  // 観測した場合、detail側は「もうpending/processingではない」と判定してポーリングを
  // 止めてしまい、直前の(完了直前の)古いdetailで固定されるレースがありうる。
  // 状態遷移を検知した時点で1回だけdetailを明示的に再取得し、この窓を閉じる。
  const prevStatusRef = useRef<DocumentStatus | undefined>(undefined)
  useEffect(() => {
    const prevStatus = prevStatusRef.current
    const currentStatus = document?.status
    const wasInFlight = prevStatus === 'pending' || prevStatus === 'processing'
    const isSettled = currentStatus !== undefined && currentStatus !== 'pending' && currentStatus !== 'processing'
    if (wasInFlight && isSettled) {
      queryClient.invalidateQueries({ queryKey: ['documentDetail', documentId] })
    }
    prevStatusRef.current = currentStatus
  }, [document?.status, documentId, queryClient])

  // 同姓同名判定(2026-07-26追加)。useCustomers()のキャッシュ共有により追加フェッチなし。
  // 同姓同名バッジ表示に使う(useDocumentVerificationの確定判定は、キャッシュ鮮度の
  // 問題を避けるためfetchFreshCustomerIdentityLookup()で別途取得する、codexレビュー
  // 指摘P2・5回目参照)。
  const identityLookup = useCustomerIdentityLookup()

  // 確認ステータス管理（楽観的更新で即時反映）
  const {
    isUpdating: isVerifying,
    error: verifyError,
    markAsVerified,
    markAsUnverified,
  } = useDocumentVerification(document)

  // マスターデータ取得（編集時のドロップダウン用）
  // useDocumentEditより前に呼ぶ: customersを渡して同姓同名の曖昧性判定に使う(ADR-0022
  // 顧客未確定ゲート再設計、2026-07-25)。
  const { data: customers } = useCustomers()
  const resolveOfficialName = useMemo(() => buildOfficialNameResolver(customers ?? []), [customers])
  const { data: offices } = useOffices()
  const { data: documentTypes } = useDocumentTypes()
  const { data: careManagers } = useCareManagers()

  // 編集機能
  const {
    isEditing,
    isSaving,
    editedFields,
    startEditing,
    cancelEditing,
    updateField,
    saveChanges,
    error: editError,
  } = useDocumentEdit(document, customers)

  // エイリアス登録
  const { addAlias, isAdding: isAddingAlias } = useMasterAlias()
  const [rememberDocTypeNotation, setRememberDocTypeNotation] = useState(false)
  const [rememberCustomerNotation, setRememberCustomerNotation] = useState(false)
  const [rememberOfficeNotation, setRememberOfficeNotation] = useState(false)

  // 学習履歴
  const { data: historyData } = useAliasLearningHistory({ pageSize: 3 })
  const { invalidate: invalidateHistory } = useInvalidateAliasLearningHistory()

  // マスターデータをMasterSelectField用に変換
  const customerItems = (customers || []).map(c => ({
    id: c.id,
    name: c.name,
    officialName: c.officialName,
    subText: c.furigana,
    notes: c.notes,
  }))
  const officeItems = (offices || []).map(o => ({
    id: o.id,
    name: o.name,
    subText: o.shortName,
    notes: o.notes,
  }))
  const documentTypeItems = (documentTypes || []).map(d => ({
    id: d.id ?? d.name,
    name: d.name,
  }))
  const careManagerItems = (careManagers || []).map(cm => ({
    id: cm.id ?? cm.name,
    name: cm.name,
    subText: cm.email,
  }))

  // OCR候補をMasterSelectField用に変換（優先表示用）
  const suggestedCustomerItems = document?.customerCandidates?.map(c => ({
    id: c.customerId || '',
    name: c.customerName || '',
    officialName: resolveOfficialName(c.customerId, c.customerName),
    subText: c.customerNameKana,
    notes: c.notes,
    score: c.score,
  })).filter(c => c.id && c.name) || []

  const suggestedOfficeItems = document?.officeCandidates?.map(o => ({
    id: o.officeId || '',
    name: o.officeName || '',
    subText: o.shortName,
    notes: o.notes,
    score: o.score,
  })).filter(o => o.id && o.name) || []

  // 編集保存成功時
  const handleSave = async () => {
    // 顧客エイリアス登録（チェックが入っている場合）
    if (rememberCustomerNotation && document && editedFields.customerName) {
      const originalCustomer = document.customerName || ''
      const newCustomerName = editedFields.customerName
      // MasterSelectFieldの選択時にeditedFields.customerIdが常に同期される(:1141参照)ため、
      // それを優先してcustomerIdで特定する。名前一致のみ(customers?.find(c => c.name === ...))
      // だと同姓同名の別人が存在する場合に先頭の1件へ誤ってエイリアス登録しうる
      // (Codex plan review指摘、2026-07-26。フリーテキスト入力等でcustomerIdが空の場合のみ
      // 名前一致にフォールバックする)。
      const selectedCustomer = editedFields.customerId
        ? customers?.find(c => c.id === editedFields.customerId)
        : customers?.find(c => c.name === newCustomerName)
      if (selectedCustomer && originalCustomer !== newCustomerName) {
        try {
          await addAlias('customer', selectedCustomer.id, originalCustomer)
        } catch (err) {
          console.error('Failed to add customer alias:', err)
        }
      }
    }

    // 事業所エイリアス登録（チェックが入っている場合）
    if (rememberOfficeNotation && document && editedFields.officeName) {
      const originalOffice = document.officeName || ''
      const newOfficeName = editedFields.officeName
      const selectedOffice = offices?.find(o => o.name === newOfficeName)
      if (selectedOffice && originalOffice !== newOfficeName) {
        try {
          await addAlias('office', selectedOffice.id, originalOffice)
        } catch (err) {
          console.error('Failed to add office alias:', err)
        }
      }
    }

    // 書類種別エイリアス登録（チェックが入っている場合）
    if (rememberDocTypeNotation && document && editedFields.documentType) {
      const originalDocType = document.documentType || ''
      const newDocType = editedFields.documentType
      // 新しい書類種別のマスターIDを取得
      const selectedDocType = documentTypes?.find(d => d.name === newDocType)
      if (selectedDocType?.id && originalDocType !== newDocType && originalDocType !== '不明文書' && originalDocType !== '未判定') {
        try {
          await addAlias('document', selectedDocType.id, originalDocType)
        } catch (err) {
          console.error('Failed to add document type alias:', err)
        }
      }
    }

    const success = await saveChanges()
    if (success) {
      setRememberDocTypeNotation(false)
      setRememberCustomerNotation(false)
      setRememberOfficeNotation(false)
      // 学習履歴を更新
      if (rememberCustomerNotation || rememberOfficeNotation || rememberDocTypeNotation) {
        invalidateHistory()
      }
    }
  }

  // AI要約を依頼(登録のみ)。生成そのものはbackendのバッチが非同期に実行し、Firestoreの
  // summaryStateがpending→processing→done/errorと変わるのをuseDocumentのポーリングで追従する。
  // isGeneratingSummaryは「登録API呼び出し〜登録後の再取得完了」までの短い間だけ立て、
  // finallyで必ず下ろす(登録成功後に残して「永久に作成中」にしない)。依頼済みの状態は
  // refetch後のsummaryState(pending/processing)=queued/generatingが引き継ぐ。
  const handleGenerateSummary = async () => {
    if (!documentId || isGeneratingSummary) return

    const requestedDocumentId = documentId
    setIsGeneratingSummary(true)
    try {
      // 応答は{success, queued, alreadyQueued}。alreadyQueued:trueでも同じ案内を出す(冪等)
      await callFunction<{ docId: string }, { success: boolean; queued: boolean; alreadyQueued: boolean }>(
        'regenerateSummary', { docId: documentId }, { timeout: 30_000 }
      )
      // トーストではなく、OKボタンで閉じるダイアログで案内する(すぐ消えて読めないため)
      // 応答を待つ間に書類が閉じられた/切り替わった場合は出さない(別の画面に出てしまうため)
      if (openDocumentIdRef.current === requestedDocumentId) {
        setShowSummaryQueuedDialog(true)
      }
    } catch (err) {
      console.error('Failed to request summary:', err)
      // failed-precondition(準備中・対象外・OCR未完了)/not-found等はBE(regenerateSummary.ts)が
      // 具体的な日本語メッセージをHttpsErrorのmessageに詰めて投げる運用のため、
      // getCallableErrorMessage側でそのまま返す(他の呼び出し元と同じ単一の判定ロジックを共有する)。
      toast.error(getCallableErrorMessage(err, '要約の作成依頼に失敗しました'))
      setIsGeneratingSummary(false)
      return
    }

    // 登録は成功済み。以降の再取得の失敗を「依頼に失敗」と誤って伝えない(登録とは別の失敗)。
    // キャッシュを無効化して再取得(登録時にsummaryState:'pending'が書かれている)
    try {
      await queryClient.invalidateQueries({ queryKey: ['document', documentId] })
      await refetch()
    } catch (err) {
      console.error('Failed to refresh document after summary request:', err)
      toast.error('依頼は受け付けましたが、画面の更新に失敗しました。しばらくしてから開き直してください')
    } finally {
      setIsGeneratingSummary(false)
    }
  }

  // 顧客確定状態を判定（Phase 7）
  const needsCustomerConfirmation = document ? !isCustomerConfirmed(document) : false

  // 事業所確定状態を判定（Phase 8 同名対応）
  const needsOfficeConfirmation = document
    ? document.officeConfirmed === false && document.officeCandidates && document.officeCandidates.length > 0
    : false

  const unconfirmedReason = document
    ? resolveCustomerUnconfirmedReason(document, {
        customerMasterName: document.customerId
          ? (identityLookup.customerMasterNameById.get(document.customerId) ?? null)
          : null,
        sameNameCollisionNames: identityLookup.sameNameCollisionNames,
      })
    : null
  const isSameNameCollision = unconfirmedReason === 'same-name-collision'
  // 同名衝突の候補一覧(フリガナ・担当ケアマネ併記、staleな`allCustomerCandidates`より情報量が多い)。
  // typeof c.name === 'string'ガード: useCustomers()はFirestore生データをname: doc.data().name as stringで
  // castしており実行時保証がない。name欠損マスターが1件でもあるとc.name.trim()がTypeErrorでモーダル自体が
  // クラッシュする(shared/customerIdentity.tsのfindSameNameCollisionNamesと同種のregression、Codex
  // review-diff plan mode指摘で発覚、2026-07-26)。
  // stripInternalSpaces正規化後で比較する(Issue #753対応、2026-08-01): isSameNameCollision
  // (findSameNameCollisionNames経由)が内部スペース表記ゆれ(例:「鬼頭 京子」/「鬼頭京子」)も
  // 衝突として検出するよう拡張されたため、ここも同じ正規化で揃えないと「バッジは点灯するが
  // 候補一覧が空」という不整合UIになる。
  const collidingMasters = isSameNameCollision && document
    ? (customers ?? []).filter(c =>
        typeof c.name === 'string'
        && stripInternalSpaces(c.name.trim()) === stripInternalSpaces((document.customerName ?? '').trim())
      )
    : []

  // ドキュメントが変わったらdownloadUrlをリセット
  useEffect(() => {
    setDownloadUrl(null)
    setUrlLoading(false)
  }, [documentId])

  // gs:// URL を HTTPS ダウンロードURLに変換
  useEffect(() => {
    async function convertGsUrl() {
      if (!document?.fileUrl) {
        setDownloadUrl(null)
        return
      }

      // 既にHTTPS URLの場合はそのまま使用
      if (document.fileUrl.startsWith('https://')) {
        // キャッシュバスト用にタイムスタンプを追加
        const separator = document.fileUrl.includes('?') ? '&' : '?'
        setDownloadUrl(`${document.fileUrl}${separator}t=${urlRefreshKey}`)
        return
      }

      // gs:// URLの場合は変換
      if (document.fileUrl.startsWith('gs://')) {
        setUrlLoading(true)
        try {
          // gs://bucket/path から path を抽出
          const gsUrl = document.fileUrl
          const match = gsUrl.match(/^gs:\/\/[^/]+\/(.+)$/)
          if (match) {
            const filePath = match[1]
            const fileRef = ref(storage, filePath)
            const url = await getDownloadURL(fileRef)
            // キャッシュバスト用にタイムスタンプを追加
            const separator = url.includes('?') ? '&' : '?'
            setDownloadUrl(`${url}${separator}t=${urlRefreshKey}`)
          } else {
            console.error('Invalid gs:// URL format:', gsUrl)
            setDownloadUrl(null)
          }
        } catch (err) {
          console.error('Failed to get download URL:', err)
          setDownloadUrl(null)
        } finally {
          setUrlLoading(false)
        }
      }
    }

    convertGsUrl()
  }, [document?.fileUrl, urlRefreshKey])

  // 実際のダウンロード処理
  const executeDownload = async () => {
    if (!downloadUrl || !document) return

    try {
      // ファイルをfetchしてBlobとして取得
      const response = await fetch(downloadUrl)
      const blob = await response.blob()

      // ダウンロードリンクを作成
      const url = URL.createObjectURL(blob)
      const link = window.document.createElement('a')
      link.href = url
      link.download = getDisplayFileName(document) || 'document.pdf'
      window.document.body.appendChild(link)
      link.click()
      window.document.body.removeChild(link)
      URL.revokeObjectURL(url)
    } catch (error) {
      console.error('Download failed:', error)
      // フォールバック: 新しいタブで開く
      window.open(downloadUrl, '_blank')
    }
  }

  // ダウンロードボタンクリック時（未確認なら確認ダイアログを表示）
  const handleDownload = () => {
    if (!downloadUrl || !document) return

    // 分割元は確認済みにしない(Drive出力が起動して一人の利用者のフォルダへ保存されうる)ため、
    // 確認ダイアログを出さず直接ダウンロードする
    if (!document.verified && !isSplitDocument(document)) {
      // 未確認の場合は確認ダイアログを表示
      setShowDownloadDialog(true)
    } else {
      // 確認済みの場合は直接ダウンロード
      executeDownload()
    }
  }

  // 確認済みにしてダウンロード
  const handleVerifyAndDownload = async () => {
    await markAsVerified()
    setShowDownloadDialog(false)
    executeDownload()
  }

  // 確認なしでダウンロード
  const handleDownloadWithoutVerify = () => {
    setShowDownloadDialog(false)
    executeDownload()
  }

  // 分割成功時
  const handleSplitSuccess = () => {
    refetch()
    setIsSplitModalOpen(false)
  }

  // 再処理ハンドラ (#524: useReprocessDocument に共通化。processed 書類の再解析にも対応)
  const handleReprocess = async () => {
    if (!documentId) return
    const ok = await reprocess(documentId)
    if (ok) setShowReprocessDialog(false)
  }

  // 個別削除
  const handleDelete = async () => {
    // 分割元は削除しない(元PDFと親レコードが失われると分割元の参照・復旧ができなくなる)
    if (!documentId || isDeleting || (document && isSplitDocument(document))) return
    setIsDeleting(true)
    try {
      await callFunction<{ documentId: string }, { success: boolean; warnings?: string[] }>(
        'deleteDocument', { documentId }, { timeout: 60_000 }
      )
      // 一覧キャッシュから削除
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      queryClient.setQueriesData<any>(
        { queryKey: ['documentsInfinite'] },
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        (oldData: any) => {
          if (!oldData?.pages) return oldData
          return {
            ...oldData,
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            pages: oldData.pages.map((page: any) => ({
              ...page,
              documents: page.documents.filter((doc: { id: string }) => doc.id !== documentId),
            })),
          }
        }
      )
      // 2026-09-08追記: カーソルベースページネーションでは削除で詰まった行数を
      // 後続ページ取得が埋め合わせない(次ページのカーソルが削除前の値のまま変わらない
      // ため、削除件数分のドキュメントが以後表示されなくなる)。以前は30秒毎の全ページ
      // 自動再取得が自己修復していたが全廃したため、dirty化してバナー経由で気付ける
      // ようにする(documentsInfinite自体のinvalidateは元々このハンドラに存在しなかった。
      // DocumentsPage.tsxのバナーに合わせて追加)。
      markDocumentsInfiniteStale(queryClient)
      queryClient.invalidateQueries({ queryKey: ['documentStats'] })
      // documentGroupsだけでなくgroupDocuments/groupStatsも無効化する
      // (2026-08-06、PR #802セカンドオピニオンレビューで発覚した漏れを解消)
      invalidateGroupQueries(queryClient)
      setShowDeleteDialog(false)
      onOpenChange(false)
      toast.success('書類を削除しました')
    } catch (err) {
      console.error('Failed to delete document:', err)
      toast.error('書類の削除に失敗しました')
    } finally {
      setIsDeleting(false)
    }
  }

  // 分割可能かどうか（複数ページのPDFで、processed状態）
  const canSplit = document &&
    document.totalPages > 1 &&
    document.mimeType === 'application/pdf' &&
    document.status === 'processed'

  // 複製可能かどうか(処理完了済みで、分割元ではない書類)。利用者が確定済みかどうかなど、
  // その他の実行条件はサーバー側が判定し、満たさない場合は理由をトーストで伝える (ADR-0032)
  const canDuplicate = document &&
    document.status === 'processed' &&
    !document.isSplitSource

  // PdfSplitModal は pageResults を分割プレビュー生成に使うため、detail優先の
  // 解決値で上書きして渡す (ADR-0018 Phase D PR-D3)
  const documentForSplit = document ? { ...document, pageResults: resolved.pageResults } : document

  // 閉じる時のハンドラ（編集中または未確認の場合はダイアログを表示）
  const handleOpenChange = (newOpen: boolean) => {
    if (!newOpen) {
      // 閉じようとしている
      if (isEditing) {
        // 編集モードの場合は編集破棄の確認ダイアログを表示
        setShowEditCloseDialog(true)
      } else if (document && !document.verified && !isSplitDocument(document)) {
        // 未確認の場合はOCR確認ダイアログを表示(分割元は確認済みにしないため出さない)
        setShowCloseDialog(true)
      } else {
        onOpenChange(newOpen)
      }
    } else {
      onOpenChange(newOpen)
    }
  }

  // 確認済みにして閉じる
  const handleVerifyAndClose = async () => {
    await markAsVerified()
    setShowCloseDialog(false)
    onOpenChange(false)
  }

  // 未確認のまま閉じる
  const handleCloseWithoutVerify = () => {
    setShowCloseDialog(false)
    onOpenChange(false)
  }

  // 編集を破棄して閉じる
  const handleDiscardAndClose = () => {
    cancelEditing()
    setShowEditCloseDialog(false)
    // 編集キャンセル後、未確認の場合はOCR確認ダイアログを表示
    if (document && !document.verified && !isSplitDocument(document)) {
      setShowCloseDialog(true)
    } else {
      onOpenChange(false)
    }
  }

  // 編集を続ける（閉じない）
  const handleContinueEditing = () => {
    setShowEditCloseDialog(false)
  }

  return (
    <>
    <Dialog open={open} onOpenChange={handleOpenChange} modal={false}>
      <DialogContent
        className="flex h-[90vh] w-[95vw] max-w-[1100px] flex-col p-0 [&>button.absolute]:hidden"
        aria-describedby={undefined}
        onInteractOutside={(e) => {
          // ポップアップ・モーダル・確認ダイアログ表示中は外側クリックでDialogを閉じない
          if (mobilePopup !== null || isSplitModalOpen || isDuplicateModalOpen || showReprocessDialog || showCloseDialog || showEditCloseDialog || showDownloadDialog || showDeleteDialog) {
            e.preventDefault()
          } else {
            handleOpenChange(false)
          }
        }}
        onPointerDownOutside={(e) => {
          if (mobilePopup !== null || isSplitModalOpen || isDuplicateModalOpen || showReprocessDialog || showCloseDialog || showEditCloseDialog || showDownloadDialog || showDeleteDialog) {
            e.preventDefault()
          }
        }}
        onEscapeKeyDown={(e) => {
          // ポップアップ表示中はESCでポップアップを閉じる
          if (mobilePopup !== null) {
            e.preventDefault()
            setMobilePopup(null)
          }
        }}
      >
        {isLoading ? (
          <>
            <VisuallyHidden>
              <DialogTitle>書類詳細を読み込み中</DialogTitle>
            </VisuallyHidden>
            <div className="flex flex-1 items-center justify-center">
              <Loader2 className="h-8 w-8 animate-spin text-gray-400" />
              <span className="ml-2 text-gray-500">読み込み中...</span>
            </div>
          </>
        ) : isError ? (
          <>
            <VisuallyHidden>
              <DialogTitle>エラー</DialogTitle>
            </VisuallyHidden>
            <div className="flex flex-1 flex-col items-center justify-center text-red-500">
              <AlertCircle className="mb-2 h-8 w-8" />
              <p>データの読み込みに失敗しました</p>
              <p className="text-sm text-gray-500">{error?.message}</p>
            </div>
          </>
        ) : document ? (
          <>
            {/* ヘッダー */}
            <DialogHeader className="flex-shrink-0 border-b p-3 sm:p-4">
              <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
                <div className="flex items-center gap-2 sm:gap-3">
                  <FileText className="hidden h-6 w-6 text-gray-400 sm:block" />
                  <div className="min-w-0 flex-1">
                    <DialogTitle className="truncate text-base sm:text-lg">{getDisplayFileName(document)}</DialogTitle>
                    <div className="flex items-center gap-2 mt-0.5">
                      <p className="text-xs text-gray-500 sm:text-sm">{document.documentType || '未判定'}</p>
                      {document.category && (
                        <Badge variant="outline" className="text-xs">{document.category}</Badge>
                      )}
                    </div>
                  </div>
                  <Badge variant={(STATUS_CONFIG[document.status] || STATUS_CONFIG.pending).variant}>
                    {(document.status === 'pending' || document.status === 'processing') && (
                      <Loader2 className="mr-1 h-3 w-3 animate-spin" />
                    )}
                    {(STATUS_CONFIG[document.status] || STATUS_CONFIG.pending).label}
                  </Badge>
                </div>
                <div className="flex items-center gap-1 sm:gap-2">
                  {(document.status === 'error' || document.status === 'processed') && (
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={() => setShowReprocessDialog(true)}
                      className="text-blue-600 border-blue-300 hover:bg-blue-50"
                    >
                      <RefreshCw className="h-4 w-4 sm:mr-1" />
                      <span className="hidden sm:inline">
                        {document.status === 'processed' ? 'AIで再解析' : '再処理'}
                      </span>
                    </Button>
                  )}
                  {canSplit && (
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={() => setIsSplitModalOpen(true)}
                      className="text-orange-600 border-orange-300 hover:bg-orange-50"
                    >
                      <Scissors className="h-4 w-4 sm:mr-1" />
                      <span className="hidden sm:inline">PDF分割</span>
                    </Button>
                  )}
                  {canDuplicate && (
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={() => setIsDuplicateModalOpen(true)}
                      disabled={isEditing}
                      aria-label="他の利用者用に複製"
                      title="他の利用者用に複製"
                      className="text-teal-700 border-teal-300 hover:bg-teal-50 disabled:opacity-40"
                    >
                      <Copy className="h-4 w-4 sm:mr-1" />
                      <span className="hidden sm:inline">他の利用者用に複製</span>
                    </Button>
                  )}
                  <Button variant="outline" size="sm" onClick={handleDownload} disabled={!downloadUrl}>
                    <Download className="h-4 w-4 sm:mr-1" />
                    <span className="hidden sm:inline">ダウンロード</span>
                  </Button>
                  {downloadUrl && (
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={() => window.open(downloadUrl, '_blank')}
                    >
                      <ExternalLink className="h-4 w-4 sm:mr-1" />
                      <span className="hidden sm:inline">新しいタブで開く</span>
                    </Button>
                  )}
                  {/* 削除ボタン（ホワイトリスト登録済みユーザーに許可、編集中は無効。Issue #1037）。
                      分割元は削除できない(元PDFと親レコードの参照を保つ) */}
                  {!isSplitDocument(document) && (
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={() => setShowDeleteDialog(true)}
                      disabled={isEditing}
                      className="text-red-600 border-red-300 hover:bg-red-50 disabled:opacity-40"
                    >
                      <Trash2 className="h-4 w-4 sm:mr-1" />
                      <span className="hidden sm:inline">削除</span>
                    </Button>
                  )}
                  {/* 閉じるボタン（独立・明確に表示） */}
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={() => handleOpenChange(false)}
                    className="ml-2 h-8 w-8 rounded-full p-0 hover:bg-gray-200"
                  >
                    <X className="h-5 w-5" />
                  </Button>
                </div>
              </div>
            </DialogHeader>

            {/* コンテンツエリア */}
            <div className="flex min-h-0 flex-1 flex-col overflow-hidden md:flex-row">
              {/* PDFビューアー（モバイル: flex-1で残り領域、デスクトップ: flex-1） */}
              <div className={`min-w-0 min-h-0 flex-1 bg-gray-100 md:h-auto`}>
                {urlLoading ? (
                  <div className="flex h-full items-center justify-center">
                    <Loader2 className="h-8 w-8 animate-spin text-gray-400" />
                    <span className="ml-2 text-gray-500">ファイルを読み込み中...</span>
                  </div>
                ) : downloadUrl && document.mimeType === 'application/pdf' ? (
                  <PdfViewer
                    key={`pdf-${urlRefreshKey}`} // キャッシュ回避のため強制再マウント
                    fileUrl={downloadUrl}
                    totalPages={document.totalPages}
                    // 分割元は回転保存しない(親の fileUrl が回転後PDFに切り替わると、子PDFの復旧が
                    // 分割時と異なるPDFから再生成されうる)。documentId を渡さないと保存ボタンが出ない
                    documentId={isSplitDocument(document) ? undefined : document.id}
                    onRotationSaved={async () => {
                      // 回転保存後、URLキャッシュをクリア
                      setDownloadUrl(null)
                      setUrlLoading(true)
                      // まずrefetchを待ってから新しいURLを取得
                      await refetch()
                      // refetch完了後にURLリフレッシュキーを更新
                      setUrlRefreshKey((prev) => prev + 1)
                    }}
                  />
                ) : downloadUrl ? (
                  // PDF以外のファイル（画像など）
                  <div className="flex h-full items-center justify-center">
                    <img
                      src={downloadUrl}
                      alt={document.fileName}
                      className="max-h-full max-w-full object-contain"
                    />
                  </div>
                ) : (
                  <div className="flex h-full flex-col items-center justify-center text-gray-500">
                    <FileText className="mb-4 h-16 w-16 text-gray-300" />
                    <p>プレビューを表示できません</p>
                  </div>
                )}
              </div>

              {/* メタ情報サイドバー（モバイル: 下部表示・折りたたみ可、デスクトップ: サイドバー） */}
              <div
                className={`w-full border-t bg-white transition-all duration-200 md:flex md:h-auto md:w-72 md:flex-col md:flex-shrink-0 md:border-l md:border-t-0 md:p-4 ${
                  isMetadataCollapsed
                    ? 'h-12 flex-shrink-0 overflow-hidden px-3 py-2 md:h-auto md:overflow-y-auto'
                    : 'min-h-0 max-h-[45vh] flex-shrink-0 overflow-y-auto overscroll-contain p-3 [-webkit-overflow-scrolling:touch] md:max-h-none md:overflow-y-auto'
                }`}
              >
                <div className={`flex items-center justify-between ${isMetadataCollapsed ? '' : 'mb-4'}`}>
                  {/* モバイル用折りたたみボタン */}
                  <button
                    type="button"
                    onClick={() => setIsMetadataCollapsed(!isMetadataCollapsed)}
                    className="flex items-center gap-2 md:hidden"
                  >
                    {isMetadataCollapsed ? (
                      <ChevronDown className="h-4 w-4 text-gray-500" />
                    ) : (
                      <ChevronUp className="h-4 w-4 text-gray-500" />
                    )}
                    <h3 className="text-sm font-semibold text-gray-900">書類情報</h3>
                  </button>
                  {/* デスクトップ用タイトル + 確認ステータス */}
                  <div className="hidden md:flex items-center gap-3">
                    <h3 className="text-sm font-semibold text-gray-900">書類情報</h3>
                    {/* OCR確認トグルスイッチ（デスクトップ：インライン表示） */}
                    <div className="flex items-center gap-2">
                      <Switch
                        checked={document.verified || false}
                        onCheckedChange={(checked) => {
                          if (isVerifying) return // 連打防止
                          if (checked) {
                            markAsVerified()
                          } else {
                            markAsUnverified()
                          }
                        }}
                        disabled={isEditing || isVerifying || isSplitDocument(document)}
                        className={`data-[state=checked]:bg-green-500 cursor-pointer ${isVerifying ? 'opacity-50' : ''}`}
                      />
                      <span className={`text-xs font-medium ${document.verified ? 'text-green-700' : 'text-gray-500'}`}>
                        {document.verified ? '確認済み' : '未確認'}
                      </span>
                    </div>
                  </div>

                  {/* 右側のボタン群 */}
                  <div className="flex items-center gap-2">
                    {/* AI要約/OCRボタン（モバイルのみ表示） */}
                    <button
                      type="button"
                      onClick={() => setMobilePopup('summary')}
                      className="flex md:hidden items-center gap-1 px-2 py-1 rounded bg-purple-100 text-purple-700 text-xs font-medium hover:bg-purple-200 transition-colors"
                    >
                      <Sparkles className="h-3.5 w-3.5" />
                      <span className="hidden sm:inline">AI</span>要約
                    </button>
                    <button
                      type="button"
                      onClick={() => setMobilePopup('ocr')}
                      className="flex md:hidden items-center gap-1 px-2 py-1 rounded bg-slate-100 text-slate-700 text-xs font-medium hover:bg-slate-200 transition-colors"
                    >
                      <FileText className="h-3.5 w-3.5" />
                      OCR
                    </button>

                    {!isEditing ? (
                      <Button variant="ghost" size="sm" onClick={startEditing} className={isMetadataCollapsed ? 'md:flex hidden' : ''}>
                        <Pencil className="h-4 w-4 mr-1" />
                        編集
                      </Button>
                    ) : (
                    <div className={`flex gap-1 ${isMetadataCollapsed ? 'md:flex hidden' : ''}`}>
                      <Button
                        variant="ghost"
                        size="sm"
                        onClick={cancelEditing}
                        disabled={isSaving || isAddingAlias}
                      >
                        <X className="h-4 w-4" />
                      </Button>
                      <Button
                        variant="default"
                        size="sm"
                        onClick={handleSave}
                        // customerMasters(customers)が未ロードの間は保存を防ぐ(code-review high Finding 2
                        // + codex review P1、2026-07-25): useDocumentEditの同姓同名衝突判定は空配列を
                        // 「衝突なし」と誤判定するため、customers===undefinedの間(初回ロード中・クエリ
                        // 失敗時の両方を含む)は保存不可にする。isLoadingで判定するとクエリ失敗時に
                        // false に戻り(dataはundefinedのまま)ガードが外れてしまうため使わない。
                        disabled={isSaving || isAddingAlias || customers === undefined}
                      >
                        {isSaving || isAddingAlias ? (
                          <Loader2 className="h-4 w-4 animate-spin" />
                        ) : (
                          <Save className="h-4 w-4 mr-1" />
                        )}
                        保存
                      </Button>
                    </div>
                    )}
                  </div>{/* 右側ボタン群終了 */}
                </div>

                {/* 折りたたみコンテンツ（モバイルで折りたたみ可能、デスクトップは常時表示） */}
                <div className={`relative md:flex md:flex-col md:flex-1 md:min-h-0 md:overflow-y-auto ${isMetadataCollapsed ? 'hidden md:flex' : 'block'}`}>
                {editError && (
                  <div className="mb-4 rounded bg-red-50 p-2 text-xs text-red-600">
                    {editError}
                  </div>
                )}
                {verifyError && (
                  <div className="mb-4 hidden md:block rounded bg-red-50 p-2 text-xs text-red-600">
                    {verifyError}
                  </div>
                )}
                {isDetailError && (
                  <div className="mb-4 flex items-start gap-2 rounded bg-red-50 p-2 text-xs text-red-600">
                    <AlertCircle className="mt-0.5 h-3.5 w-3.5 flex-shrink-0" />
                    <span>
                      書類詳細（OCR結果・分割用ページ情報）の取得に失敗しました。
                      {detailError?.message ? `（${detailError.message}）` : ''}
                      再度開き直すか、しばらくしてからお試しください。
                    </span>
                  </div>
                )}

                {isEditing && (
                  <div className="mb-4 flex gap-2 rounded border border-blue-200 bg-blue-50 p-2 text-xs text-blue-700">
                    <Info className="mt-0.5 h-3.5 w-3.5 flex-shrink-0" />
                    <span>
                      ここでの編集は、この書類個別の記録のみ更新します。利用者・事業所・書類種別・担当ケアマネのマスタは変更されません。
                    </span>
                  </div>
                )}

                <div className="divide-y">
                  {/* 顧客名 */}
                  <div className="flex items-start gap-3 py-2">
                    <User className="mt-0.5 h-4 w-4 flex-shrink-0 text-gray-400" />
                    <div className="min-w-0 flex-1">
                      <p className="text-xs text-gray-500">利用者名</p>
                      {isEditing ? (
                        <div className="mt-1">
                          {/* 編集時の警告（複数候補がある場合） */}
                          {needsCustomerConfirmation && document.customerCandidates && document.customerCandidates.length > 1 && (
                            <div className="mb-2 rounded bg-amber-50 px-2 py-1.5 border border-amber-200">
                              <p className="text-xs text-amber-800">
                                <AlertCircle className="inline h-3 w-3 mr-1" />
                                {document.customerCandidates.length}件の候補があります。確認してください
                              </p>
                            </div>
                          )}
                          <MasterSelectField
                            type="customer"
                            value={editedFields.customerName || ''}
                            selectedId={editedFields.customerId}
                            items={customerItems}
                            suggestedItems={suggestedCustomerItems.length > 0 ? suggestedCustomerItems : undefined}
                            onChange={(v, item) => {
                              updateField('customerName', v)
                              // 同姓同名の別人が同一Driveフォルダへ合流するリスク対応(2026-07-25):
                              // customerIdをcustomerNameと無条件同期する(documentUtils.tsの
                              // applySegmentFieldEditと同じ規約)。itemなし経路は現状存在しない
                              // (MasterSelectFieldは必ずid付きitemを渡す)が、将来の経路追加で
                              // IDだけ古いまま残る乖離を防ぐため無条件同期にする。
                              updateField('customerId', item?.id ?? '')
                              // 担当ケアマネは「空欄のときのみ」自動補完。
                              // 既存値（手動編集含む）があれば顧客変更でも保持する。
                              const cm = resolveCareManager(v, customers || [])
                              if (cm !== null && !editedFields.careManager) {
                                updateField('careManager', cm)
                              }
                            }}
                          />
                          {/* 顧客名エイリアス学習オプション */}
                          {editedFields.customerName &&
                           document.customerName &&
                           editedFields.customerName !== document.customerName &&
                           document.customerName !== '不明顧客' &&
                           document.customerName !== '未判定' && (
                            <div className="mt-2 rounded bg-blue-50 p-2 border border-blue-200">
                              <div className="flex items-start gap-2">
                                <Checkbox
                                  id="remember-customer-notation"
                                  checked={rememberCustomerNotation}
                                  onCheckedChange={(checked) => setRememberCustomerNotation(checked === true)}
                                  className="mt-0.5"
                                />
                                <div className="flex-1">
                                  <label
                                    htmlFor="remember-customer-notation"
                                    className="text-xs font-medium cursor-pointer flex items-center gap-1"
                                  >
                                    <BookMarked className="h-3 w-3 text-blue-600" />
                                    この表記を記憶する
                                  </label>
                                  <p className="text-xs text-muted-foreground mt-0.5">
                                    「{document.customerName}」を「{editedFields.customerName}」の許容表記として登録
                                  </p>
                                </div>
                              </div>
                            </div>
                          )}
                          {/* 未判定時のエイリアス登録ヒント */}
                          {editedFields.customerName &&
                           document.customerName === '未判定' && (
                            <p className="mt-1.5 text-xs text-muted-foreground">
                              表記揺れで未判定になる場合は、<a href="/masters" className="text-blue-600 underline">マスター管理</a>で別表記を登録すると次回から自動マッチします
                            </p>
                          )}
                        </div>
                      ) : (
                        <div className="flex items-center gap-2">
                          <span className="truncate text-sm text-gray-900">{formatCustomerNameForDisplay(
                            resolveOfficialName(document.customerId, document.customerName) ?? document.customerName
                          ) || '未判定'}</span>
                          <ExtractionInfoPopover fieldType="customer" document={document} resolveOfficialName={resolveOfficialName} />
                          {(needsCustomerConfirmation || isSameNameCollision) && (
                            <Badge
                              variant="outline"
                              className="bg-orange-100 text-orange-800 border-orange-300 text-xs"
                              title={isSameNameCollision
                                ? '同姓同名の利用者マスターが複数あります。正しい利用者を選び直してください'
                                : undefined}
                            >
                              {isSameNameCollision ? '同姓同名' : '選択待ち'}
                            </Badge>
                          )}
                        </div>
                      )}
                    </div>
                  </div>
                  {/* 事業所 */}
                  <div className="flex items-start gap-3 py-2">
                    <Building className="mt-0.5 h-4 w-4 flex-shrink-0 text-gray-400" />
                    <div className="min-w-0 flex-1">
                      <p className="text-xs text-gray-500">事業所</p>
                      {isEditing ? (
                        <div className="mt-1">
                          {/* 編集時の警告（複数候補がある場合） */}
                          {needsOfficeConfirmation && document.officeCandidates && document.officeCandidates.length > 1 && (
                            <div className="mb-2 rounded bg-amber-50 px-2 py-1.5 border border-amber-200">
                              <p className="text-xs text-amber-800">
                                <AlertCircle className="inline h-3 w-3 mr-1" />
                                {document.officeCandidates.length}件の候補があります。確認してください
                              </p>
                            </div>
                          )}
                          <MasterSelectField
                            type="office"
                            value={editedFields.officeName || ''}
                            items={officeItems}
                            suggestedItems={suggestedOfficeItems.length > 0 ? suggestedOfficeItems : undefined}
                            onChange={(v) => updateField('officeName', v)}
                          />
                          {/* 事業所エイリアス学習オプション */}
                          {editedFields.officeName &&
                           document.officeName &&
                           editedFields.officeName !== document.officeName &&
                           document.officeName !== '未判定' && (
                            <div className="mt-2 rounded bg-blue-50 p-2 border border-blue-200">
                              <div className="flex items-start gap-2">
                                <Checkbox
                                  id="remember-office-notation"
                                  checked={rememberOfficeNotation}
                                  onCheckedChange={(checked) => setRememberOfficeNotation(checked === true)}
                                  className="mt-0.5"
                                />
                                <div className="flex-1">
                                  <label
                                    htmlFor="remember-office-notation"
                                    className="text-xs font-medium cursor-pointer flex items-center gap-1"
                                  >
                                    <BookMarked className="h-3 w-3 text-blue-600" />
                                    この表記を記憶する
                                  </label>
                                  <p className="text-xs text-muted-foreground mt-0.5">
                                    「{document.officeName}」を「{editedFields.officeName}」の許容表記として登録
                                  </p>
                                </div>
                              </div>
                            </div>
                          )}
                          {/* 未判定時のエイリアス登録ヒント */}
                          {editedFields.officeName &&
                           document.officeName === '未判定' && (
                            <p className="mt-1.5 text-xs text-muted-foreground">
                              表記揺れで未判定になる場合は、<a href="/masters" className="text-blue-600 underline">マスター管理</a>で別表記を登録すると次回から自動マッチします
                            </p>
                          )}
                        </div>
                      ) : (
                        <div className="flex items-center gap-2">
                          <span className="truncate text-sm text-gray-900">{document.officeName || '未判定'}</span>
                          <ExtractionInfoPopover fieldType="office" document={document} />
                          {needsOfficeConfirmation && (
                            <Badge variant="outline" className="bg-orange-100 text-orange-800 border-orange-300 text-xs">
                              選択待ち
                            </Badge>
                          )}
                        </div>
                      )}
                    </div>
                  </div>
                  {/* 書類種別 */}
                  <div className="flex items-start gap-3 py-2">
                    <Tag className="mt-0.5 h-4 w-4 flex-shrink-0 text-gray-400" />
                    <div className="min-w-0 flex-1">
                      <p className="text-xs text-gray-500">書類種別</p>
                      {isEditing ? (
                        <div className="mt-1">
                          <MasterSelectField
                            type="documentType"
                            value={editedFields.documentType || ''}
                            items={documentTypeItems}
                            onChange={(v) => updateField('documentType', v)}
                          />
                          {/* 書類種別エイリアス学習オプション */}
                          {editedFields.documentType &&
                           document.documentType &&
                           editedFields.documentType !== document.documentType &&
                           document.documentType !== '不明文書' &&
                           document.documentType !== '未判定' && (
                            <div className="mt-2 rounded bg-blue-50 p-2 border border-blue-200">
                              <div className="flex items-start gap-2">
                                <Checkbox
                                  id="remember-doctype-notation"
                                  checked={rememberDocTypeNotation}
                                  onCheckedChange={(checked) => setRememberDocTypeNotation(checked === true)}
                                  className="mt-0.5"
                                />
                                <div className="flex-1">
                                  <label
                                    htmlFor="remember-doctype-notation"
                                    className="text-xs font-medium cursor-pointer flex items-center gap-1"
                                  >
                                    <BookMarked className="h-3 w-3 text-blue-600" />
                                    この表記を記憶する
                                  </label>
                                  <p className="text-xs text-muted-foreground mt-0.5">
                                    「{document.documentType}」を「{editedFields.documentType}」の許容表記として登録
                                  </p>
                                </div>
                              </div>
                            </div>
                          )}
                          {/* 未判定時のエイリアス登録ヒント */}
                          {editedFields.documentType &&
                           document.documentType === '未判定' && (
                            <p className="mt-1.5 text-xs text-muted-foreground">
                              表記揺れで未判定になる場合は、<a href="/masters" className="text-blue-600 underline">マスター管理</a>で別表記を登録すると次回から自動マッチします
                            </p>
                          )}
                        </div>
                      ) : (
                        <div className="flex items-center gap-2">
                          <span className="truncate text-sm text-gray-900">{document.documentType || '未判定'}</span>
                          <ExtractionInfoPopover fieldType="documentType" document={document} />
                        </div>
                      )}
                    </div>
                  </div>
                  <EditableMetaRow
                    icon={Calendar}
                    label="書類日付"
                    value={formatTimestamp(document.fileDate, 'yyyy年MM月dd日')}
                    editValue={editedFields.fileDate ? format(editedFields.fileDate, 'yyyy-MM-dd') : ''}
                    isEditing={isEditing}
                    onChange={(v) => updateField('fileDate', v ? new Date(v) : null)}
                    type="date"
                  />
                  {/* 担当ケアマネ */}
                  <div className="flex items-start gap-3 py-2">
                    <UserCheck className="mt-0.5 h-4 w-4 flex-shrink-0 text-gray-400" />
                    <div className="min-w-0 flex-1">
                      <p className="text-xs text-gray-500">担当ケアマネ</p>
                      {isEditing ? (
                        <div className="mt-1">
                          <MasterSelectField
                            type="careManager"
                            value={editedFields.careManager || ''}
                            items={careManagerItems}
                            onChange={(v) => updateField('careManager', v)}
                          />
                        </div>
                      ) : (
                        <span className="truncate text-sm text-gray-900">{document.careManager || '未登録'}</span>
                      )}
                    </div>
                  </div>
                  <MetaRow icon={Calendar} label="登録日" value={formatTimestamp(document.processedAt, 'yyyy/MM/dd HH:mm')} />
                  <MetaRow icon={FileText} label="ページ数" value={`${document.totalPages} ページ`} />
                </div>

                {/* 重複警告(2026-07-26: staleなisDuplicateCustomer依存からライブ判定へ置換。
                    OCR処理時点のスナップショットは後からマスターが追加された衝突に追従しないため、
                    isSameNameCollision(useCustomerIdentityLookup経由の常に最新の判定)に統一する) */}
                {isSameNameCollision && (
                  <div className="mt-4 rounded-lg bg-yellow-50 p-3">
                    <p className="text-xs font-medium text-yellow-800">同姓同名の利用者が存在します</p>
                    <p className="mt-1 text-xs text-yellow-700">
                      正しい利用者を選び直して保存してください（この書類はGoogle Driveへエクスポートされません）
                    </p>
                    <ul className="mt-1 space-y-0.5 text-xs text-yellow-700">
                      {collidingMasters.map((c) => (
                        <li key={c.id}>
                          {c.officialName ?? c.name}（{c.furigana || 'フリガナ未登録'} / 担当: {c.careManagerName || '未設定'}）
                        </li>
                      ))}
                    </ul>
                  </div>
                )}

                {/* 複数人記載検出 (PR-B「複数人記載FAX: 複製廃止→検出バッジへの置換」、2026-08-30):
                    distributionId(複製済み)を持つdocでは下の「自動配信・要整理」表示が
                    代わりに出るため、こちらは非表示にする */}
                {document?.multiCustomerDetected && !document?.distributionId && (
                  <div className="mt-4 rounded-lg bg-indigo-50 p-3">
                    <p className="text-xs font-medium text-indigo-800">
                      複数名の可能性{typeof document.multiCustomerCount === 'number' ? `（${document.multiCustomerCount}名）` : ''}
                    </p>
                    <p className="mt-1 text-xs text-indigo-700">
                      OCRで複数の利用者名が完全一致で検出されました。1つの書類に複数人が記載されていないか確認してください。
                    </p>
                  </div>
                )}

                {/* 複数顧客FAX複製 (GOAL.md task 6-3): 自動配信・要整理の識別表示 */}
                {isUnorganizedDistribution && (
                  <div className="mt-4 rounded-lg bg-blue-50 p-3">
                    <p className="text-xs font-medium text-blue-800">
                      同一FAXを{distributionSiblingCount ?? '…'}名に配信・要整理
                    </p>
                  </div>
                )}

                {/* OCR確認ステータス（モバイルのみ表示。分割元は確認済みにしないため出さない） */}
                {!isSplitDocument(document) && (
                <div className="mt-4 rounded-lg border p-3 md:hidden">
                  <h4 className="mb-2 text-xs font-medium text-gray-500">OCR確認ステータス</h4>
                  {verifyError && (
                    <div className="mb-2 rounded bg-red-50 p-2 text-xs text-red-600">
                      {verifyError}
                    </div>
                  )}
                  {document.verified ? (
                    <div className="space-y-2">
                      <div className="flex items-center gap-2 rounded-lg bg-green-50 p-2">
                        <CheckCircle className="h-4 w-4 text-green-600" />
                        <span className="text-sm font-medium text-green-800">確認済み</span>
                      </div>
                      <Button
                        variant="outline"
                        size="sm"
                        onClick={markAsUnverified}
                        disabled={isVerifying || isEditing}
                        className="w-full text-gray-600 border-gray-300 hover:bg-gray-50"
                      >
                        {isVerifying ? (
                          <Loader2 className="mr-1 h-3 w-3 animate-spin" />
                        ) : (
                          <XCircle className="mr-1 h-3 w-3" />
                        )}
                        取り消し
                      </Button>
                    </div>
                  ) : (
                    <div className="space-y-2">
                      <div className="flex items-center gap-2 rounded-lg bg-amber-50 p-2">
                        <AlertCircle className="h-4 w-4 text-amber-600" />
                        <span className="text-sm font-medium text-amber-800">未確認</span>
                      </div>
                      <Button
                        variant="default"
                        size="sm"
                        onClick={markAsVerified}
                        disabled={isVerifying || isEditing}
                        className="w-full bg-green-600 hover:bg-green-700"
                      >
                        {isVerifying ? (
                          <Loader2 className="mr-1 h-3 w-3 animate-spin" />
                        ) : (
                          <CheckCircle className="mr-1 h-3 w-3" />
                        )}
                        確認済みにする
                      </Button>
                    </div>
                  )}
                </div>
                )}

                {/* デスクトップ: アコーディオン */}
                <div className="hidden md:block">
                  {/* AI要約（排他的アコーディオン） */}
                  <div className="mt-4 border border-gray-200 rounded-lg flex flex-col">
                    <button
                      onClick={() => setExpandedSection(expandedSection === 'summary' ? null : 'summary')}
                      className={`w-full flex items-center justify-between px-3 py-2.5 transition-colors flex-shrink-0 ${
                        expandedSection === 'summary'
                          ? 'bg-gradient-to-r from-purple-100 to-violet-100 border-b border-purple-200'
                          : 'bg-gradient-to-r from-purple-50 to-violet-50 hover:from-purple-100 hover:to-violet-100'
                      }`}
                    >
                      <span className="flex items-center gap-2 text-xs font-medium text-gray-700">
                        <Sparkles className="h-3.5 w-3.5 text-purple-500" />
                        AI要約
                        {summaryDisplay.kind === 'generated' && (
                          <span className="inline-flex items-center justify-center w-4 h-4 rounded-full bg-purple-500 text-white text-[10px]">✓</span>
                        )}
                      </span>
                      <ChevronDown className={`h-4 w-4 text-purple-400 transition-transform duration-200 ${expandedSection === 'summary' ? 'rotate-180' : ''}`} />
                    </button>
                    {expandedSection === 'summary' && (
                      <div className="p-3 overflow-y-auto max-h-[180px] bg-white border-t border-purple-100">
                        {/* ADR-0027 PR4c: kindベースの分岐(deriveSummaryDisplayState)。
                            #193型の食い違い防止のためモバイル(MobileContentPopup)と同じ関数を参照する */}
                        {summaryDisplay.kind === 'generating' || summaryDisplay.kind === 'queued' ? (
                          <div className="flex flex-col gap-2">
                            {summaryDisplay.kind === 'generating' ? (
                              <div className="flex items-center gap-1.5 text-xs text-purple-600">
                                <Loader2 className="h-3 w-3 animate-spin" />
                                生成中...
                              </div>
                            ) : (
                              <div className="flex flex-col gap-1.5">
                                <p className="text-xs text-gray-500">{SUMMARY_QUEUED_MESSAGE}</p>
                                <p className="text-xs text-gray-500">{SUMMARY_SAFETY_NOTICE}</p>
                              </div>
                            )}
                            {/* 再生成依頼中も旧要約を薄く見せ続ける */}
                            {summaryDisplay.summaryText && (
                              <div className="text-sm text-gray-400 leading-relaxed">{summaryDisplay.summaryText}</div>
                            )}
                          </div>
                        ) : summaryDisplay.kind === 'generated' || summaryDisplay.kind === 'generated-with-failure' ? (
                          <div className="flex flex-col gap-2">
                            {summaryDisplay.kind === 'generated-with-failure' && (
                              <div className="text-xs text-red-500">
                                <p className="font-medium">{SUMMARY_PREVIOUS_FAILED_MESSAGE}</p>
                                <p>{summaryDisplay.errorMessage}</p>
                              </div>
                            )}
                            <span className="self-start rounded bg-purple-50 px-1.5 py-0.5 text-[11px] text-purple-600">
                              {SUMMARY_AI_REVIEW_LABEL}
                            </span>
                            <div className="text-sm text-gray-700 leading-relaxed">{summaryDisplay.summaryText}</div>
                            {showSummaryTruncationNotice && (
                              <p className="text-xs text-gray-500">{SUMMARY_TRUNCATION_NOTICE}</p>
                            )}
                            <Button
                              variant="outline"
                              size="sm"
                              onClick={handleGenerateSummary}
                              className="self-start h-6 px-2 text-xs text-purple-600 border-purple-200 hover:bg-purple-50"
                            >
                              <RefreshCw className="mr-1 h-3 w-3" />
                              {summaryDisplay.kind === 'generated-with-failure' ? '再試行' : '再生成'}
                            </Button>
                          </div>
                        ) : summaryDisplay.kind === 'detail-error' ? (
                          <p className="text-xs text-red-500">OCR結果の取得に失敗したため要約を生成できません</p>
                        ) : summaryDisplay.kind === 'unavailable' ? (
                          <p className="text-xs text-gray-400">OCR結果が短いため要約を生成できません</p>
                        ) : (
                          <div className="flex flex-col gap-2">
                            {summaryDisplay.kind === 'failed' && (
                              <p className="text-xs text-red-500">{summaryDisplay.errorMessage}</p>
                            )}
                            {summaryDisplay.kind === 'absent' && summaryDisplay.errorMessage && (
                              <p className="text-xs text-gray-500">{summaryDisplay.errorMessage}</p>
                            )}
                            <Button
                              variant="outline"
                              size="sm"
                              onClick={handleGenerateSummary}
                              className="self-start text-purple-600 border-purple-200 hover:bg-purple-50"
                            >
                              <RefreshCw className="mr-1 h-3 w-3" />
                              {summaryDisplay.kind === 'failed' ? '再試行' : 'AI要約を生成'}
                            </Button>
                          </div>
                        )}
                      </div>
                    )}
                  </div>

                  {/* OCR結果（排他的アコーディオン） */}
                  <div className="mt-2 border border-gray-200 rounded-lg flex flex-col">
                    <button
                      onClick={() => setExpandedSection(expandedSection === 'ocr' ? null : 'ocr')}
                      className={`w-full flex items-center justify-between px-3 py-2.5 transition-colors flex-shrink-0 ${
                        expandedSection === 'ocr'
                          ? 'bg-gradient-to-r from-slate-100 to-gray-100 border-b border-gray-200'
                          : 'bg-gradient-to-r from-slate-50 to-gray-50 hover:from-slate-100 hover:to-gray-100'
                      }`}
                    >
                      <span className="flex items-center gap-2 text-xs font-medium text-gray-700">
                        <FileText className="h-3.5 w-3.5 text-slate-500" />
                        OCR結果
                        {resolved.ocrResult && (
                          <span className="text-[10px] text-gray-400 bg-gray-100 px-1.5 py-0.5 rounded">
                            {resolved.ocrResult.length.toLocaleString()}文字
                          </span>
                        )}
                      </span>
                      <ChevronDown className={`h-4 w-4 text-gray-400 transition-transform duration-200 ${expandedSection === 'ocr' ? 'rotate-180' : ''}`} />
                    </button>
                    {expandedSection === 'ocr' && (
                      <div className="p-3 overflow-y-auto max-h-[220px] bg-white border-t border-gray-100">
                        {isDetailError ? (
                          <p className="text-xs text-red-500">OCR結果の取得に失敗しました</p>
                        ) : (
                          <div className="text-xs text-gray-600 whitespace-pre-wrap font-mono leading-relaxed">
                            {resolved.ocrResult || 'OCR結果なし'}
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                </div>


                {/* 直近の学習履歴 */}
                {historyData && historyData.logs.length > 0 && (
                  <div className="mt-6">
                    <h4 className="mb-2 text-xs font-medium text-gray-500 flex items-center gap-1">
                      <History className="h-3 w-3" />
                      最近の学習
                    </h4>
                    <div className="space-y-1.5">
                      {historyData.logs.map((log) => (
                        <div key={log.id} className="text-xs text-gray-600 bg-gray-50 rounded px-2 py-1.5">
                          <span className="font-medium">{log.masterName}</span>
                          <span className="text-gray-400 mx-1">←</span>
                          <span className="text-gray-500">「{log.alias}」</span>
                        </div>
                      ))}
                    </div>
                  </div>
                )}
                {/* 処理中オーバーレイ */}
                {(document.status === 'pending' || document.status === 'processing') && (
                  <div className="absolute inset-0 flex items-center justify-center bg-white/80 z-10">
                    <div className="flex flex-col items-center gap-2">
                      <Loader2 className="h-6 w-6 animate-spin text-blue-500" />
                      <span className="text-sm text-blue-600 font-medium">
                        {document.status === 'pending' ? 'OCR処理待ち...' : 'OCR処理中...'}
                      </span>
                    </div>
                  </div>
                )}
                </div>{/* 折りたたみコンテンツ終了 */}
              </div>
            </div>
          </>
        ) : (
          <>
            <VisuallyHidden>
              <DialogTitle>書類が見つかりません</DialogTitle>
            </VisuallyHidden>
            <div className="flex flex-1 items-center justify-center text-gray-500">
              書類が見つかりません
            </div>
          </>
        )}
      </DialogContent>

      {/* PDF分割モーダル */}
      {documentForSplit && (
        <PdfSplitModal
          document={documentForSplit}
          isOpen={isSplitModalOpen}
          onClose={() => setIsSplitModalOpen(false)}
          onSuccess={handleSplitSuccess}
          detailLoading={isDetailLoading}
          detailError={isDetailError}
        />
      )}

      {/* 他の利用者用に複製モーダル (ADR-0032) */}
      {document && canDuplicate && (
        <DuplicateDocumentModal
          document={document}
          open={isDuplicateModalOpen}
          onOpenChange={setIsDuplicateModalOpen}
        />
      )}
    </Dialog>

    {/* モバイル用ポップアップ */}
    {mobilePopup && document && (
      <MobileContentPopup
        type={mobilePopup}
        ocrResult={resolved.ocrResult}
        isDetailError={isDetailError}
        summaryDisplay={summaryDisplay}
        showSummaryTruncationNotice={showSummaryTruncationNotice}
        onClose={() => setMobilePopup(null)}
        onGenerateSummary={handleGenerateSummary}
      />
    )}

    {/* 要約の依頼受付ダイアログ(OKで閉じる)。モバイルのポップアップ(z-index 99999)より前面に出す */}
    <AlertDialog open={showSummaryQueuedDialog} onOpenChange={setShowSummaryQueuedDialog}>
      <AlertDialogContent className="z-[100001]" overlayClassName="z-[100000]">
        <AlertDialogHeader>
          <AlertDialogTitle>{SUMMARY_QUEUED_TITLE}</AlertDialogTitle>
          <AlertDialogDescription className="space-y-2 text-left">
            <span className="block">{SUMMARY_QUEUED_DETAIL}</span>
            <span className="block">{SUMMARY_SAFETY_NOTICE}</span>
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogAction>OK</AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>

    {/* 閉じる確認ダイアログ（未確認時のみ） */}
    <AlertDialog open={showCloseDialog} onOpenChange={setShowCloseDialog}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>OCR結果を確認しましたか？</AlertDialogTitle>
          <AlertDialogDescription>
            この書類のOCR結果はまだ確認されていません。
            確認済みとしてマークするか、未確認のまま閉じるかを選択してください。
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter className="flex-col gap-2 sm:flex-row">
          <AlertDialogCancel onClick={handleCloseWithoutVerify}>
            未確認のまま閉じる
          </AlertDialogCancel>
          <AlertDialogAction
            onClick={handleVerifyAndClose}
            className="bg-green-600 hover:bg-green-700"
          >
            <CheckCircle className="mr-1 h-4 w-4" />
            確認済みにして閉じる
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>

    {/* 編集モードで閉じる確認ダイアログ */}
    <AlertDialog open={showEditCloseDialog} onOpenChange={setShowEditCloseDialog}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>編集内容を破棄しますか？</AlertDialogTitle>
          <AlertDialogDescription>
            編集中の変更があります。保存せずに閉じると、変更内容は破棄されます。
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter className="flex-col gap-2 sm:flex-row">
          <AlertDialogCancel onClick={handleContinueEditing}>
            編集を続ける
          </AlertDialogCancel>
          <AlertDialogAction
            onClick={handleDiscardAndClose}
            className="bg-red-600 hover:bg-red-700"
          >
            破棄して閉じる
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>

    {/* ダウンロード確認ダイアログ（未確認時） */}
    <AlertDialog open={showDownloadDialog} onOpenChange={setShowDownloadDialog}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>OCR結果を確認しましたか？</AlertDialogTitle>
          <AlertDialogDescription>
            この書類のOCR結果はまだ確認されていません。
            確認済みにしてからダウンロードすることをお勧めします。
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter className="flex-col gap-2 sm:flex-row">
          <AlertDialogCancel>
            キャンセル
          </AlertDialogCancel>
          <Button
            variant="outline"
            onClick={handleDownloadWithoutVerify}
          >
            <Download className="mr-1 h-4 w-4" />
            確認なしでダウンロード
          </Button>
          <AlertDialogAction
            onClick={handleVerifyAndDownload}
            disabled={isVerifying}
            className="bg-green-600 hover:bg-green-700"
          >
            {isVerifying ? (
              <Loader2 className="mr-1 h-4 w-4 animate-spin" />
            ) : (
              <CheckCircle className="mr-1 h-4 w-4" />
            )}
            確認済みにしてダウンロード
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>

    {/* 再処理確認ダイアログ (#524: 消去される項目を明示) */}
    <AlertDialog open={showReprocessDialog} onOpenChange={setShowReprocessDialog}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>
            {document?.status === 'processed' ? 'AIで再解析しますか？' : '再処理を実行しますか？'}
          </AlertDialogTitle>
          <AlertDialogDescription asChild>
            <div className="space-y-2">
              <p>この書類のOCR処理を再実行します。以下の情報は削除され、AIが再抽出します。</p>
              <ul className="list-disc pl-5 space-y-0.5">
                <li>OCR結果・AI要約</li>
                <li>利用者名・事業所・書類種別・書類日付・担当ケアマネ</li>
                <li>確認済み状態（再抽出後にあらためて確認が必要になります）</li>
              </ul>
              <p className="text-xs text-gray-500">
                再処理中は利用者別・担当CM別などのグループ分けから一時的に外れます。
              </p>
            </div>
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel disabled={isReprocessing}>
            キャンセル
          </AlertDialogCancel>
          <Button
            onClick={handleReprocess}
            disabled={isReprocessing}
            className="bg-blue-600 hover:bg-blue-700"
          >
            {isReprocessing ? (
              <Loader2 className="mr-1 h-4 w-4 animate-spin" />
            ) : (
              <RefreshCw className="mr-1 h-4 w-4" />
            )}
            {isReprocessing ? '処理中...' : document?.status === 'processed' ? '再解析を実行' : '再処理を実行'}
          </Button>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>

    {/* 削除確認ダイアログ */}
    <AlertDialog open={showDeleteDialog} onOpenChange={setShowDeleteDialog}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle className="flex items-center gap-2">
            {isDeleting && <Loader2 className="h-5 w-5 animate-spin" />}
            {isDeleting ? '削除中...' : 'この書類を削除しますか？'}
          </AlertDialogTitle>
          <AlertDialogDescription>
            {isDeleting ? (
              <span className="text-blue-600">書類を削除しています。しばらくお待ちください...</span>
            ) : (
              <>
                「{document ? getDisplayFileName(document) : ''}」を削除します。<br />
                この操作は元に戻せません。関連するファイルとログも同時に削除されます。
              </>
            )}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel disabled={isDeleting}>
            キャンセル
          </AlertDialogCancel>
          <Button
            onClick={handleDelete}
            disabled={isDeleting}
            className="bg-red-600 hover:bg-red-700 focus:ring-red-600"
          >
            {isDeleting ? (
              <Loader2 className="mr-1 h-4 w-4 animate-spin" />
            ) : (
              <Trash2 className="mr-1 h-4 w-4" />
            )}
            {isDeleting ? '処理中...' : '削除する'}
          </Button>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
    </>
  )
}
