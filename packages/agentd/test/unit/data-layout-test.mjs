import '../lib/isolate.mjs';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, utimesSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, relative, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const base = await import('../../core/base/index.mjs');
const records = await import('../../core/records/index.mjs');
const threads = await import('../../core/threads/index.mjs');
const { appendReceipt, readReceipts, pruneRunLogs, pruneAllRunLogs, fitReply } = records;
const { check } = await import('../lib/scheduler.mjs');

console.log('\n=== data layout ===\n');
const { DATA_DIR, GLOBAL_DIR, WORKSPACES_DIR, workspaceDir, projectIdOf, instanceIdOf, workspacePath, migrateLegacyProjectsDir } = base;

check(
  'only global/ and workspaces/ are defined at the top of the data directory',
  GLOBAL_DIR === join(DATA_DIR, 'global') && WORKSPACES_DIR === join(DATA_DIR, 'workspaces') && !('PROJECTS_DIR' in base),
);
{
  const baseUrl = pathToFileURL(join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'core', 'base', 'index.mjs')).href;
  const cleanEnv = { ...process.env };
  delete cleanEnv.AGENTD_DATA_DIR;
  const r = spawnSync(process.execPath, ['-e', `import(${JSON.stringify(baseUrl)}).then((m)=>console.log(m.DATA_DIR))`], { env: cleanEnv, encoding: 'utf8' });
  check('default DATA_DIR without AGENTD_DATA_DIR is ~/.harness-bus', r.stdout.trim() === join(homedir(), '.harness-bus'), r.stdout.trim());
}
check('a workspace data folder lives in workspaces/', workspaceDir('shop') === join(WORKSPACES_DIR, 'shop'));
check('a thread key says its workspace and its own id', projectIdOf('shop~dsh-1') === 'shop' && instanceIdOf('shop~dsh-1') === 'dsh-1');
check('nothing steps out of the folder: a name is one folder of workspaces/', workspaceDir('..') === join(WORKSPACES_DIR, '_') && relative(WORKSPACES_DIR, workspaceDir('a/../../b')).split(sep).length === 1);

const root = mkdtempSync(join(tmpdir(), 'agentd-layout-root-'));
const resolved = await threads.resolveThread({ cwd: root, topic: 'auth-flow', cli: 'dsh' });
const wsId = resolved.thread.workspaceId;
check('the named thread is written in workspaces/<wsId>/threads.json', existsSync(join(WORKSPACES_DIR, wsId, 'threads.json')) && resolved.thread.topic === 'auth-flow');

const agent = resolved.key;
records.appendEntry(agent, 'S1', { role: 'user', text: 'hi' });
check('a transcript is in workspaces/<wsId>/transcripts/<threadId>/', existsSync(join(workspacePath(agent, 'transcripts', resolved.thread.id), 'S1.jsonl')));
records.journalStart({ jobId: `${agent}-j1`, agent, project: wsId, prompt: 'do it' });
check('the journal is in the workspace folder', existsSync(join(workspaceDir(wsId), 'journal.jsonl')));
appendReceipt(agent, { sessionId: 'S1', metrics: { jobId: `${agent}-j1`, outcome: 'done' } }, 'do it');
check('the receipts are in the workspace folder, and are read back', existsSync(join(workspaceDir(wsId), 'receipts.jsonl')) && readReceipts(10, wsId).length === 1 && readReceipts(10).length === 1);
check(
  'removed legacy tasks.json and session-labels.json are never created',
  !existsSync(join(workspaceDir(wsId), 'tasks.json')) && !existsSync(join(workspaceDir(wsId), 'session-labels.json')),
);
fitReply(`${agent}-j2`, 'x'.repeat(100), 10);
check('a long reply is saved in results/ of the workspace folder', readdirSync(join(workspaceDir(wsId), 'results')).length === 1);
check('only global/ and workspaces/ exist at the top of the data directory', readdirSync(DATA_DIR).every((n) => ['global', 'workspaces'].includes(n)), readdirSync(DATA_DIR).join());

const { PROVIDERS_FILE } = await import('../../core/providers/index.mjs');
const { CLIS_FILE } = await import('../../core/env/index.mjs');
check('their files are named in global/', PROVIDERS_FILE === join(GLOBAL_DIR, 'providers.json') && CLIS_FILE === join(GLOBAL_DIR, 'clis.json'));

await threads.removeThread(agent);
check(
  'removing the last thread deletes threads.json while preserving historical transcripts & receipts',
  !existsSync(join(WORKSPACES_DIR, wsId, 'threads.json')) && existsSync(join(workspacePath(agent, 'transcripts', resolved.thread.id), 'S1.jsonl')),
);

// Removing a fresh workspace with no artifacts cleans up its empty folder completely
const emptyRoot = mkdtempSync(join(tmpdir(), 'agentd-layout-empty-'));
const emptyRes = await threads.resolveThread({ cwd: emptyRoot, topic: 'clean-ws', cli: 'dsh' });
await threads.removeThread(emptyRes.key);
check('removing the last thread of an empty workspace removes the empty folder', !existsSync(join(WORKSPACES_DIR, emptyRes.thread.workspaceId)));

