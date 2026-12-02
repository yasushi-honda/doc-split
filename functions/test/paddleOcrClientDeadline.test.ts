/**
 * paddleOcrClient.ts: ハード期限(deadlineMs)対応のテスト (ADR-0033)
 *
 * 長尺PDFを複数tickに分けて処理するため、PaddleOCR呼出しの各試行のタイムアウトとバックオフを
 * tickの残り時間で制限し、期限に達したら OcrDeadlineExceededError で打ち切ることを検証する。
 * (期限を渡さない従来の呼出しの挙動は paddleOcrClient.test.ts が固定している)
 */

import { expect } from 'chai';
import { ocrWithPaddle, type PaddleOcrDeps } from '../src/ocr/paddleOcrClient';
import { OcrDeadlineExceededError } from '../src/ocr/ocrCheckpoint';
import { isTransientError } from '../src/utils/retry';

const CONFIG = { serviceUrl: 'https://paddle-ocr.example.run.app', requestTimeoutMs: 10_000 };

const OK_BODY = {
  text: 'ok',
  pages: ['ok'],
  pageCount: 1,
  engine: 'paddleocr',
  modelVersion: 'v1',
  processingMs: 5,
};

function okResponse(): Response {
  return new Response(JSON.stringify(OK_BODY), { status: 200, headers: { 'Content-Type': 'application/json' } });
}

function deps(overrides: Partial<PaddleOcrDeps>): PaddleOcrDeps {
  return {
    config: CONFIG,
    getAuthHeaders: async () => ({ Authorization: 'Bearer t' }),
    retryConfig: { maxRetries: 3, initialDelayMs: 1, maxDelayMs: 5, backoffMultiplier: 1 },
    minAttemptMs: 10,
    ...overrides,
  };
}

