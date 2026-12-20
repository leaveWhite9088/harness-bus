import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { RULES_IN_PROMPT, contextWindowOf, defineDriver, openCodeHeaders, packageDir, parseToml, providerModels, resolveDirSpec, unquoteToml } from '../shared/index.mjs';

const PKG = '@moonshot-ai/kimi-code';
const OFFICIAL_KIMI_RE = /^https?:\/\/(?:api\.moonshot\.(?:cn|ai)|api\.kimi\.(?:com|ai))(?:\/|$)/i;
const KIMI_EFFORTS = ['low', 'medium', 'high', 'max'];
const KIMI_EFFORT_SET = new Set(KIMI_EFFORTS);
const KIMI_SUPPORT_EFFORTS_LINE = `support_efforts = [${KIMI_EFFORTS.map((e) => JSON.stringify(e)).join(', ')}]`;

function kimiHomeOf(env = null) {
  const merged = { ...process.env };
  for (const [k, v] of Object.entries(env ?? {})) {
    if (v != null && String(v).trim()) merged[k] = v;
  }
  return resolveDirSpec(driver.auth.dir, merged, homedir());
}

function readKimiEndpointInfo(opts = {}) {
  const file = opts.file || join(kimiHomeOf(opts.env), 'config.toml');
  const parsed = parseToml(file);
  if (!parsed) return { mode: 'official' };
  const providerUrls = {};
  const modelMeta = {};
  for (const [sec, kv] of parsed.sections) {
    const pm = /^providers\.(.+)$/.exec(sec);
    if (pm && kv.base_url) providerUrls[unquoteToml(pm[1])] = kv.base_url;
    const mm = /^models\.(.+)$/.exec(sec);
    if (mm) modelMeta[unquoteToml(mm[1])] = kv;
  }
  const defaultModel = parsed.root.default_model || null;
  const activeProvider = parsed.root.default_provider || (defaultModel ? modelMeta[defaultModel]?.provider : null) || null;
  const baseUrl = activeProvider ? (providerUrls[activeProvider] || null) : null;
  if (!baseUrl || OFFICIAL_KIMI_RE.test(baseUrl)) return { mode: 'official' };
  const resolvedModel = (defaultModel && modelMeta[defaultModel]?.model) || defaultModel;
  return { mode: 'custom', baseUrl, ...(resolvedModel ? { models: { default: resolvedModel } } : {}) };
}

function findWireFile(sessionId, env = {}) {
  if (!sessionId) return null;
  const home = kimiHomeOf(env);
  const sessionsRoot = join(home, 'sessions');
  if (!existsSync(sessionsRoot)) return null;
  try {
    for (const wd of readdirSync(sessionsRoot)) {
      const wire = join(sessionsRoot, wd, sessionId, 'agents', 'main', 'wire.jsonl');
      if (existsSync(wire)) return { home, wire };
    }
  } catch {}
  return null;
}

function readWireLines(file) {
  try {
    return readFileSync(file, 'utf8').trim().split('\n');
  } catch {
    return null;
  }
}

function readMaxContextSize(home) {
  const parsed = parseToml(join(home, 'config.toml'));
  if (!parsed) return 262144;
  const parseSize = (v) => {
    const n = Number(v);
    return Number.isFinite(n) && n >= 1000 ? n : null;
  };
  const defaultModel = parsed.root.default_model || null;
  const topMax = parseSize(parsed.root.max_context_size);
  let firstModelMax = null;
  const modelMaxBySection = {};
  const sectionModelId = {};
  for (const [sec, kv] of parsed.sections) {
    const mm = /^models\.(.+)$/.exec(sec);
    if (!mm) continue;
    const secKey = unquoteToml(mm[1]);
    if (kv.model) sectionModelId[secKey] = kv.model;
    const n = parseSize(kv.max_context_size);
    if (n !== null) {
      modelMaxBySection[secKey] = n;
      if (firstModelMax === null) firstModelMax = n;
    }
  }
  if (defaultModel) {
    if (modelMaxBySection[defaultModel] != null) return modelMaxBySection[defaultModel];
    for (const [secKey, modelId] of Object.entries(sectionModelId)) {
      if (modelId === defaultModel && modelMaxBySection[secKey] != null) return modelMaxBySection[secKey];
    }
  }
  return topMax ?? firstModelMax ?? 262144;
}

function parseKimiStatus(stdout, stderr, text = `${stdout}\n${stderr}`) {
  if (/no providers configured/i.test(text)) {
    return { state: 'unauthenticated', detail: '该 CLI 未配置任何模型渠道（未登录）' };
  }
  const providers = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => /\btype=/.test(l) || /\bsource=/.test(l));
  if (providers.length) {
    return { state: 'authenticated', detail: `该 CLI 已配置 ${providers.length} 个可用渠道` };
  }
  return { state: 'unknown', detail: '该 CLI 没有给出可判读的渠道列表' };
}

