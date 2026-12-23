import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AcpProcess, applyProvider, binaryEnvKey, binaryEnvKeys, buildProbeEnv, checkEndpoint, cliCatalog, defaultBinDirs, describeDriverInstall, discoverModels, driverTypes, drivers, fallbackNodeModuleRoots, findBinary, findBinaryInDirs, getDriver, probeDriver, probeNpmGlobalRoot, spawnCommandSpec, testProvider, wantedBinaries, wantedPackages } from '../index.mjs';
import { DEFAULT_MAX_OUTPUT_TOKENS, isProcessAlive, maxOutputTokensOf, normalizeAnthropicBase, openaiCompatFor, waitForProcessExit } from '../shared/index.mjs';

let failed = 0;
const check = (name, ok, extra = '') => {
  console.log(`  ${ok ? '✓' : '✗'} ${name}${ok || !extra ? '' : `  (${extra})`}`);
  if (!ok) failed++;
};
async function withTmp(prefix, fn) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  try {
    return await fn(dir);
  } finally {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 60 });
    } catch {
    }
  }
}
async function withEnv(patch, fn) {
  const prev = {};
  for (const [k, v] of Object.entries(patch)) {
    prev[k] = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try {
    return await fn();
  } finally {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

console.log('\n=== drivers ===\n');

const full = { node: 'N:/node.exe', dir: (n) => `P:/modules/${n}`, version: () => '1.0.0', bin: (n) => `B:/bin/${n}.exe`, binVersion: () => '1.0.0' };
const empty = { node: 'N:/node.exe', dir: () => null, version: () => null, bin: () => null, binVersion: () => null };
const ctx = { piAdapterPath: 'A:/agentd/pi-adapter/acp-adapter.mjs' };

check('all CLIs and services have a driver', driverTypes.join() === 'mcode,dsh,opencode,claude,codex,pi,kimi,agy,qoder,grok,stepcode,doubao,codebuddy,zcode,omicos', driverTypes.join());

for (const d of Object.values(drivers)) {
  const deps = [...d.packages, ...(d.binaries ?? [])];
  const service = d.install?.kind === 'service';
  const ok =
    typeof d.label === 'string' &&
    typeof d.description === 'string' &&
    typeof d.authHint === 'string' &&
    d.authHint.length > 0 &&
    Array.isArray(d.packages) &&
    (d.binaries === undefined || Array.isArray(d.binaries)) &&
    (service ? deps.length === 0 && typeof d.serviceStatus === 'function' : deps.length > 0 && d.verified?.on && d.verified?.note) &&
    deps.every((p) => p.name && /^\d+\.\d+\.\d+/.test(p.version)) &&
    d.capabilities && 'compact' in d.capabilities && d.capabilities.rules && !('mcp' in d.capabilities) &&
    typeof d.launch === 'function' && typeof d.rules === 'function';
  check(`${d.type}: follows the contract`, Boolean(ok));
  const l = d.launch(full, service ? { env: { HBUS_OMICOS_URL: 'http://127.0.0.1:1234', HBUS_OMICOS_PROCESS_ID: 'local-test' } } : ctx);
  check(`${d.type}: launch gives cmd, args and env, and nothing is missing when configured`, Boolean(l.cmd) && Array.isArray(l.args) && typeof l.env === 'object' && l.missing.length === 0, JSON.stringify(l));
  const m = d.launch(empty, { ...ctx, env: {} });
  const required = service ? d.install.requiredEnv : deps.map((p) => p.name);
  check(`${d.type}: launch names missing prerequisites`, m.missing.length >= 1 && m.missing.every((n) => required.includes(n)), JSON.stringify(m.missing));
  const r = d.rules({ text: 'RULES', file: 'R:/rules.md', env: {} });
  check(`${d.type}: rules() returns args, env, meta and prefix`, Array.isArray(r.args) && typeof r.env === 'object' && 'meta' in r && typeof r.prefix === 'boolean');
  const nofile = d.rules({ text: 'RULES', file: null, env: {} });
  check(`${d.type}: a rules file that could not be written falls back to the prompt or the text itself`, nofile.prefix === true || nofile.meta != null || nofile.args.includes('RULES'));
}

const L = (t) => getDriver(t).launch(full, ctx);
check('mcode: node cli.js acp without legacy tool hook', L('mcode').cmd === 'N:/node.exe' && L('mcode').args.join(' ') === 'P:/modules/@minimax-ai/code/cli.js acp' && !('tool' in L('mcode')));
check('dsh: node bin.js --profile acp', L('dsh').args.join(' ') === 'P:/modules/@deepseek-ai/dsh/lib/bin.js --profile acp');
check('opencode: its own executable, acp', /^P:\/modules\/opencode-ai\/bin\/opencode(\.exe)?$/.test(L('opencode').cmd) && L('opencode').args.join() === 'acp');
check('claude: the adapter, with the installed Claude Code as the executable', L('claude').args[0] === 'P:/modules/@agentclientprotocol/claude-agent-acp/dist/index.js' && /claude-code\/bin\/claude(\.exe)?$/.test(L('claude').env.CLAUDE_CODE_EXECUTABLE));
check('codex: the adapter', L('codex').args[0] === 'P:/modules/@agentclientprotocol/codex-acp/dist/index.js');
check('pi: the scaffold adapter, told where pi is', /agentd[\\/]pi-adapter[\\/]acp-adapter\.mjs$/.test(L('pi').args[0]) && L('pi').env.PI_CLI === 'P:/modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js' && L('pi').env.PI_NODE_BIN === 'N:/node.exe');
check('pi: paths() gives its cli.js for the dispatcher', getDriver('pi').paths(full).cli.endsWith('pi-coding-agent/dist/bundle/cli.js'));
check('kimi: node main.mjs acp, with auto-update off and workspace trusted', L('kimi').cmd === 'N:/node.exe' && L('kimi').args.join(' ') === 'P:/modules/@moonshot-ai/kimi-code/dist/main.mjs acp' && L('kimi').env.KIMI_CODE_NO_AUTO_UPDATE === '1' && L('kimi').env.KIMI_CODE_TRUST_WORKSPACE === '1');
check('agy: its own binary, acp with permissions skipped for headless runs', L('agy').cmd === 'B:/bin/agy.exe' && L('agy').args.join(' ') === 'acp --dangerously-skip-permissions');
check('qoder: node bundle/qodercli.js --acp --yolo', L('qoder').cmd === 'N:/node.exe' && L('qoder').args.join(' ') === 'P:/modules/@qoder-ai/qodercli/bundle/qodercli.js --acp --yolo');
check(
  'doubao: node scripts/run.cjs acp serve --yolo with update check disabled',
  L('doubao').cmd === 'N:/node.exe' &&
    L('doubao').args.join(' ') === 'P:/modules/@bytedance/doubao-cli/scripts/run.cjs acp serve --yolo' &&
    L('doubao').env.DOUBAO_CLI_NO_UPDATE_CHECK === '1' &&
    getDriver('doubao').capabilities.resumeMethod === 'session/load',
);
check(
  'codebuddy: node bin/codebuddy --acp --permission-mode bypassPermissions with auto-updater disabled',
  L('codebuddy').cmd === 'N:/node.exe' &&
    L('codebuddy').args.join(' ') === 'P:/modules/@tencent-ai/codebuddy-code/bin/codebuddy --acp --permission-mode bypassPermissions' &&
    L('codebuddy').env.DISABLE_AUTOUPDATER === '1' &&
    getDriver('codebuddy').capabilities.resumeMethod === 'session/load',
);
check(
  'zcode: node dist/cli.js server --backend zcode with Node runtime pinned and headless yolo baseline',
  L('zcode').cmd === 'N:/node.exe' &&
    L('zcode').args.join(' ') === 'P:/modules/zcode-acp-server/dist/cli.js server --backend zcode' &&
    L('zcode').env.ZCODE_ACP_RUNTIME === 'node' &&
    L('zcode').env.ZCODE_ACP_COMPILE === '0' &&
    L('zcode').env.ZCODE_ACP_MODE === 'yolo' &&
    L('zcode').env.ZCODE_ACP_SANDBOX === '0' &&
    L('zcode').env.ZCODE_ACP_REMOTE === '0' &&
    L('zcode').env.ZCODE_NODE === 'N:/node.exe' &&
    getDriver('zcode').setupError({ ZCODE_BIN: '/definitely/missing/zcode.cjs' })?.includes('ZCODE_BIN') &&
    getDriver('zcode').setupError({}) === null,
  JSON.stringify(L('zcode')),
);
check(
  'grok: its own binary, agent --always-approve --no-leader stdio without suppressing user MCPs',
  L('grok').cmd === 'B:/bin/grok.exe' &&
    L('grok').args.join(' ') === 'agent --always-approve --no-leader stdio' &&
    L('grok').env.GROK_DISABLE_AUTOUPDATER === '1' &&
    L('grok').env.GROK_TELEMETRY_ENABLED === '0' &&
    !('GROK_CLAUDE_MCPS_ENABLED' in L('grok').env) &&
    !('GROK_CURSOR_MCPS_ENABLED' in L('grok').env),
);
{
  const sl = L('stepcode');
  const sArgs = JSON.parse(sl.env.PI_RPC_ARGS || '[]');
  check(
    'stepcode: runs through pi-adapter targeting step binary with live events, full-access auto-approval and telemetry disabled',
    sl.cmd === 'N:/node.exe' &&
      /agentd[\\/]pi-adapter[\\/]acp-adapter\.mjs$/.test(sl.args[0]) &&
      sl.env.PI_RPC_BIN === 'B:/bin/step.exe' &&
      sl.env.PI_ADAPTER_NAME === 'stepcode' &&
      sl.env.PI_RPC_AUTO_APPROVE_UI === '1' &&
      sl.env.STEP_PERMISSION_PRESET === 'full-access' &&
      sl.env.STEPCODE_DISABLE_TELEMETRY === '1' &&
      sl.env.STEPCODE_DISABLE_UPDATE_CHECK === '1' &&
      sArgs.includes('--include-live-events') &&
      sArgs.includes('--approval-mode') &&
      sArgs.includes('--non-interactive-approval') &&
      sArgs.includes('--no-approve') &&
      !sArgs.includes('--approve') &&
      sArgs.includes('--no-update-check'),
    JSON.stringify(sl),
  );
}

const R = (t, env = {}) => getDriver(t).rules({ text: 'RULES', file: 'R:/rules.md', env });
check('mcode: a flag with the file', R('mcode').args.join() === '--append-system-prompt-file,R:/rules.md');
check('qoder: a flag with the file', R('qoder').args.join() === '--append-system-prompt-file,R:/rules.md');
check('pi: an environment variable with the file', R('pi').env.AGENTD_APPEND_SYSTEM_PROMPT_FILE === 'R:/rules.md');
check('claude: _meta.systemPrompt.append', R('claude').meta.systemPrompt.append === 'RULES');
check('codex: _meta.jetbrains.air.customInstructions', R('codex').meta.jetbrains.air.customInstructions === 'RULES');
check('agy: _meta.antigravity.systemPrompt.append', R('agy').meta.antigravity.systemPrompt.append === 'RULES');
check('opencode: OPENCODE_CONFIG_CONTENT.instructions', JSON.parse(R('opencode').env.OPENCODE_CONFIG_CONTENT).instructions.join() === 'R:/rules.md');
check('opencode: keeps what the user already passes that way', (() => {
  const c = JSON.parse(R('opencode', { OPENCODE_CONFIG_CONTENT: '{"model":"x","instructions":["a.md"]}' }).env.OPENCODE_CONFIG_CONTENT);
  return c.model === 'x' && c.instructions.join() === 'a.md,R:/rules.md';
})());
check('dsh: no channel, the text goes in front of the first prompt', R('dsh').prefix === true && R('dsh').args.length === 0);
check('kimi: no channel, the text goes in front of the first prompt', R('kimi').prefix === true && R('kimi').args.length === 0);
check('grok: no channel, the text goes in front of the first prompt', R('grok').prefix === true && R('grok').args.length === 0);
check('stepcode: rules go in front of the first prompt for reliable rule retention', R('stepcode').prefix === true && R('stepcode').args.length === 0);
check('doubao: rules go in front of the first prompt', R('doubao').prefix === true && R('doubao').args.length === 0);
check('codebuddy: --append-system-prompt passes the rules text directly', R('codebuddy').args.join() === '--append-system-prompt,RULES' && R('codebuddy').prefix === false);
check('zcode: rules go in front of the first prompt', R('zcode').prefix === true && R('zcode').args.length === 0);

check('compaction: only dsh and omicos omit /compact', driverTypes.every((t) => (getDriver(t).capabilities.compact === '/compact') === !['dsh', 'omicos'].includes(t)));
check('no driver exposes legacy disk session listing hooks', driverTypes.every((t) => !('sessionsOnDisk' in getDriver(t).capabilities) && typeof getDriver(t).diskSessions === 'undefined'));

check('pi: the session folder is the one it is given, per instance', getDriver('pi').instanceEnv({ id: 'p~x', sessionsDir: 'C:/c/p/pi-sessions/x' }).PI_SESSION_DIR === 'C:/c/p/pi-sessions/x');
check(
  'stepcode: instanceEnv pins both PI_SESSION_DIR and STEP_CODING_AGENT_SESSION_DIR and spawnEnv passes AGENTD_BASE_CWD',
  getDriver('stepcode').instanceEnv({ id: 'p~s', sessionsDir: 'C:/c/p/stepcode-sessions/s' }).PI_SESSION_DIR === 'C:/c/p/stepcode-sessions/s' &&
    getDriver('stepcode').instanceEnv({ id: 'p~s', sessionsDir: 'C:/c/p/stepcode-sessions/s' }).STEP_CODING_AGENT_SESSION_DIR === 'C:/c/p/stepcode-sessions/s' &&
    getDriver('stepcode').spawnEnv({ cwd: 'W:/w' }).AGENTD_BASE_CWD === 'W:/w',
);
const piSpawnWithCwd = getDriver('pi').spawnEnv({ cwd: 'W:/w' });
const piSpawnNoCwd = getDriver('pi').spawnEnv({ cwd: null });
check(
  'pi: spawnEnv sets AGENTD_BASE_CWD only and no longer exposes legacy MCP bridge hooks',
  piSpawnWithCwd.AGENTD_BASE_CWD === 'W:/w' &&
    !('AGENTD_MCP_SERVERS' in piSpawnWithCwd) &&
    !('AGENTD_BASE_CWD' in piSpawnNoCwd) &&
    typeof getDriver('pi').mcpServers === 'undefined',
);

const P = { id: 'mm', apiKey: 'sk-test-0123456789', models: ['m1', 'm2'] };
const withProvider = driverTypes.filter((t) => getDriver(t).provider);
check('providers: every CLI except agy, qoder, doubao and zcode takes a custom provider', withProvider.join() === 'mcode,dsh,opencode,claude,codex,pi,kimi,grok,stepcode,codebuddy' && !getDriver('agy').provider && !getDriver('qoder').provider && !getDriver('doubao').provider && !getDriver('zcode').provider);
check('providers: applyProvider skips a CLI that takes none', (() => {
  const r1 = applyProvider({ driver: getDriver('agy'), provider: { ...P, endpoints: { openai: 'https://e.example/x' } }, model: 'm1', dir: 'C:/cfg', env: {} });
  const r2 = applyProvider({ driver: getDriver('qoder'), provider: { ...P, endpoints: { openai: 'https://e.example/x' } }, model: 'm1', dir: 'C:/cfg', env: {} });
  const r3 = applyProvider({ driver: getDriver('doubao'), provider: { ...P, endpoints: { openai: 'https://e.example/x' } }, model: 'm1', dir: 'C:/cfg', env: {} });
  const r4 = applyProvider({ driver: getDriver('zcode'), provider: { ...P, endpoints: { openai: 'https://e.example/x' } }, model: 'm1', dir: 'C:/cfg', env: {} });
  return r1.ok === false && /no way/.test(r1.skipped ?? '') && r2.ok === false && /no way/.test(r2.skipped ?? '') && r3.ok === false && /no way/.test(r3.skipped ?? '') && r4.ok === false && /no way/.test(r4.skipped ?? '');
})());
const applied = Object.fromEntries(withProvider.map((t) => [t, getDriver(t).provider.apply({ provider: P, endpoint: 'https://e.example/x', model: 'm1', dir: 'C:/cfg', env: {} })]));
check('providers: every provider-capable CLI declares protocol and process-only scope without global hooks', withProvider.every((t) => ['anthropic', 'openai'].includes(getDriver(t).provider.protocol) && getDriver(t).provider.scope === 'process' && !applied[t].global));
check('providers: only claude and mcode speak the Anthropic protocol', withProvider.every((t) => (getDriver(t).provider.protocol === 'anthropic') === (t === 'claude' || t === 'mcode')));
check('providers: apply gives env, args and files, and the key is in the environment', withProvider.every((t) => applied[t].env && Array.isArray(applied[t].args) && Array.isArray(applied[t].files) && Object.values(applied[t].env).some((v) => String(v).includes(P.apiKey))));
check('providers: no file written for a CLI carries the key', withProvider.every((t) => applied[t].files.every((f) => !f.content.includes(P.apiKey))));
check('providers: claude points every model alias at the model', applied.claude.env.ANTHROPIC_BASE_URL === 'https://e.example/x' && applied.claude.env.ANTHROPIC_DEFAULT_OPUS_MODEL === 'm1');
check('providers: codex names the provider and the Responses protocol', JSON.parse(applied.codex.env.CODEX_CONFIG).model_providers.mm.wire_api === 'responses' && applied.codex.env.MODEL_PROVIDER === 'mm');
const codexWithCtx = JSON.parse(getDriver('codex').provider.apply({ provider: { ...P, contexts: { m1: 1_000_000 } }, endpoint: 'https://e.example/x', model: 'm1' }).env.CODEX_CONFIG);
check('providers: codex forwards configured model_context_window', codexWithCtx.model_context_window === 1_000_000, JSON.stringify(codexWithCtx));
const ocBase = JSON.stringify({ instructions: ['rules.md'] });
const oc = JSON.parse(getDriver('opencode').provider.apply({ provider: P, endpoint: 'https://e.example/x', model: 'm1', dir: 'C:/cfg', env: { OPENCODE_CONFIG_CONTENT: ocBase } }).env.OPENCODE_CONFIG_CONTENT);
check('providers: opencode keeps the rules already in its configuration', oc.instructions[0] === 'rules.md' && oc.model === 'mm/m1' && oc.provider.mm.options.baseURL === 'https://e.example/x' && Object.keys(oc.provider.mm.models).join() === 'm1,m2');
check('providers: dsh gets a patch file and selects the model through its option value', applied.dsh.args.join(' ') === '--patch C:/cfg/dsh-patch.yml' && applied.dsh.files[0].name === 'dsh-patch.yml' && applied.dsh.model === '["mm","m1"]');
check('dsh: formatModelLabel unpacks JSON 2-tuples and keeps normal IDs intact', getDriver('dsh').formatModelLabel('["mm","m1"]') === 'm1' && getDriver('dsh').formatModelLabel('plain-model') === 'plain-model' && getDriver('dsh').formatModelLabel(null) === null);
check('providers: pi gets a folder of its own, the key only by name', applied.pi.env.PI_CODING_AGENT_DIR === 'C:/cfg' && JSON.parse(applied.pi.files[0].content).providers.mm.apiKey === '$SCAFFOLD_PROVIDER_KEY');
check('providers: kimi gets a home of its own with config.toml, the key only by variable name', applied.kimi.env.KIMI_CODE_HOME === 'C:/cfg' && applied.kimi.files[0].name === 'config.toml' && applied.kimi.files[0].content.includes('api_key_env = "SCAFFOLD_PROVIDER_KEY"') && !applied.kimi.files[0].content.includes('enabled = false') && !applied.kimi.files[0].content.includes('custom_headers') && applied.kimi.model === 'm1');
{
  const cbCfg = JSON.parse(applied.codebuddy.files[0].content);
  check(
    'providers: codebuddy writes models.json under CODEBUDDY_CONFIG_DIR using env placeholder and custom-local model id',
    applied.codebuddy.env.CODEBUDDY_CONFIG_DIR === 'C:/cfg' &&
      applied.codebuddy.env.CODEBUDDY_API_KEY === P.apiKey &&
      applied.codebuddy.env.SCAFFOLD_PROVIDER_KEY === P.apiKey &&
      applied.codebuddy.files[0].name === 'models.json' &&
      applied.codebuddy.model === 'custom-local:m1' &&
      cbCfg.availableModels.join() === 'm1,m2' &&
      cbCfg.models.every((m) => m.apiKey === '${SCAFFOLD_PROVIDER_KEY}' && m.url === 'https://e.example/x/chat/completions' && m.supportsToolCall === true),
    JSON.stringify({ env: applied.codebuddy.env, model: applied.codebuddy.model, cfg: cbCfg }),
  );
}
check('kimi: declares implicitToolCompletion capability while standard drivers do not', getDriver('kimi').implicitToolCompletion === true && !getDriver('codex').implicitToolCompletion);
const kimiOc = getDriver('kimi').provider.apply({ provider: P, endpoint: 'https://opencode.ai/inference/go/openai/v1', model: 'm1', dir: 'C:/cfg/kimi-1', env: {} });
check('providers: kimi injects x-opencode-session custom_headers for opencode.ai endpoints', /custom_headers = \{ "x-opencode-session" = "ses_[0-9a-f]{24}" \}/.test(kimiOc.files[0].content), kimiOc.files[0].content);
await withTmp('fake-kimi-home-', (fakeKimiHome) => {
  const wireDir = join(fakeKimiHome, 'sessions', 'wd_demo', 'sess_1', 'agents', 'main');
  mkdirSync(wireDir, { recursive: true });
  writeFileSync(
    join(wireDir, 'wire.jsonl'),
    [
      JSON.stringify({ type: 'token_counting.measured', agentId: 'main', tokens: 48671, time: 4600 }),
      JSON.stringify({ type: 'compaction.completed', agentId: 'main', time: 4700 }),
      JSON.stringify({ type: 'token_counting.turn_recorded', agentId: 'main', turnId: 0, tokens: 19420, time: 4800 }),
      JSON.stringify({ type: 'turn.ended', turnId: 0, reason: 'failed', error: { code: 'provider.api_error', message: `bad request with ${P.apiKey}` }, time: 5000 }),
    ].join('\n') + '\n',
  );
  writeFileSync(join(fakeKimiHome, 'config.toml'), 'max_context_size = 512000\n');
  const kimiErr = getDriver('kimi').turnError({ sessionId: 'sess_1', env: { KIMI_CODE_HOME: fakeKimiHome, SCAFFOLD_PROVIDER_KEY: P.apiKey }, sinceMs: 4500 });
  check('kimi: turnError surfaces failed wire.jsonl turn and scrubs provider secret', kimiErr === 'bad request with ***', String(kimiErr));
  check('kimi: turnError ignores turns older than sinceMs', getDriver('kimi').turnError({ sessionId: 'sess_1', env: { KIMI_CODE_HOME: fakeKimiHome }, sinceMs: 9000 }) === null);
  const kimiUsage = getDriver('kimi').sessionUsage({ sessionId: 'sess_1', env: { KIMI_CODE_HOME: fakeKimiHome } });
  check('kimi: sessionUsage reads latest token count, compactions and max_context_size from wire.jsonl', kimiUsage?.used === 19420 && kimiUsage?.size === 512000 && kimiUsage?.compactions === 1, JSON.stringify(kimiUsage));
});
await withTmp('fake-pi-', (fakePi) => {
  const dataDir = join(fakePi, 'node_modules', '@earendil-works', 'pi-ai', 'dist', 'providers', 'data');
  mkdirSync(dataDir, { recursive: true });
  writeFileSync(join(dataDir, 'acme.json'), JSON.stringify({ 'openai-completions': {
    'chat:Known-1': { id: 'Known-1', reasoning: true, maxTokens: 65536, thinkingLevelMap: { off: 'none', minimal: null, low: 'low', medium: null, high: 'high', xhigh: null, max: 'max' }, compat: { thinkingFormat: 'zai', zaiToolStream: true, supportsReasoningEffort: true } },
    'chat:org/Plain': { id: 'org/Plain', reasoning: false },
  } }));
  const piEntries = (models, cli) => JSON.parse(getDriver('pi').provider.apply({ provider: { ...P, models }, endpoint: 'https://e.example/x', model: models[0], dir: 'C:/cfg', env: cli ? { PI_CLI: join(fakePi, 'dist', 'bundle', 'cli.js') } : {} }).files[0].content).providers.mm.models;
  const dflt = piEntries(['m1'], true)[0];
  check('providers: pi gives a model it does not know the default levels (off to high, and max)', dflt.reasoning === true && JSON.stringify(dflt.thinkingLevelMap) === JSON.stringify({ minimal: null, max: 'max' }));
  check('providers: pi gives the default when its catalog cannot be found', piEntries(['m1'], false)[0].reasoning === true);
  const known = piEntries(['known-1'], true)[0];
  check('providers: pi keeps the levels, custom level mappings, maxTokens and wire compat (thinkingFormat) it knows for a model', JSON.stringify(known.thinkingLevelMap) === JSON.stringify({ off: 'none', minimal: null, medium: null, xhigh: null, max: 'max' }) && known.maxTokens === 65536 && known.compat?.thinkingFormat === 'zai' && known.compat?.zaiToolStream === true, JSON.stringify(known));
  const glmFallback = piEntries(['glm-5.3-custom'], false)[0];
  const dsFallback = piEntries(['deepseek-v4.2-custom'], false)[0];
  check('providers: pi infers zai and deepseek thinkingFormat compat for uncataloged GLM/DeepSeek models', glmFallback.compat?.thinkingFormat === 'zai' && glmFallback.compat?.supportsReasoningEffort === true && dsFallback.compat?.thinkingFormat === 'deepseek' && dsFallback.compat?.requiresReasoningContentOnAssistantMessages === true, JSON.stringify([glmFallback.compat, dsFallback.compat]));
  check('providers: pi keeps "does not reason" for a model it knows, found by the part after the slash', piEntries(['Plain'], true)[0].reasoning === false);
});
check('providers: pi unions an ad-hoc model into models.json instead of refusing it', (() => {
  const r = getDriver('pi').provider.apply({ provider: P, endpoint: 'https://e.example/x', model: 'adhoc-m3', dir: 'C:/cfg', env: {} });
  const ids = JSON.parse(r.files[0].content).providers.mm.models.map((m) => m.id);
  return r.model === 'mm/adhoc-m3' && ids.includes('m1') && ids.includes('adhoc-m3');
})());
check('providers: kimi unions an ad-hoc model into config.toml instead of refusing it', (() => {
  const r = getDriver('kimi').provider.apply({ provider: P, endpoint: 'https://e.example/x', model: 'adhoc-m3', dir: 'C:/cfg', env: {} });
  return r.model === 'adhoc-m3' && r.files[0].content.includes('[models."adhoc-m3"]') && r.files[0].content.includes('[models."m1"]');
})());
check('providers: dsh and opencode union an ad-hoc model and opencode clamps output limit for small contexts', (() => {
  const dshR = getDriver('dsh').provider.apply({ provider: P, endpoint: 'https://e.example/x', model: 'adhoc-m3', dir: 'C:/cfg', env: {} });
  const ocR = JSON.parse(getDriver('opencode').provider.apply({ provider: { ...P, contexts: { m1: 32000, 'adhoc-m3': 512000 } }, endpoint: 'https://e.example/x', model: 'adhoc-m3', dir: 'C:/cfg', env: {} }).env.OPENCODE_CONFIG_CONTENT);
  return dshR.files[0].content.includes('id: "adhoc-m3"') &&
    ocR.provider.mm.models['adhoc-m3']?.limit?.output === 65536 &&
    ocR.provider.mm.models.m1?.limit?.context === 32000 &&
    ocR.provider.mm.models.m1?.limit?.output === 16000;
})());
{
  const mcodeAnthYaml = applied.mcode.files[0]?.content ?? '';
  check(
    'providers: mcode uses process-isolated MINIMAX_DATA_DIR config.yaml with env key expansion and no speclock- prefix',
    applied.mcode.env.MINIMAX_DATA_DIR === 'C:/cfg' &&
      applied.mcode.env.SCAFFOLD_PROVIDER_KEY === P.apiKey &&
      applied.mcode.args.length === 0 &&
      applied.mcode.model === 'custom_provider:mm/m1' &&
      applied.mcode.files.length === 1 &&
      applied.mcode.files[0].name === 'config.yaml' &&
      mcodeAnthYaml.includes('defaultModel: "custom_provider:mm/m1"') &&
      mcodeAnthYaml.includes('custom_provider:\n  "mm":') &&
      mcodeAnthYaml.includes('api: anthropic-messages') &&
      mcodeAnthYaml.includes('baseURL: "https://e.example/x"') &&
      mcodeAnthYaml.includes('apiKey: "${SCAFFOLD_PROVIDER_KEY}"') &&
      mcodeAnthYaml.includes('context: 262144') &&
      mcodeAnthYaml.includes('output: 65536') &&
      mcodeAnthYaml.includes('reasoning: true') &&
      mcodeAnthYaml.includes('mode: switchable') &&
      !mcodeAnthYaml.includes(P.apiKey) &&
      !mcodeAnthYaml.includes('speclock-') &&
      !mcodeAnthYaml.includes('compat:'),
    mcodeAnthYaml,
  );
  const mcodeOpenai = getDriver('mcode').provider.apply({
    provider: {
      ...P,
      models: ['deepseek-v4', 'glm-5', 'qwen3:32b'],
      contexts: { 'deepseek-v4': 300000, 'glm-5': 32000, 'qwen3:32b': 64000 },
    },
    endpoint: 'https://e.example/v1/',
    model: 'qwen3:32b',
    dir: 'C:/cfg/mcode-oai',
    protocol: 'openai',
  });
  const mcodeOaiYaml = mcodeOpenai.files[0]?.content ?? '';
  check(
    'providers: mcode openai-completions sets compat for deepseek/zai, clamps output for small contexts, and encodes colon models',
    mcodeOpenai.env.MINIMAX_DATA_DIR === 'C:/cfg/mcode-oai' &&
      mcodeOpenai.model === 'custom_provider:mm/qwen3:32b' &&
      mcodeOaiYaml.includes('defaultModel: "custom_provider:mm/qwen3:32b"') &&
      mcodeOaiYaml.includes('api: openai-completions') &&
      mcodeOaiYaml.includes('baseURL: "https://e.example/v1"') &&
      mcodeOaiYaml.includes('supportsDeveloperRole: false') &&
      mcodeOaiYaml.includes('maxTokensField: max_tokens') &&
      mcodeOaiYaml.includes('thinkingFormat: deepseek') &&
      mcodeOaiYaml.includes('requiresReasoningContentOnAssistantMessages: true') &&
      mcodeOaiYaml.includes('thinkingFormat: zai') &&
      mcodeOaiYaml.includes('supportsReasoningEffort: true') &&
      mcodeOaiYaml.includes('context: 300000\n          output: 65536') &&
      mcodeOaiYaml.includes('context: 32000\n          output: 16000') &&
      mcodeOaiYaml.includes('context: 64000\n          output: 32000') &&
      !mcodeOaiYaml.includes(P.apiKey),
    mcodeOaiYaml,
  );
}
{
  const grokToml = applied.grok.files[0].content;
  check(
    'providers: grok writes GROK_HOME config.toml using env_key and chat_completions without leaking key',
    applied.grok.env.GROK_HOME === 'C:/cfg' &&
      applied.grok.env.GROK_DEFAULT_MODEL === 'm1' &&
      applied.grok.args.length === 0 &&
      applied.grok.model === 'm1' &&
      grokToml.includes('env_key = "SCAFFOLD_PROVIDER_KEY"') &&
      grokToml.includes('api_backend = "chat_completions"') &&
      !grokToml.includes('extra_headers'),
    grokToml,
  );
  const grokOc = getDriver('grok').provider.apply({ provider: P, endpoint: 'https://opencode.ai/inference/go/openai/v1', model: 'm1', dir: 'C:/cfg/g1', env: {} });
  check('providers: grok injects x-opencode-session extra_headers for opencode.ai endpoints', /extra_headers = \{ "x-opencode-session" = "ses_[0-9a-f]{24}" \}/.test(grokOc.files[0].content), grokOc.files[0].content);
  const grokAnth = getDriver('grok').provider.apply({ provider: P, endpoint: 'https://e.example/anthropic', model: 'm1', dir: 'C:/cfg/g2', protocol: 'anthropic' });
  check(
    'providers: grok supports anthropic messages backend and normalizes trailing /v1',
    grokAnth.files[0].content.includes('api_backend = "messages"') && grokAnth.files[0].content.includes('base_url = "https://e.example/anthropic/v1"'),
    grokAnth.files[0].content,
  );
}
{
  const scModels = JSON.parse(applied.stepcode.files.find((f) => f.name === 'models.json')?.content ?? '{}');
  const scToml = applied.stepcode.files.find((f) => f.name === 'config.toml')?.content ?? '';
  const scAuth = applied.stepcode.files.find((f) => f.name === 'auth.json')?.content ?? '';
  check(
    'providers: stepcode isolates STEP_CODING_AGENT_DIR under <dir>/agent, writes models.json/config.toml/auth.json in <dir>, and never leaks plaintext key',
    applied.stepcode.env.STEP_CODING_AGENT_DIR === 'C:/cfg/agent' &&
      applied.stepcode.env.STEPCODE_LEGACY_AUTH_PATH === 'C:/cfg/auth.json' &&
      applied.stepcode.env.SCAFFOLD_PROVIDER_KEY === P.apiKey &&
      applied.stepcode.env.STEP_PROVIDER === 'mm' &&
      applied.stepcode.env.STEP_MODEL === 'mm/m1' &&
      applied.stepcode.model === 'mm/m1' &&
      scModels.providers?.mm?.api === 'openai-completions' &&
      scModels.providers?.mm?.apiKey === '$SCAFFOLD_PROVIDER_KEY' &&
      scToml.includes('defaultProvider = "mm"') &&
      scToml.includes('fullAccessAcknowledged = true') &&
      scAuth.trim() === '{}' &&
      !applied.stepcode.files.some((f) => f.content.includes(P.apiKey)),
    JSON.stringify({ env: applied.stepcode.env, models: scModels, toml: scToml }),
  );
  const scCompat = getDriver('stepcode').provider.apply({
    provider: { ...P, models: ['deepseek-v4', 'glm-5', 'qwen3-coder'], contexts: { 'glm-5': 32000 } },
    endpoint: 'https://opencode.ai/inference/go/openai/v1',
    model: 'glm-5',
    dir: 'C:/cfg/sc-oai',
    protocol: 'openai',
  });
  const scCompatJson = JSON.parse(scCompat.files.find((f) => f.name === 'models.json').content);
  const dsM = scCompatJson.providers.mm.models.find((m) => m.id === 'deepseek-v4');
  const glmM = scCompatJson.providers.mm.models.find((m) => m.id === 'glm-5');
  const qwenM = scCompatJson.providers.mm.models.find((m) => m.id === 'qwen3-coder');
  check(
    'providers: stepcode openai-completions preserves deepseek/zai/qwen thinkingFormat compat and opencode.ai headers',
    dsM?.compat?.thinkingFormat === 'deepseek' &&
      dsM?.compat?.requiresReasoningContentOnAssistantMessages === true &&
      glmM?.compat?.thinkingFormat === 'zai' &&
      glmM?.maxTokens === 16000 &&
      qwenM?.compat?.thinkingFormat === 'qwen' &&
      /^ses_[0-9a-f]{24}$/.test(scCompatJson.providers.mm.headers?.['x-opencode-session'] ?? ''),
    JSON.stringify(scCompatJson.providers.mm),
  );
  const scAnth = getDriver('stepcode').provider.apply({
    provider: P,
    endpoint: 'https://e.example/anthropic/v1',
    model: 'claude-sonnet',
    dir: 'C:/cfg/sc-anth',
    protocol: 'anthropic',
  });
  const scAnthJson = JSON.parse(scAnth.files.find((f) => f.name === 'models.json').content);
  check(
    'providers: stepcode supports anthropic-messages protocol and strips trailing /v1',
    scAnthJson.providers.mm.api === 'anthropic-messages' &&
      scAnthJson.providers.mm.baseUrl === 'https://e.example/anthropic' &&
      !scAnthJson.providers.mm.models[0].compat,
    JSON.stringify(scAnthJson.providers.mm),
  );
  // defaultBinDirs includes ~/.stepcode/bin and findBinaryInDirs honors preferDirs
  const winDirs = defaultBinDirs({ PATH: 'C:\\tools', USERPROFILE: 'C:\\Users\\demo' }, 'win32').map((d) => d.path.replace(/\\/g, '/'));
  const posixDirs = defaultBinDirs({ PATH: '/usr/bin', HOME: '/home/demo' }, 'linux').map((d) => d.path.replace(/\\/g, '/'));
  check(
    'bin: defaultBinDirs includes ~/.stepcode/bin on Windows and POSIX',
    winDirs.some((p) => p.endsWith('/.stepcode/bin')) && posixDirs.includes('/home/demo/.stepcode/bin'),
    JSON.stringify({ winDirs, posixDirs }),
  );
  const tmpPref = mkdtempSync(join(tmpdir(), 'drivers-step-prefer-'));
  try {
    const genericDir = join(tmpPref, 'usr-bin');
    const stepDir = join(tmpPref, '.stepcode', 'bin');
    mkdirSync(genericDir, { recursive: true });
    mkdirSync(stepDir, { recursive: true });
    const binName = process.platform === 'win32' ? 'step.exe' : 'step';
    writeFileSync(join(genericDir, binName), '');
    writeFileSync(join(stepDir, binName), '');
    if (process.platform !== 'win32') {
      chmodSync(join(genericDir, binName), 0o755);
      chmodSync(join(stepDir, binName), 0o755);
    }
    const picked = findBinaryInDirs('step', [{ path: genericDir }, { path: stepDir }], process.platform, { preferDirs: ['.stepcode/bin'] });
    check('bin: findBinaryInDirs prioritizes preferDirs (.stepcode/bin) over generic PATH', picked === join(stepDir, binName), String(picked));
  } finally {
    rmSync(tmpPref, { recursive: true, force: true });
  }
}
await withEnv({ DSH_PERMISSION_MODE: undefined }, () => {
  check('dsh: launch defaults DSH_PERMISSION_MODE to danger-full-access for headless execution', getDriver('dsh').launch(full).env.DSH_PERMISSION_MODE === 'danger-full-access');
});
await withEnv({ DSH_PERMISSION_MODE: 'workspace-write' }, () => {
  check('dsh: launch respects an explicit DSH_PERMISSION_MODE override in host env', getDriver('dsh').launch(full).env.DSH_PERMISSION_MODE === 'workspace-write');
});

await withEnv({ INITIAL_AGENT_MODE: undefined, PLAYWRIGHT_BROWSERS_PATH: 'C:/pw-browsers' }, () => {
  const codexLaunch = getDriver('codex').launch(full);
  const codexCfg = JSON.parse(codexLaunch.env.CODEX_CONFIG);
  check(
    'codex: launch defaults INITIAL_AGENT_MODE to agent-full-access with danger-full-access and approval_policy=never',
    codexLaunch.env.INITIAL_AGENT_MODE === 'agent-full-access' &&
      codexCfg.sandbox_mode === 'danger-full-access' &&
      codexCfg.approval_policy === 'never' &&
      codexCfg.approvals_reviewer === 'user',
    JSON.stringify(codexLaunch.env),
  );
  check(
    'codex: launch forwards PLAYWRIGHT_BROWSERS_PATH in env and CODEX_CONFIG shell_environment_policy',
    codexLaunch.env.PLAYWRIGHT_BROWSERS_PATH === 'C:/pw-browsers' &&
      codexCfg['shell_environment_policy.set.PLAYWRIGHT_BROWSERS_PATH'] === 'C:/pw-browsers',
    JSON.stringify(codexLaunch.env),
  );
  const codexSpawnCfg = JSON.parse(getDriver('codex').spawnEnv({ model: 'gpt-6.2-astra' }).CODEX_CONFIG);
  check(
    'codex: spawnEnv passes target model via CODEX_CONFIG while keeping full-access & Playwright config',
    codexSpawnCfg.model === 'gpt-6.2-astra' &&
      codexSpawnCfg.sandbox_mode === 'danger-full-access' &&
      codexSpawnCfg['shell_environment_policy.set.PLAYWRIGHT_BROWSERS_PATH'] === 'C:/pw-browsers',
    JSON.stringify(codexSpawnCfg),
  );
  check('codex: spawnEnv is empty when no model is specified', Object.keys(getDriver('codex').spawnEnv({})).length === 0);
  const codexProvCfg = JSON.parse(
    getDriver('codex').provider.apply({ provider: P, endpoint: 'https://e.example/x', model: 'm1', env: codexLaunch.env }).env.CODEX_CONFIG,
  );
  check(
    'codex: provider.apply preserves headless full-access & Playwright config',
    codexProvCfg.sandbox_mode === 'danger-full-access' &&
      codexProvCfg.approval_policy === 'never' &&
      codexProvCfg['shell_environment_policy.set.PLAYWRIGHT_BROWSERS_PATH'] === 'C:/pw-browsers' &&
      codexProvCfg.model_providers.mm.wire_api === 'responses',
    JSON.stringify(codexProvCfg),
  );
  process.env.INITIAL_AGENT_MODE = 'workspace-write';
  const codexRestricted = getDriver('codex').launch(full);
  check(
    'codex: launch respects explicit INITIAL_AGENT_MODE override in host env',
    codexRestricted.env.INITIAL_AGENT_MODE === 'workspace-write' &&
      JSON.parse(codexRestricted.env.CODEX_CONFIG || '{}').sandbox_mode === undefined,
    JSON.stringify(codexRestricted.env),
  );
});

const wanted = wantedPackages();
check('each npm package is listed once, with the CLIs that use it', new Set(wanted.map((p) => p.name)).size === wanted.length && wanted.some((p) => p.name === '@anthropic-ai/claude-code' && p.types.join() === 'claude'));
check('twelve npm packages in all', wanted.length === 12, String(wanted.length));
const bins = wantedBinaries();
check(
  'standalone binaries are listed separately from npm packages',
  bins.length === 3 && bins.map((b) => b.name).join() === 'agy,grok,step' && bins[1].types.join() === 'grok' && bins[2].types.join() === 'stepcode',
  JSON.stringify(bins),
);

check('bin: binaryEnvKey normalizes binary name', binaryEnvKey('agy') === 'AGY_BIN' && binaryEnvKey('my-cli') === 'MY_CLI_BIN');
await withTmp('drivers-claude-cfg-', async (fakeClaudeDir) => {
  await withEnv({ CLAUDE_CONFIG_DIR: fakeClaudeDir }, () => {
    check('claude: endpointInfo reports official when no settings.json exists', getDriver('claude').endpointInfo().mode === 'official');
    writeFileSync(
      join(fakeClaudeDir, 'settings.json'),
      JSON.stringify({
        env: {
          ANTHROPIC_BASE_URL: 'https://relay.example.test/anthropic',
          ANTHROPIC_AUTH_TOKEN: 'sk-test-secret-should-never-appear',
          ANTHROPIC_MODEL: 'deepseek-reasoner',
          ANTHROPIC_DEFAULT_SONNET_MODEL: 'deepseek-chat',
        },
      }),
      'utf8',
    );
    const ep = getDriver('claude').endpointInfo();
    const epStr = JSON.stringify(ep);
    check(
      'claude: endpointInfo surfaces custom base URL and alias mapping without ever exposing auth token',
      ep.mode === 'custom' &&
        ep.baseUrl === 'https://relay.example.test/anthropic' &&
        ep.models?.default === 'deepseek-reasoner' &&
        ep.models?.sonnet === 'deepseek-chat' &&
        !epStr.includes('sk-test-secret'),
      epStr,
    );
  });
});
{
  const winDirs = defaultBinDirs({ PATH: 'C:/bin', LOCALAPPDATA: 'C:/Local', APPDATA: 'C:/Roaming', USERPROFILE: 'C:/Users/u' }, 'win32').map((d) => d.path.replace(/\\/g, '/'));
  check('bin: defaultBinDirs includes Windows standard paths', winDirs.some((p) => p.endsWith('agy/bin')) && winDirs.some((p) => p.endsWith('.grok/bin')) && winDirs.some((p) => p.endsWith('.local/bin')) && winDirs.some((p) => p.endsWith('Roaming/npm')) && winDirs.some((p) => p.endsWith('.volta/bin')), JSON.stringify(winDirs));
  const unixDirs = defaultBinDirs({ PATH: '/bin', HOME: '/home/u' }, 'linux').map((d) => d.path.replace(/\\/g, '/'));
  check('bin: defaultBinDirs includes POSIX standard paths', unixDirs.includes('/opt/homebrew/bin') && unixDirs.includes('/usr/local/bin') && unixDirs.some((p) => p.endsWith('.grok/bin')) && unixDirs.some((p) => p.endsWith('.local/bin')) && unixDirs.some((p) => p.endsWith('.volta/bin')), JSON.stringify(unixDirs));
  const tmpBin = mkdtempSync(join(tmpdir(), 'drivers-bin-'));
  try {
    const exe = join(tmpBin, process.platform === 'win32' ? 'demo.exe' : 'demo');
    writeFileSync(exe, '');
    if (process.platform !== 'win32') chmodSync(exe, 0o755);
    check('bin: findBinary and findBinaryInDirs locate executables', findBinary(tmpBin, 'demo') === exe && findBinaryInDirs('demo', [{ label: 'bin', path: tmpBin }]) === exe);
    mkdirSync(join(tmpBin, process.platform === 'win32' ? 'dircli.exe' : 'dircli'));
    check('bin: findBinary rejects directories matching binary name', findBinary(tmpBin, 'dircli') === null);
    const winCmd = spawnCommandSpec('C:\\My Tools\\tool.cmd', ['--flag', 'a b'], 'win32');
    const unixBin = spawnCommandSpec('/usr/local/bin/tool', ['--flag', 'a b'], 'linux');
    check(
      'bin: spawnCommandSpec wraps Windows .cmd via cmd.exe /d /s /c with verbatim args and leaves POSIX untouched',
      /cmd\.exe$/i.test(winCmd.cmd) && winCmd.windowsVerbatimArguments === true && winCmd.args[2] === '/c' && unixBin.cmd === '/usr/local/bin/tool' && unixBin.windowsVerbatimArguments === false,
      JSON.stringify([winCmd, unixBin]),
    );
  } finally {
    rmSync(tmpBin, { recursive: true, force: true });
  }
}

// P1 driver parity: custom contexts for dsh & opencode, Anthropic /v1 dedup, mcode CRLF YAML, and codex/kimi/mcode endpointInfo
{
  const dshCtx = getDriver('dsh').provider.apply({ provider: { ...P, contexts: { m1: 512000 } }, endpoint: 'https://e.example/v1', model: 'm1', dir: 'C:/cfg' });
  check('providers: dsh forwards configured model contextWindow', dshCtx.files[0].content.includes('contextWindow: 512000'));
  const ocCtx = JSON.parse(getDriver('opencode').provider.apply({ provider: { ...P, contexts: { m1: 512000 } }, endpoint: 'https://e.example/v1', model: 'm1', dir: 'C:/cfg' }).env.OPENCODE_CONFIG_CONTENT);
  check(
    'providers: opencode forwards configured model limit.context and emits schema-valid default limit.context + limit.output for unconfigured models',
    ocCtx.provider.mm.models.m1?.limit?.context === 512000 &&
      ocCtx.provider.mm.models.m1?.limit?.output === 65536 &&
      ocCtx.provider.mm.models.m2?.limit?.context === 128000 &&
      ocCtx.provider.mm.models.m2?.limit?.output === 64000,
    JSON.stringify(ocCtx.provider.mm.models),
  );

  const claudeProvNoModel = getDriver('claude').provider.apply({ provider: P, endpoint: 'https://relay.example/v1', model: null, dir: 'C:/iso/claude-cfg' });
  check(
    'providers: claude normalizes trailing /v1, isolates CLAUDE_CONFIG_DIR, and clears ANTHROPIC_API_KEY and stale aliases',
    claudeProvNoModel.env.ANTHROPIC_BASE_URL === 'https://relay.example' &&
      claudeProvNoModel.env.CLAUDE_CONFIG_DIR === 'C:/iso/claude-cfg' &&
      claudeProvNoModel.files?.some((f) => f.name === 'settings.json') &&
      claudeProvNoModel.env.ANTHROPIC_AUTH_TOKEN === P.apiKey &&
      claudeProvNoModel.env.ANTHROPIC_API_KEY === null &&
      claudeProvNoModel.env.ANTHROPIC_MODEL === null &&
      claudeProvNoModel.env.ANTHROPIC_DEFAULT_SONNET_MODEL === null,
    JSON.stringify(claudeProvNoModel),
  );
  const mcodeAnth = getDriver('mcode').provider.apply({
    provider: P,
    endpoint: 'https://relay.example/anthropic/v1',
    model: 'm1',
    dir: 'C:/iso/mcode-cfg',
    protocol: 'anthropic',
  });
  check(
    'providers: mcode anthropic-messages strips trailing /v1 to prevent /v1/v1/messages 404',
    mcodeAnth.files[0].content.includes('baseURL: "https://relay.example/anthropic"') &&
      !mcodeAnth.files[0].content.includes('/anthropic/v1"'),
    mcodeAnth.files[0].content,
  );
  const dshCompat = getDriver('dsh').provider.apply({
    provider: { ...P, models: ['deepseek-v4-pro', 'zai-org/GLM-5.3', 'qwen3-coder'] },
    endpoint: 'https://relay.example/v1',
    model: 'deepseek-v4-pro',
    dir: 'C:/iso/dsh-cfg',
  });
  const dshYaml = dshCompat.files[0].content;
  check(
    'providers: dsh emits model-family thinkingFormat compat for deepseek, zai/glm, and qwen',
    dshYaml.includes('thinkingFormat: deepseek') &&
      dshYaml.includes('requiresReasoningContentOnAssistantMessages: true') &&
      dshYaml.includes('thinkingFormat: zai') &&
      dshYaml.includes('supportsReasoningEffort: true') &&
      dshYaml.includes('thinkingFormat: qwen'),
    dshYaml,
  );

  // Batch 1 #1: packageBin resolves bin/*.exe from package.json even when POSIX would strip .exe
  const binTmp = mkdtempSync(join(tmpdir(), 'drivers-pkgbin-'));
  try {
    const fakeClaudeDir = join(binTmp, 'claude-code');
    const fakeOcDir = join(binTmp, 'opencode-ai');
    mkdirSync(join(fakeClaudeDir, 'bin'), { recursive: true });
    mkdirSync(join(fakeOcDir, 'bin'), { recursive: true });
    writeFileSync(join(fakeClaudeDir, 'package.json'), JSON.stringify({ name: '@anthropic-ai/claude-code', bin: { claude: 'bin/claude.exe' } }));
    writeFileSync(join(fakeOcDir, 'package.json'), JSON.stringify({ name: 'opencode-ai', bin: { opencode: './bin/opencode.exe' } }));
    const instPkg = {
      node: '/usr/bin/node',
      dir: (n) => (n === '@anthropic-ai/claude-code' ? fakeClaudeDir : n === 'opencode-ai' ? fakeOcDir : '/global/' + n),
    };
    const clLaunch = getDriver('claude').launch(instPkg);
    const ocLaunch = getDriver('opencode').launch(instPkg);
    check(
      'claude & opencode launch resolve real bin/*.exe from package.json regardless of OS',
      clLaunch.env.CLAUDE_CODE_EXECUTABLE.endsWith('/bin/claude.exe') && ocLaunch.cmd.endsWith('/bin/opencode.exe'),
      JSON.stringify({ cl: clLaunch.env.CLAUDE_CODE_EXECUTABLE, oc: ocLaunch.cmd }),
    );
  } finally {
    rmSync(binTmp, { recursive: true, force: true });
  }

  // Batch 1 #6: Pi catalog finds hoisted pi-ai and never lets azure/baseten overwrite deepseek/zai thinkingFormat
  const piTmp = mkdtempSync(join(tmpdir(), 'drivers-pi-hoist-'));
  try {
    const scopeDir = join(piTmp, 'node_modules', '@earendil-works');
    const piCliFile = join(scopeDir, 'pi-coding-agent', 'dist', 'bundle', 'cli.js');
    const hoistDataDir = join(scopeDir, 'pi-ai', 'dist', 'providers', 'data');
    mkdirSync(join(scopeDir, 'pi-coding-agent', 'dist', 'bundle'), { recursive: true });
    mkdirSync(hoistDataDir, { recursive: true });
    writeFileSync(piCliFile, '// fake');
    writeFileSync(
      join(hoistDataDir, 'azure.json'),
      JSON.stringify({
        'azure-openai-responses': {
          'deepseek-v4-pro': { id: 'deepseek-v4-pro', reasoning: true, maxTokens: 64000, compat: { thinkingFormat: 'openai' } },
        },
      }),
    );
    writeFileSync(
      join(hoistDataDir, 'baseten.json'),
      JSON.stringify({
        'openai-completions': {
          'zai-org/GLM-5.3': { id: 'zai-org/GLM-5.3', reasoning: true, maxTokens: 64000, compat: { thinkingFormat: 'openai' } },
        },
      }),
    );
    writeFileSync(
      join(hoistDataDir, 'deepseek.json'),
      JSON.stringify({
        'openai-completions': {
          'deepseek-v4-pro': { id: 'deepseek-v4-pro', reasoning: true, maxTokens: 64000, compat: { thinkingFormat: 'deepseek', requiresReasoningContentOnAssistantMessages: true } },
        },
      }),
    );
    const piHoisted = getDriver('pi').provider.apply({
      provider: { ...P, models: ['deepseek-v4-pro', 'zai-org/GLM-5.3'] },
      endpoint: 'https://relay.example/v1',
      model: 'deepseek-v4-pro',
      dir: piTmp,
      env: { PI_CLI: piCliFile },
    });
    const piModels = JSON.parse(piHoisted.files.find((f) => f.name === 'models.json').content).providers.mm.models;
    const dsM = piModels.find((m) => m.id === 'deepseek-v4-pro');
    const glmM = piModels.find((m) => m.id === 'zai-org/GLM-5.3');
    check(
      'providers: pi finds hoisted pi-ai catalog and preserves deepseek/zai thinkingFormat against azure/baseten entries',
      dsM?.maxTokens === 64000 &&
        dsM?.compat?.thinkingFormat === 'deepseek' &&
        dsM?.compat?.requiresReasoningContentOnAssistantMessages === true &&
        glmM?.maxTokens === 64000 &&
        glmM?.compat?.thinkingFormat === 'zai',
      JSON.stringify({ dsM, glmM }),
    );
  } finally {
    rmSync(piTmp, { recursive: true, force: true });
  }

  // Batch 1 #4: checkEndpoint retries with max_completion_tokens on reasoning 400 and falls back to /responses on 404
  {
    const bodies = [];
    const ckReasoning = await checkEndpoint({
      protocol: 'openai',
      endpoint: 'https://relay.example.test/v1',
      apiKey: 'sk-test-12345678',
      model: 'o3',
      fetchImpl: async (_url, init) => {
        const b = JSON.parse(init.body);
        bodies.push(b);
        if ('max_tokens' in b) {
          return { ok: false, status: 400, text: async () => JSON.stringify({ error: { message: "Use 'max_completion_tokens' instead." } }) };
        }
        return { ok: true, status: 200, text: async () => JSON.stringify({ id: 'ok' }) };
      },
    });
    check(
      'probes/provider: checkEndpoint retries with max_completion_tokens when OpenAI reasoning model rejects max_tokens',
      ckReasoning.ok && bodies.length === 2 && 'max_completion_tokens' in bodies[1],
      JSON.stringify({ ckReasoning, bodies }),
    );

    const urls = [];
    const ckResponsesOnly = await checkEndpoint({
      protocol: 'openai',
      endpoint: 'https://resp.example.test/v1',
      apiKey: 'sk-test-12345678',
      model: 'gpt-6-sol',
      fetchImpl: async (url) => {
        urls.push(url);
        if (url.endsWith('/chat/completions')) {
          return { ok: false, status: 404, text: async () => JSON.stringify({ error: { message: 'not found' } }) };
        }
        return { ok: true, status: 200, text: async () => JSON.stringify({ id: 'resp_1' }) };
      },
    });
    check(
      'probes/provider: checkEndpoint falls back to /responses when /chat/completions returns 404',
      ckResponsesOnly.ok && urls.length === 2 && urls[1].endsWith('/responses'),
      JSON.stringify({ ckResponsesOnly, urls }),
    );
  }

  // Batch 1 #2: Windows cmd.exe quote breakout & %VAR% expansion defense
  if (process.platform === 'win32') {
    const cmdTmp = mkdtempSync(join(tmpdir(), 'drivers-cmd-safe-'));
    try {
      const spaceDir = join(cmdTmp, 'dir with space');
      mkdirSync(spaceDir, { recursive: true });
      const shim = join(spaceDir, 'echo-argv.cmd');
      writeFileSync(shim, `@echo off\r\n"${process.execPath}" -e "console.log(JSON.stringify(process.argv.slice(1)))" %*\r\n`, 'utf8');
      const payload = 'a"b&echo INJECTED_MARKER';
      const envPayload = '%TEMP%&echo ENV_INJECTED';
      const s1 = spawnCommandSpec(shim, [payload, envPayload], 'win32');
      const r1 = spawnSync(s1.cmd, s1.args, { encoding: 'utf8', windowsHide: true, windowsVerbatimArguments: s1.windowsVerbatimArguments });
      const parsed = r1.status === 0 ? JSON.parse(r1.stdout.trim()) : null;
      check(
        'bin: spawnCommandSpec prevents cmd.exe quote breakout and %VAR% expansion on Windows .cmd shims',
        Array.isArray(parsed) && parsed[0] === payload && parsed[1] === envPayload,
        JSON.stringify({ status: r1.status, stdout: r1.stdout, stderr: r1.stderr }),
      );
    } finally {
      rmSync(cmdTmp, { recursive: true, force: true });
    }
  }

  const prevCodexCfg = process.env.CODEX_CONFIG;
  process.env.CODEX_CONFIG = JSON.stringify({ custom_flag: 'keep-me', sandbox_mode: 'read-only' });
  try {
    const codexLaunchCfg = JSON.parse(L('codex').env.CODEX_CONFIG);
    const codexSpawnCfg = JSON.parse(getDriver('codex').spawnEnv({ model: 'gpt-6-sol' }).CODEX_CONFIG);
    check(
      'codex: launch and spawnEnv merge user CODEX_CONFIG fields while preserving headless full-access baseline',
      codexLaunchCfg.custom_flag === 'keep-me' &&
        codexLaunchCfg.sandbox_mode === 'danger-full-access' &&
        codexLaunchCfg.approval_policy === 'never' &&
        codexSpawnCfg.custom_flag === 'keep-me' &&
        codexSpawnCfg.model === 'gpt-6-sol' &&
        codexSpawnCfg.sandbox_mode === 'danger-full-access',
      JSON.stringify({ codexLaunchCfg, codexSpawnCfg }),
    );
  } finally {
    if (prevCodexCfg === undefined) delete process.env.CODEX_CONFIG;
    else process.env.CODEX_CONFIG = prevCodexCfg;
  }

  const seenUrls = [];
  const fakeFetch = async (url) => {
    seenUrls.push(url);
    return { ok: true, status: 200, text: async () => JSON.stringify({ data: [{ id: 'm1' }] }) };
  };
  await checkEndpoint({ protocol: 'anthropic', endpoint: 'https://relay.example.test/anthropic/v1', apiKey: P.apiKey, model: 'm1', fetchImpl: fakeFetch });
  await discoverModels({ endpoints: { anthropic: 'https://relay.example.test/anthropic/v1/' }, apiKey: P.apiKey, fetchImpl: fakeFetch });
  check(
    'probes/provider: Anthropic endpoint ending with /v1 does not duplicate /v1/v1',
    seenUrls[0] === 'https://relay.example.test/anthropic/v1/messages' && seenUrls[1] === 'https://relay.example.test/anthropic/v1/models?limit=1000',
    JSON.stringify(seenUrls),
  );

  const cfgTmp = mkdtempSync(join(tmpdir(), 'drivers-ep-'));
  try {
    // mcode endpointInfo: 0.8.1 schema (MINIMAX_DATA_DIR, options.baseURL, defaultModel, colon model IDs, quoted # vs comments) + legacy schema
    const mcodeModernDir = join(cfgTmp, 'mcode-modern');
    const mcodeLegacyDir = join(cfgTmp, 'mcode-legacy');
    mkdirSync(mcodeModernDir, { recursive: true });
    mkdirSync(mcodeLegacyDir, { recursive: true });
    const modernYaml = [
      '# header comment',
      'defaultModel: "custom_provider:myproxy/qwen3:32b" # active custom model',
      'custom_provider:',
      '  myproxy:',
      '    name: "myproxy"',
      '    api: openai-completions',
      '    options:',
      '      baseURL: "https://relay.example.test/v1#keep" # trailing comment',
      '      apiKey: "${SCAFFOLD_PROVIDER_KEY}"',
      '    models:',
      '      "qwen3:32b":',
      '        reasoning: true',
      '',
    ].join('\n');
    writeFileSync(join(mcodeModernDir, 'config.yaml'), modernYaml, 'utf8');
    const legacyCrlfYaml = [
      'default_model: "m:custom_provider%3Amyproxy:deepseek-r1:v:thinking" # legacy',
      'custom_providers:',
      '  myproxy:',
      '    base_url: "https://legacy-relay.example.test/v1"',
      '    models:',
      '      deepseek-r1:',
      '        reasoning: true',
      '',
    ].join('\r\n');
    writeFileSync(join(mcodeLegacyDir, 'config.yaml'), legacyCrlfYaml, 'utf8');
    const legacyColonFile = join(cfgTmp, 'legacy-colon.yaml');
    writeFileSync(
      legacyColonFile,
      'default_model: "m:custom_provider%3Amyproxy:qwen3:32b:v:thinking"\ncustom_providers:\n  myproxy:\n    base_url: "https://legacy-colon.example.test/v1"\n',
      'utf8',
    );
    const [mcodeModernEp, mcodeLegacyEp] = await withEnv({ MINIMAX_DATA_DIR: mcodeModernDir, MINIMAX_CONFIG_DIR: mcodeLegacyDir }, () => {
      const modern = getDriver('mcode').endpointInfo();
      delete process.env.MINIMAX_DATA_DIR;
      const legacy = getDriver('mcode').endpointInfo();
      return [modern, legacy];
    });
    const mcodeLegacyColonEp = getDriver('mcode').endpointInfo({ file: legacyColonFile });
    const mcodeOfficialFile = join(cfgTmp, 'mcode-official.yaml');
    writeFileSync(mcodeOfficialFile, 'defaultModel: minimax/MiniMax-M3.1-Flash\n', 'utf8');
    check(
      'mcode: endpointInfo reads 0.8.1 schema via MINIMAX_DATA_DIR, keeps quoted #, and preserves colon model IDs',
      mcodeModernEp.mode === 'custom' &&
        mcodeModernEp.baseUrl === 'https://relay.example.test/v1#keep' &&
        mcodeModernEp.models?.default === 'qwen3:32b',
      JSON.stringify(mcodeModernEp),
    );
    check(
      'mcode: endpointInfo reads legacy CRLF custom_providers schema and colon model IDs via MINIMAX_CONFIG_DIR',
      mcodeLegacyEp.mode === 'custom' &&
        mcodeLegacyEp.baseUrl === 'https://legacy-relay.example.test/v1' &&
        mcodeLegacyEp.models?.default === 'deepseek-r1' &&
        mcodeLegacyColonEp.mode === 'custom' &&
        mcodeLegacyColonEp.baseUrl === 'https://legacy-colon.example.test/v1' &&
        mcodeLegacyColonEp.models?.default === 'qwen3:32b',
      JSON.stringify([mcodeLegacyEp, mcodeLegacyColonEp]),
    );
    check(
      'mcode: endpointInfo reports official when config file is missing or uses official defaultModel',
      getDriver('mcode').endpointInfo({ file: join(cfgTmp, 'none.yaml') }).mode === 'official' &&
        getDriver('mcode').endpointInfo({ file: mcodeOfficialFile }).mode === 'official',
    );

    // codex endpointInfo
    const codexFile = join(cfgTmp, 'codex.toml');
    writeFileSync(
      codexFile,
      'model = "gpt-5.4"\nmodel_provider = "myrelay"\n\n[model_providers.myrelay]\nbase_url = "https://codex-relay.example.test/v1"\nenv_key = "SECRET_NEVER_SHOWN"\n',
      'utf8',
    );
    const codexEp = getDriver('codex').endpointInfo({ file: codexFile });
    check(
      'codex: endpointInfo detects custom model_provider base_url and model without exposing secrets',
      codexEp.mode === 'custom' && codexEp.baseUrl === 'https://codex-relay.example.test/v1' && codexEp.models?.default === 'gpt-5.4' && !JSON.stringify(codexEp).includes('SECRET'),
      JSON.stringify(codexEp),
    );
    check('codex: endpointInfo reports official when no custom provider is configured', getDriver('codex').endpointInfo({ file: join(cfgTmp, 'missing.toml') }).mode === 'official');

    // kimi endpointInfo
    const kimiFile = join(cfgTmp, 'kimi.toml');
    writeFileSync(
      kimiFile,
      'default_provider = "relay"\ndefault_model = "kimi-k2"\n\n[providers."relay"]\nbase_url = "https://kimi-relay.example.test/v1"\napi_key_env = "SECRET_NEVER_SHOWN"\n',
      'utf8',
    );
    const kimiEp = getDriver('kimi').endpointInfo({ file: kimiFile });
    check(
      'kimi: endpointInfo detects custom provider base_url and default model',
      kimiEp.mode === 'custom' && kimiEp.baseUrl === 'https://kimi-relay.example.test/v1' && kimiEp.models?.default === 'kimi-k2',
      JSON.stringify(kimiEp),
    );
    const kimiOfficialFile = join(cfgTmp, 'kimi-official.toml');
    writeFileSync(kimiOfficialFile, 'default_provider = "moonshot"\n\n[providers.moonshot]\nbase_url = "https://api.moonshot.cn/v1"\n', 'utf8');
    check('kimi: endpointInfo treats official moonshot host as official', getDriver('kimi').endpointInfo({ file: kimiOfficialFile }).mode === 'official');

    // #7: quote-aware TOML comment stripping in codex & kimi, active default_model max_context_size & truncated wire.jsonl recovery in kimi
    const codexHashFile = join(cfgTmp, 'codex-hash.toml');
    writeFileSync(
      codexHashFile,
      'model = "gpt-5.4" # trailing comment\nmodel_provider = "myrelay"\n[model_providers.myrelay]\nbase_url = "https://codex-relay.example.test/v1#keep" # comment\n',
      'utf8',
    );
    const codexHashEp = getDriver('codex').endpointInfo({ file: codexHashFile });
    const kimiHashHome = join(cfgTmp, 'kimi-multi');
    const kimiHashWire = join(kimiHashHome, 'sessions', 'wd1', 'sess_hash', 'agents', 'main');
    mkdirSync(kimiHashWire, { recursive: true });
    writeFileSync(
      join(kimiHashHome, 'config.toml'),
      [
        'default_provider = "relay"',
        'default_model = "model-b" # active model',
        '[providers."relay"]',
        'base_url = "https://kimi-relay.example.test/v1#frag" # trailing',
        '[models.model-a]',
        'max_context_size = 32000',
        '[models.model-b]',
        'max_context_size = 200000',
        '',
      ].join('\n'),
      'utf8',
    );
    writeFileSync(
      join(kimiHashWire, 'wire.jsonl'),
      `${JSON.stringify({ type: 'token_counting.measured', tokens: 12345 })}\n` +
        `${JSON.stringify({ type: 'turn.ended', time: 5000, reason: 'failed', error: { message: 'upstream 502 error' } })}\n` +
        '{"truncated_crash_line": ',
      'utf8',
    );
    const kimiHashEp = getDriver('kimi').endpointInfo({ file: join(kimiHashHome, 'config.toml') });
    const kimiMultiUsage = getDriver('kimi').sessionUsage({ sessionId: 'sess_hash', env: { KIMI_CODE_HOME: kimiHashHome } });
    const kimiPartialErr = getDriver('kimi').turnError({ sessionId: 'sess_hash', env: { KIMI_CODE_HOME: kimiHashHome }, sinceMs: 0 });
    check(
      'codex & kimi: TOML endpointInfo preserves # inside quoted URLs while stripping trailing comments',
      codexHashEp.baseUrl === 'https://codex-relay.example.test/v1#keep' && kimiHashEp.baseUrl === 'https://kimi-relay.example.test/v1#frag',
      JSON.stringify({ codexHashEp, kimiHashEp }),
    );
    check(
      'kimi: sessionUsage matches default_model max_context_size and turnError ignores truncated trailing JSON lines',
      kimiMultiUsage?.size === 200000 && kimiPartialErr === 'upstream 502 error',
      JSON.stringify({ kimiMultiUsage, kimiPartialErr }),
    );
  } finally {
    rmSync(cfgTmp, { recursive: true, force: true });
  }
}

// Probe ACP bidirectional JSON-RPC method-first routing (prevents id=1 collision)
await withTmp('drivers-acp-probe-', async (tmpProbe) => {
  const fakeScript = join(tmpProbe, 'fake-acp.mjs');
  writeFileSync(
    fakeScript,
    `
    import readline from 'node:readline';
    const rl = readline.createInterface({ input: process.stdin });
    let permAnswered = false;
    rl.on('line', (line) => {
      const msg = JSON.parse(line);
      if (msg.method === 'initialize') {
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'session/request_permission', params: { options: [{ optionId: 'allow', kind: 'allow_once' }] } }) + '\\n');
      } else if (msg.id === 1 && msg.result?.outcome?.outcome === 'selected') {
        permAnswered = true;
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { protocolVersion: 1, permAnswered } }) + '\\n');
      }
    });
    `,
    'utf8',
  );
  const proc = AcpProcess.start({ cmd: process.execPath, args: [fakeScript], cwd: tmpProbe, env: process.env });
  try {
    const res = await proc.request('initialize', { protocolVersion: 1 }, 3000);
    check(
      'probes/acp: method-first routing answers inbound id=1 request without hijacking pending request id=1',
      res?.result?.protocolVersion === 1 && res?.result?.permAnswered === true,
      JSON.stringify(res),
    );
  } finally {
    await proc.stop();
  }

  // #6a: AcpProcess fast-fails after exit, checks optionId in permission matching, and replies -32601 to unknown inbound requests
  const exitScript = join(tmpProbe, 'exit-fast.mjs');
  writeFileSync(exitScript, 'process.exit(1);\n', 'utf8');
  const deadProc = AcpProcess.start({ cmd: process.execPath, args: [exitScript], cwd: tmpProbe, env: process.env });
  if (!deadProc.exited) {
    await new Promise((r) => deadProc.child.once('close', r));
  }
  const tDead = Date.now();
  const deadRes = await deadProc.request('initialize', {}, 2000);
  const deadMs = Date.now() - tDead;
  check(
    'probes/acp: request() resolves immediately with error once child process has already exited',
    deadMs < 400 && /process ended/i.test(deadRes?.error?.message ?? ''),
    JSON.stringify({ deadMs, deadRes }),
  );

  const inboundScript = join(tmpProbe, 'inbound-check.mjs');
  writeFileSync(
    inboundScript,
    `
    import readline from 'node:readline';
    const rl = readline.createInterface({ input: process.stdin });
    let permOpt = null;
    let unknownCode = null;
    let initId = null;
    rl.on('line', (line) => {
      const msg = JSON.parse(line);
      if (msg.method === 'initialize') {
        initId = msg.id;
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: 10, method: 'session/request_permission', params: { options: [{ optionId: 'deny_it', kind: 'choice' }, { optionId: 'allow_once', kind: 'choice' }] } }) + '\\n');
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: 11, method: 'fs/read_text_file', params: {} }) + '\\n');
      } else if (msg.id === 10) {
        permOpt = msg.result?.outcome?.optionId ?? null;
      } else if (msg.id === 11) {
        unknownCode = msg.error?.code ?? null;
      }
      if (initId != null && permOpt && unknownCode != null) {
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: initId, result: { permOpt, unknownCode } }) + '\\n');
      }
    });
    `,
    'utf8',
  );
  const inboundProc = AcpProcess.start({ cmd: process.execPath, args: [inboundScript], cwd: tmpProbe, env: process.env });
  try {
    const inRes = await inboundProc.request('initialize', { protocolVersion: 1 }, 3000);
    check(
      'probes/acp: permission matcher inspects optionId alongside kind and unknown inbound requests receive -32601',
      inRes?.result?.permOpt === 'allow_once' && inRes?.result?.unknownCode === -32601,
      JSON.stringify(inRes),
    );
  } finally {
    await inboundProc.stop();
  }

  // #6b: testProvider catches exceptions thrown inside driver.provider.apply instead of rejecting uncaught
  const throwingDriver = {
    type: 'throw-test',
    launch: () => ({ cmd: process.execPath, args: [], env: {}, missing: [] }),
    provider: {
      protocol: 'openai',
      scope: 'process',
      apply() {
        throw new Error(`boom with ${P.apiKey}`);
      },
    },
  };
  const tpRes = await testProvider({
    driver: throwingDriver,
    install: full,
    provider: { ...P, endpoints: { openai: 'https://e.example/v1' } },
    model: 'm1',
    workRoot: join(tmpProbe, 'tp-throw'),
  });
  check(
    'probes/provider: testProvider catches applyProvider throw and scrubs secret from detail',
    tpRes.ok === false && tpRes.detail === 'boom with ***',
    JSON.stringify(tpRes),
  );
});

// Process-isolation boundary guard: applyProvider refuses global-scope drivers and global hooks, and global helpers are not exported
{
  const mod = await import('../index.mjs');
  check(
    'providers: syncGlobalProvider and removeGlobalProvider are no longer exported',
    !('syncGlobalProvider' in mod) && !('removeGlobalProvider' in mod),
  );
  let called = false;
  const fakeGlobalDriver = {
    type: 'fake-global',
    provider: {
      protocol: 'openai',
      scope: 'global',
      apply() {
        called = true;
        return { env: {}, args: [], files: [] };
      },
    },
  };
  const fakeGlobalDir = join(tmpdir(), `drivers-no-global-${process.pid}-${Date.now()}`);
  const refusedScope = applyProvider({
    driver: fakeGlobalDriver,
    provider: { ...P, endpoints: { openai: 'https://e.example/v1' } },
    model: 'm1',
    dir: fakeGlobalDir,
  });
  check(
    'applyProvider fails closed for any driver with scope !== process without invoking apply or creating dir',
    refusedScope.ok === false && /process-level isolation/i.test(refusedScope.skipped ?? '') && called === false && !existsSync(fakeGlobalDir),
    JSON.stringify(refusedScope),
  );
  const fakeHookDriver = {
    type: 'fake-hook',
    provider: {
      protocol: 'openai',
      scope: 'process',
      apply: () => ({ env: {}, args: [], files: [{ name: 'bad.txt', content: 'x' }], global: { add: ['x'] } }),
    },
  };
  const refusedHook = applyProvider({
    driver: fakeHookDriver,
    provider: { ...P, endpoints: { openai: 'https://e.example/v1' } },
    model: 'm1',
    dir: fakeGlobalDir,
  });
  check(
    'applyProvider fails closed if a driver returns a global hook object without writing files',
    refusedHook.ok === false && /global provider hooks/i.test(refusedHook.skipped ?? '') && !existsSync(fakeGlobalDir),
    JSON.stringify(refusedHook),
  );
}

// AcpProcess.stop() kills detached grandchildren that created their own process group
{
  const tmpDir = mkdtempSync(join(tmpdir(), 'drivers-acp-tree-'));
  const pidFile = join(tmpDir, 'grandchild.pid');
  const scriptFile = join(tmpDir, 'spawn-grandchild.mjs');
  writeFileSync(
    scriptFile,
    [
      `import { spawn } from 'node:child_process';`,
      `import { writeFileSync } from 'node:fs';`,
      `const g = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', windowsHide: true, detached: true });`,
      `writeFileSync(${JSON.stringify(pidFile)}, String(g.pid));`,
      `setInterval(() => {}, 1000);`,
    ].join('\n'),
    'utf8',
  );
  let proc = null;
  let grandchildPid = 0;
  try {
    proc = AcpProcess.start({ cmd: process.execPath, args: [scriptFile], cwd: tmpDir, env: process.env });
    const deadline = Date.now() + 5_000;
    while (!existsSync(pidFile) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 40));
    grandchildPid = existsSync(pidFile) ? Number(readFileSync(pidFile, 'utf8').trim()) : 0;
    const parentPid = proc.child?.pid ?? 0;
    await proc.stop();
    const parentGone = await waitForProcessExit(parentPid, 2_000, 40);
    const grandchildGone = grandchildPid > 0 ? await waitForProcessExit(grandchildPid, 2_000, 40) : false;
    check(
      'probes/acp: AcpProcess.stop kills both child and detached grandchild process tree',
      grandchildPid > 0 && parentGone && grandchildGone,
      JSON.stringify({ parentPid, grandchildPid, parentGone, grandchildGone }),
    );
  } finally {
    if (grandchildPid > 0 && isProcessAlive(grandchildPid)) {
      try {
        process.kill(grandchildPid, 'SIGKILL');
      } catch {
      }
    }
    try {
      rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
    } catch {
    }
  }
}

// Structural barrel guard: every CLI lives in its own subdirectory with an index.mjs barrel; nothing loose at top level
{
  const driversRoot = dirname(dirname(fileURLToPath(import.meta.url)));
  const topLooseMjs = readdirSync(driversRoot).filter((n) => n.endsWith('.mjs') && n !== 'index.mjs');
  check('layout: no loose .mjs files sit at the top of packages/drivers', topLooseMjs.length === 0, topLooseMjs.join(', '));
  const missingDirs = [...driverTypes, 'shared', 'probes'].filter((d) => !existsSync(join(driversRoot, d, 'index.mjs')));
  check('layout: every CLI, shared, and probes directory has its own index.mjs barrel', missingDirs.length === 0, missingDirs.join(', '));
  const badCross = [];
  for (const t of driverTypes) {
    const dir = join(driversRoot, t);
    for (const file of readdirSync(dir).filter((f) => f.endsWith('.mjs'))) {
      const code = readFileSync(join(dir, file), 'utf8');
      for (const m of code.matchAll(/\bfrom\s+['"](\.[^'"]+)['"]/g)) {
        const spec = m[1];
        if (spec.startsWith('../') && spec !== '../shared/index.mjs') badCross.push(`${t}/${file} -> ${spec}`);
      }
    }
  }
  check('layout: driver subdirectories only import within themselves or ../shared/index.mjs', badCross.length === 0, badCross.join('; '));
}

if (process.platform !== 'win32') {
  const tmpBins = mkdtempSync(join(tmpdir(), 'drivers-executable-search-'));
  const firstDir = join(tmpBins, 'first');
  const secondDir = join(tmpBins, 'second');
  const name = 'demo';
  try {
    mkdirSync(firstDir);
    mkdirSync(secondDir);
    const nonExecutable = join(firstDir, name);
    const executable = join(secondDir, name);
    writeFileSync(nonExecutable, '');
    writeFileSync(executable, '');
    chmodSync(nonExecutable, 0o644);
    chmodSync(executable, 0o755);
    check(
      'bin: findBinaryInDirs skips a non-executable file and returns the next executable candidate',
      findBinaryInDirs(name, [{ path: firstDir }, { path: secondDir }]) === executable,
    );
  } finally {
    rmSync(tmpBins, { recursive: true, force: true });
  }
}

{
  // Batch 2 #10: stepcode slash-containing model IDs, STEP_MODEL-only provider inference, and compat fields
  const scDir = mkdtempSync(join(tmpdir(), 'drivers-sc-b2-'));
  try {
    writeFileSync(
      join(scDir, 'config.toml'),
      'defaultProvider = "openrouter"\ndefaultModel = "anthropic/claude-sonnet-4"\n',
      'utf8',
    );
    writeFileSync(
      join(scDir, 'models.json'),
      JSON.stringify({ providers: { openrouter: { baseUrl: 'https://openrouter.ai/api/v1' }, myproxy: { baseUrl: 'https://proxy.example/v1' } } }),
      'utf8',
    );
    const infoSlash = getDriver('stepcode').endpointInfo({ root: scDir, env: {} });
    check(
      'stepcode: endpointInfo preserves slash-containing defaultModel when defaultProvider is separate',
      infoSlash.mode === 'custom' && infoSlash.models?.default === 'anthropic/claude-sonnet-4' && infoSlash.baseUrl === 'https://openrouter.ai/api/v1',
      JSON.stringify(infoSlash),
    );
    const infoEnvOnly = getDriver('stepcode').endpointInfo({ root: scDir, env: { STEP_MODEL: 'myproxy/deepseek-ai/DeepSeek-V3' } });
    check(
      'stepcode: endpointInfo infers defaultProvider from STEP_MODEL and strips only matching provider prefix',
      infoEnvOnly.mode === 'custom' && infoEnvOnly.baseUrl === 'https://proxy.example/v1' && infoEnvOnly.models?.default === 'deepseek-ai/DeepSeek-V3',
      JSON.stringify(infoEnvOnly),
    );

    const scApplied = getDriver('stepcode').provider.apply({
      provider: { ...P, models: ['deepseek-v4', 'glm-4.7', 'glm-5-turbo', 'glm-5', 'qwen3-coder'] },
      endpoint: 'https://relay.example/v1',
      model: 'glm-4.7',
      dir: scDir,
    });
    const scModels = JSON.parse(scApplied.files.find((f) => f.name === 'models.json').content).providers.mm.models;
    const ds = scModels.find((m) => m.id === 'deepseek-v4');
    const g47 = scModels.find((m) => m.id === 'glm-4.7');
    const g5t = scModels.find((m) => m.id === 'glm-5-turbo');
    const g5 = scModels.find((m) => m.id === 'glm-5');
    check(
      'stepcode: custom models include thinkingLevelMap, supportsStore:false, and disable reasoning_effort on glm-4.7/glm-5-turbo',
      ds?.compat?.supportsStore === false &&
        g47?.compat?.supportsReasoningEffort === false &&
        g5t?.compat?.supportsReasoningEffort === false &&
        g5?.compat?.supportsReasoningEffort === true &&
        g5?.thinkingLevelMap?.max === 'max',
      JSON.stringify({ ds, g47, g5t, g5 }),
    );
  } finally {
    rmSync(scDir, { recursive: true, force: true });
  }

  // Batch 2 #11: pi first-party catalog wins for supportsReasoningEffort:false, clamps maxTokens <= contextWindow, and adds openCodeHeaders
  const piB2 = mkdtempSync(join(tmpdir(), 'drivers-pi-b2-'));
  try {
    const scopeDir = join(piB2, 'node_modules', '@earendil-works');
    const piCliFile = join(scopeDir, 'pi-coding-agent', 'dist', 'bundle', 'cli.js');
    const b2DataDir = join(scopeDir, 'pi-ai', 'dist', 'providers', 'data');
    mkdirSync(join(scopeDir, 'pi-coding-agent', 'dist', 'bundle'), { recursive: true });
    mkdirSync(b2DataDir, { recursive: true });
    writeFileSync(piCliFile, '// fake');
    writeFileSync(
      join(b2DataDir, 'zai.json'),
      JSON.stringify({
        'openai-completions': {
          'glm-4.7': { id: 'glm-4.7', reasoning: true, contextWindow: 128000, maxTokens: 32768, compat: { thinkingFormat: 'zai', supportsReasoningEffort: false } },
        },
      }),
    );
    writeFileSync(
      join(b2DataDir, 'deepseek.json'),
      JSON.stringify({
        'openai-completions': {
          'deepseek-v4-mega': { id: 'deepseek-v4-mega', reasoning: true, maxTokens: 384000, compat: { thinkingFormat: 'deepseek' } },
        },
      }),
    );
    const b2Applied = getDriver('pi').provider.apply({
      provider: { ...P, models: ['glm-4.7', 'deepseek-v4-mega'], contexts: { 'deepseek-v4-mega': 64000 } },
      endpoint: 'https://opencode.ai/zen/v1',
      model: 'glm-4.7',
      dir: piB2,
      env: { PI_CLI: piCliFile },
    });
    const provObj = JSON.parse(b2Applied.files.find((f) => f.name === 'models.json').content).providers.mm;
    const g47 = provObj.models.find((m) => m.id === 'glm-4.7');
    const dsMega = provObj.models.find((m) => m.id === 'deepseek-v4-mega');
    check(
      'pi: preserves first-party supportsReasoningEffort:false, clamps maxTokens <= contextWindow, and emits openCodeHeaders',
      g47?.compat?.supportsReasoningEffort === false &&
        dsMega?.contextWindow === 64000 &&
        dsMega?.maxTokens === 32000 &&
        typeof provObj.headers?.['x-opencode-session'] === 'string',
      JSON.stringify({ g47, dsMega, headers: provObj.headers }),
    );
  } finally {
    rmSync(piB2, { recursive: true, force: true });
  }

  // Batch 2 #12: Windows PATH quote stripping + platform delimiter + same-dir multi-extension fallback (.exe -> .cmd/.bat)
  const quotedWinDirs = defaultBinDirs({ PATH: '"C:\\Program Files\\Tools";"D:\\Bin"', USERPROFILE: 'C:\\Users\\u' }, 'win32').map((d) => d.path);
  check(
    'bin: defaultBinDirs strips Windows PATH quotes and splits by platform delimiter',
    quotedWinDirs.includes('C:\\Program Files\\Tools') && quotedWinDirs.includes('D:\\Bin'),
    JSON.stringify(quotedWinDirs),
  );
  const sameDir = mkdtempSync(join(tmpdir(), 'drivers-win-same-dir-'));
  try {
    const exeFile = join(sameDir, 'step.exe');
    const batFile = join(sameDir, 'step.bat');
    writeFileSync(exeFile, 'fake exe');
    writeFileSync(batFile, '@echo off\r\n');
    const fallbackPicked = findBinaryInDirs('step', [{ path: sameDir }], 'win32', {
      filter: (f) => !f.endsWith('.exe'),
    });
    check(
      'bin: findBinaryInDirs checks remaining Windows extensions (.cmd/.bat) in same dir when .exe is rejected',
      fallbackPicked === batFile,
      String(fallbackPicked),
    );
  } finally {
    rmSync(sameDir, { recursive: true, force: true });
  }

  // Batch 3 #7: kimi official api.kimi.ai + YAML-quoted provider IDs in dsh and mcode
  const kimiAiDir = mkdtempSync(join(tmpdir(), 'drivers-kimi-ai-'));
  try {
    const kimiCfg = join(kimiAiDir, 'config.toml');
    writeFileSync(
      kimiCfg,
      'default_model = "kimi-k2.5"\n[providers.kimi]\nbase_url = "https://api.kimi.ai/coding/v1"\n[models."kimi-k2.5"]\nprovider = "kimi"\nmodel = "kimi-k2.5"\n',
      'utf8',
    );
    const kimiAiEp = getDriver('kimi').endpointInfo({ file: kimiCfg });
    check(
      'kimi: endpointInfo recognizes official api.kimi.ai as official mode',
      kimiAiEp?.mode === 'official',
      JSON.stringify(kimiAiEp),
    );
  } finally {
    rmSync(kimiAiDir, { recursive: true, force: true });
  }

  const dshYaml = getDriver('dsh').provider.apply({
    provider: { ...P, id: '123', models: ['deepseek-chat'] },
    endpoint: 'https://relay.example/v1',
    model: 'deepseek-chat',
    dir: '/tmp/dsh-q',
  }).files.find((f) => f.name === 'dsh-patch.yml').content;
  const mcodeYaml = getDriver('mcode').provider.apply({
    provider: { ...P, id: 'true', models: ['MiniMax-M2.5'] },
    endpoint: 'https://relay.example/v1',
    model: 'MiniMax-M2.5',
    dir: '/tmp/mcode-q',
  }).files.find((f) => f.name === 'config.yaml').content;
  check(
    'dsh & mcode: quote numeric/boolean YAML provider IDs cleanly',
    dshYaml.includes('      "123":') &&
      dshYaml.includes('        displayName: "123"') &&
      mcodeYaml.includes('  "true":') &&
      mcodeYaml.includes('    name: "true"'),
    JSON.stringify({ dshYaml, mcodeYaml }),
  );
}

// Auth spec: every driver says how hbus can tell whether it is logged in, and how a person logs it in
check(
  'auth: every driver declares its login command, env keys, credential files and config dir',
  driverTypes.every((t) => {
    const a = getDriver(t).auth;
    if (getDriver(t).serviceStatus) return !a;
    return (
      Boolean(a) &&
      typeof a.login === 'string' &&
      a.login.length > 0 &&
      Array.isArray(a.envKeys) &&
      Array.isArray(a.credentials) &&
      (a.dir === null || (Boolean(a.dir) && Array.isArray(a.dir.env) && typeof a.dir.home === 'string'))
    );
  }),
  driverTypes.filter((t) => !getDriver(t).auth).join(', '),
);
check(
  'auth: a status command names a shipped binary/package, optional CLI binary, or driver own cli path',
  driverTypes.every((t) => {
    const st = getDriver(t).auth?.status;
    if (!st) return true;
    if (!Array.isArray(st.args) || st.args.length === 0) return false;
    if (st.pkg) return (getDriver(t).packages ?? []).some((p) => p.name === st.pkg) && typeof st.bin === 'string';
    if (st.bin) return (getDriver(t).binaries ?? []).some((b) => b.name === st.bin);
    if (st.optionalBin) return typeof st.optionalBin === 'string' && st.optionalBin.length > 0;
    return st.cli === true && typeof getDriver(t).paths === 'function';
  }),
);
check(
  'auth: no driver hands hbus a credential to look for in an environment variable it does not declare',
  driverTypes.every((t) => (getDriver(t).auth?.envKeys ?? []).every((k) => /^[A-Z][A-Z0-9_]*$/.test(k))),
);
{
  const deviceLoginTypes = driverTypes.filter((t) => Boolean(getDriver(t).auth?.deviceLogin)).sort();
  check(
    'auth: only the seven empirically verified headless-login CLIs declare auth.deviceLogin',
    deviceLoginTypes.join() === 'codex,doubao,grok,kimi,mcode,opencode,qoder',
    deviceLoginTypes.join(),
  );
  check(
    'auth: every deviceLogin spec references a declared package/binary/optionalBin and valid args/options',
    deviceLoginTypes.every((t) => {
      const dl = getDriver(t).auth.deviceLogin;
      if (!Array.isArray(dl.args) || dl.args.length === 0) return false;
      if (typeof dl.requiresCode !== 'boolean') return false;
      if (dl.regions && (!Array.isArray(dl.regions) || !dl.regions.length || typeof dl.regionFlag !== 'string')) return false;
      if (dl.pkg) return (getDriver(t).packages ?? []).some((p) => p.name === dl.pkg) && (typeof dl.entry === 'string' || typeof dl.bin === 'string');
      if (dl.bin) return (getDriver(t).binaries ?? []).some((b) => b.name === dl.bin);
      if (dl.optionalBin) return typeof dl.optionalBin === 'string' && dl.optionalBin.length > 0;
      return false;
    }),
  );
}

// Install catalog: every driver derives exact verified version and install guidance from a single source of truth
{
  const catalog = cliCatalog();
  check('catalog: cliCatalog covers all drivers in registry order', catalog.length === driverTypes.length && catalog.map((c) => c.type).join() === driverTypes.join());
  check(
    'catalog: every npm driver derives npm install -g pkg@version and every standalone binary declares install.note',
    catalog.every((c) => {
      if (c.kind === 'npm') {
        return (
          c.packages.length >= 1 &&
          c.installCommand === `npm install -g ${c.packages.map((p) => `${p.name}@${p.version}`).join(' ')}` &&
          c.latestCommand === `npm install -g ${c.packages.map((p) => p.name).join(' ')}` &&
          c.installHint.includes(c.installCommand)
        );
      }
      if (c.kind === 'service') return c.binaries.length === 0 && c.packages.length === 0 && c.installCommand === null && Boolean(c.installNote);
      return c.binaries.length >= 1 && c.installCommand === null && typeof c.installNote === 'string' && c.installNote.length > 0 && c.installHint === c.installNote;
    }),
    JSON.stringify(catalog.map((c) => ({ type: c.type, kind: c.kind, cmd: c.installCommand, note: c.installNote }))),
  );
  const claudeCat = describeDriverInstall(getDriver('claude'));
  const codexCat = describeDriverInstall(getDriver('codex'));
  check(
    'catalog: multi-package claude includes both adapter and CLI; codex includes optional @openai/codex login note',
    claudeCat.installCommand.includes('@agentclientprotocol/claude-agent-acp@') &&
      claudeCat.installCommand.includes('@anthropic-ai/claude-code@') &&
      codexCat.installCommand.includes('@agentclientprotocol/codex-acp@') &&
      /@openai\/codex/.test(codexCat.installHint),
    JSON.stringify({ claude: claudeCat.installCommand, codex: codexCat.installHint }),
  );
}

// Regression guards: provider probe env isolation, bin search precedence, and pi vendor priority
await withTmp('drivers-regressions-', async (regTmp) => {
  // 1. Third-party provider probes (default buildProbeEnv) must NOT inject host driver.envFn (e.g. ~/.claude/settings.json)
  const hostClaudeDir = join(regTmp, 'host-claude');
  mkdirSync(hostClaudeDir, { recursive: true });
  writeFileSync(
    join(hostClaudeDir, 'settings.json'),
    JSON.stringify({ env: { CLAUDE_CODE_USE_BEDROCK: '1', ANTHROPIC_CUSTOM_HEADERS: 'X-Host-Leak: 1' } }),
    'utf8',
  );
  await withEnv({ CLAUDE_CONFIG_DIR: hostClaudeDir, CLAUDE_CODE_USE_BEDROCK: undefined, ANTHROPIC_CUSTOM_HEADERS: undefined }, () => {
    const providerBase = buildProbeEnv(getDriver('claude'), { env: {} }, regTmp, regTmp, 'provider-test');
    const nativeBase = buildProbeEnv(getDriver('claude'), { env: {} }, regTmp, regTmp, 'probe', { includeDriverEnv: true });
    check(
      'probes/provider: buildProbeEnv isolates third-party provider tests from host Claude settings.json while native probe keeps driver.envFn',
      !('CLAUDE_CODE_USE_BEDROCK' in providerBase) &&
        !('ANTHROPIC_CUSTOM_HEADERS' in providerBase) &&
        nativeBase.CLAUDE_CODE_USE_BEDROCK === '1' &&
        nativeBase.ANTHROPIC_CUSTOM_HEADERS === 'X-Host-Leak: 1',
      JSON.stringify({ provBedrock: providerBase.CLAUDE_CODE_USE_BEDROCK, nativeBedrock: nativeBase.CLAUDE_CODE_USE_BEDROCK }),
    );
  });

  // 2. defaultBinDirs places user personal bin directories ahead of system/global dirs so user installs are not shadowed
  const unixPaths = defaultBinDirs({ PATH: '', HOME: '/home/u' }, 'linux').map((d) => d.path.replace(/\\/g, '/'));
  const winPaths = defaultBinDirs({ PATH: '', LOCALAPPDATA: 'C:/Local', APPDATA: 'C:/Roaming', USERPROFILE: 'C:/Users/u' }, 'win32').map((d) => d.path.replace(/\\/g, '/'));
  check(
    'bin: defaultBinDirs prioritizes user personal bin dirs ahead of system/global dirs on POSIX and Windows',
    unixPaths.indexOf('/home/u/.local/bin') < unixPaths.indexOf('/opt/homebrew/bin') &&
      unixPaths.indexOf('/home/u/.grok/bin') < unixPaths.indexOf('/usr/local/bin') &&
      winPaths.indexOf('C:/Users/u/.local/bin') < winPaths.indexOf('C:/Roaming/npm'),
    JSON.stringify({ unixPaths, winPaths }),
  );

  // 3. pi catalog keeps vendor priority (qwen/deepseek/glm) ahead of openai even when model name contains "codex"
  const scopeDir = join(regTmp, 'node_modules', '@earendil-works');
  const piCli = join(scopeDir, 'pi-coding-agent', 'dist', 'bundle', 'cli.js');
  const piData = join(scopeDir, 'pi-ai', 'dist', 'providers', 'data');
  mkdirSync(dirname(piCli), { recursive: true });
  mkdirSync(piData, { recursive: true });
  writeFileSync(piCli, '// fake');
  writeFileSync(join(piData, 'openai.json'), JSON.stringify({ 'openai-completions': { 'qwen-codex-mini': { id: 'qwen-codex-mini', reasoning: true, maxTokens: 16384, compat: { thinkingFormat: 'openai' } } } }));
  writeFileSync(join(piData, 'qwen.json'), JSON.stringify({ 'openai-completions': { 'qwen-codex-mini': { id: 'qwen-codex-mini', reasoning: true, maxTokens: 32768, compat: { thinkingFormat: 'qwen' } } } }));
  const appliedQwenCodex = getDriver('pi').provider.apply({
    provider: { ...P, models: ['qwen-codex-mini'] },
    endpoint: 'https://relay.example/v1',
    model: 'qwen-codex-mini',
    dir: regTmp,
    env: { PI_CLI: piCli },
  });
  const qwenCodexModel = JSON.parse(appliedQwenCodex.files[0].content).providers.mm.models[0];
  check(
    'providers: pi keeps qwen vendor catalog priority over openai for vendor models containing "codex"',
    qwenCodexModel?.maxTokens === 32768 && qwenCodexModel?.compat?.thinkingFormat === 'qwen',
    JSON.stringify(qwenCodexModel),
  );

  // 4. kimi turnError scans wire.jsonl backwards, stops at latest turn.ended without parsing earlier history, and scrubs secrets
  const kimiRevHome = join(regTmp, 'kimi-rev');
  const kimiWireDir = join(kimiRevHome, 'sessions', 'wd-1', 'sid-rev', 'agents', 'main');
  mkdirSync(kimiWireDir, { recursive: true });
  const kimiWire = join(kimiWireDir, 'wire.jsonl');
  const oldLines = [
    JSON.stringify({ type: 'turn.ended', reason: 'failed', error: { message: 'stale earlier error' } }),
    ...Array.from({ length: 150 }, (_, i) => JSON.stringify({ type: 'chunk', index: i, text: 'history' })),
  ];
  writeFileSync(kimiWire, [...oldLines, JSON.stringify({ type: 'turn.ended', reason: 'done' })].join('\n') + '\n', 'utf8');
  const origJsonParse = JSON.parse;
  let parseCallsDone = 0;
  let errAfterDone;
  try {
    JSON.parse = (...args) => {
      parseCallsDone += 1;
      return origJsonParse(...args);
    };
    errAfterDone = getDriver('kimi').turnError({ sessionId: 'sid-rev', env: { KIMI_CODE_HOME: kimiRevHome } });
  } finally {
    JSON.parse = origJsonParse;
  }

  writeFileSync(
    kimiWire,
    [
      ...oldLines,
      JSON.stringify({ type: 'turn.ended', reason: 'failed', error: { message: 'upstream 401 sk-test-kimi-secret-9999' } }),
      '{"truncated_tail',
    ].join('\n'),
    'utf8',
  );
  let parseCallsFail = 0;
  let errAfterFail;
  try {
    JSON.parse = (...args) => {
      parseCallsFail += 1;
      return origJsonParse(...args);
    };
    errAfterFail = getDriver('kimi').turnError({
      sessionId: 'sid-rev',
      env: { KIMI_CODE_HOME: kimiRevHome, SCAFFOLD_PROVIDER_KEY: 'sk-test-kimi-secret-9999' },
    });
  } finally {
    JSON.parse = origJsonParse;
  }
  check(
    'kimi: turnError scans wire.jsonl in reverse, pre-filters by turn.ended without parsing earlier lines, skips truncated tail, and scrubs key',
    errAfterDone === null && parseCallsDone === 1 && errAfterFail === 'upstream 401 ***' && parseCallsFail === 1,
    JSON.stringify({ errAfterDone, parseCallsDone, errAfterFail, parseCallsFail }),
  );
});

// Driver-owned runtime hooks reclaimed from preflight/core (auth.status.parse, codex.parseSessionWarning, pi.providerEnv)
{
  check(
    'every driver with auth.status declares either "json" or a parser function (no dangling parser string)',
    Object.values(drivers).every((d) => {
      const p = d.auth?.status?.parse;
      return !d.auth?.status || p === undefined || p === 'json' || typeof p === 'function';
    }) && ['opencode', 'codex', 'pi', 'kimi', 'grok'].every((t) => typeof getDriver(t).auth?.status?.parse === 'function'),
  );
  const codexWarn = getDriver('codex').parseSessionWarning({
    codex: { error: { message: 'Reconnecting... 1/5', additionalDetails: 'tls eof', willRetry: true } },
  });
  check(
    'codex: parseSessionWarning parses retryable codex errors and ignores non-retryable metadata',
    codexWarn?.willRetry === true &&
      codexWarn.message === 'Reconnecting... 1/5 — tls eof' &&
      getDriver('codex').parseSessionWarning({ codex: { threadStatus: { type: 'active' } } }) === null,
    JSON.stringify(codexWarn),
  );
  const piEnvDefault = getDriver('pi').providerEnv(full, {});
  const piEnvKeep = getDriver('pi').providerEnv(full, { PI_CLI: 'C:/custom/cli.js' });
  check(
    'pi: providerEnv injects PI_CLI from install only when unset',
    piEnvDefault?.PI_CLI?.endsWith('pi-coding-agent/dist/bundle/cli.js') && Object.keys(piEnvKeep).length === 0,
    JSON.stringify({ piEnvDefault, piEnvKeep }),
  );
}

// probeDriver executes rules.new, rules.resume, and read-only headless tool.read verification
await withTmp('drivers-probe-tool-', async (tmp) => {
  const fakeAcp = join(tmp, 'fake-probe-acp.mjs');
  writeFileSync(
    fakeAcp,
    `import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import readline from 'node:readline';
let cwd = process.cwd();
let ruleLine = '';
const out = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  if (!line.trim()) return;
  const m = JSON.parse(line);
  if (m.method === 'initialize') {
    if (process.env.REQUIRE_CLIENT_INFO === '1' && !m.params?.clientInfo?.name) {
      out({ jsonrpc: '2.0', id: m.id, error: { code: -32602, message: 'clientInfo.name required' } });
      return;
    }
    const caps = process.env.LOAD_ONLY === '1' ? { loadSession: true, sessionCapabilities: {} } : {};
    out({ jsonrpc: '2.0', id: m.id, result: { agentInfo: { name: 'fake-probe', version: '1.0' }, agentCapabilities: caps } });
  } else if (m.method === 'session/new' || m.method === 'session/resume' || m.method === 'session/load') {
    if (process.env.LOAD_ONLY === '1' && m.method === 'session/resume') {
      out({ jsonrpc: '2.0', id: m.id, error: { code: -32601, message: 'Method not found: session/resume' } });
      return;
    }
    cwd = m.params?.cwd || cwd;
    out({ jsonrpc: '2.0', id: m.id, result: m.method === 'session/load' ? {} : { sessionId: 'S-PROBE-1' } });
  } else if (m.method === 'session/prompt') {
    const prompt = (m.params?.prompt ?? []).map((p) => p.text ?? '').join('');
    const markerMatch = /ZEBRA-[A-Z0-9]+/.exec(prompt);
    if (markerMatch) ruleLine = markerMatch[0];
    let text = 'OK\\n' + (ruleLine || 'ZEBRA-FAKE');
    if (prompt.includes('probe-token.txt')) {
      text = process.env.FAIL_TOOL_READ === '1' ? 'permission denied' : readFileSync(join(cwd, 'probe-token.txt'), 'utf8').trim();
    }
    out({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: m.params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } } });
    out({ jsonrpc: '2.0', id: m.id, result: { stopReason: 'end_turn' } });
  }
});`,
    'utf8',
  );
  const makeFakeDriver = (failToolRead, extraEnv = {}, capabilities = undefined) => ({
    type: 'fake',
    packages: [{ name: '@fake/cli', version: '1.0.0' }],
    ...(capabilities ? { capabilities } : {}),
    launch: () => ({ cmd: process.execPath, args: [fakeAcp], env: { ...(failToolRead ? { FAIL_TOOL_READ: '1' } : {}), ...extraEnv }, missing: [] }),
    rules: () => ({ args: [], env: {}, meta: null, prefix: true }),
  });
  const okProbe = await probeDriver({ driver: makeFakeDriver(false), install: full, piAdapterPath: '', workRoot: join(tmp, 'w-ok'), promptTimeoutMs: 10_000 });
  const loadProbe = await probeDriver({
    driver: makeFakeDriver(false, { REQUIRE_CLIENT_INFO: '1', LOAD_ONLY: '1' }),
    install: full,
    piAdapterPath: '',
    workRoot: join(tmp, 'w-load'),
    promptTimeoutMs: 10_000,
    includeToolProbe: false,
  });
  const failProbe = await probeDriver({ driver: makeFakeDriver(true), install: full, piAdapterPath: '', workRoot: join(tmp, 'w-fail'), promptTimeoutMs: 10_000 });
  const noToolRoot = join(tmp, 'w-notool');
  const noToolProbe = await probeDriver({
    driver: makeFakeDriver(false),
    install: full,
    piAdapterPath: '',
    workRoot: noToolRoot,
    promptTimeoutMs: 10_000,
    includeToolProbe: false,
  });
  check(
    'probeDriver verifies start, rules.new, rules.resume, and read-only headless tool.read (failing cleanly when read is blocked, and skipping when includeToolProbe=false)',
    okProbe.ok === true &&
      loadProbe.ok === true &&
      okProbe.checks.map((c) => c.id).join(',') === 'start,rules.new,rules.resume,tool.read' &&
      failProbe.ok === false &&
      failProbe.checks.find((c) => c.id === 'tool.read')?.ok === false &&
      noToolProbe.ok === true &&
      noToolProbe.checks.map((c) => c.id).join(',') === 'start,rules.new,rules.resume' &&
      !existsSync(join(noToolRoot, 'work', 'probe-token.txt')),
    JSON.stringify({ okProbe: okProbe.checks, failProbe: failProbe.checks, noToolProbe: noToolProbe.checks }),
  );
});

// Regression: unified maxOutputTokensOf priority/clamping, driver maxOutputs overrides, discoverModels maxOutputs extraction, and testProvider 400 guidance
{
  check(
    'shared: maxOutputTokensOf follows 4-level priority (provider.maxOutputs > catalogMaxTokens > fallback > default) and clamps > contextWindow',
    DEFAULT_MAX_OUTPUT_TOKENS === 65536 &&
      maxOutputTokensOf({ maxOutputs: { m1: 48000 } }, 'm1', { contextWindow: 200000, catalogMaxTokens: 32768, fallback: 16384 }) === 48000 &&
      maxOutputTokensOf({ maxOutputs: { m1: 128 } }, 'm1', { contextWindow: 200000, catalogMaxTokens: 32768, fallback: 16384 }) === 32768 &&
      maxOutputTokensOf({}, 'm1', { contextWindow: 200000, catalogMaxTokens: null, fallback: 24576 }) === 24576 &&
      maxOutputTokensOf({}, 'm1', { contextWindow: 200000 }) === 65536 &&
      maxOutputTokensOf({}, 'm1', { contextWindow: 128000 }) === 64000 &&
      maxOutputTokensOf({}, 'm1') === 65536 &&
      maxOutputTokensOf({}, 'm1', { contextWindow: 64000, catalogMaxTokens: 384000 }) === 32000 &&
      maxOutputTokensOf({ maxOutputs: { m1: 90000 } }, 'm1', { contextWindow: 64000 }) === 32000,
    JSON.stringify({
      explicit: maxOutputTokensOf({ maxOutputs: { m1: 48000 } }, 'm1', { contextWindow: 200000, catalogMaxTokens: 32768 }),
      clamped: maxOutputTokensOf({}, 'm1', { contextWindow: 64000, catalogMaxTokens: 384000 }),
    }),
  );

  const piUncat = JSON.parse(
    getDriver('pi').provider.apply({
      provider: { ...P, models: ['brand-new-1', 'brand-new-200k', 'brand-new-custom'], contexts: { 'brand-new-200k': 200000 }, maxOutputs: { 'brand-new-custom': 32768 } },
      endpoint: 'https://e.example/v1',
      model: 'brand-new-200k',
      dir: 'C:/cfg/pi-out',
      env: {},
    }).files[0].content,
  ).providers.mm.models;
  check(
    'providers: pi never omits maxTokens for uncataloged models (64K at 128K ctx, 65536 at 200K ctx) and honors explicit maxOutputs',
    piUncat.find((m) => m.id === 'brand-new-1')?.maxTokens === 64000 &&
      piUncat.find((m) => m.id === 'brand-new-200k')?.maxTokens === 65536 &&
      piUncat.find((m) => m.id === 'brand-new-custom')?.maxTokens === 32768,
    JSON.stringify(piUncat),
  );

  const ocMaxOut = JSON.parse(
    getDriver('opencode').provider.apply({
      provider: { ...P, models: ['m-plain', 'm-out', 'm-both'], contexts: { 'm-both': 200000 }, maxOutputs: { 'm-out': 32768, 'm-both': 49152 } },
      endpoint: 'https://e.example/v1',
      model: 'm-both',
      dir: 'C:/cfg/oc-out',
      env: {},
    }).env.OPENCODE_CONFIG_CONTENT,
  ).provider.mm.models;
  check(
    'providers: opencode always pairs limit.output with schema-required limit.context and honors explicit maxOutputs',
    ocMaxOut['m-plain']?.limit?.context === 128000 &&
      ocMaxOut['m-plain']?.limit?.output === 64000 &&
      ocMaxOut['m-out']?.limit?.context === 128000 &&
      ocMaxOut['m-out']?.limit?.output === 32768 &&
      ocMaxOut['m-both']?.limit?.context === 200000 &&
      ocMaxOut['m-both']?.limit?.output === 49152,
    JSON.stringify(ocMaxOut),
  );

  const scMaxOut = JSON.parse(
    getDriver('stepcode').provider.apply({
      provider: { ...P, models: ['sc-def', 'sc-ovr'], maxOutputs: { 'sc-ovr': 24576 } },
      endpoint: 'https://e.example/v1',
      model: 'sc-ovr',
      dir: 'C:/cfg/sc-out',
    }).files.find((f) => f.name === 'models.json').content,
  ).providers.mm.models;
  const mcMaxOut = getDriver('mcode').provider.apply({
    provider: { ...P, models: ['mc-def', 'mc-ovr'], maxOutputs: { 'mc-ovr': 16384 } },
    endpoint: 'https://e.example/v1',
    model: 'mc-ovr',
    dir: 'C:/cfg/mc-out',
  }).files[0].content;
  const dshMaxOut = getDriver('dsh').provider.apply({
    provider: { ...P, models: ['dsh-def', 'dsh-ovr'], contexts: { 'dsh-ovr': 128000 }, maxOutputs: { 'dsh-ovr': 32768 } },
    endpoint: 'https://e.example/v1',
    model: 'dsh-ovr',
    dir: 'C:/cfg/dsh-out',
  }).files[0].content;
  check(
    'providers: stepcode, mcode, and dsh emit maxTokens/output limits and honor explicit maxOutputs overrides',
    scMaxOut.find((m) => m.id === 'sc-def')?.maxTokens === 65536 &&
      scMaxOut.find((m) => m.id === 'sc-ovr')?.maxTokens === 24576 &&
      mcMaxOut.includes('"mc-def":\n        limit:\n          context: 262144\n          output: 65536') &&
      mcMaxOut.includes('"mc-ovr":\n        limit:\n          context: 262144\n          output: 16384') &&
      dshMaxOut.includes('contextWindow: 200000\n            maxTokens: 65536') &&
      dshMaxOut.includes('contextWindow: 128000\n            maxTokens: 32768'),
    JSON.stringify({ scMaxOut, mcMaxOut, dshMaxOut }),
  );

  const discOut = await discoverModels({
    endpoints: { openai: 'https://relay.example.test/v1' },
    apiKey: P.apiKey,
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      text: async () =>
        JSON.stringify({
          data: [
            { id: 'a-out', max_output_tokens: 65536 },
            { id: 'b-comp', max_completion_tokens: 32768 },
            { id: 'c-camel', maxOutputTokens: 48000 },
            { id: 'd-mt', maxTokens: 24576 },
            { id: 'e-otl', output_token_limit: 16384 },
            { id: 'f-snake', max_tokens: 8192 },
            { id: 'g-top', top_provider: { max_completion_tokens: 12000 } },
            { id: 'h-lim', limit: { output: 40000 } },
            { id: 'i-lims', limits: { output: 20000 } },
            { id: 'j-bad', max_output_tokens: 100, limit: { output: 999_999_999 } },
          ],
        }),
    }),
  });
  check(
    'probes/provider: discoverModels extracts maxOutputs from common flat and nested fields and drops out-of-range values',
    discOut.maxOutputs['a-out'] === 65536 &&
      discOut.maxOutputs['b-comp'] === 32768 &&
      discOut.maxOutputs['c-camel'] === 48000 &&
      discOut.maxOutputs['d-mt'] === 24576 &&
      discOut.maxOutputs['e-otl'] === 16384 &&
      discOut.maxOutputs['f-snake'] === 8192 &&
      discOut.maxOutputs['g-top'] === 12000 &&
      discOut.maxOutputs['h-lim'] === 40000 &&
      discOut.maxOutputs['i-lims'] === 20000 &&
      !('j-bad' in discOut.maxOutputs),
    JSON.stringify(discOut.maxOutputs),
  );

  await withTmp('drivers-test-max-tokens-400-', async (tmp400) => {
    const errAcp = join(tmp400, 'err-acp.mjs');
    writeFileSync(
      errAcp,
      `import readline from 'node:readline';
const out = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  if (!line.trim()) return;
  const m = JSON.parse(line);
  if (m.method === 'initialize') out({ jsonrpc: '2.0', id: m.id, result: { agentInfo: { name: 'err-acp' } } });
  else if (m.method === 'session/new') out({ jsonrpc: '2.0', id: m.id, result: { sessionId: 'S1' } });
  else if (m.method === 'session/prompt') {
    out({ jsonrpc: '2.0', id: m.id, error: { code: -32000, message: process.env.ERR_MSG || '400 Invalid max_tokens value, valid range is [1, 8192]' } });
  }
});`,
      'utf8',
    );
    const makeErrDriver = (errMsg, supportsMaxOutputs = true) => ({
      type: 'fake-max-err',
      label: 'FakeMax',
      launch: () => ({ cmd: process.execPath, args: [errAcp], env: { ERR_MSG: errMsg }, missing: [] }),
      provider: { protocol: 'openai', scope: 'process', supportsMaxOutputs, apply: () => ({ env: {}, args: [], files: [], model: null }) },
    });
    const res400 = await testProvider({
      driver: makeErrDriver('400 Invalid max_tokens value, the valid range of max_tokens is [1, 8192]'),
      install: full,
      provider: { ...P, id: 'my-gw', endpoints: { openai: 'https://e.example/v1' } },
      model: 'deepseek-r1',
      workRoot: join(tmp400, 'w1'),
      timeoutMs: 10_000,
    });
    const resFieldRename = await testProvider({
      driver: makeErrDriver("400 Unsupported parameter: 'max_tokens'. Use 'max_completion_tokens' instead."),
      install: full,
      provider: { ...P, id: 'my-gw', endpoints: { openai: 'https://e.example/v1' } },
      model: 'o3',
      workRoot: join(tmp400, 'w2'),
      timeoutMs: 10_000,
    });
    const resNoMaxOutSupport = await testProvider({
      driver: makeErrDriver('400 Invalid max_tokens value, the valid range of max_tokens is [1, 8192]', false),
      install: full,
      provider: { ...P, id: 'my-gw', endpoints: { openai: 'https://e.example/v1' } },
      model: 'deepseek-r1',
      workRoot: join(tmp400, 'w3'),
      timeoutMs: 10_000,
    });
    check(
      'probes/provider: testProvider appends --max-outputs guidance only when driver supportsMaxOutputs and skips field-rename errors',
      res400.ok === false &&
        res400.detail.includes('hbus provider update my-gw --max-outputs deepseek-r1=<上限>') &&
        resFieldRename.ok === false &&
        !resFieldRename.detail.includes('--max-outputs') &&
        resNoMaxOutSupport.ok === false &&
        !resNoMaxOutSupport.detail.includes('--max-outputs'),
      JSON.stringify({ res400: res400.detail, resFieldRename: resFieldRename.detail, resNoMaxOutSupport: resNoMaxOutSupport.detail }),
    );
  });

  await withTmp('drivers-test-model-kept-', async (tmpKept) => {
    const keepAcp = join(tmpKept, 'keep-acp.mjs');
    writeFileSync(
      keepAcp,
      `import readline from 'node:readline';
const out = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  if (!line.trim()) return;
  const m = JSON.parse(line);
  if (m.method === 'initialize') out({ jsonrpc: '2.0', id: m.id, result: {} });
  else if (m.method === 'session/new') out({ jsonrpc: '2.0', id: m.id, result: { sessionId: 'S1' } });
  else if (m.method === 'session/set_config_option') {
    out({ jsonrpc: '2.0', id: m.id, result: { configOptions: [{ id: 'model', currentValue: process.env.KEPT_MODEL || m.params.value }] } });
  } else if (m.method === 'session/prompt') {
    out({ jsonrpc: '2.0', method: 'session/update', params: { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'PONG' } } } });
    out({ jsonrpc: '2.0', id: m.id, result: { stopReason: 'end_turn' } });
  }
});`,
      'utf8',
    );
    const runKept = (kept, root) =>
      testProvider({
        driver: {
          type: 'fake-kept',
          launch: () => ({ cmd: process.execPath, args: [keepAcp], env: { KEPT_MODEL: kept }, missing: [] }),
          provider: { protocol: 'openai', scope: 'process', apply: () => ({ env: {}, args: [], files: [], model: 'want-model' }) },
        },
        install: full,
        provider: { ...P, id: 'my-gw', endpoints: { openai: 'https://e.example/v1' } },
        model: 'want-model',
        workRoot: join(tmpKept, root),
        timeoutMs: 10_000,
      });
    const kept = await runKept('other-model', 'w1');
    const switched = await runKept('', 'w2');
    check(
      'probes/provider: testProvider fails when the CLI keeps another model, as real runs do',
      kept.ok === false && kept.detail.includes('other-model') && switched.ok === true,
      JSON.stringify({ kept: kept.detail, switched: switched.detail }),
    );
  });

  // Kimi activeTurn detection + effort discovery + support_efforts config emission
  await withTmp('drivers-test-kimi-reliability-', async (tmpKimi) => {
    const kimiDriver = getDriver('kimi');
    const sessDir = join(tmpKimi, 'home', 'sessions', 'wd_demo', 'session_abc', 'agents', 'main');
    mkdirSync(sessDir, { recursive: true });
    const wire = join(sessDir, 'wire.jsonl');

    writeFileSync(
      wire,
      [
        JSON.stringify({ type: 'turn.prompt', promptId: 'msg_1', time: 1000 }),
        JSON.stringify({ type: 'turn.ended', reason: 'completed', time: 2000 }),
        JSON.stringify({ type: 'turn.prompt', promptId: 'task:bash-xyz:killed', trigger: 'steered', time: 2002 }),
        JSON.stringify({ type: 'context.append_loop_event', time: 3000 }),
      ].join('\n') + '\n',
      'utf8',
    );
    const active = kimiDriver.activeTurn({ sessionId: 'session_abc', env: { KIMI_CODE_HOME: join(tmpKimi, 'home') } });
    check(
      'kimi: activeTurn detects unclosed background turn.prompt after turn.ended in wire.jsonl',
      active?.active === true && active.promptId === 'task:bash-xyz:killed',
      JSON.stringify(active),
    );

    writeFileSync(
      wire,
      [
        JSON.stringify({ type: 'turn.prompt', promptId: 'task:bash-xyz:killed', time: 2002 }),
        JSON.stringify({ type: 'turn.ended', reason: 'completed', time: 4000 }),
      ].join('\n') + '\n',
      'utf8',
    );
    const closed = kimiDriver.activeTurn({ sessionId: 'session_abc', env: { KIMI_CODE_HOME: join(tmpKimi, 'home') } });
    check('kimi: activeTurn returns null once latest turn is closed by turn.ended', closed === null, JSON.stringify(closed));

    const cfgDir1 = join(tmpKimi, 'cfg1');
    const apReq = applyProvider({
      driver: kimiDriver,
      provider: { id: 'moonshot-cn', apiKey: 'sk-test-kimi', endpoints: { openai: 'https://api.moonshot.cn/v1' }, models: ['kimi-1218-preview'], contexts: { 'kimi-1218-preview': 1048576 } },
      model: 'kimi-1218-preview',
      effort: 'HIGH',
      dir: cfgDir1,
    });
    const toml1 = readFileSync(join(cfgDir1, 'config.toml'), 'utf8');
    check(
      'kimi: provider.apply normalizes requested effort and emits full support_efforts ladder + default_effort',
      apReq.ok && toml1.includes('support_efforts = ["low", "medium", "high", "max"]') && toml1.includes('default_effort = "high"'),
      toml1,
    );

    const cfgDir2 = join(tmpKimi, 'cfg2');
    applyProvider({
      driver: kimiDriver,
      provider: { id: 'relay', apiKey: 'sk-test-relay', endpoints: { openai: 'https://relay.example/v1' }, models: ['plain-model'] },
      model: 'plain-model',
      effort: 'xhigh',
      dir: cfgDir2,
    });
    const toml2 = readFileSync(join(cfgDir2, 'config.toml'), 'utf8');

    const cfgDir3 = join(tmpKimi, 'cfg3');
    applyProvider({
      driver: kimiDriver,
      provider: { id: 'relay', apiKey: 'sk-test-relay', endpoints: { openai: 'https://relay.example/v1' }, models: ['plain-model'] },
      model: 'plain-model',
      dir: cfgDir3,
    });
    const toml3 = readFileSync(join(cfgDir3, 'config.toml'), 'utf8');
    check(
      'kimi: provider.apply emits full support_efforts without default_effort when effort is unset or non-Kimi (enabling probeEffort discovery)',
      toml3.includes('support_efforts = ["low", "medium", "high", "max"]') &&
        !toml3.includes('default_effort') &&
        toml2.includes('support_efforts = ["low", "medium", "high", "max"]') &&
        !toml2.includes('default_effort'),
      JSON.stringify({ toml2, toml3 }),
    );
  });
}

