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
  checkDriverVersions,
  collectDriverPackages,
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
  mkdirSync(join(tmp, 'dist-pkg', 'packages', 'agentd', 'cli', 'skill', 'references'), { recursive: true });
  mkdirSync(join(tmp, 'dist-pkg', 'packages', 'web', 'dist'), { recursive: true });
  writeFileSync(join(tmp, 'dist-pkg', 'package.json'), JSON.stringify({ name: PACKAGE_NAME, version: '0.2.2' }), 'utf8');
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
    'collectDriverPackages finds all 9 npm packages and 2 standalone binaries in live repo',
    liveDrivers.filter((d) => d.kind === 'npm').length === 9 && liveDrivers.filter((d) => d.kind === 'binary').length === 2,
    JSON.stringify(liveDrivers),
  );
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

  const draft = buildTagNotesTemplate('0.2.2', ['ci: add idempotent publish check', 'chore: add release helper']);
  check('tag notes template matches Harness Bus annotated tag style', draft.includes('Harness Bus v0.2.2') && draft.includes('- ci: add idempotent publish check'));
} finally {
  rmSync(tmp, { recursive: true, force: true });
}

console.log(process.exitCode ? '\n=> ✗ RELEASE SCRIPT FAILED' : '\n=> ✓ RELEASE SCRIPT OK');
process.exit(process.exitCode ?? 0);
