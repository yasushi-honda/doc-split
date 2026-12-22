/**
 * 利用者名の正式表記(officialName)の値の決め方(ADR-0034)。
 * 表示用の別の欄で、照合・同姓同名判定には使わない。
 */
import { normalizeName } from './textNormalizer'

// 置換文字と私用領域(外字)。字形を表示できないため自動では収集せず、手入力の対象にする
const UNREADABLE = /[\uFFFD\uE000-\uF8FF\u{F0000}-\u{10FFFD}]/u

const stripSpaces = (s: string): string => s.replace(/\s+/g, '')

/** 空白の整理だけ。新字体化もNFKCもしない */
export function cleanOfficialName(raw: string | null | undefined): string {
  return (raw ?? '').replace(/\s+/g, ' ').trim()
}

/** 原表記が保存名の別の表記(旧字体など)なら返す。undefined は「変更しない」 */
export function deriveOfficialName(raw: string | null | undefined, storedName: string): string | undefined {
  const cleaned = cleanOfficialName(raw)
  if (!cleaned || UNREADABLE.test(cleaned)) return undefined
  if (normalizeName(cleaned) !== storedName) return undefined
  return stripSpaces(cleaned) === stripSpaces(storedName) ? undefined : cleaned
}

/** 読みの比較用。半角カナ・ひらがな・空白の違いを吸収する */
export function furiganaKey(value: string | null | undefined): string {
  // 過去のデータには文字列でない値がありうる。1件でも例外になると取込全体が止まる
  return stripSpaces((typeof value === 'string' ? value : '').normalize('NFKC')).replace(/[\u3041-\u3096]/g, (c) =>
    String.fromCharCode(c.charCodeAt(0) + 0x60)
  )
}

export type OfficialNameUpdate = { type: 'keep' } | { type: 'set'; value: string } | { type: 'clear' }

/** 編集画面の保存で、正式表記をどうするか */
export function resolveOfficialNameUpdate(input: {
  previousName: string
  nameInput: string
  previousOfficial: string | undefined
  officialInput: string
}): OfficialNameUpdate {
  const previous = cleanOfficialName(input.previousOfficial)
  const official = cleanOfficialName(input.officialInput)
  const savedName = normalizeName(input.nameInput)
  const clear: OfficialNameUpdate = previous ? { type: 'clear' } : { type: 'keep' }

  if (official !== previous) {
    return official && stripSpaces(official) !== stripSpaces(savedName) ? { type: 'set', value: official } : clear
  }
  if (savedName !== normalizeName(input.previousName)) return clear
  const retyped = input.nameInput !== input.previousName ? deriveOfficialName(input.nameInput, savedName) : undefined
  return retyped && retyped !== previous ? { type: 'set', value: retyped } : { type: 'keep' }
}
