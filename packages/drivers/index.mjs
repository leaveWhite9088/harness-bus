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

export function wantedPackages() {
  const byName = new Map();
  for (const d of Object.values(drivers)) {
    for (const p of d.packages) {
      const row = byName.get(p.name) ?? { name: p.name, version: p.version, types: [] };
      if (row.version !== p.version) throw new Error(`drivers disagree on ${p.name}: ${row.version} and ${p.version}`);
      row.types.push(d.type);
      byName.set(p.name, row);
    }
  }
  return [...byName.values()];
}

export function wantedBinaries() {
  const byName = new Map();
  for (const d of Object.values(drivers)) {
    for (const b of d.binaries ?? []) {
      const row = byName.get(b.name) ?? { name: b.name, version: b.version, types: [], ...(d.binaryMatch ? { match: d.binaryMatch } : {}) };
      if (row.version !== b.version) throw new Error(`drivers disagree on ${b.name}: ${row.version} and ${b.version}`);
      if (d.binaryMatch && !row.match) row.match = d.binaryMatch;
      row.types.push(d.type);
      byName.set(b.name, row);
    }
  }
  return [...byName.values()];
}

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

export { binaryEnvKey, defaultBinDirs, findBinaries, findBinary, findBinaryInDirs, findMissingPlatformDeps, killProcessTree, packageBin, prioritizeBinDirs, spawnCommandSpec } from './shared/index.mjs';
export {
  AcpProcess,
  PROBE_IDS,
  applyProvider,
  checkEndpoint,
  discoverModels,
  probeDriver,
  providerProtocolOf,
  scrub,
  testProvider,
} from './probes/index.mjs';
