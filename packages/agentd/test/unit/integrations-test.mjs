import { createRequire } from 'node:module';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { check } from '../lib/scheduler.mjs';
import { checkVersions, PACKAGE_NAME, syncVersions } from '../../../../scripts/release.mjs';
import { checkIntegrations, listIntegrationDirs, syncIntegrations } from '../../../../scripts/sync-integrations.mjs';
import piExtension, { resolveHbusCommand } from '../../../../integrations/pi/extensions/index.mjs';
import opencodePlugin, { HarnessBusPlugin } from '../../../../integrations/opencode/index.mjs';
import { appendPathEntry, hasGlobalHbus, resolveNodeExecutable, SKILLS_DIR } from '../../../../integrations/opencode/runtime.mjs';
import * as dshPlugin from '../../../../integrations/dsh/index.mjs';

const require = createRequire(import.meta.url);
const vscodeRuntime = require('../../../../integrations/vscode/runtime.js');
const { createExtension: createVscodeExtension } = require('../../../../integrations/vscode/extension.js');

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..');

console.log('\n=== integrations (DSH, OpenCode, Pi & VS Code) ===\n');

const liveIds = listIntegrationDirs(REPO_ROOT);
check('integrations/ exposes dsh, opencode, pi, and vscode packages outside core workspaces', liveIds.join(',') === 'dsh,opencode,pi,vscode', JSON.stringify(liveIds));

const liveCheck = checkIntegrations(REPO_ROOT);
check('live integration packages have synced skills, LICENSE, zero install scripts, and zero third-party deps', liveCheck.ok && liveCheck.checked, JSON.stringify(liveCheck.mismatches));

const rootPkg = JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf8'));
check('integrations/* is excluded from core npm workspaces', !(rootPkg.workspaces ?? []).some((w) => String(w).includes('integration')));

const pubYml = readFileSync(join(REPO_ROOT, '.github', 'workflows', 'publish.yml'), 'utf8');
check(
  'publish.yml sequentially publishes main package followed by Pi, OpenCode, DSH adapters and VS Code / Open VSX dual publish with independent idempotency',
  pubYml.includes('@leavewhite9088/pi-harness-bus') &&
    pubYml.includes('@leavewhite9088/opencode-harness-bus') &&
    pubYml.includes('@leavewhite9088/dsh-plugin-harness-bus') &&
    pubYml.includes('publish-integrations:') &&
    pubYml.includes('publish-vscode:') &&
    pubYml.includes('--oidc --packagePath') &&
    pubYml.includes('--trusted-publishing --skip-duplicate') &&
    pubYml.includes('OVSX_PAT') &&
    pubYml.includes('max-parallel: 1') &&
    pubYml.includes('fail-fast: false') &&
    !pubYml.includes('sync-dsh-plugin:') &&
    pubYml.includes('sync-integrations.mjs --check'),
);

