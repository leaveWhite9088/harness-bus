import { accessSync, constants, existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { defaultBinDirs, driverTypes, findBinaryInDirs } from '@harness-bus/drivers';
import { GLOBAL_DIR, atomicWriteJson } from '../base/index.mjs';

export const CUSTOM_TOOLS_FILE = join(GLOBAL_DIR, 'tools.json');

const BUILTIN_CLI_SET = new Set(driverTypes);
const RESERVED_IDS = new Set(['all', 'auto', 'builtin', 'custom', 'default', 'native', 'none', 'shared']);
const TOOL_ID_RE = /^[a-z0-9][a-z0-9._-]{0,31}$/;
const ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
const SENSITIVE_ENV_KEY_RE = /(?:key|token|secret|password|passwd|auth|cookie|credential)/i;
const FORBIDDEN_ENV_KEYS = new Set([
  'HARNESS_BUS_MANAGED_AGENT',
  'HARNESS_BUS_MANAGED_TOKEN',
  'HARNESS_BUS_MAX_DEPTH',
  'AGENTD_DATA_DIR',
  'AGENTD_CONFIG',
  'AGENTD_PIPE',
  'AGENTD_PORT',
]);

let cache = null;
let cacheMtimeMs = -1;

function cleanSingleLine(raw, maxLen) {
  return String(raw ?? '')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen);
}

function validateId(raw) {
  const id = String(raw ?? '').trim().toLowerCase();
  if (!id || !TOOL_ID_RE.test(id)) {
    throw new Error(`无效自定义工具标识 "${raw ?? ''}"（仅支持 1–32 位小写字母、数字、点、下划线或短横线，且须以字母或数字开头）`);
  }
  if (BUILTIN_CLI_SET.has(id)) {
    throw new Error(`工具标识 "${id}" 与官方内置 CLI 冲突，请换一个自定义名称`);
  }
  if (RESERVED_IDS.has(id)) {
    throw new Error(`工具标识 "${id}" 为系统保留名，请换一个自定义名称`);
  }
  return id;
}

function validateCommand(raw) {
  const command = String(raw ?? '').trim();
  if (!command) throw new Error('自定义工具必须提供启动命令（command）');
  if (command.length > 512 || /[\r\n\0]/.test(command)) {
    throw new Error('启动命令不能包含换行符、空字符，且长度不能超过 512');
  }
  return command;
}

function validateArgs(raw) {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw new Error('启动参数（args）必须为字符串数组');
  if (raw.length > 64) throw new Error('启动参数最多 64 项');
  return raw.map((item) => {
    const s = String(item ?? '');
    if (s.length > 2048 || s.includes('\0')) throw new Error('启动参数不能包含空字符且单项不能超过 2048 字符');
    return s;
  });
}

function validateEnv(raw) {
  if (raw === undefined || raw === null) return {};
  if (typeof raw !== 'object' || Array.isArray(raw)) throw new Error('环境变量（env）必须为键值对象');
  const entries = Object.entries(raw);
  if (entries.length > 32) throw new Error('环境变量最多配置 32 项');
  const out = {};
  for (const [k, v] of entries) {
    const key = String(k ?? '').trim();
    if (!ENV_KEY_RE.test(key)) throw new Error(`无效环境变量名 "${k}"`);
    if (FORBIDDEN_ENV_KEYS.has(key)) throw new Error(`不允许覆盖受保护的系统环境变量 "${key}"`);
    const val = String(v ?? '');
    if (val.length > 4096 || val.includes('\0')) throw new Error(`环境变量 "${key}" 取值过长或包含非法空字符`);
    out[key] = val;
  }
  return out;
}

function validatePermission(raw) {
  if (raw === undefined || raw === null || raw === '') return 'auto';
  const mode = String(raw).trim().toLowerCase();
  if (mode === 'auto' || mode === 'reject') return mode;
  throw new Error(`权限策略仅支持 "auto" 或 "reject"（收到 "${raw}"）`);
}

