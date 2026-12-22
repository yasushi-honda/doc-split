import { describe, it, expect } from 'vitest'
import {
  cleanOfficialName,
  deriveOfficialName,
  furiganaKey,
  resolveOfficialNameUpdate,
} from '../officialName'

describe('cleanOfficialName', () => {
  it('空白だけを整え、字は変えない', () => {
    expect(cleanOfficialName(' 髙橋　 澤子 ')).toBe('髙橋 澤子')
    expect(cleanOfficialName('ﾀｶﾊｼ')).toBe('ﾀｶﾊｼ')
  })
  it('空・null・undefinedは空文字', () => {
    expect(cleanOfficialName('')).toBe('')
    expect(cleanOfficialName('　')).toBe('')
    expect(cleanOfficialName(null)).toBe('')
    expect(cleanOfficialName(undefined)).toBe('')
  })
})

describe('deriveOfficialName', () => {
  it('正規化すると保存名になる旧字体は原表記を返す', () => {
    expect(deriveOfficialName('澤村　惠', '沢村 恵')).toBe('澤村 惠')
  })
  it('CJK互換漢字も原表記のまま返す', () => {
    expect(deriveOfficialName('\uFA19田', '神田')).toBe('\uFA19田')
  })
  it('保存名と同じ・空白だけの違いは返さない', () => {
    expect(deriveOfficialName('沢村恵', '沢村恵')).toBeUndefined()
    expect(deriveOfficialName('沢村　恵', '沢村 恵')).toBeUndefined()
  })
  it('正規化しても保存名と違う名前は返さない', () => {
    expect(deriveOfficialName('鈴木花子', '沢村恵')).toBeUndefined()
    expect(deriveOfficialName('', '沢村恵')).toBeUndefined()
    expect(deriveOfficialName(undefined, '沢村恵')).toBeUndefined()
  })
  it('置換文字・私用領域の外字を含む名前は返さない', () => {
    expect(deriveOfficialName('澤\uFFFD', '沢\uFFFD')).toBeUndefined()
    expect(deriveOfficialName('澤\uE000', '沢\uE000')).toBeUndefined()
  })
})

describe('furiganaKey', () => {
  it('半角カナ・ひらがな・空白の違いを吸収する', () => {
    expect(furiganaKey('ﾀｶﾊｼ ﾊﾅｺ')).toBe('タカハシハナコ')
    expect(furiganaKey('たかはし　はなこ')).toBe('タカハシハナコ')
    expect(furiganaKey(undefined)).toBe('')
  })
  it('文字列でない保存値(過去のデータ)は空扱いにする', () => {
    expect(furiganaKey(['ア'] as unknown as string)).toBe('')
    expect(furiganaKey(1 as unknown as string)).toBe('')
  })
})

describe('resolveOfficialNameUpdate', () => {
  const base = { previousName: '沢村恵', nameInput: '沢村恵', previousOfficial: '澤村惠', officialInput: '澤村惠' }

  it('欄を変えた: 名前と違う値はset(変換表にない字も可)', () => {
    expect(resolveOfficialNameUpdate({ ...base, officialInput: '𠮷村 恵' })).toEqual({ type: 'set', value: '𠮷村 恵' })
  })
  it('欄を変えた: 空・名前と同じはclear', () => {
    expect(resolveOfficialNameUpdate({ ...base, officialInput: '' })).toEqual({ type: 'clear' })
    expect(resolveOfficialNameUpdate({ ...base, officialInput: '沢村恵' })).toEqual({ type: 'clear' })
  })
  it('欄は未変更で名前が変わった: clear(新しい名前が旧字体でも)', () => {
    expect(resolveOfficialNameUpdate({ ...base, nameInput: '鈴木花子' })).toEqual({ type: 'clear' })
    expect(resolveOfficialNameUpdate({ ...base, nameInput: '齋藤恵' })).toEqual({ type: 'clear' })
  })
  it('欄は未変更で名前を旧字体で入力し直した: set', () => {
    expect(
      resolveOfficialNameUpdate({ ...base, previousOfficial: '', officialInput: '', nameInput: '澤村惠' })
    ).toEqual({ type: 'set', value: '澤村惠' })
  })
  it('何も変えていなければkeep。未正規化の保存名でも消えない', () => {
    expect(resolveOfficialNameUpdate(base)).toEqual({ type: 'keep' })
    expect(
      resolveOfficialNameUpdate({ ...base, previousName: 'ﾀﾅｶ', nameInput: 'ﾀﾅｶ', previousOfficial: '田中', officialInput: '田中' })
    ).toEqual({ type: 'keep' })
    expect(
      resolveOfficialNameUpdate({ previousName: '澤村惠', nameInput: '澤村惠', previousOfficial: undefined, officialInput: '' })
    ).toEqual({ type: 'keep' })
  })
  it('元から空でclearになる場合はkeep(削除を送らない)', () => {
    expect(
      resolveOfficialNameUpdate({ previousName: '沢村恵', nameInput: '鈴木花子', previousOfficial: undefined, officialInput: '' })
    ).toEqual({ type: 'keep' })
  })
})
