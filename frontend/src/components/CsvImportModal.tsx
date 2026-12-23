/**
 * CSVインポートモーダル
 *
 * 顧客・事業所・ケアマネ・書類種別マスターの一括インポートUI
 * - 同名データは差分表示し、上書き/スキップを選択可能
 */

import { useState, useRef, useEffect, useMemo, Fragment } from 'react'
import { Upload, FileText, AlertCircle, CheckCircle2, Download, AlertTriangle } from 'lucide-react'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table'
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert'
import { Checkbox } from '@/components/ui/checkbox'
import {
  parseCSV,
  readCSVFile,
  analyzeCSVText,
  type CSVTextAnalysis,
  mapCustomerCSV,
  mapOfficeCSV,
  mapCareManagerCSV,
  mapDocumentTypeCSV,
  generateCustomerCSVTemplate,
  generateOfficeCSVTemplate,
  generateCareManagerCSVTemplate,
  generateDocumentTypeCSVTemplate,
  type CustomerCSVRow,
  type OfficeCSVRow,
  type CareManagerCSVRow,
  type DocumentTypeCSVRow,
} from '@/lib/csvParser'
import {
  checkCustomerDuplicatesWithDetails,
  checkOfficeDuplicatesWithDetails,
  checkCareManagerDuplicatesWithDetails,
  checkDocumentTypeDuplicatesWithDetails,
  type ImportAction,
  type DuplicateCheckResultWithDetails,
  type CustomerDuplicateCheckResult,
  type PossibleSamePerson,
  type BulkImportResultDetailed,
} from '@/hooks/useMasters'
import { normalizeName } from '@/lib/textNormalizer'
import { cleanOfficialName, deriveOfficialName, furiganaKey } from '@/lib/officialName'
import { isKaipokeHeader } from '@/lib/kaipokeCsv'
import { isOriginalNotationMissing } from '@/lib/originalNotationAlias'
import {
  canonicalizeAliasesForCompare,
  matchRowsById,
  type CsvRowWithId,
  type ExistingRecordWithId,
} from '@/lib/csvImportMatching'

type ImportType = 'customer' | 'office' | 'caremanager' | 'documenttype'

// 汎用データ型
type AnyCSVData = CustomerCSVRow | OfficeCSVRow | CareManagerCSVRow | DocumentTypeCSVRow

// プレビュー行データ
interface PreviewRow {
  csvData: AnyCSVData
  existingData: AnyCSVData | null
  isDuplicate: boolean
  isExactMatch: boolean  // 完全一致かどうか
  action: ImportAction
  existingId?: string
  /** 'id'の場合、ID列による一致行(顧客・事業所のみ。Issue #1036) */
  matchedBy?: 'id'
  /** 上書きのチェックを外したときの動作。'add'にすると二重登録になる行は'skip'。未指定はconfig.defaultAction */
  uncheckedAction?: ImportAction
  /** 正式表記だけが差分の上書き行(利用者のみ) */
  officialNameOnly?: boolean
  /** 名前は一致しないがフリガナが同じ既存利用者(利用者のみ) */
  possibleSamePerson?: PossibleSamePerson[]
}

interface CsvImportModalProps {
  type: ImportType
  isOpen: boolean
  onClose: () => void
  onImport: (items: { data: AnyCSVData; existingId?: string; action: ImportAction; officialNameOnly?: boolean }[]) => Promise<BulkImportResultDetailed>
  /**
   * ID列による厳密突合の対象となる既存レコード一覧(顧客・事業所のみ渡す、Issue #1036)。
   * CustomerMaster[]/OfficeMaster[]等、id・name以外に備考・別表記等のフィールドを
   * 持つ配列をそのまま渡してよい(ID一致行の差分プレビューに使う。取得はgetCellValueで
   * Record<string, unknown>へキャストして行う)。
   */
  existingRecords?: ExistingRecordWithId[]
}

// 完全一致判定（全カラムが同じかどうか）
// CSVが空欄のセルは比較対象から除外する(空欄=変更しない、のため差分として扱わない。Issue #1036)
function isExactMatchData(
  type: ImportType,
  csvData: AnyCSVData,
  existingData: AnyCSVData | null,
  sameNameExistingCount = 1
): boolean {
  if (!existingData) return false

  // 利用者で、元の表記(旧字体など)がまだ別表記に無いときは、取込で別表記が増えるため「変更なし」にしない
  // (同名の既存が複数いる曖昧な行は、取込の既定が別人として追加になり重複登録を生むため、従来どおり変更なし扱いのままにする)
  if (type === 'customer' && sameNameExistingCount <= 1) {
    const csv = csvData as { name?: string; originalName?: string }
    const existingAliases = (existingData as unknown as { aliases?: unknown }).aliases
    if (
      csv.originalName &&
      normalizeName(csv.originalName) === (csv.name ?? '') &&
      isOriginalNotationMissing({
        rawName: csv.originalName,
        normalizedName: csv.name ?? '',
        existingAliases: Array.isArray(existingAliases) ? existingAliases.join('|') : String(existingAliases ?? ''),
      })
    ) {
      return false
    }
  }

  const config = TYPE_CONFIG[type]
  return config.columns.every(col => {
    // 正式表記の差分は、付与できる行かどうかと合わせて呼び出し側で判定する
    if (col.key === 'officialName') return true
    const csvValue = (csvData as unknown as Record<string, unknown>)[col.key] ?? ''
    const csvValueStr = String(csvValue).trim()
    if (csvValueStr === '') return true
    const existingValue = (existingData as unknown as Record<string, unknown>)[col.key] ?? ''
    return csvValueStr === String(existingValue).trim()
  })
}

