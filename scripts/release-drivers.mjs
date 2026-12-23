import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  CATALOG_REL_PATH,
  CLI_MATRIX_BEGIN,
  CLI_MATRIX_END,
  DEFAULT_ROOT,
  checkCatalogDerived,
  isMainScript,
  loadCliCatalog,
  readRawCatalog,
  renderCliMatrixMarkdown,
  syncCatalogDerived,
} from './catalog-sync.mjs';

export { CLI_MATRIX_BEGIN, CLI_MATRIX_END, DEFAULT_ROOT, isMainScript, loadCliCatalog, renderCliMatrixMarkdown };

export const SEMVER_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/;

export const isValidSemver = (v) => typeof v === 'string' && SEMVER_RE.test(v.trim());

export function compareSemver(a, b) {
  const ma = SEMVER_RE.exec(String(a || '').trim());
  const mb = SEMVER_RE.exec(String(b || '').trim());
  if (!ma || !mb) throw new Error(`Invalid semver comparison: "${a}" vs "${b}"`);
  for (let i = 1; i <= 3; i += 1) {
    const diff = Number(ma[i]) - Number(mb[i]);
    if (diff !== 0) return diff > 0 ? 1 : -1;
  }
  const pa = ma[4] || '';
  const pb = mb[4] || '';
  if (!pa && !pb) return 0;
  if (!pa || !pb) return pa ? -1 : 1;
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
  const data = readRawCatalog(root);
  if (!data) return [];
  const entries = [];
  for (const cli of data.clis ?? []) {
    for (const pkg of cli.packages ?? []) {
      entries.push({ driver: cli.type, file: CATALOG_REL_PATH, kind: 'npm', name: pkg.name, version: pkg.version });
    }
    for (const bin of cli.binaries ?? []) {
      entries.push({ driver: cli.type, file: CATALOG_REL_PATH, kind: 'binary', name: bin.name, version: bin.version });
    }
  }
  return entries;
}

export function collectCompanionPackages(root = DEFAULT_ROOT) {
  const data = readRawCatalog(root);
  if (!data) return [];
  const entries = [];
  for (const cli of data.clis ?? []) {
    for (const comp of cli.companionPackages ?? []) {
      entries.push({ driver: cli.type, name: comp.name, purpose: comp.purpose ?? null });
    }
  }
  return entries;
}

