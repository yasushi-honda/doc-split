/**
 * PDFページOCRループの早期所有権チェック配線契約テスト (Issue #626、ADR-0033で構造更新)
 *
 * supersededされたOCR runが、残りページのOCR呼出しを消費し切ってから最終transactionで初めて
 * 破棄される無駄を防ぐため、PDFページOCRループの各イテレーション開始時(OCR呼出し前)に
 * 所有権チェックを挟んでいる。
 *
 * ADR-0033でページループを ocrProcessor.ts の processDocument から ocrPageLoop.ts に切り出した:
 *  - ループ(ocrPageLoop.ts): 各ページで `await deps.assertStillOwned(` を `await deps.ocrPage(` より前に呼ぶ
 *  - 所有権確認の実体(ocrProcessor.ts の processDocument 内 assertStillOwned コールバック):
 *    `checkOcrRunStillOwned` で確認し、失われていれば OcrRunSupersededError を投げる
 * processDocument自体はStorage/OCR副作用が大きく直接呼び出せないため、配線はソース文字列レベルで
 * lock-inし、判定ロジック(checkOcrRunStillOwned)の動作は ocrRunGuardIntegration.test.ts (emulator)、
 * ループの振る舞いは ocrPageLoopResume.test.ts で検証する。
 *
 * Issue #622 教訓: grep anchor をファイル全体に対して緩く書くと vacuous になりうるため、
 * 対象ブロックのみを extractBraceBlock で抽出してからマッチさせる。
 */

import { expect } from 'chai';
import { readFileSync } from 'fs';
import { resolve } from 'path';
import { extractBraceBlock } from './helpers/extractBraceBlock';

