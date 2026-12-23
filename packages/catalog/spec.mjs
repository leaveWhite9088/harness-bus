import { dirname, isAbsolute, join, resolve } from 'node:path';
import rawCatalog from './clis.json' with { type: 'json' };

function deepFreeze(val) {
  if (!val || typeof val !== 'object' || val instanceof RegExp || Object.isFrozen(val)) return val;
  if (Array.isArray(val)) {
    for (const item of val) deepFreeze(item);
  } else {
    for (const v of Object.values(val)) deepFreeze(v);
  }
  return Object.freeze(val);
}

function hydrateCliSpec(entry) {
  const binaryMatch = entry.binaryMatch
    ? {
        preferDirs: [...(entry.binaryMatch.preferDirs ?? [])],
        ...(entry.binaryMatch.rejectVersionPattern
          ? { rejectVersionRe: new RegExp(entry.binaryMatch.rejectVersionPattern, entry.binaryMatch.rejectVersionFlags ?? '') }
          : {}),
      }
    : undefined;
  return deepFreeze({
    ...entry,
    packages: (entry.packages ?? []).map((p) => ({ ...p })),
    binaries: (entry.binaries ?? []).map((b) => ({ ...b })),
    ...(binaryMatch ? { binaryMatch } : {}),
  });
}

export const CLI_SPECS = deepFreeze(rawCatalog.clis.map(hydrateCliSpec));
const CLI_SPEC_BY_TYPE = Object.freeze(Object.fromEntries(CLI_SPECS.map((c) => [c.type, c])));
export const CLI_TYPES = Object.freeze(CLI_SPECS.map((c) => c.type));
export const DEFAULT_CLI_ORDER = Object.freeze([...rawCatalog.defaultCliOrder]);
export const SHOWCASE_ORDER = Object.freeze([...rawCatalog.showcaseOrder]);
const SKILL_TARGET_ORDER = Object.freeze([...rawCatalog.skillTargetOrder]);
const SHARED_SKILL_TARGET = deepFreeze({ ...rawCatalog.sharedSkillTarget });

const MODEL_FAMILY_RULES = deepFreeze(
  rawCatalog.modelFamilies.map((r) => ({ family: r.family, re: new RegExp(r.pattern, r.flags ?? '') })),
);

const BYPASS_BY_PKG = new Map();
const BINARY_ENV_OVERRIDES = new Map();
const ALL_BYPASS_ENV_KEYS = [];
for (const c of CLI_SPECS) {
  for (const item of c.platformDepsBypass ?? []) {
    const prev = BYPASS_BY_PKG.get(item.pkg) ?? [];
    const merged = [...new Set([...prev, ...(item.envKeys ?? [])])];
    BYPASS_BY_PKG.set(item.pkg, Object.freeze(merged));
    if (item.bin && item.envKeys?.length) {
      const prevBin = BINARY_ENV_OVERRIDES.get(item.bin) ?? [];
      BINARY_ENV_OVERRIDES.set(item.bin, Object.freeze([...new Set([...prevBin, ...item.envKeys])]));
    }
    for (const k of item.envKeys ?? []) {
      if (!ALL_BYPASS_ENV_KEYS.includes(k)) ALL_BYPASS_ENV_KEYS.push(k);
    }
  }
}

export const PLATFORM_DEPS_BYPASS_ENV_KEYS = Object.freeze(ALL_BYPASS_ENV_KEYS);

export function platformDepsBypassEnvFor(pkgName) {
  return BYPASS_BY_PKG.get(pkgName) ?? [];
}

