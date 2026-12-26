import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isMainScript } from './catalog-sync.mjs';

export const DEFAULT_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const MAIN_PACKAGE = '@leavewhite9088/harness-bus';
const SKILL_NAME = 'harness-bus';
const HOST_SELF_CHECK_MARKER = '<!-- HOST_SELF_CHECK -->';
const NEUTRAL_SELF_CHECK =
  '> **主控自检提醒** 开展关键论证、方案拍板或异构复核前，请按当前实际运行的模型查阅 `references/routing.md` 第三、四节校准判断，把已经核实的事实和尚未验证的推断分开说明。';
const CUSTOM_REF_ORIGINAL =
  '  - `references/custom.md`：**用户个人偏好与覆盖规则（最高优先级，冲突时覆盖官方默认；初始化与升级永不覆盖）**。';
const CUSTOM_REF_INTEGRATION =
  '  - 用户个人偏好覆盖（可选）：本适配包随包附带 `references/routing.md` 与 `references/playbooks.md`，不预置空白模板；若本机已运行 `hbus init`，用户技能目录中自行维护的 `references/custom.md` 仍享有最高优先级。';

const FORBIDDEN_LIFECYCLE_SCRIPTS = new Set(['preinstall', 'install', 'postinstall', 'prepare']);
const NO_SKILL_INTEGRATIONS = new Set(['dsh', 'vscode']);
const ZERO_DEP_INTEGRATIONS = new Set(['vscode']);
const PI_HOST_PACKAGES = new Set([
  '@earendil-works/pi-ai',
  '@earendil-works/pi-agent-core',
  '@earendil-works/pi-coding-agent',
  '@earendil-works/pi-tui',
  '@mariozechner/pi-ai',
  '@mariozechner/pi-agent-core',
  '@mariozechner/pi-coding-agent',
  '@mariozechner/pi-tui',
  '@sinclair/typebox',
  'typebox',
]);

const normEol = (s) => String(s ?? '').replace(/^\uFEFF/u, '').replace(/\r\n/gu, '\n');

function stripSyncMarkers(text) {
  return normEol(text)
    .replace(/^<!--\s*(?:BEGIN|END):[A-Z0-9_]+\s*-->\n?/gmu, '')
    .replace(/\n{3,}/gu, '\n\n')
    .trimEnd()
    .concat('\n');
}

function renderIntegrationSkill(rawSkill) {
  let text = normEol(rawSkill).replace(HOST_SELF_CHECK_MARKER, NEUTRAL_SELF_CHECK);
  if (text.includes(CUSTOM_REF_ORIGINAL)) {
    text = text.replace(CUSTOM_REF_ORIGINAL, CUSTOM_REF_INTEGRATION);
  }
  return stripSyncMarkers(text);
}

export function listIntegrationDirs(root = DEFAULT_ROOT) {
  const dir = join(root, 'integrations');
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((name) => {
      const full = join(dir, name);
      return statSync(full).isDirectory() && existsSync(join(full, 'package.json'));
    })
    .sort();
}

function readSourceFiles(root) {
  const skillRoot = join(root, 'packages', 'agentd', 'cli', 'skill');
  const skillPath = join(skillRoot, 'SKILL.md');
  const routingPath = join(skillRoot, 'references', 'routing.md');
  const playbooksPath = join(skillRoot, 'references', 'playbooks.md');
  const licensePath = join(root, 'LICENSE');
  if (!existsSync(skillPath) || !existsSync(routingPath) || !existsSync(playbooksPath) || !existsSync(licensePath)) {
    return null;
  }
  return {
    skill: renderIntegrationSkill(readFileSync(skillPath, 'utf8')),
    routing: stripSyncMarkers(readFileSync(routingPath, 'utf8')),
    playbooks: stripSyncMarkers(readFileSync(playbooksPath, 'utf8')),
    license: `${normEol(readFileSync(licensePath, 'utf8')).trimEnd()}\n`,
  };
}

