/**
 * メモリ超過を防ぐ runtime options の契約テスト
 *
 * onDocumentWriteDriveExport / driveExportScheduled は待機時の使用量だけで 256MiB の
 * 90〜95% を占めていた(kanameone 実測)。onDocumentWriteSearchIndex は同時実行が増えた
 * 時に 512MiB を超えた。runtime options は退行してもコンパイルエラーにならないため固定する。
 *
 * 方式: grep-based (checkGmailAttachmentsEndpointContract.test.ts と同型)。
 */

import { expect } from 'chai';
import { readFileSync } from 'fs';
import { resolve } from 'path';
import { extractBraceBlock } from './helpers/extractBraceBlock';

function optionsOf(sourcePath: string, anchor: RegExp): string {
  // コメントアウトされた登録や設定で通らないよう、先にコメントを除く
  const source = readFileSync(resolve(__dirname, '..', sourcePath), 'utf-8').replace(
    /^\s*\/\*[\s\S]*?\*\/|\/\/.*$/gm,
    ''
  );
  const block = extractBraceBlock(source, anchor, { anchorMode: 'after-match' });
  if (block === null) {
    throw new Error(`options block not found in ${sourcePath}: ${anchor.source}`);
  }
  return block;
}

describe('function memory / concurrency contract', () => {
  it('onDocumentWriteDriveExport は memory:"512MiB"', () => {
    const block = optionsOf(
      'src/drive/driveExportTrigger.ts',
      /export\s+const\s+onDocumentWriteDriveExport\s*=\s*onDocumentWritten\s*\(/
    );
    expect(block).to.match(/memory:\s*['"]512MiB['"]/);
  });

  it('driveExportScheduled は memory:"512MiB"', () => {
    const block = optionsOf(
      'src/drive/driveExportScheduled.ts',
      /export\s+const\s+driveExportScheduled\s*=\s*onSchedule\s*\(/
    );
    expect(block).to.match(/memory:\s*['"]512MiB['"]/);
  });

  it('onDocumentWriteSearchIndex は concurrency:1 で memory:"512MiB"', () => {
    const block = optionsOf(
      'src/search/searchIndexer.ts',
      /export\s+const\s+onDocumentWriteSearchIndex\s*=\s*onDocumentWritten\s*\(/
    );
    expect(block).to.match(/concurrency:\s*1\b/);
    expect(block).to.match(/memory:\s*['"]512MiB['"]/);
  });
});
