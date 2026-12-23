/**
 * カイポケ取込の分類と書込み内容(純粋関数、ADR-0035)。
 * 迷う行は既定で取り込まない。登録済みの方の名前・メモ・担当・契約状態は変えない。
 */
import type { CustomerMaster } from '@shared/types'
import type { KaipokeRow } from './kaipokeCsv'
import { cleanOfficialName, furiganaKey } from './officialName'
import { mergeOriginalNotationAlias } from './originalNotationAlias'
import { normalizeName } from './textNormalizer'

export type Category = 'review' | 'new' | 'update' | 'stoppedNew' | 'unchanged'

/** 利用者が画面で行った指定。未指定は区分ごとの既定 */
export interface RowDecision {
  selected?: boolean
  /** 要確認の選択。'new' は別の方として追加、それ以外は同じ方の利用者ID */
  choice?: { type: 'new' } | { type: 'same'; id: string } | { type: 'skip' }
  name?: string
  kana?: string
  officialName?: string
  careManagerName?: string
}

export interface CustomerWrite {
  name?: string
  furigana?: string
  officialName?: string
  aliases?: string[]
  kaipokeNames?: string[]
  careManagerName?: string
  isDuplicate?: boolean
}

export interface PlannedRow {
  row: KaipokeRow
  /** 画面のどの札に出すか。CSVの内容だけで決まり、直しても動かない */
  category: Category
  /** 要確認の理由 */
  reason?: string
  /** 「同じ方」の候補 */
  candidates: CustomerMaster[]
  /** 今の指定で取り込むと起きること */
  action: 'add' | 'update' | 'none'
  target?: CustomerMaster
  write: CustomerWrite
  /** 選択を求める行(要確認と、直した結果ほかの方と重なった行) */
  needsChoice: boolean
  /** 名前かカナが読めず、直すまで取り込めない */
  unreadable: boolean
  /** 担当ケアマネを指定できるか(同じ名前の方がいないときだけ) */
  canSetCareManager: boolean
}

