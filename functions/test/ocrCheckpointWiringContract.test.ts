/**
 * 長尺PDFの途中保存・自主中断(ADR-0033)の配線契約テスト
 *
 * processOCR / processDocument はFirestore・Storage・OCRの副作用が大きく直接呼び出せないため
 * (ocrProcessorEarlyOwnershipCheckWiringContract.test.ts と同方針)、配線だけをソース文字列レベルで
 * lock-inする。振る舞いは次のテストが守る(ここでは重複して検証しない):
 *  - ページループ: ocrPageLoopResume.test.ts / 選択・期限: ocrCheckpoint.test.ts
 *  - Storageアダプタ: ocrCheckpointStore.test.ts / PaddleOCRの期限: paddleOcrClientDeadline.test.ts
 *  - yield/rescueのtransaction: ocrYieldIntegration.test.ts (emulator)
 *
 * 抽出したブロックが空のまま `not.include` 等が素通りしないよう、requireBlockで空を失敗させる。
 */

import { expect } from 'chai';
import { readFileSync } from 'fs';
import { resolve } from 'path';
import { extractBraceBlock } from './helpers/extractBraceBlock';

function read(path: string): string {
  return readFileSync(resolve(process.cwd(), path), 'utf-8');
}

function requireBlock(block: string | null, label: string): string {
  if (!block || block.length === 0) {
    throw new Error(`${label} のブロック抽出に失敗した(anchorまたはソース構造が変わった)`);
  }
  return block;
}

describe('長尺PDFの途中保存・自主中断の配線契約 (ADR-0033)', () => {
  describe('processOCR.ts', () => {
    const source = read('src/ocr/processOCR.ts');
    const handlerBody = requireBlock(extractBraceBlock(source, /async \(event\) => \{/), 'processOCR handler');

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

    it("yieldedカウントは'applied'のときだけ、'failed'は重大度を上げて別eventでログに残す", () => {
      const yieldIdx = handlerBody.indexOf('error instanceof OcrRunYieldError');
      const supersededIdx = handlerBody.indexOf('error instanceof OcrRunSupersededError');
      const yieldBranch = handlerBody.slice(yieldIdx, supersededIdx);
      expect(yieldBranch).to.match(/if\s*\(\s*outcome\s*===\s*'applied'\s*\)\s*\{[\s\S]{0,200}?stats\.yielded\+\+/);
      expect(yieldBranch).to.match(/outcome\s*===\s*'failed'[\s\S]{0,200}?console\.error\([\s\S]{0,200}?ocrYieldFailed/);
    });

    it('rescueStuckProcessingDocsは、transaction内で再確認するapplyRescueTransactionを使う', () => {
      const rescueBody = requireBlock(
        extractBraceBlock(source, /export async function rescueStuckProcessingDocs\(\)/),
        'rescueStuckProcessingDocs'
      );
      expect(rescueBody).to.include('await applyRescueTransaction(');
      expect(rescueBody).to.not.include('db.runTransaction');
    });

    it('applyRescueTransactionはstatus===processingとupdatedAt<閾値をtransaction内で再確認し、不一致ならnoopを返す', () => {
      const body = requireBlock(
        extractBraceBlock(source, /export async function applyRescueTransaction\(/),
        'applyRescueTransaction'
      );
      expect(body).to.match(/data\?\.status\s*!==\s*'processing'\)\s*return\s*'noop'/);
      expect(body).to.match(/updatedAtMs\s*>=\s*thresholdMs\)\s*return\s*'noop'/);
    });
  });

  describe('ocrPageLoop.ts', () => {
    const source = read('src/ocr/ocrPageLoop.ts');

    it('checkpointの保存(createObject)は結果配列への追加より前にある', () => {
      const createIdx = source.indexOf('await store.createObject(');
      const pushIdx = source.indexOf('pageResults.push(pageResult)');
      expect(createIdx, 'checkpoint保存が無い').to.be.greaterThan(-1);
      expect(pushIdx).to.be.greaterThan(createIdx);
    });
  });

  describe('ocrProcessor.ts', () => {
    const source = read('src/ocr/ocrProcessor.ts');

    it('確定後のcheckpoint削除は、この処理で採用・保存した名前だけを対象にする(prefix全体を消さない)', () => {
      const body = requireBlock(
        extractBraceBlock(source, /async function deleteCheckpointObjects\(/),
        'deleteCheckpointObjects'
      );
      expect(body).to.include('bucket.file(name).delete(');
      expect(body, 'prefix指定の一括削除(getFiles)を使ってはならない').to.not.include('getFiles');
      expect(source).to.match(/await deleteCheckpointObjects\(docId,\s*checkpointObjectNames,\s*functionName\)/);
    });

    it('checkpointのStorageアダプタは ocrCheckpointStore.ts のものを使う(振る舞いは単体テストで検証)', () => {
      expect(source).to.match(/import \{ createDefaultCheckpointStore \} from '\.\/ocrCheckpointStore'/);
      expect(source).to.include('createDefaultCheckpointStore(bucket)');
    });

    it('applyOcrYieldTransactionは所有者のときだけ書き、retryCount・retryAfterには触れない', () => {
      const body = requireBlock(
        extractBraceBlock(source, /export async function applyOcrYieldTransaction\(/),
        'applyOcrYieldTransaction'
      );
      expect(body).to.include('evaluateOcrRunOwnership(');
      expect(body).to.match(/status:\s*'pending'/);
      expect(body).to.not.include('retryCount');
      expect(body).to.not.include('retryAfter');
    });

    it('入力generationが取れずcheckpointを無効にする場合は、警告ログを残す(無音で従来動作に落とさない)', () => {
      expect(source).to.match(/checkpoint disabled: no storage generation/);
    });
  });

  describe('deleteDocument.ts', () => {
    const source = read('src/documents/deleteDocument.ts');

    it('書類のFirestore削除(commit)の後に、checkpointの後始末(cleanupCheckpointsBestEffort)を呼ぶ', () => {
      const commitIdx = source.indexOf('await batch.commit()');
      const cleanupIdx = source.indexOf('await cleanupCheckpointsBestEffort(');
      expect(commitIdx, '書類削除のcommitが見つからない').to.be.greaterThan(-1);
      expect(cleanupIdx, 'checkpointの後始末が見つからない').to.be.greaterThan(commitIdx);
    });

    it('後始末の警告は、書類削除を失敗させずに warnings(errors)へ入れる', () => {
      const cleanupIdx = source.indexOf('await cleanupCheckpointsBestEffort(');
      const after = source.slice(cleanupIdx, cleanupIdx + 1200);
      expect(after).to.match(/for \(const warning of checkpointWarnings\)[\s\S]{0,400}?errors\.push\(warning\)/);
      expect(source, 'checkpointの後始末をtry/catchで包んで握りつぶさない(失敗は警告で返る)').to.not.match(
        /try \{[\s\S]{0,200}?cleanupCheckpointsBestEffort/
      );
    });

    it('fileUrlを持たない書類ではcheckpointの後始末をしない', () => {
      const cleanupIdx = source.indexOf('await cleanupCheckpointsBestEffort(');
      const before = source.slice(Math.max(0, cleanupIdx - 500), cleanupIdx);
      expect(before).to.match(/if \(fileUrl && typeof fileUrl === 'string'\)/);
    });
  });
});
