/**
 * ocrCheckpoint.ts の純粋関数テスト (ADR-0033)
 *
 * 長尺PDFのページ単位checkpointの検証・再開範囲の選択・tick時間予算の計算を検証する。
 */

import { expect } from 'chai';
import {
  parseCheckpointRecord,
  selectResumablePages,
  computeTickBudget,
  canClaimWithBudget,
  checkpointObjectName,
  checkpointPrefix,
  OcrRunYieldError,
  OcrDeadlineExceededError,
  deleteAllCheckpointsForDocument,
  cleanupCheckpointsBestEffort,
  type CheckpointPageRecord,
  type CheckpointExpectation,
} from '../src/ocr/ocrCheckpoint';
import {
  OCR_CHECKPOINT_MAX_AGE_MS,
  OCR_CLAIM_MIN_BUDGET_MS,
  OCR_YIELD_RESERVE_MS,
  OCR_HARD_CUTOFF_MARGIN_MS,
  PROCESS_OCR_TIMEOUT_SECONDS,
} from '../src/ocr/constants';

const NOW = 1_800_000_000_000;

const expected: CheckpointExpectation = {
  fileUrl: 'gs://bucket/a.pdf',
  mimeType: 'application/pdf',
  inputGeneration: '111',
  totalPages: 10,
};

function rec(
  pageNumber: number,
  overrides: Partial<CheckpointPageRecord> = {}
): CheckpointPageRecord {
  return {
    version: 1,
    pageNumber,
    fileUrl: expected.fileUrl,
    mimeType: expected.mimeType,
    inputGeneration: expected.inputGeneration,
    totalPages: expected.totalPages,
    modelVersion: 'v1',
    page: {
      text: `page ${pageNumber}`,
      truncated: false,
      pageNumber,
      inputTokens: 0,
      outputTokens: 0,
    },
    savedAt: NOW - 1000,
    ...overrides,
  };
}

function entries(records: CheckpointPageRecord[], runId = 'run-a') {
  return records.map((record) => ({
    name: checkpointObjectName('doc1', runId, record.pageNumber),
    record,
  }));
}

