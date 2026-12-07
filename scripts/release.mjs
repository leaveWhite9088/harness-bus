import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const DEFAULT_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
export const PACKAGE_NAME = '@leavewhite9088/harness-bus';
export const SEMVER_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/;

const FALLBACK_RE = /(const FALLBACK_VERSION\s*=\s*['"])([^'"]+)(['"];)/;
const BUNDLE_REQUIRED_FILES = [
  'package.json',
  'bin/hbus.mjs',
  'packages/agentd/package.json',
  'packages/agentd/cli/skill/SKILL.md',
  'packages/agentd/cli/skill/references/routing.md',
  'packages/agentd/cli/skill/references/playbooks.md',
  'packages/agentd/cli/skill/references/custom.md',
  'packages/web/dist/index.html',
  'README.md',
  'LICENSE',
];

export function isValidSemver(value) {
  return typeof value === 'string' && SEMVER_RE.test(value.trim());
}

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

const SKIP_DRIVER_DIRS = new Set(['shared', 'probes', 'test', 'node_modules']);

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

export function listWorkspaceDirs(root = DEFAULT_ROOT) {
  const pkgsDir = join(root, 'packages');
  if (!existsSync(pkgsDir)) return [];
  return readdirSync(pkgsDir)
    .filter((name) => {
      const dir = join(pkgsDir, name);
      return statSync(dir).isDirectory() && existsSync(join(dir, 'package.json'));
    })
    .sort();
}

function readJsonWithFormat(filePath) {
  const raw = readFileSync(filePath, 'utf8');
  const eol = raw.includes('\r\n') ? '\r\n' : '\n';
  const trailing = /\r?\n$/.test(raw) ? eol : '';
  return { data: JSON.parse(raw), eol, trailing, raw };
}

function formatJsonLike(data, { eol, trailing }) {
  return `${JSON.stringify(data, null, 2).replace(/\n/g, eol)}${trailing}`;
}

export function collectVersionState(root = DEFAULT_ROOT) {
  const rootPkgPath = join(root, 'package.json');
  const rootPkg = JSON.parse(readFileSync(rootPkgPath, 'utf8'));
  const expected = rootPkg.version;
  if (!expected) throw new Error('Root package.json is missing "version"');

  const entries = [{ location: 'package.json', version: expected }];
  const workspaces = listWorkspaceDirs(root);
  for (const ws of workspaces) {
    const relPath = `packages/${ws}/package.json`;
    const pkg = JSON.parse(readFileSync(join(root, relPath), 'utf8'));
    entries.push({ location: relPath, version: pkg.version ?? null });
  }

  const lockPath = join(root, 'package-lock.json');
  if (existsSync(lockPath)) {
    const lock = JSON.parse(readFileSync(lockPath, 'utf8'));
    entries.push({ location: 'package-lock.json (root)', version: lock.version ?? null });
    if (lock.packages?.['']) {
      entries.push({ location: 'package-lock.json (packages[""])', version: lock.packages[''].version ?? null });
    }
    for (const ws of workspaces) {
      const key = `packages/${ws}`;
      if (lock.packages?.[key]) {
        entries.push({ location: `package-lock.json (packages["${key}"])`, version: lock.packages[key].version ?? null });
      }
    }
  }

  const commandsPath = join(root, 'packages', 'agentd', 'cli', 'commands.mjs');
  if (existsSync(commandsPath)) {
    const code = readFileSync(commandsPath, 'utf8');
    const match = FALLBACK_RE.exec(code);
    entries.push({
      location: 'packages/agentd/cli/commands.mjs (FALLBACK_VERSION)',
      version: match ? match[2] : null,
    });
  }

  const mismatches = entries
    .filter((entry) => entry.version !== expected)
    .map((entry) => ({ location: entry.location, expected, actual: entry.version }));

  return { expected, entries, mismatches };
}

export function checkVersions(root = DEFAULT_ROOT) {
  const state = collectVersionState(root);
  return { ok: state.mismatches.length === 0, ...state };
}