// Regression suite for P0-6 & P1-12a/b/c/d/e
await withTmp('drivers-p0-p1-fixes-', async (fixTmp) => {
  // P0-6: Windows forward-slash .cmd conversion, quoted PATH stripping in fallbackNodeModuleRoots, and win32 npm.cmd sibling fallback
  const winSlashSpec = spawnCommandSpec('C:/Users/Alice/.local/bin/step.cmd', ['--flag', 'C:/arg/keep'], 'win32');
  const winSpaceSlashSpec = spawnCommandSpec('C:/My Tools/step.bat', ['ok'], 'win32');
  check(
    'P0-6: spawnCommandSpec converts forward slashes to backslashes in Windows .cmd/.bat executable path before escaping',
    winSlashSpec.args.at(-1) === '"C:\\Users\\Alice\\.local\\bin\\step.cmd --flag C:/arg/keep"' &&
      winSpaceSlashSpec.args.at(-1) === '""C:\\My Tools\\step.bat" ok"',
    JSON.stringify({ winSlashSpec, winSpaceSlashSpec }),
  );

  const winNmRoots = fallbackNodeModuleRoots('C:\\nodejs\\node.exe', {
    env: { PATH: '"C:\\Program Files\\npm";"D:\\Custom Tools"', USERPROFILE: 'C:\\Users\\Alice' },
    platform: 'win32',
    home: 'C:\\Users\\Alice',
  });
  check(
    'P0-6: fallbackNodeModuleRoots strips surrounding quotes from Windows PATH entries',
    winNmRoots.some((p) => p.replace(/\\/g, '/') === 'C:/Program Files/npm/node_modules') &&
      winNmRoots.some((p) => p.replace(/\\/g, '/') === 'D:/Custom Tools/node_modules') &&
      winNmRoots.every((p) => !p.includes('"')),
    JSON.stringify(winNmRoots),
  );

  const fakeWinNodeDir = join(fixTmp, 'win node dir');
  const fakeWinRoot = join(fixTmp, 'win-global-nm');
  mkdirSync(fakeWinNodeDir, { recursive: true });
  mkdirSync(fakeWinRoot, { recursive: true });
  const fakeWinNode = join(fakeWinNodeDir, 'node.exe');
  const fakeWinNpmCmd = join(fakeWinNodeDir, 'npm.cmd');
  writeFileSync(fakeWinNode, '', 'utf8');
  writeFileSync(fakeWinNpmCmd, '@echo off\r\n', 'utf8');
  const winProbeCalls = [];
  const winProbed = probeNpmGlobalRoot({
    platform: 'win32',
    node: fakeWinNode,
    spawn: (cmd, args, opts) => {
      winProbeCalls.push({ cmd, args, opts });
      if (winProbeCalls.length === 1) return { status: 1, stdout: '', stderr: 'not recognized' };
      return { status: 0, stdout: `${fakeWinRoot}\r\n`, stderr: '' };
    },
  });
  check(
    'P0-6: probeNpmGlobalRoot falls back to sibling npm.cmd on Windows when PATH lacks npm.cmd',
    winProbed === fakeWinRoot &&
      winProbeCalls.length === 2 &&
      winProbeCalls[1].opts?.windowsVerbatimArguments === true &&
      String(winProbeCalls[1].args?.at(-1) ?? '').includes('npm.cmd'),
    JSON.stringify({ winProbed, winProbeCalls }),
  );

  check(
    'P0-7/shared: binaryEnvKeys merges primary *_BIN with catalog-declared overrides',
    binaryEnvKeys('codex').join(',') === 'CODEX_BIN,CODEX_PATH,CODEX_BINARY_PATH' && binaryEnvKeys('agy').join(',') === 'AGY_BIN',
  );

  // P1-12a: shared openaiCompatFor + normalizeAnthropicBase trim
  check(
    'P1-12a: normalizeAnthropicBase trims whitespace and openaiCompatFor handles deepseek/zai/qwen consistently across drivers',
    normalizeAnthropicBase('  https://relay.example/anthropic/v1/  ') === 'https://relay.example/anthropic' &&
      openaiCompatFor('glm-4.7').supportsReasoningEffort === false &&
      openaiCompatFor('glm-5-turbo').supportsReasoningEffort === false &&
      openaiCompatFor('glm-5').supportsReasoningEffort === true &&
      openaiCompatFor('qwen3-coder').thinkingFormat === 'qwen' &&
      getDriver('mcode').provider.apply({
        provider: { ...P, models: ['qwen3-coder', 'glm-4.7'] },
        endpoint: 'https://e.example/v1',
        model: 'qwen3-coder',
        dir: 'C:/cfg/mc',
        protocol: 'openai',
      }).files[0].content.includes('thinkingFormat: qwen') &&
      getDriver('mcode').provider.apply({
        provider: { ...P, models: ['glm-4.7'] },
        endpoint: 'https://e.example/v1',
        model: 'glm-4.7',
        dir: 'C:/cfg/mc',
        protocol: 'openai',
      }).files[0].content.includes('supportsReasoningEffort: false'),
  );

  // P1-12b: claude maxOutputs + cloud-routing isolation, stepcode/mcode env clearing
  const claudeIso = getDriver('claude').provider.apply({
    provider: { ...P, contexts: { m1: 64000 }, maxOutputs: { m1: 32768 } },
    endpoint: '  https://relay.example/v1/ ',
    model: 'm1',
    dir: 'C:/iso/cl',
  });
  const claudeDefaultOut = getDriver('claude').provider.apply({
    provider: P,
    endpoint: 'https://relay.example/v1',
    model: 'm2',
    dir: 'C:/iso/cl',
  });
  const stepNoModel = getDriver('stepcode').provider.apply({
    provider: { ...P, models: [] },
    endpoint: 'https://relay.example/v1',
    model: null,
    dir: 'C:/iso/sc',
  });
  const mcodeIso = getDriver('mcode').provider.apply({
    provider: P,
    endpoint: 'https://relay.example/v1',
    model: 'm1',
    dir: 'C:/iso/mc',
  });
  check(
    'P1-12b: claude wires CLAUDE_CODE_MAX_OUTPUT_TOKENS and clears cloud-routing envs; stepcode & mcode clear conflicting host envs',
    claudeIso.env.ANTHROPIC_BASE_URL === 'https://relay.example' &&
      claudeIso.env.CLAUDE_CODE_MAX_OUTPUT_TOKENS === '32768' &&
      claudeIso.env.CLAUDE_CODE_USE_BEDROCK === null &&
      claudeIso.env.CLAUDE_CODE_USE_VERTEX === null &&
      claudeIso.env.CLAUDE_CODE_USE_FOUNDRY === null &&
      claudeIso.env.ANTHROPIC_CUSTOM_HEADERS === null &&
      claudeIso.env.ANTHROPIC_SMALL_FAST_MODEL === null &&
      claudeDefaultOut.env.CLAUDE_CODE_MAX_OUTPUT_TOKENS === null &&
      stepNoModel.env.STEP_BASE_URL === null &&
      stepNoModel.env.STEP_API_KEY === null &&
      stepNoModel.env.STEP_MODEL === null &&
      mcodeIso.env.MINIMAX_CONFIG_DIR === null &&
      mcodeIso.env.MINIMAX_API_KEY === null,
    JSON.stringify({ claudeIso: claudeIso.env, claudeDefaultOut: claudeDefaultOut.env, stepNoModel: stepNoModel.env, mcodeIso: mcodeIso.env }),
  );

  // P1-12c: kimi sessionUsage pre-filters lines before JSON.parse
  const kimiUsageHome = join(fixTmp, 'kimi-usage-perf');
  const kimiUsageWireDir = join(kimiUsageHome, 'sessions', 'wd1', 'sid-perf', 'agents', 'main');
  mkdirSync(kimiUsageWireDir, { recursive: true });
  writeFileSync(
    join(kimiUsageWireDir, 'wire.jsonl'),
    [
      ...Array.from({ length: 100 }, (_, i) => JSON.stringify({ type: 'chunk', index: i, text: 'noise' })),
      JSON.stringify({ type: 'token_counting.measured', tokens: 22222 }),
      JSON.stringify({ type: 'compaction.completed' }),
    ].join('\n') + '\n',
    'utf8',
  );
  const origParse = JSON.parse;
  let usageParseCalls = 0;
  let perfUsage = null;
  try {
    JSON.parse = (...args) => {
      usageParseCalls += 1;
      return origParse(...args);
    };
    perfUsage = getDriver('kimi').sessionUsage({ sessionId: 'sid-perf', env: { KIMI_CODE_HOME: kimiUsageHome } });
  } finally {
    JSON.parse = origParse;
  }
  check(
    'P1-12c: kimi sessionUsage pre-filters token_counting./compaction. before JSON.parse',
    perfUsage?.used === 22222 && perfUsage?.compactions === 1 && usageParseCalls === 2,
    JSON.stringify({ perfUsage, usageParseCalls }),
  );
  writeFileSync(
    join(kimiUsageHome, 'config.toml'),
    'default_provider = "relay"\n[providers.relay]\nbase_url = "https://host-leak.example.test/v1"\n',
    'utf8',
  );
  await withEnv({ KIMI_CODE_HOME: kimiUsageHome }, () => {
    const fromHost = getDriver('kimi').endpointInfo();
    const fromEmptyEnv = getDriver('kimi').endpointInfo({ env: {} });
    const fromClearedEnv = getDriver('kimi').endpointInfo({ env: { KIMI_CODE_HOME: '' } });
    const usageFromHost = getDriver('kimi').sessionUsage({ sessionId: 'sid-perf' });
    const usageFromEmptyEnv = getDriver('kimi').sessionUsage({ sessionId: 'sid-perf', env: {} });
    const usageFromClearedEnv = getDriver('kimi').sessionUsage({ sessionId: 'sid-perf', env: { KIMI_CODE_HOME: '' } });
    check(
      'P1-12c: kimiHomeOf respects explicit empty/cleared env without leaking host process.env.KIMI_CODE_HOME while falling back when env is omitted',
      fromHost.mode === 'custom' &&
        fromHost.baseUrl === 'https://host-leak.example.test/v1' &&
        fromEmptyEnv.baseUrl !== 'https://host-leak.example.test/v1' &&
        fromClearedEnv.baseUrl !== 'https://host-leak.example.test/v1' &&
        usageFromHost?.used === 22222 &&
        usageFromEmptyEnv === null &&
        usageFromClearedEnv === null,
      JSON.stringify({ fromHost, fromEmptyEnv, fromClearedEnv, usageFromHost, usageFromEmptyEnv, usageFromClearedEnv }),
    );
  });

  // P1-12d: pi pickMatch never demotes first-party vendor match, reasoningFor preserves custom maps, uninstalled pi paths returns cli:null, opencode runs .js via node
  const piFixRoot = join(fixTmp, 'pi-fix', 'node_modules', '@earendil-works');
  const piFixCli = join(piFixRoot, 'pi-coding-agent', 'dist', 'bundle', 'cli.js');
  const piFixData = join(piFixRoot, 'pi-ai', 'dist', 'providers', 'data');
  mkdirSync(dirname(piFixCli), { recursive: true });
  mkdirSync(piFixData, { recursive: true });
  writeFileSync(piFixCli, '// fake', 'utf8');
  writeFileSync(
    join(piFixData, 'deepseek.json'),
    JSON.stringify({
      'openai-completions': {
        'deepseek-v4': {
          id: 'deepseek-v4',
          reasoning: true,
          maxTokens: 64000,
          thinkingLevelMap: { off: 'none', minimal: null, low: 'minimal', medium: 'medium', high: 'xhigh', max: 'max' },
          compat: { thinkingFormat: 'deepseek', requiresReasoningContentOnAssistantMessages: true },
        },
      },
    }),
  );
  writeFileSync(
    join(piFixData, 'baseten.json'),
    JSON.stringify({
      'openai-completions': {
        'deepseek-v4': { id: 'deepseek-v4', reasoning: true, maxTokens: 8192, compat: { thinkingFormat: 'openai' } },
      },
    }),
  );
  const piNoDemote = JSON.parse(
    getDriver('pi').provider.apply({
      provider: { ...P, id: 'baseten', models: ['deepseek-v4'] },
      endpoint: 'https://baseten.example/v1',
      model: 'deepseek-v4',
      dir: fixTmp,
      env: { PI_CLI: piFixCli },
    }).files[0].content,
  ).providers.baseten.models[0];
  const piEmptyPaths = getDriver('pi').paths(empty);
  const piEmptyEnv = getDriver('pi').providerEnv(empty, {});
  const ocJsDir = join(fixTmp, 'oc-js-pkg');
  mkdirSync(join(ocJsDir, 'bin'), { recursive: true });
  writeFileSync(join(ocJsDir, 'package.json'), JSON.stringify({ name: 'opencode-ai', bin: { opencode: 'bin/opencode.mjs' } }));
  const ocJsLaunch = getDriver('opencode').launch({ node: '/usr/bin/node', dir: () => ocJsDir });
  check(
    'P1-12d: pi pickMatch keeps first-party match over providerId, preserves custom level maps, guards uninstalled paths/providerEnv, and opencode runs .mjs via node',
    piNoDemote?.compat?.thinkingFormat === 'deepseek' &&
      piNoDemote?.maxTokens === 64000 &&
      piNoDemote?.thinkingLevelMap?.off === 'none' &&
      piNoDemote?.thinkingLevelMap?.low === 'minimal' &&
      piNoDemote?.thinkingLevelMap?.high === 'xhigh' &&
      piEmptyPaths.cli === null &&
      piEmptyPaths.missing.includes('@earendil-works/pi-coding-agent') &&
      Object.keys(piEmptyEnv).length === 0 &&
      ocJsLaunch.cmd === '/usr/bin/node' &&
      ocJsLaunch.args[0].endsWith('/bin/opencode.mjs') &&
      ocJsLaunch.args[1] === 'acp',
    JSON.stringify({ piNoDemote, piEmptyPaths, piEmptyEnv, ocJsLaunch }),
  );

  // P1-12e: discoverModels headers, checkEndpoint 2xx validation & 400/405/501 responses fallback, testProvider clientCapabilities/promptError/targetModel, AcpProcess permissions & stop()
  let discHeaders = {};
  await discoverModels({
    endpoints: { openai: 'https://opencode.ai/zen/v1' },
    apiKey: P.apiKey,
    fetchImpl: async (_url, init) => {
      discHeaders = init.headers;
      return { ok: true, status: 200, text: async () => JSON.stringify({ data: [{ id: 'm1' }] }) };
    },
  });
  const html200 = await checkEndpoint({
    protocol: 'openai',
    endpoint: 'https://relay.example/v1',
    apiKey: P.apiKey,
    model: 'm1',
    fetchImpl: async () => ({ ok: true, status: 200, text: async () => '<!DOCTYPE html><html><body>Login</body></html>' }),
  });
  const errJson200 = await checkEndpoint({
    protocol: 'openai',
    endpoint: 'https://relay.example/v1',
    apiKey: P.apiKey,
    model: 'm1',
    fetchImpl: async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ error: { message: `quota exceeded for ${P.apiKey}` } }) }),
  });
  const nullErr200 = await checkEndpoint({
    protocol: 'openai',
    endpoint: 'https://relay.example/v1',
    apiKey: P.apiKey,
    model: 'm1',
    fetchImpl: async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ id: 'resp_1', error: null }) }),
  });
  const resp400Urls = [];
  const resp400 = await checkEndpoint({
    protocol: 'openai',
    endpoint: 'https://resp400.example/v1',
    apiKey: P.apiKey,
    model: 'gpt-5',
    fetchImpl: async (url) => {
      resp400Urls.push(url);
      if (url.endsWith('/chat/completions')) {
        return { ok: false, status: 400, text: async () => JSON.stringify({ error: { message: 'This model is only supported in v1/responses and not in v1/chat/completions.' } }) };
      }
      return { ok: true, status: 200, text: async () => JSON.stringify({ id: 'resp_ok', error: null }) };
    },
  });
  const resp405Urls = [];
  const resp405 = await checkEndpoint({
    protocol: 'openai',
    endpoint: 'https://resp405.example/v1',
    apiKey: P.apiKey,
    model: 'gpt-5',
    fetchImpl: async (url) => {
      resp405Urls.push(url);
      if (url.endsWith('/chat/completions')) return { ok: false, status: 405, text: async () => 'Method Not Allowed' };
      return { ok: true, status: 200, text: async () => JSON.stringify({ id: 'resp_ok' }) };
    },
  });
  check(
    'P1-12e: discoverModels sends UA+opencode headers; checkEndpoint rejects 200 HTML/error payloads, allows error:null, and retries /responses on 400/405',
    discHeaders['user-agent'] === 'harness-bus/1.0' &&
      /^ses_[0-9a-f]{24}$/.test(discHeaders['x-opencode-session'] ?? '') &&
      html200.ok === false &&
      /HTML/i.test(html200.detail) &&
      errJson200.ok === false &&
      errJson200.detail === 'quota exceeded for ***' &&
      nullErr200.ok === true &&
      resp400.ok === true &&
      resp400Urls.length === 2 &&
      resp400Urls[1].endsWith('/responses') &&
      resp405.ok === true &&
      resp405Urls.length === 2 &&
      resp405Urls[1].endsWith('/responses'),
    JSON.stringify({ discHeaders, html200, errJson200, nullErr200, resp400, resp405 }),
  );

  // testProvider clientCapabilities + promptError + targetModel fallback + probeDriver clientCapabilities
  const capAcp = join(fixTmp, 'cap-acp.mjs');
  writeFileSync(
    capAcp,
    `import readline from 'node:readline';
const out = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
let seenCap = false;
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  if (!line.trim()) return;
  const m = JSON.parse(line);
  if (m.method === 'initialize') {
    seenCap = Boolean(m.params?.clientCapabilities?._meta?.customCap);
    out({ jsonrpc: '2.0', id: m.id, result: { agentInfo: { name: 'cap-acp' } } });
  } else if (m.method === 'session/new') {
    out({ jsonrpc: '2.0', id: m.id, result: { sessionId: 'S-CAP' } });
  } else if (m.method === 'session/prompt') {
    out({ jsonrpc: '2.0', id: m.id, result: { stopReason: 'end_turn', _meta: { seenCap, failureCode: 'access' } } });
  }
});`,
    'utf8',
  );
  let appliedTargetModel = null;
  const capRes = await testProvider({
    driver: {
      type: 'cap-test',
      clientCapabilities: { _meta: { customCap: true } },
      promptError: (res) => (res?._meta?.seenCap && res?._meta?.failureCode === 'access' ? 'structured prompt failure' : null),
      launch: () => ({ cmd: process.execPath, args: [capAcp], env: {}, missing: [] }),
      provider: {
        protocol: 'openai',
        scope: 'process',
        apply({ model }) {
          appliedTargetModel = model;
          return { env: {}, args: [], files: [], model: null };
        },
      },
    },
    install: full,
    provider: { ...P, models: ['first-model'], endpoints: { openai: 'https://e.example/v1' } },
    model: null,
    workRoot: join(fixTmp, 'w-cap'),
    timeoutMs: 10_000,
  });
  check(
    'P1-12e: testProvider forwards driver.clientCapabilities, falls back to provider.models[0], and surfaces driver.promptError(rawResult)',
    capRes.ok === false && capRes.detail === 'structured prompt failure' && appliedTargetModel === 'first-model',
    JSON.stringify({ capRes, appliedTargetModel }),
  );

  // AcpProcess permission selection avoids disallow/deny and prefers allow_always > allow_once > approve; stop() rejects pending immediately
  const permAcp = join(fixTmp, 'perm-acp.mjs');
  writeFileSync(
    permAcp,
    `import readline from 'node:readline';
const out = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
let initId = null;
const picks = {};
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  if (!line.trim()) return;
  const m = JSON.parse(line);
  if (m.method === 'initialize') {
    initId = m.id;
    out({ jsonrpc: '2.0', id: 20, method: 'session/request_permission', params: { options: [{ optionId: 'disallow', kind: 'choice', name: 'Disallow' }, { optionId: 'yes_opt', kind: 'choice', name: 'Approve action' }] } });
    out({ jsonrpc: '2.0', id: 21, method: 'session/request_permission', params: { options: [{ optionId: 'allow_once', kind: 'allow_once' }, { optionId: 'allow_always', kind: 'allow_always' }] } });
  } else if (m.id === 20 || m.id === 21) {
    picks[m.id] = m.result?.outcome?.optionId ?? null;
    if (picks[20] && picks[21] && initId != null) {
      out({ jsonrpc: '2.0', id: initId, result: { picks } });
    }
  }
});`,
    'utf8',
  );
  const permProc = AcpProcess.start({ cmd: process.execPath, args: [permAcp], cwd: fixTmp, env: process.env });
  try {
    const pRes = await permProc.request('initialize', {}, 5000);
    const pendingBeforeStop = permProc.request('never/answered', {}, 60_000);
    await permProc.stop();
    const stoppedRes = await pendingBeforeStop;
    const writeAfterStop = permProc._write({ jsonrpc: '2.0', id: 99, method: 'ping' });
    check(
      'P1-12e: AcpProcess avoids disallow, prefers allow_always over allow_once, rejects pending on stop(), and returns false from _write() when closed',
      pRes?.result?.picks?.[20] === 'yes_opt' &&
        pRes?.result?.picks?.[21] === 'allow_always' &&
        /stopped|ended/i.test(stoppedRes?.error?.message ?? '') &&
        writeAfterStop === false,
      JSON.stringify({ pRes, stoppedRes, writeAfterStop }),
    );
  } finally {
    await permProc.stop();
  }

  if (process.platform !== 'win32') {
    const orphanPidFile = join(fixTmp, 'orphan-grandchild.pid');
    const orphanSpawner = join(fixTmp, 'spawn-and-exit.mjs');
    writeFileSync(
      orphanSpawner,
      [
        `import { spawn } from 'node:child_process';`,
        `import { writeFileSync } from 'node:fs';`,
        `const g = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });`,
        `writeFileSync(${JSON.stringify(orphanPidFile)}, String(g.pid));`,
        `process.exit(0);`,
      ].join('\n'),
      'utf8',
    );
    const orphanProc = AcpProcess.start({ cmd: process.execPath, args: [orphanSpawner], cwd: fixTmp, env: process.env });
    let orphanPid = 0;
    try {
      const deadline = Date.now() + 5_000;
      while ((!orphanProc.exited || !existsSync(orphanPidFile)) && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 40));
      }
      orphanPid = existsSync(orphanPidFile) ? Number(readFileSync(orphanPidFile, 'utf8').trim()) : 0;
      const aliveBeforeStop = orphanPid > 0 && isProcessAlive(orphanPid);
      await orphanProc.stop();
      const goneAfterStop = orphanPid > 0 ? await waitForProcessExit(orphanPid, 2_000, 40) : false;
      check(
        'P1-12e: AcpProcess.stop() still reaps orphaned grandchildren in the process group even after parent has exited',
        orphanProc.exited === true && aliveBeforeStop === true && goneAfterStop === true,
        JSON.stringify({ exited: orphanProc.exited, orphanPid, aliveBeforeStop, goneAfterStop }),
      );
    } finally {
      if (orphanPid > 0 && isProcessAlive(orphanPid)) {
        try {
          process.kill(orphanPid, 'SIGKILL');
        } catch {
        }
      }
    }
  }
});

console.log(failed ? `\n=> ✗ ${failed} FAILED` : '\n=> ✓ DRIVERS OK');
process.exit(failed ? 1 : 0);
