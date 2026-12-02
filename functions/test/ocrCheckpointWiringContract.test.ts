/**
 * 長尺PDFの途中保存・自主中断(ADR-0033)の配線契約テスト
 *
 * processOCR / processDocument はFirestore・Storage・OCRの副作用が大きく直接呼び出せないため
 * (ocrProcessorEarlyOwnershipCheckWiringContract.test.ts と同方針)、配線はソース文字列レベルで
 * lock-inする。ループ自体の振る舞いは ocrPageLoopResume.test.ts、yield/rescueのtransactionは
 * ocrYieldIntegration.test.ts (emulator) で検証する。
 */

import { expect } from 'chai';
import { readFileSync } from 'fs';
import { resolve } from 'path';
import { extractBraceBlock } from './helpers/extractBraceBlock';

function read(path: string): string {
  return readFileSync(resolve(process.cwd(), path), 'utf-8');
}

describe('長尺PDFの途中保存・自主中断の配線契約 (ADR-0033)', () => {
  describe('processOCR.ts', () => {
    const source = read('src/ocr/processOCR.ts');
    const handlerBody = extractBraceBlock(source, /async \(event\) => \{/) ?? '';

    it('handlerはscheduleTimeからtickの時間予算を計算する', () => {
      expect(handlerBody).to.match(/computeTickBudget\(event\?\.scheduleTime,\s*Date\.now\(\)\)/);
    });

    it('書類をclaimする前に残り時間を確認し、足りなければclaimせず終了する', () => {
      const budgetIdx = handlerBody.indexOf('canClaimWithBudget(budget');
      const claimIdx = handlerBody.indexOf('await tryStartProcessing(');
      expect(budgetIdx, 'claim前の残り時間確認が無い').to.be.greaterThan(-1);
      expect(claimIdx).to.be.greaterThan(budgetIdx);
    });

    it('processDocumentに時間予算(budget)を渡す', () => {
      expect(handlerBody).to.match(/await processDocument\([\s\S]{0,200}?ocrRunId,\s*budget\s*\)/);
    });

    it('OcrRunYieldErrorはhandleProcessingError(retry消費)に流さず、yield transactionで処理する', () => {
      const yieldIdx = handlerBody.indexOf('error instanceof OcrRunYieldError');
      const supersededIdx = handlerBody.indexOf('error instanceof OcrRunSupersededError');
      const handleErrIdx = handlerBody.indexOf('await handleProcessingError(');
      expect(yieldIdx, 'OcrRunYieldErrorの処理が無い').to.be.greaterThan(-1);
      expect(yieldIdx).to.be.lessThan(handleErrIdx);
      expect(yieldIdx).to.be.lessThan(supersededIdx);
      const yieldBranch = handlerBody.slice(yieldIdx, supersededIdx);
      expect(yieldBranch).to.include('await applyOcrYieldTransaction(');
      expect(yieldBranch, 'yield分岐でretryCountを消費してはならない').to.not.include('handleProcessingError');
    });

    it("yieldedカウントとocrYieldログは、transactionが'applied'のときだけ出す", () => {
      const yieldIdx = handlerBody.indexOf('error instanceof OcrRunYieldError');
      const supersededIdx = handlerBody.indexOf('error instanceof OcrRunSupersededError');
      const yieldBranch = handlerBody.slice(yieldIdx, supersededIdx);
      expect(yieldBranch).to.match(/if\s*\(\s*outcome\s*===\s*'applied'\s*\)\s*\{[\s\S]{0,200}?stats\.yielded\+\+/);
    });

    it('rescueStuckProcessingDocsは、transaction内で再確認するapplyRescueTransactionを使う', () => {
      const rescueBody = extractBraceBlock(source, /export async function rescueStuckProcessingDocs\(\)/) ?? '';
      expect(rescueBody).to.include('await applyRescueTransaction(');
      expect(rescueBody).to.not.include('db.runTransaction');
    });

    it('applyRescueTransactionはstatus===processingとupdatedAt<閾値をtransaction内で再確認し、不一致ならnoopを返す', () => {
      const body = extractBraceBlock(source, /export async function applyRescueTransaction\(/) ?? '';
      expect(body).to.match(/data\?\.status\s*!==\s*'processing'\)\s*return\s*'noop'/);
      expect(body).to.match(/updatedAtMs\s*>=\s*thresholdMs\)\s*return\s*'noop'/);
    });
  });

  describe('ocrPageLoop.ts', () => {
    const source = read('src/ocr/ocrPageLoop.ts');

    it('checkpointの保存(createObject)は結果配列への追加より前にあり、失敗を握りつぶさない', () => {
      const createIdx = source.indexOf('await store.createObject(');
      const pushIdx = source.indexOf('pageResults.push(pageResult)');
      expect(createIdx, 'checkpoint保存が無い').to.be.greaterThan(-1);
      expect(pushIdx).to.be.greaterThan(createIdx);
      // createObjectの直前〜直後にtry/catchで握りつぶす構造が無いこと
      const around = source.slice(Math.max(0, createIdx - 200), createIdx + 200);
      expect(around).to.not.match(/catch\s*\(/);
    });

    it('yieldは「このrunで1ページ以上前進した(newPages >= 1)」ときだけ行う(先頭書類の飢餓防止)', () => {
      expect(source).to.match(/checkpointEnabled\s*&&\s*budget\s*&&\s*newPages\s*>=\s*1\s*&&\s*deps\.now\(\)\s*>=\s*budget\.startCutoffMs/);
      expect(source).to.match(/err instanceof OcrDeadlineExceededError\s*&&\s*checkpointEnabled\s*&&\s*newPages\s*>=\s*1/);
    });
  });

  describe('ocrProcessor.ts', () => {
    const source = read('src/ocr/ocrProcessor.ts');

    it('確定後のcheckpoint削除は、この処理で採用・保存した名前だけを対象にする(prefix全体を消さない)', () => {
      const body = extractBraceBlock(source, /async function deleteCheckpointObjects\(/) ?? '';
      expect(body).to.include('bucket.file(name).delete(');
      expect(body, 'prefix指定の一括削除(getFiles)を使ってはならない').to.not.include('getFiles');
      expect(source).to.match(/await deleteCheckpointObjects\(docId,\s*checkpointObjectNames,\s*functionName\)/);
    });

    it('checkpointの保存は ifGenerationMatch: 0 での作成のみ(上書きしない)', () => {
      const body = extractBraceBlock(source, /function createDefaultCheckpointStore\(/) ?? '';
      expect(body).to.match(/ifGenerationMatch:\s*0/);
    });

    it('applyOcrYieldTransactionは所有者のときだけ書き、retryCount・retryAfterには触れない', () => {
      const body = extractBraceBlock(source, /export async function applyOcrYieldTransaction\(/) ?? '';
      expect(body).to.include('evaluateOcrRunOwnership(');
      expect(body).to.match(/status:\s*'pending'/);
      expect(body).to.not.include('retryCount');
      expect(body).to.not.include('retryAfter');
    });
  });

  describe('deleteDocument.ts', () => {
    const source = read('src/documents/deleteDocument.ts');

    it('書類削除時に、その書類のcheckpoint(OCR本文を含む)を削除する', () => {
      expect(source).to.include('deleteAllCheckpointsForDocument(');
    });

    it('checkpointの削除は、書類のFirestore削除(commit)より後に行う(削除後は実行中のrunが所有権確認で止まる)', () => {
      const commitIdx = source.indexOf('await batch.commit()');
      const cleanupIdx = source.indexOf('deleteAllCheckpointsForDocument(');
      expect(commitIdx, '書類削除のcommitが見つからない').to.be.greaterThan(-1);
      expect(cleanupIdx).to.be.greaterThan(commitIdx);
    });

    it('checkpointの削除失敗は書類削除を失敗させず、warningsに記録する', () => {
      const idx = source.indexOf('deleteAllCheckpointsForDocument(');
      const around = source.slice(Math.max(0, idx - 600), idx + 900);
      expect(around).to.match(/errors\.push\(/);
    });
  });
});
