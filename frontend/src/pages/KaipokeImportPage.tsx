/**
 * カイポケから出力した利用者CSVをそのまま取り込む画面(ADR-0035)
 * ①ファイルを選ぶ → ②内容を確認する → ③結果
 */
import { useMemo, useRef, useState } from 'react'
import { Link } from 'react-router-dom'
import { AlertCircle, ArrowLeft, CheckCircle2, Search, Upload } from 'lucide-react'
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert'
import { Button } from '@/components/ui/button'
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { KaipokeRowCard } from '@/components/kaipoke/KaipokeRowCard'
import { useCareManagers, useCustomers } from '@/hooks/useMasters'
import { useKaipokeImport, type KaipokeImportResult } from '@/hooks/useKaipokeImport'
import { readCSVFile } from '@/lib/csvParser'
import { parseKaipokeCsv, type KaipokeParseResult } from '@/lib/kaipokeCsv'
import { planKaipokeImport, visibleName, type Category, type RowDecision } from '@/lib/kaipokeImportPlan'
import { furiganaKey } from '@/lib/officialName'

const PAGE_SIZE = 50
const TABS: { key: Exclude<Category, 'unchanged'>; label: string }[] = [
  { key: 'review', label: '要確認' },
  { key: 'new', label: '新しい利用者' },
  { key: 'update', label: '更新' },
  { key: 'stoppedNew', label: '利用停止で未登録' },
]
type Parsed = Extract<KaipokeParseResult, { ok: true }>

const searchKey = (s: string) => furiganaKey(s).toLowerCase()