describe('ocrCheckpoint', () => {
  describe('checkpointObjectName / checkpointPrefix', () => {
    it('docId/ocrRunId/ページ番号をパスに含む', () => {
      expect(checkpointObjectName('doc1', 'run-a', 3)).to.equal('ocr-checkpoints/doc1/run-a/p3.json');
      expect(checkpointPrefix('doc1')).to.equal('ocr-checkpoints/doc1/');
    });
  });

  describe('parseCheckpointRecord', () => {
    it('正しいレコードは受理する', () => {
      expect(parseCheckpointRecord(rec(1))).to.deep.equal(rec(1));
    });

    it('空文字のページ本文(空白ページ)は有効', () => {
      const r = rec(2, {
        page: { text: '', truncated: false, pageNumber: 2, inputTokens: 0, outputTokens: 0 },
      });
      expect(parseCheckpointRecord(r)).to.not.equal(null);
    });

    it('null / 配列 / 文字列は不採用', () => {
      expect(parseCheckpointRecord(null)).to.equal(null);
      expect(parseCheckpointRecord([])).to.equal(null);
      expect(parseCheckpointRecord('x')).to.equal(null);
      expect(parseCheckpointRecord(undefined)).to.equal(null);
    });

    it('version違い・型違い・負/小数のページ番号・page.textが文字列でないものは不採用', () => {
      expect(parseCheckpointRecord({ ...rec(1), version: 2 })).to.equal(null);
      expect(parseCheckpointRecord({ ...rec(1), pageNumber: '1' })).to.equal(null);
      expect(parseCheckpointRecord({ ...rec(1), pageNumber: 0 })).to.equal(null);
      expect(parseCheckpointRecord({ ...rec(1), pageNumber: 1.5 })).to.equal(null);
      expect(parseCheckpointRecord({ ...rec(1), totalPages: 0 })).to.equal(null);
      expect(parseCheckpointRecord({ ...rec(1), savedAt: 'x' })).to.equal(null);
      expect(parseCheckpointRecord({ ...rec(1), modelVersion: 5 })).to.equal(null);
      expect(
        parseCheckpointRecord({ ...rec(1), page: { text: 5, pageNumber: 1, inputTokens: 0, outputTokens: 0 } })
      ).to.equal(null);
      expect(parseCheckpointRecord({ ...rec(1), page: null })).to.equal(null);
    });

    it('page.pageNumberとレコードのpageNumberが食い違うものは不採用', () => {
      const bad = rec(3, {
        page: { text: 'x', truncated: false, pageNumber: 4, inputTokens: 0, outputTokens: 0 },
      });
      expect(parseCheckpointRecord(bad)).to.equal(null);
    });
  });

  describe('selectResumablePages', () => {
    it('候補が無ければ空', () => {
      const sel = selectResumablePages([], expected, NOW);
      expect(sel.pages).to.deep.equal([]);
      expect(sel.modelVersion).to.equal(null);
      expect(sel.objectNames).to.deep.equal([]);
    });

    it('1ページ目から連続する範囲を採用する', () => {
      const sel = selectResumablePages(entries([rec(1), rec(2), rec(3)]), expected, NOW);
      expect(sel.pages.map((p) => p.pageNumber)).to.deep.equal([1, 2, 3]);
      expect(sel.modelVersion).to.equal('v1');
      expect(sel.objectNames).to.have.length(3);
    });

    it('欠番で打ち切る(1,2,4 → 1,2)', () => {
      const sel = selectResumablePages(entries([rec(1), rec(2), rec(4)]), expected, NOW);
      expect(sel.pages.map((p) => p.pageNumber)).to.deep.equal([1, 2]);
    });

    it('1ページ目が無ければ採用しない(2,3 → 空)', () => {
      const sel = selectResumablePages(entries([rec(2), rec(3)]), expected, NOW);
      expect(sel.pages).to.deep.equal([]);
    });

    it('k = totalPages-1 と k = totalPages(OCR完了・確定待ち)も採用する', () => {
      const nineOf10 = Array.from({ length: 9 }, (_, i) => rec(i + 1));
      expect(selectResumablePages(entries(nineOf10), expected, NOW).pages).to.have.length(9);
      const all = Array.from({ length: 10 }, (_, i) => rec(i + 1));
      expect(selectResumablePages(entries(all), expected, NOW).pages).to.have.length(10);
    });

    it('totalPagesを超えるページ番号は無視する', () => {
      const sel = selectResumablePages(entries([rec(10), rec(11, { totalPages: 10 })]), expected, NOW);
      expect(sel.pages).to.deep.equal([]);
    });

    it('fileUrl / mimeType / inputGeneration / totalPages が不一致のレコードは除外する', () => {
      const bad = [
        rec(1, { fileUrl: 'gs://bucket/other.pdf' }),
        rec(2, { mimeType: 'image/png' }),
        rec(3, { inputGeneration: '222' }),
        rec(4, { totalPages: 11 }),
      ];
      expect(selectResumablePages(entries(bad), expected, NOW).pages).to.deep.equal([]);
      // 1ページ目だけ不一致なら、後続が正しくても再開できない
      const mixed = [rec(1, { inputGeneration: '222' }), rec(2), rec(3)];
      expect(selectResumablePages(entries(mixed), expected, NOW).pages).to.deep.equal([]);
    });

    it('採用範囲で最も新しい保存時刻が3時間以内(境界)なら採用、超えたら不採用', () => {
      const edgeOk = [rec(1, { savedAt: NOW - OCR_CHECKPOINT_MAX_AGE_MS })];
      expect(selectResumablePages(entries(edgeOk), expected, NOW).pages).to.have.length(1);
      const tooOld = [rec(1, { savedAt: NOW - OCR_CHECKPOINT_MAX_AGE_MS - 1 })];
      expect(selectResumablePages(entries(tooOld), expected, NOW).pages).to.deep.equal([]);
    });

    it('先頭ページが古くても、範囲の最新ページが有効期間内なら進捗全体を採用する', () => {
      const old = NOW - OCR_CHECKPOINT_MAX_AGE_MS - 60_000;
      const sel = selectResumablePages(
        entries([rec(1, { savedAt: old }), rec(2, { savedAt: old }), rec(3, { savedAt: NOW - 10 })]),
        expected,
        NOW
      );
      expect(sel.pages.map((p) => p.pageNumber)).to.deep.equal([1, 2, 3]);
    });

    it('旧版(modelVersion違い)の孤児が混在しても、新版の連続範囲が長い方を採用する', () => {
      const oldVer = entries([rec(1, { modelVersion: 'v0' })], 'run-old');
      const newVer = entries([rec(1), rec(2), rec(3)], 'run-new');
      const sel = selectResumablePages([...oldVer, ...newVer], expected, NOW);
      expect(sel.modelVersion).to.equal('v1');
      expect(sel.pages.map((p) => p.pageNumber)).to.deep.equal([1, 2, 3]);
      // 採用したページのオブジェクトだけを対象とする(旧版の孤児は含まない)
      expect(sel.objectNames).to.have.length(3);
      expect(sel.objectNames.every((n) => n.includes('run-new'))).to.equal(true);
    });

    it('範囲の長さが同点なら、より新しい保存時刻のグループを採用する', () => {
      const a = entries([rec(1, { modelVersion: 'v0', savedAt: NOW - 5000 })], 'run-a');
      const b = entries([rec(1, { modelVersion: 'v1', savedAt: NOW - 100 })], 'run-b');
      const sel = selectResumablePages([...a, ...b], expected, NOW);
      expect(sel.modelVersion).to.equal('v1');
    });

    it('同じページの候補が複数あれば、保存時刻が最新のものを使う', () => {
      const older = entries([rec(1, { savedAt: NOW - 5000, page: { text: 'old', truncated: false, pageNumber: 1, inputTokens: 0, outputTokens: 0 } })], 'run-a');
      const newer = entries([rec(1, { savedAt: NOW - 100, page: { text: 'new', truncated: false, pageNumber: 1, inputTokens: 0, outputTokens: 0 } })], 'run-b');
      const sel = selectResumablePages([...older, ...newer], expected, NOW);
      expect(sel.pages[0]!.text).to.equal('new');
    });

    it('異なるrunのページを連結して連続範囲を作れる(run-aが1-2、run-bが3)', () => {
      const a = entries([rec(1), rec(2)], 'run-a');
      const b = entries([rec(3)], 'run-b');
      const sel = selectResumablePages([...a, ...b], expected, NOW);
      expect(sel.pages.map((p) => p.pageNumber)).to.deep.equal([1, 2, 3]);
    });
  });

  describe('computeTickBudget / canClaimWithBudget', () => {
    const t0 = Date.parse('2026-12-02T01:06:00.000Z');

    it('scheduleTimeがhandler開始より前なら、scheduleTimeを基準にする', () => {
      const b = computeTickBudget('2026-12-02T01:05:00.000Z', t0);
      expect(b.tickEndMs).to.equal(Date.parse('2026-12-02T01:05:00.000Z') + PROCESS_OCR_TIMEOUT_SECONDS * 1000);
      expect(b.startCutoffMs).to.equal(b.tickEndMs - OCR_YIELD_RESERVE_MS);
      expect(b.hardCutoffMs).to.equal(b.tickEndMs - OCR_HARD_CUTOFF_MARGIN_MS);
    });

    it('scheduleTimeがhandler開始より後(時計ずれ)なら、handler開始を基準にする', () => {
      const b = computeTickBudget('2026-12-02T01:07:00.000Z', t0);
      expect(b.tickEndMs).to.equal(t0 + PROCESS_OCR_TIMEOUT_SECONDS * 1000);
    });

    it('scheduleTimeが未定義・不正ならhandler開始を基準にする', () => {
      expect(computeTickBudget(undefined, t0).tickEndMs).to.equal(t0 + 900_000);
      expect(computeTickBudget('not-a-date', t0).tickEndMs).to.equal(t0 + 900_000);
      expect(computeTickBudget('', t0).tickEndMs).to.equal(t0 + 900_000);
    });

    it('残り時間がちょうど最低予算ならclaim可、1ms足りなければclaim不可', () => {
      const b = computeTickBudget(undefined, t0);
      expect(canClaimWithBudget(b, b.tickEndMs - OCR_CLAIM_MIN_BUDGET_MS)).to.equal(true);
      expect(canClaimWithBudget(b, b.tickEndMs - OCR_CLAIM_MIN_BUDGET_MS + 1)).to.equal(false);
    });

    it('古いscheduleTime(Schedulerの再試行)では開始時点でclaim不可になる', () => {
      const b = computeTickBudget('2026-12-02T00:40:00.000Z', t0);
      expect(canClaimWithBudget(b, t0)).to.equal(false);
    });
  });

  describe('エラークラス', () => {
    it('OcrRunYieldErrorは進捗情報を保持しinstanceofで判別できる', () => {
      const e = new OcrRunYieldError('yield', 'doc1', 20, 57);
      expect(e).to.be.instanceOf(OcrRunYieldError);
      expect(e).to.be.instanceOf(Error);
      expect(e.docId).to.equal('doc1');
      expect(e.pagesSaved).to.equal(20);
      expect(e.totalPages).to.equal(57);
    });

    it('OcrDeadlineExceededErrorは一時的エラー(ETIMEDOUT)として分類される', () => {
      const e = new OcrDeadlineExceededError('deadline');
      expect(e).to.be.instanceOf(Error);
      expect(e.code).to.equal('ETIMEDOUT');
    });
  });

  describe('deleteAllCheckpointsForDocument (書類削除時の後始末)', () => {
    function fakeDeleter(names: string[], failOn: Set<string> = new Set()) {
      const deleted: string[] = [];
      const listed: string[] = [];
      return {
        deleted,
        listed,
        async listObjectNames(prefix: string): Promise<string[]> {
          listed.push(prefix);
          return names.filter((n) => n.startsWith(prefix));
        },
        async deleteObject(name: string): Promise<void> {
          if (failOn.has(name)) throw new Error(`delete failed: ${name}`);
          deleted.push(name);
        },
      };
    }

    it('その書類のprefix配下だけを全て削除し、他の書類のcheckpointには触れない', async () => {
      const d = fakeDeleter([
        'ocr-checkpoints/doc1/run-a/p1.json',
        'ocr-checkpoints/doc1/run-b/p2.json',
        'ocr-checkpoints/doc10/run-a/p1.json',
        'ocr-checkpoints/doc2/run-a/p1.json',
      ]);
      const res = await deleteAllCheckpointsForDocument(d, 'doc1');
      expect(d.listed).to.deep.equal(['ocr-checkpoints/doc1/']);
      expect(d.deleted).to.have.members([
        'ocr-checkpoints/doc1/run-a/p1.json',
        'ocr-checkpoints/doc1/run-b/p2.json',
      ]);
      expect(res).to.deep.equal({ deleted: 2, failed: 0, failedNames: [], firstError: undefined });
    });

    it('1件の削除に失敗しても残りを削除し、失敗件数を返す', async () => {
      const failing = 'ocr-checkpoints/doc1/run-a/p2.json';
      const d = fakeDeleter(
        ['ocr-checkpoints/doc1/run-a/p1.json', failing, 'ocr-checkpoints/doc1/run-a/p3.json'],
        new Set([failing])
      );
      const res = await deleteAllCheckpointsForDocument(d, 'doc1');
      expect(res.deleted).to.equal(2);
      expect(res.failed).to.equal(1);
      // 失敗した名前と最初のエラーを返す(OCR本文を含むオブジェクトが残る原因を追えるようにする)
      expect(res.failedNames).to.deep.equal([failing]);
      expect(res.firstError).to.include('delete failed');
    });

    it('削除は並列数を制限して並行に行う(逐次でも無制限でもない)', async () => {
      const names = Array.from({ length: 40 }, (_, i) => `ocr-checkpoints/doc1/run-a/p${i + 1}.json`);
      let inFlight = 0;
      let maxInFlight = 0;
      const d = {
        async listObjectNames(): Promise<string[]> {
          return names;
        },
        async deleteObject(): Promise<void> {
          inFlight++;
          maxInFlight = Math.max(maxInFlight, inFlight);
          await new Promise((r) => setTimeout(r, 5));
          inFlight--;
        },
      };
      const res = await deleteAllCheckpointsForDocument(d, 'doc1');
      expect(res.deleted).to.equal(40);
      expect(res.failed).to.equal(0);
      expect(maxInFlight).to.be.greaterThan(1);
      expect(maxInFlight).to.be.at.most(8);
    });

    it('対象が無ければ何も削除しない', async () => {
      const d = fakeDeleter([]);
      const res = await deleteAllCheckpointsForDocument(d, 'doc1');
      expect(res.deleted).to.equal(0);
      expect(res.failed).to.equal(0);
    });
  });

  describe('cleanupCheckpointsBestEffort (書類削除時の警告生成)', () => {
    it('全て削除できれば警告なし', async () => {
      const d = {
        listObjectNames: async () => ['ocr-checkpoints/doc1/run-a/p1.json'],
        deleteObject: async () => undefined,
      };
      expect(await cleanupCheckpointsBestEffort(d, 'doc1')).to.deep.equal([]);
    });

    it('一部の削除に失敗したら、件数・最初のエラー・名前を含む警告を1件返す(例外は投げない)', async () => {
      const d = {
        listObjectNames: async () => ['ocr-checkpoints/doc1/run-a/p1.json', 'ocr-checkpoints/doc1/run-a/p2.json'],
        deleteObject: async (n: string) => {
          if (n.endsWith('p2.json')) throw new Error('permission denied');
        },
      };
      const warnings = await cleanupCheckpointsBestEffort(d, 'doc1');
      expect(warnings).to.have.length(1);
      expect(warnings[0]).to.include('1 object');
      expect(warnings[0]).to.include('permission denied');
    });

    it('listが失敗しても例外を投げず、原因を含む警告を返す(書類削除を失敗させない)', async () => {
      const d = {
        listObjectNames: async (): Promise<string[]> => {
          throw new Error('storage unavailable');
        },
        deleteObject: async () => undefined,
      };
      const warnings = await cleanupCheckpointsBestEffort(d, 'doc1');
      expect(warnings).to.have.length(1);
      expect(warnings[0]).to.include('storage unavailable');
    });
  });
});
