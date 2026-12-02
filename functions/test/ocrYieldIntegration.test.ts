/**
 * yield transaction / rescue transaction 統合テスト (Firebaseエミュレータ) - ADR-0033
 *
 * 長尺PDFを複数tickにまたいで処理するため、時間予算が尽きたOCR runは書類をprocessingから
 * pendingへ戻す(applyOcrYieldTransaction)。また stuck 救済(applyRescueTransaction)は、
 * 一覧取得の後に状態が変わった書類(yield・完了・再claim)を上書きしてはならない。
 *
 * 実行: firebase emulators:exec --only firestore --project ocr-yield-integration-test \
 *         'npx mocha --require ts-node/register --timeout 15000 test/ocrYieldIntegration.test.ts'
 */

// 必ず最初に import: default admin app + emulator host を先行初期化
import './helpers/initFirestoreEmulator';

import { expect } from 'chai';
import * as admin from 'firebase-admin';
import { applyOcrYieldTransaction } from '../src/ocr/ocrProcessor';
import { applyRescueTransaction } from '../src/ocr/processOCR';
import {
  MAX_RETRY_COUNT,
  STUCK_PROCESSING_THRESHOLD_MS,
  STUCK_RESCUE_PENDING_MESSAGE,
} from '../src/ocr/constants';
import { cleanupCollections } from './helpers/cleanupEmulator';

const db = admin.firestore();
const FILE_URL = 'gs://bucket/long.pdf';
const MIME = 'application/pdf';

function baseDoc(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    status: 'processing',
    ocrRunId: 'run-a',
    fileUrl: FILE_URL,
    mimeType: MIME,
    retryCount: 2,
    retryAfter: admin.firestore.Timestamp.fromMillis(Date.now() + 5 * 60_000),
    lastErrorMessage: 'previous error',
    fileName: 'long.pdf',
    customerName: '山田太郎',
    updatedAt: admin.firestore.Timestamp.fromMillis(Date.now() - 60_000),
    ...overrides,
  };
}

async function read(docId: string): Promise<FirebaseFirestore.DocumentData> {
  const snap = await db.doc(`documents/${docId}`).get();
  return snap.data() ?? {};
}

describe('applyOcrYieldTransaction 統合テスト (ADR-0033)', () => {
  beforeEach(async () => {
    await cleanupCollections(db, ['documents', 'errors']);
  });

  const expectation = { ocrRunId: 'run-a', fileUrl: FILE_URL, mimeType: MIME };

  it('所有者なら pending に戻し、retryCount・retryAfter・lastErrorMessageなど他のフィールドは変えない', async () => {
    const original = baseDoc();
    await db.doc('documents/d1').set(original);

    const outcome = await applyOcrYieldTransaction('d1', expectation);

    expect(outcome).to.equal('applied');
    const after = await read('d1');
    expect(after.status).to.equal('pending');
    expect(after.retryCount).to.equal(2);
    expect((after.retryAfter as admin.firestore.Timestamp).toMillis()).to.equal(
      (original.retryAfter as admin.firestore.Timestamp).toMillis()
    );
    expect(after.lastErrorMessage).to.equal('previous error');
    expect(after.fileName).to.equal('long.pdf');
    expect(after.customerName).to.equal('山田太郎');
    expect(after.ocrRunId).to.equal('run-a');
    expect((after.updatedAt as admin.firestore.Timestamp).toMillis()).to.be.greaterThan(
      (original.updatedAt as admin.firestore.Timestamp).toMillis()
    );
  });

  it('ocrRunIdが別runのものなら何も変えず not-owner を返す', async () => {
    const original = baseDoc({ ocrRunId: 'run-b' });
    await db.doc('documents/d2').set(original);

    expect(await applyOcrYieldTransaction('d2', expectation)).to.equal('not-owner');
    const after = await read('d2');
    expect(after.status).to.equal('processing');
    expect(after.ocrRunId).to.equal('run-b');
  });

  it('statusがprocessing以外(processed / pending)なら何も変えず not-owner を返す', async () => {
    await db.doc('documents/d3').set(baseDoc({ status: 'processed' }));
    await db.doc('documents/d4').set(baseDoc({ status: 'pending' }));

    expect(await applyOcrYieldTransaction('d3', expectation)).to.equal('not-owner');
    expect(await applyOcrYieldTransaction('d4', expectation)).to.equal('not-owner');
    expect((await read('d3')).status).to.equal('processed');
    expect((await read('d4')).status).to.equal('pending');
  });

  it('fileUrlが変わっている(入力世代のずれ)なら何も変えず not-owner を返す', async () => {
    await db.doc('documents/d5').set(baseDoc({ fileUrl: 'gs://bucket/other.pdf' }));

    expect(await applyOcrYieldTransaction('d5', expectation)).to.equal('not-owner');
    expect((await read('d5')).status).to.equal('processing');
  });

  it('書類が存在しなければ not-owner を返し、書類を作らない', async () => {
    expect(await applyOcrYieldTransaction('missing', expectation)).to.equal('not-owner');
    expect((await db.doc('documents/missing').get()).exists).to.equal(false);
  });

  it("transactionが(リトライ不能な)エラーで失敗したら 'failed' を返し、書類は processing のまま変わらない", async () => {
    await db.doc('documents/d6').set(baseDoc());
    const original = db.runTransaction.bind(db);
    // リトライ対象外のgRPCコード(7=PERMISSION_DENIED)で失敗させる(リトライの待ちを発生させない)
    (db as unknown as { runTransaction: unknown }).runTransaction = async () => {
      throw Object.assign(new Error('simulated permission denied'), { code: 7 });
    };
    let outcome: string;
    try {
      outcome = await applyOcrYieldTransaction('d6', expectation);
    } finally {
      (db as unknown as { runTransaction: unknown }).runTransaction = original;
    }
    expect(outcome).to.equal('failed');
    const after = await read('d6');
    expect(after.status).to.equal('processing');
    expect(after.retryCount).to.equal(2);
  });

  it('yield後も processedAt など並び順に使うフィールドは変わらない(待ち行列の位置を保つ)', async () => {
    const processedAt = admin.firestore.Timestamp.fromMillis(Date.now() - 3_600_000);
    await db.doc('documents/d7').set(baseDoc({ processedAt }));
    expect(await applyOcrYieldTransaction('d7', expectation)).to.equal('applied');
    const after = await read('d7');
    expect((after.processedAt as admin.firestore.Timestamp).toMillis()).to.equal(processedAt.toMillis());
  });
});

