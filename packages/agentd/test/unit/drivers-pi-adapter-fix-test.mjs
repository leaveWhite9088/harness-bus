import { EventEmitter } from 'node:events';
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { getDriver } from '@harness-bus/drivers';
import { parseToml } from '../../../drivers/shared/index.mjs';
import { AcpProcess } from '../../../drivers/probes/acp.mjs';
import { checkEndpoint } from '../../../drivers/probes/provider.mjs';
import { modelProfileFor } from '../../../drivers/pi/catalog.mjs';
import { PiRpc } from '../../core/pi/index.mjs';

const ADAPTER_PATH = fileURLToPath(new URL('../../pi-adapter/acp-adapter.mjs', import.meta.url));
let failed = false;
const check = (label, ok, detail = '') => {
  console.log(`  ${ok ? '✓' : '✗'} ${label}${detail ? `  (${detail})` : ''}`);
  if (!ok) failed = true;
};

console.log('\n=== drivers & pi-adapter fixes ===\n');

{
  const fakeChild = new EventEmitter();
  const written = [];
  fakeChild.stdin = Object.assign(new EventEmitter(), {
    write: (s) => {
      written.push(JSON.parse(s));
      return true;
    },
    end: () => {},
  });
  fakeChild.stdout = Object.assign(new EventEmitter(), { setEncoding: () => {} });
  fakeChild.stderr = Object.assign(new EventEmitter(), { setEncoding: () => {} });
  new AcpProcess(fakeChild);
  let threw = false;
  try {
    fakeChild.stdout.emit('data', 'null\n[]\n42\n');
    fakeChild.stdout.emit(
      'data',
      JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'session/request_permission', params: { options: 'bad' } }) + '\n',
    );
    fakeChild.stdout.emit(
      'data',
      JSON.stringify({
        jsonrpc: '2.0',
        id: 8,
        method: 'session/request_permission',
        params: { options: [null, { kind: 'allow_once', optionId: 'ok-1' }] },
      }) + '\n',
    );
  } catch {
    threw = true;
  }
  check(
    'AcpProcess._onData ignores non-object JSON and guards malformed permission options',
    !threw &&
      written.length === 2 &&
      written[0].id === 7 &&
      written[0].result?.outcome?.outcome === 'cancelled' &&
      written[1].id === 8 &&
      written[1].result?.outcome?.optionId === 'ok-1',
    JSON.stringify({ threw, written }),
  );
}

{
  let consumed = false;
  const mockFetch = async (url) => {
    if (String(url).endsWith('/chat/completions')) {
      return { ok: false, status: 404, text: async () => JSON.stringify({ error: { message: 'chat not found' } }) };
    }
    return {
      ok: false,
      status: 401,
      text: async () => {
        consumed = true;
        return JSON.stringify({ error: { message: 'invalid responses key sk-secret-99999' } });
      },
    };
  };
  const r = await checkEndpoint({
    protocol: 'openai',
    endpoint: 'https://relay.example.test/v1',
    apiKey: 'sk-secret-99999',
    model: 'gpt-5',
    fetchImpl: mockFetch,
  });
  check(
    'checkEndpoint consumes /responses body and surfaces scrubbed non-404 errors',
    consumed && !r.ok && r.status === 401 && r.detail.includes('***') && !r.detail.includes('sk-secret-99999'),
    JSON.stringify({ consumed, status: r.status, detail: r.detail }),
  );
}

{
  const parse = getDriver('pi').auth.status.parse;
  const warnRes = parse(
    'Warning: No models available. Use /login to log in\n',
    '(node:1234) ExperimentalWarning: SQLite is an experimental feature\n',
  );
  const crashRes = parse('', 'Error: Cannot find module foo\n    at Module._resolveFilename (node:internal/modules)\n');
  const okRes = parse('provider   model      context\nanthropic  claude-x   1M\n', '');
  check(
    'pi status parser rejects stderr warnings and stack traces while recognizing real model tables',
    warnRes.state === 'unauthenticated' && crashRes.state === 'unknown' && okRes.state === 'authenticated',
    JSON.stringify({ warn: warnRes.state, crash: crashRes.state, ok: okRes.state }),
  );
}

