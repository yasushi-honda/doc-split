import { expect } from 'chai';
import { buildQueryAliases } from '../src/search/officialNameQuery';
import { normalizeForMatch } from '../src/utils/tokenizer';

describe('buildQueryAliases', () => {
  const masters = [{ name: '沢村恵', officialName: '澤村 惠' }];
  const aliasOf = (word: string) => buildQueryAliases([normalizeForMatch(word)], masters)[0]!;

  it('正式表記にだけ含まれる語は、保存名へ読み替える', () => {
    expect([...aliasOf('澤村').nameKeys]).to.deep.equal(['沢村恵']);
    expect(aliasOf('澤村').lookupTokens).to.include('沢村');
  });

  it('空白を挟まない氏名全体、1文字の語でも読み替える', () => {
    expect(aliasOf('澤村惠').nameKeys.size).to.equal(1);
    expect(aliasOf('惠').nameKeys.size).to.equal(1);
  });

  it('保存名にも含まれる語は読み替えない(新字体の検索は今と同じ)', () => {
    expect(aliasOf('村').nameKeys.size).to.equal(0);
    expect(aliasOf('村').lookupTokens).to.deep.equal([]);
  });

  it('姓と名が1文字ずつの空白区切りでも、索引にある2文字断片を引く', () => {
    const [alias] = buildQueryAliases([normalizeForMatch('林惠')], [{ name: '林 恵', officialName: '林 惠' }]);

    expect(alias!.lookupTokens).to.include('林恵');
  });

  it('どちらにも含まれない語は読み替えない', () => {
    expect(aliasOf('田中').nameKeys.size).to.equal(0);
  });
});
