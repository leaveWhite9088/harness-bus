import '../lib/isolate.mjs';
import { createServer } from 'node:http';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dir = mkdtempSync(join(tmpdir(), 'agentd-provider-unit-'));
process.env.AGENTD_PROVIDERS_FILE = join(dir, 'providers.json');
process.env.AGENTD_DATA_DIR = dir;

const { check } = await import('../lib/scheduler.mjs');
const { cleanInstanceProvider, getProvider, listProviders, providerClis, providerForSpawn, providerSupport, removeProvider, saveProvider } = await import('../../core/providers/index.mjs');
const { buildInstance, contextOf } = await import('../../core/pool/index.mjs');
const { checkEndpoint, discoverModels, getDriver } = await import('@harness-bus/drivers');

console.log('\n=== providers ===\n');
const KEY = 'sk-unit-key-0123456789';
const spec = { id: 'acme', name: 'Acme', apiKey: KEY, endpoints: { openai: 'https://api.acme.test/v1/', anthropic: '' }, models: 'm1, m2' };
const throws = (fn) => {
  try {
    fn();
    return null;
  } catch (e) {
    return e.message;
  }
};

const saved = saveProvider(spec);
check('a saved provider is listed', listProviders().length === 1 && listProviders()[0].id === 'acme');
check('the endpoint loses its trailing slash and an empty one is dropped', saved.endpoints.openai === 'https://api.acme.test/v1' && !('anthropic' in saved.endpoints), JSON.stringify(saved.endpoints));
check('models given as text are split', saved.models.join() === 'm1,m2');
check('the list never carries the key, only its end', !JSON.stringify(listProviders()).includes(KEY) && saved.keyHint === '…6789', saved.keyHint);
check('the file holds the key (it is where the key lives)', readFileSync(process.env.AGENTD_PROVIDERS_FILE, 'utf8').includes(KEY));
check('a bad id is refused', /provider id/.test(throws(() => saveProvider({ ...spec, id: 'Bad Id' })) ?? ''));
check('a missing key is refused for a new provider', /API key/.test(throws(() => saveProvider({ ...spec, id: 'other', apiKey: '' })) ?? ''));
check('a key that would run as a command is refused', /must not start/.test(throws(() => saveProvider({ ...spec, apiKey: '!echo hi' })) ?? ''));
check('an endpoint that is not a URL is refused', /not a URL/.test(throws(() => saveProvider({ ...spec, endpoints: { openai: 'nope' } })) ?? ''));
check('a provider with no endpoint is refused', /at least one endpoint/.test(throws(() => saveProvider({ ...spec, endpoints: {} })) ?? ''));
check('a provider with no model is refused', /at least one model/.test(throws(() => saveProvider({ ...spec, models: [] })) ?? ''));

saveProvider({ ...spec, apiKey: '', name: 'Acme 2' });
check('saving again without a key keeps the old one', getProvider('acme').apiKey === KEY && getProvider('acme').name === 'Acme 2');

check('by default a provider is enabled for all 8 provider-capable CLIs including mcode and grok', JSON.stringify(getProvider('acme').types.sort()) === JSON.stringify(['claude', 'codex', 'dsh', 'grok', 'kimi', 'mcode', 'opencode', 'pi']), getProvider('acme').types.join());
check('the list says which CLIs there are to choose from', providerClis().length === 8 && providerClis().every((c) => c.scope === 'process'));
check('a CLI that cannot take a provider is refused in the choice', /cannot take a provider/.test(throws(() => saveProvider({ ...spec, apiKey: '', types: ['nope'] })) ?? ''));
saveProvider({ ...spec, apiKey: '', types: ['dsh'] });
check('the choice is kept', getProvider('acme').types.join() === 'dsh');
saveProvider({ ...spec, apiKey: '' });
check('saving without a choice keeps the one it had', getProvider('acme').types.join() === 'dsh');
check('an executor of a CLI it is not enabled for is refused', /not enabled for opencode/.test(throws(() => cleanInstanceProvider({ id: 'acme' }, 'opencode')) ?? ''));
check('the support list says enabled or not', providerSupport(getProvider('acme')).find((s) => s.type === 'dsh').enabled === true && providerSupport(getProvider('acme')).find((s) => s.type === 'opencode').enabled === false);
saveProvider({ ...spec, apiKey: '', types: ['claude', 'codex', 'dsh', 'grok', 'kimi', 'mcode', 'opencode', 'pi'] });