export function findStaleVerifications(root = DEFAULT_ROOT, { now = new Date(), maxAgeDays = 30 } = {}) {
  const data = readRawCatalog(root);
  if (!data) return [];
  const nowMs = now instanceof Date ? now.getTime() : Date.parse(String(now));
  const out = [];
  for (const cli of data.clis ?? []) {
    const on = cli.verified?.on;
    if (!on) continue;
    const verifiedMs = Date.parse(`${on}T00:00:00Z`);
    if (!Number.isFinite(verifiedMs)) continue;
    const ageDays = Math.floor((nowMs - verifiedMs) / 86_400_000);
    if (ageDays > maxAgeDays) out.push({ driver: cli.type, on, ageDays, note: cli.verified?.note ?? '' });
  }
  return out;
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

async function detectLocalBinaryVersions(root = DEFAULT_ROOT, allowTypes = null) {
  try {
    const raw = readRawCatalog(root);
    const wantedBins = [];
    for (const cli of raw?.clis ?? []) {
      if (allowTypes && !allowTypes.has(cli.type)) continue;
      const match = cli.binaryMatch
        ? {
            preferDirs: [...(cli.binaryMatch.preferDirs ?? [])],
            ...(cli.binaryMatch.rejectVersionPattern
              ? { rejectVersionRe: new RegExp(cli.binaryMatch.rejectVersionPattern, cli.binaryMatch.rejectVersionFlags ?? '') }
              : {}),
          }
        : undefined;
      for (const b of cli.binaries ?? []) {
        wantedBins.push({ name: b.name, version: b.version, types: [cli.type], ...(match ? { match } : {}) });
      }
    }
    if (!wantedBins.length) return {};
    const [{ defaultBinDirs }, { detectBinaries }] = await Promise.all([
      import('../packages/drivers/index.mjs'),
      import('../packages/preflight/src/index.mjs'),
    ]);
    const detected = detectBinaries(wantedBins, defaultBinDirs());
    return Object.fromEntries(Object.entries(detected).map(([k, v]) => [k, v?.version ?? null]));
  } catch {
    return {};
  }
}

export async function checkDriverVersions(
  root = DEFAULT_ROOT,
  { fetchLatest = fetchNpmLatestVersion, inspectLocalBinaries = false, now = new Date(), maxAgeDays = 30, types = null } = {},
) {
  const allow = types?.length ? new Set(types) : null;
  if (allow) {
    const raw = readRawCatalog(root);
    const knownTypes = new Set((raw?.clis ?? []).map((c) => c.type));
    const unknown = [...allow].filter((t) => !knownTypes.has(t));
    if (unknown.length) throw new Error(`unknown CLI type(s): ${unknown.join(', ')}`);
  }
  const all = collectDriverPackages(root).filter((item) => !allow || allow.has(item.driver));
  const localBins = inspectLocalBinaries ? await detectLocalBinaryVersions(root, allow) : {};
  const entries = await Promise.all(
    all.map(async (item) => {
      if (item.kind !== 'npm') {
        const localVersion = localBins[item.name] ?? null;
        return { ...item, latest: null, localVersion, outdated: false, error: null };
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
  const companions = await Promise.all(
    collectCompanionPackages(root)
      .filter((item) => !allow || allow.has(item.driver))
      .map(async (item) => {
        try {
          const latest = await fetchLatest(item.name);
          return { ...item, latest, error: null };
        } catch (err) {
          return { ...item, latest: null, error: err?.message ?? String(err) };
        }
      }),
  );
  const staleVerified = findStaleVerifications(root, { now, maxAgeDays }).filter((item) => !allow || allow.has(item.driver));
  return {
    entries,
    companions,
    staleVerified,
    outdated: entries.filter((e) => e.outdated),
    failed: entries.filter((e) => e.error),
  };
}

export function syncDriverVersions(root = DEFAULT_ROOT, updates = [], { dryRun = false } = {}) {
  const validUpdates = [];
  for (const u of updates) {
    if (!u?.version || !u?.latest || u.version === u.latest) continue;
    if (!isValidSemver(u.latest)) throw new Error(`Invalid driver semver "${u.latest}" for ${u.name}`);
    validUpdates.push(u);
  }
  if (!validUpdates.length) return { changedFiles: [], dryRun };
  const abs = join(root, CATALOG_REL_PATH);
  if (!existsSync(abs)) return { changedFiles: [], dryRun };
  const prev = readFileSync(abs, 'utf8');
  const eol = prev.includes('\r\n') ? '\r\n' : '\n';
  const trailing = /\r?\n$/.test(prev) ? eol : '';
  const data = JSON.parse(prev);
  for (const u of validUpdates) {
    const targetClis = u.driver ? (data.clis ?? []).filter((c) => c.type === u.driver) : (data.clis ?? []);
    for (const cli of targetClis) {
      for (const field of ['packages', 'binaries']) {
        for (const item of cli[field] ?? []) {
          if ((!u.name || item.name === u.name) && item.version === u.version) {
            item.version = u.latest;
          }
        }
      }
    }
  }
  const next = `${JSON.stringify(data, null, 2).replace(/\n/g, eol)}${trailing}`;
  const changedFiles = [];
  if (next !== prev) {
    changedFiles.push(CATALOG_REL_PATH);
    if (!dryRun) writeFileSync(abs, next, 'utf8');
  }
  return { changedFiles, dryRun, nextCatalog: data };
}

function isValidIsoDate(day) {
  if (typeof day !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(day)) return false;
  const ms = Date.parse(`${day}T00:00:00Z`);
  return Number.isFinite(ms) && new Date(ms).toISOString().slice(0, 10) === day;
}

export function syncVerifiedFromProbes(
  root = DEFAULT_ROOT,
  probeResults = {},
  { types = null, dryRun = false, allowDowngrade = false, date = new Date().toISOString().slice(0, 10) } = {},
) {
  if (!probeResults || typeof probeResults !== 'object' || Array.isArray(probeResults)) {
    throw new Error('probeResults must be an object keyed by CLI type');
  }
  const abs = join(root, CATALOG_REL_PATH);
  if (!existsSync(abs)) return { recorded: [], skipped: [], changedFiles: [], dryRun };
  const prev = readFileSync(abs, 'utf8');
  const eol = prev.includes('\r\n') ? '\r\n' : '\n';
  const trailing = /\r?\n$/.test(prev) ? eol : '';
  const data = JSON.parse(prev);
  const knownTypes = new Set((data.clis ?? []).map((c) => c.type));
  const allow = types?.length ? new Set(types) : null;
  if (allow) {
    const unknown = [...allow].filter((t) => !knownTypes.has(t));
    if (unknown.length) throw new Error(`unknown CLI type(s): ${unknown.join(', ')}`);
  }
  const recorded = [];
  const skipped = [];

  for (const key of Object.keys(probeResults)) {
    if (!knownTypes.has(key) && (!allow || allow.has(key))) {
      skipped.push({ driver: key, reason: 'unknown CLI type in catalog' });
    }
  }

  for (const cli of data.clis ?? []) {
    if (allow && !allow.has(cli.type)) continue;
    if (!Object.hasOwn(probeResults, cli.type)) continue;
    const probe = probeResults[cli.type];
    if (!probe || typeof probe !== 'object' || Array.isArray(probe)) {
      skipped.push({ driver: cli.type, reason: 'malformed probe entry' });
      continue;
    }
    if (probe.skipped || probe.ok !== true) {
      skipped.push({ driver: cli.type, reason: probe.skipped || 'probe did not pass' });
      continue;
    }
    const validChecks =
      Array.isArray(probe.checks) &&
      probe.checks.length > 0 &&
      probe.checks.every((c) => c && typeof c === 'object' && typeof c.id === 'string' && c.id.trim() && c.ok === true);
    if (!validChecks) {
      skipped.push({ driver: cli.type, reason: 'incomplete or non-passing checks in probe record' });
      continue;
    }
    const versions = probe.versions && typeof probe.versions === 'object' ? probe.versions : {};
    const items = [...(cli.packages ?? []), ...(cli.binaries ?? [])];
    if (!items.length || !items.every((it) => isValidSemver(versions[it.name]))) {
      skipped.push({ driver: cli.type, reason: 'incomplete or non-semver versions in probe record' });
      continue;
    }
    if (
      !allowDowngrade &&
      items.some((it) => isValidSemver(it.version) && compareSemver(String(versions[it.name]).trim(), it.version) < 0)
    ) {
      skipped.push({ driver: cli.type, reason: 'probe version older than pinned catalog version (pass --allow-downgrade to override)' });
      continue;
    }
    let probeDay = date;
    if (probe.at !== undefined && probe.at !== null) {
      const candidate = typeof probe.at === 'string' ? probe.at.slice(0, 10) : '';
      if (!isValidIsoDate(candidate)) {
        skipped.push({ driver: cli.type, reason: `invalid probe timestamp: ${String(probe.at)}` });
        continue;
      }
      probeDay = candidate;
    }
    if (!isValidIsoDate(probeDay)) {
      throw new Error(`invalid fallback date: ${String(probeDay)}`);
    }
    for (const it of items) it.version = String(versions[it.name]).trim();
    const checkIds = probe.checks.map((c) => c.id.trim());
    const verSummary = items.length === 1 ? items[0].version : items.map((it) => `${it.name}@${it.version}`).join(' + ');
    cli.verified = {
      on: probeDay,
      note: `${checkIds.join(', ')} verified on ${verSummary}`,
    };
    recorded.push({ driver: cli.type, on: probeDay, versions: Object.fromEntries(items.map((it) => [it.name, it.version])) });
  }

  const next = `${JSON.stringify(data, null, 2).replace(/\n/g, eol)}${trailing}`;
  const changedFiles = [];
  if (recorded.length && !dryRun) {
    // Validate derived markers/badges before mutating clis.json so partial writes cannot happen.
    syncDriverDocs(root, { dryRun: true, rawCatalog: data });
  }
  if (next !== prev) {
    changedFiles.push(CATALOG_REL_PATH);
    if (!dryRun) writeFileSync(abs, next, 'utf8');
  }
  const docRes = recorded.length ? syncDriverDocs(root, { dryRun, rawCatalog: data }) : { changedFiles: [] };
  return {
    recorded,
    skipped,
    changedFiles: [...new Set([...changedFiles, ...docRes.changedFiles])],
    dryRun,
    nextCatalog: data,
  };
}

export function renderCliNotesSummary(catalog = []) {
  if (!Array.isArray(catalog) || catalog.length === 0) return '';
  const items = catalog.flatMap((entry) => {
    const pkgs = Array.isArray(entry.packages) ? entry.packages : [];
    const bins = Array.isArray(entry.binaries) ? entry.binaries : [];
    const vers = (pkgs.length ? pkgs : bins).map((x) => x.version).filter(Boolean).join('+');
    return vers ? [`${entry.type} ${vers}`] : [];
  });
  return items.length ? `已验证 CLI 版本基线：${items.join(' · ')}` : '';
}

export function checkDriverDocs(root = DEFAULT_ROOT, { rawCatalog = null } = {}) {
  return checkCatalogDerived(root, { rawCatalog });
}

export function syncDriverDocs(root = DEFAULT_ROOT, { dryRun = false, rawCatalog = null } = {}) {
  return syncCatalogDerived(root, { dryRun, rawCatalog });
}

function printUsage() {
  console.log(`Harness Bus Recommended CLI Version Checker

Usage:
  node scripts/release-drivers.mjs [--update] [--sync-docs] [--from-probes <file>] [--type <a,b>] [--allow-downgrade] [--dry-run] [--json]
      Check pinned CLI npm package versions in packages/catalog/clis.json against npm registry,
      inspect companion packages & local standalone binary versions, and surface stale verification dates;
      with --update, bump outdated entries in packages/catalog/clis.json (without faking verified.on/note)
      and refresh all derived docs, badges, skill manuals, and theme rules;
      with --from-probes <file>, write back passing probe versions & verified.on/note from clis-probes.json
      and refresh all derived artifacts;
      with --sync-docs, refresh all derived artifacts from packages/catalog/clis.json offline.
`);
}

function parseCliArgs(argv) {
  let help = false;
  let wantUpdate = false;
  let wantSyncDocs = false;
  let dryRun = false;
  let asJson = false;
  let allowDowngrade = false;
  let fromProbesFile = null;
  const typeArgs = [];
  for (let i = 0; i < argv.length; i++) {
    const tok = argv[i];
    if (tok === '-h' || tok === '--help') {
      help = true;
    } else if (tok === '--update') {
      wantUpdate = true;
    } else if (tok === '--sync-docs') {
      wantSyncDocs = true;
    } else if (tok === '--dry-run') {
      dryRun = true;
    } else if (tok === '--json') {
      asJson = true;
    } else if (tok === '--allow-downgrade') {
      allowDowngrade = true;
    } else if (tok === '--from-probes' || tok.startsWith('--from-probes=')) {
      const val = tok.includes('=') ? tok.slice('--from-probes='.length) : argv[++i];
      if (!val || val.startsWith('--')) throw new Error('--from-probes requires a path to clis-probes.json');
      fromProbesFile = val;
    } else if (tok === '--type' || tok.startsWith('--type=')) {
      const val = tok.includes('=') ? tok.slice('--type='.length) : argv[++i];
      if (!val || val.startsWith('--')) throw new Error('--type requires a comma-separated list of CLI types');
      typeArgs.push(val);
    } else {
      throw new Error(`unknown option: ${tok}`);
    }
  }
  if (fromProbesFile && (wantUpdate || wantSyncDocs)) {
    throw new Error('--from-probes cannot be combined with --update or --sync-docs');
  }
  const onlyTypes = typeArgs.length
    ? [...new Set(typeArgs.flatMap((raw) => raw.split(',').map((s) => s.trim()).filter(Boolean)))]
    : null;
  if (typeArgs.length && (!onlyTypes || onlyTypes.length === 0)) {
    throw new Error('--type requires at least one CLI type');
  }
  if (wantSyncDocs && !wantUpdate && onlyTypes) {
    throw new Error('--type cannot be combined with --sync-docs');
  }
  return { help, wantUpdate, wantSyncDocs, dryRun, asJson, allowDowngrade, fromProbesFile, onlyTypes };
}

async function main(argv = process.argv.slice(2), root = DEFAULT_ROOT) {
  const opts = parseCliArgs(argv);
  if (opts.help) {
    printUsage();
    return;
  }
  const { wantUpdate, wantSyncDocs, dryRun, asJson, allowDowngrade, fromProbesFile, onlyTypes } = opts;

  if (fromProbesFile) {
    const probeJson = JSON.parse(readFileSync(fromProbesFile, 'utf8'));
    if (!probeJson || typeof probeJson !== 'object' || !probeJson.results || typeof probeJson.results !== 'object' || Array.isArray(probeJson.results)) {
      throw new Error(`invalid probe record in ${fromProbesFile}: expected a JSON object with a "results" map`);
    }
    const res = syncVerifiedFromProbes(root, probeJson.results, { types: onlyTypes, dryRun, allowDowngrade });
    if (asJson) {
      console.log(JSON.stringify(res, null, 2));
      return;
    }
    for (const r of res.recorded) {
      console.log(`✓ ${r.driver.padEnd(9)} verified on ${r.on}: ${Object.entries(r.versions).map(([k, v]) => `${k}@${v}`).join(' + ')}`);
    }
    for (const s of res.skipped) {
      console.log(`· ${s.driver.padEnd(9)} skipped (${s.reason})`);
    }
    if (res.changedFiles.length) {
      console.log(`\n${dryRun ? '[dry-run] ' : ''}Updated ${res.changedFiles.length} file(s): ${res.changedFiles.join(', ')}`);
    } else {
      console.log('\n✓ No catalog changes needed from probe record.');
    }
    return;
  }

  if (wantSyncDocs && !wantUpdate) {
    const docRes = syncDriverDocs(root, { dryRun });
    if (asJson) {
      console.log(JSON.stringify({ docs: docRes }, null, 2));
      return;
    }
    if (docRes.changedFiles.length > 0) {
      console.log(`${dryRun ? '[dry-run] ' : ''}Synced catalog-derived artifacts (${docRes.changedFiles.length}): ${docRes.changedFiles.join(', ')}`);
    } else {
      console.log('✓ All catalog-derived docs, badges, skill manuals, and theme rules are already up to date.');
    }
    return;
  }

  const report = await checkDriverVersions(root, { inspectLocalBinaries: true, types: onlyTypes });
  const syncRes = wantUpdate && report.outdated.length > 0 ? syncDriverVersions(root, report.outdated, { dryRun }) : null;
  const docRes = wantUpdate ? syncDriverDocs(root, { dryRun, rawCatalog: syncRes?.nextCatalog ?? null }) : null;

  if (asJson) {
    console.log(JSON.stringify({ ...report, updated: syncRes, docs: docRes }, null, 2));
    return;
  }
  for (const e of report.entries) {
    if (e.kind === 'binary') {
      const localNote = e.localVersion ? `local ${e.localVersion}` : 'not detected locally';
      const diffMark = e.localVersion && isValidSemver(e.localVersion) && isValidSemver(e.version) && compareSemver(e.localVersion, e.version) > 0 ? '↑' : '·';
      console.log(`${diffMark} ${e.driver.padEnd(9)} ${e.name.padEnd(40)} ${e.version.padEnd(12)} (standalone binary; ${localNote})`);
    } else if (e.error) {
      console.log(`? ${e.driver.padEnd(9)} ${e.name.padEnd(40)} ${e.version.padEnd(12)} lookup failed: ${e.error}`);
    } else if (e.outdated) {
      console.log(`↑ ${e.driver.padEnd(9)} ${e.name.padEnd(40)} ${e.version.padEnd(12)} -> ${e.latest}`);
    } else {
      console.log(`✓ ${e.driver.padEnd(9)} ${e.name.padEnd(40)} ${e.version.padEnd(12)} (latest)`);
    }
  }
  if (report.companions.length) {
    console.log('\nCompanion packages (informational):');
    for (const c of report.companions) {
      const status = c.error ? `lookup failed: ${c.error}` : `latest ${c.latest}`;
      console.log(`  · ${c.driver.padEnd(9)} ${c.name.padEnd(38)} ${status}${c.purpose ? ` (${c.purpose})` : ''}`);
    }
  }
  if (report.staleVerified.length) {
    console.log(`\n! Verification freshness (>30d, re-verify before bumping verified.on):`);
    for (const s of report.staleVerified) {
      console.log(`  ! ${s.driver.padEnd(9)} last verified ${s.on} (${s.ageDays}d ago)`);
    }
  }
  if (syncRes || docRes?.changedFiles?.length) {
    const files = [...new Set([...(syncRes?.changedFiles ?? []), ...(docRes?.changedFiles ?? [])])];
    console.log(`\n${dryRun ? '[dry-run] ' : ''}Updated ${files.length} file(s): ${files.join(', ')}`);
    if (syncRes?.changedFiles?.length) {
      console.log('Note: verified.on / verified.note were intentionally left unchanged until verified on a real machine.');
    }
  } else if (report.outdated.length > 0) {
    console.log(`\n${report.outdated.length} CLI package(s) have newer npm releases. Run: npm run release:drivers -- --update`);
  } else if (report.failed.length === 0) {
    console.log('\n✓ All recommended npm CLI versions are up to date.');
  }
}

if (isMainScript(import.meta.url)) {
  main().catch((err) => {
    console.error(`✗ ${err.message}`);
    process.exit(1);
  });
}