// Isolated temp test for sync/check/version drift and contract violations
const tmp = mkdtempSync(join(tmpdir(), 'hbus-integrations-test-'));
try {
  mkdirSync(join(tmp, 'packages', 'agentd', 'cli', 'skill', 'references'), { recursive: true });
  mkdirSync(join(tmp, 'integrations', 'pi'), { recursive: true });
  mkdirSync(join(tmp, 'integrations', 'opencode'), { recursive: true });

  writeFileSync(join(tmp, 'package.json'), JSON.stringify({ name: 'harness-bus', version: '0.2.13' }, null, 2) + '\n');
  writeFileSync(join(tmp, 'LICENSE'), 'MIT License\n');
  writeFileSync(
    join(tmp, 'packages', 'agentd', 'cli', 'skill', 'SKILL.md'),
    '---\nname: harness-bus\ndescription: demo\n---\n\n<!-- HOST_SELF_CHECK -->\n<!-- BEGIN:SKILL_ORIGIN_RULE -->\nrule\n<!-- END:SKILL_ORIGIN_RULE -->\n',
  );
  writeFileSync(join(tmp, 'packages', 'agentd', 'cli', 'skill', 'references', 'routing.md'), '<!-- BEGIN:ROUTING_ORIGINS_TABLE -->\nrouting\n<!-- END:ROUTING_ORIGINS_TABLE -->\n');
  writeFileSync(join(tmp, 'packages', 'agentd', 'cli', 'skill', 'references', 'playbooks.md'), 'playbooks\n');

  writeFileSync(
    join(tmp, 'integrations', 'pi', 'package.json'),
    JSON.stringify({
      name: '@leavewhite9088/pi-harness-bus',
      version: '0.2.12',
      keywords: ['pi-package'],
      dependencies: { [PACKAGE_NAME]: '0.2.12' },
      pi: { extensions: ['./extensions/index.mjs'], skills: ['./skills'] },
    }, null, 2) + '\n',
  );
  writeFileSync(
    join(tmp, 'integrations', 'opencode', 'package.json'),
    JSON.stringify({
      name: '@leavewhite9088/opencode-harness-bus',
      version: '0.2.12',
      main: './index.mjs',
      exports: { '.': './index.mjs' },
      dependencies: { [PACKAGE_NAME]: '0.2.12' },
    }, null, 2) + '\n',
  );

  const before = checkVersions(tmp);
  check('checkVersions flags missing integration skills and version/dependency drift', !before.ok && before.mismatches.length >= 10, String(before.mismatches.length));

  const synced = syncIntegrations(tmp);
  syncVersions(tmp, '0.2.14');
  const after = checkVersions(tmp);
  const piSkill = readFileSync(join(tmp, 'integrations', 'pi', 'skills', 'harness-bus', 'SKILL.md'), 'utf8');
  const piPkgAfter = JSON.parse(readFileSync(join(tmp, 'integrations', 'pi', 'package.json'), 'utf8'));
  check(
    'syncIntegrations + syncVersions align versions, dependencies, skills, and strip internal sync markers',
    synced.changedFiles.length === 8 &&
      after.ok &&
      piPkgAfter.version === '0.2.14' &&
      piPkgAfter.dependencies[PACKAGE_NAME] === '0.2.14' &&
      !piSkill.includes('HOST_SELF_CHECK') &&
      !piSkill.includes('BEGIN:SKILL_ORIGIN_RULE'),
    JSON.stringify({ synced: synced.changedFiles.length, mismatches: after.mismatches }),
  );

  // Contract violation guard: lifecycle scripts & Pi host package in dependencies
  const badPi = {
    ...piPkgAfter,
    scripts: { postinstall: 'echo nope' },
    dependencies: { [PACKAGE_NAME]: '0.2.14', '@earendil-works/pi-coding-agent': '*' },
  };
  writeFileSync(join(tmp, 'integrations', 'pi', 'package.json'), JSON.stringify(badPi, null, 2) + '\n');
  const badRes = checkIntegrations(tmp);
  check(
    'checkIntegrations rejects lifecycle scripts and Pi host packages in dependencies',
    !badRes.ok &&
      badRes.mismatches.some((m) => m.location.includes('scripts.postinstall')) &&
      badRes.mismatches.some((m) => m.location.includes('@earendil-works/pi-coding-agent')),
    JSON.stringify(badRes.mismatches),
  );

  // Pi adapter resolution & command handler behavior (isolated fake bundled package)
  const fakePkg = join(tmp, 'fake-pi-pkg');
  const fakeHbusBin = join(fakePkg, 'node_modules', '@leavewhite9088', 'harness-bus', 'bin', 'hbus.mjs');
  mkdirSync(dirname(fakeHbusBin), { recursive: true });
  writeFileSync(join(fakePkg, 'node_modules', '@leavewhite9088', 'harness-bus', 'package.json'), '{"name":"@leavewhite9088/harness-bus","version":"0.2.13"}\n');
  writeFileSync(fakeHbusBin, '#!/usr/bin/env node\n');
  const fakeExtFile = join(fakePkg, 'extensions', 'index.mjs');
  mkdirSync(dirname(fakeExtFile), { recursive: true });
  writeFileSync(fakeExtFile, '');

  const bundledResolved = resolveHbusCommand({
    env: { PATH: '' },
    platform: 'linux',
    execPath: '/usr/bin/node',
    fromUrl: pathToFileURL(fakeExtFile).href,
  });
  check(
    'Pi adapter falls back to bundled @leavewhite9088/harness-bus when global hbus is absent',
    bundledResolved?.source === 'bundled' &&
      bundledResolved.command === '/usr/bin/node' &&
      realpathSync(bundledResolved.prefixArgs[0]) === realpathSync(fakeHbusBin),
    JSON.stringify(bundledResolved),
  );

  const fakeGlobalDir = join(tmp, 'fake-global-bin');
  mkdirSync(fakeGlobalDir, { recursive: true });
  writeFileSync(join(fakeGlobalDir, process.platform === 'win32' ? 'hbus.cmd' : 'hbus'), '#!/bin/sh\n');
  const globalResolved = resolveHbusCommand({
    env: { PATH: fakeGlobalDir },
    platform: process.platform,
    execPath: process.execPath,
    fromUrl: pathToFileURL(fakeExtFile).href,
  });
  check('Pi adapter prefers global hbus on PATH over bundled fallback', globalResolved?.source === 'global' && globalResolved.hasGlobal === true);

  const registered = {};
  const sentMessages = [];
  const userMessages = [];
  const fakePi = {
    registerCommand: (name, def) => {
      registered[name] = def;
    },
    on: () => {},
    sendMessage: (msg) => sentMessages.push(msg),
    sendUserMessage: (msg) => userMessages.push(msg),
    exec: async () => ({ code: 0, stdout: 'ok', stderr: '' }),
  };
  piExtension(fakePi);
  await registered.hbus.handler('help', { ui: { notify: () => {} } });
  await registered.hbus.handler('review auth module', { ui: { notify: () => {} } });
  const completions = registered.hbus.getArgumentCompletions('d');
  check(
    'Pi /hbus command supports completions, help output, and natural-language dispatch',
    Boolean(registered.hbus) &&
      completions?.length === 1 &&
      completions[0].value === 'doctor' &&
      sentMessages.length === 1 &&
      sentMessages[0].content.includes('/hbus ui') &&
      userMessages.length === 1 &&
      userMessages[0].includes('review auth module'),
  );

  // OpenCode plugin adapter behavior
  const bunNode = resolveNodeExecutable({
    env: { PATH: '' },
    platform: 'win32',
    execPath: 'C:\\opencode\\opencode.exe',
    isBun: true,
  });
  check('OpenCode resolveNodeExecutable never returns Bun opencode.exe binary', bunNode === 'node', bunNode);

  const winEnv = { Path: 'C:\\Windows\\System32' };
  appendPathEntry(winEnv, 'C:\\Cache\\node_modules\\.bin', 'win32');
  appendPathEntry(winEnv, 'c:\\cache\\node_modules\\.bin\\', 'win32');
  check(
    'OpenCode appendPathEntry preserves Windows Path key casing and deduplicates case-insensitively',
    Object.keys(winEnv).join(',') === 'Path' &&
      winEnv.Path.includes('C:\\Cache\\node_modules\\.bin') &&
      winEnv.Path.split(';').length === 2,
    JSON.stringify(winEnv),
  );

  check('OpenCode entry exports only HarnessBusPlugin and default so plugin loader never invokes helpers', opencodePlugin === HarnessBusPlugin && Object.keys(await import('../../../../integrations/opencode/index.mjs')).sort().join(',') === 'HarnessBusPlugin,default');
  check('OpenCode hasGlobalHbus returns false on empty PATH', hasGlobalHbus({ PATH: '' }, 'linux') === false);

  const hooks = await HarnessBusPlugin();
  const cfg = {};
  await hooks.config(cfg);
  const envOut = { env: {} };
  await hooks['shell.env']({ cwd: tmp }, envOut);
  check(
    'OpenCode plugin registers bundled skills path and /hbus, /hbus-ui slash commands cleanly',
    Array.isArray(cfg.skills?.paths) &&
      cfg.skills.paths.includes(SKILLS_DIR) &&
      Boolean(cfg.command?.hbus?.template) &&
      Boolean(cfg.command?.['hbus-ui']?.template),
    JSON.stringify(cfg),
  );

  // DSH adapter security, metadata, and skill rendering behavior
  const dshSrc = readFileSync(join(REPO_ROOT, 'integrations', 'dsh', 'index.mjs'), 'utf8');
  const dshPkg = JSON.parse(readFileSync(join(REPO_ROOT, 'integrations', 'dsh', 'package.json'), 'utf8'));
  const dshParsed = dshPlugin.parseSkillMarkdown('---\nname: harness-bus\ndescription: "Test desc"\n---\n\n# Title\n\n<!-- HOST_SELF_CHECK -->\n');
  const dshRendered = dshPlugin.renderDshSkillBody(dshParsed.content, '/opt/harness-bus/bin/hbus.mjs');
  check(
    'DSH adapter declares dsh.bundle, 0.3 prerelease support, zero dangerous primitives, and renders DSH self-check + CLI fallback',
    dshPkg.dsh?.bundle?.patch === './cordis.patch.yml' &&
      dshPkg.engines?.dsh?.includes('0.3.0-alpha.1') &&
      dshPkg.repository?.directory === 'integrations/dsh' &&
      !/child_process|\beval\s*\(|\bnew\s+Function\b|\bfetch\s*\(/u.test(dshSrc) &&
      dshPlugin.name === 'harness-bus' &&
      dshPlugin.inject.includes('skills') &&
      dshParsed.description === 'Test desc' &&
      !dshRendered.includes('<!-- HOST_SELF_CHECK -->') &&
      dshRendered.includes('DSH_HARNESS_BUS_CLI') &&
      dshRendered.includes('/opt/harness-bus/bin/hbus.mjs'),
  );

  // VS Code / Open VSX extension metadata, runtime helpers, and isolated activation behavior
  const vscodePkg = JSON.parse(readFileSync(join(REPO_ROOT, 'integrations', 'vscode', 'package.json'), 'utf8'));
  const vscodeExtSrc = readFileSync(join(REPO_ROOT, 'integrations', 'vscode', 'extension.js'), 'utf8');
  const vscodeRtSrc = readFileSync(join(REPO_ROOT, 'integrations', 'vscode', 'runtime.js'), 'utf8');
  check(
    'VS Code extension manifest declares leaveWhite9088 publisher, private flag, zero deps, and zero install scripts',
    vscodePkg.publisher === 'leaveWhite9088' &&
      vscodePkg.name === 'harness-bus' &&
      vscodePkg.private === true &&
      vscodePkg.main === './extension.js' &&
      vscodePkg.icon === 'icon.png' &&
      Object.keys(vscodePkg.dependencies ?? {}).length === 0 &&
      Object.keys(vscodePkg.devDependencies ?? {}).length === 0 &&
      Object.keys(vscodePkg.scripts ?? {}).length === 0 &&
      !/child_process|\beval\s*\(|\bnew\s+Function\b/u.test(vscodeExtSrc) &&
      !/child_process|\beval\s*\(|\bnew\s+Function\b/u.test(vscodeRtSrc),
  );

  const winHbusFound = vscodeRuntime.resolveHbusExecutable({
    env: { Path: 'C:\\Tools\\bin', PATHEXT: '.EXE;.CMD' },
    platform: 'win32',
    exists: (p) => p === 'C:\\Tools\\bin\\hbus.cmd',
  });
  const posixHbusMissing = vscodeRuntime.resolveHbusExecutable({
    env: { PATH: '/usr/local/bin' },
    platform: 'linux',
    exists: () => false,
  });
  const probedOk = await vscodeRuntime.probeDashboardHealth(8799, {
    fetchImpl: async (url, init) => ({
      ok: url === 'http://127.0.0.1:8799/api/health' && init.headers['x-harness-bus'] === '1',
      json: async () => ({ ok: true, service: 'harness-bus', threads: [{ running: true }, { running: false }] }),
    }),
  });
  const probedDown = await vscodeRuntime.probeDashboardHealth(8799, {
    fetchImpl: async () => {
      throw new Error('ECONNREFUSED');
    },
  });
  check(
    'VS Code runtime resolves hbus cross-platform, normalizes ports, and probes loopback /api/health safely',
    winHbusFound.installed === true &&
      winHbusFound.path === 'C:\\Tools\\bin\\hbus.cmd' &&
      posixHbusMissing.installed === false &&
      vscodeRuntime.normalizePort('99999') === 8787 &&
      vscodeRuntime.normalizePort(8799) === 8799 &&
      vscodeRuntime.buildTerminalCommand('ui', { port: 8799 }) === 'hbus ui --no-open --port 8799' &&
      probedOk.running === true &&
      probedOk.activeRuns === 1 &&
      probedOk.threadCount === 2 &&
      probedDown.running === false,
    JSON.stringify({ winHbusFound, posixHbusMissing, probedOk, probedDown }),
  );

  // Mock VS Code host to verify activation, visible-terminal install guide (never auto-exec), and dashboard launch
  const cmds = new Map();
  const sentTexts = [];
  const openedUrls = [];
  let statusBarState = { text: '', tooltip: '', shown: false };
  const terminals = [];
  const fakeVscode = {
    StatusBarAlignment: { Left: 1, Right: 2 },
    ProgressLocation: { Notification: 15 },
    Uri: { parse: (u) => ({ toString: () => u, raw: u }) },
    env: {
      asExternalUri: async (u) => u,
      openExternal: async (u) => {
        openedUrls.push(u.toString());
        return true;
      },
    },
    workspace: {
      workspaceFolders: [{ uri: { fsPath: tmp } }],
      getConfiguration: () => ({
        get: (k, def) => (k === 'dashboardPort' ? 8787 : k === 'showStatusBar' ? true : def),
      }),
      onDidChangeConfiguration: () => ({ dispose: () => {} }),
    },
    window: {
      terminals,
      createStatusBarItem: () => ({
        set text(v) { statusBarState.text = v; },
        get text() { return statusBarState.text; },
        set tooltip(v) { statusBarState.tooltip = v; },
        get tooltip() { return statusBarState.tooltip; },
        show: () => { statusBarState.shown = true; },
        hide: () => { statusBarState.shown = false; },
        dispose: () => {},
      }),
      createTerminal: (opts) => {
        const term = {
          name: opts.name,
          cwd: opts.cwd,
          show: () => {},
          sendText: (text, addNewLine) => sentTexts.push({ name: opts.name, text, addNewLine }),
        };
        terminals.push(term);
        return term;
      },
      showInformationMessage: async () => '在终端中安装并初始化',
      showWarningMessage: () => {},
      showQuickPick: async (items) => items[0],
      withProgress: async (_opts, task) => task(),
      onDidChangeWindowState: () => ({ dispose: () => {} }),
    },
    commands: {
      registerCommand: (id, fn) => {
        cmds.set(id, fn);
        return { dispose: () => {} };
      },
    },
  };

  let installedFlag = false;
  let dashboardUp = false;
  const ext = createVscodeExtension(fakeVscode, {
    resolveHbusExecutable: () => ({ installed: installedFlag, command: installedFlag ? 'hbus' : null, path: null }),
    probeDashboardHealth: async (port) => ({ running: dashboardUp, activeRuns: 0, threadCount: 0, url: `http://127.0.0.1:${port}` }),
    waitForDashboardReady: async (port) => {
      dashboardUp = true;
      return { running: true, activeRuns: 0, threadCount: 0, url: `http://127.0.0.1:${port}` };
    },
  });
  const ctx = { subscriptions: [] };
  ext.activate(ctx);
  await cmds.get('harnessBus.doctor')();
  const installSend = sentTexts.at(-1);

  installedFlag = true;
  await cmds.get('harnessBus.openDashboard')();
  await cmds.get('harnessBus.ps')();
  check(
    'VS Code extension pre-fills install command without auto-executing, launches hbus ui & opens browser, and runs ps --watch',
    ctx.subscriptions.length >= 8 &&
      statusBarState.shown === true &&
      installSend?.text === vscodeRuntime.INSTALL_COMMAND &&
      installSend?.addNewLine === false &&
      sentTexts.some((s) => s.name === 'Harness Bus UI' && s.text === 'hbus ui --no-open --port 8787' && s.addNewLine === true) &&
      openedUrls.includes('http://127.0.0.1:8787') &&
      sentTexts.some((s) => s.text === 'hbus ps --watch' && s.addNewLine === true),
    JSON.stringify({ installSend, sentTexts, openedUrls, statusBarState }),
  );
  ext.deactivate();
} finally {
  rmSync(tmp, { recursive: true, force: true });
}

console.log(process.exitCode ? '\n=> ✗ INTEGRATIONS TEST FAILED' : '\n=> ✓ INTEGRATIONS TEST OK');
process.exit(process.exitCode ?? 0);