function checkPackageContract(root, id, mismatches) {
  const pkgRel = `integrations/${id}/package.json`;
  const pkgPath = join(root, pkgRel);
  const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));

  const scripts = pkg.scripts && typeof pkg.scripts === 'object' ? Object.keys(pkg.scripts) : [];
  for (const name of scripts) {
    if (FORBIDDEN_LIFECYCLE_SCRIPTS.has(name)) {
      mismatches.push({
        location: `${pkgRel} (scripts.${name})`,
        expected: 'no install/lifecycle scripts',
        actual: pkg.scripts[name],
      });
    }
  }

  const depNames = Object.keys(pkg.dependencies ?? {});
  if (ZERO_DEP_INTEGRATIONS.has(id)) {
    if (depNames.length !== 0) {
      mismatches.push({
        location: `${pkgRel} (dependencies)`,
        expected: 'zero runtime dependencies',
        actual: depNames.join(', '),
      });
    }
    const devDepNames = Object.keys(pkg.devDependencies ?? {});
    if (devDepNames.length !== 0) {
      mismatches.push({
        location: `${pkgRel} (devDependencies)`,
        expected: 'zero devDependencies',
        actual: devDepNames.join(', '),
      });
    }
  } else if (depNames.length !== 1 || depNames[0] !== MAIN_PACKAGE) {
    mismatches.push({
      location: `${pkgRel} (dependencies)`,
      expected: `only ${MAIN_PACKAGE}`,
      actual: depNames.join(', ') || '(empty)',
    });
  }

  if (id === 'pi') {
    if (!Array.isArray(pkg.keywords) || !pkg.keywords.includes('pi-package')) {
      mismatches.push({
        location: `${pkgRel} (keywords)`,
        expected: 'contains "pi-package"',
        actual: JSON.stringify(pkg.keywords ?? []),
      });
    }
    for (const dep of depNames) {
      if (PI_HOST_PACKAGES.has(dep)) {
        mismatches.push({
          location: `${pkgRel} (dependencies.${dep})`,
          expected: 'host-provided Pi package must not be in dependencies',
          actual: pkg.dependencies[dep],
        });
      }
    }
    if (!Array.isArray(pkg.pi?.extensions) || !pkg.pi.extensions.length || !Array.isArray(pkg.pi?.skills) || !pkg.pi.skills.length) {
      mismatches.push({
        location: `${pkgRel} (pi manifest)`,
        expected: 'pi.extensions and pi.skills arrays',
        actual: JSON.stringify(pkg.pi ?? null),
      });
    }
  }

  if (id === 'opencode') {
    if (!pkg.main || !pkg.exports?.['.']) {
      mismatches.push({
        location: `${pkgRel} (entry)`,
        expected: 'main and exports["."]',
        actual: JSON.stringify({ main: pkg.main ?? null, exports: pkg.exports ?? null }),
      });
    }
  }

  if (id === 'dsh') {
    if (pkg.dsh?.bundle?.patch !== './cordis.patch.yml') {
      mismatches.push({
        location: `${pkgRel} (dsh.bundle.patch)`,
        expected: './cordis.patch.yml',
        actual: JSON.stringify(pkg.dsh?.bundle?.patch ?? null),
      });
    }
    if (typeof pkg.engines?.dsh !== 'string' || !pkg.engines.dsh.includes('0.3.0')) {
      mismatches.push({
        location: `${pkgRel} (engines.dsh)`,
        expected: 'non-empty DSH range including 0.3.0 prerelease branch',
        actual: JSON.stringify(pkg.engines?.dsh ?? null),
      });
    }
    if (pkg.repository?.directory !== 'integrations/dsh') {
      mismatches.push({
        location: `${pkgRel} (repository.directory)`,
        expected: 'integrations/dsh',
        actual: JSON.stringify(pkg.repository?.directory ?? null),
      });
    }
    for (const rel of ['index.mjs', 'cordis.patch.yml', 'icon.svg', 'locale/en.json', 'locale/zh.json', 'screenshots.json']) {
      if (!existsSync(join(root, 'integrations', id, rel))) {
        mismatches.push({
          location: `integrations/${id}/${rel}`,
          expected: 'present in DSH integration package',
          actual: 'missing file',
        });
      }
    }
    const shotsPath = join(root, 'integrations', id, 'screenshots.json');
    if (existsSync(shotsPath)) {
      try {
        const shots = JSON.parse(readFileSync(shotsPath, 'utf8'));
        const ok = Array.isArray(shots) && shots.length >= 1 && shots.every((u) => typeof u === 'string' && /^https:\/\/raw\.githubusercontent\.com\/.+\.(?:png|jpg|jpeg|webp)$/iu.test(u));
        if (!ok) {
          mismatches.push({
            location: `integrations/${id}/screenshots.json`,
            expected: 'non-empty array of GitHub raw image URLs',
            actual: JSON.stringify(shots),
          });
        }
      } catch (err) {
        mismatches.push({
          location: `integrations/${id}/screenshots.json`,
          expected: 'valid JSON',
          actual: String(err?.message ?? err),
        });
      }
    }
  }

  if (id === 'vscode') {
    if (pkg.publisher !== 'leaveWhite9088') {
      mismatches.push({
        location: `${pkgRel} (publisher)`,
        expected: 'leaveWhite9088',
        actual: JSON.stringify(pkg.publisher ?? null),
      });
    }
    if (pkg.name !== 'harness-bus') {
      mismatches.push({
        location: `${pkgRel} (name)`,
        expected: 'harness-bus',
        actual: JSON.stringify(pkg.name ?? null),
      });
    }
    if (pkg.private !== true) {
      mismatches.push({
        location: `${pkgRel} (private)`,
        expected: 'true (never publish VS Code extension to npm)',
        actual: JSON.stringify(pkg.private ?? null),
      });
    }
    if (typeof pkg.engines?.vscode !== 'string' || !pkg.engines.vscode.trim()) {
      mismatches.push({
        location: `${pkgRel} (engines.vscode)`,
        expected: 'non-empty VS Code engine range',
        actual: JSON.stringify(pkg.engines?.vscode ?? null),
      });
    }
    if (pkg.main !== './extension.js') {
      mismatches.push({
        location: `${pkgRel} (main)`,
        expected: './extension.js',
        actual: JSON.stringify(pkg.main ?? null),
      });
    }
    if (pkg.icon !== 'icon.png') {
      mismatches.push({
        location: `${pkgRel} (icon)`,
        expected: 'icon.png',
        actual: JSON.stringify(pkg.icon ?? null),
      });
    }
    if (pkg.repository?.directory !== 'integrations/vscode') {
      mismatches.push({
        location: `${pkgRel} (repository.directory)`,
        expected: 'integrations/vscode',
        actual: JSON.stringify(pkg.repository?.directory ?? null),
      });
    }
    for (const rel of ['extension.js', 'runtime.js', 'icon.png', '.vscodeignore', 'README.md', 'CHANGELOG.md']) {
      if (!existsSync(join(root, 'integrations', id, rel))) {
        mismatches.push({
          location: `integrations/${id}/${rel}`,
          expected: 'present in VS Code extension package',
          actual: 'missing file',
        });
      }
    }
  }
}

