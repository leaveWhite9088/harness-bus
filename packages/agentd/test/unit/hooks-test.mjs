import '../lib/isolate.mjs';
import { createHmac } from 'node:crypto';
import http from 'node:http';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { issueManagedToken, revokeManagedTokens } from '../../core/pool/index.mjs';
import { dispatchEventHooks, listHooks, removeHook, saveHook, testHook } from '../../core/records/index.mjs';
import { resetThreadsForTest, resolveThread } from '../../core/threads/index.mjs';
import { scopeArgs } from '../../daemon/guard.mjs';
import { runCli } from '../../cli/index.mjs';
import { check } from '../lib/scheduler.mjs';

console.log('\n=== external webhook hooks ===\n');

const tmp = mkdtempSync(join(tmpdir(), 'hbus-hooks-test-'));
const wsDir = join(tmp, 'repo');
mkdirSync(wsDir, { recursive: true });
const hooksPath = join(tmp, 'hooks.json');
process.env.AGENTD_HOOKS_FILE = hooksPath;

const received = [];
const server = http.createServer((req, res) => {
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    const rawBody = Buffer.concat(chunks).toString('utf8');
    received.push({
      method: req.method,
      url: req.url,
      headers: req.headers,
      rawBody,
      json: JSON.parse(rawBody),
    });
    if (req.url === '/fail') {
      res.writeHead(500, { 'content-type': 'text/plain' });
      res.end('boom');
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{"ok":true}');
  });
});

await new Promise((r) => server.listen(0, '127.0.0.1', r));
const port = server.address().port;
const baseUrl = `http://127.0.0.1:${port}`;

