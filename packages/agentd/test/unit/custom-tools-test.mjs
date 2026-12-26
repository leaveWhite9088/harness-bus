import '../lib/isolate.mjs';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { check } from '../lib/scheduler.mjs';

const {
  AGENTS,
  CUSTOM_TOOLS_FILE,
  cliAvailability,
  getCustomTool,
  listCustomTools,
  resetCustomToolsForTest,
  saveCustomTool,
} = await import('../../core/env/index.mjs');
const { issueManagedToken, pool, probeCustomTool, revokeManagedTokens } = await import('../../core/pool/index.mjs');
const { cleanInstanceProvider } = await import('../../core/providers/index.mjs');
const threads = await import('../../core/threads/index.mjs');
const { MANAGED_AGENT_ALLOWED, scopeArgs } = await import('../../daemon/guard.mjs');
const { buildOps } = await import('../../daemon/ops/index.mjs');
const { managedBlockedLabel, parseArgv } = await import('../../cli/common.mjs');
const { runCli } = await import('../../cli/index.mjs');
const { formatCliStatusLines } = await import('../../cli/format-common.mjs');

console.log('\n=== custom external standard ACP tools ===\n');

const dataDir = process.env.AGENTD_DATA_DIR;
const bridgeDir = join(dataDir, 'fake-acp-bridge');
mkdirSync(bridgeDir, { recursive: true });
const bridgePath = join(bridgeDir, 'bridge.mjs');

// Minimal standard stdio ACP server for end-to-end verification (zero network, zero real CLI).
writeFileSync(
  bridgePath,
  `import { createInterface } from 'node:readline';
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
let permWaiter = null;
let sessionSeq = 0;
rl.on('line', (line) => {
  if (!line.trim()) return;
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (typeof msg.method === 'string') {
    if (msg.method === 'initialize') {
      return send({
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          protocolVersion: 1,
          agentInfo: { name: 'mock-omics-acp', version: '0.1.0' },
          agentCapabilities: { loadSession: true },
        },
      });
    }
    if (msg.method === 'session/new') {
      const sessionId = 'mock-sess-' + (++sessionSeq);
      return send({
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          sessionId,
          configOptions: [
            {
              id: 'model',
              currentValue: 'omics-readonly-v1',
              options: [{ value: 'omics-readonly-v1', name: 'Omics Readonly v1' }],
            },
          ],
        },
      });
    }
    if (msg.method === 'session/prompt') {
      const promptId = msg.id;
      const sessionId = msg.params?.sessionId || 'mock-sess-1';
      if (process.argv.includes('--ask-permission')) {
        permWaiter = (permRes) => {
          const outcome = permRes?.outcome?.optionId || permRes?.outcome?.outcome || 'none';
          const text = JSON.stringify({
            args: process.argv.slice(2),
            envSecret: process.env.MOCK_API_KEY || null,
            envTag: process.env.MOCK_TAG || null,
            permissionOutcome: outcome,
          });
          send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } } });
          send({ jsonrpc: '2.0', id: promptId, result: { stopReason: 'end_turn' } });
        };
        return send({
          jsonrpc: '2.0',
          id: 9001,
          method: 'session/request_permission',
          params: {
            sessionId,
            toolCall: { toolCallId: 'tc-1', title: 'Write file' },
            options: [
              { optionId: 'allow-once', kind: 'allow_once', name: 'Allow once' },
              { optionId: 'reject-once', kind: 'reject_once', name: 'Reject' },
            ],
          },
        });
      }
      const text = JSON.stringify({
        args: process.argv.slice(2),
        envSecret: process.env.MOCK_API_KEY || null,
        envTag: process.env.MOCK_TAG || null,
      });
      send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } } });
      return send({ jsonrpc: '2.0', id: promptId, result: { stopReason: 'end_turn' } });
    }
    return send({ jsonrpc: '2.0', id: msg.id, result: {} });
  }
  if (msg.id === 9001 && permWaiter) {
    const fn = permWaiter;
    permWaiter = null;
    fn(msg.result);
  }
});
`,
  'utf8',
);

const throwsMatch = (fn, re) => {
  try {
    fn();
    return false;
  } catch (err) {
    return re.test(String(err?.message ?? err));
  }
};

// 1. Validation & secret masking
check('rejects built-in CLI collision', throwsMatch(() => saveCustomTool({ id: 'codex', command: process.execPath }), /内置 CLI 冲突/));
check('rejects reserved tool id', throwsMatch(() => saveCustomTool({ id: 'native', command: process.execPath }), /系统保留名/));
check('rejects empty command', throwsMatch(() => saveCustomTool({ id: 'mytool', command: '   ' }), /启动命令/));
check(
  'rejects protected system env key overrides',
  throwsMatch(() => saveCustomTool({ id: 'mytool', command: process.execPath, env: { HARNESS_BUS_MANAGED_TOKEN: 'spoof' } }), /受保护的系统环境变量/),
);
check(
  'rejects invalid permission mode',
  throwsMatch(() => saveCustomTool({ id: 'mytool', command: process.execPath, permission: 'yolo' }), /auto.*reject/),
);

