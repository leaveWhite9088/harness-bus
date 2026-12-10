import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
export const SKILL_SOURCE = join(HERE, 'skill', 'SKILL.md');
export const ROUTING_SOURCE = join(HERE, 'skill', 'references', 'routing.md');
export const PLAYBOOKS_SOURCE = join(HERE, 'skill', 'references', 'playbooks.md');
export const CUSTOM_SOURCE = join(HERE, 'skill', 'references', 'custom.md');
const SKILL_NAME = 'harness-bus';

function atomicWrite(file, content) {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.hbus-tmp-${process.pid}`;
  writeFileSync(tmp, content, 'utf8');
  renameSync(tmp, file);
}

function normalizeText(text) {
  return String(text ?? '').replace(/\r\n/g, '\n').trim();
}

function readTextSafe(file) {
  try {
    return readFileSync(file, 'utf8');
  } catch {
    return null;
  }
}

function isCustomized(text, starterNorm) {
  const norm = normalizeText(text);
  return Boolean(norm) && norm !== starterNorm;
}

function removeDirIfEmpty(dir) {
  try {
    if (readdirSync(dir).length === 0) rmSync(dir, { recursive: true, force: true });
  } catch {
    // Missing, not a directory, or not empty: leave it alone.
  }
}

// Each target carries `verified` = the CLI build we actually checked the path against (not the driver pin),
// so a future audit can tell how stale an entry is without re-reading every CLI bundle.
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
  const claudeDir = e.CLAUDE_CONFIG_DIR || join(home, '.claude');
  const codexDir = e.CODEX_HOME || join(home, '.codex');
  const dshDir = e.DSH_HOME || join(home, '.dsh');
  const kimiDir = e.KIMI_CODE_HOME || join(home, '.kimi-code');
  const mcodeDir = e.MINIMAX_DATA_DIR || e.MINIMAX_CONFIG_DIR || join(home, '.minimax');
  const ocDir = join(e.XDG_CONFIG_HOME || join(home, '.config'), 'opencode');
  const ocFallbackDir = join(e.XDG_DATA_HOME || join(home, '.local', 'share'), 'opencode');
  const piAgentDir = e.PI_CODING_AGENT_DIR || join(home, '.pi', 'agent');
  const piDetectDir = e.PI_CODING_AGENT_DIR || join(home, '.pi');
  // qoder resolves its global config dir from QODER_CONFIG_DIR (QODER_HOME only moves its cache/id file).
  const qoderDir = e.QODER_CONFIG_DIR || join(home, '.qoder');
  const grokDir = e.GROK_HOME || join(home, '.grok');
  // Step Code loads user skills from <agentDir>/skills (and ~/.stepcode/skills); STEP_CODING_AGENT_DIR points at the agent dir itself.
  const stepAgentOverride = String(e.STEP_CODING_AGENT_DIR ?? '').trim();
  const stepDir = stepAgentOverride ? resolve(stepAgentOverride) : join(home, '.stepcode');
  // Antigravity 1.5.x discovers machine-local customizations under ~/.gemini/config (its app data lives in ~/.gemini/antigravity-cli).
  const agyConfigDir = join(home, '.gemini', 'config');
  const agyLegacyDir = join(home, '.gemini', 'antigravity', 'skills', SKILL_NAME);
  return [
    mk('shared', 'Shared Agents (.agents)', join(home, '.agents'), join(home, '.agents', 'skills', SKILL_NAME), {
      alwaysInstall: true,
      verified: { on: '2026-12-09', version: 'pi 1.8.0 / qoder 1.1.108 / dsh 0.2.2-rc.5 / kimi 2.9.1 / stepcode 0.1.9' },
    }),
    mk('agy', 'Antigravity', agyConfigDir, join(agyConfigDir, 'skills', SKILL_NAME), {
      legacy: { skillDir: agyLegacyDir },
      verified: { on: '2026-12-09', version: '1.5.26' },
    }),
    mk('claude', 'Claude Code', claudeDir, join(claudeDir, 'skills', SKILL_NAME), {
      verified: { on: '2026-12-09', note: '未实测：仅第三方 CLI 内置文档佐证 (~/.claude/skills/*/SKILL.md)' },
    }),
    mk('codex', 'OpenAI Codex', codexDir, join(codexDir, 'skills', SKILL_NAME), {
      verified: { on: '2026-12-09', note: '未实测：仅第三方 CLI 内置文档佐证 (~/.codex/skills/*/SKILL.md)' },
    }),
    mk('dsh', 'DeepSeek Harness', dshDir, join(dshDir, 'skills', SKILL_NAME), { verified: { on: '2026-12-09', version: '0.2.2-rc.5' } }),
    mk('kimi', 'Kimi Code', kimiDir, join(kimiDir, 'skills', SKILL_NAME), { verified: { on: '2026-12-09', version: '2.9.1' } }),
    mk('mcode', 'MiniMax Code', mcodeDir, join(mcodeDir, 'skills', SKILL_NAME), { verified: { on: '2026-12-09', version: '0.8.5' } }),
    mk('opencode', 'OpenCode', ocDir, join(ocDir, 'skills', SKILL_NAME), {
      fallbackDetectDir: ocFallbackDir,
      verified: { on: '2026-12-09', version: '1.19.6' },
    }),
    mk('pi', 'Pi Coding Agent', piDetectDir, join(piAgentDir, 'skills', SKILL_NAME), { verified: { on: '2026-12-09', version: '1.8.0' } }),
    mk('qoder', 'Qoder', qoderDir, join(qoderDir, 'skills', SKILL_NAME), { verified: { on: '2026-12-09', version: '1.1.108' } }),
    mk('grok', 'Grok Build', grokDir, join(grokDir, 'skills', SKILL_NAME), { verified: { on: '2026-12-09', version: '1.0.107' } }),
    mk('stepcode', 'Step Code', stepDir, join(stepDir, 'skills', SKILL_NAME), { verified: { on: '2026-12-09', version: '0.1.9' } }),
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
      atomicWrite(t.customFile, legacyCustomText);
      action = 'migrated';
    } else {
      // The new location already holds its own customization (or the user asked for a reset): never delete it silently.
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
      skillFile: t.skillFile,
      routingFile: t.routingFile,
      playbooksFile: t.playbooksFile,
      customFile: t.customFile,
    }));
}

export function installSkills({ homeDir = homedir(), env, onlyTargets = null, all = false, resetCustom = false, resetRouting = false } = {}) {
  const allow = onlyTargets?.length ? new Set(onlyTargets) : null;
  const content = readFileSync(SKILL_SOURCE, 'utf8');
  const routingContent = existsSync(ROUTING_SOURCE) ? readFileSync(ROUTING_SOURCE, 'utf8') : null;
  const playbooksContent = existsSync(PLAYBOOKS_SOURCE) ? readFileSync(PLAYBOOKS_SOURCE, 'utf8') : null;
  const customContent = existsSync(CUSTOM_SOURCE) ? readFileSync(CUSTOM_SOURCE, 'utf8') : null;
  const starterNorm = customContent === null ? '' : normalizeText(customContent);
  const shouldResetCustom = Boolean(resetCustom || resetRouting);
  const rows = [];

  for (const t of skillTargets(homeDir, resolveEnvForHome(homeDir, env))) {
    if (allow && !allow.has(t.id)) continue;
    const present = isDetected(t);
    if (!present && !all && !allow?.has(t.id)) {
      rows.push({
        id: t.id,
        label: t.label,
        present: false,
        installed: false,
        action: 'skipped',
        skillFile: t.skillFile,
        routingFile: t.routingFile,
        playbooksFile: t.playbooksFile,
        customFile: t.customFile,
      });
      continue;
    }
    const existed = existsSync(t.skillFile);
    const legacyAction = t.legacy ? migrateLegacySkill(t, starterNorm, { migrateCustom: !shouldResetCustom }) : null;
    atomicWrite(t.skillFile, content);
    let playbooksAction = 'none';
    if (playbooksContent) {
      const pbExisted = existsSync(t.playbooksFile);
      atomicWrite(t.playbooksFile, playbooksContent);
      playbooksAction = pbExisted ? 'updated' : 'installed';
    }
    let routingAction = 'none';
    if (routingContent) {
      const routingExisted = existsSync(t.routingFile);
      atomicWrite(t.routingFile, routingContent);
      routingAction = routingExisted ? 'updated' : 'installed';
    }
    let customAction = 'none';
    if (customContent) {
      const customExisted = existsSync(t.customFile);
      if (!customExisted || shouldResetCustom) {
        atomicWrite(t.customFile, customContent);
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
      action: existed ? 'updated' : 'installed',
      playbooksAction,
      routingAction,
      customAction,
      ...(legacyAction ? { legacyAction } : {}),
      skillFile: t.skillFile,
      routingFile: t.routingFile,
      playbooksFile: t.playbooksFile,
      customFile: t.customFile,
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

function hasCustomizedCustomFile(customFile, starterNorm) {
  if (!existsSync(customFile)) return false;
  try {
    const cur = readFileSync(customFile, 'utf8').replace(/\r\n/g, '\n').trim();
    return Boolean(cur) && cur !== starterNorm;
  } catch {
    return false;
  }
}

export function uninstallSkills({ homeDir = homedir(), env, onlyTargets = null, purgeCustom = false } = {}) {
  const allow = onlyTargets?.length ? new Set(onlyTargets) : null;
  const starterNorm = existsSync(CUSTOM_SOURCE) ? readFileSync(CUSTOM_SOURCE, 'utf8').replace(/\r\n/g, '\n').trim() : '';
  const rows = [];

  for (const t of skillTargets(homeDir, resolveEnvForHome(homeDir, env))) {
    if (allow && !allow.has(t.id)) continue;
    if (!existsSync(t.skillFile) && !existsSync(t.skillDir)) {
      rows.push({ id: t.id, label: t.label, removed: false, customPreserved: false, action: 'not installed', skillFile: t.skillFile });
      continue;
    }
    if (!purgeCustom && hasCustomizedCustomFile(t.customFile, starterNorm)) {
      for (const f of [t.skillFile, t.routingFile, t.playbooksFile]) {
        rmSync(f, { force: true });
      }
      rows.push({
        id: t.id,
        label: t.label,
        removed: true,
        customPreserved: true,
        action: 'removed (kept custom.md)',
        skillFile: t.skillFile,
        customFile: t.customFile,
      });
      continue;
    }
    rmSync(t.skillDir, { recursive: true, force: true });
    rows.push({ id: t.id, label: t.label, removed: true, customPreserved: false, action: 'removed', skillFile: t.skillFile });
  }
  return rows;
}