{
  const tmp = mkdtempSync(join(tmpdir(), 'drv-fixes-'));
  try {
    const claudeDir = join(tmp, 'claude-cfg');
    mkdirSync(claudeDir, { recursive: true });
    writeFileSync(
      join(claudeDir, 'settings.json'),
      JSON.stringify({ env: { ANTHROPIC_MODEL: null, ANTHROPIC_BASE_URL: 'https://relay.test' } }),
      'utf8',
    );
    const prevDir = process.env.CLAUDE_CONFIG_DIR;
    process.env.CLAUDE_CONFIG_DIR = claudeDir;
    let cEnv;
    let cEp;
    try {
      cEnv = getDriver('claude').envFn();
      cEp = getDriver('claude').endpointInfo();
    } finally {
      if (prevDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
      else process.env.CLAUDE_CONFIG_DIR = prevDir;
    }
    const cApplied = getDriver('claude').provider.apply({
      provider: { id: 'p1', apiKey: 'sk-test-123456', endpoints: { anthropic: 'https://relay.test' }, models: ['m1'] },
      endpoint: 'https://relay.test',
      model: 'm1',
      dir: join(tmp, 'c-prov'),
    });
    check(
      'claude provider.apply clears CLAUDE_CODE_OAUTH_TOKEN and settingsEnv drops JSON null values',
      cApplied.env.CLAUDE_CODE_OAUTH_TOKEN === null && !('ANTHROPIC_MODEL' in cEnv) && !cEp.models,
      JSON.stringify({ oauth: cApplied.env.CLAUDE_CODE_OAUTH_TOKEN, cEnv, cEp }),
    );

    const kimiHome = join(tmp, 'kimi-home');
    const wireDir = join(kimiHome, 'sessions', 'w1', 'sid-k1', 'agents', 'main');
    mkdirSync(wireDir, { recursive: true });
    writeFileSync(
      join(wireDir, 'wire.jsonl'),
      JSON.stringify({
        type: 'turn.ended',
        reason: 'failed',
        error: { message: '401 rejected sk-kimi-native-secret and sk-moonshot-secret' },
      }) + '\n',
      'utf8',
    );
    const kErr = getDriver('kimi').turnError({
      sessionId: 'sid-k1',
      env: { KIMI_CODE_HOME: kimiHome, KIMI_API_KEY: 'sk-kimi-native-secret', MOONSHOT_API_KEY: 'sk-moonshot-secret' },
    });
    const kApplied = getDriver('kimi').provider.apply({
      provider: {
        id: 'p1',
        apiKey: 'sk-12345678',
        endpoints: { openai: 'https://relay.test/v1' },
        models: ['m1'],
        contexts: { m1: '128k\ninjected = true' },
      },
      endpoint: 'https://relay.test/v1',
      model: 'm1',
      dir: join(tmp, 'k-prov'),
    });
    const kToml = kApplied.files[0].content;
    check(
      'kimi scrubs native KIMI_API_KEY/MOONSHOT_API_KEY and sanitizes max_context_size via contextWindowOf',
      Boolean(kErr) &&
        !kErr.includes('sk-kimi-native-secret') &&
        !kErr.includes('sk-moonshot-secret') &&
        kToml.includes('max_context_size = 262144') &&
        !kToml.includes('injected = true'),
      JSON.stringify({ kErr }),
    );

    let ocThrew = false;
    try {
      getDriver('opencode').rules({ file: '/tmp/rules.md', env: { OPENCODE_CONFIG_CONTENT: 'null' } });
      getDriver('opencode').provider.apply({
        provider: { id: 'p1', apiKey: 'sk-12345678', endpoints: { openai: 'https://relay.test/v1' }, models: ['m1'] },
        endpoint: 'https://relay.test/v1',
        model: 'm1',
        env: { OPENCODE_CONFIG_CONTENT: 'null' },
      });
    } catch {
      ocThrew = true;
    }
    check('opencode handles OPENCODE_CONFIG_CONTENT="null" without crashing', !ocThrew);

    const tomlFile = join(tmp, 'codex.toml');
    writeFileSync(
      tomlFile,
      [
        'model_provider = "relay"',
        '[model_providers.relay]',
        'base_url = "https://relay.example/v1"',
        '[[mcp_servers]]',
        'name = "docs"',
        'base_url = "https://api.openai.com/v1"',
        '[other]',
        'flag = "ok"',
      ].join('\n'),
      'utf8',
    );
    const parsedToml = parseToml(tomlFile);
    check(
      'parseToml skips [[array_of_tables]] entries without overwriting prior [section]',
      parsedToml?.sections.get('model_providers.relay')?.base_url === 'https://relay.example/v1' &&
        parsedToml?.sections.get('other')?.flag === 'ok',
      JSON.stringify({ relay: parsedToml?.sections.get('model_providers.relay'), other: parsedToml?.sections.get('other') }),
    );

    const fakePkg = join(tmp, 'pi-pkg');
    const cliEntry = join(fakePkg, 'dist', 'bundle', 'cli.js');
    const firstLookup = modelProfileFor('demo-model', cliEntry);
    const dataDir = join(fakePkg, 'node_modules', '@earendil-works', 'pi-ai', 'dist', 'providers', 'data');
    mkdirSync(dataDir, { recursive: true });
    writeFileSync(join(dataDir, '00-broken.json'), '{not valid json', 'utf8');
    writeFileSync(
      join(dataDir, '01-valid.json'),
      JSON.stringify({
        'openai-completions': {
          m: { id: 'demo-model', reasoning: false, contextWindow: 65536 },
        },
      }),
      'utf8',
    );
    const secondLookup = modelProfileFor('demo-model', cliEntry);
    check(
      'pi catalog does not permanently cache null and survives sibling malformed JSON files',
      firstLookup.reasoning === true && secondLookup.reasoning === false && secondLookup.contextWindow === 65536,
      JSON.stringify({ first: firstLookup.reasoning, second: secondLookup }),
    );
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

{
  const rpc = new PiRpc({ label: 'test-pi', log: () => {} });
  const closes = [];
  rpc.onClose = (code) => closes.push(code);
  rpc.start({ cmd: join(tmpdir(), `missing-bin-${Date.now()}-${Math.random()}`), args: [], cwd: tmpdir(), env: process.env });
  await new Promise((r) => setTimeout(r, 150));

  const fakeRpc = new PiRpc({ label: 'fake-pi', log: () => {} });
  const sent = [];
  let stdinEndThrew = false;
  fakeRpc.child = {
    pid: null,
    stdin: {
      destroyed: false,
      writable: true,
      write: (line) => {
        sent.push(JSON.parse(line));
        throw new Error('broken pipe');
      },
      end: () => {
        stdinEndThrew = true;
        throw new Error('end failed');
      },
    },
    kill: () => {},
  };
  let writeRejected = false;
  try {
    await fakeRpc.command('get_state', { id: 'evil-id', type: 'evil-type' }, 5000);
  } catch (err) {
    writeRejected = /write failed/.test(err.message);
  }
  fakeRpc.stop();
  check(
    'PiRpc emits onClose once on ENOENT, rejects failed writes immediately, and protects id/type from params',
    closes.length === 1 &&
      writeRejected &&
      fakeRpc.pending.size === 0 &&
      sent[0]?.type === 'get_state' &&
      sent[0]?.id !== 'evil-id' &&
      stdinEndThrew,
    JSON.stringify({ closes, writeRejected, pending: fakeRpc.pending.size, sent: sent[0] }),
  );
}

{
  const tmp = mkdtempSync(join(tmpdir(), 'acp-adapter-fix-'));
  const sessionDir = join(tmp, 'sessions');
  const workDir = join(tmp, 'work-dir');
  const mockCli = join(tmp, 'mock-pi.mjs');
  const cwdLog = join(tmp, 'cwds.txt');
  mkdirSync(sessionDir, { recursive: true });
  mkdirSync(workDir, { recursive: true });
  writeFileSync(join(sessionDir, '2026-12-10_sid-10.jsonl'), '{}\n', 'utf8');
  writeFileSync(join(sessionDir, '2026-12-10_sid-1.jsonl'), '{}\n', 'utf8');
  writeFileSync(
    mockCli,
    [
      'import { appendFileSync, writeFileSync } from "node:fs";',
      'import { join } from "node:path";',
      'const cwdLog = process.env.MOCK_CWD_LOG;',
      'const sDir = process.env.PI_SESSION_DIR;',
      'appendFileSync(cwdLog, process.cwd() + "\\n");',
      'let sessionFile = null;',
      'let sessionId = "lazy-sid-1";',
      'let buf = "";',
      'const out = (o) => process.stdout.write(JSON.stringify(o) + "\\n");',
      'process.stdin.setEncoding("utf8");',
      'process.stdin.on("data", (c) => {',
      '  buf += c;',
      '  let i;',
      '  while ((i = buf.indexOf("\\n")) !== -1) {',
      '    const line = buf.slice(0, i).trim();',
      '    buf = buf.slice(i + 1);',
      '    if (!line) continue;',
      '    const msg = JSON.parse(line);',
      '    if (msg.type === "new_session") out({ type: "response", id: msg.id, success: true, data: {} });',
      '    else if (msg.type === "get_state") out({ type: "response", id: msg.id, success: true, data: { sessionId, sessionFile, model: { provider: "p", id: "m1" }, thinkingLevel: "medium" } });',
      '    else if (msg.type === "get_available_models") out({ type: "response", id: msg.id, success: true, data: { models: [{ provider: "p", id: "m1", name: "m1" }] } });',
      '    else if (msg.type === "get_available_thinking_levels") out({ type: "response", id: msg.id, success: true, data: { levels: ["low", "medium", "high"] } });',
      '    else if (msg.type === "set_thinking_level") out({ type: "response", id: msg.id, success: true, data: {} });',
      '    else if (msg.type === "switch_session") { sessionFile = msg.sessionPath; out({ type: "response", id: msg.id, success: true, data: {} }); }',
      '    else if (msg.type === "get_session_stats") out({ type: "response", id: msg.id, success: true, data: { contextUsage: { tokens: 100, contextWindow: 1000 } } });',
      '    else if (msg.type === "prompt") {',
      '      if (!sessionFile) {',
      '        sessionFile = join(sDir, "2026-12-10_" + sessionId + ".jsonl");',
      '        writeFileSync(sessionFile, "{}\\n");',
      '      }',
      '      if (msg.message === "hit-length") {',
      '        out({ type: "response", id: msg.id, success: true, data: {} });',
      '        out({ type: "agent_start" });',
      '        out({ type: "message_update", assistantMessageEvent: { type: "thinking_delta", delta: "deep reasoning..." } });',
      '        out({ type: "message_end", message: { role: "assistant", stopReason: "length", content: [{ type: "thinking", thinking: "deep reasoning..." }], usage: { output: 16384, reasoning: 16000 } } });',
      '        out({ type: "agent_settled" });',
      '      } else {',
      '        out({ type: "response", id: msg.id, success: true, data: { disposition: "handled" } });',
      '        if (msg.message === "crash-after") setTimeout(() => process.exit(1), 20);',
      '      }',
      '    }',
      '  }',
      '});',
    ].join('\n'),
    'utf8',
  );

  const adapter = spawn(process.execPath, [ADAPTER_PATH], {
    env: {
      ...process.env,
      PI_CLI: mockCli,
      PI_SESSION_DIR: sessionDir,
      AGENTD_BASE_CWD: tmp,
      MOCK_CWD_LOG: cwdLog,
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const replies = new Map();
  const unexpected = [];
  let abuf = '';
  adapter.stdout.setEncoding('utf8');
  adapter.stdout.on('data', (d) => {
    abuf += d;
    let i;
    while ((i = abuf.indexOf('\n')) !== -1) {
      const l = abuf.slice(0, i).trim();
      abuf = abuf.slice(i + 1);
      if (!l) continue;
      const m = JSON.parse(l);
      if (m.id != null && replies.has(m.id)) {
        const res = replies.get(m.id);
        replies.delete(m.id);
        res(m);
      } else if (!m.method) {
        unexpected.push(m);
      }
    }
  });
  const req = (id, method, params) =>
    new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error(`timeout ${method}`)), 8000);
      replies.set(id, (m) => {
        clearTimeout(t);
        resolve(m);
      });
      adapter.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });

  try {
    const rInit = await req(1, 'initialize', { protocolVersion: 1 });
    adapter.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/unknown', params: {} }) + '\n');
    adapter.stdin.write(JSON.stringify({ jsonrpc: '2.0', result: { ignored: true } }) + '\n');

    const rNew = await req(2, 'session/new', { cwd: workDir });
    const sid = rNew.result?.sessionId;
    const rCfg = await req(3, 'session/set_config_option', { sessionId: sid, configId: 'thinking', value: 'high' });
    const rPrompt1 = await req(4, 'session/prompt', { sessionId: sid, prompt: [{ type: 'text', text: 'crash-after' }] });
    await new Promise((r) => setTimeout(r, 150));
    const rPrompt2 = await req(5, 'session/prompt', { sessionId: sid, prompt: [{ type: 'text', text: 'after-crash' }] });
    const rLen = await req(6, 'session/prompt', { sessionId: sid, prompt: [{ type: 'text', text: 'hit-length' }] });
    const rAfterLen = await req(7, 'session/prompt', { sessionId: sid, prompt: [{ type: 'text', text: 'normal-after-length' }] });
    const rResume = await req(8, 'session/resume', { sessionId: 'sid-1', cwd: workDir });

    adapter.stdin.end();
    await new Promise((r) => adapter.once('exit', r));

    const cwds = readFileSync(cwdLog, 'utf8').trim().split(/\r?\n/);
    const mapData = JSON.parse(readFileSync(join(sessionDir, 'acp-session-map.json'), 'utf8'));
    check(
      'acp-adapter handles lazy sessionFile, notification silence, post-crash cwd preservation, and exact session file match',
      Boolean(rInit.result) &&
        unexpected.length === 0 &&
        sid === 'lazy-sid-1' &&
        !rCfg.error &&
        rPrompt1.result?.stopReason === 'end_turn' &&
        rPrompt2.result?.stopReason === 'end_turn' &&
        cwds.length === 2 &&
        cwds[0].toLowerCase() === cwds[1].toLowerCase() &&
        !rResume.error &&
        String(mapData['sid-1'] ?? '').endsWith('2026-12-10_sid-1.jsonl'),
      JSON.stringify({ unexpected, sid, cfgErr: rCfg.error, p1: rPrompt1.result, p2: rPrompt2.result, cwds, resPath: mapData['sid-1'] }),
    );
    check(
      'acp-adapter propagates assistant stopReason="length" as "max_tokens" with outputTokens/reasoningTokens/thinkingOnly and resets state on next turn',
      rLen.result?.stopReason === 'max_tokens' &&
        rLen.result?._meta?.outputTokens === 16384 &&
        rLen.result?._meta?.reasoningTokens === 16000 &&
        rLen.result?._meta?.thinkingOnly === true &&
        rAfterLen.result?.stopReason === 'end_turn' &&
        !rAfterLen.result?._meta,
      JSON.stringify({ rLen: rLen.result, rAfterLen: rAfterLen.result }),
    );
  } finally {
    if (adapter.exitCode === null) adapter.kill();
    rmSync(tmp, { recursive: true, force: true });
  }
}

console.log(failed ? '\n=> ✗ DRIVERS & PI-ADAPTER FIXES FAILED' : '\n=> ✓ DRIVERS & PI-ADAPTER FIXES OK');
process.exit(failed ? 1 : 0);