export function syncVersions(root = DEFAULT_ROOT, nextVersion, { dryRun = false } = {}) {
  if (!isValidSemver(nextVersion)) {
    throw new Error(`Invalid semver "${nextVersion}" (expected e.g. 0.2.2 without leading "v")`);
  }

  const rootPkgPath = join(root, 'package.json');
  const rootRead = readJsonWithFormat(rootPkgPath);
  const fromVersion = rootRead.data.version;
  const changedFiles = [];

  function writeIfChanged(filePath, nextContent) {
    const prev = readFileSync(filePath, 'utf8');
    if (prev === nextContent) return;
    changedFiles.push(relative(root, filePath).replace(/\\/g, '/'));
    if (!dryRun) writeFileSync(filePath, nextContent, 'utf8');
  }

  rootRead.data.version = nextVersion;
  writeIfChanged(rootPkgPath, formatJsonLike(rootRead.data, rootRead));

  const workspaces = listWorkspaceDirs(root);
  for (const ws of workspaces) {
    const pkgPath = join(root, 'packages', ws, 'package.json');
    const parsed = readJsonWithFormat(pkgPath);
    parsed.data.version = nextVersion;
    writeIfChanged(pkgPath, formatJsonLike(parsed.data, parsed));
  }

  const lockPath = join(root, 'package-lock.json');
  if (existsSync(lockPath)) {
    const lockRead = readJsonWithFormat(lockPath);
    lockRead.data.version = nextVersion;
    if (lockRead.data.packages?.['']) {
      lockRead.data.packages[''].version = nextVersion;
    }
    for (const ws of workspaces) {
      const key = `packages/${ws}`;
      if (lockRead.data.packages?.[key]) {
        lockRead.data.packages[key].version = nextVersion;
      }
    }
    writeIfChanged(lockPath, formatJsonLike(lockRead.data, lockRead));
  }

  const commandsPath = join(root, 'packages', 'agentd', 'cli', 'commands.mjs');
  if (existsSync(commandsPath)) {
    const code = readFileSync(commandsPath, 'utf8');
    if (!FALLBACK_RE.test(code)) {
      throw new Error('Could not find FALLBACK_VERSION constant in packages/agentd/cli/commands.mjs');
    }
    const updated = code.replace(FALLBACK_RE, `$1${nextVersion}$3`);
    writeIfChanged(commandsPath, updated);
  }

  return { fromVersion, toVersion: nextVersion, changedFiles, dryRun };
}

export function verifyReleaseBundle(root = DEFAULT_ROOT, expectedVersion) {
  const distDir = join(root, 'dist-pkg');
  const errors = [];
  for (const rel of BUNDLE_REQUIRED_FILES) {
    if (!existsSync(join(distDir, rel))) {
      errors.push(`Missing bundle file: dist-pkg/${rel}`);
    }
  }
  if (errors.length === 0) {
    const pkg = JSON.parse(readFileSync(join(distDir, 'package.json'), 'utf8'));
    if (pkg.name !== PACKAGE_NAME) {
      errors.push(`dist-pkg/package.json name mismatch: expected "${PACKAGE_NAME}", got "${pkg.name}"`);
    }
    if (pkg.version !== expectedVersion) {
      errors.push(`dist-pkg/package.json version mismatch: expected "${expectedVersion}", got "${pkg.version}"`);
    }
    const agentdPkg = JSON.parse(readFileSync(join(distDir, 'packages', 'agentd', 'package.json'), 'utf8'));
    if (agentdPkg.version !== expectedVersion) {
      errors.push(`dist-pkg/packages/agentd/package.json version mismatch: expected "${expectedVersion}", got "${agentdPkg.version}"`);
    }
  }
  return { ok: errors.length === 0, errors };
}

export function buildTagNotesTemplate(version, commits = []) {
  const bullets = commits.length > 0
    ? commits.slice(0, 8).map((c) => `- ${c}`).join('\n')
    : '- 补充本次核心功能与体验改进\n- 补充问题修复与稳定性增强\n- 补充文档、模板或工程流水线完善';
  return [
    `Harness Bus v${version} 版本更新说明`,
    '',
    '核心变更：',
    bullets,
    '',
    '质量门禁：本地全量门禁、前端类型检查、后端接口测试及独立发版产物构建全部通过。',
  ].join('\n');
}

