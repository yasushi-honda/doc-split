import { expect } from 'chai';
import { buildQueryAliases } from '../src/search/officialNameQuery';
import { normalizeForMatch } from '../src/utils/tokenizer';

describe('buildQueryAliases', () => {
  const masters = [
    { id: 'a', name: '沢村恵', officialName: '澤村 惠' },
    { id: 't1', name: '高橋一郎', officialName: '髙橋一郎' },
    { id: 't2', name: '高橋一郎' },
  ];
  const aliasOf = (word: string) => buildQueryAliases([normalizeForMatch(word)], masters)[0]!;

  it('正式表記にだけ含まれる語は、本人の書類に一致し、候補を保存名で引く', () => {
    expect(aliasOf('澤村').matches('a', '沢村恵')).to.equal(true);
    expect(aliasOf('澤村').lookupTokens).to.include('沢村');
  });

  it('空白を挟まない氏名全体、1文字の語でも読み替える', () => {
    expect(aliasOf('澤村惠').matches('a', '沢村恵')).to.equal(true);
    expect(aliasOf('惠').matches('a', '沢村恵')).to.equal(true);
  });

  it('同姓同名は、書類の利用者IDが正式表記を持つ方だけ', () => {
    expect(aliasOf('髙橋').matches('t1', '高橋一郎')).to.equal(true);
    expect(aliasOf('髙橋').matches('t2', '高橋一郎')).to.equal(false);
    expect(aliasOf('髙橋').matches(undefined, '高橋一郎')).to.equal(false);
  });

  it('IDの無い書類は、同名が1人のときだけ', () => {
    expect(aliasOf('澤村').matches(undefined, '沢村恵')).to.equal(true);
  });

  it('保存名にも含まれる語は読み替えない(新字体の検索は今と同じ)', () => {
    expect(aliasOf('村').matches('a', '沢村恵')).to.equal(false);
    expect(aliasOf('村').lookupTokens).to.deep.equal([]);
  });

  it('姓と名が1文字ずつの空白区切りでも、索引にある2文字断片を引く', () => {
    const [alias] = buildQueryAliases([normalizeForMatch('林惠')], [{ id: 'h', name: '林 恵', officialName: '林 惠' }]);

    expect(alias!.lookupTokens).to.include('林恵');
  });

  it('どちらにも含まれない語は読み替えない', () => {
    expect(aliasOf('田中').matches('a', '沢村恵')).to.equal(false);
  });
});
