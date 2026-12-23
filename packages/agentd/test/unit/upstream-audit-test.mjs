import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { driverTypes, drivers } from '@harness-bus/drivers';
import { check } from '../lib/scheduler.mjs';
import {
  CLI_FLAG_CONTRACTS,
  auditCliFlags,
  auditEntryPaths,
  auditProviderConfigs,
  auditUpstream,
  formatAuditReport,
} from '../../../../scripts/audit-upstream.mjs';
import { CLI_MATRIX_BEGIN, CLI_MATRIX_END, syncVerifiedFromProbes } from '../../../../scripts/release-drivers.mjs';

console.log('\n=== upstream audit & verified probe writeback ===\n');

const tmp = mkdtempSync(join(tmpdir(), 'hbus-audit-test-'));
try {
  const cliTypes = driverTypes.filter((t) => drivers[t].install?.kind !== 'service');
  check(
    'CLI_FLAG_CONTRACTS covers every CLI, not service connections',
    cliTypes.every((t) => Array.isArray(CLI_FLAG_CONTRACTS[t]) && CLI_FLAG_CONTRACTS[t].length > 0) && !CLI_FLAG_CONTRACTS.omicos,
    JSON.stringify(cliTypes.filter((t) => !CLI_FLAG_CONTRACTS[t]?.length)),
  );

  const serviceAudit = await auditUpstream({ types: ['omicos'], online: false, runHandshake: false });
  const service = serviceAudit.results[0];
  check(
    'service driver is not counted as an installed CLI, probed or marked verified in the upstream audit',
    service?.type === 'omicos' && service.installed === null && service.items.length === 0 &&
      Object.values(service.checks).every((c) => c.status === 'n/a') && formatAuditReport(serviceAudit).includes('local service'),
    JSON.stringify(service),
  );

  // 1. auditProviderConfigs validates process isolation, no secret leak, valid files, and endpoint wiring
  const provResults = Object.values(drivers).map((d) => ({
    type: d.type,
    res: auditProviderConfigs(d, { endpointBase: 'http://127.0.0.1:41234', workRoot: join(tmp, 'prov', d.type) }),
  }));
  const allProvOk = provResults.every(({ type, res }) =>
    ['agy', 'qoder', 'doubao', 'zcode', 'omicos'].includes(type) ? res.status === 'n/a' : res.status === 'ok',
  );
  check(
    'auditProviderConfigs verifies all 10 provider-capable drivers and marks native-only clients and services n/a',
    allProvOk,
    JSON.stringify(provResults.filter((x) => x.res.status === 'fail')),
  );

  // 1b. auditProviderConfigs fails on plaintext key leak, invalid JSON, or thrown applyProvider
  const badLeakDriver = {
    type: 'bad-leak',
    provider: {
      scope: 'process',
      protocol: 'openai',
      apply({ provider, endpoint }) {
        return {
          files: [{ name: 'bad.json', content: `{ "key": "${provider.apiKey}", "url": "${endpoint}" }` }],
          env: {},
        };
      },
    },
  };
  const badJsonDriver = {
    type: 'bad-json',
    provider: {
      scope: 'process',
      protocol: 'openai',
      apply({ endpoint }) {
        return {
          files: [{ name: 'broken.json', content: `{ not valid json ${endpoint}` }],
          env: {},
        };
      },
    },
  };
  const leakRes = auditProviderConfigs(badLeakDriver, { workRoot: join(tmp, 'prov-leak') });
  const jsonRes = auditProviderConfigs(badJsonDriver, { workRoot: join(tmp, 'prov-json') });
  check(
    'auditProviderConfigs flags plaintext key leaks and malformed JSON files',
    leakRes.status === 'fail' && /leaked plaintext/.test(leakRes.detail) && jsonRes.status === 'fail' && /invalid JSON/.test(jsonRes.detail),
    JSON.stringify({ leakRes, jsonRes }),
  );

  // 2. auditEntryPaths catches missing launch script & missing internal pi-ai catalog path via driver.auditEntries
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

  // 3. auditCliFlags detects expected flags, missing flags, AND non-zero exit codes echoing flag names
  const dshRoot = join(tmp, 'fake-dsh');
  mkdirSync(join(dshRoot, 'lib'), { recursive: true });
  writeFileSync(join(dshRoot, 'lib', 'bin.js'), '// dsh\n', 'utf8');
  const dshInstall = { node: process.execPath, dir: (n) => (n === '@deepseek-ai/dsh' ? dshRoot : null), bin: () => null };
  const flagsOk = auditCliFlags(drivers.dsh, dshInstall, { run: () => ({ status: 0, stdout: 'Usage: dsh --profile <p> --patch <f>', stderr: '' }) });
  const flagsWarn = auditCliFlags(drivers.dsh, dshInstall, { run: () => ({ status: 0, stdout: 'Usage: dsh --profile <p>', stderr: '' }) });
  const flagsExitErr = auditCliFlags(drivers.dsh, dshInstall, { run: () => ({ status: 2, stdout: '', stderr: 'unknown option --profile --patch' }) });
  check(
    'auditCliFlags passes when expected headless flags exist and warns on missing flags or non-zero exit codes',
    flagsOk.status === 'ok' &&
      flagsWarn.status === 'warn' &&
      flagsWarn.missing.some((m) => m.includes('--patch')) &&
      flagsExitErr.status === 'warn' &&
      flagsExitErr.missing.some((m) => m.includes('exited with status 2')),
    JSON.stringify({ flagsOk, flagsWarn, flagsExitErr }),
  );

  // 3b. auditCliFlags honors CODEX_PATH bypass env var for codex optionalBin
  const fakeCodexBin = join(tmp, 'custom-codex-bin');
  writeFileSync(fakeCodexBin, '#!/bin/sh\n', 'utf8');
  const prevCodexPath = process.env.CODEX_PATH;
  const prevCodexBinPath = process.env.CODEX_BINARY_PATH;
  process.env.CODEX_PATH = fakeCodexBin;
  delete process.env.CODEX_BINARY_PATH;
  let codexBypassCmd = null;
  let codexBypassRes = null;
  try {
    codexBypassRes = auditCliFlags(
      drivers.codex,
      { node: process.execPath, dir: () => null, bin: () => null },
      {
        run: (cmd) => {
          codexBypassCmd = cmd;
          return { status: 0, stdout: 'Usage: codex login status --device-auth', stderr: '' };
        },
      },
    );
  } finally {
    if (prevCodexPath === undefined) delete process.env.CODEX_PATH;
    else process.env.CODEX_PATH = prevCodexPath;
    if (prevCodexBinPath === undefined) delete process.env.CODEX_BINARY_PATH;
    else process.env.CODEX_BINARY_PATH = prevCodexBinPath;
  }
  check(
    'auditCliFlags resolves CODEX_PATH bypass env var via package-scoped catalog lookup',
    codexBypassRes?.status === 'ok' && codexBypassCmd === fakeCodexBin,
    JSON.stringify({ codexBypassRes, codexBypassCmd }),
  );

  // 3c. auditUpstream recognizes native claude binary + ACP adapter without npm @anthropic-ai/claude-code
  const claudeModDir = join(tmp, 'claude-native-mods');
  const claudeBinDir = join(tmp, 'claude-native-bins');
  const acpDir = join(claudeModDir, '@agentclientprotocol', 'claude-agent-acp', 'dist');
  mkdirSync(acpDir, { recursive: true });
  mkdirSync(claudeBinDir, { recursive: true });
  const acpPkg = drivers.claude.packages.find((p) => p.role === 'adapter');
  writeFileSync(
    join(claudeModDir, '@agentclientprotocol', 'claude-agent-acp', 'package.json'),
    JSON.stringify({ name: acpPkg.name, version: acpPkg.version }),
    'utf8',
  );
  writeFileSync(join(acpDir, 'index.js'), '// acp\n', 'utf8');
  const fakeClaudeBin = join(claudeBinDir, process.platform === 'win32' ? 'claude.cmd' : 'claude');
  writeFileSync(fakeClaudeBin, process.platform === 'win32' ? '@echo off\r\necho --output-format\r\n' : '#!/bin/sh\necho --output-format\n', {
    encoding: 'utf8',
    mode: 0o755,
  });
  const prevNodeMods = process.env.AGENTD_NODE_MODULES;
  const prevBinPath = process.env.AGENTD_BIN_PATH;
  const prevDataDir = process.env.AGENTD_DATA_DIR;
  process.env.AGENTD_NODE_MODULES = claudeModDir;
  process.env.AGENTD_BIN_PATH = claudeBinDir;
  process.env.AGENTD_DATA_DIR = join(tmp, 'claude-native-data');
  let claudeNativeAudit = null;
  try {
    claudeNativeAudit = await auditUpstream({ types: ['claude'], online: false, runHandshake: false });
  } finally {
    if (prevNodeMods === undefined) delete process.env.AGENTD_NODE_MODULES;
    else process.env.AGENTD_NODE_MODULES = prevNodeMods;
    if (prevBinPath === undefined) delete process.env.AGENTD_BIN_PATH;
    else process.env.AGENTD_BIN_PATH = prevBinPath;
    if (prevDataDir === undefined) delete process.env.AGENTD_DATA_DIR;
    else process.env.AGENTD_DATA_DIR = prevDataDir;
  }
  const claudeRow = claudeNativeAudit?.results?.[0];
  check(
    'auditUpstream treats native claude binary + adapter as installed and passes entry path audit',
    claudeRow?.installed === true &&
      claudeRow?.checks?.entries?.status === 'ok' &&
      Boolean(claudeRow?.items?.find((i) => i.name === '@anthropic-ai/claude-code')?.providedBy),
    JSON.stringify(claudeRow),
  );

  // 4. auditUpstream offline smoke test + unknown CLI rejection
  const miniAudit = await auditUpstream({ types: ['agy'], online: false, runHandshake: false });
  let unknownRejected = false;
  try {
    await auditUpstream({ types: ['nonexistent-cli'], online: false, runHandshake: false });
  } catch (err) {
    unknownRejected = /unknown CLI type/.test(err.message);
  }
  check(
    'auditUpstream runs offline single-CLI audit cleanly and rejects unknown CLI types',
    miniAudit.results.length === 1 &&
      miniAudit.results[0].type === 'agy' &&
      miniAudit.results[0].checks.handshake.status === 'skip' &&
      miniAudit.results[0].checks.provider.status === 'n/a' &&
      unknownRejected,
    JSON.stringify({ miniAudit: miniAudit.results, unknownRejected }),
  );

  // 5. formatAuditReport produces concise human-readable summary including local drift & npm lookup errors
  const text = formatAuditReport({
    ok: false,
    online: true,
    runHandshake: true,
    failCount: 1,
    warnCount: 0,
    companions: [{ driver: 'codex', name: '@openai/codex', latest: '0.180.0', error: null }],
    results: [
      {
        type: 'pi',
        label: 'Pi',
        installed: true,
        items: [{ name: '@earendil-works/pi-coding-agent', pinned: '1.8.0', local: '1.6.1', localStatus: 'older', localDrift: true, outdated: false, lookupError: 'ETIMEDOUT' }],
        stale: null,
        checks: {
          version: { status: 'warn' },
          entries: { status: 'fail', detail: 'pi-ai catalog missing' },
          flags: { status: 'ok', detail: 'ok' },
          handshake: { status: 'ok', detail: 'pi 0.1.0 (500ms)' },
          provider: { status: 'ok', detail: 'process-isolated (openai)' },
        },
      },
    ],
  });
  check(
    'formatAuditReport renders table rows, failure details, local drift, lookup errors, and companion summary',
    text.includes('pi-ai catalog missing') &&
      text.includes('@openai/codex') &&
      text.includes('1 failed') &&
      text.includes('local 1.6.1 older') &&
      text.includes('ETIMEDOUT'),
    text,
  );

  // 6. syncVerifiedFromProbes validates checks, dates, downgrades, dryRun, binaries, and atomic writeback
  const catRoot = join(tmp, 'probe-writeback');
  mkdirSync(join(catRoot, 'packages', 'catalog'), { recursive: true });
  const initCatalog = {
    showcaseOrder: ['demo', 'bincli', 'failcli'],
    routingOrder: ['demo', 'bincli', 'failcli'],
    skillTargetOrder: ['shared', 'demo', 'bincli', 'failcli'],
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
        type: 'bincli',
        label: 'Bin CLI',
        packages: [],
        binaries: [{ name: 'bincli', version: '0.5.0' }],
        verified: { on: '2026-10-01', note: 'old bin verification' },
        auth: { login: 'bincli login' },
        skill: { dir: { env: [], home: '.bincli' } },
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
  };
  writeFileSync(join(catRoot, 'packages', 'catalog', 'clis.json'), `${JSON.stringify(initCatalog, null, 2)}\n`, 'utf8');
  writeFileSync(
    join(catRoot, 'SETUP_FOR_AI.md'),
    `# Setup\n<!-- BEGIN:CLI_SUMMARY_BULLETS -->\nstale\n<!-- END:CLI_SUMMARY_BULLETS -->\n## 3 款原生 CLI\n${CLI_MATRIX_BEGIN}\nstale\n${CLI_MATRIX_END}\n`,
    'utf8',
  );

  // 6a. Reject malformed checks, empty checks, impossible calendar date, and version downgrade
  const badEdges = syncVerifiedFromProbes(catRoot, {
    demo: {
      ok: true,
      at: '2026-02-31T00:00:00Z',
      versions: { '@demo/cli': '1.1.0' },
      checks: [{ id: 'start', ok: true }],
    },
    bincli: {
      ok: true,
      at: '2026-12-10T09:00:00Z',
      versions: { bincli: '0.4.0' },
      checks: [{ id: 'start', ok: true }],
    },
    failcli: {
      ok: true,
      at: '2026-12-10T09:00:00Z',
      versions: { '@fail/cli': '2.1.0' },
      checks: [null, { id: 'start', ok: true }, { id: 'tool.read', ok: false }],
    },
  });
  check(
    'syncVerifiedFromProbes rejects invalid calendar dates, version downgrades, and malformed/failing checks',
    badEdges.recorded.length === 0 &&
      badEdges.skipped.length === 3 &&
      badEdges.skipped.some((s) => s.driver === 'demo' && /invalid probe timestamp/.test(s.reason)) &&
      badEdges.skipped.some((s) => s.driver === 'bincli' && /older than pinned/.test(s.reason)) &&
      badEdges.skipped.some((s) => s.driver === 'failcli' && /incomplete or non-passing/.test(s.reason)),
    JSON.stringify(badEdges),
  );

  // 6b. dryRun leaves disk untouched while reporting accurate changedFiles
  const validProbes = {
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
    bincli: {
      ok: true,
      at: '2026-12-10T09:00:00.000Z',
      versions: { bincli: '0.6.0' },
      checks: [{ id: 'start', ok: true }, { id: 'tool.read', ok: true }],
    },
    failcli: {
      ok: false,
      at: '2026-12-10T09:00:00.000Z',
      versions: { '@fail/cli': '2.1.0' },
      checks: [{ id: 'tool.read', ok: false }],
    },
  };
  const dryWb = syncVerifiedFromProbes(catRoot, validProbes, { dryRun: true, types: ['demo'] });
  const catStillOld = JSON.parse(readFileSync(join(catRoot, 'packages', 'catalog', 'clis.json'), 'utf8'));
  check(
    'syncVerifiedFromProbes supports dryRun + types filter without mutating disk',
    dryWb.recorded.length === 1 &&
      dryWb.recorded[0].driver === 'demo' &&
      dryWb.changedFiles.includes('packages/catalog/clis.json') &&
      catStillOld.clis[0].packages[0].version === '1.0.0',
    JSON.stringify({ dryWb, v: catStillOld.clis[0].packages[0].version }),
  );

  // 6c. Real writeback updates npm + standalone binary entries and syncs derived docs, while keeping failed probe untouched
  const wb = syncVerifiedFromProbes(catRoot, validProbes);
  const catAfter = JSON.parse(readFileSync(join(catRoot, 'packages', 'catalog', 'clis.json'), 'utf8'));
  const setupAfter = readFileSync(join(catRoot, 'SETUP_FOR_AI.md'), 'utf8');
  check(
    'syncVerifiedFromProbes records passing npm & binary probe evidence (version + verified.on/note + derived docs) and rejects failed probes',
    wb.recorded.length === 2 &&
      wb.skipped.length === 1 &&
      wb.skipped[0].driver === 'failcli' &&
      wb.changedFiles.includes('packages/catalog/clis.json') &&
      wb.changedFiles.includes('SETUP_FOR_AI.md') &&
      catAfter.clis[0].packages[0].version === '1.2.0' &&
      catAfter.clis[0].verified.on === '2026-12-10' &&
      catAfter.clis[0].verified.note.includes('tool.read') &&
      catAfter.clis[1].binaries[0].version === '0.6.0' &&
      catAfter.clis[2].packages[0].version === '2.0.0' &&
      catAfter.clis[2].verified.on === '2026-10-01' &&
      setupAfter.includes('@demo/cli@1.2.0'),
    JSON.stringify({ wb, catAfter }),
  );
} finally {
  rmSync(tmp, { recursive: true, force: true });
}

console.log(process.exitCode ? '\n=> ✗ UPSTREAM AUDIT BROKEN' : '\n=> ✓ UPSTREAM AUDIT OK');
process.exit(process.exitCode ?? 0);
