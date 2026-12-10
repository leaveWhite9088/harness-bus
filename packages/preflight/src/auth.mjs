import { spawn, spawnSync } from 'node:child_process';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { defaultBinDirs, describeDriverInstall, findBinaryInDirs, killProcessTree, packageBin, spawnCommandSpec } from '@harness-bus/drivers';

// What "logged in" means here: some credential exists that a dispatch from hbus could use.
// hbus only looks; it never logs a CLI in for you, because every one of these logins needs a terminal.

const MAX_CRED_FILE_BYTES = 256 * 1024;
const ANSI_RE = /\x1b\[[0-9;]*[A-Za-z]/g;

// Keys that actually hold credential material (secret, token, api key, etc.).
const CREDENTIAL_LEAF_WORDS = new Set(['key', 'token', 'secret', 'password', 'bearer', 'cookie', 'access', 'refresh']);
const CREDENTIAL_CONTAINER_WORDS = new Set(['credential', 'credentials', 'oauth', 'auth']);
// Metadata suffixes that never carry a secret (e.g. authMode, apiKeyEnv, accessExpiresAt, auth_method).
const METADATA_SUFFIX_WORDS = new Set(
  'mode method type env name path file dir url uri host id version expiry expires expiresat source provider region scope hint count enabled status state fingerprint binding keybinding'.split(' '),
);
const PLACEHOLDER_VALUES = new Set(['', 'none', 'null', 'undefined', 'false', 'n/a', 'unset', 'empty', '""', "''", '{}', '[]']);

function stripAnsi(s) {
  return String(s ?? '').replace(ANSI_RE, '');
}

function splitKeyWords(key) {
  return String(key)
    .split(/[^A-Za-z0-9]+|(?=[A-Z])/)
    .map((w) => w.toLowerCase())
    .filter(Boolean);
}

function classifyCredentialKey(key) {
  const words = splitKeyWords(key);
  if (!words.length) return 'none';
  const last = words[words.length - 1];
  const tail2 = words.length >= 2 ? `${words[words.length - 2]}${last}` : '';
  if (METADATA_SUFFIX_WORDS.has(last) || METADATA_SUFFIX_WORDS.has(tail2)) return 'none';
  if (words.some((w) => CREDENTIAL_LEAF_WORDS.has(w))) return 'leaf';
  if (words.some((w) => CREDENTIAL_CONTAINER_WORDS.has(w))) return 'container';
  return 'none';
}

function isNonEmptySecretScalar(val) {
  if (typeof val !== 'string') return false;
  const trimmed = val.trim();
  if (!trimmed) return false;
  if (/^\$(?:\{[A-Za-z_][A-Za-z0-9_]*\}|[A-Za-z_][A-Za-z0-9_]*)$/.test(trimmed)) return false;
  return !PLACEHOLDER_VALUES.has(trimmed.toLowerCase());
}

const nodeFs = {
  stat: (p) => statSync(p),
  read: (p) => readFileSync(p, 'utf8'),
  readdir: (p) => readdirSync(p),
};

export function authDirOf(spec, env = process.env, home = homedir()) {
  const dir = spec?.dir;
  if (!dir) return null;
  for (const key of dir.env ?? []) {
    const raw = String(env?.[key] ?? '').trim();
    if (!raw) continue;
    const abs = resolve(raw);
    if (dir.fromEnv === 'parent') {
      const parent = dirname(abs);
      return parent === abs ? abs : parent;
    }
    if (dir.subdir) return join(abs, dir.subdir);
    return abs;
  }
  return dir.home ? join(home, dir.home) : null;
}

function entryPath(dir, entry, home) {
  if (entry.startsWith('~/')) return join(home, entry.slice(2));
  return dir ? join(dir, entry) : null;
}

// A credentials entry may use `*` as a whole path segment (e.g. auth/*/*/*/auth.json) so a CLI whose
// layout has a dynamic segment (mcode's clientId) can still be probed. Only a whole `*` segment is a
// wildcard, nothing else is globbed, dot-entries are skipped, and every expanded path is still judged
// by evidenceOf() — so a directory that merely holds auth.lock or auth-state.json is never a login.
const MAX_WILDCARD_MATCHES = 64;

function entrySegments(entry) {
  return String(entry).split(/[\\/]+/).filter((s) => s.length > 0);
}

function expandEntryPaths(dir, entry, home, fs = nodeFs) {
  const raw = String(entry ?? '');
  const segments = entrySegments(raw.startsWith('~/') ? raw.slice(2) : raw);
  if (!segments.includes('*')) {
    const file = entryPath(dir, raw, home);
    return file ? [{ file, label: raw }] : [];
  }
  const base = raw.startsWith('~/') ? home : dir;
  if (!base) return [];
  let frontier = [{ path: base, parts: [] }];
  for (const segment of segments) {
    const next = [];
    for (const node of frontier) {
      if (segment !== '*') {
        next.push({ path: join(node.path, segment), parts: [...node.parts, segment] });
        continue;
      }
      let names = [];
      try {
        names = fs.readdir(node.path);
      } catch {
        continue;
      }
      if (!Array.isArray(names)) continue;
      for (const name of [...names].sort()) {
        if (typeof name !== 'string' || !name || name.startsWith('.')) continue;
        next.push({ path: join(node.path, name), parts: [...node.parts, name] });
      }
    }
    if (!next.length) return [];
    frontier = next.slice(0, MAX_WILDCARD_MATCHES);
  }
  return frontier.map((node) => ({ file: node.path, label: node.parts.join('/') }));
}

export function hasCredentialish(value, depth = 0) {
  if (value == null || depth > 5) return false;
  if (Array.isArray(value)) return value.some((v) => hasCredentialish(v, depth + 1));
  if (typeof value !== 'object') return false;
  return Object.entries(value).some(([k, v]) => {
    if (v == null) return false;
    const kind = classifyCredentialKey(k);
    if (kind === 'leaf' || kind === 'container') {
      if (isNonEmptySecretScalar(v)) return true;
      if (typeof v === 'object') return hasCredentialish(v, depth + 1);
      return false;
    }
    return hasCredentialish(v, depth + 1);
  });
}

function yamlHasCredentialish(text) {
  for (const rawLine of String(text ?? '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const idx = line.indexOf(':');
    if (idx <= 0) continue;
    const rawKey = line.slice(0, idx).trim().replace(/^['"]|['"]$/g, '');
    const rawVal = line.slice(idx + 1).replace(/\s+#.*$/, '').trim().replace(/^['"]|['"]$/g, '');
    if (!rawVal) continue;
    if (classifyCredentialKey(rawKey) === 'leaf' && isNonEmptySecretScalar(rawVal)) return true;
  }
  return false;
}

// 'credentials' | 'empty' | 'missing' | 'unreadable'
export function evidenceOf(file, fs = nodeFs) {
  let st;
  try {
    st = fs.stat(file);
  } catch {
    return { state: 'missing' };
  }
  if (st.isDirectory()) {
    let n = 0;
    try {
      n = fs.readdir(file).length;
    } catch {
      return { state: 'unreadable' };
    }
    return n > 0 ? { state: 'credentials', detail: `${n} 个条目` } : { state: 'empty' };
  }
  if (typeof st.size === 'number' && st.size > MAX_CRED_FILE_BYTES) {
    return { state: 'unreadable', detail: '文件体积过大，已跳过读取' };
  }
  let text;
  try {
    text = fs.read(file);
  } catch {
    return { state: 'unreadable' };
  }
  if (!String(text).trim()) return { state: 'empty' };
  if (file.endsWith('.json')) {
    let data;
    try {
      data = JSON.parse(text);
    } catch {
      return { state: 'unreadable', detail: 'JSON 解析失败' };
    }
    return hasCredentialish(data) ? { state: 'credentials' } : { state: 'empty', detail: '里面没有凭证字段' };
  }
  if (file.endsWith('.yaml') || file.endsWith('.yml')) {
    return yamlHasCredentialish(text) ? { state: 'credentials' } : { state: 'empty', detail: '里面没有有效凭证项' };
  }
  return { state: 'credentials' };
}

function resolveStatusCommand(driver, status, install, env = process.env) {
  if (!status || !install) return null;
  if (status.pkg) {
    const dir = install.dir?.(status.pkg) ?? null;
    if (!dir) return null;
    const target = packageBin(dir, status.bin, status.fallback);
    if (!target) return null;
    if (/\.(?:m?js|cjs)$/i.test(target)) {
      return { cmd: install.node, args: [target, ...(status.args ?? [])] };
    }
    return { cmd: target, args: [...(status.args ?? [])] };
  }
  if (status.bin) {
    const bin = install.bin?.(status.bin) ?? null;
    return bin ? { cmd: bin, args: [...(status.args ?? [])] } : null;
  }
  if (status.cli) {
    const cli = driver?.paths?.(install)?.cli ?? null;
    return cli ? { cmd: install.node, args: [cli, ...(status.args ?? [])] } : null;
  }
  if (status.optionalBin) {
    const bin = install.bin?.(status.optionalBin) ?? findBinaryInDirs(status.optionalBin, defaultBinDirs(env));
    return bin ? { cmd: bin, args: [...(status.args ?? [])] } : null;
  }
  return null;
}

function lastJsonObject(text) {
  const raw = stripAnsi(text);
  const lines = raw.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    if (!lines[i].startsWith('{')) continue;
    try {
      const data = JSON.parse(lines[i]);
      if (data && typeof data === 'object' && !Array.isArray(data)) return data;
    } catch {
    }
  }
  try {
    const data = JSON.parse(raw.trim());
    if (data && typeof data === 'object' && !Array.isArray(data)) return data;
  } catch {
  }
  return null;
}

const isPathLine = (l) => /^[/\\]/.test(l) || /^[A-Za-z]:[\\/]/.test(l);

function parseModels(stdout, stderr) {
  const text = stripAnsi(`${stdout}\n${stderr}`);
  const rows = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !/^warning\b/i.test(l) && !/^no models available/i.test(l) && !isPathLine(l) && !/^provider\s+model\b/i.test(l))
    .filter((l) => l.split(/\s+/).length >= 3);
  if (rows.length) return { state: 'authenticated', detail: `该 CLI 列出了 ${rows.length} 个可用模型` };
  if (/no models available/i.test(text)) return { state: 'unauthenticated', detail: '该 CLI 报告没有可用模型（未登录）' };
  return { state: 'unknown', detail: '该 CLI 没有给出可判读的模型列表' };
}

function parseJsonStatus(stdout, stderr) {
  const data = lastJsonObject(stdout) ?? lastJsonObject(stderr);
  if (!data) return { state: 'unknown', detail: '该 CLI 的状态输出不是可判读的 JSON' };
  if (typeof data.loggedIn === 'boolean') {
    const validity = String(data.validity ?? '').toLowerCase();
    const method = data.loginMethod || (data.authMethod && data.authMethod !== 'none' ? data.authMethod : null);
    const how = method ? `（${method}${data.apiKeySource ? `: ${data.apiKeySource}` : ''}）` : '';
    if (!data.loggedIn) return { state: 'unauthenticated', detail: '该 CLI 自报未登录' };
    if (validity === 'invalid') return { state: 'unauthenticated', detail: `该 CLI 自报已登录${how}，但凭证无效（validity=invalid）` };
    if (validity === 'unavailable') return { state: 'authenticated', detail: `该 CLI 自报已登录${how}，但没能验证凭证是否仍然有效（validity=unavailable）` };
    return { state: 'authenticated', detail: `该 CLI 自报已登录${how}${validity ? `，validity=${validity}` : ''}` };
  }
  const status = String(data.status ?? '').toLowerCase();
  if (status === 'ready') return { state: 'authenticated', detail: '该 CLI 自报凭证就绪' };
  if (status === 'not_ready' || status === 'invalid') return { state: 'unauthenticated', detail: `该 CLI 自报凭证不可用（${status}）` };
  return { state: 'unknown', detail: '该 CLI 的状态输出里没有可判读的登录字段' };
}

function parseCodexStatus(stdout, stderr) {
  const text = stripAnsi(`${stdout}\n${stderr}`);
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const loggedLine = lines.find((l) => /\blogged in\b/i.test(l) && !/\bnot logged in\b/i.test(l));
  if (loggedLine) return { state: 'authenticated', detail: `该 CLI 自报已登录（${loggedLine}）` };
  if (/\bnot logged in\b/i.test(text)) return { state: 'unauthenticated', detail: '该 CLI 自报未登录' };
  if (/CODEX_HOME points to .* does not exist/i.test(text)) return { state: 'unauthenticated', detail: '该 CLI 配置目录尚未初始化（未登录）' };
  return { state: 'unknown', detail: '该 CLI 没有给出可判读的登录状态' };
}

function parseOpencodeStatus(stdout, stderr) {
  const text = stripAnsi(`${stdout}\n${stderr}`);
  const m = /(\d+)\s+credentials?\b/i.exec(text);
  if (m) {
    const n = Number(m[1]);
    if (n > 0) return { state: 'authenticated', detail: `该 CLI 已配置 ${n} 项凭证` };
    return { state: 'unauthenticated', detail: '该 CLI 报告 0 项凭证（未登录）' };
  }
  return { state: 'unknown', detail: '该 CLI 没有给出可判读的凭证列表' };
}

function parseKimiStatus(stdout, stderr) {
  const text = stripAnsi(`${stdout}\n${stderr}`);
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

function parseGrokStatus(stdout, stderr) {
  const text = stripAnsi(`${stdout}\n${stderr}`);
  if (/\bnot authenticated\b/i.test(text)) {
    return { state: 'unauthenticated', detail: '该 CLI 自报未登录' };
  }
  const usingMatch = /you are using\s+([^\r\n.]+)/i.exec(text) || /authenticated as\s+([^\r\n.]+)/i.exec(text);
  if (usingMatch) {
    return { state: 'authenticated', detail: `该 CLI 自报已登录（${usingMatch[1].trim()}）` };
  }
  return { state: 'unknown', detail: '该 CLI 没有给出可判读的登录状态' };
}

const STATUS_PARSERS = {
  models: parseModels,
  codex: parseCodexStatus,
  opencode: parseOpencodeStatus,
  kimi: parseKimiStatus,
  grok: parseGrokStatus,
};

const parseStatusOutput = (mode, stdout, stderr) => (STATUS_PARSERS[mode] ?? parseJsonStatus)(stdout, stderr);

function runStatusCommand(driver, spec, { install = null, env = process.env, run = spawnSync } = {}) {
  const cmd = resolveStatusCommand(driver, spec.status, install, env);
  if (!cmd) return { state: 'unknown', detail: '找不到该 CLI 的可执行文件', command: null, skipped: Boolean(spec.status?.optionalBin) };
  let r;
  try {
    const s = spawnCommandSpec(cmd.cmd, cmd.args);
    r = run(s.cmd, s.args, {
      encoding: 'utf8',
      timeout: spec.status.timeoutMs ?? 10_000,
      windowsHide: true,
      windowsVerbatimArguments: s.windowsVerbatimArguments,
      env,
    });
  } catch (err) {
    return { state: 'unknown', detail: `无法执行 ${cmd.cmd}: ${err?.message ?? String(err)}`, command: cmd };
  }
  if (r?.error) return { state: 'unknown', detail: `${cmd.cmd} 执行失败: ${r.error.message}`, command: cmd };
  const parsed = parseStatusOutput(spec.status.parse, String(r?.stdout ?? ''), String(r?.stderr ?? ''));
  return { ...parsed, command: cmd };
}

function runStatusCommandAsync(driver, spec, { install = null, env = process.env } = {}) {
  const cmd = resolveStatusCommand(driver, spec.status, install, env);
  if (!cmd) return Promise.resolve({ state: 'unknown', detail: '找不到该 CLI 的可执行文件', command: null, skipped: Boolean(spec.status?.optionalBin) });
  return new Promise((resolveDone) => {
    let s;
    try {
      s = spawnCommandSpec(cmd.cmd, cmd.args);
    } catch (err) {
      resolveDone({ state: 'unknown', detail: `无法执行 ${cmd.cmd}: ${err?.message ?? String(err)}`, command: cmd });
      return;
    }
    let settled = false;
    const finish = (res) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolveDone(res);
    };
    const child = spawn(s.cmd, s.args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      windowsVerbatimArguments: s.windowsVerbatimArguments,
      env,
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (d) => {
      if (stdout.length < 65_536) stdout += d;
    });
    child.stderr.on('data', (d) => {
      if (stderr.length < 65_536) stderr += d;
    });
    const timeoutMs = spec.status.timeoutMs ?? 10_000;
    const timer = setTimeout(() => {
      try {
        killProcessTree(child);
      } catch {
      }
      finish({ state: 'unknown', detail: `${cmd.cmd} 状态探测超时（${Math.round(timeoutMs / 1000)}s）`, command: cmd });
    }, timeoutMs);
    child.once('error', (err) => {
      finish({ state: 'unknown', detail: `${cmd.cmd} 执行失败: ${err.message}`, command: cmd });
    });
    child.once('close', () => {
      const parsed = parseStatusOutput(spec.status.parse, stdout, stderr);
      finish({ ...parsed, command: cmd });
    });
  });
}

function finalizeProbe(driver, spec, { env, home, installed, fs, status }) {
  const base = { type: driver?.type ?? null, label: driver?.label ?? null, installed, state: 'unknown', source: null, detail: '', checks: [] };
  const checks = [];

  if (status && !status.skipped) {
    checks.push({
      id: 'cli',
      ok: status.state === 'authenticated',
      detail: status.detail,
      ...(status.command ? { command: [status.command.cmd, ...status.command.args].join(' ') } : {}),
    });
  }

  const envKeys = (spec.envKeys ?? []).filter((k) => String(env?.[k] ?? '').trim().length > 0);
  const dirEnvKeys = (spec.dir?.env ?? []).filter((k) => String(env?.[k] ?? '').trim().length > 0);
  checks.push({
    id: 'env',
    ok: envKeys.length > 0,
    keys: envKeys,
    ...(dirEnvKeys.length ? { dirKeys: dirEnvKeys } : {}),
    detail: envKeys.length
      ? `已设置 ${envKeys.join(', ')}`
      : spec.envKeys?.length
        ? `未设置 ${spec.envKeys.join(', ')}`
        : '该 CLI 没有已知的凭证环境变量',
  });

  const dir = authDirOf(spec, env, home);
  const credHits = [];
  const credNotes = [];
  for (const entry of spec.credentials ?? []) {
    for (const candidate of expandEntryPaths(dir, entry, home, fs)) {
      const ev = evidenceOf(candidate.file, fs);
      if (ev.state === 'credentials') credHits.push(candidate.label);
      else if (ev.state === 'empty' || ev.state === 'unreadable') credNotes.push(`${candidate.label}: ${ev.detail ?? '没有凭证'}`);
    }
  }
  checks.push({
    id: 'file',
    ok: credHits.length > 0,
    files: credHits,
    ...(dir ? { dir } : {}),
    detail: credHits.length
      ? `${credHits.join(', ')} 里有凭证`
      : spec.credentials?.length
        ? `${spec.credentials.join(', ')} 里没有凭证${credNotes.length ? `（${credNotes.join('；')}）` : ''}`
        : '该 CLI 没有已知的凭证文件',
  });

  // The CLI's own answer wins when it has one, except when status.envFallback is set (e.g. codex/kimi
  // status checks OAuth/configured providers while env API keys also authenticate headless runs).
  let state = 'unknown';
  let source = null;
  let detail = '';
  if (status?.state === 'authenticated') {
    state = 'authenticated';
    source = 'cli';
    detail = status.detail;
  } else if (status?.state === 'unauthenticated') {
    if (spec.status?.envFallback && envKeys.length) {
      state = 'authenticated';
      source = 'env';
      detail = `环境变量 ${envKeys.join(', ')} 已设置`;
    } else {
      state = 'unauthenticated';
      source = 'cli';
      detail = status.detail;
    }
  } else if (envKeys.length) {
    state = 'authenticated';
    source = 'env';
    detail = `环境变量 ${envKeys.join(', ')} 已设置`;
  } else if (credHits.length) {
    state = 'authenticated';
    source = 'file';
    detail = `凭证文件 ${credHits.join(', ')} 里有凭证`;
  } else if (status && !status.skipped) {
    detail = status.detail;
  } else if (spec.note) {
    detail = spec.note;
  } else {
    detail = '没有找到凭证线索，且该 CLI 没有可问的状态命令';
  }

  return {
    ...base,
    state,
    source,
    detail,
    checks,
    supportsProvider: Boolean(driver?.provider),
    providerProtocols: describeDriverInstall(driver)?.providerProtocols ?? [],
    deviceLogin: Boolean(spec.deviceLogin),
    login: spec.login ?? null,
    envKeys: spec.envKeys ?? [],
    ...(dirEnvKeys.length ? { dirEnvKeys } : {}),
    ...(dir ? { dir } : {}),
  };
}

function initProbe(driver, installed) {
  const spec = driver?.auth ?? null;
  const base = {
    type: driver?.type ?? null,
    label: driver?.label ?? null,
    installed,
    supportsProvider: Boolean(driver?.provider),
    providerProtocols: describeDriverInstall(driver)?.providerProtocols ?? [],
    deviceLogin: Boolean(spec?.deviceLogin),
    state: 'unknown',
    source: null,
    detail: '',
    checks: [],
  };
  if (!installed) return { done: { ...base, state: 'not-installed', detail: '未安装' } };
  if (!spec) return { done: { ...base, detail: '该 CLI 没有声明登录探测方式' } };
  return { spec };
}

/**
 * Looks for a credential this CLI could be dispatched with, and says how sure it is.
 * state: 'authenticated' | 'unauthenticated' | 'unknown' | 'not-installed'
 */
export function probeAuth(driver, { env = process.env, home = homedir(), install = null, installed = true, fs = nodeFs, run = spawnSync } = {}) {
  const { spec, done } = initProbe(driver, installed);
  if (done) return done;
  const status = spec.status ? runStatusCommand(driver, spec, { install, env, run }) : null;
  return finalizeProbe(driver, spec, { env, home, installed, fs, status });
}

export async function probeAuthAsync(driver, { env = process.env, home = homedir(), install = null, installed = true, fs = nodeFs } = {}) {
  const { spec, done } = initProbe(driver, installed);
  if (done) return done;
  const status = spec.status ? await runStatusCommandAsync(driver, spec, { install, env }) : null;
  return finalizeProbe(driver, spec, { env, home, installed, fs, status });
}

/** What a person should do about it. Empty when nothing is wrong. */
export function authGuidance(driver, probe) {
  if (!probe || probe.state === 'authenticated' || probe.state === 'not-installed') return [];
  const spec = driver?.auth ?? {};
  const lines = [];
  if (spec.login) lines.push(`在交互终端里运行 "${spec.login}" 完成官方登录（hbus 不会替你登录）`);
  if (spec.envKeys?.length) lines.push(`或设置环境变量 ${spec.envKeys.join(' / ')}，再运行 "hbus stop" 让守护进程按新环境重拉`);
  if (driver?.provider) lines.push('或改用 hbus 渠道：运行 "hbus ui" 或 "hbus provider add" 录入后，用 "hbus run --provider <id> --cli <cli>" 派活');
  else lines.push('该 CLI 暂不支持第三方渠道，只能用官方登录');
  if (probe.state === 'unknown') {
    lines.push('「无法判断」只代表没扫到已知凭证线索，不等于未登录：若你刚完成设备码登录或已确认已登录，不要反复重登，也不要去翻读本地明文凭证文件，可先跑一次极简原生试跑确认实际可用性');
  }
  return lines;
}

const AUTH_MARK = { authenticated: '✓', unauthenticated: '✗', unknown: '?', 'not-installed': '·' };
const AUTH_WORD = { authenticated: '已登录', unauthenticated: '未登录', unknown: '无法判断', 'not-installed': '未安装' };

export function formatAuthReport({ results = [] }) {
  const lines = ['=== Harness Bus 登录状态 ==='];
  for (const r of results) {
    const head = `  ${AUTH_MARK[r.state] ?? '?'} ${String(r.type).padEnd(10)} ${(AUTH_WORD[r.state] ?? r.state).padEnd(6)} ${r.detail ?? ''}`.trimEnd();
    lines.push(head);
    for (const g of r.guidance ?? []) lines.push(`      ${g}`);
  }
  lines.push('');
  lines.push('提示: hbus 不会替你登录任何 CLI；以上登录命令需要你在交互终端里自己完成。');
  return lines.join('\n');
}
