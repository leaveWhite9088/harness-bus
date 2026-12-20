import { callerMeta, findDisallowedSubFlags, readStdinText, splitListArg, strVal, withDaemon } from './common.mjs';
import {
  formatEndpointSummary,
  formatModelWithCtx,
  formatProviderDiscover,
  formatProviderList,
  formatProviderShow,
  formatProviderTest,
} from './format.mjs';

const VALID_PROTOCOLS = new Set(['openai', 'anthropic']);

const PROVIDER_WRITE_FLAGS = [
  'id', 'name', 'base-url', 'url', 'openai', 'anthropic', 'protocol',
  'api-key', 'api-key-env', 'api-key-stdin', 'models', 'contexts', 'context',
  'max-outputs', 'max-output', 'types', 'discover', 'test', 'model',
];
const PROVIDER_UPDATE_FLAGS = [
  ...PROVIDER_WRITE_FLAGS,
  'add-models', 'remove-models', 'add-types', 'remove-types', 'clear-openai', 'clear-anthropic',
];
const PROVIDER_SUB_FLAGS = {
  help: new Set(),
  list: new Set(),
  ls: new Set(),
  show: new Set(['id']),
  get: new Set(['id']),
  remove: new Set(['id']),
  rm: new Set(['id']),
  test: new Set(['id', 'model', 'types']),
  discover: new Set(['id', 'base-url', 'url', 'openai', 'anthropic', 'protocol', 'api-key', 'api-key-env', 'api-key-stdin']),
  probe: new Set(['id', 'base-url', 'url', 'openai', 'anthropic', 'protocol', 'api-key', 'api-key-env', 'api-key-stdin']),
  add: new Set(PROVIDER_WRITE_FLAGS),
  save: new Set(PROVIDER_WRITE_FLAGS),
  update: new Set(PROVIDER_UPDATE_FLAGS),
  set: new Set(PROVIDER_UPDATE_FLAGS),
  edit: new Set(PROVIDER_UPDATE_FLAGS),
};

function usageError(message) {
  const err = new Error(message);
  err.exitCode = 2;
  return err;
}

const splitList = (raw) => splitListArg(raw, { unique: true });

function scrubSecret(text, secrets = []) {
  return [...secrets]
    .filter((s) => s && String(s).length > 6)
    .reduce((out, s) => out.split(String(s)).join('***'), String(text ?? ''));
}

function parseTokenSize(raw, { label, min, max, rangeText, example }) {
  const s = String(raw ?? '').trim().toLowerCase();
  if (!s || s === '0' || s === 'none' || s === 'clear' || s === 'off') return 0;
  const m = /^(\d+(?:\.\d+)?)\s*([km]?)$/.exec(s);
  if (!m) throw new Error(`${label}格式无效: "${raw}"（示例: ${example}；设 0 可清除）`);
  const mult = m[2] === 'm' ? 1_000_000 : m[2] === 'k' ? 1000 : 1;
  const val = Math.round(Number(m[1]) * mult);
  if (!Number.isFinite(val) || val < min || val > max) {
    throw new Error(`${label}超出范围: "${raw}"（需在 ${rangeText} 之间，或设 0 清除）`);
  }
  return val;
}

function parseTokenMap(raw, { flag, parseSize, example }) {
  const out = {};
  const normalized = String(raw ?? '')
    .replace(/\s*=\s*/g, '=')
    .replace(/(\d)\s+([km])(?=$|[,\s])/gi, '$1$2');
  const items = splitListArg(normalized);
  for (const item of items) {
    const eq = item.lastIndexOf('=');
    if (eq <= 0 || eq === item.length - 1) {
      throw new Error(`${flag} 格式无效: "${item}"（应为 "模型名=大小"，例如 ${example}）`);
    }
    const model = item.slice(0, eq).trim();
    const size = parseSize(item.slice(eq + 1));
    if (!model) throw new Error(`${flag} 缺少模型名: "${item}"`);
    out[model] = size;
  }
  return out;
}

export function parseContextSize(raw) {
  return parseTokenSize(raw, { label: '上下文大小', min: 1000, max: 1e8, rangeText: '1K–100M', example: '128000、200K、1M' });
}

