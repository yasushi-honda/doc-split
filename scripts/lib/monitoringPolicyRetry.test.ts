/**
 * metric 作成直後はポリシー作成が失敗しうる(伝播に最大10分)ため、再試行することを偽の gcloud で確認する。
 *
 * 実行: cd scripts && npm test
 */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';

const SCRIPT = resolve(__dirname, '..', 'setup-log-based-metrics.sh');

/** ポリシー作成が最初の failures 回だけ失敗する gcloud で setup を実行する */
function run(failures: number) {
  const dir = mkdtempSync(join(tmpdir(), 'fake-gcloud-'));
  writeFileSync(join(dir, 'left'), String(failures));
  writeFileSync(
    join(dir, 'gcloud'),
    `#!/bin/bash
case "$*" in
  *"channels list"*) echo projects/p/notificationChannels/1;;
  *"policies create"*)
    left=$(cat "${dir}/left")
    if [ "$left" -gt 0 ]; then echo $((left - 1)) > "${dir}/left"; echo "metric not found" >&2; exit 1; fi;;
esac
`
  );
  chmodSync(join(dir, 'gcloud'), 0o755);
  return spawnSync('bash', [SCRIPT, 'doc-split-dev', 'x@example.com'], {
    env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, POLICY_RETRY_SECONDS: '0' },
    encoding: 'utf-8',
  });
}

test('一時的な失敗は再試行して完了する', () => {
  assert.equal(run(2).status, 0);
});

test('失敗が続く場合は、再実行を案内して非0で終了する', () => {
  const result = run(1000);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /再実行してください/);
});