const driver = defineDriver('kimi', {
  auth: {
    status: { parse: parseKimiStatus },
  },

  launch(install) {
    const missing = [];
    const dir = packageDir(install, PKG, missing);
    return {
      cmd: install.node,
      args: [`${dir}/dist/main.mjs`, 'acp'],
      env: { KIMI_CODE_NO_AUTO_UPDATE: '1', KIMI_CODE_TRUST_WORKSPACE: '1' },
      missing,
    };
  },

  endpointInfo: readKimiEndpointInfo,

  provider: {
    apply({ provider, endpoint, model, effort = null, dir }) {
      const models = providerModels(provider, model);
      const exact = model || models[0] || null;
      const q = (s) => JSON.stringify(String(s));
      const cleanReqEffort = String(effort ?? '').trim().toLowerCase();
      const concreteReqEffort = KIMI_EFFORT_SET.has(cleanReqEffort) ? cleanReqEffort : null;
      const extraHeaders = Object.entries(openCodeHeaders(endpoint, `${provider.id}:${dir || ''}`));
      const lines = [
        `default_provider = ${q(provider.id)}`,
        ...(exact ? [`default_model = ${q(exact)}`] : []),
        '',
        '[model_catalog]',
        'refresh_on_start = false',
        '',
        `[providers.${q(provider.id)}]`,
        'type = "openai"',
        `base_url = ${q(endpoint)}`,
        'api_key_env = "SCAFFOLD_PROVIDER_KEY"',
        ...(extraHeaders.length
          ? [`custom_headers = { ${extraHeaders.map(([k, v]) => `${q(k)} = ${q(v)}`).join(', ')} }`]
          : []),
        '',
        ...models.flatMap((m) => {
          const emitDefaultEffort = Boolean(concreteReqEffort && (!exact || m === exact));
          return [
            `[models.${q(m)}]`,
            `provider = ${q(provider.id)}`,
            `model = ${q(m)}`,
            `max_context_size = ${contextWindowOf(provider, m, 262144)}`,
            'capabilities = ["image_in", "thinking"]',
            KIMI_SUPPORT_EFFORTS_LINE,
            ...(emitDefaultEffort ? [`default_effort = ${q(concreteReqEffort)}`] : []),
            '',
          ];
        }),
      ];
      return {
        env: { KIMI_CODE_HOME: dir, SCAFFOLD_PROVIDER_KEY: provider.apiKey },
        args: [],
        files: [{ name: 'config.toml', content: lines.join('\n') }],
        model: exact ?? null,
      };
    },
  },

  turnError({ sessionId, env = {}, sinceMs = 0 }) {
    const found = findWireFile(sessionId, env);
    if (!found) return null;
    const lines = readWireLines(found.wire);
    if (!lines) return null;
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      const line = lines[i];
      if (!line || !line.includes('"turn.ended"')) continue;
      let rec;
      try {
        rec = JSON.parse(line);
      } catch {
        continue;
      }
      if (rec?.type !== 'turn.ended') continue;
      if (sinceMs && rec.time && rec.time < sinceMs - 1000) return null;
      if (rec.reason === 'failed' && rec.error?.message) {
        const e = env ?? {};
        const secrets = [e.SCAFFOLD_PROVIDER_KEY, e.KIMI_API_KEY, e.MOONSHOT_API_KEY].filter((s) => s && String(s).length > 6);
        let msg = String(rec.error.message);
        for (const secret of secrets) msg = msg.split(String(secret)).join('***');
        return msg;
      }
      return null;
    }
    return null;
  },

  activeTurn({ sessionId, env = {} }) {
    const found = findWireFile(sessionId, env);
    if (!found) return null;
    const lines = readWireLines(found.wire);
    if (!lines) return null;
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      const line = lines[i];
      if (!line || (!line.includes('"turn.') && !line.includes('"prompt.aborted"'))) continue;
      let rec;
      try {
        rec = JSON.parse(line);
      } catch {
        continue;
      }
      if (rec?.type === 'turn.ended' || rec?.type === 'prompt.aborted') return null;
      if (rec?.type === 'turn.prompt' || rec?.type === 'turn.started') {
        return { active: true, promptId: rec.promptId ?? null, trigger: rec.trigger ?? null, time: rec.time ?? null };
      }
    }
    return null;
  },

  sessionUsage({ sessionId, env = {} }) {
    const found = findWireFile(sessionId, env);
    if (!found) return null;
    const lines = readWireLines(found.wire);
    if (!lines) return null;
    let used = null;
    let compactions = 0;
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i];
      if (!line || (!line.includes('token_counting.') && !line.includes('compaction.'))) continue;
      let rec;
      try {
        rec = JSON.parse(line);
      } catch {
        continue;
      }
      if ((rec?.type === 'token_counting.measured' || rec?.type === 'token_counting.turn_recorded') && Number(rec.tokens) > 0) {
        used = Number(rec.tokens);
      } else if (rec?.type === 'compaction.completed' || rec?.type === 'compaction.succeeded' || rec?.type === 'compaction.done') {
        compactions += 1;
      }
    }
    return used ? { used, size: readMaxContextSize(found.home), compactions } : null;
  },

  // Kimi Code ACP may omit explicit `completed` updates for read-only tools before starting the next generation turn.
  implicitToolCompletion: true,

  rules() {
    return RULES_IN_PROMPT;
  },
});

export default driver;
