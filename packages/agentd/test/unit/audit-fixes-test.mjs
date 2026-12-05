import '../lib/isolate.mjs';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const { GLOBAL_DIR, WORKSPACES_DIR } = await import('../../core/base/index.mjs');
const { AGENTS } = await import('../../core/env/index.mjs');
const { pool, probeModels } = await import('../../core/pool/index.mjs');
const { getRole, listRoles, removeRole, saveRole } = await import('../../core/prompts/index.mjs');
const { removeThread, resolveInside, resolveThread, updateThread } = await import('../../core/threads/index.mjs');
const { scopeArgs } = await import('../../daemon/guard.mjs');
const { systemOps } = await import('../../daemon/ops/system.mjs');
const { check } = await import('../lib/scheduler.mjs');

console.log('\n=== audit fixes ===\n');

const tmp = mkdtempSync(join(tmpdir(), 'agentd-audit-fixes-'));
const projRoot = join(tmp, 'workspace');
mkdirSync(projRoot, { recursive: true });

try {
  const { key } = await resolveThread({ cwd: projRoot, topic: 'coder-line', cli: 'codex', role: 'coder' });

  // H1: health must not block behind a serialized PromptQueue task
  const agent = pool.get(key);
  let releaseQueue;
  const blocker = new Promise((r) => (releaseQueue = r));
  const hold = agent.serialized(() => blocker);
  await new Promise((r) => setTimeout(r, 10));
  const sys = systemOps({ protocol: 3, startedAt: 'now', idleInstanceMs: 1000, shutdown: async () => {} });
  const t0 = Date.now();
  const healthRes = await Promise.resolve(sys.health());
  const healthMs = Date.now() - t0;
  releaseQueue();
  await hold;
  check('H1: health returns immediately while PromptQueue is busy', healthMs < 500 && healthRes.threads.some((a) => a.agent === key), `${healthMs}ms`);

  // H2: fail-closed managed child guard blocks provider/role/thread-delete/shutdown/audit/unknown ops
  const mustBlock = ['provider.save', 'provider.remove', 'role.save', 'role.remove', 'thread.remove', 'thread.update', 'daemon.shutdown', 'audits', 'future.unknownOp'];
  const blockedAll = mustBlock.every((op) => {
    try {
      scopeArgs(op, { callerAgent: key, thread: key });
      return false;
    } catch {
      return true;
    }
  });
  check('H2: fail-closed guard blocks managed child agent admin/mutation/unknown ops', blockedAll);

  // H3: named thread reuse keeps continuity; switching CLI clears stale sessionId
  const same = await resolveThread({ cwd: projRoot, topic: 'coder-line', cli: 'codex' });
  check('H3: resolving the same topic reuses the exact named thread', same.key === key && same.created === false);

  await updateThread(key, { type: 'dsh' });
  const switched = pool.get(key);
  check('H3: switching CLI on a thread starts clean with new type and null sessionId', switched.type === 'dsh' && switched.preferSession === null);

  // H4: ephemeral probe instances do not create orphan data/projects/probe-* directories and emit zero unhandledRejections
  const unhandled = [];
  const onUnhandled = (e) => unhandled.push(e);
  process.on('unhandledRejection', onUnhandled);
  const origLaunch = AGENTS.agy.launch;
  AGENTS.agy.launch = () => ({ cmd: process.execPath, args: ['-e', 'process.exit(1)'], env: {}, missing: [] });
  try {
    await probeModels('agy', { refresh: false }).catch(() => {});
    await new Promise((r) => setTimeout(r, 30));
  } finally {
    AGENTS.agy.launch = origLaunch;
    process.off('unhandledRejection', onUnhandled);
  }
  const probeDirs = existsSync(WORKSPACES_DIR) ? readdirSync(WORKSPACES_DIR).filter((d) => d.startsWith('probe-')) : [];
  check('H4: ephemeral probes create zero data/workspaces/probe-* directories', probeDirs.length === 0, probeDirs.join(','));
  check('H4b: failed probeModels emits zero unhandledRejection events', unhandled.length === 0, String(unhandled.length));

  // H5: cli.effort passes model & provider cleanly (validates unknown provider)
  let effortProvErr = null;
  try {
    await sys['cli.effort']({ type: 'codex', model: 'gpt-5', provider: { id: 'no-such-prov-xyz', model: 'm1' }, refresh: true });
  } catch (e) {
    effortProvErr = e.message;
  }
  check('H5: cli.effort forwards provider and model args accurately to probeEffort', Boolean(effortProvErr && /unknown provider/.test(effortProvErr)), String(effortProvErr));

  // M8: clearing role updates in-memory agent.role to null
  await updateThread(key, { role: '' });
  check('M8: clearing role updates in-memory agent.role to null', pool.get(key).role === null);

  // P1-2: user roles persist strictly inside AGENTD_DATA_DIR/global/roles without mutating built-in contexts/templates
  const builtInDir = join(dirname(dirname(dirname(fileURLToPath(import.meta.url)))), 'contexts', 'templates');
  const builtInTesterFile = join(builtInDir, 'tester.md');
  const builtInTesterBefore = readFileSync(builtInTesterFile, 'utf8');
  saveRole({ id: 'p1-custom', name: 'P1 Custom', prompt: 'custom rules' });
  const userRolesDir = join(GLOBAL_DIR, 'roles');
  check(
    'P1-2: saving custom role writes only into global/roles and never touches contexts/templates',
    existsSync(join(userRolesDir, 'p1-custom.md')) && !existsSync(join(builtInDir, 'p1-custom.md')) && getRole('p1-custom')?.prompt === 'custom rules',
  );
  saveRole({ id: 'tester', name: 'Overridden Tester', prompt: 'overridden tester rules' });
  check(
    'P1-2: overriding built-in role overlays in global/roles while built-in file stays untouched',
    getRole('tester')?.prompt === 'overridden tester rules' && readFileSync(builtInTesterFile, 'utf8') === builtInTesterBefore,
  );
  removeRole('tester');
  check(
    'P1-2: deleting built-in role tombstones in global/roles without deleting built-in source file',
    getRole('tester') === null && !listRoles().some((t) => t.id === 'tester') && existsSync(builtInTesterFile) && readFileSync(builtInTesterFile, 'utf8') === builtInTesterBefore,
  );
  saveRole({ id: 'tester', name: 'Restored Tester', prompt: 'restored rules' });
  check('P1-2: re-saving a deleted built-in role clears its tombstone', getRole('tester')?.prompt === 'restored rules' && listRoles().some((t) => t.id === 'tester'));
  removeRole('p1-custom');
  check('P1-2: deleting custom role removes its file from global/roles', !existsSync(join(userRolesDir, 'p1-custom.md')) && getRole('p1-custom') === null);

  // P1-2b: legacy global/templates/<id>.md is readable as fallback and superseded/removed on saveRole
  const legacyDir = join(GLOBAL_DIR, 'templates');
  mkdirSync(legacyDir, { recursive: true });
  writeFileSync(join(legacyDir, 'legacy-role.md'), '---\nname: Legacy\n---\nOLD LEGACY\n', 'utf8');
  const readLegacy = getRole('legacy-role');
  const savedFresh = saveRole({ id: 'legacy-role', name: 'Fresh Role', prompt: 'FRESH BODY' });
  check(
    'P1-2b: legacy global/templates/<id>.md reads as fallback and is superseded into global/roles on saveRole',
    readLegacy?.prompt === 'OLD LEGACY' &&
      savedFresh.name === 'Fresh Role' &&
      getRole('legacy-role')?.prompt === 'FRESH BODY' &&
      existsSync(join(userRolesDir, 'legacy-role.md')) &&
      !existsSync(join(legacyDir, 'legacy-role.md')),
  );
  removeRole('legacy-role');

  // P1-3: resolveInside validates ancestor symlinks so no path escapes workspace root
  const outsideDir = join(tmp, 'outside-target');
  mkdirSync(outsideDir, { recursive: true });
  const escapeLink = join(projRoot, 'escape-link');
  symlinkSync(outsideDir, escapeLink, process.platform === 'win32' ? 'junction' : 'dir');
  let symlinkBlocked = false;
  try {
    resolveInside(projRoot, 'escape-link/must-not-be-created');
  } catch (err) {
    symlinkBlocked = /escapes workspace root/.test(err.message);
  }
  check('P1-3: resolveInside rejects symlink escape outside workspace root', symlinkBlocked);

  await removeThread(key);
  check('removeThread cleans up thread from pool', !pool.has(key));
} finally {
  try {
    rmSync(tmp, { recursive: true, force: true });
  } catch {
  }
}

console.log(process.exitCode ? '\n=> ✗ AUDIT FIXES BROKEN' : '\n=> ✓ AUDIT FIXES OK');
process.exit(process.exitCode ?? 0);