const saved = saveCustomTool({
  id: 'omics-ro',
  name: 'OmicOS Readonly',
  description: 'Read-only local bio ACP bridge',
  command: process.execPath,
  args: [bridgePath, '--ask-permission', '--mode=readonly'],
  env: { MOCK_API_KEY: 'sk-test-secret-12345', MOCK_TAG: 'bio-v1' },
  permission: 'reject',
  worktree: false,
});

check(
  'saved custom tool masks sensitive env values while keeping non-sensitive values visible',
  saved.id === 'omics-ro' &&
    saved.installed === true &&
    saved.permission === 'reject' &&
    saved.worktree === false &&
    saved.env.MOCK_API_KEY === '***' &&
    saved.env.MOCK_TAG === 'bio-v1',
  JSON.stringify(saved),
);

const rawDisk = JSON.parse(readFileSync(CUSTOM_TOOLS_FILE, 'utf8'));
check('tools.json persists under isolated global/ dir', rawDisk.version === 1 && rawDisk.tools.length === 1 && rawDisk.tools[0].id === 'omics-ro');

// Reload from disk cleanly
resetCustomToolsForTest();
check('reloading custom tools from disk restores AGENTS proxy visibility', Object.hasOwn(AGENTS, 'omics-ro') && Object.keys(AGENTS).includes('omics-ro'));
check('custom tool refuses third-party provider binding cleanly', throwsMatch(() => cleanInstanceProvider({ id: 'acme' }, 'omics-ro'), /cannot use another provider/));

// 2. cliAvailability & hbus list formatting
const avail = cliAvailability();
const customRow = avail.find((c) => c.type === 'omics-ro');
check('cliAvailability marks custom tool with custom=true', Boolean(customRow?.custom && customRow.installed));
const listLines = formatCliStatusLines(avail, Object.keys(AGENTS));
check(
  'formatCliStatusLines prints dedicated custom external tool line without polluting builtin counts',
  listLines.some((l) => l.includes('自定义外部工具 (1): omics-ro')) && !listLines[0].includes('omics-ro'),
  JSON.stringify(listLines),
);

// 3. Handshake test (`probeCustomTool`) — zero LLM prompt cost
const probeRes = await probeCustomTool('omics-ro', { timeoutMs: 15_000 });
check(
  'probeCustomTool verifies standard ACP initialize + session/new + models',
  probeRes.ok === true &&
    probeRes.agentInfo?.name === 'mock-omics-acp' &&
    probeRes.models?.some((m) => m.value === 'omics-readonly-v1'),
  JSON.stringify(probeRes),
);

// 4. End-to-end thread execution: reject permission + skip automatic worktree in a git repo + raw env reaches child
const repoDir = join(dataDir, 'git-repo');
mkdirSync(repoDir, { recursive: true });
execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir, stdio: 'ignore' });
execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir, stdio: 'ignore' });
execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repoDir, stdio: 'ignore' });
writeFileSync(join(repoDir, 'README.md'), 'hello\n', 'utf8');
execFileSync('git', ['add', 'README.md'], { cwd: repoDir, stdio: 'ignore' });
execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir, stdio: 'ignore' });

const resolved = await threads.resolveThread({ cwd: repoDir, topic: 'bio-check', cli: 'omics-ro', role: 'coder' });
check(
  'custom tool with worktree=false skips automatic worktree isolation even for coder role',
  resolved.thread.type === 'omics-ro' && !resolved.thread.isolation,
  JSON.stringify(resolved.thread),
);

const agent = pool.get(resolved.key);
const turn1 = await agent.prompt('check permission reject', { timeoutMs: 15_000 });
const payload1 = JSON.parse(turn1.text);
check(
  'permission=reject denies session/request_permission and child receives raw env & args',
  payload1.permissionOutcome === 'reject-once' &&
    payload1.envSecret === 'sk-test-secret-12345' &&
    payload1.envTag === 'bio-v1' &&
    payload1.args.includes('--mode=readonly'),
  JSON.stringify(payload1),
);