const support = Object.fromEntries(providerSupport(getProvider('acme')).map((s) => [s.type, s]));
check('support says which CLIs can take an OpenAI-only provider: opencode/dsh/codex/pi/kimi/mcode/grok yes, claude no (needs anthropic), and agy/qoder never', support.opencode.supported && support.dsh.supported && support.codex.supported && support.pi.supported && support.kimi.supported && support.mcode.supported && support.grok.supported && !support.claude.supported && !support.agy.supported && !support.qoder.supported && /no way/.test(support.agy.reason) && /no way/.test(support.qoder.reason), JSON.stringify(Object.entries(support).map(([k, v]) => `${k}:${v.supported}`)));
check('a CLI that cannot take another provider is refused on an executor', /cannot use another provider/.test(throws(() => cleanInstanceProvider({ id: 'acme' }, 'agy')) ?? ''));
check('an executor may be given it when its CLI can start with it', cleanInstanceProvider({ id: 'acme', model: 'm2' }, 'opencode').model === 'm2');
check('the first model is the default', cleanInstanceProvider({ id: 'acme' }, 'dsh').model === 'm1');
check('no provider is no provider', cleanInstanceProvider(null, 'dsh') === null && cleanInstanceProvider({ id: '' }, 'dsh') === null);
check('a CLI that needs the other protocol is refused', /no anthropic endpoint/.test(throws(() => cleanInstanceProvider({ id: 'acme' }, 'claude')) ?? ''));
saveProvider({ ...spec, apiKey: '', endpoints: { openai: 'https://api.acme.test/v1', anthropic: 'https://api.acme.test/anthropic' } });
check('mcode is accepted out of the box when enabled, and refused if explicitly unticked', cleanInstanceProvider({ id: 'acme', model: 'm2' }, 'mcode')?.model === 'm2' && (() => {
  saveProvider({ ...spec, apiKey: '', endpoints: { openai: 'https://api.acme.test/v1', anthropic: 'https://api.acme.test/anthropic' }, types: ['claude', 'codex', 'dsh', 'kimi', 'opencode', 'pi'] });
  const refused = /not enabled for mcode/.test(throws(() => cleanInstanceProvider({ id: 'acme' }, 'mcode')) ?? '');
  saveProvider({ ...spec, apiKey: '', endpoints: { openai: 'https://api.acme.test/v1', anthropic: 'https://api.acme.test/anthropic' }, types: ['claude', 'codex', 'dsh', 'kimi', 'mcode', 'opencode', 'pi'] });
  return refused;
})());
check('an unknown provider is refused', /unknown provider/.test(throws(() => cleanInstanceProvider({ id: 'nope' }, 'dsh')) ?? ''));

const claude = providerForSpawn({ driver: getDriver('claude'), name: 'p~w', choice: { id: 'acme', model: 'm1' }, env: {} });
check('a process gets the driver\'s environment', claude.env.ANTHROPIC_BASE_URL === 'https://api.acme.test/anthropic' && claude.env.ANTHROPIC_AUTH_TOKEN === KEY);
const dsh = providerForSpawn({ driver: getDriver('dsh'), name: 'p~w', choice: { id: 'acme', model: 'm1' }, env: {} });
const patch = dsh.args[1];
check('a driver\'s files are written under the data folder, one folder per executor', dsh.args[0] === '--patch' && /workspaces[\\/]p[\\/]provider-config[\\/]w[\\/]dsh-patch\.yml$/.test(patch) && existsSync(patch), patch);
check('the file names the key by variable, not by value', !readFileSync(patch, 'utf8').includes(KEY) && readFileSync(patch, 'utf8').includes('SCAFFOLD_PROVIDER_KEY'));
check('the model to choose comes back', dsh.model === '["acme","m1"]');
const mcode = providerForSpawn({ driver: getDriver('mcode'), name: 'p~m', choice: { id: 'acme', model: 'm1' }, env: {} });
const mcodeCfg = join(mcode.env.MINIMAX_DATA_DIR, 'config.yaml');
check(
  'mcode writes an isolated config.yaml under provider-config via MINIMAX_DATA_DIR with no plaintext key',
  /workspaces[\\/]p[\\/]provider-config[\\/]m$/.test(mcode.env.MINIMAX_DATA_DIR) &&
    existsSync(mcodeCfg) &&
    !readFileSync(mcodeCfg, 'utf8').includes(KEY) &&
    readFileSync(mcodeCfg, 'utf8').includes('"${SCAFFOLD_PROVIDER_KEY}"') &&
    mcode.env.SCAFFOLD_PROVIDER_KEY === KEY &&
    mcode.model === 'm:custom_provider%3Aacme:m1:v:thinking',
  mcode.env.MINIMAX_DATA_DIR,
);
check('a CLI with no provider support cannot start with a custom provider', /cannot be used/.test(throws(() => providerForSpawn({ driver: getDriver('agy'), name: 'p~a', choice: { id: 'acme', model: 'm1' }, env: {} })) ?? ''));

