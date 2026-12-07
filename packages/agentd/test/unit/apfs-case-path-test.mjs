import '../lib/isolate.mjs';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const { canonicalDir, resolveInside, resetThreadsForTest, resolveThread, workspaceIdOf, listWorkspaces } = await import('../../core/threads/index.mjs');

const tmp = mkdtempSync(join(tmpdir(), 'hbus-apfs-case-'));
const mixedRoot = join(tmp, 'MiXeD');
const mixedChild = join(mixedRoot, 'ChIlD');
const lowerRoot = join(tmp, 'mixed');
const outside = join(tmp, 'outside');

try {
  mkdirSync(mixedChild, { recursive: true });
  mkdirSync(outside, { recursive: true });

  let caseInsensitive = false;
  try {
    const mixedStat = statSync(mixedRoot);
    const lowerStat = statSync(lowerRoot);
    caseInsensitive = mixedStat.dev === lowerStat.dev && mixedStat.ino === lowerStat.ino;
  } catch {
  }

  symlinkSync(outside, join(mixedRoot, 'escape'), process.platform === 'win32' ? 'junction' : 'dir');
  assert.throws(() => resolveInside(mixedRoot, 'escape/blocked'), /escapes workspace root/);

  if (!caseInsensitive) {
    console.log('APFS case-insensitive path test skipped on a case-sensitive volume');
  } else {
    assert.equal(canonicalDir(mixedRoot), canonicalDir(lowerRoot));
    assert.equal(workspaceIdOf(mixedRoot), workspaceIdOf(lowerRoot));
    assert.equal(resolveInside(mixedRoot, 'ChIlD'), resolveInside(lowerRoot, 'child'));
    assert.equal(resolveInside(mixedRoot, 'ChIlD/new-file/deep'), resolveInside(lowerRoot, 'child/new-file/deep'));
    assert.throws(() => resolveInside(lowerRoot, 'escape/blocked'), /escapes workspace root/);

    resetThreadsForTest();
    const first = await resolveThread({ cwd: mixedRoot, topic: 'case-path', cli: 'codex' });
    const second = await resolveThread({ cwd: lowerRoot, topic: 'case-path', cli: 'codex' });
    assert.equal(first.key, second.key);
    assert.equal(first.thread.workspaceId, second.thread.workspaceId);
    assert.equal(first.thread.cwd, second.thread.cwd);
    assert.equal(listWorkspaces().length, 1);
  }
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
