import agy from './agy/index.mjs';
import claude from './claude/index.mjs';
import codex from './codex/index.mjs';
import dsh from './dsh/index.mjs';
import grok from './grok/index.mjs';
import kimi from './kimi/index.mjs';
import mcode from './mcode/index.mjs';
import opencode from './opencode/index.mjs';
import pi from './pi/index.mjs';
import qoder from './qoder/index.mjs';
import stepcode from './stepcode/index.mjs';

export const drivers = { mcode, dsh, opencode, claude, codex, pi, kimi, agy, qoder, grok, stepcode };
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
export const wantedBinaries = () => collectWanted('binaries', true);

export function describeDriverInstall(driver) {
  if (!driver) return null;
  const pkgs = Array.isArray(driver.packages) ? driver.packages.map((p) => ({ name: p.name, version: p.version })) : [];
  const bins = Array.isArray(driver.binaries) ? driver.binaries.map((b) => ({ name: b.name, version: b.version })) : [];
  const kind = pkgs.length > 0 ? 'npm' : 'binary';
  const installCommand = pkgs.length > 0 ? `npm install -g ${pkgs.map((p) => `${p.name}@${p.version}`).join(' ')}` : null;
  const latestCommand = pkgs.length > 0 ? `npm install -g ${pkgs.map((p) => p.name).join(' ')}` : null;
  const installNote = typeof driver.install?.note === 'string' && driver.install.note.trim() ? driver.install.note.trim() : null;
  const installHint = installCommand
    ? (installNote ? `${installCommand}（${installNote}）` : installCommand)
    : (installNote || `请按 ${driver.label || driver.type} 官方安装指引获取独立二进制`);
  const providerProtocols = driver.provider
    ? [...new Set((driver.provider.protocols ?? [driver.provider.protocol]).filter(Boolean))]
    : [];
  return {
    type: driver.type,
    label: driver.label,
    kind,
    packages: pkgs,
    binaries: bins,
    verified: driver.verified ?? null,
    login: driver.auth?.login ?? null,
    providerProtocols,
    installCommand,
    latestCommand,
    installNote,
    installHint,
  };
}

export function cliCatalog() {
  return Object.values(drivers).map((d) => describeDriverInstall(d));
}

export { binaryEnvKey, defaultBinDirs, fallbackNodeModuleRoots, findBinaries, findBinary, findBinaryInDirs, findMissingPlatformDeps, isFileSafe, killProcessTree, packageBin, prioritizeBinDirs, probeNpmGlobalRoot, readJsonSafe, slash, spawnCommandSpec } from './shared/index.mjs';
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