const seen = [];
const server = createServer((req, res) => {
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    seen.push({ url: req.url, auth: req.headers.authorization, apiKey: req.headers['x-api-key'], body: JSON.parse(body || '{}') });
    const bad = req.headers.authorization !== `Bearer ${KEY}`;
    res.writeHead(bad ? 401 : 200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(bad ? { error: { message: `invalid key ${req.headers.authorization}` } } : { id: 'x' }));
  });
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}`;
const good = await checkEndpoint({ protocol: 'openai', endpoint: `${base}/v1`, apiKey: KEY, model: 'm1' });
check('an endpoint that answers is ok', good.ok && good.status === 200);
check('the OpenAI check posts to chat/completions with the model and a bearer key', seen[0].url === '/v1/chat/completions' && seen[0].body.model === 'm1' && seen[0].auth === `Bearer ${KEY}`, seen[0].url);
await checkEndpoint({ protocol: 'anthropic', endpoint: `${base}/anthropic`, apiKey: KEY, model: 'm1' });
check('the Anthropic check posts to v1/messages with the key in x-api-key', seen[1].url === '/anthropic/v1/messages' && seen[1].apiKey === KEY, seen[1].url);
const refused = await checkEndpoint({ protocol: 'openai', endpoint: `${base}/v1`, apiKey: 'wrong-key-0123456789', model: 'm1' });
check('a refused key is reported with the endpoint\'s own words', !refused.ok && refused.status === 401 && /invalid key/.test(refused.detail), refused.detail);
check('and the key is not repeated in the report', !refused.detail.includes('wrong-key-0123456789'), refused.detail);
let ocHeaders = {};
const ocCheck = await checkEndpoint({
  protocol: 'openai',
  endpoint: 'https://opencode.ai/inference/go/openai/v1',
  apiKey: KEY,
  model: 'm1',
  fetchImpl: async (_url, init) => {
    ocHeaders = init.headers;
    return new Response(JSON.stringify({ id: 'ok' }), { status: 200 });
  },
});
check('checkEndpoint sends x-opencode-session and user-agent for opencode.ai endpoints', ocCheck.ok && /^ses_[0-9a-f]{24}$/.test(ocHeaders['x-opencode-session'] ?? '') && Boolean(ocHeaders['user-agent']), JSON.stringify(ocHeaders));
const listing = createServer((req, res) => {
  const ok = req.headers.authorization === `Bearer ${KEY}` || req.headers['x-api-key'] === KEY;
  let status = 200;
  let body = {};
  if (!ok) [status, body] = [401, { error: { message: 'no' } }];
  else if (req.url === '/v1/models') body = { object: 'list', data: [{ id: 'b-model', context_length: 1048576 }, { id: 'a-model' }] };
  else if (req.url.startsWith('/anthropic/v1/models')) body = { data: [{ id: 'a-model' }, { id: 'c-model' }] };
  else status = 404;
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
});
await new Promise((r) => listing.listen(0, '127.0.0.1', r));
const lb = `http://127.0.0.1:${listing.address().port}`;
const both = await discoverModels({ endpoints: { openai: `${lb}/v1`, anthropic: `${lb}/anthropic` }, apiKey: KEY });
check('discovery lists the models of every endpoint once, sorted', both.models.join() === 'a-model,b-model,c-model' && !Object.keys(both.errors).length, JSON.stringify(both));
const partly = await discoverModels({ endpoints: { openai: `${lb}/v1`, anthropic: `${lb}/nothing` }, apiKey: KEY });
check('an endpoint with no listing is reported and the other still counts', partly.models.length === 2 && /HTTP 404/.test(partly.errors.anthropic ?? ''), JSON.stringify(partly));
const denied = await discoverModels({ endpoints: { openai: `${lb}/v1` }, apiKey: 'wrong-key-0123456789' });
check('a refused key gives no models and an error without the key', denied.models.length === 0 && /no/.test(denied.errors.openai) && !JSON.stringify(denied).includes('wrong-key'), JSON.stringify(denied));
check('a context length the listing states is returned for that model only', both.contexts['b-model'] === 1048576 && Object.keys(both.contexts).length === 1, JSON.stringify(both.contexts));
listing.close();