function planIntegrationSync(root = DEFAULT_ROOT) {
  const ids = listIntegrationDirs(root);
  if (ids.length === 0) return { checked: false, ids: [], plans: [], staleFiles: [], mismatches: [] };

  const sources = readSourceFiles(root);
  if (!sources) return { checked: false, ids, plans: [], staleFiles: [], mismatches: [] };

  const plans = [];
  const staleFiles = [];
  const mismatches = [];

  for (const id of ids) {
    checkPackageContract(root, id, mismatches);
    const base = join(root, 'integrations', id);
    const expected = [{ rel: `integrations/${id}/LICENSE`, abs: join(base, 'LICENSE'), next: sources.license }];
    if (!NO_SKILL_INTEGRATIONS.has(id)) {
      expected.push(
        { rel: `integrations/${id}/skills/${SKILL_NAME}/SKILL.md`, abs: join(base, 'skills', SKILL_NAME, 'SKILL.md'), next: sources.skill },
        {
          rel: `integrations/${id}/skills/${SKILL_NAME}/references/routing.md`,
          abs: join(base, 'skills', SKILL_NAME, 'references', 'routing.md'),
          next: sources.routing,
        },
        {
          rel: `integrations/${id}/skills/${SKILL_NAME}/references/playbooks.md`,
          abs: join(base, 'skills', SKILL_NAME, 'references', 'playbooks.md'),
          next: sources.playbooks,
        },
      );
    }
    for (const item of expected) {
      const prev = existsSync(item.abs) ? readFileSync(item.abs, 'utf8') : null;
      plans.push({ ...item, prev });
      if (prev === null) {
        mismatches.push({ location: item.rel, expected: 'synced from packages/agentd/cli/skill', actual: 'missing file (run: npm run integrations:sync)' });
      } else if (normEol(prev) !== normEol(item.next)) {
        mismatches.push({ location: item.rel, expected: 'synced from packages/agentd/cli/skill', actual: 'out of date (run: npm run integrations:sync)' });
      }
    }

    const refsDir = join(base, 'skills', SKILL_NAME, 'references');
    if (existsSync(refsDir)) {
      const allowed = new Set(['routing.md', 'playbooks.md']);
      for (const entry of readdirSync(refsDir)) {
        if (!allowed.has(entry)) {
          const abs = join(refsDir, entry);
          const relPath = relative(root, abs).replace(/\\/g, '/');
          staleFiles.push({ rel: relPath, abs });
          mismatches.push({ location: relPath, expected: 'not present in integration package', actual: 'unexpected extra reference file' });
        }
      }
    }
  }

  return { checked: true, ids, plans, staleFiles, mismatches };
}

