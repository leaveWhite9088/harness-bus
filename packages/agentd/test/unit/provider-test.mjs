import '../lib/isolate.mjs';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dir = mkdtempSync(join(tmpdir(), 'agentd-provider-unit-'));
process.env.AGENTD_PROVIDERS_FILE = join(dir, 'providers.json');
process.env.AGENTD_DATA_DIR = dir;

const { check } = await import('../lib/scheduler.mjs');
const { throwsMatch } = await import('../lib/helpers.mjs');
const { cleanInstanceProvider, cleanupTempDir, getProvider, listProviders, providerClis, providerForSpawn, providerSupport, removeProvider, saveProvider } = await import('../../core/providers/index.mjs');
const { buildInstance, contextOf, pool } = await import('../../core/pool/index.mjs');
const { providerOps } = await import('../../daemon/ops/providers.mjs');
const { checkEndpoint, discoverModels, getDriver } = await import('@harness-bus/drivers');

console.log('\n=== providers ===\n');
const KEY = 'sk-unit-key-0123456789';
const spec = { id: 'acme', name: 'Acme', apiKey: KEY, endpoints: { openai: 'https://api.acme.test/v1/', anthropic: '' }, models: 'm1, m2' };
const ALL_10 = ['claude', 'codebuddy', 'codex', 'dsh', 'grok', 'kimi', 'mcode', 'opencode', 'pi', 'stepcode'];

