import { execFileSync, spawnSync } from 'node:child_process';
import { accessSync, constants, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  SEMVER_RE,
  checkDriverDocs,
  checkDriverVersions,
  compareSemver,
  isMainScript,
  isValidSemver,
  loadCliCatalog,
  renderCliNotesSummary,
  syncDriverDocs,
  syncDriverVersions,
} from './release-drivers.mjs';
import { checkIntegrations, listIntegrationDirs, syncIntegrations } from './sync-integrations.mjs';

export { SEMVER_RE, compareSemver, isValidSemver };

export const DEFAULT_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
export const PACKAGE_NAME = '@leavewhite9088/harness-bus';

const FALLBACK_RE = /(const FALLBACK_VERSION\s*=\s*['"])([^'"]+)(['"];)/;
const BUNDLE_REQUIRED_FILES = [
  'package.json',
  'bin/hbus.mjs',
  'packages/catalog/clis.json',
  'packages/catalog/index.mjs',
  'packages/agentd/package.json',
  'packages/agentd/cli/skill/SKILL.md',
  'packages/agentd/cli/skill/references/routing.md',
  'packages/agentd/cli/skill/references/playbooks.md',
  'packages/agentd/cli/skill/references/custom.md',
  'packages/web/dist/index.html',
  'README.md',
  'SETUP_FOR_AI.md',
  'LICENSE',
];
const BUNDLE_RUNTIME_FILES = [
  'packages/backend/src/server.mjs',
  'packages/backend/src/daemon.mjs',
  'packages/drivers/index.mjs',
  'packages/drivers/omicos/acp-adapter.mjs',
  'packages/preflight/src/index.mjs',
  'packages/agentd/pi-adapter/acp-adapter.mjs',
  'packages/agentd/scripts/restart-daemon.mjs',
];
const BUNDLE_FORBIDDEN_FILES = [
  'packages/agentd/scripts/run-isolated.mjs',
  'packages/agentd/scripts/run-unit.mjs',
  'packages/agentd/.gitignore',
];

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

  for (const id of listIntegrationDirs(root)) {
    const relPath = `integrations/${id}/package.json`;
    const pkg = JSON.parse(readFileSync(join(root, relPath), 'utf8'));
    entries.push({ location: relPath, version: pkg.version ?? null });
    entries.push({
      location: `${relPath} (dependencies["${PACKAGE_NAME}"])`,
      version: pkg.dependencies?.[PACKAGE_NAME] ?? null,
    });
  }

  const mismatches = entries
    .filter((entry) => entry.version !== expected)
    .map((entry) => ({ location: entry.location, expected, actual: entry.version }));

  return { expected, entries, mismatches };
}

export function checkVersions(root = DEFAULT_ROOT) {
  const state = collectVersionState(root);
  const docs = checkDriverDocs(root);
  const integrations = checkIntegrations(root);
  const mismatches = [...state.mismatches, ...docs.mismatches, ...integrations.mismatches];
  return {
    ok: mismatches.length === 0,
    ...state,
    mismatches,
    driverDocsChecked: docs.checked,
    integrationsChecked: integrations.checked,
  };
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

  for (const id of listIntegrationDirs(root)) {
    const pkgPath = join(root, 'integrations', id, 'package.json');
    const parsed = readJsonWithFormat(pkgPath);
    parsed.data.version = nextVersion;
    if (parsed.data.dependencies && Object.hasOwn(parsed.data.dependencies, PACKAGE_NAME)) {
      parsed.data.dependencies[PACKAGE_NAME] = nextVersion;
    }
    writeIfChanged(pkgPath, formatJsonLike(parsed.data, parsed));
  }

  return { fromVersion, toVersion: nextVersion, changedFiles, dryRun };
}

