/**
 * searchDocuments: 完全一致優先 (contract: 2) の統合テスト (Firestore emulator)
 *
 * かなめ様の相談①②への対応: 検索語が、候補の2文字断片のどれか1つに当たっただけで一致扱いに
 * なり(「ピース」→「ピス」、「クリニック」→「クリ」「ニッ」…)、無関係な書類が大量に出ていた。
 * 語全体が利用者名・事業所名・書類種別・ファイル名のいずれかに含まれる書類だけを返し、
 * 確認できた範囲に1件も無いときだけ従来の緩い一致にフォールバックする。
 *
 * 索引は本番の processSearchIndexTrigger 経由で作る(手書きの posting では、実際の
 * トークン生成・長音除去の影響を再現できないため)。
 *
 * 実行: firebase emulators:exec --only firestore --project search-exact-match-test \
 *         'cd functions && npx mocha --require ts-node/register --timeout 60000 test/searchDocumentsExactMatchIntegration.test.ts'
 */

import './helpers/initFirestoreEmulator';

import { expect } from 'chai';
import * as admin from 'firebase-admin';
import functionsTest from 'firebase-functions-test';
import { searchDocuments, invalidateSearchCache, scanForExactMatches } from '../src/search/searchDocuments';
import * as officialNameQuery from '../src/search/officialNameQuery';
const { invalidateOfficialNameCache } = officialNameQuery;
import { processSearchIndexTrigger } from '../src/search/searchIndexer';
import { cleanupCollections } from './helpers/cleanupEmulator';

const test = functionsTest();
const wrapped = test.wrap(searchDocuments);
const db = admin.firestore();
const COLLECTIONS_TO_CLEAN: readonly string[] = ['documents', 'users', 'search_index', 'masters/customers/items'];
const UID = 'test-user-exact-match';

interface SeedInput {
  customerId?: string;
  customerName?: string;
  officeName?: string;
  documentType?: string;
  fileName?: string;
  status?: string;
  isSplitSource?: boolean;
  fileDate?: Date | null;
  processedAtMs?: number;
}

/** 書類を作り、本番のトリガー(processSearchIndexTrigger)で索引する */
async function seedIndexed(docId: string, input: SeedInput): Promise<void> {
  const data: Record<string, unknown> = {
    fileName: input.fileName ?? `${docId}.pdf`,
    customerName: input.customerName ?? '',
    ...(input.customerId ? { customerId: input.customerId } : {}),
    officeName: input.officeName ?? '',
    documentType: input.documentType ?? '',
    fileDate: input.fileDate === undefined ? null : input.fileDate === null ? null : admin.firestore.Timestamp.fromDate(input.fileDate),
    processedAt: admin.firestore.Timestamp.fromMillis(input.processedAtMs ?? 1_700_000_000_000),
    status: input.status ?? 'processed',
    ...(input.isSplitSource ? { isSplitSource: true } : {}),
  };
  await db.doc(`documents/${docId}`).set(data);
  await processSearchIndexTrigger(docId, undefined, data);
}

interface SearchResponse {
  documents: Array<{ id: string; officeName: string; customerName: string; customerId?: string; fileName: string }>;
  total: number;
  hasMore: boolean;
  truncated?: boolean;
  actualMatchedCount?: number;
  matchMode?: 'exact' | 'fuzzy';
  scanComplete?: boolean;
  resultSetId?: string;
}

async function search(query: string, opts: { contract?: number; limit?: number; offset?: number; noCache?: boolean } = {}): Promise<SearchResponse> {
  const request = {
    auth: { uid: UID, token: {} },
    data: { query, limit: opts.limit ?? 50, offset: opts.offset ?? 0, ...(opts.contract !== undefined ? { contract: opts.contract } : {}), ...(opts.noCache ? { noCache: true } : {}) },
    rawRequest: {},
  } as unknown as Parameters<typeof wrapped>[0];
  return (await wrapped(request)) as unknown as SearchResponse;
}

const ids = (r: SearchResponse): string[] => r.documents.map((d) => d.id).sort();

