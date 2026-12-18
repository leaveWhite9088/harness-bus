import { existsSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { GLOBAL_DIR, atomicWriteFile, atomicWriteJson } from '../base/index.mjs';
import { CONTEXTS, executorRules, stripComments } from './rules.mjs';

const BUILTIN_DIR = join(CONTEXTS, 'templates');
const userRolesDir = () => process.env.AGENTD_ROLES_DIR || join(GLOBAL_DIR, 'roles');
const legacyTemplatesDir = () => process.env.AGENTD_TEMPLATES_DIR || join(GLOBAL_DIR, 'templates');
const workspaceRolesDir = (cwd) => (cwd ? join(cwd, '.harness-bus', 'roles') : null);
const deletedFile = () => join(userRolesDir(), '.deleted.json');
const legacyDeletedFile = () => join(legacyTemplatesDir(), '.deleted.json');
const ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,39}$/;
const KEYS = ['name', 'role', 'dir', 'type', 'model', 'cautions', 'isolate'];
const BUILTIN_WRITE_ROLES = new Set(['coder', 'debugger', 'tester']);

export function isDefaultIsolateRole(role, roleDef = null) {
  if (roleDef?.isolate === true) return true;
  return Boolean(role && BUILTIN_WRITE_ROLES.has(String(role).trim()));
}

function parseIsolateFlag(raw) {
  if (raw === true) return true;
  if (raw === false || raw == null || raw === '') return null;
  const s = String(raw).trim().toLowerCase();
  return s === 'true' || s === '1' || s === 'yes' ? true : null;
}

function checkId(id) {
  if (!ID.test(String(id ?? ''))) {
    throw new Error('a role/template id is letters, digits, "-" and "_", at most 40, starting with a letter or digit');
  }
}

function unquote(raw) {
  const s = String(raw ?? '').trim();
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    return s.slice(1, -1).trim();
  }
  return s;
}

function parse(id, raw, source) {
  const text = String(raw ?? '').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
  const out = { id, name: id, role: '', dir: '.', type: '', model: '', cautions: '', isolate: null, defaultIsolate: false, prompt: text.trim(), source };
  const m = /^---[ \t]*\n([\s\S]*?)\n---[ \t]*(?:\n|$)([\s\S]*)$/.exec(text);
  if (!m) {
    out.defaultIsolate = isDefaultIsolateRole(id, out);
    return out;
  }
  for (const line of m[1].split('\n')) {
    const at = line.indexOf(':');
    if (at < 0) continue;
    const key = line.slice(0, at).trim();
    if (!KEYS.includes(key)) continue;
    const val = unquote(line.slice(at + 1));
    out[key] = key === 'isolate' ? parseIsolateFlag(val) : val;
  }
  out.prompt = m[2].trim();
  if (!out.name) out.name = id;
  if (!out.dir) out.dir = '.';
  out.defaultIsolate = isDefaultIsolateRole(id, out);
  return out;
}

const oneLine = (v) => String(v ?? '').replace(/\s+/g, ' ').trim();

function render(t) {
  const lines = KEYS.map((k) => {
    if (k === 'isolate') return [k, t.isolate === true ? 'true' : ''];
    return [k, oneLine(t[k])];
  })
    .filter(([, v]) => Boolean(v))
    .map(([k, v]) => `${k}: ${v}`);
  return `---\n${lines.join('\n')}\n---\n\n${String(t.prompt ?? '').trim()}\n`;
}

function readDeleted() {
  const out = new Set();
  for (const f of [legacyDeletedFile(), deletedFile()]) {
    try {
      const data = JSON.parse(readFileSync(f, 'utf8'));
      if (Array.isArray(data)) for (const id of data) out.add(String(id));
    } catch {
    }
  }
  return out;
}

function writeDeleted(set) {
  const file = deletedFile();
  const legacy = legacyDeletedFile();
  if (legacy !== file && existsSync(legacy)) {
    try {
      rmSync(legacy, { force: true });
    } catch {
    }
  }
  if (set.size === 0) {
    try {
      rmSync(file, { force: true });
    } catch {
    }
    return;
  }
  atomicWriteJson(file, [...set].sort());
}

function readFrom(dir, id, source) {
  if (!dir) return null;
  try {
    return parse(id, readFileSync(join(dir, `${id}.md`), 'utf8'), source);
  } catch {
    return null;
  }
}

