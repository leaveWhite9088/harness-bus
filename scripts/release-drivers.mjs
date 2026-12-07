import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const DEFAULT_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));

const SEMVER_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/;
const SKIP_DRIVER_DIRS = new Set(['shared', 'probes', 'test', 'node_modules']);

const isValidSemver = (v) => typeof v === 'string' && SEMVER_RE.test(v.trim());

function compareSemver(a, b) {
  const ma = SEMVER_RE.exec(String(a || '').trim());
  const mb = SEMVER_RE.exec(String(b || '').trim());
  if (!ma || !mb) return String(a).localeCompare(String(b));
  for (let i = 1; i <= 3; i += 1) {
    const diff = Number(ma[i]) - Number(mb[i]);
    if (diff !== 0) return diff > 0 ? 1 : -1;
  }
  const pa = ma[4] || '';
  const pb = mb[4] || '';
  if (!pa && !pb) return 0;
  if (!pa) return 1;
  if (!pb) return -1;
  const paParts = pa.split('.');
  const pbParts = pb.split('.');
  for (let i = 0; i < Math.max(paParts.length, pbParts.length); i += 1) {
    if (paParts[i] === undefined) return -1;
    if (pbParts[i] === undefined) return 1;
    const na = /^\d+$/.test(paParts[i]) ? Number(paParts[i]) : null;
    const nb = /^\d+$/.test(pbParts[i]) ? Number(pbParts[i]) : null;
    if (na !== null && nb !== null) {
      if (na !== nb) return na > nb ? 1 : -1;
    } else if (paParts[i] !== pbParts[i]) {
      return paParts[i] > pbParts[i] ? 1 : -1;
    }
  }
  return 0;
}

export function collectDriverPackages(root = DEFAULT_ROOT) {
  const driversDir = join(root, 'packages', 'drivers');
  if (!existsSync(driversDir)) return [];
  const entries = [];
  for (const name of readdirSync(driversDir).sort()) {
    if (SKIP_DRIVER_DIRS.has(name)) continue;
    const file = join(driversDir, name, 'index.mjs');
    if (!existsSync(file)) continue;
    const code = readFileSync(file, 'utf8');
    const consts = {};
    for (const m of code.matchAll(/\bconst\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*=\s*['"]([^'"]+)['"]\s*;/g)) {
      consts[m[1]] = m[2];
    }
    const extractList = (field, kind) => {
      const block = new RegExp(`\\b${field}\\s*:\\s*\\[([\\s\\S]*?)\\]`).exec(code);
      if (!block) return;
      for (const m of block[1].matchAll(/\{\s*name\s*:\s*(?:['"]([^'"]+)['"]|([A-Za-z_$][A-Za-z0-9_$]*))\s*,\s*version\s*:\s*['"]([^'"]+)['"]\s*\}/g)) {
        const pkgName = m[1] ?? consts[m[2]] ?? null;
        if (!pkgName) continue;
        entries.push({
          driver: name,
          file: relative(root, file).replace(/\\/g, '/'),
          kind,
          name: pkgName,
          version: m[3],
        });
      }
    };
    extractList('packages', 'npm');
    extractList('binaries', 'binary');
  }
  return entries;
}

