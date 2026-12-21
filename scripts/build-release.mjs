import { chmodSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CLI_SPECS, SHOWCASE_ORDER } from '../packages/catalog/index.mjs';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const OUT = join(ROOT, 'dist-pkg');
const REPO_SLUG = 'leaveWhite9088/harness-bus';
const REPO_BRANCH = 'main';
const RAW_BASE = `https://raw.githubusercontent.com/${REPO_SLUG}/${REPO_BRANCH}`;
const BLOB_BASE = `https://github.com/${REPO_SLUG}/blob/${REPO_BRANCH}`;

const rootPkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
if (!rootPkg.version) {
  throw new Error('Root package.json is missing "version"');
}
const version = rootPkg.version;

const webDist = join(ROOT, 'packages', 'web', 'dist');
if (!existsSync(join(webDist, 'index.html'))) {
  throw new Error('packages/web/dist is missing — run "npm run build -w @harness-bus/web" first');
}

rmSync(OUT, { recursive: true, force: true });
mkdirSync(join(OUT, 'bin'), { recursive: true });
mkdirSync(join(OUT, 'packages'), { recursive: true });

const SKIP = new Set(['node_modules', 'test', 'data', '.DS_Store', '.gitignore']);
const SKIP_REL = new Set([
  'packages/agentd/scripts/run-isolated.mjs',
  'packages/agentd/scripts/run-unit.mjs',
]);
const filterCopy = (src) => {
  if (SKIP.has(basename(src))) return false;
  const rel = relative(ROOT, src).replace(/\\/g, '/');
  return !SKIP_REL.has(rel);
};
const BUNDLED_PKGS = ['catalog', 'drivers', 'preflight', 'agentd', 'backend'];
for (const pkg of BUNDLED_PKGS) {
  cpSync(join(ROOT, 'packages', pkg), join(OUT, 'packages', pkg), { recursive: true, filter: filterCopy });
}
cpSync(webDist, join(OUT, 'packages', 'web', 'dist'), { recursive: true, filter: filterCopy });

for (const doc of ['SETUP_FOR_AI.md', 'LICENSE']) {
  const src = join(ROOT, doc);
  if (existsSync(src)) cpSync(src, join(OUT, doc));
}

// Rewrite relative asset images & repo doc links in published markdown docs so npmjs.com renders images and links cleanly.
for (const doc of ['README.md']) {
  const docSrc = join(ROOT, doc);
  if (!existsSync(docSrc)) continue;
  const rewritten = readFileSync(docSrc, 'utf8')
    .replace(/(src|srcset)="(assets\/[^"]+)"/g, `$1="${RAW_BASE}/$2"`)
    .replace(/href="(assets\/[^"]+)"/g, `href="${BLOB_BASE}/$1"`)
    .replace(/!\[([^\]]*)\]\((assets\/[^)]+)\)/g, `![$1](${RAW_BASE}/$2)`)
    .replace(/(?<!!)\[([^\]]+)\]\((assets\/[^)]+)\)/g, `[$1](${BLOB_BASE}/$2)`)
    .replace(/\]\(((?:README(?:\.en)?|SETUP_FOR_AI|AGENTS)\.md|\.github\/(?:CONTRIBUTING|SECURITY|CODE_OF_CONDUCT)\.md|reports\/report\.md)\)/g, `](${BLOB_BASE}/$1)`)
    .replace(/href="((?:README(?:\.en)?|SETUP_FOR_AI|AGENTS)\.md|\.github\/(?:CONTRIBUTING|SECURITY|CODE_OF_CONDUCT)\.md|reports\/report\.md)"/g, `href="${BLOB_BASE}/$1"`);
  writeFileSync(join(OUT, doc), rewritten, 'utf8');
}

// Rewrite internal workspace specifiers (@harness-bus/*) to relative ESM paths for standalone zero-dependency npm install.
const TARGETS = {
  '@harness-bus/catalog': join(OUT, 'packages', 'catalog', 'index.mjs'),
  '@harness-bus/preflight': join(OUT, 'packages', 'preflight', 'src', 'index.mjs'),
  '@harness-bus/drivers': join(OUT, 'packages', 'drivers', 'index.mjs'),
  '@harness-bus/agentd/client': join(OUT, 'packages', 'agentd', 'client', 'index.mjs'),
};

function walkMjs(dir, acc = []) {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walkMjs(p, acc);
    else if (name.endsWith('.mjs')) acc.push(p);
  }
  return acc;
}