describe('searchDocuments 完全一致優先 (contract: 2)', () => {
  beforeEach(async () => {
    await cleanupCollections(db, COLLECTIONS_TO_CLEAN);
    invalidateSearchCache();
    invalidateOfficialNameCache();
    await db.doc(`users/${UID}`).set({ email: 'u@example.com', role: 'user' });
  });

  describe('① ② 語全体が含まれる書類だけを返す', () => {
    it('「北名古屋クリニック」: 事業所名「正翔会クリニック」は候補に上がっても返らない', async () => {
      await seedIndexed('kita', { officeName: '北名古屋クリニック' });
      await seedIndexed('sho', { officeName: '正翔会クリニック' });

      const r = await search('北名古屋クリニック', { contract: 2 });

      expect(ids(r)).to.deep.equal(['kita']);
      expect(r.matchMode).to.equal('exact');
      expect(r.scanComplete).to.equal(true);
      expect(r.truncated).to.equal(undefined);
      expect(r.actualMatchedCount).to.equal(undefined);
    });

    it('「正翔会クリニック」: 同様に該当だけ', async () => {
      await seedIndexed('kita', { officeName: '北名古屋クリニック' });
      await seedIndexed('sho', { officeName: '正翔会クリニック' });

      const r = await search('正翔会クリニック', { contract: 2 });

      expect(ids(r)).to.deep.equal(['sho']);
      expect(r.matchMode).to.equal('exact');
    });

    it('「ピース」: 事業所名「ピース居宅介護支援事業所」だけ。長音を除いた「ピス…」は返らない', async () => {
      await seedIndexed('peace', { officeName: 'ピース居宅介護支援事業所' });
      await seedIndexed('pisu', { officeName: 'ピス居宅介護支援事業所' });

      const r = await search('ピース', { contract: 2 });

      expect(ids(r)).to.deep.equal(['peace']);
      expect(r.matchMode).to.equal('exact');
    });

    it('「ニック」: 別の語の一部でもある「クリニック」の書類は、語全体として含まれるので返る(仕様の明文化)', async () => {
      await seedIndexed('clinic', { officeName: '北名古屋クリニック' });
      await seedIndexed('other', { officeName: '正翔会デイサービス' });

      const r = await search('ニック', { contract: 2 });

      expect(ids(r)).to.deep.equal(['clinic']);
    });

    it('複数語はAND: 語ごとに別のフィールドで一致していてもよい', async () => {
      await seedIndexed('a', { customerName: '山田太郎', officeName: '北名古屋クリニック' });
      await seedIndexed('b', { customerName: '山田花子', officeName: '正翔会クリニック' });

      const r = await search('山田太郎 北名古屋クリニック', { contract: 2 });

      expect(ids(r)).to.deep.equal(['a']);
      expect(r.matchMode).to.equal('exact');
    });

    it('候補用トークンを持たない1文字語も照合する: 「ピース 東」は「ピース西」を完全一致にしない', async () => {
      await seedIndexed('west', { officeName: 'ピース西' });
      await seedIndexed('east', { officeName: 'ピース東' });

      const r = await search('ピース 東', { contract: 2 });

      expect(ids(r)).to.deep.equal(['east']);
      expect(r.matchMode).to.equal('exact');
    });

    it('半角カナ・長音の表記差は照合で揃える(検索語「ピ-ス」でも事業所名「ピース」に一致)', async () => {
      await seedIndexed('peace', { officeName: 'ピース居宅介護支援事業所' });
      await seedIndexed('pisu', { officeName: 'ピス居宅介護支援事業所' });

      const r = await search('ピ-ス', { contract: 2 });

      expect(ids(r)).to.deep.equal(['peace']);
    });

    it('半角カナ「ﾋﾟｰｽ」・別種のダッシュ「ピ—ス」でも、全角の事業所名「ピース」を候補に拾って一致する(codex review P2)', async () => {
      await seedIndexed('peace', { officeName: 'ピース居宅介護支援事業所' });
      await seedIndexed('pisu', { officeName: 'ピス居宅介護支援事業所' });

      for (const q of ['ﾋﾟｰｽ', 'ピ—ス']) {
        const r = await search(q, { contract: 2 });
        expect(ids(r), q).to.deep.equal(['peace']);
        expect(r.matchMode, q).to.equal('exact');
      }
    });
  });

  describe('完全一致が0件のときだけ従来の緩い一致にフォールバックする', () => {
    it('語全体を含む書類が無ければ、候補全件を従来どおり返し matchMode=fuzzy', async () => {
      // 検索語「北名古屋クリニック」を丸ごとは含まないが、断片「クリニック」を含む書類
      await seedIndexed('sho', { officeName: '正翔会クリニック' });
      await seedIndexed('ka', { officeName: '春日井クリニック' });

      const r = await search('北名古屋クリニック', { contract: 2 });

      expect(ids(r)).to.deep.equal(['ka', 'sho']);
      expect(r.matchMode).to.equal('fuzzy');
      expect(r.scanComplete).to.equal(true);
    });

    it('分割元(status=split)は完全一致があっても、フォールバックでも返らない', async () => {
      await seedIndexed('split-src', { officeName: '北名古屋クリニック' });
      await db.doc('documents/split-src').update({ status: 'split' });

      const r = await search('北名古屋クリニック', { contract: 2 });

      expect(r.documents).to.have.length(0);
    });

    it('isSplitSource=true が残ったままの書類(再処理で processed に戻った分割元)は返らない', async () => {
      await seedIndexed('flagged', { officeName: '北名古屋クリニック', isSplitSource: true });
      await seedIndexed('normal', { officeName: '北名古屋クリニック' });

      const r = await search('北名古屋クリニック', { contract: 2 });

      expect(ids(r)).to.deep.equal(['normal']);
    });
  });

  describe('候補が500件を超える場合(トークン1つの語)でも、唯一の完全一致を取りこぼさない', () => {
    it('「ピース」: 「ピス…」が600件あり、唯一の「ピース…」が候補の末尾側でも exact で返る', async () => {
      const batch = db.batch();
      // 索引は processSearchIndexTrigger 経由で作るため、まず書類を一括投入してからトリガーを回す
      const idsList: string[] = [];
      for (let i = 0; i < 600; i++) {
        const id = `pisu-${String(i).padStart(4, '0')}`;
        idsList.push(id);
        batch.set(db.doc(`documents/${id}`), {
          fileName: `${id}.pdf`, customerName: '', officeName: `ピス事業所${i}`, documentType: '',
          fileDate: null, processedAt: admin.firestore.Timestamp.fromMillis(1_700_000_000_000), status: 'processed',
        });
      }
      await batch.commit();
      for (const id of idsList) {
        const snap = await db.doc(`documents/${id}`).get();
        await processSearchIndexTrigger(id, undefined, snap.data());
      }
      // 唯一の完全一致。docId は昇順の最後(同点なら末尾に回る)
      await seedIndexed('zzz-peace', { officeName: 'ピース居宅' });

      const r = await search('ピース', { contract: 2 });

      expect(ids(r)).to.deep.equal(['zzz-peace']);
      expect(r.matchMode).to.equal('exact');
      expect(r.scanComplete).to.equal(true); // 601件 <= MAX_MATCH_SCAN
    });
  });

  describe('契約バージョン(旧クライアントとの互換)', () => {
    it('contract なしは従来どおり(語内OR。matchMode/scanComplete/resultSetId を返さない)', async () => {
      await seedIndexed('kita', { officeName: '北名古屋クリニック' });
      await seedIndexed('sho', { officeName: '正翔会クリニック' });

      const r = await search('北名古屋クリニック');

      expect(ids(r)).to.deep.equal(['kita', 'sho']);
      expect(r.matchMode).to.equal(undefined);
      expect(r.scanComplete).to.equal(undefined);
      expect(r.resultSetId).to.equal(undefined);
    });

    it('新旧のキャッシュが混ざらない(同じ検索語・limit・offsetでも contract ごとに別結果)', async () => {
      await seedIndexed('kita', { officeName: '北名古屋クリニック' });
      await seedIndexed('sho', { officeName: '正翔会クリニック' });

      const legacy = await search('北名古屋クリニック');
      const exact = await search('北名古屋クリニック', { contract: 2 });
      const legacyAgain = await search('北名古屋クリニック');

      expect(ids(legacy)).to.deep.equal(['kita', 'sho']);
      expect(ids(exact)).to.deep.equal(['kita']);
      expect(ids(legacyAgain)).to.deep.equal(['kita', 'sho']);
    });

    it('旧クライアント向けでも、isSplitSource=true が残った分割元は返さない', async () => {
      await seedIndexed('flagged', { officeName: '北名古屋クリニック', isSplitSource: true });
      await seedIndexed('normal', { officeName: '北名古屋クリニック' });

      const r = await search('北名古屋クリニック');

      expect(ids(r)).to.deep.equal(['normal']);
    });
  });

  describe('ページ送りと結果集合の識別子 (resultSetId)', () => {
    it('同じ結果集合なら、全ページで同じ resultSetId を返す。ページを足すと重複・欠落なく全件になる', async () => {
      for (let i = 0; i < 5; i++) {
        await seedIndexed(`k-${i}`, { officeName: '北名古屋クリニック', processedAtMs: 1_700_000_000_000 + i });
      }

      const p1 = await search('北名古屋クリニック', { contract: 2, limit: 2, offset: 0 });
      const p2 = await search('北名古屋クリニック', { contract: 2, limit: 2, offset: 2 });
      const p3 = await search('北名古屋クリニック', { contract: 2, limit: 2, offset: 4 });

      expect(p1.resultSetId).to.be.a('string').and.not.equal('');
      expect(p2.resultSetId).to.equal(p1.resultSetId);
      expect(p3.resultSetId).to.equal(p1.resultSetId);
      expect([...p1.documents, ...p2.documents, ...p3.documents].map((d) => d.id).sort())
        .to.deep.equal(['k-0', 'k-1', 'k-2', 'k-3', 'k-4']);
      expect(p1.hasMore).to.equal(true);
      expect(p3.hasMore).to.equal(false);
    });

    it('結果集合が変わると resultSetId が変わる(書類が増えた場合)', async () => {
      await seedIndexed('k-0', { officeName: '北名古屋クリニック' });
      const before = await search('北名古屋クリニック', { contract: 2 });

      await seedIndexed('k-1', { officeName: '北名古屋クリニック' });
      invalidateSearchCache();
      const after = await search('北名古屋クリニック', { contract: 2 });

      expect(after.resultSetId).to.not.equal(before.resultSetId);
    });
  });

  describe('noCache(ページ間の食い違いからの取り直し)', () => {
    it('noCache=true はサーバーのページ別キャッシュを読まず、最新の結果集合(別の resultSetId)を返す。通常の呼び出しはキャッシュのまま', async () => {
      await seedIndexed('k-0', { officeName: '北名古屋クリニック' });
      const cached = await search('北名古屋クリニック', { contract: 2 });

      // キャッシュを消さずに書類が増える(別インスタンスで増えた状況の再現)
      await seedIndexed('k-1', { officeName: '北名古屋クリニック' });
      // seedIndexed は索引更新を直接呼ぶためキャッシュは消えない(invalidateSearchCache は呼ばない)
      const stale = await search('北名古屋クリニック', { contract: 2 });
      expect(ids(stale)).to.deep.equal(['k-0']); // キャッシュ済み
      expect(stale.resultSetId).to.equal(cached.resultSetId);

      const fresh = await search('北名古屋クリニック', { contract: 2, noCache: true });
      expect(ids(fresh)).to.deep.equal(['k-0', 'k-1']);
      expect(fresh.resultSetId).to.not.equal(cached.resultSetId);

      // 取り直した結果はキャッシュに書き戻される
      const after = await search('北名古屋クリニック', { contract: 2 });
      expect(after.resultSetId).to.equal(fresh.resultSetId);
    });

    it('contract なし(旧クライアント)では noCache は無視される', async () => {
      await seedIndexed('k-0', { officeName: '北名古屋クリニック' });
      await search('北名古屋クリニック');
      await seedIndexed('k-1', { officeName: '北名古屋クリニック' });

      const r = await search('北名古屋クリニック', { noCache: true });

      expect(ids(r)).to.deep.equal(['k-0']); // 従来どおりキャッシュ
    });
  });

  describe('日付語との混在・日付語以外が索引用トークンを持たない検索', () => {
    it('「北名古屋クリニック 2026」: 日付(2026年)に合う完全一致だけ。範囲外の完全一致は返らない', async () => {
      await seedIndexed('in2026', { officeName: '北名古屋クリニック', fileDate: new Date(2026, 5, 1) });
      await seedIndexed('in2025', { officeName: '北名古屋クリニック', fileDate: new Date(2025, 5, 1) });
      await seedIndexed('other2026', { officeName: '正翔会クリニック', fileDate: new Date(2026, 5, 1) });

      const r = await search('北名古屋クリニック 2026', { contract: 2 });

      expect(ids(r)).to.deep.equal(['in2026']);
      expect(r.matchMode).to.equal('exact');
    });

    it('日付に合う書類が完全一致しなければ、日付範囲内の候補だけをフォールバックで返す(範囲外の完全一致は返らない)', async () => {
      await seedIndexed('only2025', { officeName: '北名古屋クリニック', fileDate: new Date(2025, 5, 1) });
      await seedIndexed('sho2026', { officeName: '正翔会クリニック', fileDate: new Date(2026, 5, 1) });

      const r = await search('北名古屋クリニック 2026', { contract: 2 });

      expect(ids(r)).to.deep.equal(['sho2026']);
      expect(r.matchMode).to.equal('fuzzy');
    });

    it('「2026 東」: 日付以外の語が索引用トークンを持たないため照合できない。日付だけで答え、fuzzy として返す', async () => {
      await seedIndexed('d2026', { officeName: '正翔会クリニック', fileDate: new Date(2026, 5, 1) });

      const r = await search('2026 東', { contract: 2 });

      expect(ids(r)).to.deep.equal(['d2026']);
      expect(r.matchMode).to.equal('fuzzy');
      expect(r.scanComplete).to.equal(true);
    });

    it('旧クライアント(contract なし)の「2026 東」は従来どおり日付だけ(matchMode を付けない)', async () => {
      await seedIndexed('d2026', { officeName: '正翔会クリニック', fileDate: new Date(2026, 5, 1) });

      const r = await search('2026 東');

      expect(ids(r)).to.deep.equal(['d2026']);
      expect(r.matchMode).to.equal(undefined);
    });
  });

  describe('走査上限(scanForExactMatches の maxScan)', () => {
    async function seedPlain(docId: string, officeName: string): Promise<void> {
      await db.doc(`documents/${docId}`).set({
        fileName: `${docId}.pdf`, customerName: '', officeName, documentType: '', fileDate: null,
        processedAt: admin.firestore.Timestamp.fromMillis(1_700_000_000_000), status: 'processed',
      });
    }

    it('網羅率の高い候補から先に照合する: 上限内に完全一致があれば見つかり、候補が上限を超えるので scanComplete=false', async () => {
      await seedPlain('hit', 'ピース居宅');
      await seedPlain('m1', 'ピス1');
      await seedPlain('m2', 'ピス2');
      await seedPlain('m3', 'ピス3');

      const scan = await scanForExactMatches(
        [
          { docId: 'm1', score: 5, coverage: 1 },
          { docId: 'm2', score: 5, coverage: 1 },
          { docId: 'hit', score: 1, coverage: 3 }, // 網羅率が高いので先に照合される
          { docId: 'm3', score: 5, coverage: 1 },
        ],
        ['ピース'],
        null,
        2
      );

      expect(scan.matches.map((m) => m.docId)).to.deep.equal(['hit']);
      expect(scan.scanComplete).to.equal(false);
    });

    it('完全一致が上限の外にあれば見つからず、scanComplete=false(「一致なし」と断定しない)', async () => {
      await seedPlain('hit', 'ピース居宅');
      await seedPlain('m1', 'ピス1');
      await seedPlain('m2', 'ピス2');

      const scan = await scanForExactMatches(
        [
          { docId: 'm1', score: 5, coverage: 3 },
          { docId: 'm2', score: 5, coverage: 3 },
          { docId: 'hit', score: 1, coverage: 1 },
        ],
        ['ピース'],
        null,
        2
      );

      expect(scan.matches).to.have.length(0);
      expect(scan.scanComplete).to.equal(false);
    });

    it('候補数がちょうど上限なら scanComplete=true。同順位は score降順→docId昇順で決定的', async () => {
      await seedPlain('b', 'ピース2');
      await seedPlain('a', 'ピース1');

      const scan = await scanForExactMatches(
        [
          { docId: 'b', score: 1, coverage: 1 },
          { docId: 'a', score: 1, coverage: 1 },
        ],
        ['ピース'],
        null,
        2
      );

      expect(scan.scanComplete).to.equal(true);
      expect(scan.matches.map((m) => m.docId)).to.deep.equal(['a', 'b']); // 取得順 = 照合順(docId昇順)
    });

    it('存在しない書類(孤児)・分割元は結果に含めない', async () => {
      await seedPlain('ok', 'ピース居宅');
      await seedPlain('split', 'ピース居宅');
      await db.doc('documents/split').update({ status: 'split' });

      const scan = await scanForExactMatches(
        [
          { docId: 'ok', score: 1, coverage: 1 },
          { docId: 'split', score: 1, coverage: 1 },
          { docId: 'ghost', score: 1, coverage: 1 },
        ],
        ['ピース'],
        null
      );

      expect(scan.matches.map((m) => m.docId)).to.deep.equal(['ok']);
    });
  });

  describe('利用者の正式表記(ADR-0034)', () => {
    // 「惠」「澤」は変換表で寄る字だが、検索の照合は変換表を通さないため、正式表記の読み替えが要る
    async function seedMaster(id: string, name: string, officialName?: string): Promise<void> {
      await db.doc(`masters/customers/items/${id}`).set({ name, ...(officialName ? { officialName } : {}) });
    }

    beforeEach(async () => {
      await seedMaster('cust-a', '沢村恵', '澤村 惠');
      await seedMaster('cust-b', '沢田一郎');
      await seedIndexed('a1', { customerId: 'cust-a', customerName: '沢村恵', officeName: '北事業所' });
      await seedIndexed('b1', { customerId: 'cust-b', customerName: '沢田一郎', officeName: '南事業所' });
    });

    for (const query of ['澤村', '澤村惠', '澤村 惠', '沢村', '沢村恵']) {
      it(`「${query}」で本人の書類が完全一致で返り、customerIdが付く`, async () => {
        const r = await search(query, { contract: 2 });

        expect(ids(r)).to.deep.equal(['a1']);
        expect(r.matchMode).to.equal('exact');
        expect(r.documents[0]!.customerId).to.equal('cust-a');
      });
    }

    it('旧字体の語と事業所名のANDが効く', async () => {
      expect(ids(await search('澤村 北事業所', { contract: 2 }))).to.deep.equal(['a1']);
      const none = await search('澤村 南事業所', { contract: 2 });
      // 読み替えの候補は緩い一致に混ざらない
      expect(ids(none)).to.deep.equal([]);
      expect(none.total).to.equal(0);
      expect(none.scanComplete).to.equal(true);
    });

    it('名前の一部が同じ別人は混ざらない', async () => {
      await seedIndexed('other', { customerName: '沢村恵子' });

      expect(ids(await search('澤村惠', { contract: 2 }))).to.deep.equal(['a1']);
      expect(ids(await search('澤村', { contract: 2 }))).to.deep.equal(['a1']);
    });

    it('同姓同名は、正式表記を持つ方の書類だけが旧字体で当たる', async () => {
      await seedMaster('cust-t1', '高橋一郎', '髙橋一郎');
      await seedMaster('cust-t2', '高橋一郎');
      await seedIndexed('t1', { customerId: 'cust-t1', customerName: '高橋一郎' });
      await seedIndexed('t2', { customerId: 'cust-t2', customerName: '高橋一郎' });
      await seedIndexed('t-noid', { customerName: '高橋一郎' });

      expect(ids(await search('髙橋', { contract: 2 }))).to.deep.equal(['t1']);
      expect(ids(await search('高橋', { contract: 2 }))).to.deep.equal(['t-noid', 't1', 't2']);
    });

    it('姓と名が1文字ずつの利用者も、旧字体で当たる', async () => {
      await seedMaster('cust-h', '林 恵', '林 惠');
      await seedIndexed('h1', { customerId: 'cust-h', customerName: '林 恵' });

      expect(ids(await search('林惠', { contract: 2 }))).to.deep.equal(['h1']);
    });

    it('マスターを読めないときは今の検索のまま続け、その結果はキャッシュしない', async () => {
      const original = officialNameQuery.loadOfficialNameMasters;
      const mutable = officialNameQuery as { loadOfficialNameMasters: typeof original };
      mutable.loadOfficialNameMasters = async () => {
        throw new Error('unavailable');
      };
      try {
        expect(ids(await search('沢村', { contract: 2 }))).to.deep.equal(['a1']);
        expect((await search('澤村', { contract: 2 })).total).to.equal(0);
      } finally {
        mutable.loadOfficialNameMasters = original;
      }

      expect(ids(await search('澤村', { contract: 2 }))).to.deep.equal(['a1']);
    });

    it('正式表記は利用者名にだけ効く(同じ文字列の事業所は読み替えない)', async () => {
      await seedIndexed('office', { customerName: '田中太郎', officeName: '沢村恵事業所' });

      expect(ids(await search('澤村', { contract: 2 }))).to.deep.equal(['a1']);
    });

    it('contract未指定(旧画面)の結果は変わらない', async () => {
      expect((await search('澤村惠')).total).to.equal(0);
    });

    it('日付のみの検索でもcustomerIdが付く', async () => {
      await seedIndexed('dated', { customerId: 'cust-a', customerName: '沢村恵', fileDate: new Date(Date.UTC(2026, 4, 1)) });

      const r = await search('2026', { contract: 2 });

      expect(r.documents.find((d) => d.id === 'dated')?.customerId).to.equal('cust-a');
    });

    it('緩い一致の結果にもcustomerIdが付く', async () => {
      // 「沢村美」は完全一致が無く、2文字断片「沢村」で当たる
      const r = await search('沢村美', { contract: 2 });

      expect(r.matchMode).to.equal('fuzzy');
      expect(r.documents[0]!.customerId).to.equal('cust-a');
    });

    it('noCacheはマスターも読み直す', async () => {
      expect((await search('髙田', { contract: 2 })).total).to.equal(0);
      await db.doc('masters/customers/items/cust-b').set({ name: '沢田一郎', officialName: '髙田一郎' });

      expect(ids(await search('髙田', { contract: 2, noCache: true }))).to.deep.equal(['b1']);
    });
  });

  describe('scanForExactMatches: 読み替えの候補', () => {
    it('照合の上限では、元の候補を読み替えだけの候補より先に見る', async () => {
      await seedIndexed('direct', { officeName: '澤村事業所' });
      await seedIndexed('alias', { customerName: '沢村恵' });

      const scan = await scanForExactMatches(
        [
          { docId: 'alias', score: 0, coverage: 5, aliasOnly: true },
          { docId: 'direct', score: 1, coverage: 1 },
        ],
        ['澤村'],
        null,
        1
      );

      expect(scan.matches.map((m) => m.docId)).to.deep.equal(['direct']);
    });
  });
});
