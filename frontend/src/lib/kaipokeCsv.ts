/**
 * カイポケから出力した利用者CSVの読み取り(ADR-0035)。
 * 使うのは名前・カナ・状態と、同名を見分けるための生年月日だけ。備考・住所・口座などは読み捨てる。
 */
import { parseCSVRecords } from './csvParser'

const COLUMNS = { name: '利用者名', kana: '利用者カナ', state: '利用者状態' } as const
const BIRTH_COLUMN = '利用者生年月日'

export interface KaipokeRow {
  /** 表の何行目か(見出しを1行目とする) */
  line: number
  name: string
  kana: string
  state: string
  birth: string
}

export type KaipokeParseResult =
  | { ok: true; rows: KaipokeRow[]; badLines: number[]; namelessCount: number }
  | { ok: false; error: string }

export function isKaipokeHeader(headers: string[]): boolean {
  const names = headers.map(h => h.trim())
  return names.includes(COLUMNS.name) && names.includes(COLUMNS.kana)
}

export function parseKaipokeCsv(content: string): KaipokeParseResult {
  const [header, ...records] = parseCSVRecords(content)
  const headers = (header ?? []).map(h => h.trim())
  const missing = Object.values(COLUMNS).filter(c => headers.filter(h => h === c).length !== 1)
  if (missing.length > 0) {
    return { ok: false, error: `カイポケから出力したCSVではないようです(項目「${missing.join('」「')}」が見つかりません)` }
  }

  const rows: KaipokeRow[] = []
  const badLines: number[] = []
  let namelessCount = 0
  records.forEach((values, index) => {
    if (values.every(v => v.trim() === '')) return
    const line = index + 2
    // 行末の余分な空欄は許す。それ以外の過不足は列がずれているので読まない
    const extra = values.slice(headers.length)
    if (values.length < headers.length || extra.some(v => v.trim() !== '')) {
      badLines.push(line)
      return
    }
    const get = (column: string) => values[headers.indexOf(column)]?.trim() ?? ''
    const name = get(COLUMNS.name)
    if (!name) {
      namelessCount++
      return
    }
    rows.push({ line, name, kana: get(COLUMNS.kana), state: get(COLUMNS.state), birth: get(BIRTH_COLUMN) })
  })

  if (rows.length === 0 && badLines.length > 0) {
    return { ok: false, error: 'CSVの形式が想定と違います(列の数が合いません)。カイポケから出力したままのファイルを選んでください' }
  }
  if (rows.length === 0) return { ok: false, error: 'CSVに利用者の行がありません' }
  return { ok: true, rows, badLines, namelessCount }
}
