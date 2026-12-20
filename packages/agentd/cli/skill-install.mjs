import { existsSync, readdirSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildSkillTargetSpecs } from '@harness-bus/catalog';
import { atomicWriteText } from './common.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
export const SKILL_SOURCE = join(HERE, 'skill', 'SKILL.md');
export const ROUTING_SOURCE = join(HERE, 'skill', 'references', 'routing.md');
export const PLAYBOOKS_SOURCE = join(HERE, 'skill', 'references', 'playbooks.md');
export const CUSTOM_SOURCE = join(HERE, 'skill', 'references', 'custom.md');
const SKILL_NAME = 'harness-bus';
const HOST_SELF_CHECK_MARKER = '<!-- HOST_SELF_CHECK -->';
const MODEL_OVERRIDE_NOTE = '如果当前通过第三方渠道切换了其他模型，以实际运行的模型为准，关键任务前对照 `references/routing.md` 第三、四节校准判断。';
const NEUTRAL_SELF_CHECK =
  '> **主控自检提醒** 开展关键论证、方案拍板或异构复核前，请按当前实际运行的模型查阅 `references/routing.md` 第三、四节校准判断，把已经核实的事实和尚未验证的推断分开说明。';
const HOST_SELF_CHECKS = Object.freeze({
  agy: `> **主控自检提醒（Antigravity / Gemini 常见主力）** 局部跑通或推进顺畅时先别急着下结论，动笔前亲自核对原始日志、失败条件和反例，重要结论另开干净会话复核。\n> ${MODEL_OVERRIDE_NOTE}`,
  codex: `> **主控自检提醒（Codex / GPT 常见主力）** 复核与拍板时把有实据且直接影响结果的问题，和低概率边界风险分开看，别忽略时间、算力成本和已经确定的取舍。\n> ${MODEL_OVERRIDE_NOTE}`,
  claude: `> **主控自检提醒（Claude Code / Claude 常见主力）** 把文字写得顺畅和事实本身是否正确分开看，改码严格守住允许的文件范围，用户提出的修正和反面证据先核实再收口。\n> ${MODEL_OVERRIDE_NOTE}`,
  dsh: `> **主控自检提醒（DeepSeek Harness / DeepSeek 常见主力）** 给出结论前把推理依据、前置条件和上下游调用链影响补全，避免回答过短漏掉周边约束。\n> ${MODEL_OVERRIDE_NOTE}`,
  kimi: `> **主控自检提醒（Kimi Code / Kimi 常见主力）** 读完长材料后先把核心结论、原始路径和核对依据收束清楚，避免展开过多细节盖住关键判断。\n> ${MODEL_OVERRIDE_NOTE}`,
  mcode: `> **主控自检提醒（MiniMax Code / MiniMax 常见主力）** 动手前先锁定方案边界和验收命令，遇到尚未拍板的取舍先回主线确认，交付后核对 \`hbus thread diff\` 和实跑测试。\n> ${MODEL_OVERRIDE_NOTE}`,
});

function renderSkillForTarget(template, targetId, { neutral = false } = {}) {
  const raw = String(template ?? '');
  if (!raw.includes(HOST_SELF_CHECK_MARKER)) return raw;
  const eol = raw.includes('\r\n') ? '\r\n' : '\n';
  const note = !neutral && Object.hasOwn(HOST_SELF_CHECKS, targetId) ? HOST_SELF_CHECKS[targetId] : NEUTRAL_SELF_CHECK;
  return raw.replace(HOST_SELF_CHECK_MARKER, note.replace(/\n/g, eol));
}

function canonicalSkillPath(filePath) {
  let cur = resolve(String(filePath));
  const tail = [];
  for (;;) {
    try {
      const real = (realpathSync.native ?? realpathSync)(cur);
      const full = tail.length ? join(real, ...tail.reverse()) : real;
      return process.platform === 'win32' ? full.toLowerCase() : full;
    } catch {
      const parent = dirname(cur);
      if (parent === cur) {
        const full = tail.length ? join(cur, ...tail.reverse()) : cur;
        return process.platform === 'win32' ? full.toLowerCase() : full;
      }
      tail.push(basename(cur));
      cur = parent;
    }
  }
}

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
  } catch {
    // Missing, not a directory, or not empty: leave it alone.
  }
}

export function skillTargets(home = homedir(), env = process.env) {
  return buildSkillTargetSpecs(home, env, SKILL_NAME);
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
  if (!legacyDir || !existsSync(legacyDir) || canonicalSkillPath(legacyDir) === canonicalSkillPath(t.skillDir)) return null;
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
  const allTargets = skillTargets(homeDir, resolveEnvForHome(homeDir, env));
  const pathCounts = new Map();
  const targetCanonPaths = new Map();
  for (const t of allTargets) {
    const key = canonicalSkillPath(t.skillFile);
    targetCanonPaths.set(t.id, key);
    pathCounts.set(key, (pathCounts.get(key) ?? 0) + 1);
  }
  const rows = [];

  for (const t of allTargets) {
    if (allow && !allow.has(t.id)) continue;
    const present = isDetected(t);
    if (!present && !all && !allow?.has(t.id)) {
      rows.push({ id: t.id, label: t.label, present: false, installed: false, action: 'skipped', ...fileFields(t) });
      continue;
    }
    const legacyAction = t.legacy ? migrateLegacySkill(t, starterNorm, { migrateCustom: !shouldResetCustom }) : null;
    const collides = (pathCounts.get(targetCanonPaths.get(t.id)) ?? 0) > 1;
    const renderedSkill = renderSkillForTarget(content, t.id, { neutral: collides });
    const action = writeManagedFile(t.skillFile, renderedSkill);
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
      present,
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
    s.installed
      ? `  ✓ ${String(s.label ?? '').padEnd(24)} -> ${s.skillFile}`
      : s.present
        ? `  · ${String(s.label ?? '').padEnd(24)} 未安装（运行 "hbus init" 补装）`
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
    const officialFiles = [t.skillFile, t.routingFile, t.playbooksFile];
    const hadOfficial = officialFiles.some((f) => existsSync(f));
    const customExists = existsSync(t.customFile);
    const cur = customExists ? readTextSafe(t.customFile) : null;
    const preserveCustom = Boolean(!purgeCustom && customExists && (cur === null || isCustomized(cur, starterNorm)));

    for (const f of officialFiles) {
      if (existsSync(f)) rmSync(f, { force: true });
    }
    let removedCustom = false;
    if (customExists && !preserveCustom) {
      rmSync(t.customFile, { force: true });
      removedCustom = true;
    }
    removeDirIfEmpty(join(t.skillDir, 'references'));
    removeDirIfEmpty(t.skillDir);

    const removed = hadOfficial || removedCustom;
    if (preserveCustom) {
      rows.push({
        id: t.id,
        label: t.label,
        removed,
        customPreserved: true,
        action: removed ? 'removed (kept custom.md)' : 'not installed (kept custom.md)',
        skillFile: t.skillFile,
        customFile: t.customFile,
      });
      continue;
    }
    rows.push({
      id: t.id,
      label: t.label,
      removed,
      customPreserved: false,
      action: removed ? 'removed' : 'not installed',
      skillFile: t.skillFile,
    });
  }
  return rows;
}
