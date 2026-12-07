import {
  formatContextSize,
  formatProviderDiscover,
  formatProviderList,
  formatProviderShow,
  formatProviderTest,
} from './format.mjs';

const VALID_PROTOCOLS = new Set(['openai', 'anthropic']);

function splitList(raw) {
  return [...new Set(String(raw ?? '').split(/[,\s]+/).map((s) => s.trim()).filter(Boolean))];
}

function scrubSecret(text, secrets = []) {
  return [...secrets]
    .filter((s) => s && String(s).length > 6)
    .reduce((out, s) => out.split(String(s)).join('***'), String(text ?? ''));
}

export function parseContextSize(raw) {
  const s = String(raw ?? '').trim().toLowerCase();
  if (!s || s === '0' || s === 'none' || s === 'clear' || s === 'off') return 0;
  const m = /^(\d+(?:\.\d+)?)\s*([km]?)$/.exec(s);
  if (!m) throw new Error(`上下文大小格式无效: "${raw}"（示例: 128000、200K、1M；设 0 可清除）`);
  const mult = m[2] === 'm' ? 1_000_000 : m[2] === 'k' ? 1000 : 1;
  const val = Math.round(Number(m[1]) * mult);
  if (!Number.isFinite(val) || val < 1000 || val > 1e8) {
    throw new Error(`上下文大小超出范围: "${raw}"（需在 1K–100M 之间，或设 0 清除）`);
  }
  return val;
}