let rewrittenCount = 0;
for (const file of walkMjs(join(OUT, 'packages'))) {
  let code = readFileSync(file, 'utf8');
  let changed = false;
  for (const [spec, target] of Object.entries(TARGETS)) {
    if (!code.includes(spec)) continue;
    let rel = relative(dirname(file), target).replace(/\\/g, '/');
    if (!rel.startsWith('.')) rel = `./${rel}`;
    code = code.replaceAll(`'${spec}'`, `'${rel}'`).replaceAll(`"${spec}"`, `"${rel}"`);
    changed = true;
    rewrittenCount += 1;
  }
  if (changed) writeFileSync(file, code, 'utf8');
  if (/\b(?:from|import)\s*\(?\s*['"]@harness-bus\//.test(code)) {
    throw new Error(`Unresolved workspace import remaining in ${relative(OUT, file)}`);
  }
}

for (const pkg of BUNDLED_PKGS) {
  const pkgPath = join(OUT, 'packages', pkg, 'package.json');
  if (!existsSync(pkgPath)) continue;
  const sub = JSON.parse(readFileSync(pkgPath, 'utf8'));
  sub.version = version;
  if (sub.dependencies && typeof sub.dependencies === 'object') {
    for (const dep of Object.keys(sub.dependencies)) {
      if (dep.startsWith('@harness-bus/')) delete sub.dependencies[dep];
    }
    if (Object.keys(sub.dependencies).length === 0) delete sub.dependencies;
  }
  writeFileSync(pkgPath, `${JSON.stringify(sub, null, 2)}\n`, 'utf8');
}

const binEntry = join(OUT, 'bin', 'hbus.mjs');
writeFileSync(
  binEntry,
  [
    '#!/usr/bin/env node',
    "const [maj, min] = String(process.versions.node || '0.0').split('.').map(Number);",
    'if (maj < 22 || (maj === 22 && min < 12)) {',
    '  process.stderr.write(`Harness Bus 需要 Node.js 22.12+，当前为 v${process.versions.node}。请升级 Node.js 后重试。\\n`);',
    '  process.exit(1);',
    '}',
    "import('../packages/agentd/cli/hbus.mjs').catch((err) => {",
    '  process.stderr.write(`${err?.stack || err?.message || err}\\n`);',
    '  process.exit(1);',
    '});',
    '',
  ].join('\n'),
  { encoding: 'utf8', mode: 0o755 },
);
if (process.platform !== 'win32') {
  try {
    chmodSync(binEntry, 0o755);
  } catch {
  }
}

const specByType = new Map(CLI_SPECS.map((c) => [c.type, c]));
const cliNamesList = SHOWCASE_ORDER.map((t) => specByType.get(t)).filter(Boolean).map((c) => c.badgeLabel || c.label).join(', ');
const cliKeywords = [...new Set(SHOWCASE_ORDER.map((t) => specByType.get(t)).filter(Boolean).map((c) => (c.badgeLabel || c.label).toLowerCase().replace(/\s+/g, '-')))];

const releasePkg = {
  name: '@leavewhite9088/harness-bus',
  version,
  description: `Stay in your favorite AI coding CLI and summon other local native CLIs (${cliNamesList}) for debugging, parallel review, or persistent topic threads — zero wrappers, zero window-switching.`,
  type: 'module',
  author: 'leaveWhite9088',
  license: 'MIT',
  homepage: `https://github.com/${REPO_SLUG}#readme`,
  repository: {
    type: 'git',
    url: `git+https://github.com/${REPO_SLUG}.git`,
  },
  bugs: {
    url: `https://github.com/${REPO_SLUG}/issues`,
  },
  engines: { node: '>=22.12.0' },
  publishConfig: {
    registry: 'https://registry.npmjs.org',
    access: 'public',
  },
  bin: {
    hbus: 'bin/hbus.mjs',
    'harness-bus': 'bin/hbus.mjs',
  },
  keywords: [
    'harness-bus',
    'hbus',
    ...cliKeywords,
    'multi-agent',
    'coding-agent',
    'ai-coding',
    'cli',
    'acp',
  ],
  files: ['bin', 'packages', 'README.md', 'SETUP_FOR_AI.md', 'LICENSE'],
};

writeFileSync(join(OUT, 'package.json'), `${JSON.stringify(releasePkg, null, 2)}\n`, 'utf8');
console.log(`Built standalone release package harness-bus@${version} in ${relative(ROOT, OUT)} (${rewrittenCount} internal imports resolved).`);
