import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { drivers } from '@harness-bus/drivers';
import { check } from '../lib/scheduler.mjs';
import { auditCliFlags, auditEntryPaths, auditProviderConfigs, formatAuditReport } from '../../../../scripts/audit-upstream.mjs';
import { CLI_MATRIX_BEGIN, CLI_MATRIX_END, syncVerifiedFromProbes } from '../../../../scripts/release-drivers.mjs';

console.log('\n=== upstream audit & verified probe writeback ===\n');

const tmp = mkdtempSync(join(tmpdir(), 'hbus-audit-test-'));
try {
  // 1. auditProviderConfigs validates process isolation, no secret leak, valid files, and endpoint wiring for all 11 drivers
  const provResults = Object.values(drivers).map((d) => ({
    type: d.type,
    res: auditProviderConfigs(d, { endpointBase: 'http://127.0.0.1:41234', workRoot: join(tmp, 'prov', d.type) }),
  }));
  const allProvOk = provResults.every(({ type, res }) =>
    type === 'agy' || type === 'qoder' ? res.status === 'n/a' : res.status === 'ok',
  );
  check(
    'auditProviderConfigs verifies all 9 provider-capable drivers (process-only, no key leak, valid JSON/TOML/YAML) and marks agy/qoder n/a',
    allProvOk,
    JSON.stringify(provResults.filter((x) => x.res.status === 'fail')),
  );

  // 2. auditEntryPaths catches missing launch script & missing internal pi-ai catalog path
  const piRoot = join(tmp, 'fake-pi-pkg');
  mkdirSync(join(piRoot, 'dist', 'bundle'), { recursive: true });
  writeFileSync(join(piRoot, 'dist', 'bundle', 'cli.js'), '// pi\n', 'utf8');
  const fakeAdapter = join(tmp, 'acp-adapter.mjs');
  writeFileSync(fakeAdapter, '// adapter\n', 'utf8');
  const piInstallNoCatalog = {
    node: process.execPath,
    dir: (name) => (name === '@earendil-works/pi-coding-agent' ? piRoot : null),
    bin: () => null,
  };
  const piNoCat = auditEntryPaths(drivers.pi, piInstallNoCatalog, { piAdapterPath: fakeAdapter });
  const piAiData = join(piRoot, 'node_modules', '@earendil-works', 'pi-ai', 'dist', 'providers', 'data');
  mkdirSync(piAiData, { recursive: true });
  writeFileSync(join(piAiData, 'openai.json'), '{}\n', 'utf8');
  const piWithCat = auditEntryPaths(drivers.pi, piInstallNoCatalog, { piAdapterPath: fakeAdapter });
  check(
    'auditEntryPaths flags missing @earendil-works/pi-ai catalog and passes once present',
    piNoCat.status === 'fail' && /pi-ai/.test(piNoCat.detail) && piWithCat.status === 'ok',
    JSON.stringify({ piNoCat, piWithCat }),
  );

  // 3. auditCliFlags detects expected flags vs missing flags via injected runner
  const dshRoot = join(tmp, 'fake-dsh');
  mkdirSync(join(dshRoot, 'lib'), { recursive: true });
  writeFileSync(join(dshRoot, 'lib', 'bin.js'), '// dsh\n', 'utf8');
  const dshInstall = { node: process.execPath, dir: (n) => (n === '@deepseek-ai/dsh' ? dshRoot : null), bin: () => null };
  const flagsOk = auditCliFlags(drivers.dsh, dshInstall, { run: () => ({ status: 0, stdout: 'Usage: dsh --profile <p> --patch <f>', stderr: '' }) });
  const flagsWarn = auditCliFlags(drivers.dsh, dshInstall, { run: () => ({ status: 0, stdout: 'Usage: dsh --profile <p>', stderr: '' }) });
  check(
    'auditCliFlags passes when expected headless flags exist and warns when a flag disappears',
    flagsOk.status === 'ok' && flagsWarn.status === 'warn' && flagsWarn.missing.some((m) => m.includes('--patch')),
    JSON.stringify({ flagsOk, flagsWarn }),
  );

  // 4. formatAuditReport produces concise human-readable summary
  const text = formatAuditReport({
    ok: false,
    online: false,
    runHandshake: true,
    failCount: 1,
    warnCount: 0,
    companions: [{ driver: 'codex', name: '@openai/codex', latest: '0.180.0', error: null }],
    results: [
      {
        type: 'pi',
        label: 'Pi',
        installed: true,
        items: [{ name: '@earendil-works/pi-coding-agent', pinned: '1.8.0', local: '1.8.0', outdated: false }],
        stale: null,
        checks: {
          version: { status: 'ok' },
          entries: { status: 'fail', detail: 'pi-ai catalog missing' },
          flags: { status: 'ok', detail: 'ok' },
          handshake: { status: 'ok', detail: 'pi 0.1.0 (500ms)' },
          provider: { status: 'ok', detail: 'process-isolated (openai)' },
        },
      },
    ],
  });
  check(
    'formatAuditReport renders table rows, failure details, and companion summary',
    text.includes('pi-ai catalog missing') && text.includes('@openai/codex') && text.includes('1 failed'),
    text,
  );

  // 5. syncVerifiedFromProbes writes passing probe versions + verified.on/note and syncs derived docs, while rejecting failed/incomplete probes
  const catRoot = join(tmp, 'probe-writeback');
  mkdirSync(join(catRoot, 'packages', 'catalog'), { recursive: true });
  writeFileSync(
    join(catRoot, 'packages', 'catalog', 'clis.json'),
    JSON.stringify(
      {
        showcaseOrder: ['demo', 'failcli'],
        routingOrder: ['demo', 'failcli'],
        skillTargetOrder: ['shared', 'demo', 'failcli'],
        clis: [
          {
            type: 'demo',
            label: 'Demo CLI',
            packages: [{ name: '@demo/cli', version: '1.0.0' }],
            binaries: [],
            verified: { on: '2026-10-01', note: 'old verification' },
            auth: { login: 'demo login' },
            skill: { dir: { env: [], home: '.demo' } },
          },
          {
            type: 'failcli',
            label: 'Fail CLI',
            packages: [{ name: '@fail/cli', version: '2.0.0' }],
            binaries: [],
            verified: { on: '2026-10-01', note: 'old failcli verification' },
            auth: { login: 'failcli login' },
            skill: { dir: { env: [], home: '.failcli' } },
          },
        ],
      },
      null,
      2,
    ) + '\n',
    'utf8',
  );
  writeFileSync(
    join(catRoot, 'SETUP_FOR_AI.md'),
    `# Setup\n<!-- BEGIN:CLI_SUMMARY_BULLETS -->\nstale\n<!-- END:CLI_SUMMARY_BULLETS -->\n## 2 款原生 CLI\n${CLI_MATRIX_BEGIN}\nstale\n${CLI_MATRIX_END}\n`,
    'utf8',
  );
  const wb = syncVerifiedFromProbes(catRoot, {
    demo: {
      ok: true,
      at: '2026-12-10T09:00:00.000Z',
      versions: { '@demo/cli': '1.2.0' },
      checks: [
        { id: 'start', ok: true },
        { id: 'rules.new', ok: true },
        { id: 'rules.resume', ok: true },
        { id: 'tool.read', ok: true },
      ],
    },
    failcli: {
      ok: false,
      at: '2026-12-10T09:00:00.000Z',
      versions: { '@fail/cli': '2.1.0' },
      checks: [{ id: 'tool.read', ok: false }],
    },
  });
  const catAfter = JSON.parse(readFileSync(join(catRoot, 'packages', 'catalog', 'clis.json'), 'utf8'));
  const setupAfter = readFileSync(join(catRoot, 'SETUP_FOR_AI.md'), 'utf8');
  check(
    'syncVerifiedFromProbes records passing probe evidence (version + verified.on/note + derived docs) and rejects failed probes',
    wb.recorded.length === 1 &&
      wb.recorded[0].driver === 'demo' &&
      wb.skipped.length === 1 &&
      wb.skipped[0].driver === 'failcli' &&
      wb.changedFiles.includes('packages/catalog/clis.json') &&
      wb.changedFiles.includes('SETUP_FOR_AI.md') &&
      catAfter.clis[0].packages[0].version === '1.2.0' &&
      catAfter.clis[0].verified.on === '2026-12-10' &&
      catAfter.clis[0].verified.note.includes('tool.read') &&
      catAfter.clis[1].packages[0].version === '2.0.0' &&
      catAfter.clis[1].verified.on === '2026-10-01' &&
      setupAfter.includes('@demo/cli@1.2.0'),
    JSON.stringify({ wb, catAfter }),
  );
} finally {
  rmSync(tmp, { recursive: true, force: true });
}

console.log(process.exitCode ? '\n=> ✗ UPSTREAM AUDIT BROKEN' : '\n=> ✓ UPSTREAM AUDIT OK');
process.exit(process.exitCode ?? 0);
