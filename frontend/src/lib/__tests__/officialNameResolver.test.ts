import { describe, it, expect } from 'vitest'
import { buildOfficialNameResolver } from '@shared/customerOfficialName'

const masters = [
  { id: 'a', name: '沢村恵', officialName: '澤村惠' },
  { id: 'b', name: '田中太郎' },
  { id: 'c1', name: '高橋一郎', officialName: '髙橋一郎' },
  { id: 'c2', name: '高橋 一郎' },
]

describe('buildOfficialNameResolver', () => {
  const resolve = buildOfficialNameResolver(masters)

  it('customerIdのマスターと名前が一致すれば正式表記を返す(空白の違いは無視)', () => {
    expect(resolve('a', '沢村恵')).toBe('澤村惠')
    expect(resolve('a', '沢村 恵')).toBe('澤村惠')
  })

  it('customerIdと名前が食い違う場合は返さない', () => {
    expect(resolve('a', '田中太郎')).toBeUndefined()
  })

  it('IDがあってマスターが無い場合は、同名が1人でも返さない', () => {
    expect(resolve('deleted', '沢村恵')).toBeUndefined()
  })

  it.each([undefined, null, ''])('IDが%sなら、同名が1人のときだけ返す', (id) => {
    expect(resolve(id, '沢村恵')).toBe('澤村惠')
    expect(resolve(id, '高橋一郎')).toBeUndefined()
  })

  it('同名がいてもIDがあれば本人の正式表記を返し、別人の分は返さない', () => {
    expect(resolve('c1', '高橋一郎')).toBe('髙橋一郎')
    expect(resolve('c2', '高橋一郎')).toBeUndefined()
  })

  it('未確定の同姓同名は、IDがあっても返さない(同名が1人なら返す)', () => {
    expect(resolve('c1', '高橋一郎', false)).toBeUndefined()
    expect(resolve('c1', '高橋一郎', true)).toBe('髙橋一郎')
    expect(resolve('a', '沢村恵', false)).toBe('澤村惠')
  })

  it('正式表記が未設定・空なら返さない', () => {
    expect(resolve('b', '田中太郎')).toBeUndefined()
    expect(buildOfficialNameResolver([{ id: 'x', name: '山田', officialName: '' }])('x', '山田')).toBeUndefined()
  })

  it.each([undefined, null, '', '  '])('名前が%sなら返さない', (name) => {
    expect(resolve('a', name)).toBeUndefined()
  })

  it('nameが欠損・非文字列のマスターがあっても落ちない', () => {
    const r = buildOfficialNameResolver([{ id: 'x' }, { id: 'y', name: 1 }, ...masters])
    expect(r(undefined, '沢村恵')).toBe('澤村惠')
    expect(r('x', '沢村恵')).toBeUndefined()
  })
})
