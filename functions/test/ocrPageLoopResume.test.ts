/**
 * ocrPageLoop.ts の行動テスト (ADR-0033)
 *
 * 時計・OCR・Storageを偽にして、長尺PDFのページループが
 *  - 時間予算で自主中断(yield)し、次の呼出しで保存済みページの続きから再開すること
 *  - 保存失敗・Storage一時障害・所有権喪失を黙って握りつぶさないこと
 *  - 旧run/旧版の孤児に進捗を壊されないこと
 * を検証する。
 */

import { expect } from 'chai';
import { runPdfPageLoop, type CheckpointStore, type PageLoopDeps, type PageLoopParams } from '../src/ocr/ocrPageLoop';
import {
  OcrRunYieldError,
  OcrDeadlineExceededError,
  checkpointObjectName,
  computeTickBudget,
  type CheckpointPageRecord,
} from '../src/ocr/ocrCheckpoint';
import { OcrRunSupersededError } from '../src/ocr/ocrRunGuard';
import { OCR_CHECKPOINT_MIN_PAGES } from '../src/ocr/constants';

const T0 = 1_800_000_000_000;
const TOTAL = 12; // >= OCR_CHECKPOINT_MIN_PAGES
const EXPECTATION = {
  fileUrl: 'gs://bucket/long.pdf',
  mimeType: 'application/pdf',
  inputGeneration: '777',
};

class FakeStore implements CheckpointStore {
  objects = new Map<string, unknown>();
  createCalls: string[] = [];
  listError: Error | null = null;
  readError: Error | null = null;
  createError: Error | null = null;
  corruptNames = new Set<string>();

  async listObjectNames(prefix: string): Promise<string[]> {
    if (this.listError) throw this.listError;
    return [...this.objects.keys()].filter((n) => n.startsWith(prefix));
  }
  async readObject(name: string): Promise<unknown | null> {
    if (this.readError) throw this.readError;
    if (this.corruptNames.has(name)) return null;
    return this.objects.has(name) ? this.objects.get(name)! : null;
  }
  async createObject(name: string, body: string): Promise<void> {
    if (this.createError) throw this.createError;
    this.createCalls.push(name);
    this.objects.set(name, JSON.parse(body));
  }
  deleteCalls: string[] = [];
  deleteError: Error | null = null;
  async deleteObject(name: string): Promise<void> {
    if (this.deleteError) throw this.deleteError;
    this.deleteCalls.push(name);
    this.objects.delete(name);
  }
}

function makeRecord(
  pageNumber: number,
  overrides: Partial<CheckpointPageRecord> = {}
): CheckpointPageRecord {
  return {
    version: 1,
    pageNumber,
    ...EXPECTATION,
    totalPages: TOTAL,
    modelVersion: 'v1',
    page: { text: `page ${pageNumber}`, truncated: false, pageNumber, inputTokens: 0, outputTokens: 0 },
    savedAt: T0 - 1000,
    ...overrides,
  };
}

function seed(store: FakeStore, pages: number[], runId = 'run-prev', overrides: Partial<CheckpointPageRecord> = {}) {
  for (const n of pages) {
    store.objects.set(checkpointObjectName('doc1', runId, n), makeRecord(n, overrides));
  }
}

interface Harness {
  deps: PageLoopDeps;
  params: PageLoopParams;
  clock: { now: number };
  ocrCalls: Array<{ index: number; deadlineMs: number | undefined }>;
}

function harness(opts: {
  store?: FakeStore;
  perPageMs?: number;
  budgetScheduleTime?: string | null; // null = budgetなし
  handlerStartMs?: number;
  totalPages?: number;
  modelVersion?: string;
  ocrPage?: PageLoopDeps['ocrPage'];
  assertStillOwned?: PageLoopDeps['assertStillOwned'];
  ocrRunId?: string;
}): Harness {
  const clock = { now: opts.handlerStartMs ?? T0 };
  const ocrCalls: Harness['ocrCalls'] = [];
  const perPageMs = opts.perPageMs ?? 100_000;
  const deps: PageLoopDeps = {
    now: () => clock.now,
    store: opts.store,
    ocrPage:
      opts.ocrPage ??
      (async (index, deadlineMs) => {
        ocrCalls.push({ index, deadlineMs });
        clock.now += perPageMs;
        return {
          text: `page ${index + 1}`,
          inputTokens: 0,
          outputTokens: 0,
          thinkingTokens: 0,
          modelVersion: opts.modelVersion ?? 'v1',
        };
      }),
    assertStillOwned: opts.assertStillOwned ?? (async () => undefined),
  };
  const params: PageLoopParams = {
    docId: 'doc1',
    ocrRunId: opts.ocrRunId ?? 'run-cur',
    totalPages: opts.totalPages ?? TOTAL,
    expectation: EXPECTATION,
    budget:
      opts.budgetScheduleTime === null
        ? undefined
        : computeTickBudget(opts.budgetScheduleTime ?? undefined, opts.handlerStartMs ?? T0),
  };
  return { deps, params, clock, ocrCalls };
}

