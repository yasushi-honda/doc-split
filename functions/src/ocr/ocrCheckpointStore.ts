/**
 * checkpoint(ADR-0033)用のCloud Storageアダプタ。
 *
 * ocrProcessor.ts(firebase-admin初期化を伴う)から切り出し、偽のbucketで単体テストできるようにする。
 * readObjectは「存在しない・JSONとして不正」をnullで返し、一時障害は既存のstorageリトライ設定で
 * 再試行したうえで投げる(握りつぶして1ページ目からやり直さない)。createObjectは
 * `ifGenerationMatch: 0` での作成のみ。既に存在する(412)場合は、応答喪失後の再試行など同じrunによる
 * 同一内容の再作成とみなして成功扱いにする(ログには残す)。
 */

import { withRetry, RETRY_CONFIGS } from '../utils/retry';
import type { CheckpointStore } from './ocrPageLoop';

/** createDefaultCheckpointStoreが使うbucketの最小インターフェース(テストで偽物に差し替える) */
export interface CheckpointBucketLike {
  getFiles(options: { prefix: string }): Promise<[Array<{ name: string }>, ...unknown[]]>;
  file(name: string): {
    download(): Promise<[Buffer, ...unknown[]]>;
    save(
      data: string,
      options: { contentType: string; resumable: boolean; preconditionOpts: { ifGenerationMatch: number } }
    ): Promise<unknown>;
    delete(options: { ignoreNotFound: boolean }): Promise<unknown>;
  };
}

export function createDefaultCheckpointStore(
  bucket: CheckpointBucketLike,
  log: (message: string, fields?: Record<string, unknown>) => void = (m, f) =>
    console.log(`[ocrCheckpoint] ${m}`, f ?? {})
): CheckpointStore {
  return {
    async listObjectNames(prefix: string): Promise<string[]> {
      const [files] = await withRetry(() => bucket.getFiles({ prefix }), RETRY_CONFIGS.storage);
      return files.map((f) => f.name);
    },
    async readObject(name: string): Promise<unknown | null> {
      let contents: Buffer;
      try {
        [contents] = await withRetry(() => bucket.file(name).download(), RETRY_CONFIGS.storage);
      } catch (err) {
        if ((err as { code?: number }).code === 404) return null;
        throw err;
      }
      try {
        return JSON.parse(contents.toString('utf-8')) as unknown;
      } catch {
        log('checkpoint object is not valid JSON', { name });
        return null;
      }
    },
    async deleteObject(name: string): Promise<void> {
      await withRetry(() => bucket.file(name).delete({ ignoreNotFound: true }), RETRY_CONFIGS.storage);
    },
    async createObject(name: string, body: string): Promise<void> {
      try {
        await withRetry(
          () =>
            bucket.file(name).save(body, {
              contentType: 'application/json',
              resumable: false,
              preconditionOpts: { ifGenerationMatch: 0 },
            }),
          RETRY_CONFIGS.storage
        );
      } catch (err) {
        if ((err as { code?: number }).code === 412) {
          log('checkpoint already exists (treated as saved)', { name });
          return;
        }
        throw err;
      }
    },
  };
}
