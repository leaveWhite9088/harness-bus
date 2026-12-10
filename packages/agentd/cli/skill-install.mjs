import { existsSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { atomicWriteText } from './common.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
export const SKILL_SOURCE = join(HERE, 'skill', 'SKILL.md');
export const ROUTING_SOURCE = join(HERE, 'skill', 'references', 'routing.md');
export const PLAYBOOKS_SOURCE = join(HERE, 'skill', 'references', 'playbooks.md');
export const CUSTOM_SOURCE = join(HERE, 'skill', 'references', 'custom.md');
const SKILL_NAME = 'harness-bus';

const normalizeText = (text) => String(text ?? '').replace(/\r\n/g, '\n').trim();
const isCustomized = (text, starterNorm) => {
  const norm = normalizeText(text);
  return Boolean(norm) && norm !== starterNorm;
};

function readTextSafe(file) {
  try {
    return readFileSync(file, 'utf8');
  } catch {
    return null;
  }
}

function removeDirIfEmpty(dir) {
  try {
    if (readdirSync(dir).length === 0) rmSync(dir, { recursive: true, force: true });
  } catch {}
}

export function skillTargets(home = homedir(), env = process.env) {
  const e = env ?? {};
  const mk = (id, label, detectDir, skillDir, extra = {}) => ({
    id,
    label,
    detectDir,
    skillDir,
    skillFile: join(skillDir, 'SKILL.md'),
    routingFile: join(skillDir, 'references', 'routing.md'),
    playbooksFile: join(skillDir, 'references', 'playbooks.md'),
    customFile: join(skillDir, 'references', 'custom.md'),
    ...extra,
  });
  const std = (id, label, dir, extra) => mk(id, label, dir, join(dir, 'skills', SKILL_NAME), extra);
  const stepOverride = String(e.STEP_CODING_AGENT_DIR ?? '').trim();
  const piAgentDir = e.PI_CODING_AGENT_DIR || join(home, '.pi', 'agent');
  return [
    std('shared', 'Shared Agents (.agents)', join(home, '.agents'), { alwaysInstall: true }),
    std('agy', 'Antigravity', join(home, '.gemini', 'config'), { legacy: { skillDir: join(home, '.gemini', 'antigravity', 'skills', SKILL_NAME) } }),
    std('claude', 'Claude Code', e.CLAUDE_CONFIG_DIR || join(home, '.claude')),
    std('codex', 'OpenAI Codex', e.CODEX_HOME || join(home, '.codex')),
    std('dsh', 'DeepSeek Harness', e.DSH_HOME || join(home, '.dsh')),
    std('kimi', 'Kimi Code', e.KIMI_CODE_HOME || join(home, '.kimi-code')),
    std('mcode', 'MiniMax Code', e.MINIMAX_DATA_DIR || e.MINIMAX_CONFIG_DIR || join(home, '.minimax')),
    std('opencode', 'OpenCode', join(e.XDG_CONFIG_HOME || join(home, '.config'), 'opencode'), {
      fallbackDetectDir: join(e.XDG_DATA_HOME || join(home, '.local', 'share'), 'opencode'),
    }),
    mk('pi', 'Pi Coding Agent', e.PI_CODING_AGENT_DIR || join(home, '.pi'), join(piAgentDir, 'skills', SKILL_NAME)),
    std('qoder', 'Qoder', e.QODER_CONFIG_DIR || join(home, '.qoder')),
    std('grok', 'Grok Build', e.GROK_HOME || join(home, '.grok')),
    std('stepcode', 'Step Code', stepOverride ? resolve(stepOverride) : join(home, '.stepcode')),
  ];
}

function resolveEnvForHome(homeDir, env) {
  if (env !== undefined) return env;
  return homeDir === homedir() ? process.env : {};
}

function isDetected(t) {
  return Boolean(
    t.alwaysInstall ||
      (t.detectDir && existsSync(t.detectDir)) ||
      (t.fallbackDetectDir && existsSync(t.fallbackDetectDir)) ||
      existsSync(t.skillFile),
  );
}

// Move a retired target directory out of the way: keep the user's customized references/custom.md,
// drop the hbus-owned files, and remove the directory only when nothing else is left in it.
function migrateLegacySkill(t, starterNorm, { migrateCustom }) {
  const legacyDir = t.legacy?.skillDir;
  if (!legacyDir || legacyDir === t.skillDir || !existsSync(legacyDir)) return null;
  const legacyCustom = join(legacyDir, 'references', 'custom.md');
  const legacyCustomText = readTextSafe(legacyCustom);
  const newCustomText = readTextSafe(t.customFile);
  const legacyCustomized = legacyCustomText !== null && isCustomized(legacyCustomText, starterNorm);
  const newCustomized = newCustomText !== null && isCustomized(newCustomText, starterNorm);

  let action = 'removed';
  let keepLegacyCustom = false;
  if (legacyCustomText !== null && legacyCustomized) {
    if (migrateCustom && !newCustomized) {
      atomicWriteText(t.customFile, legacyCustomText);
      action = 'migrated';
    } else {
      keepLegacyCustom = true;
      action = 'kept-custom';
    }
  }

  for (const file of [join(legacyDir, 'SKILL.md'), join(legacyDir, 'references', 'routing.md'), join(legacyDir, 'references', 'playbooks.md')]) {
    rmSync(file, { force: true });
  }
  if (!keepLegacyCustom) rmSync(legacyCustom, { force: true });
  removeDirIfEmpty(join(legacyDir, 'references'));
  removeDirIfEmpty(legacyDir);
  return action;
}

const fileFields = (t) => ({ skillFile: t.skillFile, routingFile: t.routingFile, playbooksFile: t.playbooksFile, customFile: t.customFile });

function writeManagedFile(file, content) {
  if (!content) return 'none';
  const existed = existsSync(file);
  atomicWriteText(file, content);
  return existed ? 'updated' : 'installed';
}

export function statusSkills({ homeDir = homedir(), env, onlyTargets = null } = {}) {
  const allow = onlyTargets?.length ? new Set(onlyTargets) : null;
  return skillTargets(homeDir, resolveEnvForHome(homeDir, env))
    .filter((t) => !allow || allow.has(t.id))
    .map((t) => ({
      id: t.id,
      label: t.label,
      present: isDetected(t),
      installed: existsSync(t.skillFile),
      routingInstalled: existsSync(t.routingFile),
      playbooksInstalled: existsSync(t.playbooksFile),
      customInstalled: existsSync(t.customFile),
      ...fileFields(t),
    }));
}

export function installSkills({ homeDir = homedir(), env, onlyTargets = null, all = false, resetCustom = false, resetRouting = false } = {}) {
  const allow = onlyTargets?.length ? new Set(onlyTargets) : null;
  const content = readFileSync(SKILL_SOURCE, 'utf8');
  const routingContent = readTextSafe(ROUTING_SOURCE);
  const playbooksContent = readTextSafe(PLAYBOOKS_SOURCE);
  const customContent = readTextSafe(CUSTOM_SOURCE);
  const starterNorm = customContent === null ? '' : normalizeText(customContent);
  const shouldResetCustom = Boolean(resetCustom || resetRouting);
  const rows = [];

  for (const t of skillTargets(homeDir, resolveEnvForHome(homeDir, env))) {
    if (allow && !allow.has(t.id)) continue;
    const present = isDetected(t);
    if (!present && !all && !allow?.has(t.id)) {
      rows.push({ id: t.id, label: t.label, present: false, installed: false, action: 'skipped', ...fileFields(t) });
      continue;
    }
    const legacyAction = t.legacy ? migrateLegacySkill(t, starterNorm, { migrateCustom: !shouldResetCustom }) : null;
    const action = writeManagedFile(t.skillFile, content);
    const playbooksAction = writeManagedFile(t.playbooksFile, playbooksContent);
    const routingAction = writeManagedFile(t.routingFile, routingContent);
    let customAction = 'none';
    if (customContent) {
      const customExisted = existsSync(t.customFile);
      if (!customExisted || shouldResetCustom) {
        atomicWriteText(t.customFile, customContent);
        customAction = customExisted ? 'reset' : 'installed';
      } else {
        customAction = 'kept';
      }
    }
    rows.push({
      id: t.id,
      label: t.label,
      present: true,
      installed: true,
      action,
      playbooksAction,
      routingAction,
      customAction,
      ...(legacyAction ? { legacyAction } : {}),
      ...fileFields(t),
    });
  }
  return rows;
}

// `hbus init` skill section: installed rows plus one summary line for targets that were skipped.
export function formatSkillInstallLines(rows) {
  const list = rows ?? [];
  const lines = [];
  for (const r of list) {
    if (!r.installed && r.action === 'skipped') continue;
    const tags = [r.action];
    if (r.playbooksAction && r.playbooksAction !== 'none') tags.push(`playbooks:${r.playbooksAction}`);
    if (r.routingAction && r.routingAction !== 'none') tags.push(`routing:${r.routingAction}`);
    if (r.customAction && r.customAction !== 'none') tags.push(`custom:${r.customAction}`);
    if (r.legacyAction) tags.push(`legacy:${r.legacyAction}`);
    lines.push(`  ✓ ${String(r.label ?? '').padEnd(24)} [${tags.join(', ')}] -> ${r.skillFile}`);
  }
  const skipped = list.filter((r) => !r.installed && r.action === 'skipped').map((r) => r.id);
  if (skipped.length) {
    lines.push(`  · 已跳过 ${skipped.length} 个未探测到的目标: ${skipped.join(', ')}（可用 --all 强制分发，或 --targets <id,id> 指定）`);
  }
  return lines;
}

// `hbus doctor` skill section: every target is listed so the table size and the installed count can be compared at a glance.
export function formatSkillStatusLines(rows) {
  return (rows ?? []).map((s) =>
    s.present || s.installed
      ? `  ${s.installed ? '✓' : '·'} ${String(s.label ?? '').padEnd(24)} -> ${s.skillFile}`
      : `  · ${String(s.label ?? '').padEnd(24)} 未探测到`,
  );
}

export function uninstallSkills({ homeDir = homedir(), env, onlyTargets = null, purgeCustom = false } = {}) {
  const allow = onlyTargets?.length ? new Set(onlyTargets) : null;
  const starterNorm = normalizeText(readTextSafe(CUSTOM_SOURCE));
  const rows = [];

  for (const t of skillTargets(homeDir, resolveEnvForHome(homeDir, env))) {
    if (allow && !allow.has(t.id)) continue;
    if (!existsSync(t.skillFile) && !existsSync(t.skillDir)) {
      rows.push({ id: t.id, label: t.label, removed: false, customPreserved: false, action: 'not installed', skillFile: t.skillFile });
      continue;
    }
    const cur = readTextSafe(t.customFile);
    if (!purgeCustom && cur !== null && isCustomized(cur, starterNorm)) {
      for (const f of [t.skillFile, t.routingFile, t.playbooksFile]) rmSync(f, { force: true });
      rows.push({ id: t.id, label: t.label, removed: true, customPreserved: true, action: 'removed (kept custom.md)', skillFile: t.skillFile, customFile: t.customFile });
      continue;
    }
    rmSync(t.skillDir, { recursive: true, force: true });
    rows.push({ id: t.id, label: t.label, removed: true, customPreserved: false, action: 'removed', skillFile: t.skillFile });
  }
  return rows;
}
