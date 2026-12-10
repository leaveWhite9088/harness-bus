import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AcpProcess, applyProvider, binaryEnvKey, checkEndpoint, cliCatalog, defaultBinDirs, describeDriverInstall, discoverModels, driverTypes, drivers, findBinary, findBinaryInDirs, getDriver, spawnCommandSpec, testProvider, wantedBinaries, wantedPackages } from '../index.mjs';
import { isProcessAlive, waitForProcessExit } from '../shared/index.mjs';

let failed = 0;
const check = (name, ok, extra = '') => {
  console.log(`  ${ok ? '✓' : '✗'} ${name}${ok || !extra ? '' : `  (${extra})`}`);
  if (!ok) failed++;
};
async function withTmp(prefix, fn) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  try { return await fn(dir); }
  finally { try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 60 }); } catch {} }
}
async function withEnv(patch, fn) {
  const prev = {};
  for (const [k, v] of Object.entries(patch)) {
    prev[k] = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try { return await fn(); }
  finally {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}
function makePiCatalog(root, dataFiles) {
  const scopeDir = join(root, 'node_modules', '@earendil-works');
  const cliFile = join(scopeDir, 'pi-coding-agent', 'dist', 'bundle', 'cli.js');
  const dataDir = join(scopeDir, 'pi-ai', 'dist', 'providers', 'data');
  mkdirSync(dirname(cliFile), { recursive: true });
  mkdirSync(dataDir, { recursive: true });
  writeFileSync(cliFile, '// fake');
  for (const [name, obj] of Object.entries(dataFiles)) writeFileSync(join(dataDir, name), JSON.stringify(obj));
  return cliFile;
}

console.log('\n=== drivers ===\n');

const full = { node: 'N:/node.exe', dir: (n) => `P:/modules/${n}`, version: () => '1.0.0', bin: (n) => `B:/bin/${n}.exe`, binVersion: () => '1.0.0' };
const empty = { node: 'N:/node.exe', dir: () => null, version: () => null, bin: () => null, binVersion: () => null };
const ctx = { piAdapterPath: 'A:/agentd/pi-adapter/acp-adapter.mjs' };

check('the eleven CLIs have a driver', driverTypes.join() === 'mcode,dsh,opencode,claude,codex,pi,kimi,agy,qoder,grok,stepcode', driverTypes.join());

for (const d of Object.values(drivers)) {
  const deps = [...d.packages, ...(d.binaries ?? [])];
  const ok =
    typeof d.label === 'string' && typeof d.description === 'string' && typeof d.authHint === 'string' && d.authHint.length > 0 &&
    Array.isArray(d.packages) && (d.binaries === undefined || Array.isArray(d.binaries)) && deps.length > 0 &&
    deps.every((p) => p.name && /^\d+\.\d+\.\d+/.test(p.version)) && d.verified?.on && d.verified?.note &&
    d.capabilities && 'compact' in d.capabilities && d.capabilities.rules && !('mcp' in d.capabilities) &&
    typeof d.launch === 'function' && typeof d.rules === 'function';
  check(`${d.type}: follows the contract`, Boolean(ok));
  const l = d.launch(full, ctx);
  check(`${d.type}: launch gives cmd, args and env, and nothing is missing when everything is installed`, Boolean(l.cmd) && Array.isArray(l.args) && typeof l.env === 'object' && l.missing.length === 0);
  const m = d.launch(empty, ctx);
  check(`${d.type}: launch does not throw when nothing is installed, and names what is missing`, m.missing.length >= 1 && m.missing.every((n) => deps.some((p) => p.name === n)));
  const r = d.rules({ text: 'RULES', file: 'R:/rules.md', env: {} });
  check(`${d.type}: rules() returns args, env, meta and prefix`, Array.isArray(r.args) && typeof r.env === 'object' && 'meta' in r && typeof r.prefix === 'boolean');
  const nofile = d.rules({ text: 'RULES', file: null, env: {} });
  check(`${d.type}: a rules file that could not be written falls back to the prompt or the text itself`, nofile.prefix === true || nofile.meta != null);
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
check('grok: its own binary, agent --always-approve --no-leader stdio without suppressing user MCPs', L('grok').cmd === 'B:/bin/grok.exe' && L('grok').args.join(' ') === 'agent --always-approve --no-leader stdio' && L('grok').env.GROK_DISABLE_AUTOUPDATER === '1' && L('grok').env.GROK_TELEMETRY_ENABLED === '0' && !('GROK_CLAUDE_MCPS_ENABLED' in L('grok').env) && !('GROK_CURSOR_MCPS_ENABLED' in L('grok').env));
{
  const sl = L('stepcode');
  const sArgs = JSON.parse(sl.env.PI_RPC_ARGS || '[]');
  check(
    'stepcode: runs through pi-adapter targeting step binary with live events, full-access auto-approval and telemetry disabled',
    sl.cmd === 'N:/node.exe' && /agentd[\\/]pi-adapter[\\/]acp-adapter\.mjs$/.test(sl.args[0]) && sl.env.PI_RPC_BIN === 'B:/bin/step.exe' &&
      sl.env.PI_ADAPTER_NAME === 'stepcode' && sl.env.PI_RPC_AUTO_APPROVE_UI === '1' && sl.env.STEP_PERMISSION_PRESET === 'full-access' &&
      sl.env.STEPCODE_DISABLE_TELEMETRY === '1' && sl.env.STEPCODE_DISABLE_UPDATE_CHECK === '1' &&
      ['--include-live-events', '--approval-mode', '--non-interactive-approval', '--no-approve', '--no-update-check'].every((f) => sArgs.includes(f)) &&
      !sArgs.includes('--approve'),
  );
}

const R = (t, env = {}) => getDriver(t).rules({ text: 'RULES', file: 'R:/rules.md', env });
check('mcode & qoder: a flag with the file', R('mcode').args.join() === '--append-system-prompt-file,R:/rules.md' && R('qoder').args.join() === '--append-system-prompt-file,R:/rules.md');
check('pi: an environment variable with the file', R('pi').env.AGENTD_APPEND_SYSTEM_PROMPT_FILE === 'R:/rules.md');
check('claude/codex/agy: _meta systemPrompt/customInstructions', R('claude').meta.systemPrompt.append === 'RULES' && R('codex').meta.jetbrains.air.customInstructions === 'RULES' && R('agy').meta.antigravity.systemPrompt.append === 'RULES');
const ocMergedRules = JSON.parse(R('opencode', { OPENCODE_CONFIG_CONTENT: '{"model":"x","instructions":["a.md"]}' }).env.OPENCODE_CONFIG_CONTENT);
check('opencode: OPENCODE_CONFIG_CONTENT.instructions appends while keeping existing config', JSON.parse(R('opencode').env.OPENCODE_CONFIG_CONTENT).instructions.join() === 'R:/rules.md' && ocMergedRules.model === 'x' && ocMergedRules.instructions.join() === 'a.md,R:/rules.md');
check('dsh/kimi/grok/stepcode: prefix rules into first prompt', ['dsh', 'kimi', 'grok', 'stepcode'].every((t) => R(t).prefix === true && R(t).args.length === 0));

check('compaction: every CLI but dsh has /compact', driverTypes.every((t) => (getDriver(t).capabilities.compact === '/compact') === (t !== 'dsh')));
check('no driver exposes legacy disk session listing hooks', driverTypes.every((t) => !('sessionsOnDisk' in getDriver(t).capabilities) && typeof getDriver(t).diskSessions === 'undefined'));
check('pi & stepcode: instanceEnv pins session folders and spawnEnv sets AGENTD_BASE_CWD cleanly',
  getDriver('pi').instanceEnv({ id: 'p~x', sessionsDir: 'C:/c/p/pi-sessions/x' }).PI_SESSION_DIR === 'C:/c/p/pi-sessions/x' &&
  getDriver('stepcode').instanceEnv({ id: 'p~s', sessionsDir: 'C:/c/p/stepcode-sessions/s' }).PI_SESSION_DIR === 'C:/c/p/stepcode-sessions/s' &&
  getDriver('stepcode').instanceEnv({ id: 'p~s', sessionsDir: 'C:/c/p/stepcode-sessions/s' }).STEP_CODING_AGENT_SESSION_DIR === 'C:/c/p/stepcode-sessions/s' &&
  getDriver('stepcode').spawnEnv({ cwd: 'W:/w' }).AGENTD_BASE_CWD === 'W:/w' &&
  getDriver('pi').spawnEnv({ cwd: 'W:/w' }).AGENTD_BASE_CWD === 'W:/w' &&
  !('AGENTD_MCP_SERVERS' in getDriver('pi').spawnEnv({ cwd: 'W:/w' })) &&
  !('AGENTD_BASE_CWD' in getDriver('pi').spawnEnv({ cwd: null })) &&
  typeof getDriver('pi').mcpServers === 'undefined',
);

// Providers
const P = { id: 'mm', apiKey: 'sk-test-0123456789', models: ['m1', 'm2'] };
const withProvider = driverTypes.filter((t) => getDriver(t).provider);
check('providers: every CLI except agy and qoder takes a custom provider', withProvider.join() === 'mcode,dsh,opencode,claude,codex,pi,kimi,grok,stepcode' && !getDriver('agy').provider && !getDriver('qoder').provider);
check('providers: applyProvider skips agy and qoder', ['agy', 'qoder'].every((t) => {
  const r = applyProvider({ driver: getDriver(t), provider: { ...P, endpoints: { openai: 'https://e.example/x' } }, model: 'm1', dir: 'C:/cfg', env: {} });
  return r.ok === false && /no way/.test(r.skipped ?? '');
}));
const applied = Object.fromEntries(withProvider.map((t) => [t, getDriver(t).provider.apply({ provider: P, endpoint: 'https://e.example/x', model: 'm1', dir: 'C:/cfg', env: {} })]));
check('providers: every provider-capable CLI declares protocol and process-only scope without global hooks', withProvider.every((t) => ['anthropic', 'openai'].includes(getDriver(t).provider.protocol) && getDriver(t).provider.scope === 'process' && !applied[t].global));
check('providers: only claude and mcode speak the Anthropic protocol', withProvider.every((t) => (getDriver(t).provider.protocol === 'anthropic') === (t === 'claude' || t === 'mcode')));
check('providers: apply gives env/args/files with key only in env, never in written files', withProvider.every((t) => applied[t].env && Array.isArray(applied[t].args) && Array.isArray(applied[t].files) && Object.values(applied[t].env).some((v) => String(v).includes(P.apiKey)) && applied[t].files.every((f) => !f.content.includes(P.apiKey))));

check('providers: claude points every model alias at the model', applied.claude.env.ANTHROPIC_BASE_URL === 'https://e.example/x' && applied.claude.env.ANTHROPIC_DEFAULT_OPUS_MODEL === 'm1');
check('providers: codex names provider, Responses wire_api, and forwards model_context_window',
  JSON.parse(applied.codex.env.CODEX_CONFIG).model_providers.mm.wire_api === 'responses' && applied.codex.env.MODEL_PROVIDER === 'mm' &&
  JSON.parse(getDriver('codex').provider.apply({ provider: { ...P, contexts: { m1: 1_000_000 } }, endpoint: 'https://e.example/x', model: 'm1' }).env.CODEX_CONFIG).model_context_window === 1_000_000,
);
const oc = JSON.parse(getDriver('opencode').provider.apply({ provider: P, endpoint: 'https://e.example/x', model: 'm1', dir: 'C:/cfg', env: { OPENCODE_CONFIG_CONTENT: JSON.stringify({ instructions: ['rules.md'] }) } }).env.OPENCODE_CONFIG_CONTENT);
check('providers: opencode keeps existing instructions and configures provider models', oc.instructions[0] === 'rules.md' && oc.model === 'mm/m1' && oc.provider.mm.options.baseURL === 'https://e.example/x' && Object.keys(oc.provider.mm.models).join() === 'm1,m2');
check('providers: dsh gets a patch file and selects the model through its option value', applied.dsh.args.join(' ') === '--patch C:/cfg/dsh-patch.yml' && applied.dsh.files[0].name === 'dsh-patch.yml' && applied.dsh.model === '["mm","m1"]');
check('providers: pi gets a folder of its own, the key only by name', applied.pi.env.PI_CODING_AGENT_DIR === 'C:/cfg' && JSON.parse(applied.pi.files[0].content).providers.mm.apiKey === '$SCAFFOLD_PROVIDER_KEY');
check('providers: kimi gets a home with config.toml, env key, and injects opencode.ai header only when needed',
  applied.kimi.env.KIMI_CODE_HOME === 'C:/cfg' && applied.kimi.files[0].name === 'config.toml' && applied.kimi.files[0].content.includes('api_key_env = "SCAFFOLD_PROVIDER_KEY"') &&
  !applied.kimi.files[0].content.includes('enabled = false') && !applied.kimi.files[0].content.includes('custom_headers') && applied.kimi.model === 'm1' &&
  /custom_headers = \{ "x-opencode-session" = "ses_[0-9a-f]{24}" \}/.test(getDriver('kimi').provider.apply({ provider: P, endpoint: 'https://opencode.ai/inference/go/openai/v1', model: 'm1', dir: 'C:/cfg/kimi-1', env: {} }).files[0].content),
);

await withTmp('fake-kimi-home-', (fakeKimiHome) => {
  const wireDir = join(fakeKimiHome, 'sessions', 'wd_demo', 'sess_1', 'agents', 'main');
  mkdirSync(wireDir, { recursive: true });
  writeFileSync(join(wireDir, 'wire.jsonl'), [
    JSON.stringify({ type: 'token_counting.measured', agentId: 'main', tokens: 48671, time: 4600 }),
    JSON.stringify({ type: 'compaction.completed', agentId: 'main', time: 4700 }),
    JSON.stringify({ type: 'token_counting.turn_recorded', agentId: 'main', turnId: 0, tokens: 19420, time: 4800 }),
    JSON.stringify({ type: 'turn.ended', turnId: 0, reason: 'failed', error: { code: 'provider.api_error', message: `bad request with ${P.apiKey}` }, time: 5000 }),
  ].join('\n') + '\n');
  writeFileSync(join(fakeKimiHome, 'config.toml'), 'max_context_size = 512000\n');
  const kimiErr = getDriver('kimi').turnError({ sessionId: 'sess_1', env: { KIMI_CODE_HOME: fakeKimiHome, SCAFFOLD_PROVIDER_KEY: P.apiKey }, sinceMs: 4500 });
  const kimiUsage = getDriver('kimi').sessionUsage({ sessionId: 'sess_1', env: { KIMI_CODE_HOME: fakeKimiHome } });
  check('kimi: turnError surfaces failed wire.jsonl turn, scrubs secret, and honors sinceMs', kimiErr === 'bad request with ***' && getDriver('kimi').turnError({ sessionId: 'sess_1', env: { KIMI_CODE_HOME: fakeKimiHome }, sinceMs: 9000 }) === null);
  check('kimi: sessionUsage reads latest token count, compactions and max_context_size from wire.jsonl', kimiUsage?.used === 19420 && kimiUsage?.size === 512000 && kimiUsage?.compactions === 1);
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
  const known = piEntries(['known-1'], true)[0];
  const glmFallback = piEntries(['glm-5.3-custom'], false)[0];
  const dsFallback = piEntries(['deepseek-v4.2-custom'], false)[0];
  check('providers: pi defaults unknown models, preserves catalog levels/maxTokens/compat, infers GLM/DeepSeek compat, and keeps non-reasoning models',
    dflt.reasoning === true && JSON.stringify(dflt.thinkingLevelMap) === JSON.stringify({ minimal: null, max: 'max' }) &&
    piEntries(['m1'], false)[0].reasoning === true &&
    JSON.stringify(known.thinkingLevelMap) === JSON.stringify({ minimal: null, medium: null, xhigh: null, max: 'max' }) && known.maxTokens === 65536 && known.compat?.thinkingFormat === 'zai' && known.compat?.zaiToolStream === true &&
    glmFallback.compat?.thinkingFormat === 'zai' && glmFallback.compat?.supportsReasoningEffort === true &&
    dsFallback.compat?.thinkingFormat === 'deepseek' && dsFallback.compat?.requiresReasoningContentOnAssistantMessages === true &&
    piEntries(['Plain'], true)[0].reasoning === false,
  );
});

{
  const piAdhoc = getDriver('pi').provider.apply({ provider: P, endpoint: 'https://e.example/x', model: 'adhoc-m3', dir: 'C:/cfg', env: {} });
  const piIds = JSON.parse(piAdhoc.files[0].content).providers.mm.models.map((m) => m.id);
  const kimiAdhoc = getDriver('kimi').provider.apply({ provider: P, endpoint: 'https://e.example/x', model: 'adhoc-m3', dir: 'C:/cfg', env: {} });
  const dshAdhoc = getDriver('dsh').provider.apply({ provider: P, endpoint: 'https://e.example/x', model: 'adhoc-m3', dir: 'C:/cfg', env: {} });
  const ocAdhoc = JSON.parse(getDriver('opencode').provider.apply({ provider: { ...P, contexts: { m1: 32000, 'adhoc-m3': 512000 } }, endpoint: 'https://e.example/x', model: 'adhoc-m3', dir: 'C:/cfg', env: {} }).env.OPENCODE_CONFIG_CONTENT);
  check('providers: pi/kimi/dsh/opencode union ad-hoc models and opencode clamps output limit for small contexts',
    piAdhoc.model === 'mm/adhoc-m3' && piIds.includes('m1') && piIds.includes('adhoc-m3') &&
    kimiAdhoc.model === 'adhoc-m3' && kimiAdhoc.files[0].content.includes('[models."adhoc-m3"]') && kimiAdhoc.files[0].content.includes('[models."m1"]') &&
    dshAdhoc.files[0].content.includes('id: "adhoc-m3"') &&
    ocAdhoc.provider.mm.models['adhoc-m3']?.limit?.output === 65536 && ocAdhoc.provider.mm.models.m1?.limit?.context === 32000 && ocAdhoc.provider.mm.models.m1?.limit?.output === 16000,
  );
}

// mcode, grok, stepcode provider.apply details
{
  const mcodeAnthYaml = applied.mcode.files[0]?.content ?? '';
  check('providers: mcode uses process-isolated MINIMAX_DATA_DIR config.yaml with env key expansion and no speclock- prefix',
    applied.mcode.env.MINIMAX_DATA_DIR === 'C:/cfg' && applied.mcode.env.SCAFFOLD_PROVIDER_KEY === P.apiKey && applied.mcode.args.length === 0 &&
    applied.mcode.model === 'm:custom_provider%3Amm:m1:v:thinking' && applied.mcode.files.length === 1 && applied.mcode.files[0].name === 'config.yaml' &&
    ['defaultModel: "custom_provider:mm/m1"', 'custom_provider:\n  "mm":', 'api: anthropic-messages', 'baseURL: "https://e.example/x"', 'apiKey: "${SCAFFOLD_PROVIDER_KEY}"', 'context: 262144', 'output: 65536', 'reasoning: true', 'mode: switchable'].every((s) => mcodeAnthYaml.includes(s)) &&
    !mcodeAnthYaml.includes(P.apiKey) && !mcodeAnthYaml.includes('speclock-') && !mcodeAnthYaml.includes('compat:'),
  );
  const mcodeOpenai = getDriver('mcode').provider.apply({ provider: { ...P, models: ['deepseek-v4', 'glm-5', 'qwen3:32b'], contexts: { 'deepseek-v4': 300000, 'glm-5': 32000, 'qwen3:32b': 64000 } }, endpoint: 'https://e.example/v1/', model: 'qwen3:32b', dir: 'C:/cfg/mcode-oai', protocol: 'openai' });
  const mcodeOaiYaml = mcodeOpenai.files[0]?.content ?? '';
  check('providers: mcode openai-completions sets compat for deepseek/zai, clamps output for small contexts, and encodes colon models',
    mcodeOpenai.env.MINIMAX_DATA_DIR === 'C:/cfg/mcode-oai' && mcodeOpenai.model === 'm:custom_provider%3Amm:qwen3%3A32b:v:thinking' &&
    ['defaultModel: "custom_provider:mm/qwen3:32b"', 'api: openai-completions', 'baseURL: "https://e.example/v1"', 'supportsDeveloperRole: false', 'maxTokensField: max_tokens', 'thinkingFormat: deepseek', 'requiresReasoningContentOnAssistantMessages: true', 'thinkingFormat: zai', 'supportsReasoningEffort: true', 'context: 300000\n          output: 65536', 'context: 32000\n          output: 16000', 'context: 64000\n          output: 32000'].every((s) => mcodeOaiYaml.includes(s)) && !mcodeOaiYaml.includes(P.apiKey),
  );

  const grokToml = applied.grok.files[0].content;
  const grokOc = getDriver('grok').provider.apply({ provider: P, endpoint: 'https://opencode.ai/inference/go/openai/v1', model: 'm1', dir: 'C:/cfg/g1', env: {} });
  const grokAnth = getDriver('grok').provider.apply({ provider: P, endpoint: 'https://e.example/anthropic', model: 'm1', dir: 'C:/cfg/g2', protocol: 'anthropic' });
  check('providers: grok writes GROK_HOME config.toml, injects opencode.ai headers, and supports anthropic messages backend',
    applied.grok.env.GROK_HOME === 'C:/cfg' && applied.grok.env.GROK_DEFAULT_MODEL === 'm1' && applied.grok.args.length === 0 && applied.grok.model === 'm1' &&
    grokToml.includes('env_key = "SCAFFOLD_PROVIDER_KEY"') && grokToml.includes('api_backend = "chat_completions"') && !grokToml.includes('extra_headers') &&
    /extra_headers = \{ "x-opencode-session" = "ses_[0-9a-f]{24}" \}/.test(grokOc.files[0].content) &&
    grokAnth.files[0].content.includes('api_backend = "messages"') && grokAnth.files[0].content.includes('base_url = "https://e.example/anthropic/v1"'),
  );

  const scModels = JSON.parse(applied.stepcode.files.find((f) => f.name === 'models.json')?.content ?? '{}');
  const scToml = applied.stepcode.files.find((f) => f.name === 'config.toml')?.content ?? '';
  const scAuth = applied.stepcode.files.find((f) => f.name === 'auth.json')?.content ?? '';
  check('providers: stepcode isolates STEP_CODING_AGENT_DIR under <dir>/agent, writes models.json/config.toml/auth.json in <dir>, and never leaks plaintext key',
    applied.stepcode.env.STEP_CODING_AGENT_DIR === 'C:/cfg/agent' && applied.stepcode.env.STEPCODE_LEGACY_AUTH_PATH === 'C:/cfg/auth.json' &&
    applied.stepcode.env.SCAFFOLD_PROVIDER_KEY === P.apiKey && applied.stepcode.env.STEP_PROVIDER === 'mm' && applied.stepcode.env.STEP_MODEL === 'mm/m1' && applied.stepcode.model === 'mm/m1' &&
    scModels.providers?.mm?.api === 'openai-completions' && scModels.providers?.mm?.apiKey === '$SCAFFOLD_PROVIDER_KEY' &&
    scToml.includes('defaultProvider = "mm"') && scToml.includes('fullAccessAcknowledged = true') && scAuth.trim() === '{}' &&
    !applied.stepcode.files.some((f) => f.content.includes(P.apiKey)),
  );
  const scCompatJson = JSON.parse(getDriver('stepcode').provider.apply({ provider: { ...P, models: ['deepseek-v4', 'glm-5', 'qwen3-coder'], contexts: { 'glm-5': 32000 } }, endpoint: 'https://opencode.ai/inference/go/openai/v1', model: 'glm-5', dir: 'C:/cfg/sc-oai', protocol: 'openai' }).files.find((f) => f.name === 'models.json').content);
  const scAnthJson = JSON.parse(getDriver('stepcode').provider.apply({ provider: P, endpoint: 'https://e.example/anthropic/v1', model: 'claude-sonnet', dir: 'C:/cfg/sc-anth', protocol: 'anthropic' }).files.find((f) => f.name === 'models.json').content);
  check('providers: stepcode preserves deepseek/zai/qwen compat, opencode.ai headers, and anthropic-messages /v1 normalization',
    scCompatJson.providers.mm.models.find((m) => m.id === 'deepseek-v4')?.compat?.thinkingFormat === 'deepseek' &&
    scCompatJson.providers.mm.models.find((m) => m.id === 'deepseek-v4')?.compat?.requiresReasoningContentOnAssistantMessages === true &&
    scCompatJson.providers.mm.models.find((m) => m.id === 'glm-5')?.compat?.thinkingFormat === 'zai' &&
    scCompatJson.providers.mm.models.find((m) => m.id === 'glm-5')?.maxTokens === 16000 &&
    scCompatJson.providers.mm.models.find((m) => m.id === 'qwen3-coder')?.compat?.thinkingFormat === 'qwen' &&
    /^ses_[0-9a-f]{24}$/.test(scCompatJson.providers.mm.headers?.['x-opencode-session'] ?? '') &&
    scAnthJson.providers.mm.api === 'anthropic-messages' && scAnthJson.providers.mm.baseUrl === 'https://e.example/anthropic' && !scAnthJson.providers.mm.models[0].compat,
  );
}

// Headless sandbox/permission defaults (dsh & codex)
await withEnv({ DSH_PERMISSION_MODE: undefined }, () => {
  check('dsh: launch defaults DSH_PERMISSION_MODE to danger-full-access', getDriver('dsh').launch(full).env.DSH_PERMISSION_MODE === 'danger-full-access');
});
await withEnv({ DSH_PERMISSION_MODE: 'workspace-write' }, () => {
  check('dsh: launch respects explicit DSH_PERMISSION_MODE override', getDriver('dsh').launch(full).env.DSH_PERMISSION_MODE === 'workspace-write');
});

await withEnv({ INITIAL_AGENT_MODE: undefined, PLAYWRIGHT_BROWSERS_PATH: 'C:/pw-browsers' }, () => {
  const codexLaunch = getDriver('codex').launch(full);
  const codexCfg = JSON.parse(codexLaunch.env.CODEX_CONFIG);
  const codexSpawnCfg = JSON.parse(getDriver('codex').spawnEnv({ model: 'gpt-6.2-astra' }).CODEX_CONFIG);
  const codexProvCfg = JSON.parse(getDriver('codex').provider.apply({ provider: P, endpoint: 'https://e.example/x', model: 'm1', env: codexLaunch.env }).env.CODEX_CONFIG);
  check('codex: launch/spawnEnv/provider preserve headless full-access & Playwright dual-channel passthrough',
    codexLaunch.env.INITIAL_AGENT_MODE === 'agent-full-access' && codexCfg.sandbox_mode === 'danger-full-access' && codexCfg.approval_policy === 'never' && codexCfg.approvals_reviewer === 'user' &&
    codexLaunch.env.PLAYWRIGHT_BROWSERS_PATH === 'C:/pw-browsers' && codexCfg['shell_environment_policy.set.PLAYWRIGHT_BROWSERS_PATH'] === 'C:/pw-browsers' &&
    codexSpawnCfg.model === 'gpt-6.2-astra' && codexSpawnCfg.sandbox_mode === 'danger-full-access' && codexSpawnCfg['shell_environment_policy.set.PLAYWRIGHT_BROWSERS_PATH'] === 'C:/pw-browsers' &&
    Object.keys(getDriver('codex').spawnEnv({})).length === 0 &&
    codexProvCfg.sandbox_mode === 'danger-full-access' && codexProvCfg.approval_policy === 'never' && codexProvCfg['shell_environment_policy.set.PLAYWRIGHT_BROWSERS_PATH'] === 'C:/pw-browsers' && codexProvCfg.model_providers.mm.wire_api === 'responses',
  );
});
await withEnv({ INITIAL_AGENT_MODE: 'workspace-write', CODEX_CONFIG: undefined }, () => {
  const codexRestricted = getDriver('codex').launch(full);
  check('codex: launch respects explicit INITIAL_AGENT_MODE override', codexRestricted.env.INITIAL_AGENT_MODE === 'workspace-write' && JSON.parse(codexRestricted.env.CODEX_CONFIG || '{}').sandbox_mode === undefined);
});
await withEnv({ INITIAL_AGENT_MODE: undefined, CODEX_CONFIG: JSON.stringify({ custom_flag: 'keep-me', sandbox_mode: 'read-only' }) }, () => {
  const codexLaunchCfg = JSON.parse(L('codex').env.CODEX_CONFIG);
  const codexSpawnCfg = JSON.parse(getDriver('codex').spawnEnv({ model: 'gpt-6-sol' }).CODEX_CONFIG);
  check('codex: launch and spawnEnv merge user CODEX_CONFIG fields while preserving headless full-access baseline',
    codexLaunchCfg.custom_flag === 'keep-me' && codexLaunchCfg.sandbox_mode === 'danger-full-access' && codexLaunchCfg.approval_policy === 'never' &&
    codexSpawnCfg.custom_flag === 'keep-me' && codexSpawnCfg.model === 'gpt-6-sol' && codexSpawnCfg.sandbox_mode === 'danger-full-access',
  );
});

// Packages, binaries, PATH, and Windows cmd safety
{
  const wanted = wantedPackages();
  const bins = wantedBinaries();
  check('nine unique npm packages and three standalone binaries', new Set(wanted.map((p) => p.name)).size === 9 && wanted.some((p) => p.name === '@anthropic-ai/claude-code' && p.types.join() === 'claude') && bins.length === 3 && bins.map((b) => b.name).join() === 'agy,grok,step' && bins[1].types.join() === 'grok' && bins[2].types.join() === 'stepcode');
  check('bin: binaryEnvKey normalizes binary name', binaryEnvKey('agy') === 'AGY_BIN' && binaryEnvKey('my-cli') === 'MY_CLI_BIN');

  const winDirs = defaultBinDirs({ PATH: 'C:/bin', LOCALAPPDATA: 'C:/Local', APPDATA: 'C:/Roaming', USERPROFILE: 'C:/Users/u' }, 'win32').map((d) => d.path.replace(/\\/g, '/'));
  const unixDirs = defaultBinDirs({ PATH: '/bin', HOME: '/home/u' }, 'linux').map((d) => d.path.replace(/\\/g, '/'));
  const quotedWinDirs = defaultBinDirs({ PATH: '"C:\\Program Files\\Tools";"D:\\Bin"', USERPROFILE: 'C:\\Users\\u' }, 'win32').map((d) => d.path);
  check('bin: defaultBinDirs covers Windows/POSIX standard paths, ~/.stepcode/bin, and strips Windows PATH quotes',
    ['agy/bin', '.grok/bin', '.local/bin', 'Roaming/npm', '.volta/bin', '/.stepcode/bin'].every((s) => winDirs.some((p) => p.endsWith(s))) &&
    ['/opt/homebrew/bin', '/usr/local/bin', '/home/u/.stepcode/bin'].every((p) => unixDirs.includes(p)) &&
    ['.grok/bin', '.local/bin', '.volta/bin'].every((s) => unixDirs.some((p) => p.endsWith(s))) &&
    quotedWinDirs.includes('C:\\Program Files\\Tools') && quotedWinDirs.includes('D:\\Bin'),
  );
}

await withTmp('drivers-bin-', (tmpBin) => {
  const exe = join(tmpBin, process.platform === 'win32' ? 'demo.exe' : 'demo');
  writeFileSync(exe, '');
  if (process.platform !== 'win32') chmodSync(exe, 0o755);
  mkdirSync(join(tmpBin, process.platform === 'win32' ? 'dircli.exe' : 'dircli'));
  const winCmd = spawnCommandSpec('C:\\My Tools\\tool.cmd', ['--flag', 'a b'], 'win32');
  const unixBin = spawnCommandSpec('/usr/local/bin/tool', ['--flag', 'a b'], 'linux');
  check('bin: findBinary locates executables, rejects directories, and spawnCommandSpec wraps Windows .cmd only',
    findBinary(tmpBin, 'demo') === exe && findBinaryInDirs('demo', [{ label: 'bin', path: tmpBin }]) === exe && findBinary(tmpBin, 'dircli') === null &&
    /cmd\.exe$/i.test(winCmd.cmd) && winCmd.windowsVerbatimArguments && winCmd.args[2] === '/c' && unixBin.cmd === '/usr/local/bin/tool' && !unixBin.windowsVerbatimArguments,
  );

  // preferDirs (.stepcode/bin) & Windows multi-extension fallback (.exe -> .bat)
  const [genericDir, stepDir, sameDir] = [join(tmpBin, 'usr-bin'), join(tmpBin, '.stepcode', 'bin'), join(tmpBin, 'same-dir')];
  for (const d of [genericDir, stepDir, sameDir]) mkdirSync(d, { recursive: true });
  const binName = process.platform === 'win32' ? 'step.exe' : 'step';
  writeFileSync(join(genericDir, binName), '');
  writeFileSync(join(stepDir, binName), '');
  if (process.platform !== 'win32') { chmodSync(join(genericDir, binName), 0o755); chmodSync(join(stepDir, binName), 0o755); }
  writeFileSync(join(sameDir, 'step.exe'), 'fake exe');
  writeFileSync(join(sameDir, 'step.bat'), '@echo off\r\n');
  check('bin: findBinaryInDirs prioritizes preferDirs and falls back to remaining Windows extensions when .exe is rejected',
    findBinaryInDirs('step', [{ path: genericDir }, { path: stepDir }], process.platform, { preferDirs: ['.stepcode/bin'] }) === join(stepDir, binName) &&
    findBinaryInDirs('step', [{ path: sameDir }], 'win32', { filter: (f) => !f.endsWith('.exe') }) === join(sameDir, 'step.bat'),
  );

  if (process.platform === 'win32') {
    const spaceDir = join(tmpBin, 'dir with space');
    mkdirSync(spaceDir, { recursive: true });
    const shim = join(spaceDir, 'echo-argv.cmd');
    writeFileSync(shim, `@echo off\r\n"${process.execPath}" -e "console.log(JSON.stringify(process.argv.slice(1)))" %*\r\n`, 'utf8');
    const [payload, envPayload] = ['a"b&echo INJECTED_MARKER', '%TEMP%&echo ENV_INJECTED'];
    const s1 = spawnCommandSpec(shim, [payload, envPayload], 'win32');
    const r1 = spawnSync(s1.cmd, s1.args, { encoding: 'utf8', windowsHide: true, windowsVerbatimArguments: s1.windowsVerbatimArguments });
    const parsed = r1.status === 0 ? JSON.parse(r1.stdout.trim()) : null;
    check('bin: spawnCommandSpec prevents cmd.exe quote breakout and %VAR% expansion on Windows .cmd shims', Array.isArray(parsed) && parsed[0] === payload && parsed[1] === envPayload);
  } else {
    const [firstDir, secondDir] = [join(tmpBin, 'first'), join(tmpBin, 'second')];
    mkdirSync(firstDir); mkdirSync(secondDir);
    const [nonExec, exec] = [join(firstDir, 'demo'), join(secondDir, 'demo')];
    writeFileSync(nonExec, ''); writeFileSync(exec, '');
    chmodSync(nonExec, 0o644); chmodSync(exec, 0o755);
    check('bin: findBinaryInDirs skips a non-executable file and returns the next executable candidate', findBinaryInDirs('demo', [{ path: firstDir }, { path: secondDir }]) === exec);
  }
});

// P1 driver parity: custom contexts, /v1 dedup, dsh compat, packageBin, pi hoisted catalog, checkEndpoint/discoverModels, YAML quoting
{
  const dshCtx = getDriver('dsh').provider.apply({ provider: { ...P, contexts: { m1: 512000 } }, endpoint: 'https://e.example/v1', model: 'm1', dir: 'C:/cfg' });
  const ocCtx = JSON.parse(getDriver('opencode').provider.apply({ provider: { ...P, contexts: { m1: 512000 } }, endpoint: 'https://e.example/v1', model: 'm1', dir: 'C:/cfg' }).env.OPENCODE_CONFIG_CONTENT);
  const claudeProvNoModel = getDriver('claude').provider.apply({ provider: P, endpoint: 'https://relay.example/v1', model: null, dir: 'C:/iso/claude-cfg' });
  const mcodeAnth = getDriver('mcode').provider.apply({ provider: P, endpoint: 'https://relay.example/anthropic/v1', model: 'm1', dir: 'C:/iso/mcode-cfg', protocol: 'anthropic' });
  const dshYaml = getDriver('dsh').provider.apply({ provider: { ...P, models: ['deepseek-v4-pro', 'zai-org/GLM-5.3', 'qwen3-coder'] }, endpoint: 'https://relay.example/v1', model: 'deepseek-v4-pro', dir: 'C:/iso/dsh-cfg' }).files[0].content;
  const dshQ = getDriver('dsh').provider.apply({ provider: { ...P, id: '123', models: ['deepseek-chat'] }, endpoint: 'https://relay.example/v1', model: 'deepseek-chat', dir: '/tmp/dsh-q' }).files[0].content;
  const mcodeQ = getDriver('mcode').provider.apply({ provider: { ...P, id: 'true', models: ['MiniMax-M2.5'] }, endpoint: 'https://relay.example/v1', model: 'MiniMax-M2.5', dir: '/tmp/mcode-q' }).files[0].content;
  check('providers: dsh/opencode contexts, claude/mcode /v1 dedup & isolation, dsh thinkingFormat compat, and YAML-quoted provider IDs',
    dshCtx.files[0].content.includes('contextWindow: 512000') &&
    ocCtx.provider.mm.models.m1?.limit?.context === 512000 && !ocCtx.provider.mm.models.m2?.limit &&
    claudeProvNoModel.env.ANTHROPIC_BASE_URL === 'https://relay.example' && claudeProvNoModel.env.CLAUDE_CONFIG_DIR === 'C:/iso/claude-cfg' && claudeProvNoModel.files?.some((f) => f.name === 'settings.json') &&
    claudeProvNoModel.env.ANTHROPIC_AUTH_TOKEN === P.apiKey && claudeProvNoModel.env.ANTHROPIC_API_KEY === null && claudeProvNoModel.env.ANTHROPIC_MODEL === null && claudeProvNoModel.env.ANTHROPIC_DEFAULT_SONNET_MODEL === null &&
    mcodeAnth.files[0].content.includes('baseURL: "https://relay.example/anthropic"') && !mcodeAnth.files[0].content.includes('/anthropic/v1"') &&
    ['thinkingFormat: deepseek', 'requiresReasoningContentOnAssistantMessages: true', 'thinkingFormat: zai', 'supportsReasoningEffort: true', 'thinkingFormat: qwen'].every((s) => dshYaml.includes(s)) &&
    dshQ.includes('      "123":') && dshQ.includes('        displayName: "123"') && mcodeQ.includes('  "true":') && mcodeQ.includes('    name: "true"'),
  );
}

await withTmp('drivers-pkgbin-', (binTmp) => {
  const [fakeClaudeDir, fakeOcDir] = [join(binTmp, 'claude-code'), join(binTmp, 'opencode-ai')];
  mkdirSync(join(fakeClaudeDir, 'bin'), { recursive: true });
  mkdirSync(join(fakeOcDir, 'bin'), { recursive: true });
  writeFileSync(join(fakeClaudeDir, 'package.json'), JSON.stringify({ name: '@anthropic-ai/claude-code', bin: { claude: 'bin/claude.exe' } }));
  writeFileSync(join(fakeOcDir, 'package.json'), JSON.stringify({ name: 'opencode-ai', bin: { opencode: './bin/opencode.exe' } }));
  const instPkg = { node: '/usr/bin/node', dir: (n) => (n === '@anthropic-ai/claude-code' ? fakeClaudeDir : n === 'opencode-ai' ? fakeOcDir : '/global/' + n) };
  check('claude & opencode launch resolve real bin/*.exe from package.json regardless of OS',
    getDriver('claude').launch(instPkg).env.CLAUDE_CODE_EXECUTABLE.endsWith('/bin/claude.exe') && getDriver('opencode').launch(instPkg).cmd.endsWith('/bin/opencode.exe'),
  );
});

await withTmp('drivers-pi-hoist-', (piTmp) => {
  const piCli1 = makePiCatalog(join(piTmp, 'c1'), {
    'azure.json': { 'azure-openai-responses': { 'deepseek-v4-pro': { id: 'deepseek-v4-pro', reasoning: true, maxTokens: 64000, compat: { thinkingFormat: 'openai' } } } },
    'baseten.json': { 'openai-completions': { 'zai-org/GLM-5.3': { id: 'zai-org/GLM-5.3', reasoning: true, maxTokens: 64000, compat: { thinkingFormat: 'openai' } } } },
    'deepseek.json': { 'openai-completions': { 'deepseek-v4-pro': { id: 'deepseek-v4-pro', reasoning: true, maxTokens: 64000, compat: { thinkingFormat: 'deepseek', requiresReasoningContentOnAssistantMessages: true } } } },
  });
  const m1 = JSON.parse(getDriver('pi').provider.apply({ provider: { ...P, models: ['deepseek-v4-pro', 'zai-org/GLM-5.3'] }, endpoint: 'https://relay.example/v1', model: 'deepseek-v4-pro', dir: piTmp, env: { PI_CLI: piCli1 } }).files[0].content).providers.mm.models;
  check('providers: pi finds hoisted pi-ai catalog and preserves deepseek/zai thinkingFormat against azure/baseten entries',
    m1.find((m) => m.id === 'deepseek-v4-pro')?.compat?.thinkingFormat === 'deepseek' &&
    m1.find((m) => m.id === 'deepseek-v4-pro')?.compat?.requiresReasoningContentOnAssistantMessages === true &&
    m1.find((m) => m.id === 'zai-org/GLM-5.3')?.compat?.thinkingFormat === 'zai',
  );

  const piCli2 = makePiCatalog(join(piTmp, 'c2'), {
    'zai.json': { 'openai-completions': { 'glm-4.7': { id: 'glm-4.7', reasoning: true, contextWindow: 128000, maxTokens: 32768, compat: { thinkingFormat: 'zai', supportsReasoningEffort: false } } } },
    'deepseek.json': { 'openai-completions': { 'deepseek-v4-mega': { id: 'deepseek-v4-mega', reasoning: true, maxTokens: 384000, compat: { thinkingFormat: 'deepseek' } } } },
  });
  const provObj = JSON.parse(getDriver('pi').provider.apply({ provider: { ...P, models: ['glm-4.7', 'deepseek-v4-mega'], contexts: { 'deepseek-v4-mega': 64000 } }, endpoint: 'https://opencode.ai/zen/v1', model: 'glm-4.7', dir: piTmp, env: { PI_CLI: piCli2 } }).files[0].content).providers.mm;
  check('pi: preserves first-party supportsReasoningEffort:false, clamps maxTokens <= contextWindow, and emits openCodeHeaders',
    provObj.models.find((m) => m.id === 'glm-4.7')?.compat?.supportsReasoningEffort === false &&
    provObj.models.find((m) => m.id === 'deepseek-v4-mega')?.contextWindow === 64000 &&
    provObj.models.find((m) => m.id === 'deepseek-v4-mega')?.maxTokens === 32000 &&
    typeof provObj.headers?.['x-opencode-session'] === 'string',
  );
});

// checkEndpoint / discoverModels network edge cases
{
  const bodies = [];
  const ckReasoning = await checkEndpoint({
    protocol: 'openai', endpoint: 'https://relay.example.test/v1', apiKey: 'sk-test-12345678', model: 'o3',
    fetchImpl: async (_url, init) => {
      const b = JSON.parse(init.body);
      bodies.push(b);
      return 'max_tokens' in b ? { ok: false, status: 400, text: async () => JSON.stringify({ error: { message: "Use 'max_completion_tokens' instead." } }) } : { ok: true, status: 200, text: async () => JSON.stringify({ id: 'ok' }) };
    },
  });
  const urls = [];
  const ckResponsesOnly = await checkEndpoint({
    protocol: 'openai', endpoint: 'https://resp.example.test/v1', apiKey: 'sk-test-12345678', model: 'gpt-6-sol',
    fetchImpl: async (url) => {
      urls.push(url);
      return url.endsWith('/chat/completions') ? { ok: false, status: 404, text: async () => JSON.stringify({ error: { message: 'not found' } }) } : { ok: true, status: 200, text: async () => JSON.stringify({ id: 'resp_1' }) };
    },
  });
  const seenUrls = [];
  const fakeFetch = async (url) => { seenUrls.push(url); return { ok: true, status: 200, text: async () => JSON.stringify({ data: [{ id: 'm1' }] }) }; };
  await checkEndpoint({ protocol: 'anthropic', endpoint: 'https://relay.example.test/anthropic/v1', apiKey: P.apiKey, model: 'm1', fetchImpl: fakeFetch });
  await discoverModels({ endpoints: { anthropic: 'https://relay.example.test/anthropic/v1/' }, apiKey: P.apiKey, fetchImpl: fakeFetch });
  check('probes/provider: max_completion_tokens retry, /responses fallback, and Anthropic /v1 dedup',
    ckReasoning.ok && bodies.length === 2 && 'max_completion_tokens' in bodies[1] &&
    ckResponsesOnly.ok && urls.length === 2 && urls[1].endsWith('/responses') &&
    seenUrls[0] === 'https://relay.example.test/anthropic/v1/messages' && seenUrls[1] === 'https://relay.example.test/anthropic/v1/models?limit=1000',
  );
}

// endpointInfo across claude, mcode, codex, kimi, stepcode
await withTmp('drivers-ep-', async (cfgTmp) => {
  const claudeDir = join(cfgTmp, 'claude');
  mkdirSync(claudeDir, { recursive: true });
  await withEnv({ CLAUDE_CONFIG_DIR: claudeDir }, () => {
    check('claude: endpointInfo reports official when no settings.json exists', getDriver('claude').endpointInfo().mode === 'official');
    writeFileSync(join(claudeDir, 'settings.json'), JSON.stringify({ env: { ANTHROPIC_BASE_URL: 'https://relay.example.test/anthropic', ANTHROPIC_AUTH_TOKEN: 'sk-test-secret-should-never-appear', ANTHROPIC_MODEL: 'deepseek-reasoner', ANTHROPIC_DEFAULT_SONNET_MODEL: 'deepseek-chat' } }), 'utf8');
    const ep = getDriver('claude').endpointInfo();
    check('claude: endpointInfo surfaces custom base URL and alias mapping without exposing auth token', ep.mode === 'custom' && ep.baseUrl === 'https://relay.example.test/anthropic' && ep.models?.default === 'deepseek-reasoner' && ep.models?.sonnet === 'deepseek-chat' && !JSON.stringify(ep).includes('sk-test-secret'));
  });

  const [mcodeModernDir, mcodeLegacyDir] = [join(cfgTmp, 'mcode-modern'), join(cfgTmp, 'mcode-legacy')];
  mkdirSync(mcodeModernDir, { recursive: true });
  mkdirSync(mcodeLegacyDir, { recursive: true });
  writeFileSync(join(mcodeModernDir, 'config.yaml'), '# header\ndefaultModel: "custom_provider:myproxy/qwen3:32b" # active\ncustom_provider:\n  myproxy:\n    name: "myproxy"\n    api: openai-completions\n    options:\n      baseURL: "https://relay.example.test/v1#keep" # trailing\n      apiKey: "${SCAFFOLD_PROVIDER_KEY}"\n    models:\n      "qwen3:32b":\n        reasoning: true\n', 'utf8');
  writeFileSync(join(mcodeLegacyDir, 'config.yaml'), 'default_model: "m:custom_provider%3Amyproxy:deepseek-r1:v:thinking" # legacy\r\ncustom_providers:\r\n  myproxy:\r\n    base_url: "https://legacy-relay.example.test/v1"\r\n', 'utf8');
  const legacyColonFile = join(cfgTmp, 'legacy-colon.yaml');
  writeFileSync(legacyColonFile, 'default_model: "m:custom_provider%3Amyproxy:qwen3:32b:v:thinking"\ncustom_providers:\n  myproxy:\n    base_url: "https://legacy-colon.example.test/v1"\n', 'utf8');
  const mcodeOfficialFile = join(cfgTmp, 'mcode-official.yaml');
  writeFileSync(mcodeOfficialFile, 'defaultModel: minimax/MiniMax-M3.1-Flash\n', 'utf8');
  const mcodeModernEp = await withEnv({ MINIMAX_DATA_DIR: mcodeModernDir, MINIMAX_CONFIG_DIR: mcodeLegacyDir }, () => getDriver('mcode').endpointInfo());
  const mcodeLegacyEp = await withEnv({ MINIMAX_DATA_DIR: undefined, MINIMAX_CONFIG_DIR: mcodeLegacyDir }, () => getDriver('mcode').endpointInfo());
  const mcodeLegacyColonEp = getDriver('mcode').endpointInfo({ file: legacyColonFile });
  check('mcode: endpointInfo reads 0.8.1 schema, legacy CRLF schema, colon model IDs, and official fallback',
    mcodeModernEp.mode === 'custom' && mcodeModernEp.baseUrl === 'https://relay.example.test/v1#keep' && mcodeModernEp.models?.default === 'qwen3:32b' &&
    mcodeLegacyEp.mode === 'custom' && mcodeLegacyEp.baseUrl === 'https://legacy-relay.example.test/v1' && mcodeLegacyEp.models?.default === 'deepseek-r1' &&
    mcodeLegacyColonEp.mode === 'custom' && mcodeLegacyColonEp.baseUrl === 'https://legacy-colon.example.test/v1' && mcodeLegacyColonEp.models?.default === 'qwen3:32b' &&
    getDriver('mcode').endpointInfo({ file: join(cfgTmp, 'none.yaml') }).mode === 'official' &&
    getDriver('mcode').endpointInfo({ file: mcodeOfficialFile }).mode === 'official',
  );

  const codexFile = join(cfgTmp, 'codex.toml');
  writeFileSync(codexFile, 'model = "gpt-5.4" # trailing\nmodel_provider = "myrelay"\n\n[model_providers.myrelay]\nbase_url = "https://codex-relay.example.test/v1#keep" # comment\nenv_key = "SECRET_NEVER_SHOWN"\n', 'utf8');
  const codexEp = getDriver('codex').endpointInfo({ file: codexFile });
  check('codex: endpointInfo detects custom base_url (preserving # in quotes) without exposing secrets, and defaults official',
    codexEp.mode === 'custom' && codexEp.baseUrl === 'https://codex-relay.example.test/v1#keep' && codexEp.models?.default === 'gpt-5.4' && !JSON.stringify(codexEp).includes('SECRET') &&
    getDriver('codex').endpointInfo({ file: join(cfgTmp, 'missing.toml') }).mode === 'official',
  );

  const kimiHome = join(cfgTmp, 'kimi-multi');
  const kimiWire = join(kimiHome, 'sessions', 'wd1', 'sess_hash', 'agents', 'main');
  mkdirSync(kimiWire, { recursive: true });
  writeFileSync(join(kimiHome, 'config.toml'), 'default_provider = "relay"\ndefault_model = "model-b" # active\n[providers."relay"]\nbase_url = "https://kimi-relay.example.test/v1#frag" # trailing\napi_key_env = "SECRET"\n[models.model-a]\nmax_context_size = 32000\n[models.model-b]\nmax_context_size = 200000\n', 'utf8');
  writeFileSync(join(kimiWire, 'wire.jsonl'), `${JSON.stringify({ type: 'token_counting.measured', tokens: 12345 })}\n${JSON.stringify({ type: 'turn.ended', time: 5000, reason: 'failed', error: { message: 'upstream 502 error' } })}\n{"truncated_crash_line": `, 'utf8');
  const kimiOfficialFile = join(cfgTmp, 'kimi-official.toml');
  writeFileSync(kimiOfficialFile, 'default_provider = "moonshot"\n[providers.moonshot]\nbase_url = "https://api.moonshot.cn/v1"\n', 'utf8');
  const kimiAiFile = join(cfgTmp, 'kimi-ai.toml');
  writeFileSync(kimiAiFile, 'default_model = "kimi-k2.5"\n[providers.kimi]\nbase_url = "https://api.kimi.ai/coding/v1"\n[models."kimi-k2.5"]\nprovider = "kimi"\nmodel = "kimi-k2.5"\n', 'utf8');
  const kimiEp = getDriver('kimi').endpointInfo({ file: join(kimiHome, 'config.toml') });
  check('kimi: endpointInfo detects custom/official (moonshot & api.kimi.ai), sessionUsage matches default_model, and turnError ignores truncated JSON lines',
    kimiEp.mode === 'custom' && kimiEp.baseUrl === 'https://kimi-relay.example.test/v1#frag' && kimiEp.models?.default === 'model-b' &&
    getDriver('kimi').endpointInfo({ file: kimiOfficialFile }).mode === 'official' &&
    getDriver('kimi').endpointInfo({ file: kimiAiFile }).mode === 'official' &&
    getDriver('kimi').sessionUsage({ sessionId: 'sess_hash', env: { KIMI_CODE_HOME: kimiHome } })?.size === 200000 &&
    getDriver('kimi').turnError({ sessionId: 'sess_hash', env: { KIMI_CODE_HOME: kimiHome }, sinceMs: 0 }) === 'upstream 502 error',
  );

  const scDir = join(cfgTmp, 'sc');
  mkdirSync(scDir, { recursive: true });
  writeFileSync(join(scDir, 'config.toml'), 'defaultProvider = "openrouter"\ndefaultModel = "anthropic/claude-sonnet-4"\n', 'utf8');
  writeFileSync(join(scDir, 'models.json'), JSON.stringify({ providers: { openrouter: { baseUrl: 'https://openrouter.ai/api/v1' }, myproxy: { baseUrl: 'https://proxy.example/v1' } } }), 'utf8');
  const infoSlash = getDriver('stepcode').endpointInfo({ root: scDir, env: {} });
  const infoEnvOnly = getDriver('stepcode').endpointInfo({ root: scDir, env: { STEP_MODEL: 'myproxy/deepseek-ai/DeepSeek-V3' } });
  const scModels = JSON.parse(getDriver('stepcode').provider.apply({ provider: { ...P, models: ['deepseek-v4', 'glm-4.7', 'glm-5-turbo', 'glm-5', 'qwen3-coder'] }, endpoint: 'https://relay.example/v1', model: 'glm-4.7', dir: scDir }).files.find((f) => f.name === 'models.json').content).providers.mm.models;
  check('stepcode: slash model IDs, STEP_MODEL provider inference, thinkingLevelMap, supportsStore:false, and glm-4.7/glm-5-turbo reasoning_effort',
    infoSlash.mode === 'custom' && infoSlash.models?.default === 'anthropic/claude-sonnet-4' && infoSlash.baseUrl === 'https://openrouter.ai/api/v1' &&
    infoEnvOnly.mode === 'custom' && infoEnvOnly.baseUrl === 'https://proxy.example/v1' && infoEnvOnly.models?.default === 'deepseek-ai/DeepSeek-V3' &&
    scModels.find((m) => m.id === 'deepseek-v4')?.compat?.supportsStore === false &&
    scModels.find((m) => m.id === 'glm-4.7')?.compat?.supportsReasoningEffort === false &&
    scModels.find((m) => m.id === 'glm-5-turbo')?.compat?.supportsReasoningEffort === false &&
    scModels.find((m) => m.id === 'glm-5')?.compat?.supportsReasoningEffort === true &&
    scModels.find((m) => m.id === 'glm-5')?.thinkingLevelMap?.max === 'max',
  );
});

// Probe ACP bidirectional routing, fast-fail after exit, inbound optionId/-32601, testProvider throw scrub, and process-tree stop
await withTmp('drivers-acp-probe-', async (tmpProbe) => {
  const fakeScript = join(tmpProbe, 'fake-acp.mjs');
  writeFileSync(fakeScript, `import readline from 'node:readline';
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'session/request_permission', params: { options: [{ optionId: 'allow', kind: 'allow_once' }] } }) + '\\n');
  else if (msg.id === 1 && msg.result?.outcome?.outcome === 'selected') process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { protocolVersion: 1, permAnswered: true } }) + '\\n');
});`, 'utf8');
  const proc = AcpProcess.start({ cmd: process.execPath, args: [fakeScript], cwd: tmpProbe, env: process.env });
  try {
    const res = await proc.request('initialize', { protocolVersion: 1 }, 3000);
    check('probes/acp: method-first routing answers inbound id=1 request without hijacking pending request id=1', res?.result?.protocolVersion === 1 && res?.result?.permAnswered === true);
  } finally {
    await proc.stop();
  }

  const exitScript = join(tmpProbe, 'exit-fast.mjs');
  writeFileSync(exitScript, 'process.exit(1);\n', 'utf8');
  const deadProc = AcpProcess.start({ cmd: process.execPath, args: [exitScript], cwd: tmpProbe, env: process.env });
  if (!deadProc.exited) await new Promise((r) => deadProc.child.once('close', r));
  const tDead = Date.now();
  const deadRes = await deadProc.request('initialize', {}, 2000);
  check('probes/acp: request() resolves immediately with error once child process has already exited', Date.now() - tDead < 400 && /process ended/i.test(deadRes?.error?.message ?? ''));

  const inboundScript = join(tmpProbe, 'inbound-check.mjs');
  writeFileSync(inboundScript, `import readline from 'node:readline';
let permOpt = null, unknownCode = null, initId = null;
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    initId = msg.id;
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: 10, method: 'session/request_permission', params: { options: [{ optionId: 'deny_it', kind: 'choice' }, { optionId: 'allow_once', kind: 'choice' }] } }) + '\\n');
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: 11, method: 'fs/read_text_file', params: {} }) + '\\n');
  } else if (msg.id === 10) permOpt = msg.result?.outcome?.optionId ?? null;
  else if (msg.id === 11) unknownCode = msg.error?.code ?? null;
  if (initId != null && permOpt && unknownCode != null) process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: initId, result: { permOpt, unknownCode } }) + '\\n');
});`, 'utf8');
  const inboundProc = AcpProcess.start({ cmd: process.execPath, args: [inboundScript], cwd: tmpProbe, env: process.env });
  try {
    const inRes = await inboundProc.request('initialize', { protocolVersion: 1 }, 3000);
    check('probes/acp: permission matcher inspects optionId alongside kind and unknown inbound requests receive -32601', inRes?.result?.permOpt === 'allow_once' && inRes?.result?.unknownCode === -32601);
  } finally {
    await inboundProc.stop();
  }

  const tpRes = await testProvider({
    driver: { type: 'throw-test', launch: () => ({ cmd: process.execPath, args: [], env: {}, missing: [] }), provider: { protocol: 'openai', scope: 'process', apply() { throw new Error(`boom with ${P.apiKey}`); } } },
    install: full, provider: { ...P, endpoints: { openai: 'https://e.example/v1' } }, model: 'm1', workRoot: join(tmpProbe, 'tp-throw'),
  });
  check('probes/provider: testProvider catches applyProvider throw and scrubs secret from detail', tpRes.ok === false && tpRes.detail === 'boom with ***');

  const pidFile = join(tmpProbe, 'grandchild.pid');
  const treeScript = join(tmpProbe, 'spawn-grandchild.mjs');
  writeFileSync(treeScript, `import { spawn } from 'node:child_process';\nimport { writeFileSync } from 'node:fs';\nconst g = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', windowsHide: true, detached: true });\nwriteFileSync(${JSON.stringify(pidFile)}, String(g.pid));\nsetInterval(() => {}, 1000);\n`, 'utf8');
  let grandchildPid = 0;
  try {
    const treeProc = AcpProcess.start({ cmd: process.execPath, args: [treeScript], cwd: tmpProbe, env: process.env });
    for (let i = 0; i < 125 && !existsSync(pidFile); i++) await new Promise((r) => setTimeout(r, 40));
    grandchildPid = existsSync(pidFile) ? Number(readFileSync(pidFile, 'utf8').trim()) : 0;
    const parentPid = treeProc.child?.pid ?? 0;
    await treeProc.stop();
    check('probes/acp: AcpProcess.stop kills both child and detached grandchild process tree', grandchildPid > 0 && await waitForProcessExit(parentPid, 2_000, 40) && await waitForProcessExit(grandchildPid, 2_000, 40));
  } finally {
    if (grandchildPid > 0 && isProcessAlive(grandchildPid)) { try { process.kill(grandchildPid, 'SIGKILL'); } catch {} }
  }
});

// Process-isolation boundary guard
{
  const mod = await import('../index.mjs');
  check('providers: syncGlobalProvider and removeGlobalProvider are no longer exported', !('syncGlobalProvider' in mod) && !('removeGlobalProvider' in mod));
  let called = false;
  const fakeGlobalDir = join(tmpdir(), `drivers-no-global-${process.pid}-${Date.now()}`);
  const refusedScope = applyProvider({ driver: { type: 'fake-global', provider: { protocol: 'openai', scope: 'global', apply() { called = true; return { env: {}, args: [], files: [] }; } } }, provider: { ...P, endpoints: { openai: 'https://e.example/v1' } }, model: 'm1', dir: fakeGlobalDir });
  const refusedHook = applyProvider({ driver: { type: 'fake-hook', provider: { protocol: 'openai', scope: 'process', apply: () => ({ env: {}, args: [], files: [{ name: 'bad.txt', content: 'x' }], global: { add: ['x'] } }) } }, provider: { ...P, endpoints: { openai: 'https://e.example/v1' } }, model: 'm1', dir: fakeGlobalDir });
  check('applyProvider fails closed for non-process scope or global hooks without writing files',
    refusedScope.ok === false && /process-level isolation/i.test(refusedScope.skipped ?? '') && !called &&
    refusedHook.ok === false && /global provider hooks/i.test(refusedHook.skipped ?? '') && !existsSync(fakeGlobalDir),
  );
}

// Structural barrel guard
{
  const driversRoot = dirname(dirname(fileURLToPath(import.meta.url)));
  check('layout: no loose .mjs files sit at the top of packages/drivers', readdirSync(driversRoot).filter((n) => n.endsWith('.mjs') && n !== 'index.mjs').length === 0);
  check('layout: every CLI, shared, and probes directory has its own index.mjs barrel', [...driverTypes, 'shared', 'probes'].every((d) => existsSync(join(driversRoot, d, 'index.mjs'))));
  const badCross = [];
  for (const t of driverTypes) {
    const dir = join(driversRoot, t);
    for (const file of readdirSync(dir).filter((f) => f.endsWith('.mjs'))) {
      for (const m of readFileSync(join(dir, file), 'utf8').matchAll(/\bfrom\s+['"](\.[^'"]+)['"]/g)) {
        if (m[1].startsWith('../') && m[1] !== '../shared/index.mjs') badCross.push(`${t}/${file} -> ${m[1]}`);
      }
    }
  }
  check('layout: driver subdirectories only import within themselves or ../shared/index.mjs', badCross.length === 0, badCross.join('; '));
}

// Auth spec & Install catalog
{
  check('auth: every driver declares its login command, env keys, credential files and config dir', driverTypes.every((t) => {
    const a = getDriver(t).auth;
    return Boolean(a) && typeof a.login === 'string' && a.login.length > 0 && Array.isArray(a.envKeys) && Array.isArray(a.credentials) && (a.dir === null || (Boolean(a.dir) && Array.isArray(a.dir.env) && typeof a.dir.home === 'string'));
  }));
  check('auth: a status command names a shipped binary/package, optional CLI binary, or driver own cli path', driverTypes.every((t) => {
    const st = getDriver(t).auth?.status;
    if (!st) return true;
    if (!Array.isArray(st.args) || !st.args.length) return false;
    if (st.pkg) return (getDriver(t).packages ?? []).some((p) => p.name === st.pkg) && typeof st.bin === 'string';
    if (st.bin) return (getDriver(t).binaries ?? []).some((b) => b.name === st.bin);
    if (st.optionalBin) return typeof st.optionalBin === 'string' && st.optionalBin.length > 0;
    return st.cli === true && typeof getDriver(t).paths === 'function';
  }));
  check('auth: envKeys use valid uppercase identifiers', driverTypes.every((t) => (getDriver(t).auth?.envKeys ?? []).every((k) => /^[A-Z][A-Z0-9_]*$/.test(k))));

  const deviceLoginTypes = driverTypes.filter((t) => Boolean(getDriver(t).auth?.deviceLogin)).sort();
  check('auth: only the six empirically verified device-code CLIs declare valid auth.deviceLogin',
    deviceLoginTypes.join() === 'codex,grok,kimi,mcode,opencode,qoder' &&
    deviceLoginTypes.every((t) => {
      const dl = getDriver(t).auth.deviceLogin;
      if (!Array.isArray(dl.args) || !dl.args.length || typeof dl.requiresCode !== 'boolean') return false;
      if (dl.regions && (!Array.isArray(dl.regions) || !dl.regions.length || typeof dl.regionFlag !== 'string')) return false;
      if (dl.pkg) return (getDriver(t).packages ?? []).some((p) => p.name === dl.pkg) && (typeof dl.entry === 'string' || typeof dl.bin === 'string');
      if (dl.bin) return (getDriver(t).binaries ?? []).some((b) => b.name === dl.bin);
      return typeof dl.optionalBin === 'string' && dl.optionalBin.length > 0;
    }),
  );

  const catalog = cliCatalog();
  check('catalog: cliCatalog covers all 11 drivers and derives exact install commands/hints',
    catalog.length === driverTypes.length && catalog.map((c) => c.type).join() === driverTypes.join() &&
    catalog.every((c) => c.kind === 'npm'
      ? c.packages.length >= 1 && c.installCommand === `npm install -g ${c.packages.map((p) => `${p.name}@${p.version}`).join(' ')}` && c.latestCommand === `npm install -g ${c.packages.map((p) => p.name).join(' ')}` && c.installHint.includes(c.installCommand)
      : c.binaries.length >= 1 && c.installCommand === null && typeof c.installNote === 'string' && c.installNote.length > 0 && c.installHint === c.installNote),
  );
  const [claudeCat, codexCat] = [describeDriverInstall(getDriver('claude')), describeDriverInstall(getDriver('codex'))];
  check('catalog: multi-package claude includes both adapter and CLI; codex includes optional @openai/codex login note',
    claudeCat.installCommand.includes('@agentclientprotocol/claude-agent-acp@') && claudeCat.installCommand.includes('@anthropic-ai/claude-code@') &&
    codexCat.installCommand.includes('@agentclientprotocol/codex-acp@') && /@openai\/codex/.test(codexCat.installHint),
  );
}

console.log(failed ? `\n=> ✗ ${failed} FAILED` : '\n=> ✓ DRIVERS OK');
process.exit(failed ? 1 : 0);
