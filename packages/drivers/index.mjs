import { join } from 'node:path';
import { findMissingPlatformDeps } from './shared/index.mjs';
import { describeCliInstall } from '@harness-bus/catalog';
import agy from './agy/index.mjs';
import claude from './claude/index.mjs';
import codebuddy from './codebuddy/index.mjs';
import codex from './codex/index.mjs';
import doubao from './doubao/index.mjs';
import dsh from './dsh/index.mjs';
import grok from './grok/index.mjs';
import kimi from './kimi/index.mjs';
import mcode from './mcode/index.mjs';
import opencode from './opencode/index.mjs';
import pi from './pi/index.mjs';
import qoder from './qoder/index.mjs';
import stepcode from './stepcode/index.mjs';

export const drivers = { mcode, dsh, opencode, claude, codex, pi, kimi, agy, qoder, grok, stepcode, doubao, codebuddy };
export const driverTypes = Object.keys(drivers);
export const getDriver = (type) => drivers[type] ?? null;

function collectWanted(field, withMatch = false) {
  const byName = new Map();
  for (const d of Object.values(drivers)) {
    for (const item of d[field] ?? []) {
      const row = byName.get(item.name) ?? { name: item.name, version: item.version, types: [], ...(withMatch && d.binaryMatch ? { match: d.binaryMatch } : {}) };
      if (row.version !== item.version) throw new Error(`drivers disagree on ${item.name}: ${row.version} and ${item.version}`);
      if (withMatch && d.binaryMatch && !row.match) row.match = d.binaryMatch;
      row.types.push(d.type);
      byName.set(item.name, row);
    }
  }
  return [...byName.values()];
}

export const wantedPackages = () => collectWanted('packages');
// Each managed prefix belongs to a single CLI. Never resolve a different tool from its transitive dependencies.
export function managedRoot(prefix, type) {
  return join(prefix, type, 'node_modules');
}

// A verified private install must take effect immediately, even with an older manifest.
export function preferredPackage(candidates, version) {
  return candidates.find((p) => p.explicit || p.source === 'managed') ??
    candidates.find((p) => p.version === version) ?? candidates[0] ?? null;
}

export function packagePlatformGaps(name, dir, root, opts) {
  const driver = Object.values(drivers).find((d) => d.packages.some((p) => p.name === name));
  return findMissingPlatformDeps(dir, root, { fallback: driver?.platformFallback, ...opts });
}

export const wantedBinaries = () => collectWanted('binaries', true);

export const describeDriverInstall = describeCliInstall;

export function cliCatalog() {
  return Object.values(drivers).map((d) => describeDriverInstall(d));
}

export { binaryEnvKey, binaryEnvKeys, defaultBinDirs, fallbackNodeModuleRoots, findBinaries, findBinary, findBinaryInDirs, findMissingPlatformDeps, isFileSafe, killProcessTree, packageBin, prioritizeBinDirs, probeNpmGlobalRoot, readJsonSafe, slash, spawnCommandSpec } from './shared/index.mjs';
export {
  AcpProcess,
  applyProvider,
  buildProbeEnv,
  checkEndpoint,
  discoverModels,
  probeDriver,
  providerProtocolOf,
  scrub,
  testProvider,
} from './probes/index.mjs';