// 5. Updating custom tool while idle takes effect on next turn via daemon ops
const ops = buildOps({ protocol: 3, startedAt: 'now', idleInstanceMs: 60_000 });
await ops['tool.save']({
  id: 'omics-ro',
  permission: 'auto',
  env: { MOCK_API_KEY: 'sk-test-secret-99999', MOCK_TAG: 'bio-v2' },
});
const turn2 = await agent.prompt('check permission auto after update', { timeoutMs: 15_000 });
const payload2 = JSON.parse(turn2.text);
check(
  'updating custom tool while idle restarts process and applies new permission=auto & env on next turn',
  payload2.permissionOutcome === 'allow-once' &&
    payload2.envSecret === 'sk-test-secret-99999' &&
    payload2.envTag === 'bio-v2',
  JSON.stringify(payload2),
);

// 6. Managed child agent guard (fail-closed)
check('managed guard allows tool.list but denies tool.save/tool.remove/tool.test', MANAGED_AGENT_ALLOWED.has('tool.list') && !MANAGED_AGENT_ALLOWED.has('tool.save') && !MANAGED_AGENT_ALLOWED.has('tool.remove') && !MANAGED_AGENT_ALLOWED.has('tool.test'));
check(
  'CLI managedBlockedLabel blocks tool write/test subcommands while allowing list/show',
  managedBlockedLabel('tool', ['add']) === 'hbus tool add' &&
    managedBlockedLabel('tool', ['remove']) === 'hbus tool remove' &&
    managedBlockedLabel('tool', ['test']) === 'hbus tool test' &&
    managedBlockedLabel('tool', ['list']) === null &&
    managedBlockedLabel('tool', ['show']) === null,
);

const { token: managedTok } = issueManagedToken(resolved.key);
try {
  const allowedList = scopeArgs('tool.list', { callerAgent: resolved.key, callerToken: managedTok });
  check('scopeArgs allows managed agent tool.list', allowedList.caller === 'managed');
  check(
    'scopeArgs denies managed agent tool.save',
    throwsMatch(() => scopeArgs('tool.save', { id: 'evil', command: 'sh', callerAgent: resolved.key, callerToken: managedTok }), /not allowed/),
  );
  check(
    'scopeArgs denies managed agent tool.remove',
    throwsMatch(() => scopeArgs('tool.remove', { id: 'omics-ro', callerAgent: resolved.key, callerToken: managedTok }), /not allowed/),
  );
} finally {
  revokeManagedTokens(resolved.key);
}

// 7. CLI parseArgv & argument guards for hbus tool
{
  const p = parseArgv(['tool', 'add', 'demo', '--cmd', 'node', '--arg', 'a,b', '--arg=--flag', '--env', 'A=1,2', '--env', 'B=3', '--', '--extra', 'val']);
  check(
    'parseArgv preserves repeatable --arg/--env with commas and passthrough args after --',
    JSON.stringify(p.flags.arg) === JSON.stringify(['a,b', '--flag']) &&
      JSON.stringify(p.flags.env) === JSON.stringify(['A=1,2', 'B=3']) &&
      JSON.stringify(p.afterDash) === JSON.stringify(['--extra', 'val']),
    JSON.stringify(p),
  );

  const capture = async (argv) => {
    const out = [];
    const err = [];
    const code = await runCli(argv, { out: (s) => out.push(String(s)), err: (s) => err.push(String(s)) });
    return { code, out: out.join('\n'), err: err.join('\n') };
  };
  const stray = await capture(['tool', 'add', 'demo', 'extra-bogus', '--cmd', 'node']);
  check('hbus tool add rejects stray positional before --', stray.code === 2 && stray.err.includes('未知参数'), JSON.stringify(stray));
  const conflictWt = await capture(['tool', 'add', 'demo', '--cmd', 'node', '--worktree', '--no-worktree']);
  check('hbus tool add rejects --worktree + --no-worktree conflict', conflictWt.code === 2 && conflictWt.err.includes('参数冲突'), JSON.stringify(conflictWt));
  const helpRes = await capture(['tool', '--help']);
  check('hbus tool --help prints custom tool usage', helpRes.code === 0 && helpRes.out.includes('hbus tool add|save'), JSON.stringify(helpRes));
}

// 8. Removal via daemon op cleans up idle process & removes tool
const rmRes = await ops['tool.remove']({ id: 'omics-ro' });
check('tool.remove deletes tool and updates AGENTS proxy', rmRes.removed === true && !getCustomTool('omics-ro') && !Object.hasOwn(AGENTS, 'omics-ro'));
check('listCustomTools is empty after removal', listCustomTools().length === 0);

// Clean up any leftover agent process cleanly
await agent.shutdown({ clearQueue: true, dispose: true }).catch(() => {});
threads.resetThreadsForTest();

console.log(process.exitCode ? '\n=> ✗ CUSTOM TOOLS FAILED' : '\n=> ✓ CUSTOM TOOLS OK');
process.exit(process.exitCode ?? 0);
