import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { describeDriverInstall, drivers as allDrivers } from '@harness-bus/drivers';
import { authDirOf, expandEntryPaths } from './auth.mjs';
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
  const candidates = [...(spec.credentials ?? []), ...(hint.extraFiles ?? [])];
  const hasAny = candidates.some((entry) => expandEntryPaths(dir, entry, home).some((c) => existsSync(c.file)));
  const dirEnvOverridden = (spec.dir?.env ?? []).some((k) => Boolean(String(env?.[k] ?? '').trim()));
  const hasHomeFallback = Boolean(hint.homeFallbackFile && !dirEnvOverridden && existsSync(join(home, hint.homeFallbackFile)));
  if (hasAny || hasHomeFallback) return [];
  const file = hint.missingFile ? join(dir, hint.missingFile) : dir;
  return [String(hint.message).replaceAll('{dir}', dir).replaceAll('{file}', file)];
}

export function summarize(drivers, detected, env = process.env, probes = null, binaries = {}, health = []) {
  return Object.values(drivers).map((d) => {
    const info = describeDriverInstall(d);
    if (info.kind === 'service') {
      const serviceStatus = health.find((r) => r.type === d.type)?.serviceStatus;
      return { type: d.type, label: d.label, kind: info.kind, status: serviceStatus?.state ?? 'unknown', serviceStatus, packages: [] };
    }
    const nativeName = d.auth?.status?.optionalBin;
    const nativePkg = d.auth?.status?.pkg;
    const nativeBin = binaries[nativeName]?.dir;
    const pkgs = d.packages.map((p) => {
      const pkg = detected?.[p.name] ?? { name: p.name, wanted: p.version, version: null, status: 'missing', source: null, dir: null };
      if (nativeBin && p.name === nativePkg && (pkg.status === 'missing' || pkg.status === 'broken')) {
        return { ...pkg, providedBy: nativeBin };
      }
      return pkg;
    });
    const bins = (d.binaries ?? []).map((b) => binaries[b.name] ?? { name: b.name, wanted: b.version, version: null, status: 'missing', source: null, dir: null });
    const items = [...pkgs, ...bins];
    const status = worst(items.map((p) => p.providedBy ? 'unknown' : p.status));
    const repair = pkgs.filter((p) => !p.providedBy && ['missing', 'broken'].includes(p.status))
      .map((p) => ({ name: p.name, version: p.wanted }));
    const adapter = d.packages.find((p) => p.role === 'adapter');
    const missingPlatformHints = pkgs
      .filter((p) => !p.providedBy && p?.missingPlatformDeps?.length)
      .map(
        (p) =>
          `${p.name} 缺少当前平台二进制可选包 (${p.missingPlatformDeps.join(' / ')})，通常是 npm 下载可选依赖失败导致；请重新安装对应包或检查网络/镜像源`,
      );
    return {
      type: d.type,
      label: info.label,
      kind: info.kind,
      status,
      ...(adapter ? {
        adapter: adapter.name,
        native: { name: nativeName, installed: Boolean(nativeBin || (detected?.[nativePkg]?.dir && detected[nativePkg].status !== 'broken')), required: Boolean(nativePkg) },
      } : {}),
      ...(repair.length ? { repairCommand: describeDriverInstall({ ...d, packages: repair }).installCommand } : {}),
      packages: items.map((p) => ({
        name: p.name,
        wanted: p.wanted,
        version: p.version,
        status: p.status,
        source: p.source,
        dir: p.dir,
        ...(p.providedBy ? { providedBy: p.providedBy } : {}),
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
    if (row.kind === 'service') {
      const { state = 'unchecked', version, detail } = row.serviceStatus ?? {};
      lines.push(`${row.type.padEnd(11)} read-only service: ${[state, version, detail].filter(Boolean).join(' · ')}`);
      continue;
    }
    lines.push(`${MARK[row.status]} ${row.type.padEnd(9)} ${NOTE[row.status]}`);
    for (const p of row.packages) {
      const at = p.providedBy || (p.version ? `${p.version} (${p.source})` : '-');
      lines.push(`    ${p.name.padEnd(40)} found ${at.padEnd(22)} verified ${p.wanted}`);
    }
    if (row.status !== 'ok') lines.push(`    verified on ${row.verified.on}: ${row.verified.note}`);
    if ((row.status === 'missing' || row.status === 'broken') && row.installHint) {
      const installText = row.repairCommand
        ? row.installNote
          ? `${row.repairCommand}（${row.installNote}）`
          : row.repairCommand
        : row.installHint;
      lines.push(`    install: ${installText}`);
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
