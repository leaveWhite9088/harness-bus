import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const DEFAULT_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
export const CLI_MATRIX_BEGIN = '<!-- BEGIN:CLI_VERSIONS_TABLE -->';
export const CLI_MATRIX_END = '<!-- END:CLI_VERSIONS_TABLE -->';

export const SEMVER_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/;
const SKIP_DRIVER_DIRS = new Set(['shared', 'probes', 'test', 'node_modules']);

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

export function isMainScript(metaUrl) {
  if (!process.argv[1]) return false;
  const a = resolve(process.argv[1]);
  const b = resolve(fileURLToPath(metaUrl));
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
}

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function extractStringConsts(code) {
  const consts = {};
  for (const m of code.matchAll(/\bconst\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*=\s*['"]([^'"]+)['"]\s*;/g)) {
    consts[m[1]] = m[2];
  }
  return consts;
}

const CATALOG_REL_PATH = 'packages/catalog/clis.json';

export function collectDriverPackages(root = DEFAULT_ROOT) {
  const catalogFile = join(root, CATALOG_REL_PATH);
  if (existsSync(catalogFile)) {
    const data = JSON.parse(readFileSync(catalogFile, 'utf8'));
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
  const driversDir = join(root, 'packages', 'drivers');
  if (!existsSync(driversDir)) return [];
  const entries = [];
  for (const name of readdirSync(driversDir).sort()) {
    if (SKIP_DRIVER_DIRS.has(name)) continue;
    const file = join(driversDir, name, 'index.mjs');
    if (!existsSync(file)) continue;
    const code = readFileSync(file, 'utf8');
    const consts = extractStringConsts(code);
    for (const [field, kind] of [['packages', 'npm'], ['binaries', 'binary']]) {
      const block = new RegExp(`\\b${field}\\s*:\\s*\\[([\\s\\S]*?)\\]`).exec(code);
      if (!block) continue;
      for (const m of block[1].matchAll(/\{\s*name\s*:\s*(?:['"]([^'"]+)['"]|([A-Za-z_$][A-Za-z0-9_$]*))\s*,\s*version\s*:\s*['"]([^'"]+)['"]\s*\}/g)) {
        const pkgName = m[1] ?? consts[m[2]] ?? null;
        if (!pkgName) continue;
        entries.push({ driver: name, file: relative(root, file).replace(/\\/g, '/'), kind, name: pkgName, version: m[3] });
      }
    }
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
    if (relFile === CATALOG_REL_PATH) {
      const eol = prev.includes('\r\n') ? '\r\n' : '\n';
      const trailing = /\r?\n$/.test(prev) ? eol : '';
      const data = JSON.parse(prev);
      for (const u of list) {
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
      if (next !== prev) {
        changedFiles.push(relFile);
        if (!dryRun) writeFileSync(abs, next, 'utf8');
      }
      continue;
    }
    const consts = extractStringConsts(prev);
    let next = prev;
    for (const u of list) {
      const escOld = escapeRe(u.version);
      if (u.name) {
        const nameAlts = [`['"]${escapeRe(u.name)}['"]`, ...Object.entries(consts).filter(([, v]) => v === u.name).map(([k]) => escapeRe(k))];
        next = next.replace(
          new RegExp(`(\\{\\s*name\\s*:\\s*(?:${nameAlts.join('|')})\\s*,\\s*version\\s*:\\s*['"])${escOld}(['"])`),
          `$1${u.latest}$2`,
        );
      } else {
        next = next.replace(new RegExp(`(version\\s*:\\s*['"])${escOld}(['"])`), `$1${u.latest}$2`);
      }
      next = next.replace(new RegExp(`(on\\s+(?:adapter\\s+)?)${escOld}(?![0-9A-Za-z.-])`), `$1${u.latest}`);
      next = next.replace(new RegExp(`(with\\s+[^'"\\n]*?\\s+)${escOld}(?![0-9A-Za-z.-])`), `$1${u.latest}`);
    }
    next = next.replace(/(verified\s*:\s*\{[\s\S]{0,40}?on\s*:\s*['"])\d{4}-\d{2}-\d{2}(['"])/, `$1${date}$2`);
    if (next !== prev) {
      changedFiles.push(relFile);
      if (!dryRun) writeFileSync(abs, next, 'utf8');
    }
  }
  return { changedFiles, dryRun };
}

function escapeMdCell(value) {
  return String(value ?? '').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ').trim();
}

export function loadCliCatalog(root = DEFAULT_ROOT) {
  const indexFile = join(root, 'packages', 'drivers', 'index.mjs');
  if (!existsSync(indexFile)) return null;
  const href = pathToFileURL(indexFile).href;
  const script = `import(${JSON.stringify(href)}).then((m) => process.stdout.write(JSON.stringify(m.cliCatalog())));`;
  const raw = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
    cwd: root,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  return JSON.parse(raw);
}

export function renderCliMatrixMarkdown(catalog = []) {
  const header = [
    '| CLI | 工具名 | 已验证版本 | 推荐安装命令 / 获取方式 | 登录命令 |',
    '| --- | --- | --- | --- | --- |',
  ];
  const rows = catalog.map((entry) => {
    const pkgs = Array.isArray(entry.packages) ? entry.packages : [];
    const bins = Array.isArray(entry.binaries) ? entry.binaries : [];
    const versionCell =
      pkgs.length === 1
        ? `\`${pkgs[0].version}\``
        : pkgs.length > 1
          ? pkgs.map((p) => `\`${p.name}@${p.version}\``).join(' + ')
          : bins.map((b) => `\`${b.name} ${b.version}\``).join(' + ') || '-';
    const installCell = entry.installCommand
      ? entry.installNote
        ? `\`${entry.installCommand}\`（${escapeMdCell(entry.installNote)}）`
        : `\`${entry.installCommand}\``
      : escapeMdCell(entry.installHint || '-');
    const loginCell = entry.login ? `\`${entry.login}\`` : '-';
    return `| \`${entry.type}\` | ${escapeMdCell(entry.label || entry.type)} | ${versionCell} | ${installCell} | ${loginCell} |`;
  });
  return [...header, ...rows].join('\n');
}

export function renderCliNotesSummary(catalog = []) {
  if (!Array.isArray(catalog) || catalog.length === 0) return '';
  const items = catalog.map((entry) => {
    const pkgs = Array.isArray(entry.packages) ? entry.packages : [];
    const bins = Array.isArray(entry.binaries) ? entry.binaries : [];
    const vers = (pkgs.length ? pkgs : bins).map((x) => x.version).filter(Boolean).join('+');
    return `${entry.type} ${vers}`;
  });
  return `已验证 CLI 版本基线：${items.join(' · ')}`;
}

function replaceMatrixBlock(raw, rendered) {
  const eol = raw.includes('\r\n') ? '\r\n' : '\n';
  const beginIdx = raw.indexOf(CLI_MATRIX_BEGIN);
  const endIdx = raw.indexOf(CLI_MATRIX_END);
  if (beginIdx === -1 || endIdx === -1 || endIdx < beginIdx) {
    return { found: false, content: raw };
  }
  const before = raw.slice(0, beginIdx + CLI_MATRIX_BEGIN.length);
  const after = raw.slice(endIdx);
  const body = rendered.replace(/\r?\n/g, eol);
  return { found: true, content: `${before}${eol}${body}${eol}${after}` };
}

function prepareDriverDocs(root, catalog) {
  const docPath = join(root, 'SETUP_FOR_AI.md');
  if (!existsSync(docPath)) return null;
  const resolvedCatalog = catalog ?? loadCliCatalog(root);
  if (!resolvedCatalog) return null;
  const raw = readFileSync(docPath, 'utf8');
  return { docPath, raw, replaced: replaceMatrixBlock(raw, renderCliMatrixMarkdown(resolvedCatalog)) };
}

export function checkDriverDocs(root = DEFAULT_ROOT, { catalog = null } = {}) {
  const prep = prepareDriverDocs(root, catalog);
  if (!prep) return { ok: true, checked: false, mismatches: [] };
  if (!prep.replaced.found) {
    return {
      ok: false,
      checked: true,
      mismatches: [{ location: 'SETUP_FOR_AI.md (CLI_VERSIONS_TABLE)', expected: `${CLI_MATRIX_BEGIN} ... ${CLI_MATRIX_END}`, actual: 'missing auto-sync markers' }],
    };
  }
  const norm = (s) => s.replace(/\r\n/g, '\n');
  if (norm(prep.raw) !== norm(prep.replaced.content)) {
    return {
      ok: false,
      checked: true,
      mismatches: [{ location: 'SETUP_FOR_AI.md (CLI_VERSIONS_TABLE)', expected: 'synced with packages/drivers', actual: 'out of date (run: npm run release:drivers -- --sync-docs)' }],
    };
  }
  return { ok: true, checked: true, mismatches: [] };
}

export function syncDriverDocs(root = DEFAULT_ROOT, { dryRun = false, catalog = null } = {}) {
  const prep = prepareDriverDocs(root, catalog);
  if (!prep) return { changedFiles: [], dryRun, skipped: true };
  if (!prep.replaced.found) throw new Error(`Missing ${CLI_MATRIX_BEGIN} / ${CLI_MATRIX_END} markers in SETUP_FOR_AI.md`);
  const changedFiles = [];
  if (prep.replaced.content !== prep.raw) {
    changedFiles.push('SETUP_FOR_AI.md');
    if (!dryRun) writeFileSync(prep.docPath, prep.replaced.content, 'utf8');
  }
  return { changedFiles, dryRun, skipped: false };
}

function printUsage() {
  console.log(`Harness Bus Recommended CLI Version Checker

Usage:
  node scripts/release-drivers.mjs [--update] [--sync-docs] [--dry-run] [--json]
      Check pinned CLI npm package versions in packages/drivers against npm registry;
      with --update, bump outdated entries to latest and refresh SETUP_FOR_AI.md;
      with --sync-docs, refresh SETUP_FOR_AI.md from packages/drivers offline.
`);
}

async function main(argv = process.argv.slice(2), root = DEFAULT_ROOT) {
  if (argv.includes('-h') || argv.includes('--help')) {
    printUsage();
    return;
  }
  const wantUpdate = argv.includes('--update');
  const wantSyncDocs = argv.includes('--sync-docs');
  const dryRun = argv.includes('--dry-run');
  const asJson = argv.includes('--json');

  if (wantSyncDocs && !wantUpdate) {
    const docRes = syncDriverDocs(root, { dryRun });
    if (asJson) {
      console.log(JSON.stringify({ docs: docRes }, null, 2));
      return;
    }
    if (docRes.changedFiles.length > 0) {
      console.log(`${dryRun ? '[dry-run] ' : ''}Synced CLI version table in: ${docRes.changedFiles.join(', ')}`);
    } else {
      console.log('✓ SETUP_FOR_AI.md CLI version table is already up to date.');
    }
    return;
  }

  const report = await checkDriverVersions(root);
  const syncRes = wantUpdate && report.outdated.length > 0 ? syncDriverVersions(root, report.outdated, { dryRun }) : null;
  const docRes = wantUpdate ? syncDriverDocs(root, { dryRun }) : null;

  if (asJson) {
    console.log(JSON.stringify({ ...report, updated: syncRes, docs: docRes }, null, 2));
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
  if (syncRes || docRes?.changedFiles?.length) {
    const files = [...new Set([...(syncRes?.changedFiles ?? []), ...(docRes?.changedFiles ?? [])])];
    console.log(`\n${dryRun ? '[dry-run] ' : ''}Updated ${files.length} file(s): ${files.join(', ')}`);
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
