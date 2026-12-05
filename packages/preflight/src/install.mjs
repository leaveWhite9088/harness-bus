import { spawnSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';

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

export function windowsCommandLine({ cmd, args }) {
  const q = (a) => (/^[A-Za-z0-9_@./:\\=+-]+$/.test(a) ? a : `"${String(a).replace(/"/g, '\\"')}"`);
  return [cmd, ...args].map(q).join(' ');
}

export function runInstall(plan, { spawn = spawnSync, platform = process.platform } = {}) {
  if (!plan.command) return 0;
  mkdirSync(plan.prefix, { recursive: true });
  const r =
    platform === 'win32'
      ? spawn(windowsCommandLine(plan.command), [], { stdio: 'inherit', shell: true, windowsHide: true })
      : spawn(plan.command.cmd, plan.command.args, { stdio: 'inherit', windowsHide: true });
  return r.status ?? 1;
}
