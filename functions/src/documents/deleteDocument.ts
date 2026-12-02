/**
 * ドキュメント削除 Cloud Function
 *
 * ホワイトリスト登録済みユーザーがドキュメントを完全削除可能(Issue #1037)
 *
 * 処理フロー:
 * 1. 認証・ホワイトリストチェック
 * 2. documentId検証
 * 3. Cloud Storage ファイル削除
 * 4. gmailLogs または uploadLogs 削除（sourceType判定）
 * 5. documents 削除
 */

import { onCall, HttpsError } from 'firebase-functions/v2/https';
import * as admin from 'firebase-admin';
import { canSafelyDeleteStorageFile } from '../storage/storageDeletionGuard';
import { canSafelyDeleteSourceLog } from './sourceLogDeletionGuard';
import { deleteAllCheckpointsForDocument } from '../ocr/ocrCheckpoint';

const db = admin.firestore();
const storage = admin.storage();

/**
 * ドキュメント削除 Callable Function
 *
 * リクエスト: {
 *   documentId: string,  // 削除対象のドキュメントID
 * }
 *
 * レスポンス: {
 *   success: true,
 * }
 */
export const deleteDocument = onCall(
  {
    region: 'asia-northeast1',
    memory: '256MiB',
    timeoutSeconds: 60,
  },
  async (request) => {
    // 1. 認証チェック
    if (!request.auth) {
      throw new HttpsError('unauthenticated', 'Authentication required');
    }

    const uid = request.auth.uid;

    // ホワイトリストチェック(Issue #1037: 一般ユーザーにも削除を許可)
    const userDoc = await db.doc(`users/${uid}`).get();
    if (!userDoc.exists) {
      throw new HttpsError('permission-denied', 'User not in whitelist');
    }

    // 2. リクエストバリデーション
    const { documentId } = request.data;

    if (!documentId || typeof documentId !== 'string') {
      throw new HttpsError('invalid-argument', 'documentId is required');
    }

    // 3. ドキュメント取得
    const docRef = db.collection('documents').doc(documentId);
    const docSnapshot = await docRef.get();

    if (!docSnapshot.exists) {
      throw new HttpsError('not-found', 'Document not found');
    }

    const docData = docSnapshot.data()!;
    const { fileUrl, fileId, sourceType } = docData;

    const errors: string[] = [];

    // 4. Cloud Storage ファイル削除
    if (fileUrl && typeof fileUrl === 'string') {
      try {
        // gs://bucket-name/path/to/file 形式からパスを抽出
        const match = fileUrl.match(/^gs:\/\/([^/]+)\/(.+)$/);
        if (match) {
          const bucketName = match[1];
          const filePath = match[2];
          const bucket = storage.bucket(bucketName);
          const file = bucket.file(filePath);

          const [exists] = await file.exists();
          if (exists) {
            // Issue #432 PR-A safety net: fail-closed で skip 理由を区別記録
            let canDelete = false;
            let sharingDocCountUpTo2 = 0;
            try {
              const guardResult = await canSafelyDeleteStorageFile(
                db,
                fileUrl,
                documentId
              );
              canDelete = guardResult.canDelete;
              sharingDocCountUpTo2 = guardResult.sharingDocCountUpTo2;
            } catch (guardErr) {
              console.error(
                'Storage safety-net query failed; skipping delete (fail-closed)',
                {
                  skippedStorageDelete: true,
                  skipReason: 'safetyNetQueryFailed',
                  operation: 'deleteDocument',
                  documentId,
                  fileUrl,
                  error:
                    guardErr instanceof Error ? guardErr.message : String(guardErr),
                }
              );
              errors.push(
                'Storage safety-net query failed (fail-closed: delete skipped)'
              );
              canDelete = false;
            }

            if (!canDelete) {
              console.warn('Skipped storage delete: shared fileUrl detected', {
                skippedStorageDelete: true,
                skipReason: 'sharedFileUrl',
                operation: 'deleteDocument',
                documentId,
                fileUrl,
                sharingDocCountUpTo2,
              });
            } else {
              await file.delete();
              console.log(`Deleted storage file: ${filePath}`);
            }
          } else {
            console.log(`Storage file not found (already deleted?): ${filePath}`);
          }
        }
      } catch (error) {
        const errMsg = error instanceof Error ? error.message : String(error);
        console.error('Failed to delete storage file', {
          operation: 'deleteDocument',
          stage: 'storageDelete',
          documentId,
          fileUrl,
          error: errMsg,
        });
        errors.push(`Storage deletion failed: ${errMsg}`);
      }
    }

    // 5. gmailLogs または uploadLogs 削除
    // 複数顧客FAX複製機能(kanameone現場要件、GOAL.md D2)により同一fileIdを複数docが
    // 共有しうるため、Storageファイル削除(上記4.)と同じfail-closedガードを
    // fileId単位で適用する(Codexセカンドオピニオン指摘#5、CodeRabbit指摘反映:
    // sourceType複合キー絞り込みはlegacy doc検知漏れの原因になるため撤去済み)。
    if (fileId && typeof fileId === 'string') {
      try {
        const logCollection = sourceType === 'upload' ? 'uploadLogs' : 'gmailLogs';

        let canDelete = false;
        let sharingDocCountUpTo2 = 0;
        try {
          const guardResult = await canSafelyDeleteSourceLog(db, fileId, documentId);
          canDelete = guardResult.canDelete;
          sharingDocCountUpTo2 = guardResult.sharingDocCountUpTo2;
        } catch (guardErr) {
          console.error('Source log safety-net query failed; skipping delete (fail-closed)', {
            skippedSourceLogDelete: true,
            skipReason: 'safetyNetQueryFailed',
            operation: 'deleteDocument',
            documentId,
            fileId,
            error: guardErr instanceof Error ? guardErr.message : String(guardErr),
          });
          errors.push('Source log safety-net query failed (fail-closed: delete skipped)');
          canDelete = false;
        }

        if (!canDelete) {
          console.warn('Skipped source log delete: shared fileId detected', {
            skippedSourceLogDelete: true,
            skipReason: 'sharedSourceLog',
            operation: 'deleteDocument',
            documentId,
            fileId,
            sharingDocCountUpTo2,
          });
        } else {
          const logRef = db.collection(logCollection).doc(fileId);
          const logSnapshot = await logRef.get();

          if (logSnapshot.exists) {
            await logRef.delete();
            console.log(`Deleted ${logCollection}/${fileId}`);
          } else {
            console.log(`Log not found (already deleted?): ${logCollection}/${fileId}`);
          }
        }
      } catch (error) {
        const errMsg = error instanceof Error ? error.message : String(error);
        console.error('Failed to delete log:', errMsg);
        errors.push(`Log deletion failed: ${errMsg}`);
      }
    }

    // 6. documents 削除 (ADR-0018 Phase B: detail/main サブコレクションを
    // 同一batchで削除し、孤児化を防ぐ。detail/main が未作成のdocでも
    // batch.delete()は存在しないdocに対して無害)
    try {
      const batch = db.batch();
      batch.delete(docRef.collection('detail').doc('main'));
      batch.delete(docRef);
      await batch.commit();
      console.log(`Deleted document: ${documentId}`);
    } catch (error) {
      const errMsg = error instanceof Error ? error.message : String(error);
      console.error('Failed to delete document:', errMsg);
      throw new HttpsError('internal', `Failed to delete document: ${errMsg}`);
    }

    // 7. 長尺PDFのOCR途中保存(checkpoint、ADR-0033)の削除。OCR本文を含むため、書類が消えた後に
    // 残さない。docId単位のオブジェクトなので、Storageファイル(fileUrl)の共有ガードとは無関係に削除してよい。
    // **書類のFirestore削除(上記6.)の後に行う**: 書類が消えれば、実行中のOCR runはページ保存の直前の
    // 所有権確認で止まるため、一覧取得より後に新しいcheckpointが作られる窓を、確認と保存の間(1ページ分の
    // 書き込み)まで狭められる。また、削除に時間がかかっても書類の削除自体は完了済みになる。
    // fileUrlを持たない書類にはcheckpointが作られないためスキップする。失敗しても警告として返す。
    if (fileUrl && typeof fileUrl === 'string') {
      try {
        const bucketMatch = fileUrl.match(/^gs:\/\/([^/]+)\//);
        const bucket = storage.bucket(bucketMatch ? bucketMatch[1] : undefined);
        const result = await deleteAllCheckpointsForDocument(
          {
            listObjectNames: async (prefix) => {
              const [files] = await bucket.getFiles({ prefix });
              return files.map((f) => f.name);
            },
            deleteObject: async (name) => {
              await bucket.file(name).delete({ ignoreNotFound: true });
            },
          },
          documentId
        );
        if (result.failed > 0) {
          console.error('Failed to delete some OCR checkpoints', {
            operation: 'deleteDocument',
            stage: 'checkpointDelete',
            documentId,
            ...result,
          });
          errors.push(`OCR checkpoint deletion failed for ${result.failed} object(s)`);
        }
      } catch (error) {
        const errMsg = error instanceof Error ? error.message : String(error);
        console.error('Failed to delete OCR checkpoints', {
          operation: 'deleteDocument',
          stage: 'checkpointDelete',
          documentId,
          error: errMsg,
        });
        errors.push(`OCR checkpoint deletion failed: ${errMsg}`);
      }
    }

    // 部分的なエラーがあっても、ドキュメント自体は削除成功とする
    if (errors.length > 0) {
      console.warn('Deletion completed with warnings:', errors);
    }

    return {
      success: true,
      warnings: errors.length > 0 ? errors : undefined,
    };
  }
);