function gitText(root, args, { allowFail = false } = {}) {
  try {
    return execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  } catch (err) {
    if (allowFail) return '';
    throw new Error(`git ${args.join(' ')} failed: ${err.stderr?.toString().trim() || err.message}`);
  }
}

function commitsSinceLastTag(root) {
  const prevTag = gitText(root, ['describe', '--tags', '--abbrev=0', '--match', 'v*'], { allowFail: true });
  const range = prevTag ? `${prevTag}..HEAD` : 'HEAD';
  const raw = gitText(root, ['log', range, '--no-merges', '--pretty=format:%s'], { allowFail: true });
  return { prevTag, commits: raw ? raw.split(/\r?\n/).filter(Boolean) : [] };
}

function runNpm(root, args) {
  const npmCmd = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  const res = spawnSync(npmCmd, args, {
    cwd: root,
    stdio: 'inherit',
    shell: process.platform === 'win32',
  });
  if (res.status !== 0) {
    throw new Error(`Command failed (exit ${res.status ?? 1}): npm ${args.join(' ')}`);
  }
}

function parseCliArgs(argv) {
  const positionals = [];
  const flags = {};
  const boolFlags = new Set([
    'check',
    'commit',
    'dry-run',
    'help',
    'json',
    'skip-driver-check',
    'skip-gates',
    'sync-drivers',
    'tag',
    'allow-dirty',
    'update',
  ]);
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '-h') {
      flags.help = true;
      continue;
    }
    if (arg.startsWith('--')) {
      const eq = arg.indexOf('=');
      if (eq > 2) {
        flags[arg.slice(2, eq)] = arg.slice(eq + 1);
      } else {
        const key = arg.slice(2);
        const next = argv[i + 1];
        if (!boolFlags.has(key) && next !== undefined && !next.startsWith('--')) {
          flags[key] = next;
          i += 1;
        } else {
          flags[key] = true;
        }
      }
      continue;
    }
    positionals.push(arg);
  }
  return { positionals, flags };
}

function printUsage() {
  console.log(`Harness Bus Release Helper

Usage:
  node scripts/release.mjs --check
      Verify root, all workspace packages, package-lock.json, and CLI fallback version match.

  node scripts/release.mjs drivers [--update] [--dry-run] [--json]
      Check pinned CLI npm package versions in packages/drivers against npm registry; with --update, bump them to latest.

  node scripts/release.mjs notes <version> [--out <file>]
      Generate a ~200-char Chinese annotated tag notes draft from commits since the previous v* tag.

  node scripts/release.mjs prepare <version> [options]
      Sync all versions, run full local release gates & bundle verification, and optionally commit/tag.

Options for prepare:
  --sync-drivers        Auto-update outdated CLI npm versions in packages/drivers before gates & commit
  --skip-driver-check   Skip npm registry freshness check for recommended CLI versions
  --dry-run             Preview version changes without writing files or running gates
  --skip-gates          Skip local test/build gates
  --commit              Create release commit after gates pass
  --tag                 Create pure annotated git tag v<version> (never creates a GitHub Release)
  --notes <text>        Annotated tag message text (required with --tag unless --notes-file is given)
  --notes-file <path>   Read annotated tag message from UTF-8 text file
  --allow-dirty         Allow running on a dirty git working tree (still blocked with --commit/--tag)
`);
}

