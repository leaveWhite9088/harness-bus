import { spawnSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { spawnCommandSpec } from '@harness-bus/drivers';

export function installPlan({ detected, prefix, types = null, pin = false }) {
  const wanted = Object.values(detected).filter((d) => {
    if (types && !d.types.some((t) => types.includes(t))) return false;
    return d.status === 'missing' || d.status === 'broken' || (pin && d.status !== 'ok');
  });
  const specs = wanted.map((d) => `${d.name}@${d.wanted}`);
  return {
    prefix,
    packages: wanted.map((d) => ({ name: d.name, version: d.wanted, status: d.status })),
    command: specs.length ? { cmd: process.platform === 'win32' ? 'npm.cmd' : 'npm', args: ['install', '--prefix', prefix, '--no-audit', '--no-fund', ...specs] } : null,
  };
}

export function runInstall(plan, { spawn = spawnSync, platform = process.platform, stdio = 'inherit' } = {}) {
  if (!plan.command) return 0;
  mkdirSync(plan.prefix, { recursive: true });
  const spec = spawnCommandSpec(plan.command.cmd, plan.command.args, platform);
  const r = spawn(spec.cmd, spec.args, { stdio, windowsHide: true, windowsVerbatimArguments: spec.windowsVerbatimArguments });
  return r.status ?? 1;
}
