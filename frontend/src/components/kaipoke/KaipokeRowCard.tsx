/**
 * カイポケ取込の1行。「取り込むと何が起きるか」を文で示し、必要な行だけ選択や手直しを出す
 */
import { useState } from 'react'
import { AlertTriangle, Pencil } from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { Input } from '@/components/ui/input'
import { isUnreadable, visibleName, type PlannedRow, type RowDecision } from '@/lib/kaipokeImportPlan'
import type { CustomerMaster } from '@shared/types'

interface Props {
  planned: PlannedRow
  decision: RowDecision
  careManagerNames: string[]
  onChange: (patch: RowDecision) => void
}

function describe(p: PlannedRow): string[] {
  const { write, target, action } = p
  if (action === 'add') {
    return [
      `新しい利用者「${write.name}」を追加します`,
      ...(write.officialName ? [`正式表記は「${write.officialName}」にします`] : []),
      ...(write.careManagerName ? [`担当ケアマネは「${write.careManagerName}」にします`] : []),
    ]
  }
  if (action === 'update') {
    const lines: string[] = []
    if (write.officialName) lines.push(`正式表記を「${write.officialName}」にします`)
    if (write.furigana) lines.push(`フリガナを「${target?.furigana || '空欄'}」から「${write.furigana}」に変えます`)
    if (lines.length === 0) lines.push(write.kaipokeNames ? '次回から同じ方として扱います' : '書類の読み取り用の別表記を追加します')
    return lines
  }
  if (p.category === 'unchanged') return ['変更はありません']
  return ['今回は取り込みません']
}

const candidateLabel = (c: CustomerMaster): string => {
  const extra = [
    c.furigana,
    c.officialName && `正式表記: ${c.officialName}`,
    c.careManagerName && `担当: ${c.careManagerName}`,
    c.notes,
  ].filter(Boolean).join(' / ')
  return `登録済み「${c.name}」${extra ? `(${extra})` : ''}と同じ方`
}

export function KaipokeRowCard({ planned: p, decision, careManagerNames, onChange }: Props) {
  const [editing, setEditing] = useState(false)
  const { row } = p
  const registered = p.category === 'update' || p.category === 'unchanged'
  const name = decision.name ?? row.name
  const kana = decision.kana ?? row.kana
  const label = visibleName(row.name)
  const showCheckbox = !p.needsChoice && (p.category !== 'unchanged' || Object.keys(p.write).length > 0)
  const choice = decision.choice?.type === 'same' ? decision.choice.id : (decision.choice?.type ?? 'skip')
  const adding = !p.target && (p.action === 'add' || (!p.needsChoice && !registered))

  const careManagerField = adding && (
    <label className="block text-sm">
      担当ケアマネ
      <select
        className="mt-1 block w-full rounded-md border border-input bg-background px-2 py-1.5 text-sm disabled:opacity-50"
        value={p.canSetCareManager ? (decision.careManagerName ?? '') : ''}
        disabled={!p.canSetCareManager}
        onChange={e => onChange({ careManagerName: e.target.value || undefined })}
      >
        <option value="">指定しない</option>
        {careManagerNames.map(n => <option key={n} value={n}>{n}</option>)}
      </select>
      {!p.canSetCareManager && (
        <span className="text-xs text-gray-500">同じ名前の方がいるため、取り込んだ後に編集画面で設定してください</span>
      )}
    </label>
  )

  return (
    <li className="rounded-md border p-3" aria-label={label}>
      <div className="flex items-start gap-3">
        <div className="w-5 pt-1">
          {showCheckbox && (
            <Checkbox
              aria-label={`${label}を取り込む`}
              checked={p.action !== 'none'}
              onCheckedChange={v => onChange({ selected: v === true })}
            />
          )}
        </div>
        <div className="min-w-0 flex-1 space-y-2">
          <div className="flex flex-wrap items-center gap-2">
            <span className="font-medium break-all">{label}</span>
            <span className="text-xs text-gray-500">{visibleName(row.kana)}</span>
            {row.state && <Badge variant="outline">{row.state}</Badge>}
            {p.category === 'review' && row.birth && <span className="text-xs text-gray-500">{row.birth}生</span>}
          </div>
          {p.needsChoice && p.reason && (
            <p className="flex items-center gap-1 text-sm text-amber-700">
              <AlertTriangle className="h-4 w-4 shrink-0" />{p.reason}
            </p>
          )}

          {p.needsChoice && (
            <>
              {(isUnreadable(row.name) || decision.name !== undefined) && (
                <label className="block text-sm">
                  正しい名前を入力
                  <Input value={name} onChange={e => onChange({ name: e.target.value })} />
                </label>
              )}
              <label className="block text-sm">
                フリガナ
                <Input value={kana} onChange={e => onChange({ kana: e.target.value })} />
              </label>
              <fieldset className="space-y-1 text-sm">
                <legend className="sr-only">{label}の取り込み方</legend>
                {[
                  ...p.candidates.map(c => ({ value: c.id, text: candidateLabel(c), disabled: p.unreadable })),
                  { value: 'new', text: '別の方として追加', disabled: p.unreadable },
                  { value: 'skip', text: '今回は取り込まない', disabled: false },
                ].map(o => (
                  <label key={o.value} className={`flex items-start gap-2 ${o.disabled ? 'text-gray-400' : ''}`}>
                    <input
                      type="radio"
                      className="mt-1"
                      name={`choice-${row.line}`}
                      checked={choice === o.value}
                      disabled={o.disabled}
                      onChange={() => onChange({
                        choice: o.value === 'new' ? { type: 'new' }
                          : o.value === 'skip' ? { type: 'skip' } : { type: 'same', id: o.value },
                      })}
                    />
                    {o.text}
                  </label>
                ))}
              </fieldset>
              {choice === 'new' && careManagerField}
            </>
          )}

          <ul className="text-sm text-gray-700">
            {describe(p).map(line => <li key={line}>{line}</li>)}
          </ul>

          {editing && !p.needsChoice && (
            <div className="grid gap-2 sm:grid-cols-2">
              <label className="block text-sm">
                {registered ? '正式表記' : '利用者名'}
                <Input
                  value={registered ? (decision.officialName ?? p.write.officialName ?? p.target?.officialName ?? p.candidates[0]?.officialName ?? '') : name}
                  onChange={e => onChange(registered ? { officialName: e.target.value } : { name: e.target.value })}
                />
              </label>
              <label className="block text-sm">
                フリガナ
                <Input value={kana} onChange={e => onChange({ kana: e.target.value })} />
              </label>
              {careManagerField}
              {registered && (
                <label className="flex items-center gap-2 text-sm sm:col-span-2">
                  <Checkbox
                    checked={decision.choice?.type === 'new'}
                    onCheckedChange={v => onChange({ choice: v === true ? { type: 'new' } : undefined })}
                  />
                  別の方として追加(同じ名前の別の人の場合)
                </label>
              )}
            </div>
          )}
        </div>
        {!p.needsChoice && (
          <Button variant="ghost" size="sm" aria-expanded={editing} onClick={() => setEditing(v => !v)}>
            <Pencil className="mr-1 h-3 w-3" />{editing ? '閉じる' : '直す'}
          </Button>
        )}
      </div>
    </li>
  )
}