// マスター別設定
const TYPE_CONFIG = {
  customer: {
    name: '利用者',
    columns: [
      { key: 'name', label: '利用者名' },
      { key: 'officialName', label: '正式表記' },
      { key: 'furigana', label: 'フリガナ' },
      { key: 'careManagerName', label: '担当ケアマネ' },
      { key: 'notes', label: '備考' },
      { key: 'aliases', label: '別表記' },
    ],
    defaultAction: 'add' as ImportAction,
    description: '同名の既存データは、既定で上書き(更新)の対象になります。上書きのチェックを外すと別人として追加されます(二重登録になる行は取り込みません)。同じ方の可能性がある行は、チェックした場合だけ取り込みます。空欄のセルは既存の値を変更しません(値を削除したい場合は編集ダイアログを使ってください)。別表記は書類のOCR自動振り分けに使われるため、変更内容をよく確認してください。',
  },
  office: {
    name: '事業所',
    columns: [
      { key: 'name', label: '事業所名' },
      { key: 'shortName', label: '略称' },
      { key: 'notes', label: '備考' },
      { key: 'aliases', label: '別表記' },
    ],
    defaultAction: 'add' as ImportAction,
    description: '同名の既存データは、既定で上書き(更新)の対象になります。上書きのチェックを外すと別事業所として追加されます。空欄のセルは既存の値を変更しません(値を削除したい場合は編集ダイアログを使ってください)。別表記は書類のOCR自動振り分けに使われるため、変更内容をよく確認してください。',
  },
  caremanager: {
    name: 'ケアマネ',
    columns: [
      { key: 'name', label: 'ケアマネ名' },
      { key: 'email', label: 'メールアドレス' },
    ],
    defaultAction: 'skip' as ImportAction,
    description: '同名の既存データは、既定で上書き(更新)の対象になります。上書きのチェックを外すとスキップされます。空欄のセルは既存の値を変更しません。',
  },
  documenttype: {
    name: '書類種別',
    columns: [
      { key: 'name', label: '書類名' },
      { key: 'dateMarker', label: '日付マーカー' },
      { key: 'category', label: 'カテゴリ' },
      { key: 'keywords', label: 'キーワード' },
      { key: 'aliases', label: '別表記' },
    ],
    defaultAction: 'skip' as ImportAction,
    description: '同名の既存データは、既定で上書き(更新)の対象になります。上書きのチェックを外すとスキップされます。空欄のセルは既存の値を変更しません。別表記は書類のOCR自動振り分けに使われるため、変更内容をよく確認してください。',
  },
}

/**
 * 正式表記を手入力してもらう行(取込では収集できなかった旧字体など)。
 * 新規追加する行と、登録済みの値がCSVの名前と同じ行は出さない
 */
function manualOfficialNameRows(rows: PreviewRow[]): { csvName: string; candidates: string[] }[] {
  return rows.flatMap(row => {
    if (row.action === 'add') return []
    const csv = row.csvData as CustomerCSVRow
    const csvName = cleanOfficialName(csv.originalName)
    if (!csvName) return []
    if (row.possibleSamePerson) {
      if (row.possibleSamePerson.some(p => p.officialName === csvName)) return []
      return [{ csvName, candidates: row.possibleSamePerson.map(p => p.name) }]
    }
    const existing = row.existingData as { name?: string; officialName?: string } | null
    if (!existing?.name || csv.officialName || existing.officialName === csvName) return []
    if (csvName.replace(/\s+/g, '') === existing.name.replace(/\s+/g, '')) return []
    return [{ csvName, candidates: [existing.name] }]
  })
}

/** フリガナは保存時に正規化するため、保存される値が既存と同じなら既存の表記にそろえて比べる */
function withSavedFurigana(csvData: AnyCSVData, existingFurigana: string | undefined): AnyCSVData {
  const { furigana } = csvData as CustomerCSVRow
  return furigana && existingFurigana && normalizeName(furigana) === existingFurigana
    ? { ...csvData, furigana: existingFurigana } as AnyCSVData
    : csvData
}

