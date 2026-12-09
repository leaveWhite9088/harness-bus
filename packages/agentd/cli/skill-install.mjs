import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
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
  const qoderDir = e.QODER_HOME || join(home, '.qoder');
  const grokDir = e.GROK_HOME || join(home, '.grok');
  const stepAgentOverride = String(e.STEP_CODING_AGENT_DIR ?? '').trim();
  const stepDir = stepAgentOverride
    ? (dirname(resolve(stepAgentOverride)) === resolve(stepAgentOverride) ? resolve(stepAgentOverride) : dirname(resolve(stepAgentOverride)))
    : join(home, '.stepcode');
  return [
    mk('shared', 'Shared Agents (.agents)', join(home, '.agents'), join(home, '.agents', 'skills', SKILL_NAME), { alwaysInstall: true }),
    mk('agy', 'Antigravity', join(home, '.gemini'), join(home, '.gemini', 'antigravity', 'skills', SKILL_NAME)),
    mk('claude', 'Claude Code', claudeDir, join(claudeDir, 'skills', SKILL_NAME)),
    mk('codex', 'OpenAI Codex', codexDir, join(codexDir, 'skills', SKILL_NAME)),
    mk('dsh', 'DeepSeek Harness', dshDir, join(dshDir, 'skills', SKILL_NAME)),
    mk('kimi', 'Kimi Code', kimiDir, join(kimiDir, 'skills', SKILL_NAME)),
    mk('mcode', 'MiniMax Code', mcodeDir, join(mcodeDir, 'skills', SKILL_NAME)),
    mk('opencode', 'OpenCode', ocDir, join(ocDir, 'skills', SKILL_NAME), { fallbackDetectDir: ocFallbackDir }),
    mk('pi', 'Pi Coding Agent', piDetectDir, join(piAgentDir, 'skills', SKILL_NAME)),
    mk('qoder', 'Qoder', qoderDir, join(qoderDir, 'skills', SKILL_NAME)),
    mk('grok', 'Grok Build', grokDir, join(grokDir, 'skills', SKILL_NAME)),
    mk('stepcode', 'Step Code', stepDir, join(stepDir, 'skills', SKILL_NAME)),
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
      skillFile: t.skillFile,
      routingFile: t.routingFile,
      playbooksFile: t.playbooksFile,
      customFile: t.customFile,
    });
  }
  return rows;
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
