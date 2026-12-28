/**
 * メモリ超過アラートの条件が、Cloud Run が実際に出す文言に一致することを固定する。
 *
 * 旧 searchindex_oom は "Memory limit exceeded" を条件にしており、実際の文言
 * (Memory limit of N MiB exceeded ...)に一致せず発報しなかった。
 *
 * 実行: cd scripts && npm test
 */

import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { test } from 'node:test';

const root = resolve(__dirname, '..');
const read = (p: string) => readFileSync(resolve(root, p), 'utf-8');

// kanameone の実ログの文言
const OOM_MESSAGE =
  'Memory limit of 512 MiB exceeded with 515 MiB used. Consider increasing the memory limit, see https://cloud.google.com/run/docs/configuring/memory-limits';

function metricFilter(name: string): string | null {
  const line = read('setup-log-based-metrics.sh')
    .split('\n')
    .find((l) => l.startsWith(`  "${name}|`));
  if (!line) return null;
  return line.trim().slice(1, -1).split('|')[2].replace(/\\"/g, '"');
}

test('function_oom の条件は実際のメモリ超過ログに一致し、関数を限定しない', () => {
  const filter = metricFilter('function_oom');
  assert.ok(filter, 'function_oom が定義されていない');
  const phrases = [...filter.matchAll(/textPayload:"([^"]+)"/g)].map((m) => m[1]);
  assert.ok(phrases.length > 0);
  for (const phrase of phrases) assert.ok(OOM_MESSAGE.includes(phrase), phrase);
  assert.ok(!filter.includes('service_name'));
});

test('アラートは function_oom を関数ごとに監視する', () => {
  const yaml = read('monitoring-templates/alert-function-oom.yaml');
  assert.ok(yaml.includes('logging.googleapis.com/user/function_oom'));
  assert.ok(yaml.includes('resource.label.service_name'));
});

test('searchindex_oom は定義から外し、既存環境では削除する', () => {
  const setup = read('setup-log-based-metrics.sh');
  assert.equal(metricFilter('searchindex_oom'), null);
  assert.match(setup, /RETIRED_METRICS=\([^)]*searchindex_oom/);
  assert.equal(existsSync(resolve(root, 'monitoring-templates/alert-searchindex-oom.yaml')), false);
  // 旧環境の後片付けができるよう、teardown には残す
  assert.match(read('teardown-log-based-metrics.sh'), /searchindex_oom/);
});