async function main(argv = process.argv.slice(2), root = DEFAULT_ROOT) {
  const { positionals, flags } = parseCliArgs(argv);
  const cmd = flags.check ? 'check' : positionals[0];

  if (flags.help || !cmd) {
    printUsage();
    process.exit(flags.help ? 0 : 1);
  }

  if (cmd === 'drivers') {
    const report = await checkDriverVersions(root);
    let syncRes = null;
    if (flags.update && report.outdated.length > 0) {
      syncRes = syncDriverVersions(root, report.outdated, { dryRun: Boolean(flags['dry-run']) });
    }
    if (flags.json) {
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
      console.log(`\n${flags['dry-run'] ? '[dry-run] ' : ''}Updated ${syncRes.changedFiles.length} driver file(s): ${syncRes.changedFiles.join(', ')}`);
    } else if (report.outdated.length > 0) {
      console.log(`\n${report.outdated.length} CLI package(s) have newer npm releases. Run: npm run release:drivers -- --update`);
    } else if (report.failed.length === 0) {
      console.log('\n✓ All recommended npm CLI versions are up to date.');
    }
    return;
  }

  if (cmd === 'check') {
    const res = checkVersions(root);
    console.log(`Root version: ${res.expected} (${res.entries.length} locations checked)`);
    if (res.ok) {
      console.log('✓ All repository versions are synchronized.');
      return;
    }
    console.error('✗ Version drift detected:');
    for (const m of res.mismatches) {
      console.error(`  - ${m.location}: expected ${m.expected}, got ${m.actual}`);
    }
    process.exit(1);
  }

  if (cmd === 'notes') {
    const version = positionals[1];
    if (!isValidSemver(version)) {
      console.error('请提供有效的语义化版本号（如 0.2.2，不要带前缀 v）。');
      process.exit(1);
    }
    const { prevTag, commits } = commitsSinceLastTag(root);
    const draft = buildTagNotesTemplate(version, commits);
    if (flags.out) {
      writeFileSync(resolve(String(flags.out)), `${draft}\n`, 'utf8');
      console.log(`已写入标签说明草稿至 ${flags.out}（参考自 ${prevTag || '初始提交'} 以来 ${commits.length} 条提交）`);
    } else {
      console.log(draft);
    }
    return;
  }

  if (cmd === 'prepare') {
    const targetVersion = positionals[1];
    if (!targetVersion || targetVersion.startsWith('v') || !isValidSemver(targetVersion)) {
      console.error('请传入纯语义化版本号（例如 0.2.2），不要带前缀 v。');
      process.exit(1);
    }

    const dryRun = Boolean(flags['dry-run']);
    const wantCommit = Boolean(flags.commit);
    const wantTag = Boolean(flags.tag);

    let tagNotes = '';
    if (wantTag) {
      if (flags['notes-file']) {
        tagNotes = readFileSync(resolve(String(flags['notes-file'])), 'utf8').trim();
      } else if (typeof flags.notes === 'string') {
        tagNotes = flags.notes.trim();
      }
      if (!tagNotes) {
        const { commits } = commitsSinceLastTag(root);
        console.error('创建附注标签时必须通过 --notes-file 或 --notes 提供约 200 字中文说明（不会自动创建 GitHub Release）。');
        console.error('\n参考草稿：\n');
        console.error(buildTagNotesTemplate(targetVersion, commits));
        process.exit(1);
      }
      if (tagNotes.length < 40) {
        console.warn(`! 提示：当前标签说明仅 ${tagNotes.length} 字，建议补充至约 150-250 字与历史标签风格一致。`);
      }
    }

    if (!dryRun) {
      const dirty = gitText(root, ['status', '--porcelain'], { allowFail: true });
      if (dirty && (wantCommit || wantTag || !flags['allow-dirty'])) {
        console.error('工作区存在未提交改动；请先清理或提交后再执行发版准备（或仅同步时加 --allow-dirty）。');
        process.exit(1);
      }
      if (wantTag) {
        const existingTag = gitText(root, ['tag', '-l', `v${targetVersion}`], { allowFail: true });
        if (existingTag === `v${targetVersion}`) {
          console.error(`标签 v${targetVersion} 已存在，已中止以防误覆盖。`);
          process.exit(1);
        }
      }
    }

    let driverChangedFiles = [];
    if (flags['sync-drivers'] || (!dryRun && !flags['skip-driver-check'])) {
      try {
        const drvReport = await checkDriverVersions(root);
        if (drvReport.outdated.length > 0) {
          if (flags['sync-drivers']) {
            const drvSync = syncDriverVersions(root, drvReport.outdated, { dryRun });
            driverChangedFiles = drvSync.changedFiles;
            console.log(`${dryRun ? '[dry-run] ' : ''}Driver CLI versions synced (${drvReport.outdated.length} package(s)):`);
            for (const u of drvReport.outdated) console.log(`  - ${u.driver}: ${u.name} ${u.version} -> ${u.latest}`);
          } else {
            console.warn(`! 提示：检测到 ${drvReport.outdated.length} 个推荐 CLI 已有新版本（建议发 tag 前运行 npm run release:drivers -- --update 或加 --sync-drivers）：`);
            for (const u of drvReport.outdated) console.warn(`  - ${u.driver}: ${u.name} ${u.version} -> ${u.latest}`);
          }
        }
      } catch (err) {
        if (flags['sync-drivers']) throw err;
        console.warn(`! 跳过推荐 CLI 版本在线核对（${err?.message ?? String(err)}）。`);
      }
    }

    const syncRes = syncVersions(root, targetVersion, { dryRun });
    const allChangedFiles = [...new Set([...driverChangedFiles, ...syncRes.changedFiles])];
    console.log(
      `${dryRun ? '[dry-run] ' : ''}Version sync: ${syncRes.fromVersion} -> ${syncRes.toVersion} (${allChangedFiles.length} files)`,
    );
    for (const f of allChangedFiles) console.log(`  - ${f}`);

    if (dryRun) {
      console.log('\n[dry-run] 未写入文件，未执行门禁与 Git 操作。');
      return;
    }

    const verified = checkVersions(root);
    if (!verified.ok) {
      console.error('✗ 同步后仍存在版本不一致：', verified.mismatches);
      process.exit(1);
    }

    if (!flags['skip-gates']) {
      console.log('\n=== [1/5] 本地安全扫描与核心单测 (npm run check) ===');
      runNpm(root, ['run', 'check']);
      console.log('\n=== [2/5] 前端类型检查 ===');
      runNpm(root, ['run', 'typecheck', '-w', '@harness-bus/web']);
      console.log('\n=== [3/5] 前端核心单元测试 ===');
      runNpm(root, ['test', '-w', '@harness-bus/web']);
      console.log('\n=== [4/5] 后端接口测试 ===');
      runNpm(root, ['test', '-w', '@harness-bus/backend']);
      console.log('\n=== [5/5] 独立发版包构建与产物校验 ===');
      runNpm(root, ['run', 'release:build']);

      const bundle = verifyReleaseBundle(root, targetVersion);
      if (!bundle.ok) {
        console.error('✗ 发版产物校验失败：');
        for (const err of bundle.errors) console.error(`  - ${err}`);
        process.exit(1);
      }
      console.log(`✓ dist-pkg 产物校验通过 (${PACKAGE_NAME}@${targetVersion})`);
    }

    if (wantCommit) {
      if (allChangedFiles.length > 0) {
        gitText(root, ['add', ...allChangedFiles]);
        gitText(root, ['commit', '-m', `chore(release): release ${PACKAGE_NAME}@${targetVersion}`]);
        console.log(`✓ 已创建发版提交：chore(release): release ${PACKAGE_NAME}@${targetVersion}`);
      } else {
        console.log('! 所有版本文件已是目标版本，跳过创建新提交。');
      }
    }

    if (wantTag) {
      const tmpDir = mkdtempSync(join(tmpdir(), 'hbus-tag-'));
      try {
        const noteFile = join(tmpDir, 'tag-notes.txt');
        writeFileSync(noteFile, `${tagNotes}\n`, 'utf8');
        gitText(root, ['tag', '-a', `v${targetVersion}`, '-F', noteFile]);
        console.log(`✓ 已创建纯附注标签 v${targetVersion}（未创建 GitHub Release）`);
      } finally {
        rmSync(tmpDir, { recursive: true, force: true });
      }
    }

    console.log('\n发版准备已完成（未自动推送）。确认无误后手动推送分支与标签即可触发云端发布流水线。');
    return;
  }

  console.error(`Unknown command: ${cmd}`);
  printUsage();
  process.exit(1);
}

const isMain = process.argv[1]
  && (process.platform === 'win32'
    ? resolve(process.argv[1]).toLowerCase() === resolve(fileURLToPath(import.meta.url)).toLowerCase()
    : resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url)));

if (isMain) {
  Promise.resolve()
    .then(() => main())
    .catch((err) => {
      console.error(`✗ ${err.message}`);
      process.exit(1);
    });
}
