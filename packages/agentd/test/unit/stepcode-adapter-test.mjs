import '../lib/isolate.mjs';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { attachLineReader, killTree } from '../../core/base/index.mjs';
import { parseJson, withTmp, writeBinWrapper } from '../lib/helpers.mjs';
import { check } from '../lib/scheduler.mjs';

const ADAPTER = join(dirname(dirname(dirname(fileURLToPath(import.meta.url)))), 'pi-adapter', 'acp-adapter.mjs');

console.log('\n=== stepcode rpc adapter ===\n');

function createAcpClient(env) {
  const proc = spawn(process.execPath, [ADAPTER], { env, stdio: ['pipe', 'pipe', 'pipe'] });
  const pending = new Map();
  const notifications = [];
  let stderr = '';
  attachLineReader(proc.stdout, (line) => {
    const msg = parseJson(line);
    if (!msg) return;
    if (msg.id != null && pending.has(msg.id)) {
      const fn = pending.get(msg.id);
      pending.delete(msg.id);
      fn(msg);
    } else if (msg.method) notifications.push(msg);
  });
  proc.stderr.setEncoding('utf8');
  proc.stderr.on('data', (d) => { stderr += d; });
  let nextId = 1;
  const request = (method, params = {}, timeoutMs = 8000) =>
    new Promise((resolve, reject) => {
      const id = nextId++;
      const t = setTimeout(() => { pending.delete(id); reject(new Error(`timeout on ${method}; stderr=${stderr.slice(-400)}`)); }, timeoutMs);
      pending.set(id, (msg) => { clearTimeout(t); resolve(msg); });
      proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
  const close = async () => {
    try { proc.stdin.end(); killTree(proc); } catch {}
    if (proc.exitCode === null && proc.signalCode === null) {
      await new Promise((r) => proc.once('close', r));
    }
  };
  return { request, notifications, close };
}

await withTmp('stepcode-adapter-test-', async (tmp) => {
  // 1. Missing PI_RPC_BIN fails initialize cleanly with adapter-specific error
  {
    const c = createAcpClient({
      ...process.env,
      PI_RPC_BIN: join(tmp, process.platform === 'win32' ? 'no-step.exe' : 'no-step'),
      PI_ADAPTER_NAME: 'stepcode',
      PI_ADAPTER_TITLE: 'Step Code (RPC adapter)',
      PI_SESSION_DIR: join(tmp, 'missing-sess'),
    });
    try {
      const init = await c.request('initialize', { protocolVersion: 1 });
      check('initialize fails cleanly when PI_RPC_BIN does not exist', Boolean(init?.error?.message?.includes('stepcode binary not found')), JSON.stringify(init));
    } finally {
      await c.close();
    }
  }

  // 2. Standalone binary spawn, PI_RPC_ARGS forwarding, extension_ui_request auto-handling, streaming & tool kinds
  const workDir = join(tmp, 'work dir');
  const sessDir = join(tmp, 'sessions');
  const rulesFile = join(tmp, 'rules.md');
  const argsLog = join(tmp, 'args.json');
  const uiLog = join(tmp, 'ui-responses.json');
  mkdirSync(workDir, { recursive: true });
  mkdirSync(sessDir, { recursive: true });
  writeFileSync(rulesFile, 'ALWAYS FOLLOW TEST RULES\n', 'utf8');

  const fakeJs = join(tmp, 'fake-step.mjs');
  const sessFile = join(sessDir, '2026-12-07_step-sid-1.jsonl');
  writeFileSync(
    fakeJs,
    `import { writeFileSync } from 'node:fs';
import readline from 'node:readline';
writeFileSync(${JSON.stringify(argsLog)}, JSON.stringify(process.argv.slice(2)), 'utf8');
const uiResponses = [];
const out = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
let model = { provider: 'step', id: 'step-3.7-flash', name: 'step-3.7-flash', reasoning: true };
let thinkingLevel = 'medium';
const pendingUi = new Map();
const askUi = (req) => new Promise((resolve) => {
  pendingUi.set(req.id, (resp) => { uiResponses.push(resp); writeFileSync(${JSON.stringify(uiLog)}, JSON.stringify(uiResponses), 'utf8'); resolve(resp); });
  out({ type: 'extension_ui_request', ...req });
});
readline.createInterface({ input: process.stdin }).on('line', async (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.type === 'extension_ui_response') {
    const fn = pendingUi.get(msg.id);
    if (fn) { pendingUi.delete(msg.id); fn(msg); }
    return;
  }
  const ok = (data) => out({ type: 'response', id: msg.id, command: msg.type, success: true, ...(data !== undefined ? { data } : {}) });
  if (msg.type === 'new_session') {
    writeFileSync(${JSON.stringify(sessFile)}, JSON.stringify({ type: 'session', id: 'step-sid-1' }) + '\\n', 'utf8');
    out({ type: 'extension_ui_request', id: 'ui-notify-1', method: 'notify', message: 'hello', notifyType: 'info' });
    await askUi({ id: 'ui-full-1', method: 'select', title: 'Enable Full Access?', options: ['Yes, continue anyway — apply full access for this session', "Yes, and don't ask again — enable full access and remember this choice", 'Cancel — go back without enabling full access'] });
    ok({ cancelled: false });
  } else if (msg.type === 'get_state') ok({ sessionId: 'step-sid-1', sessionFile: ${JSON.stringify(sessFile)}, model, thinkingLevel });
  else if (msg.type === 'get_available_models') ok({ models: [model, { provider: 'step', id: 'step-5', name: 'step-5', reasoning: true }] });
  else if (msg.type === 'get_available_thinking_levels') ok({ levels: ['off', 'low', 'medium', 'high', 'max'] });
  else if (msg.type === 'set_model') { model = { provider: msg.provider, id: msg.modelId, name: msg.modelId, reasoning: true }; ok(model); }
  else if (msg.type === 'set_thinking_level') { thinkingLevel = msg.level; ok(); }
  else if (msg.type === 'get_session_stats') ok({ contextUsage: { tokens: 2048, contextWindow: 262144, percent: 0.78 }, tokens: { input: 1000, output: 1048 }, cost: 0.01 });
  else if (msg.type === 'compact') ok({ summary: 'compacted' });
  else if (msg.type === 'prompt') {
    ok();
    out({ type: 'agent_start' });
    if (msg.message === 'fail-settled') {
      out({ type: 'message_end', message: { role: 'assistant', stopReason: 'stop' } });
      out({ type: 'agent_settled', failure: { kind: 'incomplete_turn', reason: 'no_visible_output', message: 'model produced no visible output' } });
      return;
    }
    const confirmResp = await askUi({ id: 'ui-confirm-1', method: 'confirm', title: 'Approve run_command', message: 'echo ok' });
    const inputResp = await askUi({ id: 'ui-input-1', method: 'input', title: 'Optional note' });
    out({ type: 'tool_execution_start', toolCallId: 'tc-1', toolName: 'read_file', args: { path: 'a.txt' } });
    out({ type: 'tool_execution_end', toolCallId: 'tc-1', toolName: 'read_file', isError: false, result: { content: [{ type: 'text', text: 'content' }] } });
    out({ type: 'tool_execution_start', toolCallId: 'tc-2', toolName: 'run_command', args: { command: 'echo ok' } });
    out({ type: 'tool_execution_end', toolCallId: 'tc-2', toolName: 'run_command', isError: false, result: { content: [{ type: 'text', text: 'ok' }] } });
    out({ type: 'message_update', assistantMessageEvent: { type: 'thinking_delta', delta: 'thinking...' } });
    out({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'CONFIRMED=' + String(confirmResp.confirmed) + ' CANCELLED=' + String(inputResp.cancelled) } });
    out({ type: 'message_end', message: { role: 'assistant', stopReason: 'stop' } });
    out({ type: 'agent_settled' });
  } else ok({});
});`,
    'utf8',
  );

  const binWrapper = writeBinWrapper(tmp, process.platform === 'win32' ? 'fake step' : 'fake-step', fakeJs);
  const extraArgs = ['--include-live-events', '--approval-mode', 'auto', '--non-interactive-approval', 'allow', '--no-approve', '--no-update-check'];
  const c = createAcpClient({
    ...process.env,
    PI_RPC_BIN: binWrapper,
    PI_RPC_ARGS: JSON.stringify(extraArgs),
    PI_RPC_AUTO_APPROVE_UI: '1',
    PI_ADAPTER_NAME: 'stepcode',
    PI_ADAPTER_TITLE: 'Step Code (RPC adapter)',
    PI_SESSION_DIR: sessDir,
    AGENTD_BASE_CWD: workDir,
    AGENTD_APPEND_SYSTEM_PROMPT_FILE: rulesFile,
  });

  try {
    const init = await c.request('initialize', { protocolVersion: 1 });
    check(
      'initialize reports custom PI_ADAPTER_NAME/PI_ADAPTER_TITLE for stepcode',
      init?.result?.agentInfo?.name === 'stepcode' && init?.result?.agentInfo?.title === 'Step Code (RPC adapter)',
      JSON.stringify(init?.result?.agentInfo),
    );

    const sess = await c.request('session/new', { cwd: workDir, mcpServers: [] });
    const sid = sess?.result?.sessionId;
    const modelOpt = sess?.result?.configOptions?.find((o) => o.id === 'model');
    const thinkOpt = sess?.result?.configOptions?.find((o) => o.id === 'thinking');
    check(
      'session/new succeeds over standalone binary RPC and exposes model + thinking configOptions',
      sid === 'step-sid-1' && modelOpt?.currentValue === 'step/step-3.7-flash' && modelOpt?.options?.some((o) => o.value === 'step/step-5') && thinkOpt?.category === 'thought_level' && thinkOpt?.currentValue === 'medium',
      JSON.stringify({ sid, modelOpt, thinkOpt }),
    );

    const switched = await c.request('session/set_config_option', { sessionId: sid, configId: 'model', value: 'step/step-5' });
    const switchedThink = await c.request('session/set_config_option', { sessionId: sid, configId: 'thinking', value: 'high' });
    check(
      'session/set_config_option updates model and thinking level cleanly',
      switched?.result?.configOptions?.find((o) => o.id === 'model')?.currentValue === 'step/step-5' && switchedThink?.result?.configOptions?.find((o) => o.id === 'thinking')?.currentValue === 'high',
      JSON.stringify({ switched: switched?.result?.configOptions, switchedThink: switchedThink?.result?.configOptions }),
    );

    const promptRes = await c.request('session/prompt', { sessionId: sid, prompt: [{ type: 'text', text: 'hello' }] });
    const updates = c.notifications.filter((n) => n.method === 'session/update').map((n) => n.params.update);
    const text = updates.filter((u) => u.sessionUpdate === 'agent_message_chunk').map((u) => u.content?.text ?? '').join('');
    const thoughts = updates.filter((u) => u.sessionUpdate === 'agent_thought_chunk').map((u) => u.content?.text ?? '').join('');
    const toolStarts = updates.filter((u) => u.sessionUpdate === 'tool_call');
    const usage = updates.find((u) => u.sessionUpdate === 'usage_update');
    check(
      'session/prompt streams text/thoughts, maps Step Code tool kinds (read_file/run_command), and emits usage_update',
      promptRes?.result?.stopReason === 'end_turn' && text === 'CONFIRMED=true CANCELLED=true' && thoughts === 'thinking...' &&
        toolStarts.some((t) => t.title.startsWith('read_file:') && t.kind === 'read') &&
        toolStarts.some((t) => t.title.startsWith('run_command:') && t.kind === 'execute') &&
        usage?.used === 2048 && usage?.size === 262144,
      JSON.stringify({ stopReason: promptRes?.result?.stopReason, text, thoughts, toolStarts, usage }),
    );

    const spawnedArgs = existsSync(argsLog) ? JSON.parse(readFileSync(argsLog, 'utf8')) : [];
    check(
      'adapter forwards --mode rpc, --session-dir, PI_RPC_ARGS (--include-live-events etc.) and --append-system-prompt',
      ['--mode', 'rpc', ...extraArgs, '--append-system-prompt', rulesFile].every((a) => spawnedArgs.includes(a)),
      JSON.stringify(spawnedArgs),
    );

    const uiResponses = existsSync(uiLog) ? JSON.parse(readFileSync(uiLog, 'utf8')) : [];
    check(
      'extension_ui_request auto-handler picks session-scoped full access (never persistent), approves confirm, cancels input, and ignores notify',
      uiResponses.find((r) => r.id === 'ui-full-1')?.value === 'Yes, continue anyway — apply full access for this session' &&
        uiResponses.find((r) => r.id === 'ui-confirm-1')?.confirmed === true &&
        uiResponses.find((r) => r.id === 'ui-input-1')?.cancelled === true &&
        !uiResponses.some((r) => r.id === 'ui-notify-1'),
      JSON.stringify(uiResponses),
    );

    const compactRes = await c.request('session/prompt', { sessionId: sid, prompt: [{ type: 'text', text: '/compact' }] });
    check('adapter handles /compact passthrough cleanly', compactRes?.result?.stopReason === 'end_turn', JSON.stringify(compactRes));
    const settledFail = await c.request('session/prompt', { sessionId: sid, prompt: [{ type: 'text', text: 'fail-settled' }] });
    check('adapter surfaces agent_settled.failure instead of returning empty end_turn', Boolean(settledFail?.error?.message) && /model produced no visible output/i.test(settledFail.error.message), JSON.stringify(settledFail));
  } finally {
    await c.close();
  }

  // 3. AGENTD_VERIFY_BACKEND=1 genuinely launches backend binary on initialize and surfaces startup crashes
  const crashingJs = join(tmp, 'crash-step.mjs');
  writeFileSync(crashingJs, `console.error('unknown flag: --include-live-events'); process.exit(2);\n`, 'utf8');
  const crashingBin = writeBinWrapper(tmp, 'crash-step', crashingJs);
  const cBad = createAcpClient({
    ...process.env,
    PI_RPC_BIN: crashingBin,
    PI_ADAPTER_NAME: 'stepcode',
    PI_SESSION_DIR: join(tmp, 'crash-sess'),
    AGENTD_BASE_CWD: workDir,
    AGENTD_VERIFY_BACKEND: '1',
  });
  try {
    const initBad = await cBad.request('initialize', { protocolVersion: 1 });
    check(
      'AGENTD_VERIFY_BACKEND=1 catches backend startup crash on initialize with real stderr',
      Boolean(initBad?.error?.message?.includes('backend startup failed')) && /unknown flag: --include-live-events/.test(initBad.error.message),
      JSON.stringify(initBad),
    );
  } finally {
    await cBad.close();
  }

  const otherDir = join(tmp, 'other-work-dir');
  mkdirSync(otherDir, { recursive: true });
  const cGood = createAcpClient({
    ...process.env,
    PI_RPC_BIN: binWrapper,
    PI_RPC_AUTO_APPROVE_UI: '1',
    PI_ADAPTER_NAME: 'stepcode',
    PI_SESSION_DIR: join(tmp, 'verify-ok-sess'),
    AGENTD_BASE_CWD: workDir,
    AGENTD_VERIFY_BACKEND: '1',
    AGENTD_VERIFY_BACKEND_TIMEOUT_MS: '6000',
  });
  try {
    const initGood = await cGood.request('initialize', { protocolVersion: 1 });
    const afterSess = await cGood.request('session/new', { cwd: otherDir, mcpServers: [] });
    check(
      'AGENTD_VERIFY_BACKEND=1 verifies backend on initialize, stops verification child cleanly, and allows follow-up session/new in another cwd',
      initGood?.result?.agentInfo?.name === 'stepcode' && Boolean(afterSess?.result?.sessionId),
      JSON.stringify({ initGood, afterSess }),
    );
  } finally {
    await cGood.close();
  }
});

console.log(process.exitCode ? '\n=> ✗ STEPCODE ADAPTER BROKEN' : '\n=> ✓ STEPCODE ADAPTER OK');
process.exit(process.exitCode ?? 0);