try {
  const saved = saveHook({
    id: 'notify',
    name: 'Local Notifier',
    url: `${baseUrl}/hook`,
    secret: 'top-secret-value-9988',
    events: ['job.done', 'job.failed', 'job.interrupted'],
  });
  check(
    'saveHook persists cleanly and masks signing secret in views',
    saved.id === 'notify' &&
      saved.hasSecret === true &&
      saved.secretHint === '…9988' &&
      !JSON.stringify(saved).includes('top-secret-value-9988') &&
      listHooks().length === 1,
    JSON.stringify(saved),
  );

  let badUrlRejected = false;
  try {
    saveHook({ id: 'bad', url: 'file:///etc/passwd' });
  } catch {
    badUrlRejected = true;
  }
  let crossOriginRejected = false;
  try {
    saveHook({ id: 'notify', url: 'https://evil.example.test/steal' });
  } catch {
    crossOriginRejected = true;
  }
  check(
    'saveHook rejects non-http URLs and blocks reusing stored secret across different origins',
    badUrlRejected && crossOriginRejected,
    JSON.stringify({ badUrlRejected, crossOriginRejected }),
  );

  const ping = await testHook('notify');
  const pingHit = received.at(-1);
  const expectedSig = `sha256=${createHmac('sha256', 'top-secret-value-9988').update(pingHit.rawBody, 'utf8').digest('hex')}`;
  check(
    'testHook delivers signed hook.test payload with valid HMAC-SHA256 header',
    ping.ok === true &&
      ping.status === 200 &&
      pingHit.headers['x-harness-bus-event'] === 'hook.test' &&
      pingHit.headers['x-harness-bus-signature'] === expectedSig &&
      pingHit.json.event === 'hook.test' &&
      pingHit.json.data.hookId === 'notify',
    JSON.stringify({ ping, sigMatch: pingHit.headers['x-harness-bus-signature'] === expectedSig }),
  );

  saveHook({
    id: 'fail-only',
    name: 'Fail Alerts',
    url: `${baseUrl}/fail-only`,
    events: ['job.failed'],
    workspaces: ['ws-only'],
  });
  saveHook({
    id: 'disabled-hook',
    name: 'Disabled',
    url: `${baseUrl}/disabled`,
    events: ['job.done', 'job.failed'],
    enabled: false,
  });

  received.length = 0;
  const doneResults = await dispatchEventHooks({
    event: 'job.done',
    jobId: 'job-1',
    agent: 'ws-main~api',
    receipt: { status: 'done', durationMs: 1400, toolCalls: 2, model: 'gpt-5', tokens: { input: 100, output: 50 }, prompt: 'ship feature' },
  });
  check(
    'dispatchEventHooks delivers job.done only to enabled matching hooks',
    doneResults.length === 1 &&
      doneResults[0].ok &&
      received.length === 1 &&
      received[0].url === '/hook' &&
      received[0].json.event === 'job.done' &&
      received[0].json.data.workspaceId === 'ws-main' &&
      received[0].json.data.topic === 'api' &&
      received[0].json.data.tokens.input === 100,
    JSON.stringify({ doneResults, urls: received.map((r) => r.url) }),
  );

  received.length = 0;
  const failResults = await dispatchEventHooks({
    event: 'job.done',
    jobId: 'job-2',
    agent: 'ws-only~coder',
    error: 'upstream timeout',
    receipt: { status: 'failed', durationMs: 5000, prompt: 'run build' },
  });
  check(
    'dispatchEventHooks routes failed job.done events as job.failed and honors workspace filter',
    failResults.length === 2 &&
      received.length === 2 &&
      received.some((r) => r.url === '/fail-only' && r.json.event === 'job.failed' && r.json.data.error === 'upstream timeout'),
    JSON.stringify({ count: failResults.length, urls: received.map((r) => r.url) }),
  );

  received.length = 0;
  const intResults = await dispatchEventHooks({
    event: 'job.interrupted',
    jobId: 'job-3',
    agent: 'ws-main~api',
    prompt: 'interrupted work',
  });
  check(
    'dispatchEventHooks delivers job.interrupted events accurately',
    intResults.length === 1 && received[0]?.json?.event === 'job.interrupted' && received[0]?.json?.data?.status === 'interrupted',
    JSON.stringify({ intResults, ev: received[0]?.json }),
  );

  saveHook({ id: 'broken-ep', url: `${baseUrl}/fail`, events: ['job.done'] });
  const logs = [];
  const brokenRes = await dispatchEventHooks(
    { event: 'job.done', jobId: 'job-4', agent: 'ws-main~api', receipt: { status: 'done' } },
    { log: (m) => logs.push(m) },
  );
  check(
    'dispatchEventHooks swallows non-2xx errors gracefully and logs failure without throwing',
    brokenRes.some((r) => r.id === 'broken-ep' && !r.ok && r.status === 500) && logs.some((l) => l.includes('broken-ep')),
    JSON.stringify({ brokenRes, logs }),
  );

  const cleared = saveHook({ id: 'notify', clearSecret: true });
  check('clearSecret removes stored webhook secret cleanly', cleared.hasSecret === false && cleared.secretHint === '', JSON.stringify(cleared));

  removeHook('broken-ep');
  removeHook('disabled-hook');
  removeHook('fail-only');
  removeHook('notify');
  check('removeHook deletes hooks from store', listHooks().length === 0);

  writeFileSync(hooksPath, '{not valid json', 'utf8');
  let corruptRefused = false;
  try {
    saveHook({ id: 'safe', url: `${baseUrl}/hook` });
  } catch {
    corruptRefused = true;
  }
  check('corrupt hooks.json refuses overwrite instead of silently wiping config', corruptRefused && readFileSync(hooksPath, 'utf8') === '{not valid json');

  resetThreadsForTest();
  const th = await resolveThread({ cwd: wsDir, topic: 'child', cli: 'dsh' });
  const tok = issueManagedToken(th.key).token;
  let guardBlocked = true;
  try {
    for (const op of ['hook.list', 'hook.save', 'hook.remove', 'hook.test']) {
      let denied = false;
      try {
        scopeArgs(op, { callerAgent: th.key, callerToken: tok, id: 'notify' });
      } catch {
        denied = true;
      }
      if (!denied) guardBlocked = false;
    }
  } finally {
    revokeManagedTokens(th.key);
  }
  const prevManaged = process.env.HARNESS_BUS_MANAGED_AGENT;
  process.env.HARNESS_BUS_MANAGED_AGENT = th.key;
  const cliErr = [];
  let cliCode = 0;
  try {
    cliCode = await runCli(['hook', 'list'], { out: () => {}, err: (s) => cliErr.push(s) });
  } finally {
    if (prevManaged === undefined) delete process.env.HARNESS_BUS_MANAGED_AGENT;
    else process.env.HARNESS_BUS_MANAGED_AGENT = prevManaged;
  }
  check(
    'managed child agents are denied hook ops at daemon guard and CLI levels',
    guardBlocked && cliCode === 1 && cliErr.some((l) => l.includes('hbus hook')),
    JSON.stringify({ guardBlocked, cliCode, cliErr }),
  );
} finally {
  server.close();
  delete process.env.AGENTD_HOOKS_FILE;
  rmSync(tmp, { recursive: true, force: true });
}

console.log(process.exitCode ? '\n=> ✗ HOOKS TEST FAILED' : '\n=> ✓ HOOKS TEST OK');
process.exit(process.exitCode ?? 0);
