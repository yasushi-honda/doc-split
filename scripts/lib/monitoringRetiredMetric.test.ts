/**
 * 廃止 metric の削除が、条件の参照先で判定されることを偽の gcloud で確認する。
 *
 * 実行: cd scripts && npm test
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';

const SCRIPT = resolve(__dirname, '..', 'setup-log-based-metrics.sh');
const OWN = 'docsplit-monitoring-setup';
const cond = (metric: string) => `{'filter': 'metric.type="logging.googleapis.com/user/${metric}"'}`;

/** ポリシー一覧を差し替えて setup を実行し、削除系の呼び出しだけを返す */
function deletions(policies: [string, string, string][]): string[] {
  const dir = mkdtempSync(join(tmpdir(), 'fake-gcloud-'));
  writeFileSync(join(dir, 'policies'), policies.map((p) => p.join('\t')).join('\n') + '\n');
  writeFileSync(
    join(dir, 'gcloud'),
    `#!/bin/bash
echo "$*" >> "${dir}/log"
case "$*" in
  *"channels list"*) echo projects/p/notificationChannels/1;;
  *"metrics list"*) echo searchindex_oom;;
  *"metrics describe"*) exit 1;;
  *"value(name,userLabels.source,conditions)"*) cat "${dir}/policies";;
esac
`
  );
  chmodSync(join(dir, 'gcloud'), 0o755);
  execFileSync('bash', [SCRIPT, 'doc-split-dev', 'x@example.com'], {
    env: { ...process.env, PATH: `${dir}:${process.env.PATH}` },
    stdio: 'pipe',
  });
  return readFileSync(join(dir, 'log'), 'utf-8')
    .split('\n')
    .filter((l) => / delete /.test(l));
}

test('廃止 metric を参照する自前のポリシーを消してから metric を消す', () => {
  const calls = deletions([
    ['policies/old', OWN, cond('searchindex_oom')],
    ['policies/other', OWN, cond('processocr_error')],
    ['policies/similar', OWN, cond('searchindex_oom_v2')],
    ['policies/hyphen', OWN, cond('searchindex_oom-v2')],
  ]);
  assert.equal(calls.length, 2);
  assert.match(calls[0], /policies delete policies\/old /);
  assert.match(calls[1], /metrics delete searchindex_oom /);
});

test('ほかのポリシーが参照している場合は metric を残す', () => {
  const calls = deletions([['policies/manual', '', cond('searchindex_oom')]]);
  assert.deepEqual(calls, []);
});

test('PromQL のポリシーが参照している場合は metric を残す', () => {
  const promql = `{'query': 'increase(logging_googleapis_com:user_searchindex_oom[1h]) > 0'}`;
  assert.deepEqual(deletions([['policies/promql', '', promql]]), []);
});