export function verifyReleaseBundle(root = DEFAULT_ROOT, expectedVersion, { requireRuntime = false } = {}) {
  const distDir = join(root, 'dist-pkg');
  const errors = [];
  const required = [
    ...BUNDLE_REQUIRED_FILES,
    ...BUNDLE_RUNTIME_FILES.filter((rel) => requireRuntime || existsSync(join(root, rel))),
  ];
  for (const rel of required) {
    if (!existsSync(join(distDir, rel))) {
      errors.push(`Missing bundle file: dist-pkg/${rel}`);
    }
  }
  for (const rel of BUNDLE_FORBIDDEN_FILES) {
    if (existsSync(join(distDir, rel))) {
      errors.push(`Unexpected dev-only file in bundle: dist-pkg/${rel}`);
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
    for (const sub of ['catalog', 'drivers', 'preflight', 'agentd', 'backend']) {
      const subPkgPath = join(distDir, 'packages', sub, 'package.json');
      if (!existsSync(subPkgPath)) continue;
      const subPkg = JSON.parse(readFileSync(subPkgPath, 'utf8'));
      if (subPkg.version !== expectedVersion) {
        errors.push(`dist-pkg/packages/${sub}/package.json version mismatch: expected "${expectedVersion}", got "${subPkg.version}"`);
      }
      const leftover = Object.keys(subPkg.dependencies ?? {}).filter((dep) => dep.startsWith('@harness-bus/'));
      if (leftover.length > 0) {
        errors.push(`dist-pkg/packages/${sub}/package.json still lists workspace dependencies: ${leftover.join(', ')}`);
      }
    }
  }
  return { ok: errors.length === 0, errors };
}

function assertBundleAndSmoke(root, expectedVersion) {
  const bundle = verifyReleaseBundle(root, expectedVersion, { requireRuntime: true });
  if (!bundle.ok) {
    console.error('✗ 发版产物校验失败：');
    for (const err of bundle.errors) console.error(`  - ${err}`);
    process.exit(1);
  }
  const cliEntry = join(root, 'dist-pkg', 'bin', 'hbus.mjs');
  if (process.platform !== 'win32') {
    try {
      accessSync(cliEntry, constants.X_OK);
    } catch {
      console.error(`✗ dist-pkg/bin/hbus.mjs 缺少可执行权限: ${cliEntry}`);
      process.exit(1);
    }
  }
  const smoke = spawnSync(process.execPath, [cliEntry, '--version'], { cwd: root, encoding: 'utf8' });
  if (smoke.status !== 0 || !String(smoke.stdout ?? '').includes(expectedVersion)) {
    console.error(`✗ dist-pkg CLI 冒烟校验失败 (exit=${smoke.status ?? 1}): ${(smoke.stderr || smoke.stdout || '').trim()}`);
    process.exit(1);
  }
}

export function buildTagNotesTemplate(version, commits = [], { cliSummary = null } = {}) {
  const bullets = commits.length > 0
    ? commits.slice(0, 8).map((c) => `- ${c}`).join('\n')
    : '- 补充本次核心功能与体验改进\n- 补充问题修复与稳定性增强\n- 补充文档、模板或工程流水线完善';
  return [
    `Harness Bus v${version} 版本更新说明`,
    '',
    '核心变更：',
    bullets,
    ...(cliSummary ? ['', cliSummary] : []),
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

const RELEASE_BOOL_FLAGS = new Set([
  'check', 'commit', 'dry-run', 'help', 'skip-driver-check', 'skip-gates', 'sync-drivers', 'tag', 'allow-dirty',
]);

function parseCliArgs(argv) {
  const positionals = [];
  const flags = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '-h') {
      flags.help = true;
    } else if (arg.startsWith('--')) {
      const eq = arg.indexOf('=');
      if (eq > 2) flags[arg.slice(2, eq)] = arg.slice(eq + 1);
      else {
        const key = arg.slice(2);
        const next = argv[i + 1];
        if (!RELEASE_BOOL_FLAGS.has(key) && next !== undefined && !next.startsWith('--')) {
          flags[key] = next;
          i += 1;
        } else flags[key] = true;
      }
    } else positionals.push(arg);
  }
  return { positionals, flags };
}

function printUsage() {
  console.log(`Harness Bus Release Helper

Usage:
  node scripts/release.mjs --check
      Verify root, all workspace packages, package-lock.json, and CLI fallback version match.

  node scripts/release.mjs verify-bundle [version]
      Verify dist-pkg bundle contents, versions, and CLI entry point smoke test.

  node scripts/release.mjs notes <version> [--out <file>]
      Generate a ~200-char Chinese annotated tag notes draft from commits since the previous v* tag.

  node scripts/release.mjs prepare <version> [options]
      Sync all versions, run full local release gates & bundle verification, and optionally commit/tag.

  (For recommended CLI version checks/updates, use: node scripts/release-drivers.mjs [--update])

Options for prepare:
  --sync-drivers        Auto-update outdated CLI npm versions in packages/catalog/clis.json before gates & commit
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

  if (cmd === 'check') {
    const res = checkVersions(root);
    const docsNote = res.driverDocsChecked ? ' + catalog-derived docs/badges/skills/theme' : '';
    const intNote = res.integrationsChecked ? ' + integrations' : '';
    console.log(`Root version: ${res.expected} (${res.entries.length} locations checked${docsNote}${intNote})`);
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

  if (cmd === 'verify-bundle') {
    const expectedVersion = positionals[1] || JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version;
    assertBundleAndSmoke(root, expectedVersion);
    console.log(`✓ dist-pkg 产物与 CLI 冒烟校验通过 (${PACKAGE_NAME}@${expectedVersion})`);
    return;
  }

  if (cmd === 'notes') {
    const version = positionals[1];
    if (!isValidSemver(version)) {
      console.error('请提供有效的语义化版本号（如 0.2.2，不要带前缀 v）。');
      process.exit(1);
    }
    const { prevTag, commits } = commitsSinceLastTag(root);
    const cliSummary = renderCliNotesSummary(loadCliCatalog(root) ?? []);
    const draft = buildTagNotesTemplate(version, commits, { cliSummary });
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
        const cliSummary = renderCliNotesSummary(loadCliCatalog(root) ?? []);
        console.error('创建附注标签时必须通过 --notes-file 或 --notes 提供约 200 字中文说明（不会自动创建 GitHub Release）。');
        console.error('\n参考草稿：\n');
        console.error(buildTagNotesTemplate(targetVersion, commits, { cliSummary }));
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

    if (wantTag && !wantCommit && !dryRun) {
      const preview = syncVersions(root, targetVersion, { dryRun: true });
      const docPreview = syncDriverDocs(root, { dryRun: true });
      const intPreview = syncIntegrations(root, { dryRun: true });
      if (
        preview.changedFiles.length > 0 ||
        docPreview.changedFiles.length > 0 ||
        intPreview.changedFiles.length > 0 ||
        intPreview.removedFiles.length > 0 ||
        flags['sync-drivers']
      ) {
        console.error('✗ 检测到版本或驱动文件将发生变更，不能在不传 --commit 的情况下单独使用 --tag（否则标签会打在旧版本提交上）。请同时传 --commit，或先提交版本变更后再打标签。');
        process.exit(1);
      }
    }

    let driverChangedFiles = [];
    let nextCatalog = null;
    if (flags['sync-drivers'] || (!dryRun && !flags['skip-driver-check'])) {
      try {
        const drvReport = await checkDriverVersions(root);
        if (drvReport.outdated.length > 0) {
          if (flags['sync-drivers']) {
            const drvSync = syncDriverVersions(root, drvReport.outdated, { dryRun });
            driverChangedFiles = drvSync.changedFiles;
            nextCatalog = drvSync.nextCatalog ?? null;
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

    const docSync = syncDriverDocs(root, { dryRun, rawCatalog: nextCatalog });
    const intSync = syncIntegrations(root, { dryRun });
    const syncRes = syncVersions(root, targetVersion, { dryRun });
    const allChangedFiles = [...new Set([...driverChangedFiles, ...docSync.changedFiles, ...intSync.changedFiles, ...syncRes.changedFiles])];
    console.log(
      `${dryRun ? '[dry-run] ' : ''}Version sync: ${syncRes.fromVersion} -> ${syncRes.toVersion} (${allChangedFiles.length} files)`,
    );
    for (const f of allChangedFiles) console.log(`  - ${f}`);

    if (wantTag && !wantCommit && allChangedFiles.length > 0) {
      console.error('✗ 检测到版本或驱动文件发生变更，不能在不传 --commit 的情况下单独使用 --tag（否则标签会打在旧版本提交上）。请同时传 --commit，或先提交版本变更后再打标签。');
      process.exit(1);
    }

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
      const gates = [
        ['[1/4] 本地安全扫描、核心单测与前端类型检查 (npm run check)', ['run', 'check']],
        ['[2/4] 前端核心单元测试', ['test', '-w', '@harness-bus/web']],
        ['[3/4] 后端接口测试', ['test', '-w', '@harness-bus/backend']],
        ['[4/4] 独立发版包构建与产物校验', ['run', 'release:build']],
      ];
      for (const [label, args] of gates) {
        console.log(`\n=== ${label} ===`);
        runNpm(root, args);
      }
      assertBundleAndSmoke(root, targetVersion);
      console.log(`✓ dist-pkg 产物与 CLI 冒烟校验通过 (${PACKAGE_NAME}@${targetVersion})`);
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
      const headPkgRaw = gitText(root, ['show', 'HEAD:package.json'], { allowFail: true });
      let headVersion = null;
      try {
        headVersion = JSON.parse(headPkgRaw).version;
      } catch {
      }
      if (headVersion !== targetVersion) {
        console.error(`✗ HEAD 的 package.json 版本为 "${headVersion ?? 'unknown'}"，与待打标签版本 "${targetVersion}" 不一致，已中止打标签。`);
        process.exit(1);
      }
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

    console.log('\n发版准备已完成（未自动推送）。确认无误后手动推送分支与标签，并在 GitHub 发布正式 Release（非草稿、非预发布）即可触发云端 npm 发包与下游插件同步。');
    return;
  }

  console.error(`Unknown command: ${cmd}`);
  printUsage();
  process.exit(1);
}

if (isMainScript(import.meta.url)) {
  Promise.resolve()
    .then(() => main())
    .catch((err) => {
      console.error(`✗ ${err.message}`);
      process.exit(1);
    });
}