function validateWorktree(raw) {
  if (raw === undefined || raw === null) return true;
  if (typeof raw === 'boolean') return raw;
  throw new Error('工作树隔离配置（worktree）必须为布尔值');
}

function normalizeEntry(raw, existing = null) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('自定义工具配置必须是对象');
  }
  const id = validateId(raw.id);
  const command = validateCommand(raw.command ?? existing?.command);
  const args = raw.args !== undefined ? validateArgs(raw.args) : (existing?.args ?? []);
  const env = raw.env !== undefined ? validateEnv(raw.env) : (existing?.env ?? {});
  const name = raw.name !== undefined ? cleanSingleLine(raw.name, 60) || id : (existing?.name ?? id);
  const description = raw.description !== undefined ? cleanSingleLine(raw.description, 200) : (existing?.description ?? '');
  const permission = raw.permission !== undefined ? validatePermission(raw.permission) : (existing?.permission ?? 'auto');
  const worktree = raw.worktree !== undefined ? validateWorktree(raw.worktree) : (existing?.worktree ?? true);
  const now = new Date().toISOString();
  return {
    id,
    name,
    description,
    command,
    args,
    env,
    permission,
    worktree,
    createdAt: existing?.createdAt ?? raw.createdAt ?? now,
    updatedAt: raw.updatedAt ?? now,
  };
}

function readDiskMtime() {
  try {
    if (!existsSync(CUSTOM_TOOLS_FILE)) return 0;
    return statSync(CUSTOM_TOOLS_FILE).mtimeMs;
  } catch {
    return 0;
  }
}

function loadFromDisk() {
  const mtime = readDiskMtime();
  const map = new Map();
  if (mtime > 0) {
    try {
      const parsed = JSON.parse(readFileSync(CUSTOM_TOOLS_FILE, 'utf8'));
      const list = Array.isArray(parsed?.tools) ? parsed.tools : Array.isArray(parsed) ? parsed : [];
      for (const raw of list) {
        try {
          const entry = normalizeEntry(raw);
          map.set(entry.id, entry);
        } catch (err) {
          process.stderr.write(`[agentd] ignoring invalid custom tool entry: ${err.message}\n`);
        }
      }
    } catch (err) {
      process.stderr.write(`[agentd] global/tools.json unreadable, ignoring: ${err.message}\n`);
    }
  }
  cache = map;
  cacheMtimeMs = mtime;
  return cache;
}

function ensureLoaded() {
  if (cache === null) return loadFromDisk();
  const mtime = readDiskMtime();
  if (mtime !== cacheMtimeMs) return loadFromDisk();
  return cache;
}

function persist(map) {
  const tools = [...map.values()].sort((a, b) => a.id.localeCompare(b.id));
  atomicWriteJson(CUSTOM_TOOLS_FILE, { version: 1, tools }, { mode: 0o600 });
  cache = map;
  cacheMtimeMs = readDiskMtime();
}

export function initCustomTools() {
  return loadFromDisk();
}

export function resetCustomToolsForTest() {
  cache = null;
  cacheMtimeMs = -1;
}

function isDirectPath(command) {
  return command.includes('/') || command.includes('\\') || /^[A-Za-z]:/.test(command);
}

