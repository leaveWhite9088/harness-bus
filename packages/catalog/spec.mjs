import { dirname, join, resolve } from 'node:path';
import rawCatalog from './clis.json' with { type: 'json' };

function hydrateCliSpec(entry) {
  const binaryMatch = entry.binaryMatch
    ? {
        preferDirs: [...(entry.binaryMatch.preferDirs ?? [])],
        ...(entry.binaryMatch.rejectVersionPattern
          ? { rejectVersionRe: new RegExp(entry.binaryMatch.rejectVersionPattern, entry.binaryMatch.rejectVersionFlags ?? '') }
          : {}),
      }
    : undefined;
  return Object.freeze({
    ...entry,
    packages: Object.freeze((entry.packages ?? []).map((p) => Object.freeze({ ...p }))),
    binaries: Object.freeze((entry.binaries ?? []).map((b) => Object.freeze({ ...b }))),
    ...(binaryMatch ? { binaryMatch: Object.freeze(binaryMatch) } : {}),
  });
}

export const CLI_SPECS = Object.freeze(rawCatalog.clis.map(hydrateCliSpec));
const CLI_SPEC_BY_TYPE = Object.freeze(Object.fromEntries(CLI_SPECS.map((c) => [c.type, c])));
export const CLI_TYPES = Object.freeze(CLI_SPECS.map((c) => c.type));
export const DEFAULT_CLI_ORDER = Object.freeze([...rawCatalog.defaultCliOrder]);
export const SKILL_TARGET_ORDER = Object.freeze([...rawCatalog.skillTargetOrder]);
export const SHARED_SKILL_TARGET = Object.freeze(rawCatalog.sharedSkillTarget);

const MODEL_FAMILY_RULES = Object.freeze(
  rawCatalog.modelFamilies.map((r) => Object.freeze({ family: r.family, re: new RegExp(r.pattern, r.flags ?? '') })),
);

const BYPASS_BY_PKG = new Map();
const ALL_BYPASS_ENV_KEYS = [];
for (const c of CLI_SPECS) {
  for (const item of c.platformDepsBypass ?? []) {
    const keys = [...(item.envKeys ?? [])];
    BYPASS_BY_PKG.set(item.pkg, Object.freeze(keys));
    for (const k of keys) {
      if (!ALL_BYPASS_ENV_KEYS.includes(k)) ALL_BYPASS_ENV_KEYS.push(k);
    }
  }
}

export const PLATFORM_DEPS_BYPASS_ENV_KEYS = Object.freeze(ALL_BYPASS_ENV_KEYS);

export function platformDepsBypassEnvFor(pkgName) {
  return BYPASS_BY_PKG.get(pkgName) ?? [];
}

export function getCliSpec(type) {
  return CLI_SPEC_BY_TYPE[type] ?? null;
}

export function detectModelFamily(model) {
  const s = String(model ?? '');
  for (const rule of MODEL_FAMILY_RULES) {
    if (rule.re.test(s)) return rule.family;
  }
  return null;
}

export function resolveDirSpec(dir, env = {}, home = '', { resolveEnv = false } = {}) {
  if (!dir) return null;
  const e = env ?? {};
  for (const key of dir.env ?? []) {
    const raw = String(e[key] ?? '').trim();
    if (!raw) continue;
    const base = resolveEnv || dir.fromEnv === 'parent' || dir.fromEnv === 'resolve' ? resolve(raw) : raw;
    if (dir.fromEnv === 'parent') {
      const parent = dirname(base);
      return parent === base ? base : parent;
    }
    if (dir.subdir) return join(base, dir.subdir);
    return base;
  }
  return dir.home ? join(home, ...dir.home.split('/')) : null;
}

export function cliBinaryDirs(env = {}, baseHome = '', platform = 'linux') {
  const out = [];
  const e = env ?? {};
  for (const c of CLI_SPECS) {
    for (const d of c.binaryDirs ?? []) {
      if (d.platform && d.platform !== platform) continue;
      if (d.env && e[d.env]) {
        out.push(join(e[d.env], ...(d.envSubdir ?? [])));
      } else if (d.homeSubdir?.length) {
        out.push(join(baseHome, ...d.homeSubdir));
      }
    }
  }
  return out;
}

export function buildSkillTargetSpecs(home, env = {}, skillName = 'harness-bus') {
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

  const byId = new Map();
  const sharedDir = resolveDirSpec(SHARED_SKILL_TARGET.dir, env, home);
  byId.set(
    SHARED_SKILL_TARGET.id,
    mk(SHARED_SKILL_TARGET.id, SHARED_SKILL_TARGET.label, sharedDir, join(sharedDir, 'skills', skillName), {
      alwaysInstall: Boolean(SHARED_SKILL_TARGET.alwaysInstall),
      verified: SHARED_SKILL_TARGET.verified,
    }),
  );

  for (const c of CLI_SPECS) {
    const s = c.skill;
    if (!s) continue;
    const rootDir = resolveDirSpec(s.dir, env, home);
    const detectDir = s.detectDir ? resolveDirSpec(s.detectDir, env, home) : rootDir;
    const extra = {};
    if (s.fallbackDetectDir) extra.fallbackDetectDir = resolveDirSpec(s.fallbackDetectDir, env, home);
    if (s.legacySkillDir) extra.legacy = { skillDir: resolveDirSpec(s.legacySkillDir, env, home) };
    if (s.verified) extra.verified = s.verified;
    byId.set(c.type, mk(c.type, c.skillLabel || c.label, detectDir, join(rootDir, 'skills', skillName), extra));
  }

  return SKILL_TARGET_ORDER.map((id) => byId.get(id)).filter(Boolean);
}

export function cliCapabilityGroups() {
  const npmTypes = [];
  const binaryTypes = [];
  const providerTypes = [];
  const nativeOnlyTypes = [];
  const statusCommandTypes = [];
  const deviceLoginTypes = [];
  const nonDeviceLoginTypes = [];
  const openaiChatTypes = [];

  for (const c of CLI_SPECS) {
    if (c.packages.length > 0) npmTypes.push(c.type);
    else binaryTypes.push(c.type);

    if (c.provider) {
      providerTypes.push(c.type);
      const protos = c.provider.protocols ?? [c.provider.protocol];
      if (protos.includes('openai') && c.provider.wireApi !== 'responses') {
        openaiChatTypes.push(c.type);
      }
    } else {
      nativeOnlyTypes.push(c.type);
    }

    if (c.auth?.status) statusCommandTypes.push(c.type);
    if (c.auth?.deviceLogin) deviceLoginTypes.push(c.type);
    else nonDeviceLoginTypes.push(c.type);
  }

  return {
    total: CLI_SPECS.length,
    skillTargetTotal: SKILL_TARGET_ORDER.length,
    npmTypes,
    binaryTypes,
    providerTypes,
    nativeOnlyTypes,
    statusCommandTypes,
    deviceLoginTypes,
    nonDeviceLoginTypes,
    openaiChatTypes,
  };
}