export function parseContextMap(raw) {
  const out = {};
  const items = String(raw ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  for (const item of items) {
    const eq = item.lastIndexOf('=');
    if (eq <= 0 || eq === item.length - 1) {
      throw new Error(`--contexts 格式无效: "${item}"（应为 "模型名=大小"，例如 glm-4.7=200k,gpt-5=1m）`);
    }
    const model = item.slice(0, eq).trim();
    const size = parseContextSize(item.slice(eq + 1));
    if (!model) throw new Error(`--contexts 缺少模型名: "${item}"`);
    out[model] = size;
  }
  return out;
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

  const baseUrlRaw = flags['base-url'] !== undefined
    ? String(flags['base-url']).trim()
    : flags.url !== undefined
      ? String(flags.url).trim()
      : '';

  if (flags.protocol !== undefined) {
    const p = String(flags.protocol).trim().toLowerCase();
    if (!VALID_PROTOCOLS.has(p)) {
      throw new Error(`--protocol 仅支持 openai 或 anthropic，收到: "${flags.protocol}"`);
    }
  }

  let inferredProtocol = null;
  if (baseUrlRaw) {
    const explicitProto = flags.protocol ? String(flags.protocol).trim().toLowerCase() : null;
    const proto = explicitProto || (/\/anthropic(?:\/|$)/i.test(baseUrlRaw) ? 'anthropic' : 'openai');
    if (endpoints[proto]) {
      throw new Error(`--base-url 与 --${proto} 不能同时指定`);
    }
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
  const count = Number(hasDirect) + Number(hasEnv) + Number(hasStdin);
  if (count > 1) {
    throw new Error('--api-key、--api-key-env 与 --api-key-stdin 只能三选一');
  }
  let apiKey = null;
  let source = null;
  if (hasDirect) {
    apiKey = String(flags['api-key']).trim();
    source = 'flag';
  } else if (hasEnv) {
    const varName = String(flags['api-key-env']).trim();
    if (!varName) throw new Error('--api-key-env 需要指定环境变量名');
    apiKey = String(process.env[varName] ?? '').trim();
    if (!apiKey) throw new Error(`环境变量 "${varName}" 未设置或为空`);
    source = 'env';
  } else if (hasStdin) {
    const raw = await readStdin();
    apiKey = String(raw ?? '').replace(/[\r\n]+$/, '').trim();
    if (!apiKey) throw new Error('从标准输入未读取到有效的 API Key');
    source = 'stdin';
  }
  if (apiKey && apiKey.startsWith('!')) {
    throw new Error('API Key 不能以 "!" 开头');
  }
  return { apiKey, source };
}

function summarizeSavedProvider(saved, { isUpdate = false, keySource = null, discoveredCount = null, discoveredAdded = 0 } = {}) {
  const models = (saved.models ?? []).map((m) => {
    const ctx = saved.contexts?.[m];
    return ctx ? `${m}(${formatContextSize(ctx)})` : m;
  });
  const endpoints = [
    saved.endpoints?.openai ? `openai=${saved.endpoints.openai}` : null,
    saved.endpoints?.anthropic ? `anthropic=${saved.endpoints.anthropic}` : null,
  ].filter(Boolean);
  const lines = [
    `${isUpdate ? '已更新' : '已保存'}第三方渠道 "${saved.id}"${saved.name && saved.name !== saved.id ? ` (${saved.name})` : ''} (key=${saved.keyHint || '已脱敏'})`,
    `  地址: ${endpoints.join(' | ') || '(无)'}`,
    `  模型 (${models.length}): ${models.join(', ') || '(无)'}`,
    `  启用 CLI: ${(saved.types ?? []).join(', ') || '(无)'}`,
  ];
  if (discoveredCount != null) {
    lines.push(`  自动探测: 已从远端识别 ${discoveredCount} 个模型${discoveredAdded > 0 ? `（合并新增 ${discoveredAdded} 个）` : ''}`);
  }
  if (saved.detachedThreads?.length) {
    lines.push(`  已自动解绑工作线 (${saved.detachedThreads.length}): ${saved.detachedThreads.join(', ')}（下次启用时将提示重选渠道和模型）`);
  }
  if (keySource === 'flag') {
    lines.push('安全提示: 密钥已脱敏落盘；日常也可通过 --api-key-env <环境变量>、--api-key-stdin 或 "hbus ui" 本地表单录入。');
  }
  return lines.join('\n');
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
    '      查看单个渠道的完整详情、模型上下文窗口、各 CLI 适配矩阵与占用工作线。',
    '',
    '  hbus provider discover [id] [--openai <url>] [--anthropic <url>] [--base-url <url> [--protocol openai|anthropic]]',
    '                              [--api-key <key> | --api-key-env <VAR> | --api-key-stdin] [--json]',
    '      探测远端可用模型与上下文长度。配置前可直接传地址与密钥；已配渠道只需传 <id>。',
    '',
    '  hbus provider add [id] [--id <id>] [--name <名称>] [--openai <url>] [--anthropic <url>]',
    '                         [--base-url <url> [--protocol openai|anthropic]]',
    '                         (--api-key <key> | --api-key-env <VAR> | --api-key-stdin)',
    '                         (--models m1,m2 | --discover) [--contexts m1=200k,m2=1m]',
    '                         [--types claude,codex,dsh] [--test] [--json]',
    '      新增或覆盖第三方渠道。支持 --discover 自动拉取模型及上下文，--test 保存后立即实测。',
    '',
    '  hbus provider update <id> [--name <名称>] [--openai <url>] [--anthropic <url>] [--base-url <url>]',
    '                            [--clear-openai] [--clear-anthropic]',
    '                            [--api-key <key> | --api-key-env <VAR> | --api-key-stdin]',
    '                            [--models m1,m2 | --add-models m3 | --remove-models m1]',
    '                            [--contexts m1=200k,m2=0] [--discover]',
    '                            [--types a,b | --add-types c | --remove-types d] [--test] [--json]',
    '      增量更新已有渠道（未传字段与原密钥自动保留，绝不误清空）。',
    '',
    '  hbus provider test <id> [--model <id>] [--types claude,codex] [--json]',
    '      先做接口预检，再按各启用 CLI 真实隔离进程端到端实测连通性。',
    '',
    '  hbus provider remove <id> [--json]',
    '      删除指定渠道（空闲绑定工作线将自动解绑，并在下次启用时提示重选供应商和模型；忙碌中则拒绝删除）。',
    '',
    '常用示例:',
    '  hbus provider discover --openai https://relay.example/v1 --api-key-env RELAY_KEY',
    '  hbus provider add my-relay --openai https://relay.example/v1 --api-key-env RELAY_KEY --discover --test',
    '  hbus provider update my-relay --add-models deepseek-reasoner --contexts deepseek-reasoner=128k',
    '  hbus run --cli codex --provider my-relay --model gpt-5 "审查这段逻辑"',
  ].join('\n');
}

export async function runProviderCli({ rest, flags, io, print, withDaemon, callerMeta, readStdin }) {
  const sub = rest[0] || 'list';
  const secrets = [];

  try {
    if (sub === 'help' || sub === '--help' || sub === '-h') {
      io.out(providerHelpText());
      return 0;
    }

    if (sub === 'list' || sub === 'ls') {
      const res = await withDaemon((c) => c.call('provider.list', { ...callerMeta() }));
      print(res, formatProviderList(res));
      return 0;
    }

    if (sub === 'show' || sub === 'get') {
      const id = rest[1] || (flags.id && flags.id !== true ? String(flags.id) : '');
      if (!id) {
        io.err('请指定要查看的渠道 id，例如: hbus provider show my-relay');
        return 2;
      }
      const res = await withDaemon((c) => c.call('provider.list', { ...callerMeta() }));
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
      const id = (flags.id && flags.id !== true ? String(flags.id) : '') || (rest[1] ? String(rest[1]) : '');
      const { endpoints } = resolveEndpoints(flags);
      const { apiKey } = await resolveApiKey(flags, readStdin);
      if (apiKey) secrets.push(apiKey);
      if (!id && (!Object.keys(endpoints).length || !apiKey)) {
        io.err('用法: hbus provider discover [已有渠道id] [--openai <url> | --anthropic <url> | --base-url <url>] [--api-key <key> | --api-key-env <VAR> | --api-key-stdin]');
        return 2;
      }
      const res = await withDaemon((c) =>
        c.call('provider.discover', {
          ...(id ? { id } : {}),
          ...(Object.keys(endpoints).length ? { endpoints } : {}),
          ...(apiKey ? { apiKey } : {}),
          ...callerMeta(),
        }),
      );
      print(res, formatProviderDiscover(res, { id: id || null, endpoints }));
      const hasErrors = Object.keys(res?.errors ?? {}).length > 0;
      return (res?.models?.length ?? 0) === 0 && hasErrors ? 1 : 0;
    }

    if (sub === 'add' || sub === 'save') {
      const explicitId = (flags.id && flags.id !== true ? String(flags.id).trim() : '') || (rest[1] ? String(rest[1]).trim() : '');
      const { endpoints } = resolveEndpoints(flags);
      const { apiKey, source: keySource } = await resolveApiKey(flags, readStdin);
      if (apiKey) secrets.push(apiKey);

      if (!explicitId && !Object.keys(endpoints).length) {
        io.err('用法: hbus provider add [id] --openai <url>|--anthropic <url>|--base-url <url> --api-key <key> (--models m1,m2 | --discover) [--types codex,dsh] [--test]');
        return 2;
      }

      let id = explicitId;
      if (!id) {
        const listed = await withDaemon((c) => c.call('provider.list', { ...callerMeta() }));
        const taken = (listed.providers ?? []).map((p) => p.id);
        id = slugFromHint(flags.name && flags.name !== true ? String(flags.name) : '', endpoints, taken);
      }

      let models = flags.models && flags.models !== true ? splitList(flags.models) : [];
      const explicitContexts = flags.contexts && flags.contexts !== true
        ? parseContextMap(flags.contexts)
        : flags.context && flags.context !== true
          ? parseContextMap(flags.context)
          : {};
      let contexts = {};
      let discoveredCount = null;

      if (flags.discover) {
        const disc = await withDaemon((c) =>
          c.call('provider.discover', {
            ...(explicitId ? { id: explicitId } : {}),
            ...(Object.keys(endpoints).length ? { endpoints } : {}),
            ...(apiKey ? { apiKey } : {}),
            ...callerMeta(),
          }),
        );
        discoveredCount = (disc.models ?? []).length;
        if (!models.length) {
          if (!discoveredCount) {
            const errDetail = Object.entries(disc.errors ?? {})
              .map(([k, v]) => `${k}: ${v}`)
              .join('; ');
            throw new Error(`远端未探测到可用模型${errDetail ? `（${errDetail}）` : ''}；请改用 --models m1,m2 手动指定`);
          }
          models = disc.models;
        }
        contexts = { ...(disc.contexts ?? {}) };
      }

      for (const [m, sz] of Object.entries(explicitContexts)) {
        if (sz > 0) contexts[m] = sz;
        else delete contexts[m];
      }

      if (!models.length) {
        io.err('缺少模型列表：请传入 --models m1,m2，或加 --discover 自动从远端拉取可用模型。');
        return 2;
      }

      const types = flags.types && flags.types !== true ? splitList(flags.types) : undefined;
      const spec = {
        id,
        name: flags.name && flags.name !== true ? String(flags.name).trim() : id,
        endpoints,
        ...(apiKey ? { apiKey } : {}),
        models,
        ...(Object.keys(contexts).length ? { contexts } : {}),
        ...(types !== undefined ? { types } : {}),
        ...callerMeta(),
      };
      const saved = await withDaemon((c) => c.call('provider.save', spec));

      if (flags.test) {
        const testRes = await withDaemon((c) =>
          c.call('provider.test', {
            id: saved.id,
            ...(flags.model && flags.model !== true ? { model: String(flags.model) } : {}),
            ...(types?.length ? { types } : {}),
            ...callerMeta(),
          }),
        );
        const combined = { ...saved, test: testRes };
        print(
          combined,
          `${summarizeSavedProvider(saved, { keySource, discoveredCount })}\n\n${formatProviderTest(testRes)}`,
        );
        return hasTestFailure(testRes) ? 1 : 0;
      }

      print(saved, summarizeSavedProvider(saved, { keySource, discoveredCount }));
      return 0;
    }

    if (sub === 'update' || sub === 'set' || sub === 'edit') {
      const id = (flags.id && flags.id !== true ? String(flags.id).trim() : '') || (rest[1] ? String(rest[1]).trim() : '');
      if (!id) {
        io.err('用法: hbus provider update <id> [--name <名称>] [--openai <url>] [--anthropic <url>] [--api-key <key>] [--models ...|--add-models ...|--remove-models ...] [--contexts m=200k] [--types ...|--add-types ...|--remove-types ...] [--test]');
        return 2;
      }

      const listed = await withDaemon((c) => c.call('provider.list', { ...callerMeta() }));
      const existing = (listed.providers ?? []).find((p) => p.id === id);
      if (!existing) {
        io.err(`未找到渠道 "${id}"；如需新建请使用 "hbus provider add ${id} ..."。`);
        return 1;
      }

      const { endpoints: deltaEndpoints } = resolveEndpoints(flags);
      const { apiKey, source: keySource } = await resolveApiKey(flags, readStdin);
      if (apiKey) secrets.push(apiKey);

      const nextEndpoints = { ...(existing.endpoints ?? {}), ...deltaEndpoints };
      if (flags['clear-openai']) delete nextEndpoints.openai;
      if (flags['clear-anthropic']) delete nextEndpoints.anthropic;

      const hasModelsReplace = flags.models !== undefined && flags.models !== true;
      const hasAddModels = flags['add-models'] !== undefined && flags['add-models'] !== true;
      const hasRemoveModels = flags['remove-models'] !== undefined && flags['remove-models'] !== true;
      if (hasModelsReplace && (hasAddModels || hasRemoveModels)) {
        throw new Error('--models 不能与 --add-models / --remove-models 同时使用');
      }
      let nextModels = hasModelsReplace ? splitList(flags.models) : [...(existing.models ?? [])];
      if (hasAddModels) {
        nextModels = [...new Set([...nextModels, ...splitList(flags['add-models'])])];
      }
      if (hasRemoveModels) {
        const drop = new Set(splitList(flags['remove-models']));
        nextModels = nextModels.filter((m) => !drop.has(m));
      }

      const hasTypesReplace = flags.types !== undefined && flags.types !== true;
      const hasAddTypes = flags['add-types'] !== undefined && flags['add-types'] !== true;
      const hasRemoveTypes = flags['remove-types'] !== undefined && flags['remove-types'] !== true;
      if (hasTypesReplace && (hasAddTypes || hasRemoveTypes)) {
        throw new Error('--types 不能与 --add-types / --remove-types 同时使用');
      }
      let nextTypes = hasTypesReplace ? splitList(flags.types) : [...(existing.types ?? [])];
      if (hasAddTypes) {
        nextTypes = [...new Set([...nextTypes, ...splitList(flags['add-types'])])];
      }
      if (hasRemoveTypes) {
        const drop = new Set(splitList(flags['remove-types']));
        nextTypes = nextTypes.filter((t) => !drop.has(t));
      }

      const explicitContexts = flags.contexts && flags.contexts !== true
        ? parseContextMap(flags.contexts)
        : flags.context && flags.context !== true
          ? parseContextMap(flags.context)
          : {};
      const nextContexts = { ...(existing.contexts ?? {}) };
      let discoveredCount = null;
      let discoveredAdded = 0;
      if (flags.discover) {
        const disc = await withDaemon((c) =>
          c.call('provider.discover', {
            id,
            endpoints: nextEndpoints,
            ...(apiKey ? { apiKey } : {}),
            ...callerMeta(),
          }),
        );
        const remoteModels = Array.isArray(disc.models) ? disc.models : [];
        discoveredCount = remoteModels.length;
        if (!hasModelsReplace) {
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
        }
      }
      for (const [m, sz] of Object.entries(explicitContexts)) {
        if (sz > 0) nextContexts[m] = sz;
        else delete nextContexts[m];
      }

      const nextName = flags.name && flags.name !== true ? String(flags.name).trim() : existing.name;
      const touched =
        flags.name !== undefined ||
        Object.keys(deltaEndpoints).length > 0 ||
        Boolean(flags['clear-openai'] || flags['clear-anthropic']) ||
        Boolean(apiKey) ||
        hasModelsReplace ||
        hasAddModels ||
        hasRemoveModels ||
        hasTypesReplace ||
        hasAddTypes ||
        hasRemoveTypes ||
        Object.keys(explicitContexts).length > 0 ||
        Boolean(flags.discover);

      if (!touched && !flags.test) {
        io.err('未指定任何修改项。例如: --api-key <新密钥>、--openai <新地址>、--add-models <模型>、--contexts m=200k 或 --test。');
        return 2;
      }

      const saved = touched
        ? await withDaemon((c) =>
            c.call('provider.save', {
              id,
              name: nextName,
              endpoints: nextEndpoints,
              ...(apiKey ? { apiKey } : {}),
              models: nextModels,
              contexts: nextContexts,
              types: nextTypes,
              ...callerMeta(),
            }),
          )
        : existing;

      if (flags.test) {
        const testRes = await withDaemon((c) =>
          c.call('provider.test', {
            id: saved.id,
            ...(flags.model && flags.model !== true ? { model: String(flags.model) } : {}),
            ...callerMeta(),
          }),
        );
        const combined = { ...saved, test: testRes };
        print(
          combined,
          `${summarizeSavedProvider(saved, { isUpdate: true, keySource, discoveredCount, discoveredAdded })}\n\n${formatProviderTest(testRes)}`,
        );
        return hasTestFailure(testRes) ? 1 : 0;
      }

      print(saved, summarizeSavedProvider(saved, { isUpdate: true, keySource, discoveredCount, discoveredAdded }));
      return 0;
    }

    if (sub === 'remove' || sub === 'rm') {
      const id = rest[1] || (flags.id && flags.id !== true ? String(flags.id) : '');
      if (!id) {
        io.err('请指定要删除的渠道 id。');
        return 2;
      }
      const res = await withDaemon((c) => c.call('provider.remove', { id: String(id), ...callerMeta() }));
      const detachedNote = res?.detachedThreads?.length
        ? `（已自动解绑 ${res.detachedThreads.length} 条工作线，下次启用时将提示重选渠道和模型: ${res.detachedThreads.join(', ')}）`
        : '';
      print(res, `已移除渠道: ${id}${detachedNote}`);
      return 0;
    }

    if (sub === 'test') {
      const id = rest[1] || (flags.id && flags.id !== true ? String(flags.id) : '');
      if (!id) {
        io.err('请指定要测试的渠道 id。');
        return 2;
      }
      const res = await withDaemon((c) =>
        c.call('provider.test', {
          id: String(id),
          ...(flags.model && flags.model !== true ? { model: String(flags.model) } : {}),
          ...(flags.types && flags.types !== true ? { types: splitList(flags.types) } : {}),
          ...callerMeta(),
        }),
      );
      print(res, formatProviderTest(res));
      return hasTestFailure(res) ? 1 : 0;
    }

    io.err(`未知 provider 子命令: ${sub}。运行 "hbus provider --help" 查看可用子命令。`);
    return 2;
  } catch (err) {
    io.err(scrubSecret(err?.message ?? String(err), secrets));
    return 1;
  }
}
