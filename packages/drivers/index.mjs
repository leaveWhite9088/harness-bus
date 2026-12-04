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

export const drivers = { mcode, dsh, opencode, claude, codex, pi, kimi, agy, qoder, grok };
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
      const row = byName.get(b.name) ?? { name: b.name, version: b.version, types: [] };
      if (row.version !== b.version) throw new Error(`drivers disagree on ${b.name}: ${row.version} and ${b.version}`);
      row.types.push(d.type);
      byName.set(b.name, row);
    }
  }
  return [...byName.values()];
}

export { binaryEnvKey, defaultBinDirs, findBinary, findBinaryInDirs, spawnCommandSpec } from './shared/index.mjs';
export {
  FAKE_MCP_PATH,
  PROBE_IDS,
  applyProvider,
  checkEndpoint,
  discoverModels,
  probeDriver,
  providerProtocolOf,
  removeGlobalProvider,
  scrub,
  syncGlobalProvider,
  testProvider,
} from './probes/index.mjs';