describe('ocrPageLoop (runPdfPageLoop)', () => {
  it('短い書類(閾値未満)はcheckpointを使わず、従来どおり全ページを処理する', async () => {
    const store = new FakeStore();
    const h = harness({ store, totalPages: OCR_CHECKPOINT_MIN_PAGES - 1, perPageMs: 10_000 });
    const res = await runPdfPageLoop(h.deps, h.params);
    expect(res.pageResults.map((p) => p.pageNumber)).to.deep.equal([1, 2, 3, 4, 5, 6, 7]);
    expect(store.createCalls).to.have.length(0);
    expect(res.checkpointObjectNames).to.deep.equal([]);
    // 閾値未満では期限をOCR呼出しに渡さない(従来動作を維持)
    expect(h.ocrCalls.every((c) => c.deadlineMs === undefined)).to.equal(true);
  });

  it('時間予算が尽きたらyieldし、次の呼出しは保存済みページの次から再開して欠落・重複なく完了する', async () => {
    const store = new FakeStore();

    // 1回目のtick: 1ページ100秒、startCutoffはT0+600秒 → 6ページ処理した時点でyield
    const h1 = harness({ store, perPageMs: 100_000 });
    let thrown: unknown;
    try {
      await runPdfPageLoop(h1.deps, h1.params);
    } catch (e) {
      thrown = e;
    }
    expect(thrown).to.be.instanceOf(OcrRunYieldError);
    expect((thrown as OcrRunYieldError).pagesSaved).to.equal(6);
    expect(h1.ocrCalls.map((c) => c.index)).to.deep.equal([0, 1, 2, 3, 4, 5]);
    expect(store.createCalls).to.have.length(6);

    // 2回目のtick(別run): 保存済みの7ページ目(index 6)から再開する
    const h2 = harness({ store, perPageMs: 100_000, handlerStartMs: T0 + 120_000, ocrRunId: 'run-2' });
    const res = await runPdfPageLoop(h2.deps, h2.params);
    expect(h2.ocrCalls.map((c) => c.index)).to.deep.equal([6, 7, 8, 9, 10, 11]);
    expect(res.resumedFromPage).to.equal(6);
    expect(res.newPages).to.equal(6);
    expect(res.pageResults.map((p) => p.pageNumber)).to.deep.equal([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
    expect(res.pageResults.map((p) => p.text)).to.deep.equal(
      Array.from({ length: 12 }, (_, i) => `page ${i + 1}`)
    );
    // 完了後の削除対象 = 前runで保存した6件 + 今回保存した6件
    expect(res.checkpointObjectNames).to.have.length(12);
  });

  it('OCR呼出しにはハード期限が渡される(checkpoint対象の書類)', async () => {
    const store = new FakeStore();
    const h = harness({ store, perPageMs: 10_000 });
    await runPdfPageLoop(h.deps, h.params).catch(() => undefined);
    expect(h.ocrCalls[0]!.deadlineMs).to.equal(h.params.budget!.hardCutoffMs);
  });

  it('予算が既に尽きていても、このrunで最低1ページは処理して前進する', async () => {
    const store = new FakeStore();
    // scheduleTimeが古く、開始時点でstartCutoffを過ぎている
    const h = harness({
      store,
      perPageMs: 10_000,
      budgetScheduleTime: new Date(T0 - 700_000).toISOString(),
    });
    let thrown: unknown;
    try {
      await runPdfPageLoop(h.deps, h.params);
    } catch (e) {
      thrown = e;
    }
    expect(thrown).to.be.instanceOf(OcrRunYieldError);
    expect(h.ocrCalls).to.have.length(1);
    expect((thrown as OcrRunYieldError).pagesSaved).to.equal(1);
  });

  it('checkpointの保存に失敗したら、yieldせず元のエラーをそのまま投げる', async () => {
    const store = new FakeStore();
    store.createError = Object.assign(new Error('storage permission denied'), { code: 403 });
    const h = harness({ store, perPageMs: 100_000 });
    let thrown: unknown;
    try {
      await runPdfPageLoop(h.deps, h.params);
    } catch (e) {
      thrown = e;
    }
    expect(thrown).to.equal(store.createError);
    expect(thrown).to.not.be.instanceOf(OcrRunYieldError);
  });

  it('checkpointのlistが一時障害で失敗したら、1ページ目からやり直さずエラーにする', async () => {
    const store = new FakeStore();
    store.listError = Object.assign(new Error('storage unavailable'), { code: 503 });
    const h = harness({ store });
    let thrown: unknown;
    try {
      await runPdfPageLoop(h.deps, h.params);
    } catch (e) {
      thrown = e;
    }
    expect(thrown).to.equal(store.listError);
    expect(h.ocrCalls).to.have.length(0);
  });

  it('破損したcheckpointオブジェクトは捨てて、それ以降を再OCRする(エラーにはしない)', async () => {
    const store = new FakeStore();
    seed(store, [1, 2, 3]);
    store.corruptNames.add(checkpointObjectName('doc1', 'run-prev', 3));
    const h = harness({ store, perPageMs: 10_000 });
    const res = await runPdfPageLoop(h.deps, h.params);
    expect(h.ocrCalls[0]!.index).to.equal(2); // 3ページ目から
    expect(res.pageResults).to.have.length(12);
  });

  it('全ページ保存済み(OCR完了・確定待ち)で、確定の時間が足りるなら、OCRを呼ばずに結果を返す', async () => {
    const store = new FakeStore();
    seed(store, Array.from({ length: TOTAL }, (_, i) => i + 1));
    const h = harness({ store });
    const res = await runPdfPageLoop(h.deps, h.params);
    expect(h.ocrCalls).to.have.length(0);
    expect(res.pageResults).to.have.length(12);
    expect(res.newPages).to.equal(0);
    expect(res.resumedFromPage).to.equal(12);
  });

  it('全ページ保存済みでも、確定に必要な時間が残っていなければ確定せずyieldする', async () => {
    const store = new FakeStore();
    seed(store, Array.from({ length: TOTAL }, (_, i) => i + 1));
    const h = harness({ store });
    // ハード期限の89秒前(確定の最低所要90秒に1秒足りない)
    h.clock.now = h.params.budget!.hardCutoffMs - 89_000;
    let thrown: unknown;
    try {
      await runPdfPageLoop(h.deps, h.params);
    } catch (e) {
      thrown = e;
    }
    expect(thrown).to.be.instanceOf(OcrRunYieldError);
    expect((thrown as OcrRunYieldError).pagesSaved).to.equal(12);
  });

  it('旧版(modelVersion違い)の孤児が混在しても、新版の進捗から再開し、旧版の孤児は削除対象に含めない', async () => {
    const store = new FakeStore();
    seed(store, [1], 'run-old', { modelVersion: 'v0' });
    seed(store, [1, 2, 3], 'run-new');
    const h = harness({ store, perPageMs: 10_000 });
    const res = await runPdfPageLoop(h.deps, h.params);
    expect(h.ocrCalls[0]!.index).to.equal(3);
    expect(res.resumedFromPage).to.equal(3);
    expect(res.checkpointObjectNames.some((n) => n.includes('run-old'))).to.equal(false);
  });

  it('再開後の最初のOCR結果のmodelVersionがcheckpointと違えば、checkpointを破棄して1ページ目からやり直す', async () => {
    const store = new FakeStore();
    seed(store, [1, 2, 3]);
    const h = harness({ store, perPageMs: 10_000, modelVersion: 'v2' });
    const res = await runPdfPageLoop(h.deps, h.params);
    expect(h.ocrCalls.map((c) => c.index).slice(0, 2)).to.deep.equal([3, 0]);
    expect(res.pageResults).to.have.length(12);
    expect(res.pass1ModelVersion).to.equal('v2');
    // 破棄した旧版ページは削除対象に含まれる(完了後に孤児を残さない)
    expect(res.checkpointObjectNames.filter((n) => n.includes('run-prev'))).to.have.length(3);
  });

  it('保存済みページの後でOCRがハード期限に達したら、yieldに変換する(リトライを消費しない)', async () => {
    const store = new FakeStore();
    let calls = 0;
    const h = harness({
      store,
      ocrPage: async (index) => {
        calls++;
        if (calls === 3) throw new OcrDeadlineExceededError('deadline');
        return { text: `page ${index + 1}`, inputTokens: 0, outputTokens: 0, thinkingTokens: 0, modelVersion: 'v1' };
      },
    });
    let thrown: unknown;
    try {
      await runPdfPageLoop(h.deps, h.params);
    } catch (e) {
      thrown = e;
    }
    expect(thrown).to.be.instanceOf(OcrRunYieldError);
    expect((thrown as OcrRunYieldError).pagesSaved).to.equal(2);
  });

  it('このrunで1ページも進んでいない状態でのハード期限切れは、yieldにせずそのまま投げる', async () => {
    const store = new FakeStore();
    const deadlineError = new OcrDeadlineExceededError('deadline');
    const h = harness({
      store,
      ocrPage: async () => {
        throw deadlineError;
      },
    });
    let thrown: unknown;
    try {
      await runPdfPageLoop(h.deps, h.params);
    } catch (e) {
      thrown = e;
    }
    expect(thrown).to.equal(deadlineError);
  });

  it('所有権を失ったら(superseded)、その例外をそのまま投げる', async () => {
    const store = new FakeStore();
    const h = harness({
      store,
      assertStillOwned: async (pageNumber) => {
        if (pageNumber === 2) {
          throw new OcrRunSupersededError('superseded', 'doc1', 'status-mismatch');
        }
      },
    });
    let thrown: unknown;
    try {
      await runPdfPageLoop(h.deps, h.params);
    } catch (e) {
      thrown = e;
    }
    expect(thrown).to.be.instanceOf(OcrRunSupersededError);
    expect(h.ocrCalls).to.have.length(1);
  });

  it('budgetが無い場合(従来呼出し)は、yieldせず最後まで処理する', async () => {
    const store = new FakeStore();
    const h = harness({ store, perPageMs: 500_000, budgetScheduleTime: null });
    const res = await runPdfPageLoop(h.deps, h.params);
    expect(res.pageResults).to.have.length(12);
  });

  it('ページ数がcheckpoint上限を超える書類は、従来動作(保存なし)で処理する', async () => {
    const store = new FakeStore();
    const h = harness({ store, totalPages: 501, perPageMs: 1, budgetScheduleTime: null });
    const res = await runPdfPageLoop(h.deps, h.params);
    expect(res.pageResults).to.have.length(501);
    expect(store.createCalls).to.have.length(0);
  });

  it('modelVersionの不一致で棄却したcheckpointは削除し、次のtickでは新版の進捗から再開できる(棄却が持ち越される)', async () => {
    const store = new FakeStore();
    // 旧版(v1)が6ページ分保存済み。現行のOCRは v2。
    seed(store, [1, 2, 3, 4, 5, 6]);

    // 1回目のtick: 不一致を検知して旧版を破棄し、v2で1ページ目から処理して、予算が尽きたらyieldする
    const h1 = harness({ store, perPageMs: 100_000, modelVersion: 'v2' });
    let thrown: unknown;
    try {
      await runPdfPageLoop(h1.deps, h1.params);
    } catch (e) {
      thrown = e;
    }
    expect(thrown).to.be.instanceOf(OcrRunYieldError);
    // 旧版のオブジェクトは削除されている
    expect([...store.objects.keys()].some((n) => n.includes('run-prev'))).to.equal(false);
    expect(store.deleteCalls).to.have.length(6);
    const savedAfterTick1 = (thrown as OcrRunYieldError).pagesSaved;
    expect(savedAfterTick1).to.be.greaterThan(0);

    // 2回目のtick: 新版(v2)の進捗から再開する(旧版の長い範囲が再び選ばれて棄却されることはない)
    const h2 = harness({ store, perPageMs: 100_000, modelVersion: 'v2', handlerStartMs: T0 + 120_000, ocrRunId: 'run-2' });
    const res = await runPdfPageLoop(h2.deps, h2.params).catch((e) => e);
    const resumedFrom = res instanceof OcrRunYieldError ? res.pagesSaved - h2.ocrCalls.length : res.resumedFromPage;
    expect(resumedFrom).to.equal(savedAfterTick1);
    expect(h2.ocrCalls[0]!.index).to.equal(savedAfterTick1);
  });

  it('棄却したcheckpointの削除に失敗しても、処理は続行する(ログに残すのみ)', async () => {
    const store = new FakeStore();
    seed(store, [1, 2, 3]);
    store.deleteError = new Error('delete denied');
    const logs: string[] = [];
    const h = harness({ store, perPageMs: 10_000, modelVersion: 'v2' });
    h.deps.log = (m) => logs.push(m);
    const res = await runPdfPageLoop(h.deps, h.params);
    expect(res.pageResults).to.have.length(12);
    expect(logs.some((m) => m.includes('checkpoint discard cleanup failed'))).to.equal(true);
  });

  it('OCR後・保存前にも所有権を再確認し、失っていれば保存せずに投げる(削除後の遅延書込みを防ぐ)', async () => {
    const store = new FakeStore();
    let calls = 0;
    const h = harness({
      store,
      assertStillOwned: async () => {
        calls++;
        // 1回目(ページ1のOCR前)は所有、2回目(ページ1のOCR後・保存前)で喪失
        if (calls === 2) throw new OcrRunSupersededError('superseded', 'doc1', 'run-id-mismatch');
      },
    });
    let thrown: unknown;
    try {
      await runPdfPageLoop(h.deps, h.params);
    } catch (e) {
      thrown = e;
    }
    expect(thrown).to.be.instanceOf(OcrRunSupersededError);
    expect(store.createCalls).to.have.length(0);
  });

  it('ocrResume / ocrYield のログには documentId を含める(運用の検索キー)', async () => {
    const store = new FakeStore();
    seed(store, [1, 2]);
    const logs: Array<{ m: string; f?: Record<string, unknown> }> = [];
    const h = harness({ store, perPageMs: 10_000 });
    h.deps.log = (m, f) => logs.push({ m, f });
    await runPdfPageLoop(h.deps, h.params);
    const resume = logs.find((l) => l.m === 'ocrResume');
    expect(resume, 'ocrResumeが出力されていない').to.not.equal(undefined);
    expect(resume!.f!.documentId).to.equal('doc1');
  });

  it('modelVersion不一致で棄却するとき、同じ版を複数のrunが保存していても、その版のオブジェクトを全て削除する', async () => {
    const store = new FakeStore();
    // 旧版(v1)の同じ1〜6ページを、古いrun(run-a)と新しいrun(run-b)が両方保存している
    seed(store, [1, 2, 3, 4, 5, 6], 'run-a', { savedAt: T0 - 5000 });
    seed(store, [1, 2, 3, 4, 5, 6], 'run-b', { savedAt: T0 - 1000 });

    const h = harness({ store, perPageMs: 10_000, modelVersion: 'v2' });
    await runPdfPageLoop(h.deps, h.params);

    // 旧版は選ばれなかった方も含めて全て削除されている(次のtickで古い複製が再び選ばれない)
    const remainingOld = [...store.objects.entries()].filter(
      ([, v]) => (v as CheckpointPageRecord).modelVersion === 'v1'
    );
    expect(remainingOld).to.have.length(0);
  });

  it('再開直後(このrunで0ページ)に最初のページが期限切れになったら、yieldせずエラーとして投げる(進捗のないyieldを無限に繰り返さない)', async () => {
    const store = new FakeStore();
    seed(store, [1, 2, 3]);
    const deadlineError = new OcrDeadlineExceededError('deadline');
    const h = harness({
      store,
      ocrPage: async () => {
        throw deadlineError;
      },
    });
    let thrown: unknown;
    try {
      await runPdfPageLoop(h.deps, h.params);
    } catch (e) {
      thrown = e;
    }
    // yieldに変換するとretryCountを消費せず永久に繰り返しうる(進捗なしのlivelock)。
    // 一時的エラー(ETIMEDOUT)のまま投げ、handleProcessingErrorでretryCountを消費して上限で止める。
    expect(thrown).to.equal(deadlineError);
    expect(thrown).to.not.be.instanceOf(OcrRunYieldError);
    expect((deadlineError as Error & { code: string }).code).to.equal('ETIMEDOUT');
  });

  it('checkpointのreadが一時障害で失敗したら、握りつぶさずそのまま投げる(1ページ目からやり直さない)', async () => {
    const store = new FakeStore();
    seed(store, [1, 2, 3]);
    store.readError = Object.assign(new Error('storage unavailable'), { code: 503 });
    const h = harness({ store });
    let thrown: unknown;
    try {
      await runPdfPageLoop(h.deps, h.params);
    } catch (e) {
      thrown = e;
    }
    expect(thrown).to.equal(store.readError);
    expect(h.ocrCalls).to.have.length(0);
  });

  it('最後のページのOCR直後に確定の時間が足りなければ、確定せずyieldする(境界: 残り89秒はyield、90秒ちょうどは確定へ進む)', async () => {
    // 1ページ(index 11)の完了時点で、ハード期限までの残りが89秒/90秒になるようにクロックを合わせる
    for (const [remainingMs, expectYield] of [[89_000, true], [90_000, false]] as const) {
      const store = new FakeStore();
      seed(store, Array.from({ length: TOTAL - 1 }, (_, i) => i + 1)); // 1..11が保存済み、残り1ページ
      const h = harness({ store, perPageMs: 10_000 });
      // OCR前の時刻を、(ハード期限 - 残り - 1ページ分10秒) に設定する
      h.clock.now = h.params.budget!.hardCutoffMs - remainingMs - 10_000;
      let thrown: unknown;
      let res: Awaited<ReturnType<typeof runPdfPageLoop>> | undefined;
      try {
        res = await runPdfPageLoop(h.deps, h.params);
      } catch (e) {
        thrown = e;
      }
      if (expectYield) {
        expect(thrown, `残り${remainingMs}msではyieldする`).to.be.instanceOf(OcrRunYieldError);
        expect((thrown as OcrRunYieldError).pagesSaved).to.equal(TOTAL);
      } else {
        expect(thrown, `残り${remainingMs}msではyieldしない`).to.equal(undefined);
        expect(res!.pageResults).to.have.length(TOTAL);
      }
    }
  });

  it('checkpoint対象の境界: 8ページちょうどと500ページちょうどは保存し、501ページは保存しない', async () => {
    for (const [total, expectSaved] of [[OCR_CHECKPOINT_MIN_PAGES, true], [500, true], [501, false]] as const) {
      const store = new FakeStore();
      const h = harness({ store, totalPages: total, perPageMs: 1, budgetScheduleTime: null });
      // seedは使わず新規処理。expectationのtotalPagesはharnessのtotalPagesに追従する
      await runPdfPageLoop(h.deps, h.params);
      expect(store.createCalls.length > 0, `${total}ページ`).to.equal(expectSaved);
    }
  });

  it('storeが無い(入力generationが取れない)場合は、保存もlistもせず従来どおり完走する', async () => {
    const h = harness({ store: undefined, perPageMs: 1, budgetScheduleTime: null });
    const res = await runPdfPageLoop(h.deps, h.params);
    expect(res.pageResults).to.have.length(TOTAL);
    expect(res.checkpointObjectNames).to.deep.equal([]);
    expect(res.resumedFromPage).to.equal(0);
  });

  it('再開時の合計トークン数とモデル版は、保存済みページ分と新規分を合算して返す', async () => {
    const store = new FakeStore();
    // 保存済みの1〜3ページはそれぞれ input 10 / output 5
    for (const n of [1, 2, 3]) {
      store.objects.set(
        checkpointObjectName('doc1', 'run-prev', n),
        makeRecord(n, {
          page: { text: `page ${n}`, truncated: false, pageNumber: n, inputTokens: 10, outputTokens: 5 },
        })
      );
    }
    const h = harness({
      store,
      perPageMs: 1_000,
      ocrPage: async (index) => ({
        text: `page ${index + 1}`,
        inputTokens: 1,
        outputTokens: 2,
        thinkingTokens: 3,
        modelVersion: 'v1',
      }),
    });
    const res = await runPdfPageLoop(h.deps, h.params);
    // 保存済み3ページ(10/5) + 新規9ページ(1/2/3)
    expect(res.totalInputTokens).to.equal(3 * 10 + 9 * 1);
    expect(res.totalOutputTokens).to.equal(3 * 5 + 9 * 2);
    expect(res.totalThinkingTokens).to.equal(9 * 3);
    expect(res.pass1ModelVersion).to.equal('v1');
  });

  it('全ページ保存済みでOCRを呼ばずに確定へ進む場合も、モデル版を結果に引き継ぐ', async () => {
    const store = new FakeStore();
    seed(store, Array.from({ length: TOTAL }, (_, i) => i + 1));
    const h = harness({ store });
    const res = await runPdfPageLoop(h.deps, h.params);
    expect(res.pass1ModelVersion).to.equal('v1');
  });
});
