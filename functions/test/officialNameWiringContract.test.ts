/**
 * 正式表記(ADR-0034)の配線の契約テスト。OCRと分割はハンドラを通すテストが無いため、
 * 生成箇所が解決結果を渡していることをソースで固定する(解決そのものは各テストで確認)。
 */
import { expect } from 'chai';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { extractCustomerCandidates } from '../src/utils/extractors';

const source = (file: string): string => fs.readFileSync(path.join(__dirname, '../src', file), 'utf8');

describe('正式表記の配線(ADR-0034)', () => {
  it('OCRは解決関数を確定トランザクションに渡し、ファイル名に使う', () => {
    const src = source('ocr/ocrProcessor.ts');
    expect(src).to.include('resolveOfficialName: buildOfficialNameResolver(customers)');
    expect(src).to.match(/input\.resolveOfficialName\?\.\(fields\.customerId, fields\.customerName, fields\.customerConfirmed\)/);
  });

  it('分割は利用者IDと確定状態で解決してファイル名に使う', () => {
    const src = source('pdf/pdfOperations.ts');
    expect(src).to.include('await loadOfficialNameResolver(db)');
    expect(src).to.include('resolveOfficialName(customerId, customerName, segment.customerConfirmed ?? false)');
    expect(src).to.include('customerName: officialName ?? customerName');
  });

  it('正式表記の有無でOCRの利用者の割り当ては変わらない', () => {
    const base = [{ id: 'a', name: '沢村恵', furigana: 'サワムラメグミ' }];
    const text = '利用者 澤村惠 様 サービス提供票';

    expect(extractCustomerCandidates(text, [{ ...base[0]!, officialName: '澤村惠' }])).to.deep.equal(
      extractCustomerCandidates(text, base)
    );
  });
});