const ctxSaved = saveProvider({ id: 'ctx-demo', name: 'ctx', apiKey: KEY, endpoints: { openai: 'https://x.example/v1' }, models: ['big', 'small'], contexts: { big: 1_000_000, small: 5, gone: 9_999_999 } });
check('a context length is kept for a chosen model; nonsense and models not chosen are dropped', JSON.stringify(ctxSaved.contexts) === '{"big":1000000}', JSON.stringify(ctxSaved.contexts));
const kept = saveProvider({ id: 'ctx-demo', name: 'ctx', apiKey: '', endpoints: { openai: 'https://x.example/v1' }, models: ['big', 'small'] });
check('saving without saying keeps what was there', kept.contexts.big === 1_000_000);
const piApplied = getDriver('pi').provider.apply({ provider: { id: 'ctx-demo', apiKey: KEY, models: ['big', 'small'], contexts: { big: 1_000_000 } }, endpoint: 'https://x.example/v1', model: 'big', dir: '/tmp/x' });
const piModels = JSON.parse(piApplied.files.find((x) => x.name === 'models.json').content).providers['ctx-demo'].models;
check("pi's models carry the context length, and a model without one is left to pi's default", piModels[0].contextWindow === 1_000_000 && piModels[1].contextWindow === undefined, JSON.stringify(piModels));
const kimiApplied = getDriver('kimi').provider.apply({ provider: { id: 'ctx-demo', apiKey: KEY, models: ['big', 'small'], contexts: { big: 1_000_000 } }, endpoint: 'https://x.example/v1', model: 'big', dir: '/tmp/x' });
const kimiToml = kimiApplied.files.find((x) => x.name === 'config.toml').content;
check("kimi's config.toml carries the context length, and defaults when none is given", kimiToml.includes('max_context_size = 1000000') && kimiToml.includes('max_context_size = 262144'), kimiToml);
const codexInst = buildInstance({ id: 'ctx-codex', type: 'codex', cwd: dir, provider: { id: 'ctx-demo', model: 'big' } });
codexInst.sessionId = 'S-ctx';
codexInst.tracker.onUpdate({ sessionUpdate: 'usage_update', used: 100_000, size: 258_400 }, 'S-ctx');
const codexCtx = contextOf(codexInst);
check("an executor's context percent uses the provider's configured window instead of codex's 258K fallback", codexCtx?.size === 1_000_000 && codexCtx?.percent === 10, JSON.stringify(codexCtx));

server.close();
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
check(
  'corrupt providers.json refuses saveProvider instead of silently wiping existing providers',
  /unreadable|refusing to overwrite/.test(throws(() => saveProvider({ ...spec, id: 'safe-new' })) ?? ''),
);
writeFileSync(process.env.AGENTD_PROVIDERS_FILE, '{"schema":1,"providers":{}}\n', 'utf8');
try {
  rmSync(dir, { recursive: true, force: true });
} catch {
}
console.log(process.exitCode ? '\n=> ✗ PROVIDERS BROKEN' : '\n=> ✓ PROVIDERS OK');
