import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { test } from 'node:test';

test('managed workspace lifecycle with the pinned Linux guard', { skip: process.platform !== 'linux' }, () => {
  const root = path.resolve(import.meta.dirname, '../..');
  const result = spawnSync('python3', ['-B', '-m', 'unittest', 'discover', '-s', 'tests/delivery',
    '-p', 'test_managed_workspace.py', '-v'], { cwd: root, encoding: 'utf8', timeout: 120_000 });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stdout + result.stderr);
});