export function parseContextMap(raw) {
  return parseTokenMap(raw, { flag: '--contexts', parseSize: parseContextSize, example: 'glm-4.7=200k,gpt-5=1m' });
}

export function parseMaxOutputSize(raw) {
  return parseTokenSize(raw, { label: '输出上限', min: 256, max: 1e7, rangeText: '256–10M', example: '8192、32K、64K' });
}

export function parseMaxOutputMap(raw) {
  return parseTokenMap(raw, { flag: '--max-outputs', parseSize: parseMaxOutputSize, example: 'glm-4.7=64k,deepseek-r1=32k' });
}

function slugFromHint(hint, endpoints = {}, taken = []) {
  const clean = (s) =>
    String(s ?? '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 28);
  let base = clean(hint);
  if (!base) {
    const firstUrl = endpoints.openai || endpoints.anthropic || '';
    try {
      base = clean(new URL(firstUrl).hostname);
    } catch {
      base = '';
    }
  }
  if (!base) base = 'provider';
  let id = base;
  for (let n = 2; taken.includes(id); n += 1) {
    id = `${base.slice(0, 28 - String(n).length - 1)}-${n}`;
  }
  return id;
}

function resolveEndpoints(flags) {
  const endpoints = {};
  if (flags.openai === true) throw new Error('--openai 需要提供接口地址');
  if (flags.anthropic === true) throw new Error('--anthropic 需要提供接口地址');
  if (flags['base-url'] === true || flags.url === true) throw new Error('--base-url 需要提供接口地址');
  if (flags.protocol === true) throw new Error('--protocol 需要指定 openai 或 anthropic');
  if (flags.openai !== undefined) endpoints.openai = String(flags.openai).trim();
  if (flags.anthropic !== undefined) endpoints.anthropic = String(flags.anthropic).trim();

  const baseUrlRaw = flags['base-url'] !== undefined ? String(flags['base-url']).trim() : flags.url !== undefined ? String(flags.url).trim() : '';
  const explicitProto = flags.protocol !== undefined ? String(flags.protocol).trim().toLowerCase() : null;
  if (explicitProto !== null && !VALID_PROTOCOLS.has(explicitProto)) {
    throw usageError(`--protocol 仅支持 openai 或 anthropic，收到: "${flags.protocol}"`);
  }
  if (explicitProto !== null && !baseUrlRaw) {
    const otherProto = explicitProto === 'openai' ? 'anthropic' : 'openai';
    if (endpoints[otherProto] && !endpoints[explicitProto]) {
      throw usageError(`参数冲突：--protocol ${explicitProto} 与 --${otherProto} 协议不一致（--protocol 仅配合 --base-url 使用）。`);
    }
  }

  let inferredProtocol = null;
  if (baseUrlRaw) {
    const proto = explicitProto || (/\/anthropic(?:\/|$)/i.test(baseUrlRaw) ? 'anthropic' : 'openai');
    if (endpoints[proto]) throw usageError(`参数冲突：--base-url 与 --${proto} 不能同时指定`);
    endpoints[proto] = baseUrlRaw;
    inferredProtocol = proto;
  }
  return { endpoints, inferredProtocol };
}

async function resolveApiKey(flags, readStdin) {
  if (flags['api-key'] === true) throw new Error('--api-key 需要提供密钥值');
  if (flags['api-key-env'] === true) throw new Error('--api-key-env 需要指定环境变量名');
  const hasDirect = flags['api-key'] !== undefined;
  const hasEnv = flags['api-key-env'] !== undefined;
  const hasStdin = Boolean(flags['api-key-stdin']);
  if (Number(hasDirect) + Number(hasEnv) + Number(hasStdin) > 1) {
    throw new Error('--api-key、--api-key-env 与 --api-key-stdin 只能三选一');
  }
  let apiKey = null;
  let source = null;
  if (hasDirect) {
    apiKey = String(flags['api-key']).trim();
    if (!apiKey) throw new Error('--api-key 不能为空');
    source = 'flag';
  } else if (hasEnv) {
    const varName = String(flags['api-key-env']).trim();
    if (!varName) throw new Error('--api-key-env 需要指定环境变量名');
    apiKey = String(process.env[varName] ?? '').trim();
    if (!apiKey) throw new Error(`环境变量 "${varName}" 未设置或为空`);
    source = 'env';
  } else if (hasStdin) {
    apiKey = String((await readStdin()) ?? '').replace(/[\r\n]+$/, '').trim();
    if (!apiKey) throw new Error('从标准输入未读取到有效的 API Key');
    source = 'stdin';
  }
  if (apiKey?.startsWith('!')) throw new Error('API Key 不能以 "!" 开头');
  return { apiKey, source };
}

function summarizeSavedProvider(saved, { isUpdate = false, keySource = null, discoveredCount = null, discoveredAdded = 0 } = {}) {
  const models = (saved.models ?? []).map((m) => formatModelWithCtx(m, saved.contexts, saved.maxOutputs));
  const lines = [
    `${isUpdate ? '已更新' : '已保存'}第三方渠道 "${saved.id}"${saved.name && saved.name !== saved.id ? ` (${saved.name})` : ''} (key=${saved.keyHint || '已脱敏'})`,
    `  地址: ${formatEndpointSummary(saved.endpoints, '(无)')}`,
    `  模型 (${models.length}): ${models.join(', ') || '(无)'}`,
    `  启用 CLI: ${(saved.types ?? []).join(', ') || '(无)'}`,
  ];
  if (discoveredCount != null) {
    lines.push(`  自动探测: 已从远端识别 ${discoveredCount} 个模型${discoveredAdded > 0 ? `（合并新增 ${discoveredAdded} 个）` : ''}`);
  }
  if (saved.detachedThreads?.length) {
    lines.push(`  已自动解绑会话 (${saved.detachedThreads.length}): ${saved.detachedThreads.join(', ')}（下次启用时将提示重选渠道和模型）`);
  }
  if (keySource === 'flag') {
    lines.push('安全提示: 密钥已脱敏落盘；日常也可通过 --api-key-env <环境变量>、--api-key-stdin 或 "hbus ui" 本地表单录入。');
  }
  return lines.join('\n');
}

function parseExplicitContexts(flags) {
  const raw = [strVal(flags.contexts), strVal(flags.context)].filter(Boolean).join(',');
  return raw ? parseContextMap(raw) : {};
}

function parseExplicitMaxOutputs(flags) {
  const raw = [strVal(flags['max-outputs']), strVal(flags['max-output'])].filter(Boolean).join(',');
  return raw ? parseMaxOutputMap(raw) : {};
}

function applySizeOverrides(map, explicit) {
  for (const [m, sz] of Object.entries(explicit)) {
    if (sz > 0) map[m] = sz;
    else delete map[m];
  }
}

function patchListFlag(existing, name, replaceVal, addVal, removeVal) {
  const hasReplace = replaceVal !== undefined && replaceVal !== true;
  const hasAdd = addVal !== undefined && addVal !== true;
  const hasRemove = removeVal !== undefined && removeVal !== true;
  if (hasReplace && (hasAdd || hasRemove)) {
    throw new Error(`--${name} 不能与 --add-${name} / --remove-${name} 同时使用`);
  }
  let list = hasReplace ? splitList(replaceVal) : [...(existing ?? [])];
  if (hasAdd) list = [...new Set([...list, ...splitList(addVal)])];
  if (hasRemove) {
    const drop = new Set(splitList(removeVal));
    list = list.filter((x) => !drop.has(x));
  }
  return { list, replaced: hasReplace, touched: hasReplace || hasAdd || hasRemove };
}

function hasTestFailure(testRes) {
  const rows = testRes?.results ?? [];
  const failed = rows.filter((r) => !r.ok && !r.skipped);
  if (failed.length > 0) return true;
  const passed = rows.filter((r) => r.ok).length;
  const eps = Object.values(testRes?.endpoints ?? {});
  return passed === 0 && eps.length > 0 && eps.every((e) => !e.ok);
}

export function providerHelpText() {
  return [
    'hbus provider — 第三方兼容渠道管理（进程级无痕隔离，绝不修改宿主全局配置）',
    '',
    '子命令:',
    '  hbus provider list [--json]',
    '      查看全部已配置渠道，以及支持第三方渠道的原生 CLI 与对应协议。',
    '',
    '  hbus provider show <id> [--json]',
    '      查看单个渠道的完整详情、模型上下文窗口、各 CLI 适配矩阵与占用会话。',
    '',
    '  hbus provider discover [id] [--openai <url>] [--anthropic <url>] [--base-url <url> [--protocol openai|anthropic]]',
    '                              [--api-key <key> | --api-key-env <VAR> | --api-key-stdin] [--json]',
    '      探测远端可用模型与上下文长度。配置前可直接传地址与密钥；已配渠道只需传 <id>。',
    '',
    '  hbus provider add [id] [--id <id>] [--name <名称>] [--openai <url>] [--anthropic <url>]',
    '                         [--base-url <url> [--protocol openai|anthropic]]',
    '                         (--api-key <key> | --api-key-env <VAR> | --api-key-stdin)',
    '                         (--models m1,m2 | --discover) [--contexts m1=200k,m2=1m]',
    '                         [--max-outputs m1=64k,m2=32k] [--types claude,codex,dsh] [--test] [--json]',
    '      新增或覆盖第三方渠道。支持 --discover 自动拉取模型、上下文与输出上限，--test 保存后立即实测。',
    '',
    '  hbus provider update <id> [--name <名称>] [--openai <url>] [--anthropic <url>] [--base-url <url>]',
    '                            [--clear-openai] [--clear-anthropic]',
    '                            [--api-key <key> | --api-key-env <VAR> | --api-key-stdin]',
    '                            [--models m1,m2 | --add-models m3 | --remove-models m1]',
    '                            [--contexts m1=200k,m2=0] [--max-outputs m1=64k,m2=0] [--discover]',
    '                            [--types a,b | --add-types c | --remove-types d] [--test] [--json]',
    '      增量更新已有渠道（未传字段与原密钥自动保留，绝不误清空；--max-outputs 可调整或设 0 清除单次最大输出词元数）。',
    '',
    '  hbus provider test <id> [--model <id>] [--types claude,codex] [--json]',
    '      先做接口预检，再按各启用 CLI 真实隔离进程端到端实测连通性。',
    '',
    '  hbus provider remove <id> [--json]',
    '      删除指定渠道（空闲绑定会话将自动解绑，并在下次启用时提示重选供应商和模型；忙碌中则拒绝删除）。',
    '',
    '常用示例:',
    '  hbus provider discover --openai https://relay.example/v1 --api-key-env RELAY_KEY',
    '  hbus provider add my-relay --openai https://relay.example/v1 --api-key-env RELAY_KEY --discover --test',
    '  hbus provider update my-relay --add-models deepseek-reasoner --contexts deepseek-reasoner=128k',
    '  hbus run --cli codex --provider my-relay --model gpt-5 "审查这段逻辑"',
  ].join('\n');
}

export async function runProviderCli({
  cmd,
  rest,
  flags,
  io,
  print,
  withDaemon: runDaemon = withDaemon,
  callerMeta: getMeta = callerMeta,
  readStdin = readStdinText,
}) {
  if (cmd && cmd !== 'provider') return null;
  const sub = rest[0] || 'list';
  const secrets = [];
  const pickId = (flagFirst = false) =>
    flagFirst ? strVal(flags.id).trim() || String(rest[1] ?? '').trim() : String(rest[1] ?? '').trim() || strVal(flags.id).trim();
  const finishSaved = async (saved, summaryOpts, testTypes = null) => {
    if (flags.test) {
      const testRes = await runDaemon((c) =>
        c.call('provider.test', {
          id: saved.id,
          ...(strVal(flags.model) ? { model: String(flags.model) } : {}),
          ...(testTypes?.length ? { types: testTypes } : {}),
          ...getMeta(),
        }),
      );
      print({ ...saved, test: testRes }, `${summarizeSavedProvider(saved, summaryOpts)}\n\n${formatProviderTest(testRes)}`);
      return hasTestFailure(testRes) ? 1 : 0;
    }
    print(saved, summarizeSavedProvider(saved, summaryOpts));
    return 0;
  };

  try {
    if (sub === 'help' || sub === '--help' || sub === '-h') {
      const text = providerHelpText();
      print(
        { ok: true, command: 'provider', subcommands: ['list', 'show', 'discover', 'add', 'update', 'test', 'remove', 'help'], help: text },
        text,
      );
      return 0;
    }

    if (Object.hasOwn(PROVIDER_SUB_FLAGS, sub)) {
      const bad = findDisallowedSubFlags(flags, PROVIDER_SUB_FLAGS[sub]);
      if (bad.length) {
        const hint =
          sub === 'list' || sub === 'ls'
            ? '；如需新增渠道请使用 "hbus provider add ..."，探测模型请使用 "hbus provider discover ..."'
            : '';
        io.err(`子命令 "hbus provider ${sub}" 不支持参数: ${bad.map((k) => `--${k}`).join(', ')}${hint}。运行 "hbus provider --help" 查看用法。`);
        return 2;
      }
    }

    if (sub === 'list' || sub === 'ls') {
      const res = await runDaemon((c) => c.call('provider.list', { ...getMeta() }));
      print(res, formatProviderList(res));
      return 0;
    }

    if (sub === 'show' || sub === 'get') {
      const id = pickId();
      if (!id) {
        io.err('请指定要查看的渠道 id，例如: hbus provider show my-relay');
        return 2;
      }
      const res = await runDaemon((c) => c.call('provider.list', { ...getMeta() }));
      const found = (res.providers ?? []).find((p) => p.id === id);
      if (!found) {
        const known = (res.providers ?? []).map((p) => p.id).join(', ');
        io.err(`未找到渠道 "${id}"${known ? `；已有渠道: ${known}` : '（当前尚无已配置渠道）'}`);
        return 1;
      }
      print(found, formatProviderShow(found));
      return 0;
    }

    if (sub === 'discover' || sub === 'probe') {
      const id = pickId(true);
      const { endpoints } = resolveEndpoints(flags);
      const { apiKey } = await resolveApiKey(flags, readStdin);
      if (apiKey) secrets.push(apiKey);
      if (!id && (!Object.keys(endpoints).length || !apiKey)) {
        io.err('用法: hbus provider discover [已有渠道id] [--openai <url> | --anthropic <url> | --base-url <url>] [--api-key <key> | --api-key-env <VAR> | --api-key-stdin]');
        return 2;
      }
      const res = await runDaemon((c) =>
        c.call('provider.discover', {
          ...(id ? { id } : {}),
          ...(Object.keys(endpoints).length ? { endpoints } : {}),
          ...(apiKey ? { apiKey } : {}),
          ...getMeta(),
        }),
      );
      print(res, formatProviderDiscover(res, { id: id || null, endpoints }));
      return (res?.models?.length ?? 0) === 0 && Object.keys(res?.errors ?? {}).length > 0 ? 1 : 0;
    }

    if (sub === 'add' || sub === 'save') {
      const explicitId = pickId(true);
      const { endpoints } = resolveEndpoints(flags);
      const { apiKey, source: keySource } = await resolveApiKey(flags, readStdin);
      if (apiKey) secrets.push(apiKey);
      if (!explicitId && !Object.keys(endpoints).length) {
        io.err('用法: hbus provider add [id] --openai <url>|--anthropic <url>|--base-url <url> --api-key <key> (--models m1,m2 | --discover) [--types codex,dsh] [--test]');
        return 2;
      }

      let id = explicitId;
      if (!id) {
        const listed = await runDaemon((c) => c.call('provider.list', { ...getMeta() }));
        id = slugFromHint(strVal(flags.name), endpoints, (listed.providers ?? []).map((p) => p.id));
      }

      let models = strVal(flags.models) ? splitList(flags.models) : [];
      const explicitContexts = parseExplicitContexts(flags);
      const explicitMaxOutputs = parseExplicitMaxOutputs(flags);
      let contexts = {};
      let maxOutputs = {};
      let discoveredCount = null;

      if (flags.discover) {
        const disc = await runDaemon((c) =>
          c.call('provider.discover', {
            ...(explicitId ? { id: explicitId } : {}),
            ...(Object.keys(endpoints).length ? { endpoints } : {}),
            ...(apiKey ? { apiKey } : {}),
            ...getMeta(),
          }),
        );
        discoveredCount = (disc.models ?? []).length;
        if (!models.length) {
          if (!discoveredCount) {
            const errDetail = Object.entries(disc.errors ?? {}).map(([k, v]) => `${k}: ${v}`).join('; ');
            throw new Error(`远端未探测到可用模型${errDetail ? `（${errDetail}）` : ''}；请改用 --models m1,m2 手动指定`);
          }
          models = disc.models;
        }
        contexts = { ...(disc.contexts ?? {}) };
        maxOutputs = { ...(disc.maxOutputs ?? {}) };
      }

      applySizeOverrides(contexts, explicitContexts);
      applySizeOverrides(maxOutputs, explicitMaxOutputs);
      if (!models.length) {
        io.err('缺少模型列表：请传入 --models m1,m2，或加 --discover 自动从远端拉取可用模型。');
        return 2;
      }

      const types = strVal(flags.types) ? splitList(flags.types) : undefined;
      const saved = await runDaemon((c) =>
        c.call('provider.save', {
          id,
          name: strVal(flags.name).trim() || id,
          endpoints,
          ...(apiKey ? { apiKey } : {}),
          models,
          ...(Object.keys(contexts).length || Object.keys(explicitContexts).length ? { contexts } : {}),
          ...(Object.keys(maxOutputs).length || Object.keys(explicitMaxOutputs).length ? { maxOutputs } : {}),
          ...(types !== undefined ? { types } : {}),
          ...getMeta(),
        }),
      );
      return finishSaved(saved, { keySource, discoveredCount }, types);
    }

    if (sub === 'update' || sub === 'set' || sub === 'edit') {
      const id = pickId(true);
      if (!id) {
        io.err('用法: hbus provider update <id> [--name <名称>] [--openai <url>] [--anthropic <url>] [--api-key <key>] [--models ...|--add-models ...|--remove-models ...] [--contexts m=200k] [--max-outputs m=64k] [--types ...|--add-types ...|--remove-types ...] [--test]');
        return 2;
      }
      const { endpoints: deltaEndpoints } = resolveEndpoints(flags);
      if ((flags.openai !== undefined || deltaEndpoints.openai !== undefined) && flags['clear-openai']) {
        io.err('参数冲突：不能同时指定 OpenAI 端点与 --clear-openai。');
        return 2;
      }
      if ((flags.anthropic !== undefined || deltaEndpoints.anthropic !== undefined) && flags['clear-anthropic']) {
        io.err('参数冲突：不能同时指定 Anthropic 端点与 --clear-anthropic。');
        return 2;
      }

      const listed = await runDaemon((c) => c.call('provider.list', { ...getMeta() }));
      const existing = (listed.providers ?? []).find((p) => p.id === id);
      if (!existing) {
        io.err(`未找到渠道 "${id}"；如需新建请使用 "hbus provider add ${id} ..."。`);
        return 1;
      }

      const { apiKey, source: keySource } = await resolveApiKey(flags, readStdin);
      if (apiKey) secrets.push(apiKey);

      const nextEndpoints = { ...(existing.endpoints ?? {}), ...deltaEndpoints };
      if (flags['clear-openai']) delete nextEndpoints.openai;
      if (flags['clear-anthropic']) delete nextEndpoints.anthropic;

      const modelsPatch = patchListFlag(existing.models, 'models', flags.models, flags['add-models'], flags['remove-models']);
      const typesPatch = patchListFlag(existing.types, 'types', flags.types, flags['add-types'], flags['remove-types']);
      const nextModels = modelsPatch.list;
      const nextTypes = typesPatch.list;

      const explicitContexts = parseExplicitContexts(flags);
      const explicitMaxOutputs = parseExplicitMaxOutputs(flags);
      const nextContexts = { ...(existing.contexts ?? {}) };
      const nextMaxOutputs = { ...(existing.maxOutputs ?? {}) };
      let discoveredCount = null;
      let discoveredAdded = 0;
      if (flags.discover) {
        const disc = await runDaemon((c) =>
          c.call('provider.discover', { id, endpoints: nextEndpoints, ...(apiKey ? { apiKey } : {}), ...getMeta() }),
        );
        const remoteModels = Array.isArray(disc.models) ? disc.models : [];
        const discErrors = disc.errors && typeof disc.errors === 'object' ? Object.entries(disc.errors) : [];
        if (remoteModels.length === 0 && discErrors.length > 0) {
          const errDetail = discErrors.map(([k, v]) => `${k}: ${v}`).join('; ');
          throw new Error(`远端未探测到可用模型（${errDetail}）`);
        }
        discoveredCount = remoteModels.length;
        if (!modelsPatch.replaced) {
          const seen = new Set(nextModels);
          for (const m of remoteModels) {
            if (!seen.has(m)) {
              nextModels.push(m);
              seen.add(m);
              discoveredAdded += 1;
            }
          }
        }
        for (const m of nextModels) {
          if (!nextContexts[m] && disc.contexts?.[m]) nextContexts[m] = disc.contexts[m];
          if (!nextMaxOutputs[m] && disc.maxOutputs?.[m]) nextMaxOutputs[m] = disc.maxOutputs[m];
        }
      }
      applySizeOverrides(nextContexts, explicitContexts);
      applySizeOverrides(nextMaxOutputs, explicitMaxOutputs);

      const nextName = strVal(flags.name).trim() || existing.name;
      const touched =
        flags.name !== undefined ||
        Object.keys(deltaEndpoints).length > 0 ||
        Boolean(flags['clear-openai'] || flags['clear-anthropic']) ||
        Boolean(apiKey) ||
        modelsPatch.touched ||
        typesPatch.touched ||
        Object.keys(explicitContexts).length > 0 ||
        Object.keys(explicitMaxOutputs).length > 0 ||
        Boolean(flags.discover);

      if (!touched && !flags.test) {
        io.err('未指定任何修改项。例如: --api-key <新密钥>、--openai <新地址>、--add-models <模型>、--contexts m=200k、--max-outputs m=64k 或 --test。');
        return 2;
      }

      const saved = touched
        ? await runDaemon((c) =>
            c.call('provider.save', {
              id,
              name: nextName,
              endpoints: nextEndpoints,
              ...(apiKey ? { apiKey } : {}),
              models: nextModels,
              contexts: nextContexts,
              maxOutputs: nextMaxOutputs,
              types: nextTypes,
              ...getMeta(),
            }),
          )
        : existing;

      return finishSaved(saved, { isUpdate: true, keySource, discoveredCount, discoveredAdded });
    }

    if (sub === 'remove' || sub === 'rm') {
      const id = pickId();
      if (!id) {
        io.err('请指定要删除的渠道 id。');
        return 2;
      }
      const res = await runDaemon((c) => c.call('provider.remove', { id: String(id), ...getMeta() }));
      const detachedNote = res?.detachedThreads?.length
        ? `（已自动解绑 ${res.detachedThreads.length} 个会话，下次启用时将提示重选渠道和模型: ${res.detachedThreads.join(', ')}）`
        : '';
      print(res, `已移除渠道: ${id}${detachedNote}`);
      return 0;
    }

    if (sub === 'test') {
      const id = pickId();
      if (!id) {
        io.err('请指定要测试的渠道 id。');
        return 2;
      }
      const res = await runDaemon((c) =>
        c.call('provider.test', {
          id: String(id),
          ...(strVal(flags.model) ? { model: String(flags.model) } : {}),
          ...(strVal(flags.types) ? { types: splitList(flags.types) } : {}),
          ...getMeta(),
        }),
      );
      print(res, formatProviderTest(res));
      return hasTestFailure(res) ? 1 : 0;
    }

    io.err(`未知 provider 子命令: ${sub}。运行 "hbus provider --help" 查看可用子命令。`);
    return 2;
  } catch (err) {
    io.err(scrubSecret(err?.message ?? String(err), secrets));
    return err?.exitCode === 2 ? 2 : 1;
  }
}
