import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { describeDriverInstall, drivers as allDrivers } from '@harness-bus/drivers';
import { authDirOf } from './auth.mjs';
import { behaviourOf } from './probe.mjs';

const RANK = { ok: 0, newer: 1, unknown: 2, older: 3, broken: 4, missing: 5 };

export const worst = (statuses) => statuses.reduce((a, b) => (RANK[b] > RANK[a] ? b : a), 'ok');

export function hintsFor(type, env = process.env) {
  const spec = allDrivers[type]?.auth;
  const hint = spec?.hint;
  if (!spec || !hint) return [];
  if (spec.envKeys?.some((k) => Boolean(String(env?.[k] ?? '').trim()))) return [];
  const home = homedir();
  const dir = authDirOf(spec, env, home);
  if (!dir) return [];
  const candidates = [...(spec.credentials ?? []), ...(hint.extraFiles ?? [])].filter((f) => !String(f).includes('*'));
  const hasAny = candidates.some((f) => existsSync(String(f).startsWith('~/') ? join(home, String(f).slice(2)) : join(dir, f)));
  const dirEnvOverridden = (spec.dir?.env ?? []).some((k) => Boolean(String(env?.[k] ?? '').trim()));
  const hasHomeFallback = Boolean(hint.homeFallbackFile && !dirEnvOverridden && existsSync(join(home, hint.homeFallbackFile)));
  if (hasAny || hasHomeFallback) return [];
  const file = hint.missingFile ? join(dir, hint.missingFile) : dir;
  return [String(hint.message).replaceAll('{dir}', dir).replaceAll('{file}', file)];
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
