/**
 * originalNotationAlias テスト
 *
 * かなめ様の相談⑤: CSV取込は名前を新字体へ書き換えて保存し、元の表記(旧字体)が残らなかった。
 * 元の表記を別表記(aliases)に保持する。既存の別表記は消さない。
 */

import { describe, it, expect } from 'vitest'
import { mergeOriginalNotationAlias, isOriginalNotationMissing } from '../originalNotationAlias'

describe('mergeOriginalNotationAlias', () => {
  it('旧字体の名前は、新字体で保存される代わりに、元の表記が別表記に追加される', () => {
    expect(mergeOriginalNotationAlias({ rawName: '澤村惠', normalizedName: '沢村恵' })).toEqual(['澤村惠'])
  })

  it('書き換わらない名前は、別表記を追加しない(undefined=変更しない)', () => {
    expect(mergeOriginalNotationAlias({ rawName: '山田太郎', normalizedName: '山田太郎' })).toBeUndefined()
  })

  it('空白の違いだけ(全角スペース→半角スペース等)では追加しない', () => {
    expect(mergeOriginalNotationAlias({ rawName: '山田　太郎', normalizedName: '山田 太郎' })).toBeUndefined()
  })

  it('前後の空白は無視して比べ、別表記は前後の空白を除いて保存する', () => {
    expect(mergeOriginalNotationAlias({ rawName: ' 澤村惠 ', normalizedName: '沢村恵' })).toEqual(['澤村惠'])
  })

  it('CSVの別表記がある場合は、それに原表記を足す(重複は除く)', () => {
    expect(
      mergeOriginalNotationAlias({ rawName: '澤村惠', normalizedName: '沢村恵', csvAliases: ['さわむら', '澤村惠'] })
    ).toEqual(['さわむら', '澤村惠'])
  })

  it('既存の別表記は消さず、原表記を足す(上書き取込でも別表記が失われない)', () => {
    expect(
      mergeOriginalNotationAlias({ rawName: '澤村惠', normalizedName: '沢村恵', existingAliases: ['旧姓A'] })
    ).toEqual(['旧姓A', '澤村惠'])
  })

  it('原表記がすでに別表記にあれば、そのまま(追加しない)', () => {
    expect(
      mergeOriginalNotationAlias({ rawName: '澤村惠', normalizedName: '沢村恵', existingAliases: ['澤村惠'] })
    ).toEqual(['澤村惠'])
  })

  it('原表記が書き換わらず、CSVの別表記だけがある場合は、CSVの別表記のみ(既存とは合算しない)', () => {
    expect(
      mergeOriginalNotationAlias({ rawName: '山田太郎', normalizedName: '山田太郎', csvAliases: ['やまだ'], existingAliases: ['旧姓A'] })
    ).toEqual(['やまだ'])
  })

  it('CSVの別表記も既存の別表記もなく、原表記も書き換わらないなら undefined', () => {
    expect(mergeOriginalNotationAlias({ rawName: '山田太郎', normalizedName: '山田太郎', csvAliases: [], existingAliases: [] })).toBeUndefined()
  })

  it('空の原表記は追加しない', () => {
    expect(mergeOriginalNotationAlias({ rawName: '   ', normalizedName: '' })).toBeUndefined()
  })
})

describe('isOriginalNotationMissing', () => {
  it('元の表記が別表記に無ければ true', () => {
    expect(isOriginalNotationMissing({ rawName: '澤村惠', normalizedName: '沢村恵', existingAliases: '' })).toBe(true)
  })
  it('既に別表記にあれば false(空白ゆれ含む)', () => {
    expect(isOriginalNotationMissing({ rawName: '澤村惠', normalizedName: '沢村恵', existingAliases: '旧姓|澤村惠' })).toBe(false)
    expect(isOriginalNotationMissing({ rawName: '澤村惠', normalizedName: '沢村恵', existingAliases: ' 澤村惠 ' })).toBe(false)
  })
  it('名前が同じ(空白の違いだけ)・原表記なしは false', () => {
    expect(isOriginalNotationMissing({ rawName: '山田 太郎', normalizedName: '山田太郎' })).toBe(false)
    expect(isOriginalNotationMissing({ normalizedName: '山田太郎' })).toBe(false)
    expect(isOriginalNotationMissing({ rawName: '  ', normalizedName: '山田太郎' })).toBe(false)
  })
})

describe('OCR照合を変えない範囲だけ別表記に足す(NFKCで変わる表記は足さない)', () => {
  it('半角カナの原表記は別表記に足さない', () => {
    expect(mergeOriginalNotationAlias({ rawName: 'ﾔﾏﾀﾞ ﾊﾅ', normalizedName: 'ヤマダ ハナ' })).toBeUndefined()
    expect(isOriginalNotationMissing({ rawName: 'ﾔﾏﾀﾞ ﾊﾅ', normalizedName: 'ヤマダ ハナ', existingAliases: '' })).toBe(false)
  })
  it('旧字体(NFKCで変わらない)は足す', () => {
    expect(mergeOriginalNotationAlias({ rawName: '澤村惠', normalizedName: '沢村恵' })).toEqual(['澤村惠'])
  })
})
