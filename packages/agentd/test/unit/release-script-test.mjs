import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { check } from '../lib/scheduler.mjs';
import {
  buildTagNotesTemplate,
  checkVersions,
  compareSemver,
  isValidSemver,
  PACKAGE_NAME,
  syncVersions,
  verifyReleaseBundle,
} from '../../../../scripts/release.mjs';
import {
  CLI_MATRIX_BEGIN,
  CLI_MATRIX_END,
  checkDriverDocs,
  checkDriverVersions,
  collectDriverPackages,
  loadCliCatalog,
  renderCliMatrixMarkdown,
  renderCliNotesSummary,
  syncDriverDocs,
  syncDriverVersions,
} from '../../../../scripts/release-drivers.mjs';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..');

console.log('\n=== release script ===\n');

check('semver validator accepts valid versions and rejects v-prefix or malformed strings', (
  isValidSemver('0.2.2')
  && isValidSemver('1.0.0-rc.1')
  && !isValidSemver('v0.2.2')
  && !isValidSemver('0.2')
  && !isValidSemver('')
));

check('semver comparator orders patch, minor, major, and prerelease versions', (
  compareSemver('0.2.2', '0.2.1') === 1
  && compareSemver('0.2.1', '0.2.1') === 0
  && compareSemver('0.2.1-rc.1', '0.2.1') === -1
  && compareSemver('0.3.0', '0.2.9') === 1
));

const live = checkVersions(REPO_ROOT);
check('live repository versions are fully synchronized', live.ok && live.entries.length >= 10, JSON.stringify(live.mismatches));

