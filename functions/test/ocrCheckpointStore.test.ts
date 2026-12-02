/**
 * ocrCheckpointStore.ts: checkpoint用Storageアダプタのテスト (ADR-0033)
 *
 * 偽のbucketで、404/不正JSON/一時障害/412の扱いと、作成のみ(ifGenerationMatch: 0)であることを検証する。
 */

import { expect } from 'chai';
import { createDefaultCheckpointStore, type CheckpointBucketLike } from '../src/ocr/ocrCheckpointStore';

interface FakeFile {
  download?: () => Promise<[Buffer]>;
  save?: (data: string, opts: unknown) => Promise<unknown>;
  delete?: (opts: unknown) => Promise<unknown>;
}

function fakeBucket(files: Record<string, FakeFile>, listed: string[] = []): CheckpointBucketLike {
  return {
    async getFiles() {
      return [listed.map((name) => ({ name }))] as [Array<{ name: string }>];
    },
    file(name: string) {
      const f = files[name] ?? {};
      return {
        download: f.download ?? (async () => [Buffer.from('')] as [Buffer]),
        save: f.save ?? (async () => undefined),
        delete: f.delete ?? (async () => undefined),
      } as ReturnType<CheckpointBucketLike['file']>;
    },
  };
}

const noLog = () => undefined;

describe('ocrCheckpointStore: createDefaultCheckpointStore (ADR-0033)', () => {
  it('listObjectNames: prefix配下のオブジェクト名を返す', async () => {
    const store = createDefaultCheckpointStore(fakeBucket({}, ['a', 'b']), noLog);
    expect(await store.listObjectNames('ocr-checkpoints/doc1/')).to.deep.equal(['a', 'b']);
  });

  it('readObject: 正しいJSONはパースして返す', async () => {
    const store = createDefaultCheckpointStore(
      fakeBucket({ x: { download: async () => [Buffer.from('{"a":1}')] as [Buffer] } }),
      noLog
    );
    expect(await store.readObject('x')).to.deep.equal({ a: 1 });
  });

  it('readObject: 404(存在しない)はnullを返す', async () => {
    const store = createDefaultCheckpointStore(
      fakeBucket({
        x: {
          download: async () => {
            throw Object.assign(new Error('not found'), { code: 404 });
          },
        },
      }),
      noLog
    );
    expect(await store.readObject('x')).to.equal(null);
  });

  it('readObject: 不正なJSONはnullを返し、理由をログに残す', async () => {
    const logs: string[] = [];
    const store = createDefaultCheckpointStore(
      fakeBucket({ x: { download: async () => [Buffer.from('{not json')] as [Buffer] } }),
      (m) => logs.push(m)
    );
    expect(await store.readObject('x')).to.equal(null);
    expect(logs.some((m) => m.includes('not valid JSON'))).to.equal(true);
  });

  it('readObject: 404以外のエラー(例: 403)は握りつぶさずそのまま投げる(1ページ目からやり直さない)', async () => {
    const err = Object.assign(new Error('forbidden'), { code: 403 });
    const store = createDefaultCheckpointStore(
      fakeBucket({
        x: {
          download: async () => {
            throw err;
          },
        },
      }),
      noLog
    );
    let thrown: unknown;
    try {
      await store.readObject('x');
    } catch (e) {
      thrown = e;
    }
    expect(thrown).to.equal(err);
  });

  it('createObject: ifGenerationMatch: 0 での作成のみ行う(上書きしない)', async () => {
    let saved: { data: string; opts: unknown } | undefined;
    const store = createDefaultCheckpointStore(
      fakeBucket({
        x: {
          save: async (data, opts) => {
            saved = { data, opts };
          },
        },
      }),
      noLog
    );
    await store.createObject('x', '{"k":1}');
    expect(saved!.data).to.equal('{"k":1}');
    expect((saved!.opts as { preconditionOpts: { ifGenerationMatch: number } }).preconditionOpts).to.deep.equal({
      ifGenerationMatch: 0,
    });
  });

  it('createObject: 412(既に存在)は成功扱いにし、ログに残す', async () => {
    const logs: string[] = [];
    const store = createDefaultCheckpointStore(
      fakeBucket({
        x: {
          save: async () => {
            throw Object.assign(new Error('precondition failed'), { code: 412 });
          },
        },
      }),
      (m) => logs.push(m)
    );
    await store.createObject('x', '{}');
    expect(logs.some((m) => m.includes('already exists'))).to.equal(true);
  });

  it('createObject: 412以外のエラー(例: 403)はそのまま投げる', async () => {
    const err = Object.assign(new Error('forbidden'), { code: 403 });
    const store = createDefaultCheckpointStore(
      fakeBucket({
        x: {
          save: async () => {
            throw err;
          },
        },
      }),
      noLog
    );
    let thrown: unknown;
    try {
      await store.createObject('x', '{}');
    } catch (e) {
      thrown = e;
    }
    expect(thrown).to.equal(err);
  });

  it('deleteObject: ignoreNotFoundで削除する', async () => {
    let opts: unknown;
    const store = createDefaultCheckpointStore(
      fakeBucket({
        x: {
          delete: async (o) => {
            opts = o;
          },
        },
      }),
      noLog
    );
    await store.deleteObject('x');
    expect(opts).to.deep.equal({ ignoreNotFound: true });
  });
});
