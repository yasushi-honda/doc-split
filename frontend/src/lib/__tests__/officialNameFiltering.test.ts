import { describe, it, expect } from 'vitest'
import { filterGroupsByName } from '@/lib/filterGroupsByName'
import { masterCandidateFilter } from '@/lib/masterCandidateFilter'
import { buildOfficialNameResolver } from '@shared/customerOfficialName'
import type { DocumentGroup } from '@/hooks/useDocumentGroups'

const resolve = buildOfficialNameResolver([{ id: 'a', name: '沢村恵', officialName: '澤村惠' }, { id: 'b', name: '田中太郎', officialName: '別表記太郎' }])
const officialNameOf = (g: DocumentGroup) => resolve(undefined, g.displayName)
const groups = [{ id: 'g1', displayName: '沢村恵' }, { id: 'g2', displayName: '田中太郎' }] as unknown as DocumentGroup[]

describe('filterGroupsByName + 正式表記', () => {
  it.each(['澤村', '沢村', '惠'])('%sで沢村恵のグループが残る', (text) => {
    expect(filterGroupsByName(groups, text, officialNameOf).map((g) => g.id)).toEqual(['g1'])
  })

  // 変換表にある旧字(澤→沢)はresolver無しでも当たる。変換表で寄らない表記で確かめる
  it('変換表で寄らない正式表記は、resolverを渡したときだけ当たる', () => {
    expect(filterGroupsByName(groups, '別表記', officialNameOf).map((g) => g.id)).toEqual(['g2'])
    expect(filterGroupsByName(groups, '別表記')).toEqual([])
  })
})

describe('masterCandidateFilter + keywords', () => {
  it('keywordsの一致でも候補に残り、値の一致と同じ順位付けになる', () => {
    expect(masterCandidateFilter('澤村惠', '沢村', ['沢村恵'])).toBeGreaterThan(0)
    expect(masterCandidateFilter('澤村惠', '沢村', ['沢村恵'])).toBe(masterCandidateFilter('沢村恵', '沢村'))
  })

  it('どれにも含まれなければ0', () => {
    expect(masterCandidateFilter('澤村惠', '田中', ['沢村恵'])).toBe(0)
  })
})
