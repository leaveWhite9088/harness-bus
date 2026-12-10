import { existsSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { describeDriverInstall } from '@harness-bus/drivers';
import { behaviourOf } from './probe.mjs';

const RANK = { ok: 0, newer: 1, unknown: 2, older: 3, broken: 4, missing: 5 };

export const worst = (statuses) => statuses.reduce((a, b) => (RANK[b] > RANK[a] ? b : a), 'ok');

export function hintsFor(type, env = process.env) {
  const home = homedir();
  if (type === 'claude') {
    if (env.ANTHROPIC_API_KEY || env.ANTHROPIC_AUTH_TOKEN) return [];
    const cfgDir = env.CLAUDE_CONFIG_DIR || join(home, '.claude');
    const file = join(cfgDir, 'settings.json');
    const hasAuth =
      existsSync(file) ||
      existsSync(join(cfgDir, '.claude.json')) ||
      (!env.CLAUDE_CONFIG_DIR && existsSync(join(home, '.claude.json')));
    return hasAuth ? [] : [`no ${file}: the endpoint and login of Claude Code are not configured here`];
  }
  if (type === 'pi') {
    const dir = env.PI_CODING_AGENT_DIR || join(home, '.pi', 'agent');
    return existsSync(join(dir, 'auth.json')) || existsSync(join(dir, 'models.json')) ? [] : [`pi has no credentials or custom models in ${dir}`];
  }
  if (type === 'kimi') {
    const dir = env.KIMI_CODE_HOME || join(home, '.kimi-code');
    return existsSync(join(dir, 'config.toml')) || existsSync(join(dir, 'credentials')) ? [] : [`kimi has no login or config in ${dir}`];
  }
  if (type === 'agy') {
    const dir = env.AGY_CONFIG_DIR || join(home, '.gemini', 'antigravity-cli');
    return existsSync(join(dir, 'settings.json')) || existsSync(join(dir, 'jetski_state.pbtxt')) ? [] : [`agy has no login or settings in ${dir}`];
  }
  if (type === 'qoder') {
    if (env.QODER_PERSONAL_ACCESS_TOKEN || env.QODER_SDK_ACCESS_TOKEN) return [];
    const authDir = join(env.QODER_CONFIG_DIR || join(home, '.qoder'), '.auth');
    let hasAuth = false;
    try {
      hasAuth = existsSync(authDir) && readdirSync(authDir).length > 0;
    } catch {
    }
    return hasAuth ? [] : [`qoder has no login in ${authDir}: run "qodercli login" or set QODER_PERSONAL_ACCESS_TOKEN`];
  }
  if (type === 'grok') {
    if (env.XAI_API_KEY || env.GROK_CODE_XAI_API_KEY) return [];
    const dir = env.GROK_HOME || join(home, '.grok');
    return existsSync(join(dir, 'auth.json')) || existsSync(join(dir, 'credentials.json')) || existsSync(join(dir, 'config.toml'))
      ? []
      : [`grok has no login or config in ${dir}: run "grok login", set XAI_API_KEY, or bind a custom provider`];
  }
  if (type === 'stepcode') {
    if (env.STEP_API_KEY) return [];
    const override = String(env.STEP_CODING_AGENT_DIR ?? '').trim();
    const dir = override ? (dirname(resolve(override)) === resolve(override) ? resolve(override) : dirname(resolve(override))) : join(home, '.stepcode');
    return existsSync(join(dir, 'auth.json')) || existsSync(join(dir, 'models.json')) || existsSync(join(dir, 'config.toml'))
      ? []
      : [`stepcode has no login or config in ${dir}: run "step login", set STEP_API_KEY, or bind a custom provider`];
  }
  return [];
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