export function KaipokeImportPage() {
  const { data: customers, isError } = useCustomers()
  const { data: careManagers } = useCareManagers()
  const importer = useKaipokeImport()
  const [file, setFile] = useState<Parsed | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [decisions, setDecisions] = useState<ReadonlyMap<number, RowDecision>>(new Map())
  const [tab, setTab] = useState<Category | null>(null)
  const [search, setSearch] = useState('')
  const [page, setPage] = useState(0)
  const [confirming, setConfirming] = useState(false)
  const [result, setResult] = useState<KaipokeImportResult | null>(null)
  // 確定した時点で取り込まずに残した人(確定後の読み直しで分け直すと変わるため控える)
  const [left, setLeft] = useState<string[]>([])
  const reading = useRef(0)

  const planned = useMemo(
    () => (file && customers ? planKaipokeImport(file.rows, customers, decisions) : []),
    [file, customers, decisions]
  )
  const counts = useMemo(() => {
    const c: Record<Category, number> = { review: 0, new: 0, update: 0, stoppedNew: 0, unchanged: 0 }
    for (const p of planned) c[p.category]++
    return c
  }, [planned])
  const adds = planned.filter(p => p.action === 'add').length
  const updates = planned.filter(p => p.action === 'update').length
  const careManagerNames = useMemo(() => (careManagers ?? []).map(c => c.name), [careManagers])

  const activeTab = tab ?? TABS.find(t => counts[t.key] > 0)?.key ?? 'review'
  const needle = searchKey(search)
  // 検索は区分をまたいで探す
  const visible = needle
    ? planned.filter(p => searchKey(`${p.row.name}\n${p.row.kana}`).includes(needle))
    : planned.filter(p => p.category === activeTab)
  const pages = Math.max(1, Math.ceil(visible.length / PAGE_SIZE))
  const current = Math.min(page, pages - 1)

  const change = (line: number, patch: RowDecision) =>
    setDecisions(prev => new Map(prev).set(line, { ...prev.get(line), ...patch }))

  const clearSelection = () =>
    setDecisions(prev => {
      const next = new Map(prev)
      for (const p of planned) {
        if (p.action === 'none') continue
        next.set(p.row.line, { ...next.get(p.row.line), selected: false, choice: undefined })
      }
      return next
    })

  const reset = () => {
    setFile(null)
    setDecisions(new Map())
    setTab(null)
    setSearch('')
    setPage(0)
    setResult(null)
    setError(null)
  }

  const handleFile = async (event: React.ChangeEvent<HTMLInputElement>) => {
    const selected = event.target.files?.[0]
    event.target.value = ''
    if (!selected) return
    reset()
    const order = ++reading.current
    try {
      const parsed = parseKaipokeCsv(await readCSVFile(selected))
      // 後から選んだファイルがあれば、古い読み込みは捨てる
      if (order !== reading.current) return
      if (parsed.ok) setFile(parsed)
      else setError(parsed.error)
    } catch (err) {
      console.error('[KaipokeImportPage] ファイルの読み込みに失敗しました', err)
      setError('ファイルを読み込めませんでした')
    }
  }

  const handleImport = async () => {
    if (!file) return
    setConfirming(false)
    setLeft(unresolved)
    try {
      setResult(await importer.mutateAsync({ rows: file.rows, decisions, preview: planned }))
    } catch (err) {
      console.error('[KaipokeImportPage] 取込に失敗しました', err)
      setError('取り込めませんでした。通信状況を確認して、もう一度お試しください')
    }
  }

  const step = result ? 3 : file ? 2 : 1
  const unresolved = planned.filter(p => p.category === 'review' && p.action === 'none').map(p => p.row.name)

  return (
    <div className="mx-auto max-w-3xl space-y-4 pb-28">
      <Link to="/masters" className="inline-flex items-center text-sm text-gray-600 hover:underline">
        <ArrowLeft className="mr-1 h-4 w-4" />マスターに戻る
      </Link>
      <h1 className="text-xl font-bold">カイポケから利用者を取り込む</h1>
      <ol className="flex flex-wrap gap-x-4 text-sm">
        {['① ファイルを選ぶ', '② 内容を確認する', '③ 結果'].map((label, i) => (
          <li key={label} aria-current={step === i + 1 ? 'step' : undefined}
            className={step === i + 1 ? 'font-bold text-blue-700' : 'text-gray-400'}>{label}</li>
        ))}
      </ol>

      {(error || isError) && (
        <Alert variant="destructive">
          <AlertCircle className="h-4 w-4" />
          <AlertDescription>{error ?? '登録済みの利用者を読み込めませんでした。再読み込みしてください'}</AlertDescription>
        </Alert>
      )}

      {!result && (
        <div className="rounded-md border border-dashed p-4 text-center">
          <p className="mb-2 text-sm text-gray-600">
            カイポケから出力したCSVを、そのまま(開いて保存し直さずに)選んでください。<br />
            選んだだけでは保存されません。
          </p>
          <label className="inline-flex cursor-pointer items-center rounded-md border px-4 py-2 text-sm font-medium hover:bg-gray-50 focus-within:ring-2">
            <Upload className="mr-2 h-4 w-4" />{file ? '別のファイルを選ぶ' : 'CSVファイルを選ぶ'}
            <input type="file" accept=".csv" className="sr-only" disabled={!customers || importer.isPending} onChange={handleFile} />
          </label>
        </div>
      )}

      {file && !result && (
        <>
          {(file.badLines.length > 0 || file.namelessCount > 0) && (
            <Alert role="status" className="border-amber-200 bg-amber-50">
              <AlertCircle className="h-4 w-4 text-amber-600" />
              <AlertDescription>
                {file.badLines.length > 0 && <p>列がずれていて読めない行があります: {file.badLines.slice(0, 20).join('、')}行目</p>}
                {file.namelessCount > 0 && <p>利用者名が空の行が{file.namelessCount}行あります(取り込みません)</p>}
              </AlertDescription>
            </Alert>
          )}

          <div className="flex flex-wrap items-center gap-2" role="group" aria-label="区分">
            {TABS.map(t => (
              <Button key={t.key} size="sm" variant={!needle && activeTab === t.key ? 'default' : 'outline'}
                aria-pressed={!needle && activeTab === t.key}
                onClick={() => { setTab(t.key); setSearch(''); setPage(0) }}>
                {t.label} {counts[t.key]}
              </Button>
            ))}
            <span className="text-sm text-gray-500">変更なし {counts.unchanged}人</span>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <div className="relative min-w-0 flex-1">
              <Search className="absolute left-2 top-2.5 h-4 w-4 text-gray-400" />
              <Input className="pl-8" aria-label="名前で検索" placeholder="名前・フリガナで全員から検索" value={search}
                onChange={e => { setSearch(e.target.value); setPage(0) }} />
            </div>
            <Button variant="ghost" size="sm" onClick={clearSelection} disabled={adds + updates === 0}>
              選択をすべて外す
            </Button>
          </div>

          {visible.length === 0 ? (
            <p className="py-8 text-center text-sm text-gray-500">該当する人はいません</p>
          ) : (
            <ul className="space-y-2">
              {visible.slice(current * PAGE_SIZE, (current + 1) * PAGE_SIZE).map(p => (
                <KaipokeRowCard key={p.row.line} planned={p} decision={decisions.get(p.row.line) ?? {}}
                  careManagerNames={careManagerNames} onChange={patch => change(p.row.line, patch)} />
              ))}
            </ul>
          )}
          {pages > 1 && (
            <div className="flex items-center justify-center gap-3 text-sm">
              <Button variant="outline" size="sm" disabled={current === 0} onClick={() => setPage(current - 1)}>前へ</Button>
              <span>{current + 1} / {pages}ページ({visible.length}人)</span>
              <Button variant="outline" size="sm" disabled={current >= pages - 1} onClick={() => setPage(current + 1)}>次へ</Button>
            </div>
          )}

          <div className="fixed inset-x-0 bottom-0 z-20 border-t bg-white p-3 shadow">
            <div className="mx-auto flex max-w-3xl items-center justify-between gap-3">
              <span className="text-sm">追加 <strong>{adds}</strong>件・更新 <strong>{updates}</strong>件</span>
              <Button disabled={adds + updates === 0 || importer.isPending} onClick={() => setConfirming(true)}>
                {importer.isPending ? '取り込み中...' : '取り込む'}
              </Button>
            </div>
          </div>
        </>
      )}

      {result && (
        <div className="space-y-3">
          <Alert role="status" className="border-green-200 bg-green-50">
            <CheckCircle2 className="h-4 w-4 text-green-600" />
            <AlertTitle>{result.added}件を追加、{result.updated}件を更新しました</AlertTitle>
          </Alert>
          {[
            { title: '登録の内容が変わっていたため、書かなかった人(もう一度ファイルを選んで確認してください)', names: result.changed },
            { title: '書き込みに失敗した人(もう一度ファイルを選んでください)', names: result.failed },
            { title: '担当ケアマネを編集画面で設定してください(同じ名前の書類があるため)', names: result.careManagerSkipped },
            { title: '確認が必要なまま、取り込んでいない人', names: left },
          ].filter(s => s.names.length > 0).map(s => (
            <div key={s.title} className="rounded-md border p-3">
              <p className="text-sm font-medium">{s.title}: {s.names.length}人</p>
              <ul className="mt-1 max-h-40 list-inside list-disc overflow-auto text-sm text-gray-600">
                {s.names.map((n, i) => <li key={i}>{visibleName(n)}</li>)}
              </ul>
            </div>
          ))}
          <div className="flex gap-2">
            <Button variant="outline" onClick={reset}>別のファイルを取り込む</Button>
            <Button asChild><Link to="/masters">マスターに戻る</Link></Button>
          </div>
        </div>
      )}

      <Dialog open={confirming} onOpenChange={setConfirming}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>取り込みますか？</DialogTitle>
            <DialogDescription>
              {adds}件を追加し、{updates}件を更新します。
              {counts.review > 0 && `確認が必要なまま取り込まない人が${unresolved.length}人います。`}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={() => setConfirming(false)}>戻る</Button>
            <Button onClick={handleImport}>取り込む</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  )
}