const hasBuiltIn = (id) => existsSync(join(BUILTIN_DIR, `${id}.md`));

function read(id, { cwd = null, deleted = readDeleted() } = {}) {
  const ws = readFrom(workspaceRolesDir(cwd), id, 'workspace');
  if (ws) return ws;
  const userRole = readFrom(userRolesDir(), id, 'user');
  if (userRole) return userRole;
  const legacy = readFrom(legacyTemplatesDir(), id, 'user');
  if (legacy) return legacy;
  if (deleted.has(id)) return null;
  return readFrom(BUILTIN_DIR, id, 'builtin');
}

function collectIds(dir, out, skip = null) {
  if (!dir || !existsSync(dir)) return;
  for (const f of readdirSync(dir)) {
    if (!f.endsWith('.md')) continue;
    const id = f.slice(0, -3);
    if (!ID.test(id)) continue;
    if (skip?.has(id)) continue;
    out.add(id);
  }
}

export function listRoles({ cwd = null } = {}) {
  const deleted = readDeleted();
  const ids = new Set();
  collectIds(BUILTIN_DIR, ids, deleted);
  collectIds(legacyTemplatesDir(), ids);
  collectIds(userRolesDir(), ids);
  collectIds(workspaceRolesDir(cwd), ids);
  return [...ids]
    .map((id) => read(id, { cwd, deleted }))
    .filter(Boolean)
    .sort((a, b) => a.id.localeCompare(b.id));
}

export function getRole(id, { cwd = null } = {}) {
  if (!ID.test(String(id ?? ''))) return null;
  return read(id, { cwd });
}

export function saveRole({ id, name, role, dir, type, model, cautions, isolate, prompt }) {
  checkId(id);
  const existing = cautions === undefined || isolate === undefined ? read(id) : null;
  const resolvedCautions = cautions === undefined ? (existing?.cautions ?? '') : cautions;
  const resolvedIsolate = isolate === undefined ? (existing?.isolate ?? null) : parseIsolateFlag(isolate);
  const t = {
    id,
    name: oneLine(name) || id,
    role: oneLine(role).slice(0, 500),
    dir: oneLine(dir) || '.',
    type: oneLine(type),
    model: oneLine(model).slice(0, 200),
    cautions: oneLine(resolvedCautions).slice(0, 500),
    isolate: resolvedIsolate,
    prompt: String(prompt ?? ''),
  };
  if (/^(\/|[A-Za-z]:|\\)/.test(t.dir) || t.dir.split(/[\\/]/).includes('..')) {
    throw new Error('a role directory must stay inside the workspace: "." or a relative path');
  }
  const file = join(userRolesDir(), `${id}.md`);
  atomicWriteFile(file, render(t));
  // Clear any legacy global/templates/<id>.md file once superseded by global/roles/<id>.md.
  const legacyFile = join(legacyTemplatesDir(), `${id}.md`);
  if (legacyFile !== file && existsSync(legacyFile)) {
    try {
      rmSync(legacyFile, { force: true });
    } catch {
    }
  }
  const deleted = readDeleted();
  if (deleted.delete(id)) writeDeleted(deleted);
  return read(id, { deleted });
}

export function removeRole(id) {
  checkId(id);
  const roleFile = join(userRolesDir(), `${id}.md`);
  const legacyFile = join(legacyTemplatesDir(), `${id}.md`);
  const hasUser = existsSync(roleFile) || existsSync(legacyFile);
  const builtIn = hasBuiltIn(id);
  const deleted = readDeleted();
  if (!hasUser && (!builtIn || deleted.has(id))) throw new Error(`unknown role "${id}"`);
  if (existsSync(roleFile)) rmSync(roleFile, { force: true });
  if (existsSync(legacyFile)) rmSync(legacyFile, { force: true });
  if (builtIn) {
    deleted.add(id);
    writeDeleted(deleted);
  }
  return { removed: id };
}

export function executorRulesFor(roleId, { cwd = null, baseRules = null } = {}) {
  const base = baseRules !== null ? baseRules : executorRules();
  const r = roleId ? getRole(roleId, { cwd }) : null;
  const extra = r ? stripComments(r.prompt) : '';
  return [base, extra].filter(Boolean).join('\n\n---\n\n');
}