describe('paddleOcrClient: deadlineMs (ADR-0033)', () => {
  it('期限が十分先なら、通常どおり成功する', async () => {
    const res = await ocrWithPaddle(
      Buffer.from('x'),
      'application/pdf',
      1,
      deps({ deadlineMs: Date.now() + 60_000, fetchImpl: (async () => okResponse()) as typeof fetch })
    );
    expect(res.text).to.equal('ok');
  });

  it('最初の試行の前に期限(残り時間が最低試行時間未満)に達していたら、fetchせずOcrDeadlineExceededErrorを投げる', async () => {
    let fetchCalls = 0;
    let thrown: unknown;
    try {
      await ocrWithPaddle(
        Buffer.from('x'),
        'application/pdf',
        1,
        deps({
          deadlineMs: Date.now() + 5, // 残り5ms < minAttemptMs(10ms)
          fetchImpl: (async () => {
            fetchCalls++;
            return okResponse();
          }) as typeof fetch,
        })
      );
    } catch (e) {
      thrown = e;
    }
    expect(thrown).to.be.instanceOf(OcrDeadlineExceededError);
    expect(fetchCalls).to.equal(0);
  });

  it('OcrDeadlineExceededErrorは一時的エラーとして分類される(handleProcessingErrorでpending再試行になる)', () => {
    expect(isTransientError(new OcrDeadlineExceededError('x'))).to.equal(true);
  });

  it('各試行のタイムアウトは残り時間で制限され、期限後は再試行せずに打ち切る', async () => {
    let fetchCalls = 0;
    const started = Date.now();
    let thrown: unknown;
    try {
      await ocrWithPaddle(
        Buffer.from('x'),
        'application/pdf',
        1,
        deps({
          deadlineMs: started + 200, // requestTimeoutMs(10秒)より遥かに短い
          fetchImpl: ((_input: unknown, init?: RequestInit) => {
            fetchCalls++;
            return new Promise((_resolve, reject) => {
              init!.signal!.addEventListener('abort', () => reject(init!.signal!.reason));
            });
          }) as typeof fetch,
        })
      );
    } catch (e) {
      thrown = e;
    }
    expect(thrown).to.be.instanceOf(OcrDeadlineExceededError);
    expect(fetchCalls).to.equal(1);
    expect(Date.now() - started).to.be.lessThan(2000);
  });

  it('バックオフ待ちの間に期限を過ぎたら、次の試行をせずに打ち切る', async () => {
    let fetchCalls = 0;
    let thrown: unknown;
    try {
      await ocrWithPaddle(
        Buffer.from('x'),
        'application/pdf',
        1,
        deps({
          retryConfig: { maxRetries: 3, initialDelayMs: 300, maxDelayMs: 300, backoffMultiplier: 1 },
          deadlineMs: Date.now() + 100,
          fetchImpl: (async () => {
            fetchCalls++;
            return new Response(JSON.stringify({}), { status: 503 });
          }) as typeof fetch,
        })
      );
    } catch (e) {
      thrown = e;
    }
    expect(thrown).to.be.instanceOf(OcrDeadlineExceededError);
    expect(fetchCalls).to.equal(1);
  });

  it('最終試行で期限由来のタイムアウトになった場合も、通常のETIMEDOUTではなくOcrDeadlineExceededErrorにする(リトライを消費しない)', async () => {
    let thrown: unknown;
    try {
      await ocrWithPaddle(
        Buffer.from('x'),
        'application/pdf',
        1,
        deps({
          retryConfig: { maxRetries: 0, initialDelayMs: 1, maxDelayMs: 5, backoffMultiplier: 1 },
          deadlineMs: Date.now() + 150,
          fetchImpl: ((_input: unknown, init?: RequestInit) =>
            new Promise((_resolve, reject) => {
              init!.signal!.addEventListener('abort', () => reject(init!.signal!.reason));
            })) as typeof fetch,
        })
      );
    } catch (e) {
      thrown = e;
    }
    expect(thrown).to.be.instanceOf(OcrDeadlineExceededError);
  });

  it('期限とは無関係な通常のタイムアウト(requestTimeoutMsの方が先)は、従来どおりETIMEDOUTの一時的エラーのまま', async () => {
    let thrown: unknown;
    try {
      await ocrWithPaddle(
        Buffer.from('x'),
        'application/pdf',
        1,
        deps({
          config: { serviceUrl: CONFIG.serviceUrl, requestTimeoutMs: 100 },
          retryConfig: { maxRetries: 0, initialDelayMs: 1, maxDelayMs: 5, backoffMultiplier: 1 },
          deadlineMs: Date.now() + 60_000,
          fetchImpl: ((_input: unknown, init?: RequestInit) =>
            new Promise((_resolve, reject) => {
              init!.signal!.addEventListener('abort', () => reject(init!.signal!.reason));
            })) as typeof fetch,
        })
      );
    } catch (e) {
      thrown = e;
    }
    expect(thrown).to.not.be.instanceOf(OcrDeadlineExceededError);
    expect((thrown as Error & { code?: string }).code).to.equal('ETIMEDOUT');
  });

  it('認証(IDトークン取得)に時間がかかって期限を過ぎたら、fetchせずに打ち切る', async () => {
    let fetchCalls = 0;
    const started = Date.now();
    let thrown: unknown;
    try {
      await ocrWithPaddle(
        Buffer.from('x'),
        'application/pdf',
        1,
        deps({
          deadlineMs: started + 100,
          // 認証が期限(100ms)を超えて遅れる
          getAuthHeaders: async () => {
            await new Promise((r) => setTimeout(r, 400));
            return { Authorization: 'Bearer slow' };
          },
          fetchImpl: (async () => {
            fetchCalls++;
            return okResponse();
          }) as typeof fetch,
        })
      );
    } catch (e) {
      thrown = e;
    }
    expect(thrown).to.be.instanceOf(OcrDeadlineExceededError);
    expect(fetchCalls).to.equal(0);
    // 認証の完了(400ms)を待たず、期限付近で打ち切る
    expect(Date.now() - started).to.be.lessThan(350);
  });

  it('レスポンス本文の読み取り中に期限由来のタイムアウトが起きたら、OcrDeadlineExceededErrorにする(2xx)', async () => {
    let thrown: unknown;
    try {
      await ocrWithPaddle(
        Buffer.from('x'),
        'application/pdf',
        1,
        deps({
          retryConfig: { maxRetries: 0, initialDelayMs: 1, maxDelayMs: 5, backoffMultiplier: 1 },
          deadlineMs: Date.now() + 5_000,
          fetchImpl: (async () =>
            ({
              ok: true,
              status: 200,
              json: () => Promise.reject(new DOMException('The operation was aborted due to timeout', 'TimeoutError')),
            }) as unknown as Response) as typeof fetch,
        })
      );
    } catch (e) {
      thrown = e;
    }
    expect(thrown).to.be.instanceOf(OcrDeadlineExceededError);
  });

  it('レスポンス本文の読み取り中の通常のタイムアウト(期限とは無関係)は、従来どおりETIMEDOUTの一時的エラー', async () => {
    let thrown: unknown;
    try {
      await ocrWithPaddle(
        Buffer.from('x'),
        'application/pdf',
        1,
        deps({
          config: { serviceUrl: CONFIG.serviceUrl, requestTimeoutMs: 100 },
          retryConfig: { maxRetries: 0, initialDelayMs: 1, maxDelayMs: 5, backoffMultiplier: 1 },
          deadlineMs: Date.now() + 60_000,
          fetchImpl: (async () =>
            ({
              ok: true,
              status: 200,
              json: () => Promise.reject(new DOMException('timeout', 'TimeoutError')),
            }) as unknown as Response) as typeof fetch,
        })
      );
    } catch (e) {
      thrown = e;
    }
    expect(thrown).to.not.be.instanceOf(OcrDeadlineExceededError);
    expect((thrown as Error & { code?: string }).code).to.equal('ETIMEDOUT');
  });

  it('非2xxのレスポンス本文の読み取り中に期限由来のタイムアウトが起きたら、OcrDeadlineExceededErrorにする', async () => {
    let thrown: unknown;
    try {
      await ocrWithPaddle(
        Buffer.from('x'),
        'application/pdf',
        1,
        deps({
          retryConfig: { maxRetries: 0, initialDelayMs: 1, maxDelayMs: 5, backoffMultiplier: 1 },
          deadlineMs: Date.now() + 5_000,
          fetchImpl: (async () =>
            ({
              ok: false,
              status: 500,
              json: () => Promise.reject(new DOMException('timeout', 'TimeoutError')),
            }) as unknown as Response) as typeof fetch,
        })
      );
    } catch (e) {
      thrown = e;
    }
    expect(thrown).to.be.instanceOf(OcrDeadlineExceededError);
  });
});
