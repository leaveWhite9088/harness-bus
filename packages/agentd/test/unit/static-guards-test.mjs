import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CLI_SPECS, CLI_TYPES, DEFAULT_CLI_ORDER } from '@harness-bus/catalog';
import { driverTypes } from '@harness-bus/drivers';
import { checkCatalogDerived } from '../../../../scripts/catalog-sync.mjs';
import { skillTargets } from '../../cli/skill-install.mjs';
import { check } from '../lib/scheduler.mjs';
import { findGraphCycles, stripCssComments, stripJsComments, walkFiles } from '../lib/source-scan.mjs';

const AGENTD_ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
const MONO_ROOT = dirname(dirname(AGENTD_ROOT));
const rel = (f) => relative(MONO_ROOT, f).replace(/\\/g, '/');

// ============================================================================
// Centralized single-point allowlists (every exception requires a clear reason)
// ============================================================================

// Process-tree kill implementations themselves must call low-level process.kill / child.kill.
const RAW_KILL_ALLOWLIST = new Set([
  'packages/agentd/core/base/process.mjs',
  'packages/drivers/shared/process.mjs',
]);

// Only src/lib/api.ts may call raw fetch() in the web dashboard.
const WEB_FETCH_ALLOWLIST = new Set([
  'packages/web/src/lib/api.ts',
]);

// CSS theme single source of truth; all other web files must use semantic tokens.
const WEB_COLOR_ALLOWLIST = new Set([
  'packages/web/src/theme.css',
]);

// Public library/programmatic entry exports intentionally kept even if not imported by another repo file.
const DEAD_EXPORT_ALLOWLIST = new Set([
  // pi-adapter is launched as a standalone child process; layers-test mandates its barrel export surface.
  'packages/agentd/pi-adapter/acp-adapter.mjs#ACP_ADAPTER_PATH',
  'packages/agentd/pi-adapter/acp-adapter.mjs#startAcpAdapter',
]);

// ============================================================================
// Helpers
// ============================================================================