export function checkIntegrations(root = DEFAULT_ROOT) {
  const plan = planIntegrationSync(root);
  return { ok: plan.mismatches.length === 0, checked: plan.checked, ids: plan.ids, mismatches: plan.mismatches };
}

export function syncIntegrations(root = DEFAULT_ROOT, { dryRun = false } = {}) {
  const plan = planIntegrationSync(root);
  if (!plan.checked) return { changedFiles: [], removedFiles: [], dryRun, skipped: true };

  const changedFiles = [];
  const removedFiles = [];

  for (const item of plan.plans) {
    if (item.prev !== null && normEol(item.prev) === normEol(item.next)) continue;
    changedFiles.push(item.rel);
    if (!dryRun) {
      mkdirSync(dirname(item.abs), { recursive: true });
      writeFileSync(item.abs, item.next, 'utf8');
    }
  }
  for (const stale of plan.staleFiles) {
    removedFiles.push(stale.rel);
    if (!dryRun) rmSync(stale.abs, { recursive: true, force: true });
  }

  return { changedFiles, removedFiles, dryRun, skipped: false };
}

if (isMainScript(import.meta.url)) {
  const argv = process.argv.slice(2);
  if (argv.includes('-h') || argv.includes('--help')) {
    console.log(`Harness Bus Integration Package Sync

Usage:
  node scripts/sync-integrations.mjs [--check] [--dry-run]
      Synchronize (or verify with --check) skills and LICENSE under integrations/*
      from packages/agentd/cli/skill/ and root LICENSE, and validate package contracts.
`);
    process.exit(0);
  }
  const checkOnly = argv.includes('--check');
  const dryRun = argv.includes('--dry-run');
  if (checkOnly) {
    const res = checkIntegrations(DEFAULT_ROOT);
    if (res.ok) {
      console.log(`✓ All integration packages (${res.ids.join(', ')}) are synchronized and valid.`);
    } else {
      console.error('✗ Integration package drift or contract error detected:');
      for (const m of res.mismatches) {
        console.error(`  - ${m.location}: expected ${m.expected}, got ${m.actual}`);
      }
    }
    process.exit(res.ok ? 0 : 1);
  }
  const res = syncIntegrations(DEFAULT_ROOT, { dryRun });
  const total = res.changedFiles.length + res.removedFiles.length;
  if (total) {
    console.log(`${dryRun ? '[dry-run] ' : ''}Synced integration packages (${total} change(s)):`);
    for (const f of res.changedFiles) console.log(`  - ${f}`);
    for (const f of res.removedFiles) console.log(`  - [removed] ${f}`);
  } else {
    console.log('✓ All integration packages are already up to date.');
  }
}
