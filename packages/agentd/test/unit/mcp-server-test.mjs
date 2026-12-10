import '../lib/isolate.mjs';
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createMcpServer } from '../../cli/mcp.mjs';
import { runCli } from '../../cli/index.mjs';
import { check } from '../lib/scheduler.mjs';

const AGENTD_ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
const HBUS_BIN = join(AGENTD_ROOT, 'cli', 'hbus.mjs');

console.log('\n=== mcp stdio server ===\n');

const tmp = mkdtempSync(join(tmpdir(), 'hbus-mcp-test-'));
const ws = join(tmp, 'proj');
mkdirSync(ws, { recursive: true });

try {
  const calls = [];
  const server = createMcpServer({
    defaultCwd: ws,
    version: '0.2.6',
    callDaemon: async (op, params) => {
      calls.push({ op, params });
      if (op === 'thread.list') {
        return {
          types: ['claude', 'codex'],
          clis: [
            { type: 'claude', installed: true },
            { type: 'codex', installed: true },
          ],
          workspaces: [{ id: 'ws-proj', label: 'proj', root: ws, threads: [] }],
        };
      }
      if (op === 'role.list') return { roles: [{ id: 'reviewer', name: '代码审查', role: '审查代码', type: 'codex' }] };
      if (op === 'provider.list') return { providers: [{ id: 'relay', name: 'Relay', types: ['codex'], models: ['gpt-5'] }] };
      if (op === 'hello') return { types: ['claude', 'codex'], clis: [{ type: 'codex', installed: true }] };
      if (op === 'cli.models') return { default: 'gpt-5', models: [{ value: 'gpt-5', name: 'GPT-5' }], effort: { current: 'high', options: [{ value: 'high', name: '高' }] } };
      if (op === 'cli.effort') return { current: 'high', options: [{ value: 'high', name: '高' }] };
      if (op === 'run') return { jobId: 'job-run-1', thread: 'ws-proj~api', cli: 'codex', done: true, reply: { text: 'all good' } };
      if (op === 'fanout') return { total: 2, succeeded: 2, failed: 0, running: 0, results: [{ cli: 'claude', ok: true, reply: 'ok1' }, { cli: 'codex', ok: true, reply: 'ok2' }] };
      if (op === 'tail') return { jobId: 'job-run-1', agent: 'ws-proj~api', running: false, phase: 'done', text: 'all good', toolCalls: 1 };
      if (op === 'wait') return { reason: 'done', jobId: 'job-run-1', snapshot: { jobId: 'job-run-1', agent: 'ws-proj~api', phase: 'done', text: 'done' } };
      if (op === 'thread.cancel') return { cancelled: 'job-run-1' };
      if (op === 'thread.remove') return { removed: 'ws-proj~api' };
      if (op === 'thread.get') return { key: 'ws-proj~api', id: 'api', topic: 'api', cwd: ws, dir: '.', type: 'codex', alive: true, busy: false, waiting: 0 };
      if (op === 'thread.transcript') return { total: 1, hasMore: false, entries: [{ seq: 1, role: 'assistant', text: 'hello' }] };
      if (op === 'thread.queue') return { thread: 'ws-proj~api', running: null, waiting: [] };
      throw new Error(`unexpected op ${op}`);
    },
  });

  const initRes = await server.handleMessage({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } });
  const notifRes = await server.handleMessage({ jsonrpc: '2.0', method: 'notifications/initialized' });
  const pingRes = await server.handleMessage({ jsonrpc: '2.0', id: 2, method: 'ping' });
  const listToolsRes = await server.handleMessage({ jsonrpc: '2.0', id: 3, method: 'tools/list' });
  const badMethod = await server.handleMessage({ jsonrpc: '2.0', id: 4, method: 'resources/unknown' });
  const badTool = await server.handleMessage({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'no_such_tool', arguments: {} } });

  check(
    'MCP JSON-RPC lifecycle handles initialize, notifications, ping, tools/list, and protocol errors',
    initRes.result?.protocolVersion === '2025-03-26' &&
      initRes.result?.serverInfo?.name === 'harness-bus' &&
      notifRes === null &&
      Object.keys(pingRes.result ?? {}).length === 0 &&
      listToolsRes.result?.tools?.length === 8 &&
      badMethod.error?.code === -32601 &&
      badTool.error?.code === -32602,
    JSON.stringify({ initRes, notifRes, toolCount: listToolsRes.result?.tools?.length, badMethod: badMethod.error, badTool: badTool.error }),
  );

  const rList = await server.handleMessage({ jsonrpc: '2.0', id: 10, method: 'tools/call', params: { name: 'hbus_list', arguments: {} } });
  const rModels = await server.handleMessage({ jsonrpc: '2.0', id: 11, method: 'tools/call', params: { name: 'hbus_models', arguments: { cli: 'codex', model: 'gpt-5' } } });
  const rRun = await server.handleMessage({ jsonrpc: '2.0', id: 12, method: 'tools/call', params: { name: 'hbus_run', arguments: { cli: 'codex', topic: 'api', prompt: 'check auth', waitSec: 30 } } });
  const rFanout = await server.handleMessage({ jsonrpc: '2.0', id: 13, method: 'tools/call', params: { name: 'hbus_fanout', arguments: { targets: ['claude', 'codex'], prompt: 'review pr' } } });
  const rTail = await server.handleMessage({ jsonrpc: '2.0', id: 14, method: 'tools/call', params: { name: 'hbus_tail', arguments: { target: 'job-run-1', mode: 'summary' } } });
  const rWait = await server.handleMessage({ jsonrpc: '2.0', id: 15, method: 'tools/call', params: { name: 'hbus_wait', arguments: { jobIds: ['job-run-1'], timeoutSec: 10 } } });
  const rCancel = await server.handleMessage({ jsonrpc: '2.0', id: 16, method: 'tools/call', params: { name: 'hbus_cancel', arguments: { target: 'job-run-1' } } });
  const rThreadShow = await server.handleMessage({ jsonrpc: '2.0', id: 17, method: 'tools/call', params: { name: 'hbus_thread', arguments: { action: 'show', target: 'api' } } });
  const rThreadTx = await server.handleMessage({ jsonrpc: '2.0', id: 18, method: 'tools/call', params: { name: 'hbus_thread', arguments: { action: 'transcript', target: 'api', limit: 10 } } });
  const rThreadQ = await server.handleMessage({ jsonrpc: '2.0', id: 19, method: 'tools/call', params: { name: 'hbus_thread', arguments: { action: 'queue', target: 'api' } } });
  const rBadRun = await server.handleMessage({ jsonrpc: '2.0', id: 20, method: 'tools/call', params: { name: 'hbus_run', arguments: { prompt: '   ' } } });

  check(
    'all 8 MCP tools route cleanly to agentd operations and return formatted text or isError on validation failure',
    !rList.result?.isError &&
      rList.result?.content?.[0]?.text?.includes('claude') &&
      !rModels.result?.isError &&
      rModels.result?.content?.[0]?.text?.includes('gpt-5') &&
      !rRun.result?.isError &&
      rRun.result?.content?.[0]?.text?.includes('all good') &&
      !rFanout.result?.isError &&
      !rTail.result?.isError &&
      !rWait.result?.isError &&
      !rCancel.result?.isError &&
      rThreadShow.result?.content?.[0]?.text?.includes('ws-proj~api') &&
      rThreadTx.result?.content?.[0]?.text?.includes('hello') &&
      rThreadQ.result?.content?.[0]?.text?.includes('排队队列') &&
      rBadRun.result?.isError === true,
    JSON.stringify({ ops: calls.map((c) => c.op), badRun: rBadRun.result }),
  );

  const prevManaged = process.env.HARNESS_BUS_MANAGED_AGENT;
  process.env.HARNESS_BUS_MANAGED_AGENT = 'ws-proj~child';
  const managedErr = [];
  let managedCode = 0;
  try {
    managedCode = await runCli(['mcp'], { out: () => {}, err: (s) => managedErr.push(s) });
  } finally {
    if (prevManaged === undefined) delete process.env.HARNESS_BUS_MANAGED_AGENT;
    else process.env.HARNESS_BUS_MANAGED_AGENT = prevManaged;
  }
  check(
    'managed child agents are blocked from launching nested hbus mcp servers',
    managedCode === 1 && managedErr.some((l) => l.includes('hbus mcp')),
    JSON.stringify({ managedCode, managedErr }),
  );

  const child = spawn(process.execPath, [HBUS_BIN, 'mcp', '-C', ws], {
    env: { ...process.env, HBUS_NO_UPDATE_CHECK: '1' },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', (d) => (stdout += d));
  child.stderr.on('data', (d) => (stderr += d));

  const payload = [
    JSON.stringify({ jsonrpc: '2.0', id: 'init', method: 'initialize', params: { protocolVersion: '2025-03-26' } }),
    JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
    JSON.stringify({ jsonrpc: '2.0', id: 'p', method: 'ping' }),
    JSON.stringify({ jsonrpc: '2.0', id: 'tl', method: 'tools/list' }),
    '{bad-json',
  ].join('\n') + '\n';
  child.stdin.end(payload);

  const exitCode = await new Promise((resolveExit) => {
    const t = setTimeout(() => {
      child.kill?.('SIGKILL');
      resolveExit(-1);
    }, 8_000);
    child.once('exit', (code) => {
      clearTimeout(t);
      resolveExit(code);
    });
  });

  const frames = stdout
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  check(
    'live hbus mcp stdio process speaks pure newline-delimited JSON-RPC 2.0 and exits cleanly on stdin EOF',
    exitCode === 0 &&
      stderr.trim() === '' &&
      frames.length === 4 &&
      frames.some((f) => f.id === 'init' && f.result?.serverInfo?.name === 'harness-bus') &&
      frames.some((f) => f.id === 'p' && f.result) &&
      frames.some((f) => f.id === 'tl' && f.result?.tools?.length === 8) &&
      frames.some((f) => f.id === null && f.error?.code === -32700),
    JSON.stringify({ exitCode, stderr, frameCount: frames.length, ids: frames.map((f) => f.id) }),
  );
} finally {
  rmSync(tmp, { recursive: true, force: true });
}

console.log(process.exitCode ? '\n=> ✗ MCP SERVER TEST FAILED' : '\n=> ✓ MCP SERVER TEST OK');
process.exit(process.exitCode ?? 0);