export async function fetchNpmLatestVersion(pkgName, { fetchImpl = fetch, timeoutMs = 10_000 } = {}) {
  const res = await fetchImpl(`https://registry.npmjs.org/${encodeURIComponent(pkgName)}/latest`, {
    headers: { accept: 'application/json', 'user-agent': 'harness-bus-release/1.0' },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const data = await res.json();
  if (!data?.version || !isValidSemver(data.version)) throw new Error('invalid registry version');
  return String(data.version).trim();
}

export async function checkDriverVersions(root = DEFAULT_ROOT, { fetchLatest = fetchNpmLatestVersion } = {}) {
  const all = collectDriverPackages(root);
  const entries = await Promise.all(
    all.map(async (item) => {
      if (item.kind !== 'npm') {
        return { ...item, latest: null, outdated: false, error: null };
      }
      try {
        const latest = await fetchLatest(item.name);
        const outdated = isValidSemver(item.version) && isValidSemver(latest) ? compareSemver(latest, item.version) > 0 : latest !== item.version;
        return { ...item, latest, outdated, error: null };
      } catch (err) {
        return { ...item, latest: null, outdated: false, error: err?.message ?? String(err) };
      }
    }),
  );
  return {
    entries,
    outdated: entries.filter((e) => e.outdated),
    failed: entries.filter((e) => e.error),
  };
}

export function syncDriverVersions(root = DEFAULT_ROOT, updates = [], { dryRun = false, date = new Date().toISOString().slice(0, 10) } = {}) {
  const byFile = new Map();
  for (const u of updates) {
    if (!u?.file || !u?.version || !u?.latest || u.version === u.latest) continue;
    if (!isValidSemver(u.latest)) throw new Error(`Invalid driver semver "${u.latest}" for ${u.name}`);
    if (!byFile.has(u.file)) byFile.set(u.file, []);
    byFile.get(u.file).push(u);
  }
  const changedFiles = [];
  for (const [relFile, list] of byFile) {
    const abs = join(root, relFile);
    const prev = readFileSync(abs, 'utf8');
    let next = prev;
    for (const u of list) {
      const escOld = u.version.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      next = next.replace(new RegExp(`(version\\s*:\\s*['"])${escOld}(['"])`), `$1${u.latest}$2`);
      next = next.replace(new RegExp(`(on\\s+)${escOld}(\\b)`), `$1${u.latest}$2`);
    }
    next = next.replace(/(verified\s*:\s*\{[\s\S]{0,40}?on\s*:\s*['"])\d{4}-\d{2}-\d{2}(['"])/, `$1${date}$2`);
    if (next !== prev) {
      changedFiles.push(relFile);
      if (!dryRun) writeFileSync(abs, next, 'utf8');
    }
  }
  return { changedFiles, dryRun };
}

function printUsage() {
  console.log(`Harness Bus Recommended CLI Version Checker

Usage:
  node scripts/release-drivers.mjs [--update] [--dry-run] [--json]
      Check pinned CLI npm package versions in packages/drivers against npm registry;
      with --update, bump outdated entries to latest.
`);
}

async function main(argv = process.argv.slice(2), root = DEFAULT_ROOT) {
  if (argv.includes('-h') || argv.includes('--help')) {
    printUsage();
    return;
  }
  const wantUpdate = argv.includes('--update');
  const dryRun = argv.includes('--dry-run');
  const asJson = argv.includes('--json');

  const report = await checkDriverVersions(root);
  const syncRes = wantUpdate && report.outdated.length > 0 ? syncDriverVersions(root, report.outdated, { dryRun }) : null;

  if (asJson) {
    console.log(JSON.stringify({ ...report, updated: syncRes }, null, 2));
    return;
  }
  for (const e of report.entries) {
    if (e.kind === 'binary') {
      console.log(`· ${e.driver.padEnd(9)} ${e.name.padEnd(40)} ${e.version.padEnd(12)} (standalone binary)`);
    } else if (e.error) {
      console.log(`? ${e.driver.padEnd(9)} ${e.name.padEnd(40)} ${e.version.padEnd(12)} lookup failed: ${e.error}`);
    } else if (e.outdated) {
      console.log(`↑ ${e.driver.padEnd(9)} ${e.name.padEnd(40)} ${e.version.padEnd(12)} -> ${e.latest}`);
    } else {
      console.log(`✓ ${e.driver.padEnd(9)} ${e.name.padEnd(40)} ${e.version.padEnd(12)} (latest)`);
    }
  }
  if (syncRes) {
    console.log(`\n${dryRun ? '[dry-run] ' : ''}Updated ${syncRes.changedFiles.length} driver file(s): ${syncRes.changedFiles.join(', ')}`);
  } else if (report.outdated.length > 0) {
    console.log(`\n${report.outdated.length} CLI package(s) have newer npm releases. Run: npm run release:drivers -- --update`);
  } else if (report.failed.length === 0) {
    console.log('\n✓ All recommended npm CLI versions are up to date.');
  }
}

const isMain =
  process.argv[1] &&
  (process.platform === 'win32'
    ? resolve(process.argv[1]).toLowerCase() === resolve(fileURLToPath(import.meta.url)).toLowerCase()
    : resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url)));

if (isMain) {
  main().catch((err) => {
    console.error(`✗ ${err.message}`);
    process.exit(1);
  });
}