export function CsvImportModal({ type, isOpen, onClose, onImport, existingRecords }: CsvImportModalProps) {
  const fileInputRef = useRef<HTMLInputElement>(null)
  const [fileName, setFileName] = useState<string | null>(null)
  const [previewData, setPreviewData] = useState<PreviewRow[]>([])
  const [error, setError] = useState<string | null>(null)
  // 外字(私用領域)・置換文字を含む行がある場合の注意(名前が正しく読めていない可能性)
  const [textWarning, setTextWarning] = useState<CSVTextAnalysis | null>(null)
  // フリガナが全行で空だと、字が違う同じ方を検出できない
  const [noFurigana, setNoFurigana] = useState(false)
  const [kaipokeFile, setKaipokeFile] = useState(false)
  const [importing, setImporting] = useState(false)
  const [checkingDuplicates, setCheckingDuplicates] = useState(false)
  const [result, setResult] = useState<BulkImportResultDetailed | null>(null)

  const config = TYPE_CONFIG[type]

  // ID一致行(顧客・事業所のみ。既存の3分類からは除外する)
  const idMatchRows = useMemo(() =>
    previewData.filter(row => row.matchedBy === 'id'),
    [previewData]
  )

  const possibleRows = useMemo(() =>
    previewData.filter(row => row.possibleSamePerson),
    [previewData]
  )

  // 重複データを部分一致と完全一致に分類(ID一致行は含めない)
  const partialMatchRows = useMemo(() =>
    previewData.filter(row => row.matchedBy !== 'id' && row.isDuplicate && !row.isExactMatch),
    [previewData]
  )

  const exactMatchRows = useMemo(() =>
    previewData.filter(row => row.matchedBy !== 'id' && row.isDuplicate && row.isExactMatch),
    [previewData]
  )

  // 新規データのみ抽出(ID一致行は含めない)
  const newRows = useMemo(() =>
    previewData.filter(row => row.matchedBy !== 'id' && !row.isDuplicate && !row.possibleSamePerson),
    [previewData]
  )

  // 上書き選択数（部分一致のみカウント）
  const overwriteCount = useMemo(() =>
    partialMatchRows.filter(row => row.action === 'overwrite').length,
    [partialMatchRows]
  )

  // ID一致行の上書き選択数(既定でON)
  const idMatchOverwriteCount = useMemo(() =>
    idMatchRows.filter(row => row.action === 'overwrite').length,
    [idMatchRows]
  )

  const addCount = useMemo(() =>
    previewData.filter(row => row.action === 'add').length,
    [previewData]
  )

  // 完全一致から追加選択数（顧客・事業所のみ）
  const exactMatchAddCount = useMemo(() =>
    exactMatchRows.filter(row => row.action === 'add').length,
    [exactMatchRows]
  )

  // 完全一致アコーディオン開閉状態
  const [exactMatchExpanded, setExactMatchExpanded] = useState(false)

  // 全選択/全解除（部分一致のみ対象）
  const handleSelectAll = (checked: boolean) => {
    setPreviewData(prev => prev.map(row => ({
      ...row,
      // 部分一致のみ変更、完全一致・ID一致はそのまま
      action: (row.matchedBy !== 'id' && row.isDuplicate && !row.isExactMatch)
        ? (checked ? 'overwrite' : row.uncheckedAction ?? config.defaultAction)
        : row.action,
    })))
  }

  // 個別選択(部分一致・完全一致行用)
  const handleSelectRow = (index: number, checked: boolean) => {
    setPreviewData(prev => prev.map((row, i) => {
      if (i !== index) return row
      return {
        ...row,
        action: checked ? 'overwrite' : row.uncheckedAction ?? config.defaultAction,
      }
    }))
  }

  // ID一致行の個別選択。チェックを外した場合は既存レコードの更新自体を行わない
  // 'skip'にする('add'にすると同一レコードが新規追加されてしまうため、
  // config.defaultActionにフォールバックするhandleSelectRowとは分けている)
  const handleSelectIdMatchRow = (index: number, checked: boolean) => {
    setPreviewData(prev => prev.map((row, i) => {
      if (i !== index) return row
      return {
        ...row,
        action: checked ? 'overwrite' : 'skip',
      }
    }))
  }

  const handleFileSelect = async (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0]
    if (!file) return

    setError(null)
    setResult(null)
    setTextWarning(null)
    setNoFurigana(false)
    setKaipokeFile(false)
    setFileName(file.name)

    try {
      const content = await readCSVFile(file)
      const analysis = analyzeCSVText(content)
      if (analysis.privateUseRows > 0 || analysis.replacementRows > 0) setTextWarning(analysis)
      const rows = parseCSV(content)

      if (rows.length === 0) {
        setError('CSVにデータがありません')
        setPreviewData([])
        return
      }

      // カイポケの出力をここで取り込むと、備考が区別用メモを上書きする。専用の画面へ案内する
      if (type === 'customer' && isKaipokeHeader(Object.keys(rows[0]!))) {
        setError('これはカイポケから出力したCSVです。この画面では取り込めません。下の「カイポケから取り込む」を使ってください')
        setKaipokeFile(true)
        // ここでは取り込めないので、取り込んだ場合の文字の注意は出さない
        setTextWarning(null)
        setPreviewData([])
        return
      }

      // マスター別マッピング
      let mapped: AnyCSVData[]
      if (type === 'customer') {
        mapped = mapCustomerCSV(rows)
      } else if (type === 'office') {
        mapped = mapOfficeCSV(rows)
      } else if (type === 'caremanager') {
        mapped = mapCareManagerCSV(rows)
      } else {
        mapped = mapDocumentTypeCSV(rows)
      }

      if (mapped.length === 0) {
        setError('有効なデータが見つかりません。カラム名を確認してください')
        setPreviewData([])
        return
      }

      setNoFurigana(type === 'customer' && mapped.every(m => !furiganaKey((m as CustomerCSVRow).furigana)))

      // ID照合(顧客・事業所のみexistingRecordsが渡される)。名前ベース照合より前段で行う。
      // 優先順位が逆だと、名前を書き換えた行が名前照合で「新規」判定され重複追加されるため
      const idMatch = matchRowsById(mapped as unknown as CsvRowWithId[], existingRecords)

      if (idMatch.duplicateIds.length > 0) {
        setError(`CSV内でID列が重複しています(該当ID: ${idMatch.duplicateIds.join(', ')})。IDを修正してから再度お試しください`)
        setPreviewData([])
        return
      }

      const idMatchedRows: PreviewRow[] = idMatch.idMatchRows.map(m => {
        let csvData = m.resolvedData as unknown as AnyCSVData
        let officialNameOnly = false
        if (type === 'customer') {
          // IDで1人に定まるため、同名の件数やフリガナは見ない
          const row = csvData as CustomerCSVRow
          const existing = m.existing as unknown as { officialName?: string; furigana?: string; aliases?: string[] | string }
          const officialName = deriveOfficialName(row.originalName, m.existing.name)
          if (officialName) {
            csvData = { ...row, officialName }
            officialNameOnly = officialName !== existing.officialName && isExactMatchData(
              type,
              withSavedFurigana({ ...row, aliases: canonicalizeAliasesForCompare(row.aliases) } as AnyCSVData, existing.furigana),
              { ...existing, ...m.existing, aliases: Array.isArray(existing.aliases) ? existing.aliases.join('|') : existing.aliases } as unknown as AnyCSVData
            )
          }
        }
        return {
          csvData,
          existingData: m.existing as unknown as AnyCSVData,
          isDuplicate: true,
          isExactMatch: false,
          action: 'overwrite', // ID一致は既定で上書きON
          existingId: m.existing.id,
          matchedBy: 'id',
          officialNameOnly,
        }
      })

      const remaining = idMatch.remainingRows as AnyCSVData[]

      // 重複チェック（詳細付き）。ID一致しなかった残りの行のみ対象
      setCheckingDuplicates(true)
      try {
        let checked: DuplicateCheckResultWithDetails<AnyCSVData>[]

        if (type === 'customer') {
          const result = await checkCustomerDuplicatesWithDetails(
            remaining.map(m => ({
              name: (m as CustomerCSVRow).name,
              furigana: (m as CustomerCSVRow).furigana,
              careManagerName: (m as CustomerCSVRow).careManagerName,
              notes: (m as CustomerCSVRow).notes,
              aliases: (m as CustomerCSVRow).aliases,
            }))
          )
          checked = result as DuplicateCheckResultWithDetails<AnyCSVData>[]
        } else if (type === 'office') {
          const result = await checkOfficeDuplicatesWithDetails(
            remaining.map(m => ({
              name: (m as OfficeCSVRow).name,
              shortName: (m as OfficeCSVRow).shortName ?? '',
              notes: (m as OfficeCSVRow).notes,
              aliases: (m as OfficeCSVRow).aliases,
            }))
          )
          checked = result as DuplicateCheckResultWithDetails<AnyCSVData>[]
        } else if (type === 'caremanager') {
          const result = await checkCareManagerDuplicatesWithDetails(
            remaining.map(m => ({ name: (m as CareManagerCSVRow).name, email: (m as CareManagerCSVRow).email }))
          )
          checked = result as DuplicateCheckResultWithDetails<AnyCSVData>[]
        } else {
          const result = await checkDocumentTypeDuplicatesWithDetails(
            remaining.map(m => ({
              name: (m as DocumentTypeCSVRow).name,
              dateMarker: (m as DocumentTypeCSVRow).dateMarker,
              category: (m as DocumentTypeCSVRow).category,
              keywords: (m as DocumentTypeCSVRow).keywords,
              aliases: (m as DocumentTypeCSVRow).aliases,
            }))
          )
          checked = result as DuplicateCheckResultWithDetails<AnyCSVData>[]
        }

        // 部分一致行の上書き既定ON(クライアント要望 2026-10-27)は、対象が一意に決まる行だけに限る。
        // 次のいずれかは別人・別レコードを上書きしうる(codex review P1指摘)ため従来の既定
        // (追加/スキップ)に戻し、利用者が明示的にチェックしたときだけ上書きする:
        //  1. 照合時に取得した既存データで同名が2件以上(sameNameExistingCount。画面キャッシュに依存しない)
        //  2. CSV内に同名の行が複数ある(ID一致行を含む)
        //  3. 同じ既存レコードを狙う行が複数ある(ID一致行と名前照合行の重なりを含む)
        // ケアマネ・書類種別は名前=ドキュメントIDで同名が成立しないため1・2のみ該当しうる
        const csvNameCounts = new Map<string, number>()
        for (const row of mapped) {
          const key = normalizeName((row as { name?: string }).name ?? '')
          csvNameCounts.set(key, (csvNameCounts.get(key) ?? 0) + 1)
        }
        const targetCounts = new Map<string, number>()
        const countTarget = (id: string | undefined) => {
          if (id) targetCounts.set(id, (targetCounts.get(id) ?? 0) + 1)
        }
        idMatchedRows.forEach(r => countTarget(r.existingId))
        checked.forEach(item => countTarget((item.existingData as { id?: string } | null)?.id))
        const isAmbiguous = (item: DuplicateCheckResultWithDetails<AnyCSVData>) => {
          const csvKey = normalizeName((item.csvData as { name?: string }).name ?? '')
          const targetId = (item.existingData as { id?: string } | null)?.id
          return (item.sameNameExistingCount ?? 1) > 1
            || (csvNameCounts.get(csvKey) ?? 0) > 1
            || (targetId !== undefined && (targetCounts.get(targetId) ?? 0) > 1)
        }

        const nameMatchedRows: PreviewRow[] = checked.map(item => {
          const { sameReadingExisting, possibleSamePerson } = item as CustomerDuplicateCheckResult
          const ambiguous = isAmbiguous(item)
          const existing = item.existingData as
            { id?: string; name?: string; furigana?: string; officialName?: string } | null
          let csvData = item.csvData
          // 正式表記は、対象が1人に定まりフリガナが食い違わない行にだけ付ける(新規追加は書込み時に導出)
          let officialName: string | undefined
          // 旧字体の行で読みが食い違う(別人の可能性)。上書きするとフリガナが揃い、再取込で正式表記が付いてしまう
          let readingConflict = false
          if (type === 'customer') {
            const row = csvData as CustomerCSVRow
            if (existing?.name && !ambiguous) {
              const derived = deriveOfficialName(row.originalName, existing.name)
              const csvReading = furiganaKey(row.furigana)
              const existingReading = furiganaKey(existing.furigana)
              readingConflict = derived !== undefined && csvReading !== '' && existingReading !== ''
                && csvReading !== existingReading
              if (derived && !readingConflict) {
                officialName = derived
                csvData = { ...row, officialName }
              }
            }
          }
          const sameNameCount = item.sameNameExistingCount ?? 1
          const exactWithoutOfficialName = item.isDuplicate
            && isExactMatchData(type, item.csvData, item.existingData, sameNameCount)
          const officialNameDiffers = officialName !== undefined && officialName !== existing?.officialName
          const officialNameOnly = officialNameDiffers && isExactMatchData(
            type, withSavedFurigana(item.csvData, existing?.furigana), item.existingData, sameNameCount)
          const exactMatch = exactWithoutOfficialName && !officialNameOnly
          // 追加にすると二重登録になる行は、チェックを外した(曖昧な行では既定の)動作を'skip'にする
          const uncheckedAction: ImportAction =
            officialNameOnly || readingConflict || (ambiguous && sameReadingExisting) ? 'skip' : config.defaultAction
          let action: ImportAction
          if (exactMatch) action = 'skip'
          else if (item.isDuplicate) action = ambiguous || readingConflict ? uncheckedAction : 'overwrite'
          else action = possibleSamePerson ? 'skip' : 'add'
          return {
            csvData,
            existingData: item.existingData,
            isDuplicate: item.isDuplicate,
            isExactMatch: exactMatch,
            action,
            existingId: existing?.id,
            uncheckedAction,
            officialNameOnly,
            possibleSamePerson,
          }
        })

        setPreviewData([...idMatchedRows, ...nameMatchedRows])
      } catch (err) {
        console.error('[CsvImportModal] 重複チェック(Firestore通信)に失敗しました', err)
        setError('既存データとの照合に失敗しました。通信状況を確認し、再度お試しください')
        setPreviewData([])
      } finally {
        setCheckingDuplicates(false)
      }
    } catch (err) {
      console.error('[CsvImportModal] CSVファイルの読み込み/解析に失敗しました', err)
      setError('ファイルの読み込みに失敗しました。CSVの形式を確認してください')
      setPreviewData([])
    }
  }

  const handleImport = async () => {
    if (previewData.length === 0) return

    setImporting(true)
    setError(null)

    try {
      const items = previewData.map(row => {
        // csvDataにid列が含まれる場合(顧客・事業所のCSVにID列がある場合)、
        // Firestoreの書込みデータに混入しないよう除く
        const dataWithoutId = { ...row.csvData } as AnyCSVData & { id?: string }
        delete dataWithoutId.id
        return {
          data: dataWithoutId as AnyCSVData,
          existingId: row.existingId,
          action: row.action,
          officialNameOnly: row.officialNameOnly,
        }
      })
      const result = await onImport(items)
      setResult(result)
    } catch (err) {
      console.error('[CsvImportModal] インポート処理に失敗しました', err)
      setError('インポートに失敗しました。通信状況を確認し、再度お試しください')
    } finally {
      setImporting(false)
    }
  }

  const handleDownloadTemplate = () => {
    let template: string
    let filename: string
    if (type === 'customer') {
      template = generateCustomerCSVTemplate()
      filename = 'customers_template.csv'
    } else if (type === 'office') {
      template = generateOfficeCSVTemplate()
      filename = 'offices_template.csv'
    } else if (type === 'caremanager') {
      template = generateCareManagerCSVTemplate()
      filename = 'caremanagers_template.csv'
    } else {
      template = generateDocumentTypeCSVTemplate()
      filename = 'documenttypes_template.csv'
    }

    const blob = new Blob([template], { type: 'text/csv;charset=utf-8' })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = filename
    a.click()
    URL.revokeObjectURL(url)
  }

  const handleClose = () => {
    setFileName(null)
    setPreviewData([])
    setTextWarning(null)
    setNoFurigana(false)
    setKaipokeFile(false)
    setError(null)
    setResult(null)
    onClose()
  }

  // モーダルを閉じた時にファイル入力をリセット
  useEffect(() => {
    if (!isOpen && fileInputRef.current) {
      fileInputRef.current.value = ''
    }
  }, [isOpen])

  // セル値を取得するヘルパー(既存データ側は配列(aliases等)で保持されている場合があるため、
  // 表示時にCSVと同じ区切り文字(|)で連結する。Issue #1036)
  const getCellValue = (data: AnyCSVData | Record<string, unknown> | null, key: string): string => {
    if (!data) return '-'
    const value = (data as unknown as Record<string, unknown>)[key]
    if (value === undefined || value === null || value === '') return '-'
    if (Array.isArray(value)) return value.length > 0 ? value.join('|') : '-'
    return String(value)
  }

  // 追加する行は、書込み側が元の表記から正式表記を導出するので、その値を出す
  const getRowValue = (row: PreviewRow, key: string): string => {
    if (key !== 'officialName' || row.action !== 'add') return getCellValue(row.csvData, key)
    const { originalName, name } = row.csvData as CustomerCSVRow
    return deriveOfficialName(originalName, name) ?? '-'
  }

  return (
    <Dialog open={isOpen} onOpenChange={handleClose}>
      <DialogContent className="max-w-4xl max-h-[85vh] flex flex-col">
        <DialogHeader>
          <DialogTitle>{config.name}マスター CSVインポート</DialogTitle>
          <DialogDescription>
            CSVファイルから{config.name}データを一括インポートします。{config.description}
          </DialogDescription>
        </DialogHeader>

        <div className="flex-1 overflow-auto space-y-4 py-4">
          {/* ファイル選択 */}
          <div className="flex items-center gap-4">
            <input
              ref={fileInputRef}
              type="file"
              accept=".csv"
              onChange={handleFileSelect}
              className="hidden"
            />
            <Button
              variant="outline"
              onClick={() => fileInputRef.current?.click()}
              disabled={importing || checkingDuplicates}
            >
              <Upload className="h-4 w-4 mr-2" />
              CSVファイルを選択
            </Button>
            <Button
              variant="ghost"
              size="sm"
              onClick={handleDownloadTemplate}
            >
              <Download className="h-4 w-4 mr-2" />
              テンプレート
            </Button>
            {fileName && (
              <span className="text-sm text-gray-600 flex items-center gap-1">
                <FileText className="h-4 w-4" />
                {fileName}
              </span>
            )}
          </div>

          {/* チェック中表示 */}
          {checkingDuplicates && (
            <div className="text-sm text-gray-500">
              同名データをチェック中...
            </div>
          )}

          {/* 外字(私用領域)・置換文字の注意。取込自体は止めない(利用者が確認して判断する) */}
          {textWarning && (
            <Alert className="border-amber-200 bg-amber-50" role="status">
              <AlertCircle className="h-4 w-4 text-amber-600" />
              <AlertTitle>文字を正しく読み取れていない行があります</AlertTitle>
              <AlertDescription>
                {textWarning.privateUseRows > 0 && (
                  <p>外字(特殊な文字)を含む行が{textWarning.privateUseRows}行あります。</p>
                )}
                {textWarning.replacementRows > 0 && (
                  <p>変換できずに「�」になっている文字を含む行が{textWarning.replacementRows}行あります。</p>
                )}
                <p>名前の列に含まれる場合、このまま取り込むと書類の判定(OCR照合)で一致しないことがあります。CSVの元データを確認してください。</p>
              </AlertDescription>
            </Alert>
          )}

          {noFurigana && !result && (
            <Alert className="border-amber-200 bg-amber-50" role="status">
              <AlertCircle className="h-4 w-4 text-amber-600" />
              <AlertTitle>フリガナの列が読み取れません</AlertTitle>
              <AlertDescription>
                字が違う同じ方を見つけられないため、新規追加の件数を確認してから取り込んでください。
              </AlertDescription>
            </Alert>
          )}

          {/* エラー表示 */}
          {error && (
            <Alert variant="destructive">
              <AlertCircle className="h-4 w-4" />
              <AlertTitle>エラー</AlertTitle>
              <AlertDescription>
                {error}
                {kaipokeFile && (
                  <a className="mt-2 block font-medium underline" href="/masters/kaipoke-import">カイポケから取り込む</a>
                )}
              </AlertDescription>
            </Alert>
          )}

          {/* 成功メッセージ(一部失敗時はタイトル・色をアラート調に変え、成功と誤解されないようにする) */}
          {result && (
            <Alert className={result.failedNames.length > 0 ? 'border-amber-200 bg-amber-50' : 'border-green-200 bg-green-50'}>
              <CheckCircle2 className={`h-4 w-4 ${result.failedNames.length > 0 ? 'text-amber-600' : 'text-green-600'}`} />
              <AlertTitle className={result.failedNames.length > 0 ? 'text-amber-800' : 'text-green-800'}>
                {result.failedNames.length > 0 ? '一部失敗してインポートしました' : 'インポート完了'}
              </AlertTitle>
              <AlertDescription className={result.failedNames.length > 0 ? 'text-amber-700' : 'text-green-700'}>
                {result.added}件追加
                {result.overwritten > 0 && `、${result.overwritten}件上書き`}
                {result.skipped > 0 && `、${result.skipped}件スキップ`}
                {result.skippedNames.length > 0 && (
                  <details className="mt-2">
                    <summary className="cursor-pointer text-xs text-gray-500">
                      スキップされた項目を表示
                    </summary>
                    <ul className="mt-1 text-xs text-gray-600 list-disc list-inside">
                      {result.skippedNames.map((name, i) => (
                        <li key={i}>{name}</li>
                      ))}
                    </ul>
                  </details>
                )}
              </AlertDescription>
            </Alert>
          )}

          {/* 書込み失敗の警告(成功アラートとは別に必ず表示し、見逃しを防ぐ) */}
          {result && result.failedNames.length > 0 && (
            <Alert variant="destructive">
              <AlertCircle className="h-4 w-4" />
              <AlertTitle>{result.failedNames.length}件の書込みに失敗しました</AlertTitle>
              <AlertDescription>
                以下の項目はデータベースへの反映に失敗しました。内容を確認し、再度インポートし直してください。
                <ul className="mt-1 text-xs list-disc list-inside">
                  {result.failedNames.map((name, i) => (
                    <li key={i}>{name}</li>
                  ))}
                </ul>
              </AlertDescription>
            </Alert>
          )}

          {result && type === 'customer' && (() => {
            const rows = [
              ...manualOfficialNameRows(previewData),
              ...(result.officialNameRejected ?? []).map(csvName => ({ csvName, candidates: [] as string[] })),
            ]
            if (rows.length === 0) return null
            return (
              <Alert className="border-amber-200 bg-amber-50" role="status">
                <AlertCircle className="h-4 w-4 text-amber-600" />
                <AlertTitle>正式表記を手入力していただく行: {rows.length}件</AlertTitle>
                <AlertDescription>
                  <p>必要な場合は、利用者の編集画面の「正式表記」欄に入力してください。</p>
                  <ul className="mt-1 text-xs list-disc list-inside max-h-40 overflow-auto">
                    {rows.map((row, i) => (
                      <li key={i}>
                        {row.csvName}
                        {row.candidates.length > 0 && `（登録済み: ${row.candidates.join('、')}）`}
                      </li>
                    ))}
                  </ul>
                </AlertDescription>
              </Alert>
            )
          })()}

          {/* プレビュー（結果表示後は非表示） */}
          {previewData.length > 0 && !result && !checkingDuplicates && (
            <>
              {/* サマリー */}
              <div className="flex flex-wrap items-center gap-4 text-sm">
                <span className="text-gray-700">
                  新規追加: <strong>{newRows.length}件</strong>
                </span>
                {idMatchRows.length > 0 && (
                  <span className="text-blue-700 flex items-center gap-1">
                    ID一致: <strong>{idMatchRows.length}件</strong>
                    {idMatchOverwriteCount > 0 && (
                      <span className="text-blue-600">（{idMatchOverwriteCount}件上書き選択）</span>
                    )}
                  </span>
                )}
                {partialMatchRows.length > 0 && (
                  <span className="text-yellow-700 flex items-center gap-1">
                    <AlertTriangle className="h-4 w-4" />
                    部分一致: <strong>{partialMatchRows.length}件</strong>
                    {overwriteCount > 0 && (
                      <span className="text-blue-600">（{overwriteCount}件上書き選択）</span>
                    )}
                  </span>
                )}
                {exactMatchRows.length > 0 && (
                  <span className="text-gray-500">
                    完全一致: <strong>{exactMatchRows.length}件</strong>
                    {(type === 'customer' || type === 'office') ? (
                      exactMatchAddCount > 0
                        ? <span className="text-blue-600">（{exactMatchAddCount}件同名追加）</span>
                        : '（選択待ち）'
                    ) : (
                      '（スキップ）'
                    )}
                  </span>
                )}
              </div>

              {/* ID一致データ(顧客・事業所のみ。既定で上書きON) */}
              {idMatchRows.length > 0 && (
                <div className="border rounded-md p-3 bg-blue-50">
                  <div className="flex items-center justify-between mb-2">
                    <h4 className="text-sm font-medium text-blue-800">
                      IDが一致（既存データを更新）
                    </h4>
                    <span className="text-xs text-gray-600">
                      名前は変更されません（CSVで書き換えても既存の名前のまま更新されます）
                    </span>
                  </div>
                  <div className="max-h-60 overflow-auto">
                    <Table>
                      <TableHeader>
                        <TableRow>
                          <TableHead className="w-12">上書き</TableHead>
                          <TableHead className="w-16">状態</TableHead>
                          {config.columns.map(col => (
                            <TableHead key={col.key}>{col.label}</TableHead>
                          ))}
                        </TableRow>
                      </TableHeader>
                      <TableBody>
                        {idMatchRows.map((row, idx) => {
                          const originalIndex = previewData.findIndex(r => r === row)
                          return (
                            <Fragment key={idx}>
                              {/* CSVデータ行(名前列のみ既存値を表示し、CSVでの改名は反映されないことを示す) */}
                              <TableRow className="bg-blue-50">
                                <TableCell rowSpan={2} className="align-middle">
                                  <Checkbox
                                    checked={row.action === 'overwrite'}
                                    onCheckedChange={(checked) => handleSelectIdMatchRow(originalIndex, !!checked)}
                                  />
                                </TableCell>
                                <TableCell className="text-xs text-blue-600 font-medium">CSV</TableCell>
                                {config.columns.map(col => (
                                  <TableCell key={col.key} className="text-sm">
                                    {col.key === 'name' ? getCellValue(row.existingData, 'name') : getCellValue(row.csvData, col.key)}
                                  </TableCell>
                                ))}
                              </TableRow>
                              {/* 既存データ行 */}
                              <TableRow className="bg-gray-50 border-b-2">
                                <TableCell className="text-xs text-gray-500">既存</TableCell>
                                {config.columns.map(col => (
                                  <TableCell key={col.key} className="text-sm text-gray-500">
                                    {getCellValue(row.existingData, col.key)}
                                  </TableCell>
                                ))}
                              </TableRow>
                            </Fragment>
                          )
                        })}
                      </TableBody>
                    </Table>
                  </div>
                </div>
              )}

              {/* 部分一致データ（上書き選択UI） */}
              {partialMatchRows.length > 0 && (
                <div className="border rounded-md p-3 bg-yellow-50">
                  <div className="flex items-center justify-between mb-2">
                    <h4 className="text-sm font-medium text-yellow-800">
                      部分一致（差分あり・上書き候補）
                    </h4>
                    <label className="flex items-center gap-2 text-xs text-gray-600">
                      <Checkbox
                        checked={overwriteCount === partialMatchRows.length && partialMatchRows.length > 0}
                        onCheckedChange={(checked) => handleSelectAll(!!checked)}
                      />
                      全て上書き
                    </label>
                  </div>
                  <div className="max-h-60 overflow-auto">
                    <Table>
                      <TableHeader>
                        <TableRow>
                          <TableHead className="w-12">上書き</TableHead>
                          <TableHead className="w-16">状態</TableHead>
                          {config.columns.map(col => (
                            <TableHead key={col.key}>{col.label}</TableHead>
                          ))}
                        </TableRow>
                      </TableHeader>
                      <TableBody>
                        {partialMatchRows.map((row, idx) => {
                          const originalIndex = previewData.findIndex(r => r === row)
                          return (
                            <Fragment key={idx}>
                              {/* CSVデータ行 */}
                              <TableRow className="bg-blue-50">
                                <TableCell rowSpan={2} className="align-middle">
                                  <Checkbox
                                    checked={row.action === 'overwrite'}
                                    onCheckedChange={(checked) => handleSelectRow(originalIndex, !!checked)}
                                  />
                                </TableCell>
                                <TableCell className="text-xs text-blue-600 font-medium">CSV</TableCell>
                                {config.columns.map(col => (
                                  <TableCell key={col.key} className="text-sm">
                                    {getRowValue(row, col.key)}
                                  </TableCell>
                                ))}
                              </TableRow>
                              {/* 既存データ行 */}
                              <TableRow className="bg-gray-50 border-b-2">
                                <TableCell className="text-xs text-gray-500">既存</TableCell>
                                {config.columns.map(col => (
                                  <TableCell key={col.key} className="text-sm text-gray-500">
                                    {getCellValue(row.existingData, col.key)}
                                  </TableCell>
                                ))}
                              </TableRow>
                            </Fragment>
                          )
                        })}
                      </TableBody>
                    </Table>
                  </div>
                </div>
              )}

              {/* 完全一致データ */}
              {exactMatchRows.length > 0 && (
                <div className="border rounded-md bg-gray-50">
                  <button
                    type="button"
                    className="w-full p-3 flex items-center justify-between text-sm text-gray-600 hover:bg-gray-100 transition-colors"
                    onClick={() => setExactMatchExpanded(!exactMatchExpanded)}
                  >
                    <span>
                      完全一致: {exactMatchRows.length}件
                      {(type === 'customer' || type === 'office')
                        ? '（同名追加を確認）'
                        : '（差分なし・スキップ）'}
                    </span>
                    <span className="text-xs">
                      {exactMatchExpanded ? '▼ 閉じる' : '▶ 表示する'}
                    </span>
                  </button>
                  {exactMatchExpanded && (
                    <div className="border-t p-3 space-y-3">
                      {/* 顧客・事業所は同名追加の選択UI */}
                      {(type === 'customer' || type === 'office') ? (
                        <>
                          <div className="max-h-40 overflow-auto">
                            <Table>
                              <TableHeader>
                                <TableRow>
                                  <TableHead className="w-12">追加</TableHead>
                                  {config.columns.map(col => (
                                    <TableHead key={col.key}>{col.label}</TableHead>
                                  ))}
                                </TableRow>
                              </TableHeader>
                              <TableBody>
                                {exactMatchRows.map((row, idx) => {
                                  const originalIndex = previewData.findIndex(r => r === row)
                                  return (
                                    <TableRow key={idx}>
                                      <TableCell>
                                        <Checkbox
                                          checked={row.action === 'add'}
                                          onCheckedChange={(checked) => {
                                            setPreviewData(prev => prev.map((r, i) =>
                                              i === originalIndex
                                                ? { ...r, action: checked ? 'add' : 'skip' }
                                                : r
                                            ))
                                          }}
                                        />
                                      </TableCell>
                                      {config.columns.map(col => (
                                        <TableCell key={col.key} className="text-sm">
                                          {getRowValue(row, col.key)}
                                        </TableCell>
                                      ))}
                                    </TableRow>
                                  )
                                })}
                              </TableBody>
                            </Table>
                          </div>
                          <div className="text-xs text-blue-600 bg-blue-50 p-2 rounded">
                            💡 同姓同名として追加する場合、マスター編集画面のnotesに
                            「同姓同名」と記載しておくと後から区別しやすくなります
                          </div>
                        </>
                      ) : (
                        /* ケアマネ・書類は名前リストのみ */
                        <ul className="text-xs text-gray-500 space-y-1 max-h-40 overflow-auto">
                          {exactMatchRows.map((row, idx) => (
                            <li key={idx}>
                              {getCellValue(row.csvData, 'name')}
                            </li>
                          ))}
                        </ul>
                      )}
                    </div>
                  )}
                </div>
              )}

              {/* 字が違う同じ方の可能性(利用者のみ)。チェックした行だけ新規追加する */}
              {possibleRows.length > 0 && (
                <div className="border rounded-md p-3 bg-amber-50">
                  <h4 className="text-sm font-medium text-amber-800">
                    字が違う同じ方の可能性: {possibleRows.length}件
                  </h4>
                  <p className="text-xs text-gray-600 mb-2">
                    フリガナが同じ利用者が登録されています。別の方の場合だけチェックして追加してください。
                  </p>
                  <div className="max-h-60 overflow-auto">
                    <Table>
                      <TableHeader>
                        <TableRow>
                          <TableHead className="w-12">追加</TableHead>
                          <TableHead>CSVの利用者名</TableHead>
                          <TableHead>フリガナ</TableHead>
                          <TableHead>登録済みの利用者</TableHead>
                        </TableRow>
                      </TableHeader>
                      <TableBody>
                        {possibleRows.map((row, idx) => (
                          <TableRow key={idx}>
                            <TableCell>
                              <Checkbox
                                checked={row.action === 'add'}
                                onCheckedChange={(checked) => {
                                  setPreviewData(prev => prev.map(r =>
                                    r === row ? { ...r, action: checked ? 'add' : 'skip' } : r
                                  ))
                                }}
                              />
                            </TableCell>
                            <TableCell className="text-sm">{(row.csvData as CustomerCSVRow).originalName}</TableCell>
                            <TableCell className="text-sm">{getCellValue(row.csvData, 'furigana')}</TableCell>
                            <TableCell className="text-sm">{row.possibleSamePerson?.map(p => p.name).join('、')}</TableCell>
                          </TableRow>
                        ))}
                      </TableBody>
                    </Table>
                  </div>
                </div>
              )}

              {/* 新規データ（プレビュー） */}
              {newRows.length > 0 && (
                <div>
                  <p className="text-sm text-gray-500 mb-2">
                    新規追加プレビュー（{Math.min(newRows.length, 10)}件表示）
                  </p>
                  <div className="border rounded-md max-h-40 overflow-auto">
                    <Table>
                      <TableHeader>
                        <TableRow>
                          {config.columns.map(col => (
                            <TableHead key={col.key}>{col.label}</TableHead>
                          ))}
                        </TableRow>
                      </TableHeader>
                      <TableBody>
                        {newRows.slice(0, 10).map((row, index) => (
                          <TableRow key={index}>
                            {config.columns.map(col => (
                              <TableCell key={col.key}>
                                {getRowValue(row, col.key)}
                              </TableCell>
                            ))}
                          </TableRow>
                        ))}
                      </TableBody>
                    </Table>
                  </div>
                  {newRows.length > 10 && (
                    <p className="text-xs text-gray-400 mt-1">
                      他 {newRows.length - 10}件...
                    </p>
                  )}
                </div>
              )}
            </>
          )}

          {/* カラム説明 */}
          {!fileName && (
            <div className="text-sm text-gray-500 space-y-1">
              <p className="font-medium">対応カラム名:</p>
              {type === 'customer' ? (
                <ul className="list-disc list-inside text-xs space-y-1">
                  <li>利用者名: <code>name</code>, <code>利用者名</code>, <code>氏名</code>, <code>顧客名</code></li>
                  <li>フリガナ: <code>furigana</code>, <code>フリガナ</code>, <code>ふりがな</code></li>
                  <li>ID: <code>id</code>, <code>ID</code>（エクスポートしたCSVのみ。この列の値がある行は名前を変更しても同じ人として更新されます。他の行にコピーしないでください）</li>
                </ul>
              ) : type === 'office' ? (
                <ul className="list-disc list-inside text-xs space-y-1">
                  <li>事業所名: <code>name</code>, <code>事業所名</code>, <code>名称</code></li>
                  <li>略称: <code>shortName</code>, <code>略称</code>, <code>短縮名</code></li>
                  <li>ID: <code>id</code>, <code>ID</code>（エクスポートしたCSVのみ。この列の値がある行は名前を変更しても同じ事業所として更新されます。他の行にコピーしないでください）</li>
                </ul>
              ) : type === 'caremanager' ? (
                <ul className="list-disc list-inside text-xs space-y-1">
                  <li>ケアマネ名: <code>name</code>, <code>ケアマネ名</code>, <code>氏名</code>, <code>名前</code></li>
                </ul>
              ) : (
                <ul className="list-disc list-inside text-xs space-y-1">
                  <li>書類名: <code>name</code>, <code>書類名</code>, <code>書類種別</code>, <code>名称</code></li>
                  <li>日付マーカー: <code>dateMarker</code>, <code>日付マーカー</code>, <code>日付</code></li>
                  <li>カテゴリ: <code>category</code>, <code>カテゴリ</code>, <code>分類</code></li>
                  <li>キーワード: <code>keywords</code>, <code>キーワード</code>, <code>照合キーワード</code> (セミコロン区切り)</li>
                </ul>
              )}
            </div>
          )}
        </div>

        <DialogFooter>
          <Button variant="outline" onClick={handleClose}>
            {result ? '閉じる' : 'キャンセル'}
          </Button>
          {!result && (
            <Button
              onClick={handleImport}
              disabled={previewData.length === 0 || importing || checkingDuplicates}
            >
              {importing ? 'インポート中...' : (
                <>
                  {addCount}件追加
                  {(overwriteCount + idMatchOverwriteCount) > 0 && ` + ${overwriteCount + idMatchOverwriteCount}件上書き`}
                </>
              )}
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