describe('applyRescueTransaction 統合テスト (ADR-0033: transaction内の再確認)', () => {
  beforeEach(async () => {
    await cleanupCollections(db, ['documents', 'errors']);
  });

  const staleMs = Date.now() - STUCK_PROCESSING_THRESHOLD_MS - 60_000;
  const thresholdMs = (): number => Date.now() - STUCK_PROCESSING_THRESHOLD_MS;

  it('滞留したprocessingは、retryAfterを設定してpendingへ戻す(reset)', async () => {
    const r0 = baseDoc({ updatedAt: admin.firestore.Timestamp.fromMillis(staleMs), retryCount: 0 });
    delete r0.retryAfter; // 救済前はretryAfterが無い状態から始める
    await db.doc('documents/r0').set(r0);
    const before = Date.now();
    expect(await applyRescueTransaction(db.doc('documents/r0'), thresholdMs())).to.equal('reset');
    const after = await read('r0');
    expect((after.retryAfter as admin.firestore.Timestamp).toMillis()).to.be.greaterThan(before);
  });

  it('滞留したprocessingは、retryCountを+1してpendingへ戻す(reset)', async () => {
    await db.doc('documents/r1').set(
      baseDoc({ updatedAt: admin.firestore.Timestamp.fromMillis(staleMs), retryCount: 1 })
    );

    const outcome = await applyRescueTransaction(db.doc('documents/r1'), thresholdMs());

    expect(outcome).to.equal('reset');
    const after = await read('r1');
    expect(after.status).to.equal('pending');
    expect(after.retryCount).to.equal(2);
    expect(after.lastErrorMessage).to.equal(STUCK_RESCUE_PENDING_MESSAGE);
    expect(after.fileName).to.equal('long.pdf');
  });

  it('リトライ上限に達する滞留は、error確定する(fatal)', async () => {
    await db.doc('documents/r2').set(
      baseDoc({
        updatedAt: admin.firestore.Timestamp.fromMillis(staleMs),
        retryCount: MAX_RETRY_COUNT - 1,
      })
    );

    expect(await applyRescueTransaction(db.doc('documents/r2'), thresholdMs())).to.equal('fatal');
    const after = await read('r2');
    expect(after.status).to.equal('error');
    expect(after.retryCount).to.equal(MAX_RETRY_COUNT);
  });

  it('一覧取得の後にyieldでpendingへ戻っていた書類には、retryCountを加算せず何も更新しない(noop)', async () => {
    const original = baseDoc({
      status: 'pending',
      updatedAt: admin.firestore.Timestamp.fromMillis(staleMs),
      retryCount: 1,
    });
    await db.doc('documents/r3').set(original);

    expect(await applyRescueTransaction(db.doc('documents/r3'), thresholdMs())).to.equal('noop');
    const after = await read('r3');
    expect(after.status).to.equal('pending');
    expect(after.retryCount).to.equal(1);
    expect(after.lastErrorMessage).to.equal('previous error');
  });

  it('完了(processed)した書類は上書きしない(noop)', async () => {
    await db.doc('documents/r4').set(
      baseDoc({ status: 'processed', updatedAt: admin.firestore.Timestamp.fromMillis(staleMs) })
    );

    expect(await applyRescueTransaction(db.doc('documents/r4'), thresholdMs())).to.equal('noop');
    expect((await read('r4')).status).to.equal('processed');
  });

  it('再claimされて新しいupdatedAtを持つprocessingは上書きしない(noop)', async () => {
    await db.doc('documents/r5').set(
      baseDoc({ updatedAt: admin.firestore.Timestamp.fromMillis(Date.now() - 1000), retryCount: 0 })
    );

    expect(await applyRescueTransaction(db.doc('documents/r5'), thresholdMs())).to.equal('noop');
    const after = await read('r5');
    expect(after.status).to.equal('processing');
    expect(after.retryCount).to.equal(0);
  });

  it('閾値ちょうど(updatedAt === 閾値)は対象外(noop)、閾値より1ms古ければ対象(reset)', async () => {
    const t = Date.now() - STUCK_PROCESSING_THRESHOLD_MS;
    await db.doc('documents/r6').set(baseDoc({ updatedAt: admin.firestore.Timestamp.fromMillis(t) }));
    await db.doc('documents/r7').set(baseDoc({ updatedAt: admin.firestore.Timestamp.fromMillis(t - 1) }));

    expect(await applyRescueTransaction(db.doc('documents/r6'), t)).to.equal('noop');
    expect(await applyRescueTransaction(db.doc('documents/r7'), t)).to.equal('reset');
  });

  it('書類が存在しなければ noop(書類を作らない)', async () => {
    expect(await applyRescueTransaction(db.doc('documents/missing'), thresholdMs())).to.equal('noop');
    expect((await db.doc('documents/missing').get()).exists).to.equal(false);
  });
});