const OCR_PROCESSOR_PATH = 'src/ocr/ocrProcessor.ts';
const OCR_PAGE_LOOP_PATH = 'src/ocr/ocrPageLoop.ts';
const PROCESS_DOCUMENT_ANCHOR = /export\s+async\s+function\s+processDocument\s*\(/;
const PAGE_LOOP_ANCHOR = /while\s*\(\s*index\s*<\s*totalPages\s*\)/;
const ASSERT_OWNED_CALLBACK_ANCHOR = /assertStillOwned:\s*async\s*\(\s*pageNumber\s*,\s*usage\s*\)\s*=>/;
const OCR_PAGE_CALLBACK_ANCHOR = /ocrPage:\s*async\s*\(\s*pageIndex\s*,\s*deadlineMs\s*\)\s*=>/;
const CHECK_FN_ANCHOR = /export\s+async\s+function\s+checkOcrRunStillOwned\s*\(/;

function expectSingleDefinition(source: string, pattern: RegExp, label: string): void {
  const count = (source.match(pattern) ?? []).length;
  expect(count, `${label} の定義が複数存在する場合は anchor の narrow が必要`).to.equal(1);
}

describe('PDFページOCRループ早期所有権チェック配線契約 (Issue #626 / ADR-0033)', () => {
  let loopSource = '';
  let pageLoopBody = '';
  let assertOwnedCallbackBody = '';
  let ocrPageCallbackBody = '';
  let checkFunctionBody = '';

  before(() => {
    loopSource = readFileSync(resolve(process.cwd(), OCR_PAGE_LOOP_PATH), 'utf-8');
    expectSingleDefinition(loopSource, /while\s*\(\s*index\s*<\s*totalPages\s*\)/g, 'PDFページループ');
    const loopBody = extractBraceBlock(loopSource, PAGE_LOOP_ANCHOR, { anchorMode: 'after-match' });
    expect(loopBody, 'PDFページループ本体の抽出に失敗した').to.not.be.null;
    pageLoopBody = loopBody!;

    const source = readFileSync(resolve(process.cwd(), OCR_PROCESSOR_PATH), 'utf-8');
    expectSingleDefinition(
      source,
      /export\s+async\s+function\s+processDocument\s*\(/g,
      'processDocument'
    );
    const processDocumentBody = extractBraceBlock(source, PROCESS_DOCUMENT_ANCHOR);
    expect(processDocumentBody, 'processDocument 関数本体の抽出に失敗した').to.not.be.null;

    expectSingleDefinition(processDocumentBody!, /assertStillOwned:\s*async/g, 'assertStillOwnedコールバック');
    const ownedBody = extractBraceBlock(processDocumentBody!, ASSERT_OWNED_CALLBACK_ANCHOR, {
      anchorMode: 'after-match',
    });
    expect(ownedBody, 'assertStillOwnedコールバック本体の抽出に失敗した').to.not.be.null;
    assertOwnedCallbackBody = ownedBody!;

    const pageBody = extractBraceBlock(processDocumentBody!, OCR_PAGE_CALLBACK_ANCHOR, {
      anchorMode: 'after-match',
    });
    expect(pageBody, 'ocrPageコールバック本体の抽出に失敗した').to.not.be.null;
    ocrPageCallbackBody = pageBody!;

    expectSingleDefinition(
      source,
      /export\s+async\s+function\s+checkOcrRunStillOwned\s*\(/g,
      'checkOcrRunStillOwned'
    );
    const checkBody = extractBraceBlock(source, CHECK_FN_ANCHOR);
    expect(checkBody, 'checkOcrRunStillOwned 関数本体の抽出に失敗した').to.not.be.null;
    checkFunctionBody = checkBody!;
  });

  it('ループ内で assertStillOwned の呼出しが ocrPage(OCR呼出し)より前にある', () => {
    const ownedIdx = pageLoopBody.indexOf('await deps.assertStillOwned(');
    const ocrIdx = pageLoopBody.indexOf('await deps.ocrPage(');
    expect(ownedIdx, 'assertStillOwned呼出しが見つからない').to.be.greaterThan(-1);
    expect(ocrIdx, 'ocrPage呼出しが見つからない').to.be.greaterThan(ownedIdx);
  });

  it('ocrPageコールバックでは extractPdfPage が ocrPass1 より前にある(毎ページ再パースしない事前ロード済みpdfDocを使う)', () => {
    const extractIdx = ocrPageCallbackBody.indexOf('await extractPdfPage(pdfDoc, pageIndex)');
    const ocrPass1Idx = ocrPageCallbackBody.indexOf("await ocrPass1(pageBuffer, 'application/pdf'");
    expect(extractIdx, 'extractPdfPage呼出しが見つからない').to.be.greaterThan(-1);
    expect(ocrPass1Idx, 'ocrPass1呼出しが見つからない').to.be.greaterThan(extractIdx);
  });

  it('ocrPageコールバックは、ページ進捗ログ(Processing page N/total)を出す(長尺書類の進行を追う手がかり)', () => {
    // ループ切り出し(ADR-0033)で消えたログの回帰防止。ocrPass1より前に出す(処理中に固まった場合も開始が残る)
    const logIdx = ocrPageCallbackBody.indexOf('console.log(`Processing page ${pageNumber}/${totalPages}`)');
    const ocrPass1Idx = ocrPageCallbackBody.indexOf("await ocrPass1(pageBuffer, 'application/pdf'");
    expect(logIdx, 'ページ進捗ログが無い').to.be.greaterThan(-1);
    expect(ocrPass1Idx).to.be.greaterThan(logIdx);
  });

  it('assertStillOwned は checkOcrRunStillOwned で確認し、ownership.ok が false の場合 OcrRunSupersededError を throw する', () => {
    const checkCallIdx = assertOwnedCallbackBody.indexOf('await checkOcrRunStillOwned(');
    expect(checkCallIdx, 'checkOcrRunStillOwned呼出しが見つからない').to.be.greaterThan(-1);
    const throwMatch = /if\s*\(\s*!ownership\.ok\s*\)\s*\{[\s\S]{0,400}?throw new OcrRunSupersededError\(/.exec(
      assertOwnedCallbackBody
    );
    expect(throwMatch, 'ownership.ok===false時のOcrRunSupersededError throwが見つからない').to.not.be.null;
    expect(throwMatch!.index).to.be.greaterThan(checkCallIdx);
  });

  it('OcrRunSupersededError には中断時点までの累積消費量(usage)を渡し、ループ側が累積値を組み立てる', () => {
    expect(assertOwnedCallbackBody).to.match(/ownership\.reason,\s*usage\s*\)/);
    expect(loopSource).to.match(/inputTokens:\s*totalInputTokens/);
    expect(loopSource).to.match(/outputTokens:\s*totalOutputTokens/);
    expect(loopSource).to.match(/thinkingTokens:\s*totalThinkingTokens/);
    expect(loopSource).to.match(/pagesProcessed:\s*pageResults\.length/);
  });

  it('checkOcrRunStillOwned はFirestore read失敗時に { ok: true } (継続) を返す (false positive回避)', () => {
    expect(checkFunctionBody).to.match(/\}\s*catch\s*\(\s*err\s*\)\s*\{[\s\S]{0,300}?return\s*\{\s*ok:\s*true\s*\};/);
  });

  it('checkOcrRunStillOwned は evaluateOcrRunOwnership を再利用し、独自の判定ロジックを複製しない', () => {
    expect(checkFunctionBody).to.match(/return evaluateOcrRunOwnership\(/);
  });
});
