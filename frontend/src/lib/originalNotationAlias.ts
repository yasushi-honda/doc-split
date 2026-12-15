/**
 * CSV取込で名前を正規化(旧字体→新字体など)して保存するとき、元の表記を別表記(aliases)に保持する。
 *
 * かなめ様の相談⑤: 取込は名前を新字体に書き換えて保存し、元の表記(カイポケの旧字体)がどこにも残らず、
 * カイポケの表記と見比べると食い違って見えた。保存名は変えず(既存のID・書類・Drive出力に影響させない)、
 * 元の表記を別表記に足す。別表記は、書類のOCR照合で正式名が一致しなかったときの補助にだけ使われ、
 * 1人の利用者の候補は1件に集約されるため、足してもOCRの割り当てや確定は変わらない。
 *
 * - 空白の違いだけ(全角スペース→半角など)では追加しない。
 * - 既存の別表記は消さない(CSVに別表記の列がある場合は、従来どおり、その値に置き換えたうえで原表記を足す)。
 * - 戻り値 undefined は「別表記を変更しない」(従来の「空欄=変更しない」と同じ意味)。
 */
export interface MergeOriginalNotationAliasInput {
  /** CSVに書かれていた名前(正規化前) */
  rawName: string
  /** 保存する名前(正規化後) */
  normalizedName: string
  /** CSVの別表記の列を分解した値(列が空なら未指定) */
  csvAliases?: string[]
  /** 既存マスターの別表記(上書き取込のとき) */
  existingAliases?: string[]
}

const stripSpaces = (s: string): string => s.replace(/\s+/g, '')

// 画面側の正規化はNFKCを含むが、OCR照合側の名前の整え方にはNFKCが無い。NFKCで変わる表記(半角カナ・全角英数など)を
// 別表記に足すと、OCR照合で新たな一致(98点)が生まれ割り当てが変わりうるため、足さない(旧字体など変換表だけの差に限る)
const isSafeForOcrAlias = (raw: string): boolean => raw.normalize('NFKC') === raw

export function mergeOriginalNotationAlias(input: MergeOriginalNotationAliasInput): string[] | undefined {
  const raw = input.rawName.trim()
  const csv = input.csvAliases && input.csvAliases.length > 0 ? input.csvAliases : undefined
  const differs = raw !== '' && isSafeForOcrAlias(raw) && stripSpaces(raw) !== stripSpaces(input.normalizedName)
  if (!differs) return csv

  const base = csv ?? input.existingAliases ?? []
  return base.includes(raw) ? [...base] : [...base, raw]
}

/**
 * 元の表記を、既存の別表記にまだ足していないか(=取込で別表記が増える行か)。
 * 名前が既存と完全一致する行でも、これが true なら「変更なし」として飛ばさず、取込の対象に残す。
 * existingAliases は '|' 区切りの文字列(取込画面の既存データ側の形)。
 */
export function isOriginalNotationMissing(input: {
  rawName?: string
  normalizedName: string
  existingAliases?: string
}): boolean {
  const raw = (input.rawName ?? '').trim()
  if (raw === '' || !isSafeForOcrAlias(raw) || stripSpaces(raw) === stripSpaces(input.normalizedName)) return false
  const existing = (input.existingAliases ?? '')
    .split('|')
    .map(a => a.trim())
    .filter(a => a !== '')
  return !existing.includes(raw)
}