const tmp = mkdtempSync(join(tmpdir(), 'hbus-release-test-'));
try {
  mkdirSync(join(tmp, 'packages', 'agentd', 'cli'), { recursive: true });
  mkdirSync(join(tmp, 'packages', 'web'), { recursive: true });

  writeFileSync(join(tmp, 'package.json'), '{\r\n  "name": "harness-bus",\r\n  "version": "0.2.1"\r\n}\r\n', 'utf8');
  writeFileSync(join(tmp, 'packages', 'agentd', 'package.json'), '{\n  "name": "@harness-bus/agentd",\n  "version": "0.2.1"\n}\n', 'utf8');
  writeFileSync(join(tmp, 'packages', 'web', 'package.json'), '{\n  "name": "@harness-bus/web",\n  "version": "1.0.0"\n}\n', 'utf8');
  writeFileSync(
    join(tmp, 'package-lock.json'),
    JSON.stringify({
      name: 'harness-bus',
      version: '0.2.1',
      packages: {
        '': { name: 'harness-bus', version: '0.2.1' },
        'packages/agentd': { name: '@harness-bus/agentd', version: '0.2.1' },
        'packages/web': { name: '@harness-bus/web', version: '1.0.0' },
      },
    }, null, 2) + '\n',
    'utf8',
  );
  writeFileSync(
    join(tmp, 'packages', 'agentd', 'cli', 'commands.mjs'),
    "const FALLBACK_VERSION = '0.2.0';\n",
    'utf8',
  );

  const before = checkVersions(tmp);
  check('detects version drift across workspaces, lockfile, and CLI fallback', !before.ok && before.mismatches.length === 3, String(before.mismatches.length));

  const dry = syncVersions(tmp, '0.2.2', { dryRun: true });
  check('dry-run reports all target files without mutating disk', dry.changedFiles.length === 5 && JSON.parse(readFileSync(join(tmp, 'package.json'), 'utf8')).version === '0.2.1');

  const applied = syncVersions(tmp, '0.2.2');
  const after = checkVersions(tmp);
  check('syncVersions aligns every version location to target semver', applied.changedFiles.length === 5 && after.ok && after.expected === '0.2.2');

  const rootText = readFileSync(join(tmp, 'package.json'), 'utf8');
  const webText = readFileSync(join(tmp, 'packages', 'web', 'package.json'), 'utf8');
  check('syncVersions preserves original CRLF and LF line endings', rootText.includes('\r\n') && !webText.includes('\r\n'));

  const missingBundle = verifyReleaseBundle(tmp, '0.2.2');
  check('verifyReleaseBundle fails when dist-pkg artifacts are missing', !missingBundle.ok && missingBundle.errors.length > 0);

  mkdirSync(join(tmp, 'dist-pkg', 'bin'), { recursive: true });
  mkdirSync(join(tmp, 'dist-pkg', 'packages', 'catalog'), { recursive: true });
  mkdirSync(join(tmp, 'dist-pkg', 'packages', 'agentd', 'cli', 'skill', 'references'), { recursive: true });
  mkdirSync(join(tmp, 'dist-pkg', 'packages', 'web', 'dist'), { recursive: true });
  writeFileSync(join(tmp, 'dist-pkg', 'package.json'), JSON.stringify({ name: PACKAGE_NAME, version: '0.2.2' }), 'utf8');
  writeFileSync(join(tmp, 'dist-pkg', 'packages', 'catalog', 'clis.json'), '{"clis":[]}\n', 'utf8');
  writeFileSync(join(tmp, 'dist-pkg', 'packages', 'catalog', 'index.mjs'), 'export {};\n', 'utf8');
  writeFileSync(join(tmp, 'dist-pkg', 'packages', 'agentd', 'package.json'), JSON.stringify({ name: '@harness-bus/agentd', version: '0.2.2' }), 'utf8');
  writeFileSync(join(tmp, 'dist-pkg', 'bin', 'hbus.mjs'), '#!/usr/bin/env node\n', 'utf8');
  writeFileSync(join(tmp, 'dist-pkg', 'packages', 'agentd', 'cli', 'skill', 'SKILL.md'), '# skill\n', 'utf8');
  writeFileSync(join(tmp, 'dist-pkg', 'packages', 'agentd', 'cli', 'skill', 'references', 'routing.md'), '# routing\n', 'utf8');
  writeFileSync(join(tmp, 'dist-pkg', 'packages', 'agentd', 'cli', 'skill', 'references', 'custom.md'), '# custom\n', 'utf8');
  writeFileSync(join(tmp, 'dist-pkg', 'packages', 'web', 'dist', 'index.html'), '<!doctype html>\n', 'utf8');
  writeFileSync(join(tmp, 'dist-pkg', 'README.md'), '# Harness Bus\n', 'utf8');
  writeFileSync(join(tmp, 'dist-pkg', 'LICENSE'), 'MIT\n', 'utf8');

  const missingPlaybooksBundle = verifyReleaseBundle(tmp, '0.2.2');
  check(
    'verifyReleaseBundle fails when skill references/playbooks.md is missing',
    !missingPlaybooksBundle.ok && missingPlaybooksBundle.errors.some((e) => e.includes('playbooks.md')),
    JSON.stringify(missingPlaybooksBundle.errors),
  );
  writeFileSync(join(tmp, 'dist-pkg', 'packages', 'agentd', 'cli', 'skill', 'references', 'playbooks.md'), '# playbooks\n', 'utf8');

  const okBundle = verifyReleaseBundle(tmp, '0.2.2');
  const wrongVerBundle = verifyReleaseBundle(tmp, '0.2.3');
  check('verifyReleaseBundle passes on complete bundle and rejects mismatched version', okBundle.ok && !wrongVerBundle.ok);

  // Batch 3 #8: driver CLI version discovery, freshness check, and update sync
  const liveDrivers = collectDriverPackages(REPO_ROOT);
  check(
    'collectDriverPackages reads packages/catalog/clis.json and finds all 9 npm packages and 3 standalone binaries in live repo',
    liveDrivers.every((d) => d.file === 'packages/catalog/clis.json') &&
      liveDrivers.filter((d) => d.kind === 'npm').length === 9 &&
      liveDrivers.filter((d) => d.kind === 'binary').length === 3,
    JSON.stringify(liveDrivers),
  );
  const catTmp = mkdtempSync(join(tmpdir(), 'hbus-cat-sync-'));
  try {
    mkdirSync(join(catTmp, 'packages', 'catalog'), { recursive: true });
    writeFileSync(
      join(catTmp, 'packages', 'catalog', 'clis.json'),
      JSON.stringify(
        {
          clis: [
            {
              type: 'demo',
              packages: [{ name: '@demo/cli', version: '1.0.0' }],
              verified: { on: '2026-11-01', note: 'checked on 1.0.0' },
            },
          ],
        },
        null,
        2,
      ) + '\n',
      'utf8',
    );
    const catCheck = await checkDriverVersions(catTmp, { fetchLatest: async () => '1.3.0' });
    const catSync = syncDriverVersions(catTmp, catCheck.outdated, { dryRun: false, date: '2026-12-10' });
    const catAfter = JSON.parse(readFileSync(join(catTmp, 'packages', 'catalog', 'clis.json'), 'utf8'));
    check(
      'syncDriverVersions updates packages/catalog/clis.json versions cleanly without faking verified.on/note',
      catSync.changedFiles.join() === 'packages/catalog/clis.json' &&
        catAfter.clis[0].packages[0].version === '1.3.0' &&
        catAfter.clis[0].verified.on === '2026-11-01' &&
        catAfter.clis[0].verified.note === 'checked on 1.0.0',
      JSON.stringify(catAfter),
    );
  } finally {
    rmSync(catTmp, { recursive: true, force: true });
  }
  mkdirSync(join(tmp, 'packages', 'drivers', 'demo'), { recursive: true });
  const demoDrvFile = join(tmp, 'packages', 'drivers', 'demo', 'index.mjs');
  writeFileSync(
    demoDrvFile,
    "const PKG = '@demo/cli';\nexport default {\n  packages: [{ name: PKG, version: '1.0.0' }],\n  verified: { on: '2026-11-01', note: 'checked on 1.0.0' },\n};\n",
    'utf8',
  );
  const drvCheck = await checkDriverVersions(tmp, { fetchLatest: async () => '1.2.3' });
  const drvDry = syncDriverVersions(tmp, drvCheck.outdated, { dryRun: true, date: '2026-12-07' });
  const drvApplied = syncDriverVersions(tmp, drvCheck.outdated, { dryRun: false, date: '2026-12-07' });
  const demoAfter = readFileSync(demoDrvFile, 'utf8');
  check(
    'checkDriverVersions and syncDriverVersions detect and update outdated driver npm versions cleanly',
    drvCheck.outdated.length === 1 &&
      drvDry.changedFiles.length === 1 &&
      drvApplied.changedFiles.length === 1 &&
      demoAfter.includes("version: '1.2.3'") &&
      demoAfter.includes("on: '2026-12-07'") &&
      demoAfter.includes('checked on 1.2.3'),
    demoAfter,
  );

  const draft = buildTagNotesTemplate('0.2.2', ['ci: add idempotent publish check', 'chore: add release helper'], {
    cliSummary: renderCliNotesSummary(loadCliCatalog(REPO_ROOT)),
  });
  check(
    'tag notes template matches Harness Bus annotated tag style and carries driver CLI version baseline',
    draft.includes('Harness Bus v0.2.2') &&
      draft.includes('- ci: add idempotent publish check') &&
      draft.includes('已验证 CLI 版本基线：') &&
      draft.includes('claude ') &&
      draft.includes('stepcode '),
  );

  // Driver-derived SETUP_FOR_AI.md CLI matrix sync & drift gate
  const liveDocs = checkDriverDocs(REPO_ROOT);
  check('live SETUP_FOR_AI.md CLI version matrix matches packages/drivers', liveDocs.ok && liveDocs.checked, JSON.stringify(liveDocs.mismatches));

  const docTmp = mkdtempSync(join(tmpdir(), 'hbus-drv-docs-'));
  try {
    mkdirSync(join(docTmp, 'packages', 'drivers'), { recursive: true });
    writeFileSync(
      join(docTmp, 'packages', 'drivers', 'index.mjs'),
      [
        'export function cliCatalog() {',
        '  return [',
        "    { type: 'demo', label: 'Demo CLI', kind: 'npm', packages: [{ name: '@demo/cli', version: '1.2.3' }], binaries: [], login: 'demo login', installCommand: 'npm install -g @demo/cli@1.2.3', installNote: null, installHint: 'npm install -g @demo/cli@1.2.3' },",
        "    { type: 'binx', label: 'BinX', kind: 'binary', packages: [], binaries: [{ name: 'binx', version: '0.5.0' }], login: 'binx auth', installCommand: null, installNote: '官方安装包（支持 BINX_BIN）', installHint: '官方安装包（支持 BINX_BIN）' },",
        '  ];',
        '}',
        '',
      ].join('\n'),
      'utf8',
    );
    writeFileSync(join(docTmp, 'package.json'), '{\n  "name": "demo",\n  "version": "1.0.0"\n}\n', 'utf8');
    writeFileSync(
      join(docTmp, 'SETUP_FOR_AI.md'),
      `# Setup\r\n\r\n${CLI_MATRIX_BEGIN}\r\nstale table\r\n${CLI_MATRIX_END}\r\n`,
      'utf8',
    );

    const drifted = checkVersions(docTmp);
    const dryDoc = syncDriverDocs(docTmp, { dryRun: true });
    const syncedDoc = syncDriverDocs(docTmp, { dryRun: false });
    const fixed = checkVersions(docTmp);
    const updatedDocText = readFileSync(join(docTmp, 'SETUP_FOR_AI.md'), 'utf8');
    const renderedSample = renderCliMatrixMarkdown(loadCliCatalog(docTmp));
    check(
      'checkVersions detects stale SETUP_FOR_AI.md CLI table and syncDriverDocs repairs it while preserving CRLF',
      !drifted.ok &&
        drifted.mismatches.some((m) => m.location.includes('SETUP_FOR_AI.md')) &&
        dryDoc.changedFiles.join() === 'SETUP_FOR_AI.md' &&
        syncedDoc.changedFiles.join() === 'SETUP_FOR_AI.md' &&
        fixed.ok &&
        updatedDocText.includes('\r\n') &&
        updatedDocText.includes('npm install -g @demo/cli@1.2.3') &&
        updatedDocText.includes('官方安装包（支持 BINX_BIN）') &&
        renderedSample.includes('| `demo` | Demo CLI | `1.2.3` |'),
      JSON.stringify({ drifted: drifted.mismatches, fixed: fixed.mismatches }),
    );
  } finally {
    rmSync(docTmp, { recursive: true, force: true });
  }

  // Batch 3 #8: anchored multi-package driver version replacement + prerelease boundary safety
  mkdirSync(join(tmp, 'packages', 'drivers', 'multi'), { recursive: true });
  const multiDrvFile = join(tmp, 'packages', 'drivers', 'multi', 'index.mjs');
  writeFileSync(
    multiDrvFile,
    [
      "const ADAPTER = '@demo/adapter';",
      "const CLI = '@demo/cli';",
      'export default {',
      "  packages: [{ name: ADAPTER, version: '0.2.2' }, { name: CLI, version: '2.1.0' }],",
      "  verified: { on: '2026-11-01', note: 'checked on adapter 0.2.2 with Demo CLI 2.1.0 (earlier 0.2.2-rc.5)' },",
      '};',
      '',
    ].join('\n'),
    'utf8',
  );
  syncDriverVersions(
    tmp,
    [
      { file: 'packages/drivers/multi/index.mjs', name: '@demo/adapter', version: '0.2.2', latest: '0.2.3' },
      { file: 'packages/drivers/multi/index.mjs', name: '@demo/cli', version: '2.1.0', latest: '2.2.0' },
    ],
    { dryRun: false, date: '2026-12-08' },
  );
  const multiAfter = readFileSync(multiDrvFile, 'utf8');
  check(
    'syncDriverVersions anchors replacements by package name, updates dual-version note, and does not corrupt prerelease versions',
    multiAfter.includes("{ name: ADAPTER, version: '0.2.3' }") &&
      multiAfter.includes("{ name: CLI, version: '2.2.0' }") &&
      multiAfter.includes('on adapter 0.2.3 with Demo CLI 2.2.0 (earlier 0.2.2-rc.5)'),
    multiAfter,
  );

  // Batch 3 #8 & #9: release.mjs forbids --tag without --commit on pending version bumps; CI/publish run release:build + verify-bundle
  const relSrc = readFileSync(join(REPO_ROOT, 'scripts', 'release.mjs'), 'utf8');
  const ciSrc = readFileSync(join(REPO_ROOT, '.github', 'workflows', 'ci.yml'), 'utf8');
  const pubSrc = readFileSync(join(REPO_ROOT, '.github', 'workflows', 'publish.yml'), 'utf8');
  check(
    'release.mjs guards --tag without --commit and HEAD version match; ci.yml runs tri-platform matrix and verifies standalone release bundle',
    relSrc.includes('if (wantTag && !wantCommit && !dryRun)') &&
      relSrc.includes("gitText(root, ['show', 'HEAD:package.json']") &&
      ciSrc.includes('ubuntu-latest') &&
      ciSrc.includes('macos-latest') &&
      ciSrc.includes('windows-latest') &&
      ciSrc.includes('npm run release:build') &&
      ciSrc.includes('verify-bundle') &&
      pubSrc.includes('verify-bundle'),
    'missing release/CI guards',
  );
} finally {
  rmSync(tmp, { recursive: true, force: true });
}

console.log(process.exitCode ? '\n=> ✗ RELEASE SCRIPT FAILED' : '\n=> ✓ RELEASE SCRIPT OK');
process.exit(process.exitCode ?? 0);
