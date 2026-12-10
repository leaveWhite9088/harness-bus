import { existsSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { describeDriverInstall, drivers as allDrivers } from '@harness-bus/drivers';
import { authDirOf } from './auth.mjs';
import { behaviourOf } from './probe.mjs';

const RANK = { ok: 0, newer: 1, unknown: 2, older: 3, broken: 4, missing: 5 };

export const worst = (statuses) => statuses.reduce((a, b) => (RANK[b] > RANK[a] ? b : a), 'ok');

const HINT_RULES = {
  claude: {
    files: ['settings.json', '.claude.json'],
    extraCheck: (env, home) => !env.CLAUDE_CONFIG_DIR && existsSync(join(home, '.claude.json')),
    message: (dir) => `no ${join(dir, 'settings.json')}: the endpoint and login of Claude Code are not configured here`,
  },
  pi: { files: ['auth.json', 'models.json'], message: (dir) => `pi has no credentials or custom models in ${dir}` },
  kimi: { files: ['config.toml', 'credentials'], message: (dir) => `kimi has no login or config in ${dir}` },
  agy: { files: ['settings.json', 'jetski_state.pbtxt'], message: (dir) => `agy has no login or settings in ${dir}` },
  qoder: {
    nonEmptyDir: '.auth',
    message: (dir) => `qoder has no login in ${join(dir, '.auth')}: run "qodercli login" or set QODER_PERSONAL_ACCESS_TOKEN`,
  },
  grok: {
    files: ['auth.json', 'credentials.json', 'config.toml'],
    message: (dir) => `grok has no login or config in ${dir}: run "grok login", set XAI_API_KEY, or bind a custom provider`,
  },
  stepcode: {
    files: ['auth.json', 'models.json', 'config.toml'],
    message: (dir) => `stepcode has no login or config in ${dir}: run "step login", set STEP_API_KEY, or bind a custom provider`,
  },
};

export function hintsFor(type, env = process.env) {
  const rule = HINT_RULES[type];
  const spec = allDrivers[type]?.auth;
  if (!rule || !spec) return [];
  if (spec.envKeys?.some((k) => Boolean(env[k]))) return [];
  const home = homedir();
  const dir = authDirOf(spec, env, home);
  if (!dir) return [];
  if (rule.nonEmptyDir) {
    try {
      const target = join(dir, rule.nonEmptyDir);
      if (existsSync(target) && readdirSync(target).length > 0) return [];
    } catch {}
    return [rule.message(dir)];
  }
  const hasAny = rule.files.some((f) => existsSync(join(dir, f))) || Boolean(rule.extraCheck?.(env, home));
  return hasAny ? [] : [rule.message(dir)];
}

export function summarize(drivers, detected, env = process.env, probes = null, binaries = {}) {
  return Object.values(drivers).map((d) => {
    const info = describeDriverInstall(d);
    const pkgs = d.packages.map(
      (p) => detected?.[p.name] ?? { name: p.name, wanted: p.version, version: null, status: 'missing', source: null, dir: null },
    );
    const bins = (d.binaries ?? []).map((b) => binaries[b.name] ?? { name: b.name, wanted: b.version, version: null, status: 'missing', source: null, dir: null });
    const items = [...pkgs, ...bins];
    const status = worst(items.map((p) => p.status));
    const missingPlatformHints = pkgs
      .filter((p) => p?.missingPlatformDeps?.length)
      .map(
        (p) =>
          `${p.name} 缺少当前平台二进制可选包 (${p.missingPlatformDeps.join(' / ')})，通常是 npm 下载可选依赖失败导致；请重新安装对应包或检查网络/镜像源`,
      );
    return {
      type: d.type,
      label: info.label,
      kind: info.kind,
      status,
      packages: items.map((p) => ({
        name: p.name,
        wanted: p.wanted,
        version: p.version,
        status: p.status,
        source: p.source,
        dir: p.dir,
        ...(p.missingPlatformDeps?.length ? { missingPlatformDeps: p.missingPlatformDeps } : {}),
      })),
      verified: d.verified,
      login: info.login,
      installCommand: info.installCommand,
      latestCommand: info.latestCommand,
      installNote: info.installNote,
      installHint: info.installHint,
      hints: [...missingPlatformHints, ...hintsFor(d.type, env)],
      behaviour: behaviourOf(probes, d.type, items),
    };
  });
}

const MARK = { ok: '✓', newer: '~', unknown: '?', older: '!', broken: '✗', missing: '✗' };
const NOTE = {
  ok: 'at the verified version',
  newer: 'newer than verified: not checked by us (run the probes)',
  older: 'older than verified',
  unknown: 'version could not be read',
  broken: 'installed but missing platform binary package',
  missing: 'not installed',
};

export function formatReport({ node, roots, rows }) {
  const lines = [];
  lines.push(`node      ${node}  (${process.version})`);
  roots.forEach((r, i) => lines.push(`${i === 0 ? 'looked in ' : '          '}${r.label.padEnd(8)} ${r.path}${r.exists === false ? '  (not there)' : ''}`));
  lines.push('');
  for (const row of rows) {
    lines.push(`${MARK[row.status]} ${row.type.padEnd(9)} ${NOTE[row.status]}`);
    for (const p of row.packages) {
      const at = p.version ? `${p.version} (${p.source})` : '-';
      lines.push(`    ${p.name.padEnd(40)} found ${at.padEnd(22)} verified ${p.wanted}`);
    }
    if (row.status !== 'ok') lines.push(`    verified on ${row.verified.on}: ${row.verified.note}`);
    if ((row.status === 'missing' || row.status === 'broken') && row.installHint) {
      lines.push(`    install: ${row.installHint}`);
    }
    lines.push(`    behaviour: ${describeBehaviour(row.behaviour)}`);
    for (const h of row.hints) lines.push(`    hint: ${h}`);
  }
  return lines.join('\n');
}

const day = (iso) => String(iso).slice(0, 10);

export function describeBehaviour(b) {
  if (b.state === 'verified') return `rules and resume verified at these versions (${day(b.at)})`;
  if (b.state === 'failed') return `FAILED at these versions (${day(b.at)}): ${b.failed.join(', ')}`;
  if (b.state === 'stale') return `last probed at other versions (${day(b.at)}); not verified at these: run preflight probe`;
  return 'never probed: preflight probe';
}