const STATES = new Set(['利用中', '一時停止', '利用停止'])
// 置換文字・外字(私用領域)・「?」「"」。元の字が分からないので、直すまで取り込まない
const UNREADABLE = /[\uFFFD\uE000-\uF8FF\u{F0000}-\u{10FFFD}?？"]/u

/** 読めない字は「□」にして見せる(空白に見えて気づけないため) */
export const visibleName = (name: string): string =>
  name.replace(/[\uFFFD\uE000-\uF8FF\u{F0000}-\u{10FFFD}]/gu, '□')

const stripSpaces = (s: string): string => s.replace(/\s+/g, '')
export const nameKey = (s: string | undefined): string => stripSpaces(normalizeName(s ?? ''))
export const isUnreadable = (...values: string[]): boolean => values.some(v => UNREADABLE.test(v))

/** 名前の別の書き方(旧字体など)なら返す。空白だけの違いは返さない */
function deriveNotation(raw: string, storedName: string): string | undefined {
  const cleaned = cleanOfficialName(raw)
  if (!cleaned || isUnreadable(cleaned) || nameKey(cleaned) !== nameKey(storedName)) return undefined
  return stripSpaces(cleaned) === stripSpaces(storedName) ? undefined : cleaned
}

interface Index {
  byName: Map<string, CustomerMaster[]>
  byKaipokeName: Map<string, CustomerMaster[]>
  byReading: Map<string, CustomerMaster[]>
}

function push(map: Map<string, CustomerMaster[]>, key: string, customer: CustomerMaster): void {
  if (!key) return
  const list = map.get(key) ?? []
  if (!list.includes(customer)) map.set(key, [...list, customer])
}

function buildIndex(customers: CustomerMaster[]): Index {
  const index: Index = { byName: new Map(), byKaipokeName: new Map(), byReading: new Map() }
  for (const c of customers) {
    push(index.byName, nameKey(c.name), c)
    push(index.byName, nameKey(c.officialName), c)
    for (const k of Array.isArray(c.kaipokeNames) ? c.kaipokeNames : []) push(index.byKaipokeName, nameKey(k), c)
    push(index.byReading, furiganaKey(c.furigana), c)
  }
  return index
}

interface Classification {
  category: Category
  reason?: string
  candidates: CustomerMaster[]
  target?: CustomerMaster
}

function classify(
  row: { name: string; kana: string; state: string },
  index: Index,
  sameNameInCsv: boolean
): Classification {
  const key = nameKey(row.name)
  const reading = furiganaKey(row.kana)
  const conflicts = (c: CustomerMaster) => {
    const other = furiganaKey(c.furigana)
    return reading !== '' && other !== '' && reading !== other
  }
  const review = (reason: string, candidates: CustomerMaster[]): Classification =>
    ({ category: 'review', reason, candidates })

  // 前回この名前で同じ方と確認した(読めない字のままでも、もう一度は聞かない)
  const known = index.byKaipokeName.get(key) ?? []
  if (known.length === 1 && !sameNameInCsv && !conflicts(known[0]!)) {
    return { category: 'unchanged', candidates: known, target: known[0] }
  }

  const matches = index.byName.get(key) ?? []
  const sameReading = reading ? index.byReading.get(reading) ?? [] : []
  const byMatch = matches.length === 0 || matches.every(conflicts) ? [...matches, ...sameReading] : matches
  // 前回確認した方は、読みが変わっていても候補から落とさない
  const candidates = [...new Set([...byMatch, ...known])]

  if (isUnreadable(row.name, row.kana)) return review('文字が正しく読めません', candidates)
  if (known.length > 0) return review('前回確認した方とフリガナなどが違います', candidates)
  if (!STATES.has(row.state)) return review('利用者状態が読み取れません', candidates)
  if (sameNameInCsv) return review('ファイルの中に同じ名前の行が複数あります', candidates)
  if (matches.length > 1) return review('同じ名前の方が複数登録されています', candidates)

  const target = matches[0]
  if (target) {
    if (conflicts(target)) return review('登録済みの方とフリガナが違います', candidates)
    if (!reading || !furiganaKey(target.furigana)) return review('フリガナがないため同じ方か確認できません', matches)
    const notation = deriveNotation(row.name, target.name)
    if (notation && target.officialName && stripSpaces(notation) !== stripSpaces(target.officialName)) {
      return review(`登録済みの正式表記「${target.officialName}」と違います`, matches)
    }
    return { category: 'update', candidates: matches, target }
  }
  if (candidates.length > 0) return review('同じ方かもしれません', candidates)
  return { category: row.state === '利用停止' ? 'stoppedNew' : 'new', candidates: [] }
}

/** 登録済みの方へ、確認なしで書いてよい値と、画面で直した値 */
function updateWrite(row: KaipokeRow, target: CustomerMaster, decision: RowDecision): CustomerWrite {
  const write: CustomerWrite = {}
  const official = decision.officialName !== undefined
    ? cleanOfficialName(decision.officialName) || undefined
    : deriveNotation(row.name, target.name)
  if (official && !isUnreadable(official) && official !== target.officialName) write.officialName = official
  const kana = normalizeName(decision.kana ?? row.kana)
  if (kana && !isUnreadable(kana) && kana !== target.furigana && (decision.kana !== undefined || !target.furigana)) write.furigana = kana
  if (nameKey(row.name) === nameKey(target.name)) {
    const existing = Array.isArray(target.aliases) ? target.aliases : []
    const merged = mergeOriginalNotationAlias({
      rawName: cleanOfficialName(row.name),
      normalizedName: target.name,
      existingAliases: existing,
    })
    // 空白の違いだけの別表記は増やさない
    const added = merged?.[merged.length - 1]
    if (merged && merged.length > existing.length && !existing.some(a => stripSpaces(a) === stripSpaces(added!))) {
      write.aliases = merged
    }
  }
  return write
}

/** 要確認で「同じ方」を選んだとき。OCRの候補を増やさないため別表記には足さない */
function sameWrite(row: KaipokeRow, target: CustomerMaster, decision: RowDecision): CustomerWrite {
  const write: CustomerWrite = {}
  const name = cleanOfficialName(decision.officialName ?? decision.name ?? row.name)
  if (!isUnreadable(name) && stripSpaces(name) !== stripSpaces(target.name) && name !== target.officialName) {
    write.officialName = name
  }
  const kana = normalizeName(decision.kana ?? row.kana)
  if (kana && !isUnreadable(kana) && kana !== target.furigana && (decision.kana !== undefined || !target.furigana)) {
    write.furigana = kana
  }
  const original = cleanOfficialName(row.name)
  const existing = Array.isArray(target.kaipokeNames) ? target.kaipokeNames : []
  if (nameKey(original) !== nameKey(target.name) && !existing.includes(original)) {
    write.kaipokeNames = [...existing, original]
  }
  return write
}

function addWrite(row: KaipokeRow, decision: RowDecision): CustomerWrite {
  const typed = cleanOfficialName(decision.name ?? row.name)
  const name = normalizeName(typed)
  const write: CustomerWrite = { name, furigana: normalizeName(decision.kana ?? row.kana) }
  const official = cleanOfficialName(decision.officialName) || deriveNotation(typed, name)
  if (official && !isUnreadable(official) && stripSpaces(official) !== stripSpaces(name)) write.officialName = official
  const aliases = mergeOriginalNotationAlias({ rawName: typed, normalizedName: name })
  if (aliases) write.aliases = aliases
  if (nameKey(row.name) !== nameKey(name)) write.kaipokeNames = [cleanOfficialName(row.name)]
  if (decision.careManagerName) write.careManagerName = decision.careManagerName
  return write
}

export function planKaipokeImport(
  rows: KaipokeRow[],
  customers: CustomerMaster[],
  decisions: ReadonlyMap<number, RowDecision>
): PlannedRow[] {
  const index = buildIndex(customers)
  const csvNames = new Map<string, number>()
  for (const row of rows) csvNames.set(nameKey(row.name), (csvNames.get(nameKey(row.name)) ?? 0) + 1)

  // 直した後の名前で数える(直した結果、ファイル内の別の行と同じ名前になる場合)
  const editedNames = new Map<string, number>()
  for (const row of rows) {
    const key = nameKey(decisions.get(row.line)?.name ?? row.name)
    editedNames.set(key, (editedNames.get(key) ?? 0) + 1)
  }

  const planned: PlannedRow[] = rows.map(row => {
    const decision = decisions.get(row.line) ?? {}
    const sameNameInCsv = (csvNames.get(nameKey(row.name)) ?? 0) > 1
    const initial = classify(row, index, sameNameInCsv)
    const registered = initial.category === 'update' || initial.category === 'unchanged'

    // 新しい利用者の名前・カナを直した場合は、直した値で分け直す
    const effectiveName = decision.name ?? row.name
    const now = registered
      ? initial
      : classify(
          { ...row, name: effectiveName, kana: decision.kana ?? row.kana },
          index,
          (editedNames.get(nameKey(effectiveName)) ?? 0) > 1
        )
    const candidates = [...new Set([...initial.candidates, ...now.candidates])]
    const unreadable = !registered
      && (nameKey(effectiveName) === '' || isUnreadable(effectiveName, decision.kana ?? row.kana))
    const needsChoice = !registered
      && (initial.category === 'review' || now.category === 'review' || now.category === 'update' || now.category === 'unchanged')

    let action: PlannedRow['action'] = 'none'
    let target: CustomerMaster | undefined
    let write: CustomerWrite = {}
    const choice = registered || needsChoice ? decision.choice : undefined
    // 登録済みの行は、チェックを外すか「取り込まない」を選べば何もしない
    const optedOut = registered && (decision.selected === false || choice?.type === 'skip')
    if (choice?.type === 'new' && !unreadable) {
      action = 'add'
      write = addWrite(row, decision)
    } else if (registered) {
      target = initial.target!
      write = updateWrite(row, target, decision)
      if (Object.keys(write).length > 0) action = 'update'
    } else if (needsChoice) {
      if (choice?.type === 'same' && !unreadable) {
        target = candidates.find(c => c.id === choice.id)
        if (target) {
          write = sameWrite(row, target, decision)
          if (Object.keys(write).length > 0) action = 'update'
        }
      }
    } else if (!unreadable && (decision.selected ?? now.category === 'new')) {
      action = 'add'
      write = addWrite(row, decision)
    }

    if (optedOut) action = 'none'

    // 書く値がない登録済みの行は「変更なし」
    const category = initial.category === 'update' && Object.keys(updateWrite(row, initial.target!, {})).length === 0
      ? 'unchanged'
      : initial.category
    return {
      row, category, reason: now.reason ?? initial.reason, candidates, action, target, write,
      needsChoice, unreadable, canSetCareManager: false,
    }
  })

  // 同じ登録先を複数の行が更新する場合は、どれも取り込まない
  const targetCounts = new Map<string, number>()
  for (const p of planned) {
    if (p.action === 'update') targetCounts.set(p.target!.id, (targetCounts.get(p.target!.id) ?? 0) + 1)
  }
  const addCounts = new Map<string, number>()
  for (const p of planned) {
    if (p.action === 'add') addCounts.set(nameKey(p.write.name), (addCounts.get(nameKey(p.write.name)) ?? 0) + 1)
  }

  const savedNames = new Set(customers.map(c => nameKey(c.name)))
  return planned.map(p => {
    if (p.action === 'update' && (targetCounts.get(p.target!.id) ?? 0) > 1) {
      return { ...p, action: 'none', reason: '同じ登録先を複数の行で選んでいます', needsChoice: true }
    }
    const decision = decisions.get(p.row.line)
    const key = nameKey(p.action === 'add' ? p.write.name : decision?.name ?? p.row.name)
    // 同姓同名の印と担当の可否は、保存されている名前だけで判定する(正式表記の一致は含めない)
    const registeredSameName = savedNames.has(key)
    const addedSameName = (addCounts.get(key) ?? 0) > (p.action === 'add' ? 1 : 0)
    const canSetCareManager = !p.target && !registeredSameName && !addedSameName
    if (p.action !== 'add') return { ...p, canSetCareManager }
    const write: CustomerWrite = { ...p.write, isDuplicate: registeredSameName || addedSameName }
    if (!canSetCareManager) delete write.careManagerName
    return { ...p, write, canSetCareManager }
  })
}
