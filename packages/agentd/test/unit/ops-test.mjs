import '../lib/isolate.mjs';
import { readFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { stripJsComments as stripComments, walkFiles as walkSources } from '../lib/source-scan.mjs';

const ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
const MONO_ROOT = dirname(dirname(ROOT));
const { buildOps } = await import('../../daemon/ops/index.mjs');
const { MANAGED_AGENT_ALLOWED, THREAD_ARG_OPS } = await import('../../daemon/guard.mjs');
const { check } = await import('../lib/scheduler.mjs');

console.log('\n=== operation table & full-chain contracts ===\n');

const ctx = { protocol: 3, startedAt: 'now', idleInstanceMs: 1000 };
const ops = buildOps(ctx);
const names = Object.keys(ops);

check('the streamlined operation table builds cleanly', names.length >= 25 && names.length <= 50, String(names.length));
check('every operation is a function', names.every((n) => typeof ops[n] === 'function'));

const { threadOps } = await import('../../daemon/ops/threads.mjs');
const { systemOps } = await import('../../daemon/ops/system.mjs');
const { providerOps } = await import('../../daemon/ops/providers.mjs');
const { runOps } = await import('../../daemon/ops/run.mjs');
const parts = { threads: threadOps(ctx), system: systemOps(ctx), providers: providerOps(ctx), run: runOps(ctx) };

const owners = new Map();
for (const [file, part] of Object.entries(parts)) for (const n of Object.keys(part)) owners.set(n, [...(owners.get(n) ?? []), file]);
check(
  'each file of daemon/ops/ contributes operations',
  Object.values(parts).every((p) => Object.keys(p).length > 0),
  Object.entries(parts).map(([f, p]) => `${f}:${Object.keys(p).length}`).join(' '),
);
check('a name appears in exactly one file', [...owners.values()].every((f) => f.length === 1));
check('the table is the sum of the files', names.length === owners.size);

const calledIn = (file) => {
  const text = stripComments(readFileSync(file, 'utf8'));
  return [...text.matchAll(/\b(?:call|callDaemon)\(\s*['"]([A-Za-z]+(?:\.[A-Za-z]+)*)['"]/g)].map((m) => m[1]);
};
const opCallSources = [
  ...walkSources(join(MONO_ROOT, 'packages', 'backend', 'src'), /\.(mjs|ts)$/),
  ...walkSources(join(ROOT, 'cli'), /\.(mjs|ts)$/),
];
for (const file of opCallSources) {
  const missing = [...new Set(calledIn(file))].filter((n) => !(n in ops));
  const label = relative(join(MONO_ROOT, 'packages'), file).replace(/\\/g, '/');
  check(`${label} only calls operations that exist`, missing.length === 0, missing.join(', '));
}

const unknownAllowed = [...MANAGED_AGENT_ALLOWED].filter((n) => !(n in ops));
check('every operation allowed for managed child agents exists', unknownAllowed.length === 0, unknownAllowed.join(', '));
const unknownScoped = [...THREAD_ARG_OPS].filter((n) => !(n in ops));
check('every thread-scoped operation exists', unknownScoped.length === 0, unknownScoped.join(', '));

// Automatic Web Frontend <-> Backend HTTP/SSE route parity check.
function readQuoted(text, start) {
  const quote = text[start];
  let i = start + 1;
  let out = '';
  let depth = 0;
  while (i < text.length) {
    const ch = text[i];
    if (ch === '\\') {
      out += text.slice(i, i + 2);
      i += 2;
      continue;
    }
    if (quote === '`' && ch === '$' && text[i + 1] === '{') {
      depth += 1;
      out += '${';
      i += 2;
      continue;
    }
    if (depth > 0) {
      if (ch === '{') depth += 1;
      else if (ch === '}') depth -= 1;
      out += ch;
      i += 1;
      continue;
    }
    if (ch === quote) return { value: out, end: i + 1 };
    out += ch;
    i += 1;
  }
  return null;
}

function replaceTemplateExprs(raw) {
  let out = '';
  let i = 0;
  while (i < raw.length) {
    if (raw[i] === '$' && raw[i + 1] === '{') {
      let depth = 1;
      let j = i + 2;
      while (j < raw.length && depth > 0) {
        if (raw[j] === '{') depth += 1;
        else if (raw[j] === '}') depth -= 1;
        j += 1;
      }
      const expr = raw.slice(i + 2, j - 1);
      if (/\?\s*['"`]\?/.test(expr.trim())) break;
      out += ':p';
      i = j;
      continue;
    }
    out += raw[i];
    i += 1;
  }
  return out;
}

const normalizeRoute = (p) =>
  replaceTemplateExprs(p)
    .replace(/\?.*$/, '')
    .replace(/:[A-Za-z0-9_]+/g, ':p')
    .replace(/\/+$/, '');

const serverText = stripComments(readFileSync(join(MONO_ROOT, 'packages', 'backend', 'src', 'server.mjs'), 'utf8'));
const backendRoutes = new Set();
for (const m of serverText.matchAll(/\[\s*'(GET|POST|PUT|PATCH|DELETE)'\s*,\s*'(\/api\/[^']+)'/g)) {
  backendRoutes.add(`${m[1]} ${normalizeRoute(m[2])}`);
}
for (const m of serverText.matchAll(/req\.method\s*===\s*'([A-Z]+)'\s*&&\s*url\.pathname\s*===\s*'(\/api\/[^']+)'/g)) {
  backendRoutes.add(`${m[1]} ${normalizeRoute(m[2])}`);
}
check('backend server defines streamlined /api routes', backendRoutes.size >= 20, String(backendRoutes.size));

function extractFrontendCalls(file) {
  const text = stripComments(readFileSync(file, 'utf8'));
  const vars = new Map();
  for (const m of text.matchAll(/\bconst\s+([A-Za-z_$][\w$]*)\s*=\s*(?=['"`])/g)) {
    const q = readQuoted(text, m.index + m[0].length);
    if (q && q.value.startsWith('/api/')) vars.set(m[1], q.value);
  }
  const expand = (raw) => [raw.replace(/^\$\{([A-Za-z_$][\w$]*)\}/, (full, v) => vars.get(v) ?? full)];

  const calls = [];
  for (const m of text.matchAll(/\bapi(?:<[^>\n]*>)?\(\s*['"]([A-Z]+)['"]\s*,\s*(?=['"`])/g)) {
    const q = readQuoted(text, m.index + m[0].length);
    if (!q) continue;
    for (const p of expand(q.value)) {
      if (p.startsWith('/api/')) calls.push(`${m[1]} ${normalizeRoute(p)}`);
    }
  }
  for (const m of text.matchAll(/\bnew\s+EventSource\(\s*(['"`])(\/api\/[^'"`]+)\1/g)) {
    calls.push(`GET ${normalizeRoute(m[2])}`);
  }
  return calls;
}

const webFiles = walkSources(join(MONO_ROOT, 'packages', 'web', 'src'), /\.(ts|tsx)$/);
const webCalls = [];
for (const f of webFiles) {
  const relFile = relative(join(MONO_ROOT, 'packages', 'web', 'src'), f).replace(/\\/g, '/');
  for (const sig of extractFrontendCalls(f)) webCalls.push({ file: relFile, sig });
}
check('web frontend makes /api calls', webCalls.length >= 15, String(webCalls.length));
const missingWebRoutes = webCalls.filter((c) => !backendRoutes.has(c.sig));
check(
  'every web frontend /api call matches a real backend route',
  missingWebRoutes.length === 0,
  missingWebRoutes.map((c) => `${c.file}: ${c.sig}`).join('; '),
);

console.log(process.exitCode ? '\n=> ✗ OPERATION TABLE BROKEN' : '\n=> ✓ OPERATION TABLE OK');
process.exit(process.exitCode ?? 0);