try {
  const saved = saveProvider(spec);
  check('a saved provider is listed', listProviders().length === 1 && listProviders()[0].id === 'acme');
  check('the endpoint loses its trailing slash and an empty one is dropped', saved.endpoints.openai === 'https://api.acme.test/v1' && !('anthropic' in saved.endpoints), JSON.stringify(saved.endpoints));
  check('models given as text are split', saved.models.join() === 'm1,m2');
  check('the list never carries the key, only its end', !JSON.stringify(listProviders()).includes(KEY) && saved.keyHint === '…6789', saved.keyHint);
  check('the file holds the key (it is where the key lives)', readFileSync(process.env.AGENTD_PROVIDERS_FILE, 'utf8').includes(KEY));

  for (const [label, patch, re] of [
    ['a bad id is refused', { id: 'Bad Id' }, /provider id/],
    ['a missing key is refused for a new provider', { id: 'other', apiKey: '' }, /API key/],
    ['a key that would run as a command is refused', { apiKey: '!echo hi' }, /must not start/],
    ['an endpoint that is not a URL is refused', { endpoints: { openai: 'nope' } }, /not a URL/],
    ['a provider with no endpoint is refused', { endpoints: {} }, /at least one endpoint/],
    ['a provider with no model is refused', { models: [] }, /at least one model/],
  ]) {
    check(label, throwsMatch(() => saveProvider({ ...spec, ...patch }), re));
  }

  saveProvider({ ...spec, apiKey: '', name: 'Acme 2' });
  check('saving again without a key keeps the old one', getProvider('acme').apiKey === KEY && getProvider('acme').name === 'Acme 2');
  check(
    'by default a provider is enabled for all 10 provider-capable CLIs including mcode, grok, stepcode and codebuddy',
    JSON.stringify(getProvider('acme').types.sort()) === JSON.stringify(ALL_10),
    getProvider('acme').types.join(),
  );
  check('the list says which CLIs there are to choose from', providerClis().length === 10 && providerClis().every((c) => c.scope === 'process'));
  check('a CLI that cannot take a provider is refused in the choice', throwsMatch(() => saveProvider({ ...spec, apiKey: '', types: ['nope'] }), /cannot take a provider/));
  saveProvider({ ...spec, apiKey: '', types: ['dsh'] });
  check('the choice is kept', getProvider('acme').types.join() === 'dsh');
  saveProvider({ ...spec, apiKey: '' });
  check('saving without a choice keeps the one it had', getProvider('acme').types.join() === 'dsh');
  check('an executor of a CLI it is not enabled for is refused', throwsMatch(() => cleanInstanceProvider({ id: 'acme' }, 'opencode'), /not enabled for opencode/));
  check('the support list says enabled or not', providerSupport(getProvider('acme')).find((s) => s.type === 'dsh').enabled && !providerSupport(getProvider('acme')).find((s) => s.type === 'opencode').enabled);
  saveProvider({ ...spec, apiKey: '', types: ALL_10 });

  const support = Object.fromEntries(providerSupport(getProvider('acme')).map((s) => [s.type, s]));
  check(
    'support says which CLIs can take an OpenAI-only provider: opencode/dsh/codex/pi/kimi/mcode/grok/stepcode/codebuddy yes, claude no (needs anthropic), and agy/qoder/doubao/zcode never',
    ['opencode', 'dsh', 'codex', 'pi', 'kimi', 'mcode', 'grok', 'stepcode', 'codebuddy'].every((t) => support[t].supported) &&
      !support.claude.supported && support.claude.reasonCode === 'missing_endpoint' &&
      !support.agy.supported && !support.qoder.supported && !support.doubao.supported && !support.zcode.supported &&
      support.agy.reasonCode === 'no_provider_support' && support.qoder.reasonCode === 'no_provider_support' && support.doubao.reasonCode === 'no_provider_support' && support.zcode.reasonCode === 'no_provider_support',
    JSON.stringify(Object.entries(support).map(([k, v]) => [k, v.supported])),
  );
  check('a CLI that cannot take another provider is refused on an executor', throwsMatch(() => cleanInstanceProvider({ id: 'acme' }, 'agy'), /cannot use another provider/));
  check('an executor may be given it when its CLI can start with it', cleanInstanceProvider({ id: 'acme', model: 'm2' }, 'opencode').model === 'm2');
  check('the first model is the default', cleanInstanceProvider({ id: 'acme' }, 'dsh').model === 'm1');
  check('no provider is no provider', cleanInstanceProvider(null, 'dsh') === null && cleanInstanceProvider({ id: '' }, 'dsh') === null);
  check('a CLI that needs the other protocol is refused', throwsMatch(() => cleanInstanceProvider({ id: 'acme' }, 'claude'), /no anthropic endpoint/));

  const bothEp = { openai: 'https://api.acme.test/v1', anthropic: 'https://api.acme.test/anthropic' };
  saveProvider({ ...spec, apiKey: '', endpoints: bothEp });
  check('mcode is accepted out of the box when enabled on the provider', cleanInstanceProvider({ id: 'acme', model: 'm2' }, 'mcode')?.model === 'm2');
  saveProvider({ ...spec, apiKey: '', endpoints: bothEp, types: ['claude', 'codex', 'dsh', 'kimi', 'opencode', 'pi'] });
  check('mcode is refused if explicitly unticked on the provider', throwsMatch(() => cleanInstanceProvider({ id: 'acme' }, 'mcode'), /not enabled for mcode/));
  saveProvider({ ...spec, apiKey: '', endpoints: bothEp, types: ALL_10 });
  check('an unknown provider is refused', throwsMatch(() => cleanInstanceProvider({ id: 'nope' }, 'dsh'), /unknown provider/));

  const claude = providerForSpawn({ driver: getDriver('claude'), name: 'p~w', choice: { id: 'acme', model: 'm1' }, env: {} });
  check("a process gets the driver's environment", claude.env.ANTHROPIC_BASE_URL === 'https://api.acme.test/anthropic' && claude.env.ANTHROPIC_AUTH_TOKEN === KEY, JSON.stringify(claude.env));
  const dsh = providerForSpawn({ driver: getDriver('dsh'), name: 'p~w', choice: { id: 'acme', model: 'm1' }, env: {} });
  const patch = dsh.args[1];
  check("a driver's files are written under the data folder, one folder per executor", dsh.args[0] === '--patch' && /workspaces[\\/]p[\\/]provider-config[\\/]w[\\/]dsh-patch\.yml$/.test(patch) && existsSync(patch), patch);
  check('the file names the key by variable, not by value', !readFileSync(patch, 'utf8').includes(KEY) && readFileSync(patch, 'utf8').includes('SCAFFOLD_PROVIDER_KEY'));
  check('the model to choose comes back', dsh.model === '["acme","m1"]', dsh.model);
  const mcode = providerForSpawn({ driver: getDriver('mcode'), name: 'p~m', choice: { id: 'acme', model: 'm1' }, env: {} });
  const mcodeCfg = join(mcode.env.MINIMAX_DATA_DIR, 'config.yaml');
  check(
    'mcode writes an isolated config.yaml under provider-config via MINIMAX_DATA_DIR with no plaintext key',
    /workspaces[\\/]p[\\/]provider-config[\\/]m$/.test(mcode.env.MINIMAX_DATA_DIR) &&
      existsSync(mcodeCfg) &&
      !readFileSync(mcodeCfg, 'utf8').includes(KEY) &&
      readFileSync(mcodeCfg, 'utf8').includes('"${SCAFFOLD_PROVIDER_KEY}"') &&
      mcode.env.SCAFFOLD_PROVIDER_KEY === KEY &&
      mcode.model === 'custom_provider:acme/m1',
    JSON.stringify({ dir: mcode.env.MINIMAX_DATA_DIR, model: mcode.model }),
  );
  check('a CLI with no provider support cannot start with a custom provider', throwsMatch(() => providerForSpawn({ driver: getDriver('agy'), name: 'p~a', choice: { id: 'acme', model: 'm1' }, env: {} }), /cannot be used/));

  const seen = [];
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      seen.push({ url: req.url, auth: req.headers.authorization, apiKey: req.headers['x-api-key'], body: JSON.parse(body || '{}') });
      const ok = req.headers.authorization === `Bearer ${KEY}` || req.headers['x-api-key'] === KEY;
      if (!ok) {
        res.writeHead(401, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ error: { message: `invalid key ${req.headers.authorization || req.headers['x-api-key']}` } }));
      }
      if (req.url === '/v1/models') {
        res.writeHead(200, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ object: 'list', data: [{ id: 'b-model', context_length: 1048576 }, { id: 'a-model' }] }));
      }
      if (req.url.startsWith('/anthropic/v1/models')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ data: [{ id: 'a-model' }, { id: 'c-model' }] }));
      }
      if (req.url === '/v1/chat/completions' || req.url === '/anthropic/v1/messages') {
        res.writeHead(200, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ id: 'x' }));
      }
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({}));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const good = await checkEndpoint({ protocol: 'openai', endpoint: `${base}/v1`, apiKey: KEY, model: 'm1' });
    check('an endpoint that answers is ok', good.ok && good.status === 200, JSON.stringify(good));
    check('the OpenAI check posts to chat/completions with the model and a bearer key', seen[0].url === '/v1/chat/completions' && seen[0].body.model === 'm1' && seen[0].auth === `Bearer ${KEY}`, JSON.stringify(seen[0]));
    await checkEndpoint({ protocol: 'anthropic', endpoint: `${base}/anthropic`, apiKey: KEY, model: 'm1' });
    check('the Anthropic check posts to v1/messages with the key in x-api-key', seen[1].url === '/anthropic/v1/messages' && seen[1].apiKey === KEY, JSON.stringify(seen[1]));
    const refused = await checkEndpoint({ protocol: 'openai', endpoint: `${base}/v1`, apiKey: 'wrong-key-0123456789', model: 'm1' });
    check("a refused key is reported with the endpoint's own words and never repeated", !refused.ok && refused.status === 401 && /invalid key/.test(refused.detail) && !refused.detail.includes('wrong-key-0123456789'), JSON.stringify(refused));

    let ocHeaders = {};
    const ocCheck = await checkEndpoint({ protocol: 'openai', endpoint: 'https://opencode.ai/inference/go/openai/v1', apiKey: KEY, model: 'm1', fetchImpl: async (_url, init) => { ocHeaders = init.headers; return new Response(JSON.stringify({ id: 'ok' }), { status: 200 }); } });
    check('checkEndpoint sends x-opencode-session and user-agent for opencode.ai endpoints', ocCheck.ok && /^ses_[0-9a-f]{24}$/.test(ocHeaders['x-opencode-session'] ?? '') && Boolean(ocHeaders['user-agent']), JSON.stringify(ocHeaders));

    const both = await discoverModels({ endpoints: { openai: `${base}/v1`, anthropic: `${base}/anthropic` }, apiKey: KEY });
    check('discovery lists the models of every endpoint once, sorted', both.models.join() === 'a-model,b-model,c-model' && !Object.keys(both.errors).length, JSON.stringify(both));
    const partly = await discoverModels({ endpoints: { openai: `${base}/v1`, anthropic: `${base}/nothing` }, apiKey: KEY });
    check('an endpoint with no listing is reported and the other still counts', partly.models.length === 2 && /HTTP 404/.test(partly.errors.anthropic ?? ''), JSON.stringify(partly));
    const denied = await discoverModels({ endpoints: { openai: `${base}/v1` }, apiKey: 'wrong-key-0123456789' });
    check('a refused key gives no models and an error without the key', denied.models.length === 0 && /invalid key/.test(denied.errors.openai) && !JSON.stringify(denied).includes('wrong-key'), JSON.stringify(denied));
    check('a context length the listing states is returned for that model only', both.contexts['b-model'] === 1048576 && Object.keys(both.contexts).length === 1, JSON.stringify(both.contexts));
  } finally {
    server.close();
  }

  const ctxSaved = saveProvider({
    id: 'ctx-demo',
    name: 'ctx',
    apiKey: KEY,
    endpoints: { openai: 'https://x.example/v1' },
    models: ['big', 'small'],
    contexts: { big: 1_000_000, small: 5, gone: 9_999_999 },
    maxOutputs: { big: 65536, small: 128, gone: 32768 },
  });
  check('a context length is kept for a chosen model; nonsense and models not chosen are dropped', JSON.stringify(ctxSaved.contexts) === '{"big":1000000}', JSON.stringify(ctxSaved.contexts));
  check('maxOutputs keeps valid 256..10M values for chosen models and drops invalid/unchosen entries', JSON.stringify(ctxSaved.maxOutputs) === '{"big":65536}', JSON.stringify(ctxSaved.maxOutputs));
  const keptSaved = saveProvider({ id: 'ctx-demo', name: 'ctx', apiKey: '', endpoints: { openai: 'https://x.example/v1' }, models: ['big', 'small'] });
  check('saving without saying keeps both contexts and maxOutputs that were there', keptSaved.contexts.big === 1_000_000 && keptSaved.maxOutputs.big === 65536, JSON.stringify(keptSaved));
  const pOps = providerOps({});
  let idleShutdowns = 0;
  const fakeIdle = {
    name: 'ws-p~idle',
    type: 'pi',
    spec: { provider: { id: 'ctx-demo', model: 'big' } },
    child: { pid: 1234 },
    inUse: false,
    waitingJobs: () => [],
    shutdown: async () => { idleShutdowns += 1; },
  };
  pool.set('ws-p~idle', fakeIdle);
  try {
    await pOps['provider.save']({
      id: 'ctx-demo',
      name: 'ctx',
      endpoints: { openai: 'https://x.example/v1' },
      models: ['big', 'small'],
      contexts: { big: 1_000_000 },
      maxOutputs: { big: 32768 },
    });
    const afterSame = idleShutdowns;
    await pOps['provider.save']({
      id: 'ctx-demo',
      name: 'ctx',
      endpoints: { openai: 'https://x.example/v1' },
      models: ['big', 'small'],
      contexts: { big: 1_000_000 },
      maxOutputs: { big: 32768 },
    });
    check(
      'provider.save configChanged restarts idle bound pool processes when maxOutputs changes and skips restart when unchanged',
      afterSame === 1 && idleShutdowns === 1 && getProvider('ctx-demo').maxOutputs?.big === 32768,
      JSON.stringify({ afterSame, idleShutdowns, maxOutputs: getProvider('ctx-demo').maxOutputs }),
    );
  } finally {
    pool.delete('ws-p~idle');
  }
  const piModels = JSON.parse(getDriver('pi').provider.apply({ provider: { id: 'ctx-demo', apiKey: KEY, models: ['big', 'small'], contexts: { big: 1_000_000 } }, endpoint: 'https://x.example/v1', model: 'big', dir: '/tmp/x' }).files.find((x) => x.name === 'models.json').content).providers['ctx-demo'].models;
  check("pi's models carry the context length, and a model without one is left to pi's default", piModels[0].contextWindow === 1_000_000 && piModels[1].contextWindow === undefined, JSON.stringify(piModels));
  const kimiToml = getDriver('kimi').provider.apply({ provider: { id: 'ctx-demo', apiKey: KEY, models: ['big', 'small'], contexts: { big: 1_000_000 } }, endpoint: 'https://x.example/v1', model: 'big', dir: '/tmp/x' }).files.find((x) => x.name === 'config.toml').content;
  check("kimi's config.toml carries the context length, and defaults when none is given", kimiToml.includes('max_context_size = 1000000') && kimiToml.includes('max_context_size = 262144'), kimiToml);
  const codexInst = buildInstance({ id: 'ctx-codex', type: 'codex', cwd: dir, provider: { id: 'ctx-demo', model: 'big' } });
  codexInst.sessionId = 'S-ctx';
  codexInst.tracker.onUpdate({ sessionUpdate: 'usage_update', used: 100_000, size: 258_400 }, 'S-ctx');
  const codexCtx = contextOf(codexInst);
  check("an executor's context percent uses the provider's configured window instead of codex's 258K fallback", codexCtx?.size === 1_000_000 && codexCtx?.percent === 10, JSON.stringify(codexCtx));

  const down = await checkEndpoint({ protocol: 'openai', endpoint: 'http://127.0.0.1:1/v1', apiKey: KEY, model: 'm1', timeoutMs: 3000 });
  check('an endpoint nobody listens on is reported, with no status', !down.ok && down.status === null && down.detail.length > 0, down.detail);

  const clisByType = Object.fromEntries(providerClis().map((c) => [c.type, c]));
  check(
    'providerClis exposes full protocols array for multi-protocol drivers (mcode, grok)',
    clisByType.mcode?.protocols?.join() === 'openai,anthropic' && clisByType.grok?.protocols?.join() === 'openai,anthropic' && clisByType.claude?.protocols?.join() === 'anthropic',
    JSON.stringify([clisByType.mcode?.protocols, clisByType.grok?.protocols]),
  );

  removeProvider('ctx-demo');
  check('a provider can be removed', removeProvider('acme').removed && listProviders().length === 0);

  writeFileSync(process.env.AGENTD_PROVIDERS_FILE, '{corrupt-json', 'utf8');
  check('corrupt providers.json refuses saveProvider instead of silently wiping existing providers', throwsMatch(() => saveProvider({ ...spec, id: 'safe-new' }), /unreadable|refusing to overwrite/));
  writeFileSync(process.env.AGENTD_PROVIDERS_FILE, '{"schema":1,"providers":{}}\n', 'utf8');

  {
    const lockedRoot = mkdtempSync(join(tmpdir(), 'provider-test-ebusy-'));
    const lockedWork = join(lockedRoot, 'work');
    mkdirSync(lockedWork, { recursive: true });
    // Simulate a lingering child/AV handle on Windows holding provider-test-*/work briefly after probe exit.
    const holder = spawn(process.execPath, ['-e', 'setTimeout(() => process.exit(0), 220)'], { cwd: lockedWork, stdio: 'ignore' });
    await new Promise((r) => setTimeout(r, 40));
    const cleaned = await cleanupTempDir(lockedRoot);
    await new Promise((r) => (holder.exitCode !== null ? r() : holder.once('exit', r)));
    const persistent = await cleanupTempDir(join(dir, 'never-freed'), {
      rmImpl: async () => {
        const err = new Error('EBUSY: resource busy or locked');
        err.code = 'EBUSY';
        throw err;
      },
    });
    check(
      'cleanupTempDir retries transient Windows EBUSY/EPERM handle locks and swallows persistent cleanup errors without failing provider test',
      cleaned === true && !existsSync(lockedRoot) && persistent === false,
      JSON.stringify({ cleaned, exists: existsSync(lockedRoot), persistent }),
    );
  }
} finally {
  try { rmSync(dir, { recursive: true, force: true }); } catch {}
}

console.log(process.exitCode ? '\n=> ✗ PROVIDERS BROKEN' : '\n=> ✓ PROVIDERS OK');