export function binaryEnvOverridesFor(binName) {
  return BINARY_ENV_OVERRIDES.get(binName) ?? [];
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
    if (key.startsWith('XDG_') && !isAbsolute(raw)) continue;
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

function collectCliPlatformDirs(field, env = {}, baseHome = '', platform = 'linux') {
  const out = [];
  const e = env ?? {};
  for (const c of CLI_SPECS) {
    for (const d of c[field] ?? []) {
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

export function cliBinaryDirs(env = {}, baseHome = '', platform = 'linux') {
  return collectCliPlatformDirs('binaryDirs', env, baseHome, platform);
}

export function cliNodeModuleDirs(env = {}, baseHome = '', platform = 'linux') {
  return collectCliPlatformDirs('nodeModuleDirs', env, baseHome, platform);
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
    if (s.legacyDir) extra.legacy = { skillDir: join(resolveDirSpec(s.legacyDir, env, home), 'skills', skillName) };
    if (s.verified) extra.verified = s.verified;
    byId.set(c.type, mk(c.type, c.skillLabel || c.label, detectDir, join(rootDir, 'skills', skillName), extra));
  }

  return SKILL_TARGET_ORDER.map((id) => byId.get(id)).filter(Boolean);
}

export function cliHeadlineVersion(spec) {
  if (!spec) return { version: null, adapterVersion: null };
  const pkgs = Array.isArray(spec.packages) ? spec.packages : [];
  const bins = Array.isArray(spec.binaries) ? spec.binaries : [];
  if (pkgs.length > 0) {
    const adapter = pkgs.find((p) => p.role === 'adapter') ?? null;
    const primary = pkgs.find((p) => p.role !== 'adapter') ?? pkgs[0];
    return {
      version: primary?.version ?? null,
      adapterVersion: adapter && adapter !== primary ? adapter.version : null,
    };
  }
  return { version: bins[0]?.version ?? null, adapterVersion: null };
}

export function describeCliInstall(spec) {
  if (!spec) return null;
  const pkgs = Array.isArray(spec.packages) ? spec.packages.map((p) => ({ name: p.name, version: p.version })) : [];
  const bins = Array.isArray(spec.binaries) ? spec.binaries.map((b) => ({ name: b.name, version: b.version })) : [];
  const kind = spec.install?.kind ?? (pkgs.length > 0 ? 'npm' : 'binary');
  const installCommand = pkgs.length > 0 ? `npm install -g ${pkgs.map((p) => `${p.name}@${p.version}`).join(' ')}` : null;
  const latestCommand = pkgs.length > 0 ? `npm install -g ${pkgs.map((p) => p.name).join(' ')}` : null;
  const installNote = typeof spec.install?.note === 'string' && spec.install.note.trim() ? spec.install.note.trim() : null;
  const installHint = installCommand
    ? (installNote ? `${installCommand}（${installNote}）` : installCommand)
    : (installNote || (kind === 'service' ? '请连接已运行的本地服务' : `请按 ${spec.label || spec.type} 官方安装指引获取独立二进制`));
  const providerProtocols = spec.provider
    ? [...new Set((spec.provider.protocols ?? [spec.provider.protocol]).filter(Boolean))]
    : [];
  return {
    type: spec.type,
    label: spec.label,
    kind,
    packages: pkgs,
    binaries: bins,
    verified: spec.verified?.on ? spec.verified : null,
    login: spec.auth?.login ?? null,
    providerProtocols,
    installCommand,
    latestCommand,
    installNote,
    installHint,
  };
}

export function cliCapabilityGroups() {
  const npmTypes = [];
  const binaryTypes = [];
  const serviceTypes = [];
  const providerTypes = [];
  const nativeOnlyTypes = [];
  const statusCommandTypes = [];
  const deviceLoginTypes = [];
  const nonDeviceLoginTypes = [];
  const openaiChatTypes = [];

  for (const c of CLI_SPECS) {
    if (c.install?.kind === 'service') serviceTypes.push(c.type);
    else if (c.packages.length > 0) npmTypes.push(c.type);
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
    serviceTypes,
    providerTypes,
    nativeOnlyTypes,
    statusCommandTypes,
    deviceLoginTypes,
    nonDeviceLoginTypes,
    openaiChatTypes,
  };
}
