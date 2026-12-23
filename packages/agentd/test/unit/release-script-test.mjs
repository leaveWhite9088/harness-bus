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
  collectCompanionPackages,
  collectDriverPackages,
  findStaleVerifications,
  loadCliCatalog,
  renderCliMatrixMarkdown,
  renderCliNotesSummary,
  syncDriverDocs,
  syncDriverVersions,
} from '../../../../scripts/release-drivers.mjs';
import { checkCatalogDerived, renderBadgeSvg, syncCatalogDerived } from '../../../../scripts/catalog-sync.mjs';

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
    'verifyReleaseBundle fails when skill references/playbooks.md or SETUP_FOR_AI.md is missing',
    !missingPlaybooksBundle.ok &&
      missingPlaybooksBundle.errors.some((e) => e.includes('playbooks.md')) &&
      missingPlaybooksBundle.errors.some((e) => e.includes('SETUP_FOR_AI.md')),
    JSON.stringify(missingPlaybooksBundle.errors),
  );
  writeFileSync(join(tmp, 'dist-pkg', 'packages', 'agentd', 'cli', 'skill', 'references', 'playbooks.md'), '# playbooks\n', 'utf8');
  writeFileSync(join(tmp, 'dist-pkg', 'SETUP_FOR_AI.md'), '# Setup for AI\n', 'utf8');

  const runtimeBundle = verifyReleaseBundle(tmp, '0.2.2', { requireRuntime: true });
  check('release bundles must include the OmicOS ACP adapter', runtimeBundle.errors.some((e) => e.includes('packages/drivers/omicos/acp-adapter.mjs')));
  const okBundle = verifyReleaseBundle(tmp, '0.2.2');
  const wrongVerBundle = verifyReleaseBundle(tmp, '0.2.3');
  check('verifyReleaseBundle passes on complete bundle and rejects mismatched version', okBundle.ok && !wrongVerBundle.ok);

  // Batch 3 #8: driver CLI version discovery, freshness check, and update sync on packages/catalog/clis.json
  const liveDrivers = collectDriverPackages(REPO_ROOT);
  check(
    'collectDriverPackages reads packages/catalog/clis.json and finds all 12 npm packages and 3 standalone binaries in live repo',
    liveDrivers.every((d) => d.file === 'packages/catalog/clis.json') &&
      liveDrivers.filter((d) => d.kind === 'npm').length === 12 &&
      liveDrivers.filter((d) => d.kind === 'binary').length === 3,
    JSON.stringify(liveDrivers),
  );
  const catTmp = mkdtempSync(join(tmpdir(), 'hbus-cat-sync-'));
  try {
    mkdirSync(join(catTmp, 'packages', 'catalog'), { recursive: true });
    const catFile = join(catTmp, 'packages', 'catalog', 'clis.json');
    writeFileSync(
      catFile,
      JSON.stringify(
        {
          clis: [
            {
              type: 'demo',
              packages: [{ name: '@demo/cli', version: '1.0.0' }],
              verified: { on: '2026-11-01', note: 'checked on 1.0.0' },
            },
            {
              type: 'multi',
              packages: [
                { name: '@demo/adapter', version: '0.2.2' },
                { name: '@demo/other', version: '2.1.0' },
              ],
              verified: { on: '2026-11-01', note: 'checked on adapter 0.2.2 with Demo CLI 2.1.0 (earlier 0.2.2-rc.5)' },
            },
          ],
        },
        null,
        2,
      ) + '\n',
      'utf8',
    );
    const fetchedScoped = [];
    const scopedCheck = await checkDriverVersions(catTmp, {
      types: ['demo'],
      fetchLatest: async (name) => {
        fetchedScoped.push(name);
        return { '@demo/cli': '1.3.0', '@demo/adapter': '0.2.3', '@demo/other': '2.2.0' }[name];
      },
    });
    let unknownTypeErr = false;
    try {
      await checkDriverVersions(catTmp, { types: ['nonexistent'] });
    } catch (err) {
      unknownTypeErr = /unknown CLI type/.test(err.message);
    }
    check(
      'checkDriverVersions scopes registry lookups and outdated entries to --type and rejects unknown types',
      fetchedScoped.join() === '@demo/cli' &&
        scopedCheck.entries.length === 1 &&
        scopedCheck.entries[0].driver === 'demo' &&
        scopedCheck.outdated.length === 1 &&
        unknownTypeErr,
      JSON.stringify({ fetchedScoped, scopedCheck, unknownTypeErr }),
    );
    const catCheck = await checkDriverVersions(catTmp, {
      fetchLatest: async (name) => ({ '@demo/cli': '1.3.0', '@demo/adapter': '0.2.3', '@demo/other': '2.2.0' }[name]),
    });
    const catDry = syncDriverVersions(catTmp, catCheck.outdated, { dryRun: true });
    const catBeforeWrite = JSON.parse(readFileSync(catFile, 'utf8'));
    const catSync = syncDriverVersions(catTmp, catCheck.outdated, { dryRun: false });
    const catAfter = JSON.parse(readFileSync(catFile, 'utf8'));
    check(
      'checkDriverVersions and syncDriverVersions update packages/catalog/clis.json (single + dual packages) without faking verified.on/note',
      catCheck.outdated.length === 3 &&
        catDry.changedFiles.join() === 'packages/catalog/clis.json' &&
        catBeforeWrite.clis[0].packages[0].version === '1.0.0' &&
        catSync.changedFiles.join() === 'packages/catalog/clis.json' &&
        catAfter.clis[0].packages[0].version === '1.3.0' &&
        catAfter.clis[0].verified.on === '2026-11-01' &&
        catAfter.clis[0].verified.note === 'checked on 1.0.0' &&
        catAfter.clis[1].packages[0].version === '0.2.3' &&
        catAfter.clis[1].packages[1].version === '2.2.0' &&
        catAfter.clis[1].verified.note.includes('earlier 0.2.2-rc.5'),
      JSON.stringify(catAfter),
    );
  } finally {
    rmSync(catTmp, { recursive: true, force: true });
  }

  const draft = buildTagNotesTemplate('0.2.2', ['ci: add idempotent publish check', 'chore: add release helper'], {
    cliSummary: renderCliNotesSummary(loadCliCatalog(REPO_ROOT)),
  });
  check(
    'tag notes template matches Harness Bus annotated tag style and carries driver CLI version baseline',
    draft.includes('Harness Bus v0.2.2') &&
      draft.includes('- ci: add idempotent publish check') &&
      draft.includes('已验证 CLI 版本基线：') &&
      draft.includes('claude ') &&
      draft.includes('stepcode ') && !draft.includes('omicos'),
  );

  // Catalog-derived full artifact sync & drift gate (READMEs, badges, skill manuals, theme.css, companions, staleness)
  const liveDocs = checkDriverDocs(REPO_ROOT);
  check('live catalog-derived artifacts (SETUP_FOR_AI, READMEs, 30 badges, skill manuals, theme.css) match packages/catalog/clis.json', liveDocs.ok && liveDocs.checked && liveDocs.checkedTargets === 8, JSON.stringify(liveDocs.mismatches));
  const service = loadCliCatalog(REPO_ROOT).find((c) => c.type === 'omicos');
  const serviceBadge = readFileSync(join(REPO_ROOT, 'assets', 'badges', 'omicos-light.svg'), 'utf8');
  check(
    'a local service is listed without a package, version, verification claim or login command',
    service?.kind === 'service' && !liveDrivers.some((d) => d.driver === service.type) &&
      renderCliMatrixMarkdown([service]).includes('| `omicos` | OmicOS | - |') &&
      renderCliNotesSummary([service]) === '' && serviceBadge.includes('OmicOS read-only') &&
      !/verified|vnull|vundefined/.test(serviceBadge),
  );

  const liveCompanions = collectCompanionPackages(REPO_ROOT);
  check('collectCompanionPackages surfaces codex companion @openai/codex', liveCompanions.some((c) => c.driver === 'codex' && c.name === '@openai/codex'), JSON.stringify(liveCompanions));

  // Synthetic staleness boundary test (fixed dates -> zero time-bomb)
  const staleTmp = mkdtempSync(join(tmpdir(), 'hbus-stale-'));
  try {
    mkdirSync(join(staleTmp, 'packages', 'catalog'), { recursive: true });
    writeFileSync(
      join(staleTmp, 'packages', 'catalog', 'clis.json'),
      JSON.stringify({
        clis: [
          { type: 'exact30', verified: { on: '2026-11-10', note: 'exact boundary' } },
          { type: 'stale31', verified: { on: '2026-11-09', note: '1 day over' } },
          { type: 'missing-date', verified: {} },
          { type: 'bad-date', verified: { on: 'not-a-date' } },
        ],
      }),
      'utf8',
    );
    const staleRes = findStaleVerifications(staleTmp, { now: new Date('2026-12-10T00:00:00Z'), maxAgeDays: 30 });
    check(
      'findStaleVerifications flags entries >30d old while treating exact 30d and missing/invalid dates cleanly',
      staleRes.length === 1 && staleRes[0].driver === 'stale31' && staleRes[0].ageDays === 31,
      JSON.stringify(staleRes),
    );
  } finally {
    rmSync(staleTmp, { recursive: true, force: true });
  }

  const badgeSample = readFileSync(join(REPO_ROOT, 'assets', 'badges', 'mcode-light.svg'), 'utf8');
  const wideBadge = renderBadgeSvg(badgeSample, { type: 'mcode', label: 'MiniMax Code', packages: [{ name: '@minimax-ai/code', version: '10.12.345' }], binaries: [] });
  check(
    'renderBadgeSvg dynamically widens badge when version string grows while preserving original brand SVG glyph',
    wideBadge.includes('width="198"') &&
      wideBadge.includes('viewBox="0 0 198 31"') &&
      wideBadge.includes('aria-label="MiniMax Code v10.12.345"') &&
      wideBadge.includes('>v10.12.345</text>') &&
      wideBadge.includes('mcode-light-lobe-icons-minimax-_R_0_'),
    wideBadge.slice(0, 260),
  );

  const docTmp = mkdtempSync(join(tmpdir(), 'hbus-drv-docs-'));
  try {
    mkdirSync(join(docTmp, 'packages', 'catalog'), { recursive: true });
    mkdirSync(join(docTmp, 'assets', 'badges'), { recursive: true });
    mkdirSync(join(docTmp, 'packages', 'agentd', 'cli', 'skill', 'references'), { recursive: true });
    mkdirSync(join(docTmp, 'packages', 'web', 'src'), { recursive: true });
    writeFileSync(
      join(docTmp, 'packages', 'catalog', 'clis.json'),
      JSON.stringify(
        {
          showcaseOrder: ['demo', 'binx'],
          routingOrder: ['demo'],
          skillTargetOrder: ['shared', 'demo', 'binx'],
          clis: [
            {
              type: 'demo',
              label: 'Demo CLI',
              packages: [{ name: '@demo/cli', version: '1.2.3' }],
              companionPackages: [
                { name: '@demo/companion-ok', purpose: 'official login' },
                { name: '@demo/companion-fail', purpose: 'optional tool' },
              ],
              binaries: [],
              auth: { login: 'demo login', deviceLogin: { args: ['login'] } },
              skill: { dir: { env: ['DEMO_HOME'], home: '.demo' } },
              provider: { protocol: 'openai', scope: 'process' },
              routing: { shortFamily: 'Demo', family: 'Demo 系列', note: '支持官方登录与 OpenAI 兼容渠道' },
              theme: { light: { bg: '#eeeeee', ink: '#111111' }, dark: { bg: '#222222', ink: '#dddddd' } },
              capabilities: { compact: '/compact', rules: 'arg' },
            },
            {
              type: 'binx',
              label: 'BinX',
              packages: [],
              binaries: [{ name: 'binx', version: '0.5.0' }],
              install: { note: '官方安装包（支持 BINX_BIN）', noteEn: 'Install standalone binx binary (`BINX_BIN`)' },
              auth: { login: 'binx auth' },
              skill: { dir: { env: [], home: '.binx' } },
              routing: { genericFallback: true },
              theme: { light: { bg: '#f0f0f0', ink: '#333333' }, dark: { bg: '#111111', ink: '#cccccc' } },
              capabilities: { compact: null, rules: 'prompt' },
            },
          ],
        },
        null,
        2,
      ) + '\n',
      'utf8',
    );
    writeFileSync(join(docTmp, 'package.json'), '{\n  "name": "demo",\n  "version": "1.0.0"\n}\n', 'utf8');
    writeFileSync(
      join(docTmp, 'SETUP_FOR_AI.md'),
      `# Setup\r\n\r\n<!-- BEGIN:CLI_SUMMARY_BULLETS -->\r\nstale summary\r\n<!-- END:CLI_SUMMARY_BULLETS -->\r\n\r\n## 2 款原生 CLI\r\n${CLI_MATRIX_BEGIN}\r\nstale table\r\n${CLI_MATRIX_END}\r\n`,
      'utf8',
    );
    writeFileSync(join(docTmp, 'README.md'), '<!-- BEGIN:CLI_BADGES -->\nstale\n<!-- END:CLI_BADGES -->\n<!-- BEGIN:CLI_MATRIX -->\nstale\n<!-- END:CLI_MATRIX -->\n', 'utf8');
    writeFileSync(join(docTmp, 'README.en.md'), '<!-- BEGIN:CLI_BADGES -->\nstale\n<!-- END:CLI_BADGES -->\n<!-- BEGIN:CLI_MATRIX -->\nstale\n<!-- END:CLI_MATRIX -->\n', 'utf8');
    const stubBadge = (id, label, ver) =>
      `<svg xmlns="http://www.w3.org/2000/svg" width="120" height="31" viewBox="0 0 120 31" role="img" aria-label="${label} ${ver}">\n  <title>${label} · verified ${ver}</title>\n  <rect x="0.5" y="0.5" width="119" height="29" rx="7.5"/>\n  <rect x="0" y="0" width="120" height="30" fill="#fffefb"/>\n  <rect x="65" y="0" width="55" height="30" fill="#eee"/>\n  <line x1="65" y1="0" x2="65" y2="30" stroke="#ddd" stroke-width="1"/>\n  <line x1="1" y1="1.2" x2="119" y2="1.2" stroke="#fff" stroke-width="1"/>\n  <svg x="8.5" y="7.25" width="15.5" height="15.5" viewBox="0 0 24 24"><circle cx="12" cy="12" r="9" data-brand="${id}"/></svg>\n  <text x="92.5" y="15.5" text-anchor="middle">${ver}</text>\n</svg>\n`;
    for (const [id, label, oldVer] of [['demo', 'Demo CLI', 'v1.0.0'], ['binx', 'BinX', 'v0.1.0']]) {
      writeFileSync(join(docTmp, 'assets', 'badges', `${id}-light.svg`), stubBadge(id, label, oldVer), 'utf8');
      writeFileSync(join(docTmp, 'assets', 'badges', `${id}-dark.svg`), stubBadge(id, label, oldVer), 'utf8');
    }
    writeFileSync(
      join(docTmp, 'packages', 'agentd', 'cli', 'skill', 'SKILL.md'),
      '---\ndescription: 调度 Harness（OLD）协同作业。\n---\n发送 `/compact` 压缩（BinX 自动压缩，不发 `/compact`）。\n<!-- BEGIN:SKILL_ORIGIN_RULE -->\nstale\n<!-- END:SKILL_ORIGIN_RULE -->\n<!-- BEGIN:SKILL_OPS_SUMMARY -->\nstale\n<!-- END:SKILL_OPS_SUMMARY -->\n',
      'utf8',
    );
    writeFileSync(
      join(docTmp, 'packages', 'agentd', 'cli', 'skill', 'references', 'routing.md'),
      '<!-- BEGIN:ROUTING_ORIGINS_TABLE -->\nstale\n<!-- END:ROUTING_ORIGINS_TABLE -->\n',
      'utf8',
    );
    writeFileSync(
      join(docTmp, 'packages', 'agentd', 'cli', 'skill', 'references', 'playbooks.md'),
      '全部 2 款工具；发 `/compact`（`binx` 依赖自动压缩）。\n<!-- BEGIN:PLAYBOOKS_PROVIDER_PROTOCOLS -->\nstale\n<!-- END:PLAYBOOKS_PROVIDER_PROTOCOLS -->\n<!-- BEGIN:PLAYBOOKS_DEVICE_LOGIN_SUPPORTED -->\nstale\n<!-- END:PLAYBOOKS_DEVICE_LOGIN_SUPPORTED -->\n<!-- BEGIN:PLAYBOOKS_DEVICE_LOGIN_UNSUPPORTED -->\nstale\n<!-- END:PLAYBOOKS_DEVICE_LOGIN_UNSUPPORTED -->\n',
      'utf8',
    );
    writeFileSync(
      join(docTmp, 'packages', 'web', 'src', 'theme.css'),
      '@layer components {\n  /* BEGIN:CLI_CHIP_THEMES */\n  stale\n  /* END:CLI_CHIP_THEMES */\n  /* BEGIN:CLI_CHIP_THEMES_DARK */\n  stale\n  /* END:CLI_CHIP_THEMES_DARK */\n}\n',
      'utf8',
    );

    const drifted = checkVersions(docTmp);
    const dryDoc = syncCatalogDerived(docTmp, { dryRun: true });
    const syncedDoc = syncDriverDocs(docTmp, { dryRun: false });
    const fixed = checkVersions(docTmp);
    const fixedDerived = checkCatalogDerived(docTmp);
    const updatedDocText = readFileSync(join(docTmp, 'SETUP_FOR_AI.md'), 'utf8');
    const updatedEnText = readFileSync(join(docTmp, 'README.en.md'), 'utf8');
    const updatedBadge = readFileSync(join(docTmp, 'assets', 'badges', 'demo-light.svg'), 'utf8');
    const updatedSkill = readFileSync(join(docTmp, 'packages', 'agentd', 'cli', 'skill', 'SKILL.md'), 'utf8');
    const updatedTheme = readFileSync(join(docTmp, 'packages', 'web', 'src', 'theme.css'), 'utf8');
    const renderedSample = renderCliMatrixMarkdown(loadCliCatalog(docTmp));
    check(
      'checkVersions detects drift across docs, badges, skill manuals, and theme.css without node_modules and sync repairs all cleanly',
      !drifted.ok &&
        drifted.mismatches.length >= 10 &&
        dryDoc.changedFiles.length === 11 &&
        syncedDoc.changedFiles.length === 11 &&
        fixed.ok &&
        fixedDerived.ok &&
        updatedDocText.includes('\r\n') &&
        updatedDocText.includes('**2 款原生编码工具**') &&
        updatedDocText.includes('`DEMO_HOME`') &&
        updatedDocText.includes('npm install -g @demo/cli@1.2.3') &&
        updatedEnText.includes('Install standalone binx binary') &&
        updatedBadge.includes('v1.2.3') &&
        updatedBadge.includes('data-brand="demo"') &&
        updatedSkill.includes('Harness（Demo CLI、BinX）协同作业') &&
        updatedSkill.includes('Demo → `demo`') &&
        updatedTheme.includes("  .cli-chip[data-cli='demo'] { background: #eeeeee; color: #111111; }") &&
        updatedTheme.includes('  /* END:CLI_CHIP_THEMES */') &&
        renderedSample.includes('| `demo` | Demo CLI | `1.2.3` |'),
      JSON.stringify({ drifted: drifted.mismatches.length, fixed: fixed.mismatches }),
    );

    // Companion check (both ok and non-blocking error) + --update --dry-run derived preview via nextCatalog
    const compReport = await checkDriverVersions(docTmp, {
      fetchLatest: async (name) => {
        if (name === '@demo/cli') return '1.4.0';
        if (name === '@demo/companion-ok') return '9.9.9';
        throw new Error('registry timeout');
      },
    });
    const dryBump = syncDriverVersions(docTmp, compReport.outdated, { dryRun: true });
    const dryDerivedPreview = syncDriverDocs(docTmp, { dryRun: true, rawCatalog: dryBump.nextCatalog });
    check(
      'checkDriverVersions handles companions (ok + non-blocking error) and --dry-run previews derived doc/badge edits via nextCatalog',
      compReport.companions.length === 2 &&
        compReport.companions[0].latest === '9.9.9' &&
        compReport.companions[1].error === 'registry timeout' &&
        dryBump.changedFiles.join() === 'packages/catalog/clis.json' &&
        dryDerivedPreview.changedFiles.includes('README.md') &&
        dryDerivedPreview.changedFiles.includes('assets/badges/demo-light.svg') &&
        readFileSync(join(docTmp, 'assets', 'badges', 'demo-light.svg'), 'utf8').includes('v1.2.3'),
      JSON.stringify({ companions: compReport.companions, dryDerivedPreview }),
    );

    // Failure modes: /compact line check, missing badge, missing marker throw
    writeFileSync(join(docTmp, 'packages', 'agentd', 'cli', 'skill', 'references', 'playbooks.md'), updatedSkill.replace('BinX 自动压缩，不发 `/compact`', '全部发送 `/compact`') + '\n<!-- BEGIN:PLAYBOOKS_PROVIDER_PROTOCOLS -->\n<!-- END:PLAYBOOKS_PROVIDER_PROTOCOLS -->\n<!-- BEGIN:PLAYBOOKS_DEVICE_LOGIN_SUPPORTED -->\n<!-- END:PLAYBOOKS_DEVICE_LOGIN_SUPPORTED -->\n<!-- BEGIN:PLAYBOOKS_DEVICE_LOGIN_UNSUPPORTED -->\n<!-- END:PLAYBOOKS_DEVICE_LOGIN_UNSUPPORTED -->\n全部 2 款工具', 'utf8');
    const compactMiss = checkCatalogDerived(docTmp);
    rmSync(join(docTmp, 'assets', 'badges', 'demo-dark.svg'));
    const missingBadgeRes = checkCatalogDerived(docTmp);
    writeFileSync(join(docTmp, 'README.md'), '# no markers\n', 'utf8');
    let syncThrew = false;
    try {
      syncCatalogDerived(docTmp);
    } catch {
      syncThrew = true;
    }
    check(
      'drift gates catch /compact omission, missing badge SVG, and throw on missing markers',
      compactMiss.mismatches.some((m) => m.location.includes('/compact exception')) &&
        missingBadgeRes.mismatches.some((m) => m.location === 'assets/badges/demo-dark.svg' && m.actual === 'missing file') &&
        syncThrew,
      JSON.stringify({ compact: compactMiss.mismatches.map((m) => m.location), missingBadge: missingBadgeRes.mismatches.map((m) => m.location), syncThrew }),
    );
  } finally {
    rmSync(docTmp, { recursive: true, force: true });
  }

  // Batch 3 #8 & #9: release.mjs forbids --tag without --commit on pending version bumps; CI/publish run release:build + verify-bundle
  const relSrc = readFileSync(join(REPO_ROOT, 'scripts', 'release.mjs'), 'utf8');
  const ciSrc = readFileSync(join(REPO_ROOT, '.github', 'workflows', 'ci.yml'), 'utf8');
  const pubSrc = readFileSync(join(REPO_ROOT, '.github', 'workflows', 'publish.yml'), 'utf8');
  check(
    'release.mjs guards --tag without --commit and HEAD version match; ci.yml runs tri-platform matrix; publish.yml is release-driven with draft/prerelease filter, workflow_dispatch, verify-bundle, and sequential ecosystem integration publishing',
    relSrc.includes('if (wantTag && !wantCommit && !dryRun)') &&
      relSrc.includes("gitText(root, ['show', 'HEAD:package.json']") &&
      ciSrc.includes('ubuntu-latest') &&
      ciSrc.includes('macos-26-intel') &&
      ciSrc.includes('macos-latest') &&
      ciSrc.includes('windows-latest') &&
      ciSrc.includes('npm run release:build') &&
      ciSrc.includes('verify-bundle') &&
      pubSrc.includes('release:') &&
      pubSrc.includes('types: [published]') &&
      !pubSrc.includes('push:\n    tags:') &&
      pubSrc.includes('!github.event.release.draft') &&
      pubSrc.includes('!github.event.release.prerelease') &&
      pubSrc.includes('workflow_dispatch:') &&
      pubSrc.includes('verify-bundle') &&
      pubSrc.includes('publish-integrations:') &&
      pubSrc.includes('@leavewhite9088/dsh-plugin-harness-bus'),
    'missing release/CI guards',
  );
} finally {
  rmSync(tmp, { recursive: true, force: true });
}

console.log(process.exitCode ? '\n=> ✗ RELEASE SCRIPT FAILED' : '\n=> ✓ RELEASE SCRIPT OK');
process.exit(process.exitCode ?? 0);
