import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

export const slash = (p) => String(p).replace(/\\/g, '/');

export const exe = (name) => (process.platform === 'win32' ? `${name}.exe` : name);

export function packageBin(dir, binName, fallbackRel = `bin/${binName}`) {
  const root = String(dir ?? '');
  try {
    const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
    const raw = typeof pkg.bin === 'string' ? pkg.bin : pkg.bin?.[binName];
    if (raw) return slash(join(root, raw));
  } catch {}
  for (const rel of [`bin/${binName}.exe`, `bin/${binName}`, fallbackRel]) {
    const candidate = join(root, rel);
    if (existsSync(candidate)) return slash(candidate);
  }
  return slash(join(root, fallbackRel));
}

export const normalizeAnthropicBase = (base) => String(base ?? '').replace(/\/+$/, '').replace(/\/v1$/i, '');

export const NO_RULES = Object.freeze({ args: [], env: {}, meta: null, prefix: false });

export const RULES_IN_PROMPT = Object.freeze({ ...NO_RULES, prefix: true });

export function packageDir(install, name, missing) {
  const dir = install.dir(name);
  if (!dir) {
    missing.push(name);
    return `<${name}: not installed>`;
  }
  return slash(dir);
}

export function binaryPath(install, name, missing) {
  const file = install.bin?.(name) ?? null;
  if (!file) {
    missing.push(name);
    return `<${name}: not installed>`;
  }
  return slash(file);
}

export function openCodeHeaders(endpoint, seed = 'default') {
  try {
    const host = new URL(String(endpoint)).hostname;
    if (!/(?:^|\.)opencode\.ai$/i.test(host)) return {};
  } catch {
    return {};
  }
  const id = createHash('sha256').update(String(seed)).digest('hex').slice(0, 24);
  return { 'x-opencode-session': `ses_${id}` };
}
