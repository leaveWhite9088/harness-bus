import { accessSync, constants, existsSync, realpathSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { platformDepsBypassEnvFor } from '@harness-bus/catalog';
import { isFileSafe, readJsonSafe } from './lib.mjs';

const OS_TOKENS = {
  win32: ['win32', 'windows'],
  darwin: ['darwin', 'macos', 'osx'],
  linux: ['linux', 'linuxmusl'],
};

const ALL_OS_RE = /(?:^|[-_/@])(win32|windows|darwin|macos|osx|linuxmusl|linux)(?:$|[-_])/i;
const ALL_ARCH_RE = /(?:^|[-_/@])(x86_64|x86-64|x64|arm64|ia32|amd64|aarch64|ppc64le|ppc64|riscv64|s390x|loong64|mips64el|mips64|arm|x86)(?:$|[-_])/i;

function matchesCurrentPlatform(pkgName, platform, arch) {
  const osMatch = ALL_OS_RE.exec(pkgName);
  if (!osMatch) return false;
  const wantOs = OS_TOKENS[platform] ?? [platform];
  if (!wantOs.includes(osMatch[1].toLowerCase())) return false;
  const archMatch = ALL_ARCH_RE.exec(pkgName);
  if (!archMatch) return true;
  const a = archMatch[1].toLowerCase();
  const norm = a === 'amd64' || a === 'x86_64' || a === 'x86-64' ? 'x64' : a === 'aarch64' ? 'arm64' : a === 'x86' ? 'ia32' : a;
  return norm === arch;
}

function realNodeModulesOf(dir) {
  try {
    const real = realpathSync(dir);
    const parent = dirname(real);
    const nm = basename(parent).startsWith('@') ? dirname(parent) : parent;
    return nm ? [nm] : [];
  } catch {
    return [];
  }
}

function isPkgPresent(pkgName, searchRoots) {
  for (const r of searchRoots) {
    if (r && existsSync(join(r, pkgName, 'package.json'))) return true;
  }
  return false;
}

function executable(file, platform) {
  if (!isFileSafe(file)) return false;
  try {
    if (platform !== 'win32') accessSync(file, constants.X_OK);
    return true;
  } catch { return false; }
}

export function findMissingPlatformDeps(pkgDir, rootDir = null, { platform = process.platform, arch = process.arch, env = process.env, fallback } = {}) {
  const missing = [];
  const checkOne = (dir, extraRoots) => {
    const json = readJsonSafe(join(dir, 'package.json'));
    if (!json || typeof json !== 'object') return json;
    const bypassKeys = platformDepsBypassEnvFor(json.name);
    if (bypassKeys.length && (executable(bypassKeys.map((k) => env?.[k]).find(Boolean), platform) || executable(fallback?.(dir, platform, arch), platform))) {
      return json;
    }
    const optKeys = Object.keys(json.optionalDependencies ?? {});
    const platformKeys = optKeys.filter((k) => ALL_OS_RE.test(k));
    if (platformKeys.length > 0) {
      const wantKeys = platformKeys.filter((k) => matchesCurrentPlatform(k, platform, arch));
      if (wantKeys.length > 0) {
        const searchRoots = [...new Set([join(dir, 'node_modules'), ...realNodeModulesOf(dir), ...extraRoots].filter(Boolean))];
        if (!wantKeys.some((k) => isPkgPresent(k, searchRoots))) {
          missing.push(...wantKeys);
        }
      }
    }
    return json;
  };

  const pkgRealRoots = realNodeModulesOf(pkgDir);
  const baseRoots = [...new Set([join(pkgDir, 'node_modules'), ...pkgRealRoots, rootDir].filter(Boolean))];
  const top = checkOne(pkgDir, baseRoots);
  if (top?.dependencies && typeof top.dependencies === 'object') {
    for (const dep of Object.keys(top.dependencies)) {
      const depDir = [join(pkgDir, 'node_modules', dep), ...pkgRealRoots.map((r) => join(r, dep)), rootDir ? join(rootDir, dep) : null].find(
        (p) => p && existsSync(join(p, 'package.json')),
      );
      if (depDir) checkOne(depDir, [join(depDir, 'node_modules'), ...realNodeModulesOf(depDir), ...baseRoots]);
    }
  }
  return [...new Set(missing)];
}