function extractSpecifiers(code) {
  const specs = [];
  for (const m of code.matchAll(/(?:^|\n)\s*(?:import|export)\s+(?:type\s+)?[^;'"]*?\bfrom\s*['"]([^'"]+)['"]/g)) specs.push(m[1]);
  for (const m of code.matchAll(/\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g)) specs.push(m[1]);
  for (const m of code.matchAll(/(?:^|\n)\s*import\s+['"]([^'"]+)['"]/g)) specs.push(m[1]);
  return [...new Set(specs)];
}

function resolveImportTarget(fromFile, spec, aliasRoot = null) {
  const base = spec.startsWith('.') ? resolve(dirname(fromFile), spec) : aliasRoot && spec.startsWith('@/') ? resolve(aliasRoot, spec.slice(2)) : null;
  if (!base) return null;
  const candidates = [
    base, `${base}.mjs`, `${base}.ts`, `${base}.tsx`, `${base}.js`,
    join(base, 'index.mjs'), join(base, 'index.ts'), join(base, 'index.tsx'),
    ...(base.endsWith('.js') ? [`${base.slice(0, -3)}.ts`, `${base.slice(0, -3)}.tsx`] : []),
  ];
  for (const c of candidates) if (existsSync(c) && statSync(c).isFile()) return rel(c);
  return null;
}

function findCycles(fileList, aliasRoot = null) {
  const fileSet = new Set(fileList.map(rel));
  const graph = new Map(
    fileList.map((f) => {
      const code = stripJsComments(readFileSync(f, 'utf8'));
      const edges = extractSpecifiers(code)
        .map((spec) => resolveImportTarget(f, spec, aliasRoot))
        .filter((t) => t && fileSet.has(t));
      return [rel(f), [...new Set(edges)]];
    }),
  );
  return findGraphCycles(graph);
}

console.log('\n=== static guards ===\n');

const catalogProdFiles = walkFiles(join(MONO_ROOT, 'packages', 'catalog'), /\.mjs$/).filter((f) => !rel(f).includes('/test/'));
const driverProdFiles = walkFiles(join(MONO_ROOT, 'packages', 'drivers'), /\.mjs$/).filter((f) => !rel(f).includes('/test/'));
const preflightProdFiles = ['src', 'bin'].flatMap((d) => walkFiles(join(MONO_ROOT, 'packages', 'preflight', d), /\.mjs$/));
const backendProdFiles = walkFiles(join(MONO_ROOT, 'packages', 'backend', 'src'), /\.mjs$/);
const webSrcRoot = join(MONO_ROOT, 'packages', 'web', 'src');
const webSrcTsFiles = walkFiles(webSrcRoot, /\.(?:ts|tsx)$/);
const agentdProdFiles = ['core', 'daemon', 'client', 'pi-adapter', 'cli'].flatMap((d) => walkFiles(join(AGENTD_ROOT, d), /\.mjs$/));

for (const [label, files, aliasRoot] of [
  ['packages/catalog', catalogProdFiles, null],
  ['packages/drivers', driverProdFiles, null],
  ['packages/preflight', preflightProdFiles, null],
  ['packages/backend', backendProdFiles, null],
  ['packages/web/src', webSrcTsFiles, webSrcRoot],
]) {
  const cycles = findCycles(files, aliasRoot);
  check(
    `${label} import graph has zero static cycles (break cycles by extracting shared helpers downward)`,
    cycles.length === 0,
    cycles.join('; '),
  );
}

// ============================================================================
// 2. Cross-package boundary guards (backend, preflight, drivers)
// ============================================================================
{
  const badBackend = [];
  for (const f of backendProdFiles) {
    const code = stripJsComments(readFileSync(f, 'utf8'));
    for (const spec of extractSpecifiers(code)) {
      const ok = spec.startsWith('node:') || spec.startsWith('./') || spec === '@harness-bus/agentd/client';
      if (!ok) badBackend.push(`${rel(f)} -> ${spec}`);
    }
  }
  check(
    'backend only imports node:*, ./, or @harness-bus/agentd/client (gateway must never import scheduling or driver internals)',
    badBackend.length === 0,
    badBackend.join('; '),
  );

  const badCatalog = [];
  for (const f of catalogProdFiles) {
    const code = stripJsComments(readFileSync(f, 'utf8'));
    for (const spec of extractSpecifiers(code)) {
      const ok = spec === 'node:path' || spec.startsWith('./');
      if (!ok) badCatalog.push(`${rel(f)} -> ${spec}`);
    }
  }
  check(
    'catalog (Layer 0) only imports node:path or ./ files (pure data, zero I/O or external deps)',
    catalogProdFiles.length > 0 && badCatalog.length === 0,
    badCatalog.join('; '),
  );

  const badPreflight = [];
  for (const f of preflightProdFiles) {
    const code = stripJsComments(readFileSync(f, 'utf8'));
    for (const spec of extractSpecifiers(code)) {
      const ok = spec.startsWith('node:') || spec.startsWith('.') || spec === '@harness-bus/drivers' || spec === '@harness-bus/catalog';
      if (!ok) badPreflight.push(`${rel(f)} -> ${spec}`);
    }
  }
  check(
    'preflight only imports node:*, relative files, @harness-bus/catalog, or @harness-bus/drivers',
    badPreflight.length === 0,
    badPreflight.join('; '),
  );

  const badDriverImports = [];
  const badDriverFsWrites = [];
  const FS_WRITE_IMPORT_RE =
    /\bimport\s*\{[^}]*\b(?:writeFileSync|writeFile|appendFileSync|appendFile|mkdirSync|mkdir|rmSync|rm|unlinkSync|unlink|renameSync|rename|copyFileSync|copyFile|chmodSync|chmod|createWriteStream)\b[^}]*\}\s*from\s*['"](?:node:)?fs(?:\/promises)?['"]/;
  const FS_WRITE_CALL_RE =
    /\b(?:writeFileSync|writeFile|appendFileSync|appendFile|mkdirSync|mkdir|rmSync|unlinkSync|unlink|renameSync|rename|copyFileSync|copyFile|chmodSync|chmod|createWriteStream)\s*\(|\bfs\.rm\s*\(/;
  for (const f of driverProdFiles) {
    const r = rel(f);
    const m = /^packages\/drivers\/([^/]+)\/(.+)$/.exec(r);
    if (!m || m[1] === 'shared' || m[1] === 'probes') continue;
    const cliDir = m[1];
    const code = stripJsComments(readFileSync(f, 'utf8'));
    for (const spec of extractSpecifiers(code)) {
      const ok = spec.startsWith('node:') || spec.startsWith('./') || spec === '../shared/index.mjs';
      if (!ok) badDriverImports.push(`${r} -> ${spec}`);
    }
    if (FS_WRITE_IMPORT_RE.test(code) || FS_WRITE_CALL_RE.test(code)) {
      badDriverFsWrites.push(`${r} (${cliDir})`);
    }
  }
  check(
    'driver CLI subdirs (static & dynamic imports) only reach node:*, ./, or ../shared/index.mjs',
    badDriverImports.length === 0,
    badDriverImports.join('; '),
  );
  check(
    'driver CLI subdirs never call filesystem write APIs directly (provider isolation must return declarative process-scope specs)',
    badDriverFsWrites.length === 0,
    badDriverFsWrites.join('; '),
  );
}

// ============================================================================
// 3. Process-tree kill guard (Iron Rule #6)
// ============================================================================
{
  const prodFiles = [...agentdProdFiles, ...driverProdFiles, ...preflightProdFiles, ...backendProdFiles];
  const rawKills = [];
  for (const f of prodFiles) {
    const r = rel(f);
    if (RAW_KILL_ALLOWLIST.has(r)) continue;
    const code = stripJsComments(readFileSync(f, 'utf8'));
    if (/(?:\?\.|\.)kill(?:\?\.)?\s*\(/.test(code)) rawKills.push(r);
  }
  check(
    'no raw .kill() in production code outside killTree/killProcessTree implementations (use killTree from core/base or killProcessTree from @harness-bus/drivers)',
    rawKills.length === 0,
    rawKills.join('; '),
  );
}

// ============================================================================
// 4. Core, daemon & preflight must not hardcode CLI names; catalog stays in sync with drivers
// ============================================================================
{
  const driverNameAlt = driverTypes.map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
  const hardcodedCliRe = new RegExp(`(?:===|!==|==|!=)\\s*['"](?:${driverNameAlt})['"]|['"](?:${driverNameAlt})['"]\\s*(?:===|!==|==|!=)`);
  const cliAgnosticFiles = [
    ...walkFiles(join(AGENTD_ROOT, 'core'), /\.mjs$/),
    ...walkFiles(join(AGENTD_ROOT, 'daemon'), /\.mjs$/),
    ...walkFiles(join(MONO_ROOT, 'packages', 'preflight', 'src'), /\.mjs$/),
  ];
  const cliHits = [];
  for (const f of cliAgnosticFiles) {
    const code = stripJsComments(readFileSync(f, 'utf8'));
    if (hardcodedCliRe.test(code)) cliHits.push(rel(f));
  }
  check(
    'agentd core, daemon, and preflight/src never branch on hardcoded CLI names (inspect driver capabilities/hooks or @harness-bus/catalog instead)',
    cliHits.length === 0,
    cliHits.join('; '),
  );

  const missingInDrivers = CLI_TYPES.filter((t) => !driverTypes.includes(t));
  const extraInDrivers = driverTypes.filter((t) => !CLI_TYPES.includes(t));
  check(
    '@harness-bus/catalog CLI_TYPES stays in exact 1:1 sync with @harness-bus/drivers driverTypes',
    missingInDrivers.length === 0 && extraInDrivers.length === 0 && CLI_TYPES.join() === driverTypes.join(),
    missingInDrivers.length || extraInDrivers.length ? JSON.stringify({ missingInDrivers, extraInDrivers }) : `${CLI_TYPES.join()} vs ${driverTypes.join()}`,
  );

  const missingFromOrder = driverTypes.filter((t) => !DEFAULT_CLI_ORDER.includes(t));
  const unknownInOrder = DEFAULT_CLI_ORDER.filter((t) => !driverTypes.includes(t));
  check(
    '@harness-bus/catalog DEFAULT_CLI_ORDER stays in exact sync with packages/drivers driverTypes',
    missingFromOrder.length === 0 && unknownInOrder.length === 0,
    missingFromOrder.length || unknownInOrder.length ? JSON.stringify({ missingFromOrder, unknownInOrder }) : '',
  );
}

// ============================================================================
// 5. Web frontend red lines: centralized theme.css colors & /api-only network
// ============================================================================
{
  const webStyleAndTsFiles = walkFiles(webSrcRoot, /\.(?:ts|tsx|css)$/);
  const RAW_HEX_RE = /(?<![A-Za-z0-9_-])#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})\b/g;
  const RAW_COLOR_FN_RE = /(?<![A-Za-z0-9_-])(?:rgba?|hsla?|oklch|oklab|lch|lab)\s*\(/g;
  const TW_PALETTE_RE =
    /(?:^|[\s"'`:])(?:bg|text|border|ring|fill|stroke|outline|decoration|accent|caret|divide|shadow|from|via|to)-(?:black|white|slate|gray|zinc|neutral|stone|red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose)(?:-\d{2,3})?(?:\/\d{1,3})?(?=[\s"'`]|$)/g;

  const colorViolations = [];
  for (const f of webStyleAndTsFiles) {
    const r = rel(f);
    if (WEB_COLOR_ALLOWLIST.has(r)) continue;
    const raw = readFileSync(f, 'utf8');
    const cleaned = r.endsWith('.css') ? stripCssComments(raw) : stripJsComments(raw);
    const lines = cleaned.split('\n');
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i];
      for (const re of [RAW_HEX_RE, RAW_COLOR_FN_RE, TW_PALETTE_RE]) {
        re.lastIndex = 0;
        const m = re.exec(line);
        if (m) colorViolations.push(`${r}:${i + 1} (${m[0].trim()})`);
      }
    }
  }
  check(
    'web components and CSS contain zero hardcoded colors or Tailwind fixed palette classes outside packages/web/src/theme.css (define semantic color tokens in theme.css instead)',
    colorViolations.length === 0,
    colorViolations.join('; '),
  );

  function extractApiPathLiterals(code) {
    const out = [];
    for (const m of code.matchAll(/(?<![.\w$])api\b/g)) {
      let i = m.index + m[0].length;
      while (i < code.length && /\s/.test(code[i])) i += 1;
      if (code[i] === '<') {
        let depth = 0;
        while (i < code.length) {
          if (code[i] === '<') depth += 1;
          else if (code[i] === '>' && code[i - 1] !== '=') {
            depth -= 1;
            if (depth === 0) {
              i += 1;
              break;
            }
          }
          i += 1;
        }
        while (i < code.length && /\s/.test(code[i])) i += 1;
      }
      if (code[i] !== '(') continue;
      const tail = code.slice(i + 1, i + 260);
      const argMatch = /^\s*['"][A-Z]+['"]\s*,\s*(?:'([^']*)'|"([^"]*)"|`([^`]*)`)/.exec(tail);
      if (argMatch) out.push(argMatch[1] ?? argMatch[2] ?? argMatch[3]);
    }
    return out;
  }

  const networkViolations = [];
  for (const f of webSrcTsFiles) {
    const r = rel(f);
    const code = stripJsComments(readFileSync(f, 'utf8'));
    if (!WEB_FETCH_ALLOWLIST.has(r) && /\bfetch\s*\(/.test(code)) {
      networkViolations.push(`${r}: direct fetch() (route API requests through src/lib/api.ts)`);
    }
    if (/\bnew\s+(?:WebSocket|XMLHttpRequest)\s*\(|\bnavigator\.sendBeacon\s*\(/.test(code)) {
      networkViolations.push(`${r}: forbidden raw network transport (use /api via src/lib/api.ts or EventSource('/api/events'))`);
    }
    for (const m of code.matchAll(/\bnew\s+EventSource\s*\(\s*(['"`])([^'"`]+)\1/g)) {
      if (!m[2].startsWith('/api/')) networkViolations.push(`${r}: EventSource('${m[2]}') must target /api/*`);
    }
    for (const p of extractApiPathLiterals(code)) {
      if (!p.startsWith('/api/') && !p.startsWith('${')) {
        networkViolations.push(`${r}: api() path '${p}' must start with /api/`);
      }
    }
  }
  check(
    'web frontend only communicates with /api through src/lib/api.ts or EventSource("/api/...")',
    networkViolations.length === 0,
    networkViolations.join('; '),
  );
}

// ============================================================================
// 6. Cross-file dead export guard ("零死代码")
// ============================================================================
{
  const exportableFiles = [
    ...catalogProdFiles,
    ...agentdProdFiles,
    ...driverProdFiles,
    ...preflightProdFiles,
    ...backendProdFiles,
    ...webSrcTsFiles,
  ];
  const allConsumerFiles = [
    ...exportableFiles,
    ...walkFiles(join(MONO_ROOT, 'scripts'), /\.mjs$/),
    ...walkFiles(join(AGENTD_ROOT, 'test'), /\.mjs$/),
    ...walkFiles(join(AGENTD_ROOT, 'scripts'), /\.mjs$/),
    ...walkFiles(join(MONO_ROOT, 'packages', 'catalog', 'test'), /\.mjs$/),
    ...walkFiles(join(MONO_ROOT, 'packages', 'drivers', 'test'), /\.mjs$/),
    ...walkFiles(join(MONO_ROOT, 'packages', 'preflight', 'test'), /\.mjs$/),
    ...walkFiles(join(MONO_ROOT, 'packages', 'backend', 'test'), /\.mjs$/),
    ...walkFiles(join(MONO_ROOT, 'packages', 'web', 'test'), /\.(?:ts|tsx)$/),
    join(MONO_ROOT, 'packages', 'web', 'vite.config.ts'),
  ].filter((f) => existsSync(f));

  // Build map of every named runtime export (excluding pure type/interface exports & default exports).
  const declaredExports = new Map(); // fileRel -> Set<name>
  const barrelFiles = new Set();

  function parseNamedExports(code) {
    const names = new Set();
    const reExportOnly = [];
    for (const m of code.matchAll(/(?:^|\n)\s*export\s+(?:async\s+)?(?:function|const|let|var|class)\s+([A-Za-z_$][\w$]*)/g)) {
      names.add(m[1]);
    }
    // Named export list without `from`: `export { a, b as c };`
    for (const m of code.matchAll(/(?:^|\n)\s*export\s*\{([^}]+)\}(?!\s*from\b)/g)) {
      for (const part of m[1].split(',')) {
        const cleaned = part.replace(/\btype\s+/, '').trim();
        if (!cleaned) continue;
        const asMatch = /^([A-Za-z_$][\w$]*)\s+as\s+([A-Za-z_$][\w$]*)$/.exec(cleaned);
        names.add(asMatch ? asMatch[2] : cleaned);
      }
    }
    // Re-export list: `export { a, b as c } from './x'`
    for (const m of code.matchAll(/(?:^|\n)\s*export\s*\{([^}]+)\}\s*from\s*['"][^'"]+['"]/g)) {
      for (const part of m[1].split(',')) {
        const cleaned = part.replace(/\btype\s+/, '').trim();
        if (!cleaned) continue;
        const asMatch = /^([A-Za-z_$][\w$]*)\s+as\s+([A-Za-z_$][\w$]*)$/.exec(cleaned);
        reExportOnly.push(asMatch ? asMatch[2] : cleaned);
      }
    }
    return { names, reExportOnly };
  }

  for (const f of exportableFiles) {
    const r = rel(f);
    const code = stripJsComments(readFileSync(f, 'utf8'));
    const { names, reExportOnly } = parseNamedExports(code);
    if (names.size === 0 && reExportOnly.length > 0) {
      barrelFiles.add(r);
    } else if (names.size > 0) {
      declaredExports.set(r, names);
    }
  }

  // Gather every identifier referenced in non-barrel consumer files (excluding the defining file itself
  // and stripping re-export statements so mixed barrels cannot keep dead exports artificially alive).
  const nonBarrelConsumers = allConsumerFiles.filter((f) => !barrelFiles.has(rel(f)));
  const consumerTokens = new Map(); // fileRel -> Set<word>
  for (const f of nonBarrelConsumers) {
    const r = rel(f);
    const code = stripJsComments(readFileSync(f, 'utf8')).replace(/(?:^|\n)\s*export\s*\{[^}]+\}\s*from\s*['"][^'"]+['"]\s*;?/g, '\n');
    const words = new Set();
    for (const m of code.matchAll(/\b[A-Za-z_$][\w$]*\b/g)) words.add(m[0]);
    consumerTokens.set(r, words);
  }

  const deadExports = [];
  for (const [fileRel, names] of declaredExports) {
    for (const name of names) {
      const id = `${fileRel}#${name}`;
      if (DEAD_EXPORT_ALLOWLIST.has(id)) continue;
      let usedElsewhere = false;
      for (const [otherRel, words] of consumerTokens) {
        if (otherRel === fileRel) continue;
        if (words.has(name)) {
          usedElsewhere = true;
          break;
        }
      }
      if (!usedElsewhere) deadExports.push(id);
    }
  }
  check(
    'zero dead exports across production modules (remove unused exports or make internal helpers unexported)',
    deadExports.length === 0,
    deadExports.join('; '),
  );
}

// ============================================================================
// 7. Skill distribution targets must match the clients that declare skill support
// ============================================================================
{
  const ids = new Set(skillTargets(join(MONO_ROOT, '.hbus-guard-home'), {}).map((t) => t.id));
  const expected = ['shared', ...CLI_SPECS.filter((c) => c.skill).map((c) => c.type)];
  const missing = expected.filter((t) => !ids.has(t));
  const unknown = [...ids].filter((id) => !expected.includes(id));
  check(
    'skillTargets() covers the shared target and only catalog clients with a skill directory',
    missing.length === 0 && unknown.length === 0,
    missing.length || unknown.length ? JSON.stringify({ missing, unknown }) : '',
  );
}

// ============================================================================
// 8. Catalog-derived docs, badges, skill manuals & theme.css stay in sync
// ============================================================================
{
  const derived = checkCatalogDerived(MONO_ROOT);
  check(
    'all 8 catalog-derived targets (SETUP_FOR_AI.md, README.md, README.en.md, 30 badge SVGs, skill manuals, theme.css) stay in sync with packages/catalog/clis.json',
    derived.ok && derived.checkedTargets === 8,
    derived.mismatches.length ? derived.mismatches.map((m) => `${m.location}: ${m.actual}`).join('; ') : `checkedTargets=${derived.checkedTargets}`,
  );
}

console.log(process.exitCode ? '\n=> ✗ STATIC GUARDS BROKEN' : '\n=> ✓ STATIC GUARDS OK');
process.exit(process.exitCode ?? 0);