function isExecutableFile(file, platform = process.platform) {
  try {
    if (!statSync(file).isFile()) return false;
    if (platform !== 'win32') accessSync(file, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function resolveCustomCommand(command, { env = process.env, platform = process.platform } = {}) {
  const raw = String(command ?? '').trim();
  if (!raw) return null;
  if (isDirectPath(raw)) {
    return isExecutableFile(raw, platform) ? raw : null;
  }
  if (platform === 'win32' && /\.(?:exe|cmd|bat)$/i.test(raw)) {
    for (const d of defaultBinDirs(env, platform)) {
      const candidate = join(d.path, raw);
      if (isExecutableFile(candidate, platform)) return candidate;
    }
    return null;
  }
  return findBinaryInDirs(raw, defaultBinDirs(env, platform), platform);
}

function maskCustomTool(tool) {
  if (!tool) return null;
  const resolvedCommand = resolveCustomCommand(tool.command);
  const env = {};
  for (const [k, v] of Object.entries(tool.env ?? {})) {
    env[k] = SENSITIVE_ENV_KEY_RE.test(k) ? '***' : v;
  }
  return {
    id: tool.id,
    name: tool.name,
    description: tool.description,
    command: tool.command,
    args: [...(tool.args ?? [])],
    env,
    envKeys: Object.keys(tool.env ?? {}),
    permission: tool.permission,
    worktree: tool.worktree !== false,
    installed: Boolean(resolvedCommand),
    resolvedCommand,
    createdAt: tool.createdAt,
    updatedAt: tool.updatedAt,
  };
}

export function listCustomTools({ masked = true } = {}) {
  const tools = [...ensureLoaded().values()].sort((a, b) => a.id.localeCompare(b.id));
  return masked ? tools.map(maskCustomTool) : tools;
}

export function getCustomTool(id, { masked = true } = {}) {
  const key = String(id ?? '').trim().toLowerCase();
  if (!key) return null;
  const found = ensureLoaded().get(key) ?? null;
  if (!found) return null;
  return masked ? maskCustomTool(found) : found;
}

export function customToolIds() {
  return [...ensureLoaded().keys()].sort();
}

export function saveCustomTool(spec) {
  const map = new Map(ensureLoaded());
  const id = validateId(spec?.id);
  const existing = map.get(id) ?? null;
  const mergedEnv =
    spec?.env !== undefined
      ? validateEnv(spec.env)
      : existing?.env
        ? { ...existing.env }
        : {};
  const next = normalizeEntry({ ...spec, id, env: mergedEnv, updatedAt: new Date().toISOString() }, existing);
  map.set(id, next);
  persist(map);
  return maskCustomTool(next);
}

export function removeCustomTool(id) {
  const key = String(id ?? '').trim().toLowerCase();
  const map = new Map(ensureLoaded());
  if (!map.has(key)) throw new Error(`未找到自定义工具 "${id}"`);
  map.delete(key);
  persist(map);
  return { removed: true, id: key };
}

export function customToolSpec(id) {
  const key = String(id ?? '').trim().toLowerCase();
  const initial = ensureLoaded().get(key);
  if (!initial) return null;
  const current = () => ensureLoaded().get(key) ?? null;
  const launch = () => {
    const tool = current();
    if (!tool) {
      return {
        cmd: null,
        args: [],
        env: {},
        missing: [key],
        installHint: `自定义工具 "${key}" 已被移除，请重新运行 "hbus tool add ${key} --cmd ..." 添加或为该会话切换其他工具`,
      };
    }
    const resolved = resolveCustomCommand(tool.command);
    if (!resolved) {
      return {
        cmd: null,
        args: [],
        env: {},
        missing: [tool.command],
        installHint: `自定义工具 "${tool.id}" 的可执行命令 "${tool.command}" 未找到，请检查路径或运行 "hbus tool show ${tool.id}"`,
      };
    }
    return { cmd: resolved, args: [...(tool.args ?? [])], env: {}, missing: [] };
  };
  const envFn = () => ({ ...(current()?.env ?? {}) });
  const driver = {
    type: initial.id,
    get label() { return current()?.name || initial.id; },
    get description() {
      const t = current();
      return t?.description || `Custom external ACP tool (${t?.command ?? initial.command})`;
    },
    custom: true,
    packages: [],
    binaries: [],
    get capabilities() {
      return { compact: null, resume: true, worktree: current()?.worktree !== false };
    },
    get permissionMode() {
      return current()?.permission === 'reject' ? 'reject' : 'auto';
    },
    auth: null,
    provider: null,
    authHint: null,
    rules: () => ({ args: [], env: {}, meta: null, prefix: true }),
    launch,
    envFn,
  };
  return {
    type: initial.id,
    get label() { return driver.label; },
    get description() { return driver.description; },
    custom: true,
    driver,
    launch,
    envFn,
  };
}