// One-time idempotent migration moves legacy projects/<wsId>/* into workspaces/<wsId>/*
const legacyProj = join(DATA_DIR, 'projects', 'ws-legacy-mig');
mkdirSync(join(legacyProj, 'transcripts', 'auth'), { recursive: true });
writeFileSync(join(legacyProj, 'transcripts', 'auth', 'S9.jsonl'), '{"role":"user","text":"from legacy"}\n', 'utf8');
writeFileSync(join(legacyProj, 'receipts.jsonl'), '{"jobId":"j-mig","status":"done"}\n', 'utf8');
mkdirSync(join(WORKSPACES_DIR, 'ws-legacy-mig'), { recursive: true });
writeFileSync(join(WORKSPACES_DIR, 'ws-legacy-mig', 'threads.json'), JSON.stringify({ id: 'ws-legacy-mig', root: emptyRoot, threads: [] }), 'utf8');
const mig1 = migrateLegacyProjectsDir();
const mig2 = migrateLegacyProjectsDir();
check(
  'migrateLegacyProjectsDir moves legacy projects/<wsId>/* into workspaces/<wsId>/*, removes empty projects/, and is idempotent',
  mig1.migrated === 1 &&
    mig2.migrated === 0 &&
    !existsSync(join(DATA_DIR, 'projects')) &&
    readFileSync(join(WORKSPACES_DIR, 'ws-legacy-mig', 'transcripts', 'auth', 'S9.jsonl'), 'utf8').includes('from legacy') &&
    existsSync(join(WORKSPACES_DIR, 'ws-legacy-mig', 'receipts.jsonl')) &&
    existsSync(join(WORKSPACES_DIR, 'ws-legacy-mig', 'threads.json')),
);

const runsA = join(workspaceDir('a'), 'runs');
const runsB = join(workspaceDir('b'), 'runs');
for (const d of [runsA, runsB]) mkdirSync(d, { recursive: true });
const old = new Date(Date.now() - 20 * 24 * 3600 * 1000);
for (const d of [runsA, runsB]) {
  writeFileSync(join(d, 'old.log'), 'x');
  writeFileSync(join(d, 'new.log'), 'x');
  writeFileSync(join(d, 'old.txt'), 'x');
  utimesSync(join(d, 'old.log'), old, old);
  utimesSync(join(d, 'old.txt'), old, old);
}
check('one folder: the old log is removed', pruneRunLogs(runsA) === 1 && !existsSync(join(runsA, 'old.log')));
check('a recent log and a file that is not a log stay', existsSync(join(runsA, 'new.log')) && existsSync(join(runsA, 'old.txt')));
check('every workspace is cleared', pruneAllRunLogs() === 1 && !existsSync(join(runsB, 'old.log')) && existsSync(join(runsB, 'new.log')));
check('a missing folder is nothing to do', pruneRunLogs(join(runsA, 'nope')) === 0);

// workspaceIdsOnDisk tolerates broken symlinks without dropping valid sibling workspaces
{
  const { symlinkSync, unlinkSync } = await import('node:fs');
  const brokenLink = join(WORKSPACES_DIR, 'ws-dangling-link');
  let linkMade = false;
  try {
    symlinkSync(join(DATA_DIR, 'does-not-exist-target'), brokenLink, process.platform === 'win32' ? 'junction' : 'dir');
    linkMade = true;
  } catch {
  }
  const ids = base.workspaceIdsOnDisk();
  if (linkMade) {
    try {
      unlinkSync(brokenLink);
    } catch {
    }
  }
  check('workspaceIdsOnDisk tolerates broken symlinks and still lists valid workspaces', ids.includes('a') && ids.includes('b') && !ids.includes('ws-dangling-link'), JSON.stringify(ids));
}

// Batch 3 #10: size-bounded daemon log rotation & tail reading
{
  const { readTailLines, rotateFileIfLarge } = base;
  const { readDaemonLog } = records;
  const { readOfflineDaemonLog } = await import('../../client/index.mjs');
  const logFile = join(GLOBAL_DIR, 'agentd.log');
  const backupFile = `${logFile}.1`;
  mkdirSync(GLOBAL_DIR, { recursive: true });
  const bigLines = Array.from({ length: 200 }, (_, i) => `line-${String(i + 1).padStart(4, '0')}-${'x'.repeat(80)}`);
  writeFileSync(logFile, `${bigLines.join('\n')}\n`, 'utf8');

  const tail3 = readTailLines(logFile, 3, { maxBytes: 1024 });
  const liveTail = readDaemonLog(5);
  const offTail = readOfflineDaemonLog(5);
  check(
    'readTailLines / readDaemonLog / readOfflineDaemonLog read bounded tail lines cleanly without partial leading line',
    tail3.length === 3 &&
      tail3[0].startsWith('line-0198-') &&
      tail3[2].startsWith('line-0200-') &&
      liveTail.lines.length === 5 &&
      liveTail.lines[4].startsWith('line-0200-') &&
      offTail.offline === true &&
      offTail.lines.length === 5 &&
      offTail.lines[4].startsWith('line-0200-'),
    JSON.stringify({ tail3, liveTail: liveTail.lines.length, offTail: offTail.lines.length }),
  );

  const notRotated = rotateFileIfLarge(logFile, 1024 * 1024);
  const rotated = rotateFileIfLarge(logFile, 1024);
  check(
    'rotateFileIfLarge leaves small logs intact and rotates oversized logs to .1 backup',
    notRotated === false && rotated === true && !existsSync(logFile) && existsSync(backupFile),
    JSON.stringify({ notRotated, rotated, logExists: existsSync(logFile), bakExists: existsSync(backupFile) }),
  );
}

console.log(process.exitCode ? '\n=> ✗ DATA LAYOUT BROKEN' : '\n=> ✓ DATA LAYOUT OK');
process.exit(process.exitCode ?? 0);
