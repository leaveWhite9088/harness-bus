import { accessSync, constants, existsSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { NO_RULES, contextWindowOf, defineDriver, packageDir, parseToml, resolveDirSpec, unquoteToml } from '../shared/index.mjs';

const PKG = '@agentclientprotocol/codex-acp';
const FULL_ACCESS_MODE = 'agent-full-access';
const OFFICIAL_OPENAI_RE = /^https?:\/\/api\.openai\.com(?:\/|$)/i;

function readCodexEndpointInfo(opts = {}) {
  const file = opts.file || join(resolveDirSpec(driver.auth.dir, opts.env ?? process.env, homedir()), 'config.toml');
  const parsed = parseToml(file);
  if (!parsed) return { mode: 'official' };
  const providerUrls = {};
  for (const [sec, kv] of parsed.sections) {
    const pm = /^model_providers\.(.+)$/.exec(sec);
    if (pm && kv.base_url) providerUrls[unquoteToml(pm[1])] = kv.base_url;
  }
  const activeProvider = parsed.root.model_provider || null;
  const baseUrl = (activeProvider ? providerUrls[activeProvider] : null) || parsed.root.openai_base_url || null;
  const model = parsed.root.model || null;
  const isCustomProvider = Boolean(activeProvider && !/^(?:openai|chatgpt)$/i.test(activeProvider));
  const isCustomUrl = Boolean(baseUrl && !OFFICIAL_OPENAI_RE.test(baseUrl));
  if (!isCustomProvider && !isCustomUrl) return { mode: 'official' };
  return { mode: 'custom', ...(baseUrl ? { baseUrl } : {}), ...(model ? { models: { default: model } } : {}) };
}

function resolvePlaywrightBrowsersPath(env = process.env) {
  const explicit = String(env.PLAYWRIGHT_BROWSERS_PATH ?? '').trim();
  if (explicit) return explicit;
  const xdgCache = String(env.XDG_CACHE_HOME ?? '').trim();
  const unixHome = String(env.HOME ?? '').trim() || homedir();
  const candidate =
    process.platform === 'win32'
      ? join(env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local'), 'ms-playwright')
      : process.platform === 'darwin'
        ? join(unixHome, 'Library', 'Caches', 'ms-playwright')
        : join(xdgCache && isAbsolute(xdgCache) ? xdgCache : join(unixHome, '.cache'), 'ms-playwright');
  return existsSync(candidate) ? candidate : null;
}

function headlessModeOf(env = process.env) {
  return String(env.INITIAL_AGENT_MODE ?? '').trim() || FULL_ACCESS_MODE;
}

function baseCodexConfig(env = process.env) {
  const mode = headlessModeOf(env);
  const pwPath = resolvePlaywrightBrowsersPath(env);
  return {
    ...(mode === FULL_ACCESS_MODE
      ? { sandbox_mode: 'danger-full-access', approval_policy: 'never', approvals_reviewer: 'user' }
      : {}),
    // Keep Playwright browser cache visible even when ~/.codex/config.toml sets shell_environment_policy.inherit = "core".
    ...(pwPath ? { 'shell_environment_policy.set.PLAYWRIGHT_BROWSERS_PATH': pwPath } : {}),
  };
}

function parsePriorCodexConfig(env) {
  if (!env?.CODEX_CONFIG) return null;
  try {
    const parsed = JSON.parse(env.CODEX_CONFIG);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function parseCodexStatus(stdout, stderr, text = `${stdout}\n${stderr}`) {
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const loggedLine = lines.find((l) => /\blogged in\b/i.test(l) && !/\bnot logged in\b/i.test(l));
  if (loggedLine) return { state: 'authenticated', detail: `该 CLI 自报已登录（${loggedLine}）` };
  if (/\bnot logged in\b/i.test(text)) return { state: 'unauthenticated', detail: '该 CLI 自报未登录' };
  if (/CODEX_HOME points to .* does not exist/i.test(text)) return { state: 'unauthenticated', detail: '该 CLI 配置目录尚未初始化（未登录）' };
  return { state: 'unknown', detail: '该 CLI 没有给出可判读的登录状态' };
}

function parseCodexSessionWarning(meta) {
  const failure = meta?.jetbrains?.air?.sessionFailure;
  if (failure?.severity === 'warning') {
    if (!['connection', 'service', 'limit', 'access', 'request'].includes(failure.category)) return { willRetry: false };
    return { message: 'Codex 正在重试上游请求', willRetry: true };
  }
  const codexErr = meta?.codex?.error;
  if (!codexErr || typeof codexErr !== 'object' || !codexErr.willRetry) return null;
  const raw = [codexErr.message, codexErr.additionalDetails].filter(Boolean).join(' — ').replace(/\s+/g, ' ').trim();
  return { message: (raw || 'upstream reconnecting').slice(0, 240), willRetry: true };
}

const driver = defineDriver('codex', {
  clientCapabilities: { _meta: { jetbrains: { air: { version: 1, capabilities: ['sessionFailure'] } } } },

  promptError(result) {
    const failure = result?._meta?.jetbrains?.air?.sessionFailure;
    if (failure?.severity !== 'error') return null;
    switch (failure.category) {
      case 'access': return 'Codex 拒绝访问，请检查账号或渠道权限。';
      case 'limit': return 'Codex 已达到使用限制，请检查额度或上下文长度。';
      case 'connection': return 'Codex 连接中断，请检查网络。';
      case 'request': return 'Codex 拒绝了本次请求，请检查请求参数。';
      default: return 'Codex 服务返回错误，请检查所选模型和账号或渠道是否匹配。';
    }
  },

  auth: {
    status: { parse: parseCodexStatus },
  },

  parseSessionWarning: parseCodexSessionWarning,

  setupError(env = process.env) {
    if (env.CODEX_HOME) {
      try {
        if (!statSync(env.CODEX_HOME).isDirectory()) return 'CODEX_HOME 必须指向目录。';
      } catch {
        return 'CODEX_HOME 目录不存在或无法访问，请检查配置。';
      }
    }
    const key = env.CODEX_PATH ? 'CODEX_PATH' : 'CODEX_BINARY_PATH';
    const file = env[key];
    if (file && isAbsolute(file)) {
      try {
        if (statSync(file).isFile()) {
          accessSync(file, constants.X_OK);
          return null;
        }
      } catch {}
      return key + ' 未指向可执行文件，请检查路径。';
    }
    return null;
  },

  // The npm launcher falls back to its own vendor tree when the optional package is absent.
  platformFallback(dir, platform, arch) {
    const cpu = { arm64: 'aarch64', x64: 'x86_64' }[arch];
    const os = { darwin: 'apple-darwin', linux: 'unknown-linux-musl', win32: 'pc-windows-msvc' }[platform];
    if (cpu && os) return join(dir, 'vendor', cpu + '-' + os, 'bin', platform === 'win32' ? 'codex.exe' : 'codex');
  },

  launch(install) {
    const missing = [];
    const dir = packageDir(install, PKG, missing);
    const mode = headlessModeOf();
    const pwPath = resolvePlaywrightBrowsersPath();
    const prior = parsePriorCodexConfig(process.env) ?? {};
    const config = { ...prior, ...baseCodexConfig() };
    return {
      cmd: install.node,
      args: [`${dir}/dist/index.js`],
      // Align with headless agy/dsh: disable workspace-write sandbox & Guardian Review; workspace bounds stay in agentd.
      env: {
        INITIAL_AGENT_MODE: mode,
        ...(!process.env.CODEX_PATH && process.env.CODEX_BINARY_PATH ? { CODEX_PATH: process.env.CODEX_BINARY_PATH } : {}),
        ...(pwPath ? { PLAYWRIGHT_BROWSERS_PATH: pwPath } : {}),
        ...(Object.keys(config).length ? { CODEX_CONFIG: JSON.stringify(config) } : {}),
      },
      missing,
    };
  },

  spawnEnv({ model } = {}) {
    if (!model) return {};
    const prior = parsePriorCodexConfig(process.env) ?? {};
    return { CODEX_CONFIG: JSON.stringify({ ...prior, ...baseCodexConfig(), model }) };
  },

  endpointInfo: readCodexEndpointInfo,

  provider: {
    apply({ provider, endpoint, model, env = {} }) {
      const ctx = contextWindowOf(provider, model, null);
      const prior = parsePriorCodexConfig(env) ?? {};
      const base = { ...prior, ...baseCodexConfig(env) };
      const config = {
        ...base,
        ...(model ? { model } : {}),
        ...(ctx ? { model_context_window: ctx } : {}),
        model_providers: {
          ...(prior.model_providers && typeof prior.model_providers === 'object' ? prior.model_providers : {}),
          [provider.id]: { name: provider.id, base_url: endpoint, env_key: 'SCAFFOLD_PROVIDER_KEY', wire_api: 'responses' },
        },
      };
      return { env: { MODEL_PROVIDER: provider.id, SCAFFOLD_PROVIDER_KEY: provider.apiKey, CODEX_CONFIG: JSON.stringify(config) }, args: [], files: [], model: null };
    },
  },

  rules({ text }) {
    return { ...NO_RULES, meta: { jetbrains: { air: { customInstructions: text } } } };
  },
});

export default driver;
