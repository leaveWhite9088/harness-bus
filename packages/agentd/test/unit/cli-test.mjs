import '../lib/isolate.mjs';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const {
  CUSTOM_SOURCE,
  PLAYBOOKS_SOURCE,
  ROUTING_SOURCE,
  SKILL_SOURCE,
  authFixHint,
  checkForUpdate,
  compareSemver,
  displayWidth,
  formatFanoutResult,
  formatList,
  formatModels,
  formatPs,
  formatRunResult,
  formatTail,
  installSkills,
  maybeNotifyUpdate,
  padDisplay,
  padDisplayMiddle,
  parseArgv,
  statusSkills,
  uninstallSkills,
  updateCacheFile,
} = await import('../../cli/index.mjs');
const { check } = await import('../lib/scheduler.mjs');

const ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
const HBUS_BIN = join(ROOT, 'cli', 'hbus.mjs');

console.log('\n=== hbus CLI & skill distributor ===\n');

// 1. parseArgv
{
  const parsed = parseArgv(['run', '--cli', 'codex', '--topic=auth', '--async', '--', '--literal', 'hello world']);
  check(
    'parseArgv handles flags, =value, booleans, and -- separator',
    parsed.positionals.join('|') === 'run|--literal|hello world' &&
      parsed.flags.cli === 'codex' &&
      parsed.flags.topic === 'auth' &&
      parsed.flags.async === true,
    JSON.stringify(parsed),
  );
  const boolPos = parseArgv(['run', '--cli', 'codex', '--async', 'inspect auth flow']);
  check(
    'parseArgv boolean flags do not swallow following positional prompt',
    boolPos.flags.async === true && boolPos.positionals.join('|') === 'run|inspect auth flow',
    JSON.stringify(boolPos),
  );
  const shortN = parseArgv(['logs', '-n', '5']);
  check('parseArgv parses -n <count> short flag for logs', shortN.flags.n === '5', JSON.stringify(shortN));
  const shortC = parseArgv(['run', '-C', '/tmp/sub', '--sync-wait', '45', '--cli', 'codex', 'hello']);
  const shortCEq = parseArgv(['list', '-C=/tmp/sub2']);
  const tailFull = parseArgv(['tail', 'job-1', '--mode', 'tools', '--full']);
  const docProbe = parseArgv(['doctor', '--probe', 'codex']);
  check(
    'parseArgv supports -C / -C=, --sync-wait, --full, and --probe without eating positionals',
    shortC.flags.cwd === '/tmp/sub' &&
      shortC.flags['sync-wait'] === '45' &&
      shortC.positionals.join('|') === 'run|hello' &&
      shortCEq.flags.cwd === '/tmp/sub2' &&
      tailFull.flags.full === true &&
      docProbe.flags.probe === true &&
      docProbe.positionals.join('|') === 'doctor|codex',
    JSON.stringify({ shortC, shortCEq, tailFull, docProbe }),
  );
}

// 2. Skill distribution: idempotent install, selective client detection, spotless uninstall
const fakeHome = mkdtempSync(join(tmpdir(), 'hbus-home-'));
try {
  mkdirSync(join(fakeHome, '.claude'), { recursive: true });
  mkdirSync(join(fakeHome, '.codex'), { recursive: true });

  const first = installSkills({ homeDir: fakeHome });
  const installedIds = first.filter((r) => r.installed).map((r) => r.id).sort();
  check('installSkills installs shared (.agents) plus detected clients only', installedIds.join(',') === 'claude,codex,shared', installedIds.join(','));
  check('installed SKILL.md matches official source', readFileSync(join(fakeHome, '.claude', 'skills', 'harness-bus', 'SKILL.md'), 'utf8') === readFileSync(SKILL_SOURCE, 'utf8'));
  const claudeRouting = join(fakeHome, '.claude', 'skills', 'harness-bus', 'references', 'routing.md');
  const claudePlaybooks = join(fakeHome, '.claude', 'skills', 'harness-bus', 'references', 'playbooks.md');
  const claudeCustom = join(fakeHome, '.claude', 'skills', 'harness-bus', 'references', 'custom.md');
  check('installSkills deploys official references/routing.md alongside SKILL.md', existsSync(claudeRouting) && readFileSync(claudeRouting, 'utf8') === readFileSync(ROUTING_SOURCE, 'utf8'));
  check('installSkills deploys official references/playbooks.md alongside SKILL.md', existsSync(claudePlaybooks) && readFileSync(claudePlaybooks, 'utf8') === readFileSync(PLAYBOOKS_SOURCE, 'utf8'));
  check('installSkills deploys starter references/custom.md alongside SKILL.md', existsSync(claudeCustom) && readFileSync(claudeCustom, 'utf8') === readFileSync(CUSTOM_SOURCE, 'utf8'));

  // Re-running installSkills always refreshes official SKILL.md, routing.md & playbooks.md while preserving user references/custom.md
  writeFileSync(claudeRouting, '# Stale Routing\n', 'utf8');
  writeFileSync(claudePlaybooks, '# Stale Playbooks\n', 'utf8');
  writeFileSync(claudeCustom, '# My Personal Overrides\n', 'utf8');
  const second = installSkills({ homeDir: fakeHome });
  check(
    'installSkills refreshes official SKILL.md, routing.md & playbooks.md while preserving user references/custom.md',
    second.filter((r) => r.action === 'updated').length === 3 &&
      second.filter((r) => r.playbooksAction === 'updated').length === 3 &&
      second.filter((r) => r.routingAction === 'updated').length === 3 &&
      second.filter((r) => r.customAction === 'kept').length === 3 &&
      readFileSync(claudeRouting, 'utf8') === readFileSync(ROUTING_SOURCE, 'utf8') &&
      readFileSync(claudePlaybooks, 'utf8') === readFileSync(PLAYBOOKS_SOURCE, 'utf8') &&
      readFileSync(claudeCustom, 'utf8') === '# My Personal Overrides\n',
  );

  const resetRes = installSkills({ homeDir: fakeHome, resetCustom: true });
  check(
    'installSkills with resetCustom restores starter references/custom.md',
    resetRes.filter((r) => r.customAction === 'reset').length === 3 &&
      readFileSync(claudeCustom, 'utf8') === readFileSync(CUSTOM_SOURCE, 'utf8'),
  );

  const st = statusSkills({ homeDir: fakeHome });
  check('statusSkills reports mounted clients, playbooks, routing, and custom override file accurately', st.filter((r) => r.installed && r.routingInstalled && r.playbooksInstalled && r.customInstalled).length === 3);

  const removed = uninstallSkills({ homeDir: fakeHome });
  check(
    'uninstallSkills removes every installed skill folder without leaving remnants when custom.md is untouched',
    removed.filter((r) => r.removed && !r.customPreserved).length === 3 &&
      !existsSync(join(fakeHome, '.claude', 'skills', 'harness-bus')) &&
      !existsSync(join(fakeHome, '.codex', 'skills', 'harness-bus')) &&
      !existsSync(join(fakeHome, '.agents', 'skills', 'harness-bus')),
  );

  // When user customized references/custom.md, default uninstall preserves it while removing official skill files; purgeCustom removes everything
  installSkills({ homeDir: fakeHome });
  writeFileSync(claudeCustom, '# User Personal Rules\nPrefer codex for Go.\n', 'utf8');
  const keepCustomRemoved = uninstallSkills({ homeDir: fakeHome });
  const claudeKeepRow = keepCustomRemoved.find((r) => r.id === 'claude');
  check(
    'uninstallSkills preserves customized references/custom.md by default while removing official skill files',
    claudeKeepRow?.removed === true &&
      claudeKeepRow?.customPreserved === true &&
      !existsSync(join(fakeHome, '.claude', 'skills', 'harness-bus', 'SKILL.md')) &&
      !existsSync(claudeRouting) &&
      !existsSync(claudePlaybooks) &&
      existsSync(claudeCustom) &&
      readFileSync(claudeCustom, 'utf8').includes('Prefer codex for Go.'),
    JSON.stringify(claudeKeepRow),
  );
  const purged = uninstallSkills({ homeDir: fakeHome, purgeCustom: true });
  check(
    'uninstallSkills with purgeCustom=true deletes customized references/custom.md and removes skill folder cleanly',
    purged.find((r) => r.id === 'claude')?.removed === true && !existsSync(join(fakeHome, '.claude', 'skills', 'harness-bus')),
  );
} finally {
  rmSync(fakeHome, { recursive: true, force: true });
}

// 3. Formatters & auth error hint
{
  const psText = formatPs({
    workspaces: [
      {
        id: 'ws-demo',
        label: 'demo',
        threads: [
          {
            id: 'auth',
            topic: 'auth',
            type: 'codex',
            model: 'gpt-6-sol',
            activeEffort: 'medium',
            busy: true,
            waiting: 0,
            activity: { phase: 'tool', elapsedMs: 12_400, idleMs: 400, openToolSummary: 'read src/auth.ts' },
          },
          {
            id: 'run-codex-aaa111',
            topic: null,
            ephemeral: true,
            type: 'codex',
            model: 'gpt-6-sol',
            busy: false,
            waiting: 0,
            alive: true,
          },
        ],
      },
    ],
  });
  const psAllText = formatPs(
    {
      workspaces: [
        {
          id: 'ws-demo',
          label: 'demo',
          threads: [
            { id: 'run-codex-aaa111', topic: null, ephemeral: true, type: 'codex', model: 'gpt-6-sol', busy: false, waiting: 0, alive: true },
          ],
        },
      ],
    },
    { all: true },
  );
  check(
    'formatPs shows model(effort), folds finished ephemeral threads by default, and reveals them with --all',
    psText.includes('1 个运行/排队中') &&
      psText.includes('RUNNING') &&
      psText.includes('gpt-6-sol(medium)') &&
      psText.includes('read src/auth.ts') &&
      !psText.includes('run-codex-aaa111') &&
      psText.includes('已折叠 1 条') &&
      psAllText.includes('run-codex-aaa111'),
    `${psText}\n---\n${psAllText}`,
  );

  const timedText = formatRunResult({
    cli: 'codex',
    model: 'gpt-6-sol',
    effort: 'medium',
    topic: 'auth',
    jobId: 'job-99',
    thread: 'ws-demo~auth',
    timedOut: true,
    running: true,
    tail: { phase: 'tool', elapsedMs: 90_000, toolCalls: 4, openToolSummary: 'npm test' },
  });
  check(
    'formatRunResult prints [cli / model(effort) / topic] and follow-up wait/tail commands',
    timedText.includes('[codex / gpt-6-sol(medium) / auth]') && timedText.includes('job-99') && timedText.includes('hbus wait job-99') && timedText.includes('hbus tail job-99'),
    timedText,
  );

  const fanoutText = formatFanoutResult({
    totalMs: 4200,
    succeeded: 1,
    running: 0,
    failed: 0,
    results: [
      { ok: true, cli: 'codex', model: 'gpt-6-sol', effort: 'high', role: 'reviewer', jobId: 'j-f1', metrics: { durationMs: 4000, toolCalls: 2 }, reply: { text: 'LGTM' } },
    ],
  });
  check('formatFanoutResult displays model(effort) in each branch header', fanoutText.includes('[codex/gpt-6-sol(high)/reviewer]'), fanoutText);

  const longScript = `node --input-type=module <<'NODE'\n${'console.log(1234567890);\n'.repeat(10)}NODE`;
  const toolsTail = formatTail(
    {
      jobId: 'j-t1',
      thread: 'ws-demo~rev',
      cli: 'codex',
      model: 'gpt-6.2-sol',
      effort: 'high',
      running: true,
      phase: 'thought',
      elapsedMs: 246_000,
      idleMs: 120_000,
      toolCalls: 1,
      thinkingChars: 4200,
      thinkingRecent60s: 380,
      lastThoughtMs: 4_000,
      thoughtTail: 'verifying edge case in scheduler timeout',
      openToolSummary: longScript,
      openToolMs: 5_000,
      recentTools: [{ id: 't1', status: 'completed', title: longScript }],
    },
    'tools',
  );
  const fullToolsTail = formatTail(
    {
      jobId: 'j-t1',
      thread: 'ws-demo~rev',
      running: false,
      elapsedMs: 1000,
      idleMs: 0,
      toolCalls: 1,
      recentTools: [{ id: 't1', status: 'completed', title: longScript }],
    },
    'tools',
    { full: true },
  );
  check(
    'formatTail clips multiline commands in tools mode, shows thinking activity, and keeps full commands with --full',
    toolsTail.includes('[codex / gpt-6.2-sol(high)]') &&
      toolsTail.includes('思考活跃度: 累计 4200 字') &&
      toolsTail.includes('近60s +380字') &&
      toolsTail.includes('verifying edge case in scheduler timeout') &&
      !toolsTail.includes('\nconsole.log(1234567890);') &&
      toolsTail.includes('…') &&
      fullToolsTail.includes('\nconsole.log(1234567890);'),
    toolsTail,
  );

  const truncText = formatRunResult({
    cli: 'codex',
    topic: 'auth',
    metrics: { durationMs: 1200, toolCalls: 1, context: { used: 78_000, size: 100_000, percent: 78.2 } },
    reply: { text: 'head...tail', omitted: 2500, file: '/tmp/full.md' },
  });
  check(
    'formatRunResult prints context usage percent and full reply path when fitReply omits characters',
    truncText.includes('上下文 78%') && truncText.includes('回复已自动头尾裁剪') && truncText.includes('/tmp/full.md'),
    truncText,
  );

  const hint = authFixHint('codex', 'Error: Authentication required');
  check('authFixHint produces clear human-friendly guidance on auth failures', Boolean(hint && hint.includes('codex') && hint.includes('hbus ui')));
  const mappedHint = authFixHint('qoder', 'Authentication required', { qoder: '运行 "qodercli login" 登录' });
  const noDupHint = authFixHint('qoder', 'Authentication required\n登录提示（qoder）：运行 "qodercli login" 登录');
  check(
    'authFixHint uses driver-specific hint map and avoids duplicating existing daemon login hints',
    Boolean(mappedHint && mappedHint.includes('qodercli login')) && noDupHint === null,
    JSON.stringify({ mappedHint, noDupHint }),
  );
  const listFormatted = formatList({
    clis: ['claude', 'codex', 'qoder'],
    cliStatus: [
      { type: 'claude', installed: true },
      { type: 'codex', installed: false },
      { type: 'qoder', installed: true },
    ],
    roles: [],
    workspaces: [
      {
        id: 'ws-1',
        threads: [{ id: 'auth', topic: 'auth', type: 'claude', key: 'ws-1~auth', context: { used: 76_000, size: 100_000, percent: 76 } }],
      },
    ],
    providers: [],
  });
  check(
    'formatList clearly separates installed/missing CLIs and surfaces thread context percentage',
    listFormatted.includes('已就绪工具 (2): claude, qoder') && listFormatted.includes('未安装工具 (1): codex') && listFormatted.includes('ctx=76%'),
    listFormatted,
  );
  check('padDisplay aligns CJK wide characters to exact terminal column width', displayWidth(padDisplay('算术引擎', 20)) === 20 && displayWidth(padDisplay('run-agy-ea6b8e', 20)) === 20);
  const midHigh = padDisplayMiddle('v5-gemini-4-carbon-high', 20);
  const midMed = padDisplayMiddle('v5-gemini-4-carbon-med', 20);
  const midCjk = padDisplayMiddle('极长中文工作线名称-高思考档', 20);
  check(
    'padDisplayMiddle preserves distinguishing tail suffixes and exact column width for ASCII and CJK',
    displayWidth(midHigh) === 20 &&
      displayWidth(midMed) === 20 &&
      displayWidth(midCjk) === 20 &&
      midHigh.trimEnd().endsWith('high') &&
      midMed.trimEnd().endsWith('med') &&
      midHigh !== midMed,
    JSON.stringify({ midHigh, midMed, midCjk }),
  );

  const modelsText = formatModels({
    cli: 'codex',
    catalog: {
      endpoint: { mode: 'custom', baseUrl: 'https://relay.example.test', models: { default: 'deepseek-reasoner' } },
      default: 'gpt-5.4',
      models: [
        { value: 'gpt-5.4', name: 'GPT-5.4' },
        { value: 'gpt-5.4-mini', name: 'gpt-5.4-mini' },
      ],
      effort: {
        current: 'high',
        options: [{ value: 'medium' }, { value: 'high' }],
      },
    },
    providers: [{ id: 'my-gw', name: 'My GW', types: ['codex', 'dsh'], models: ['custom-1'] }],
  });
  check(
    'formatModels renders endpoint mapping source, native models, default tag, effort options, and compatible providers',
    modelsText.includes('本机自定义映射') &&
      modelsText.includes('default→deepseek-reasoner') &&
      modelsText.includes('gpt-5.4 (GPT-5.4) [默认]') &&
      modelsText.includes('high[当前]') &&
      modelsText.includes('--provider my-gw'),
    modelsText,
  );

  const currentDefaultModels = formatModels({
    cli: 'codex',
    catalog: {
      default: null,
      current: 'gpt-6-sol',
      models: [
        { value: 'gpt-6-sol', name: 'gpt-6-sol', description: 'Fast balanced coding model' },
        { value: 'gpt-6.2-sol', name: 'gpt-6.2-sol' },
      ],
    },
  });
  check(
    'formatModels falls back to catalog.current for [默认] marker and displays native model description',
    currentDefaultModels.includes('默认模型: gpt-6-sol') &&
      currentDefaultModels.includes('gpt-6-sol [默认] — Fast balanced coding model'),
    currentDefaultModels,
  );
}

// 3b. Daily cached version check & update notice
{
  check(
    'compareSemver orders versions and prereleases accurately',
    compareSemver('2.0.1', '2.0.0') > 0 &&
      compareSemver('2.1.0', '2.0.9') > 0 &&
      compareSemver('2.0.0', '2.0.0-rc.1') > 0 &&
      compareSemver('2.0.0', '2.0.0') === 0,
  );

  const updDir = mkdtempSync(join(tmpdir(), 'hbus-upd-'));
  try {
    let fetchCalls = 0;
    const mockFetch = async () => {
      fetchCalls += 1;
      return { ok: true, json: async () => ({ version: '2.1.0' }) };
    };
    const t0 = 1_700_000_000_000;
    const firstCheck = await checkForUpdate({ currentVersion: '2.0.0', dataDir: updDir, now: t0, fetchImpl: mockFetch });
    check(
      'checkForUpdate detects newer version and caches it inside global/update-check.json',
      firstCheck.ok &&
        firstCheck.hasUpdate &&
        firstCheck.latest === '2.1.0' &&
        fetchCalls === 1 &&
        updateCacheFile(updDir) === join(updDir, 'global', 'update-check.json') &&
        existsSync(join(updDir, 'global', 'update-check.json')) &&
        !existsSync(join(updDir, 'update-check.json')),
    );

    const secondCheck = await checkForUpdate({ currentVersion: '2.0.0', dataDir: updDir, now: t0 + 60_000, fetchImpl: mockFetch });
    check('checkForUpdate uses 24h cache without hitting network again', secondCheck.ok && secondCheck.fromCache && secondCheck.hasUpdate && fetchCalls === 1);

    const notice = maybeNotifyUpdate({ currentVersion: '2.0.0', dataDir: updDir, command: 'list', asJson: false, now: t0 + 60_000, spawnBg: false });
    check('maybeNotifyUpdate emits friendly notice for human output when update is cached', Boolean(notice && notice.includes('2.1.0') && notice.includes('hbus upgrade')), String(notice));

    const jsonNotice = maybeNotifyUpdate({ currentVersion: '2.0.0', dataDir: updDir, command: 'list', asJson: true, now: t0 + 60_000, spawnBg: false });
    const upgradeNotice = maybeNotifyUpdate({ currentVersion: '2.0.0', dataDir: updDir, command: 'upgrade', asJson: false, now: t0 + 60_000, spawnBg: false });
    check('maybeNotifyUpdate suppresses notice on --json and upgrade commands', jsonNotice === null && upgradeNotice === null);

    const failCheck = await checkForUpdate({
      currentVersion: '2.0.0',
      dataDir: updDir,
      force: true,
      fetchImpl: async () => {
        throw new Error('offline');
      },
    });
    check('checkForUpdate degrades gracefully offline without throwing', failCheck.ok === false && /offline/.test(failCheck.error));
  } finally {
    rmSync(updDir, { recursive: true, force: true });
  }
}

// 4. End-to-end isolated CLI invocations against live isolated agentd
const isoEnv = { ...process.env };
delete isoEnv.HARNESS_BUS_MANAGED_AGENT;
delete isoEnv.HARNESS_BUS_MANAGED_TOKEN;
const runHbus = (args, extraEnv = {}) =>
  spawnSync(process.execPath, [HBUS_BIN, ...args], {
    encoding: 'utf8',
    env: { ...isoEnv, ...extraEnv },
    timeout: 20_000,
  });

try {
  const stoppedLogs = runHbus(['logs', '--json']);
  const stoppedLogsJson = stoppedLogs.status === 0 ? JSON.parse(stoppedLogs.stdout) : null;
  check('hbus logs does not spawn daemon when stopped', stoppedLogs.status === 0 && stoppedLogsJson?.running === false, stoppedLogs.stdout + stoppedLogs.stderr);

  const helpRes = runHbus(['--help']);
  check(
    'hbus --help exits 0 with subcommand reference including -C, HBUS_CWD, --sync-wait, --probe, recover, fanout --provider/--dir, effort, timeout, models, and upgrade',
    helpRes.status === 0 &&
      helpRes.stdout.includes('hbus run') &&
      helpRes.stdout.includes('hbus recover') &&
      helpRes.stdout.includes('--provider') &&
      helpRes.stdout.includes('--dir') &&
      helpRes.stdout.includes('-C') &&
      helpRes.stdout.includes('HBUS_CWD') &&
      helpRes.stdout.includes('--sync-wait') &&
      helpRes.stdout.includes('--probe') &&
      helpRes.stdout.includes('--effort') &&
      helpRes.stdout.includes('--timeout') &&
      helpRes.stdout.includes('hbus models') &&
      helpRes.stdout.includes('hbus upgrade') &&
      helpRes.stdout.includes('hbus init'),
  );

  const srcUpgrade = runHbus(['upgrade', '--json']);
  const srcUpgradeJson = srcUpgrade.status === 0 ? JSON.parse(srcUpgrade.stdout) : null;
  check('hbus upgrade safely skips npm overwrite when running inside source checkout', Boolean(srcUpgradeJson && srcUpgradeJson.skipped === 'source-checkout'), srcUpgrade.stdout + srcUpgrade.stderr);

  const blockedUpgrade = runHbus(['upgrade'], { HARNESS_BUS_MANAGED_AGENT: 'ws-x~child-1' });
  check('managed child agent cannot invoke hbus upgrade', blockedUpgrade.status !== 0 && /受管子代理不允许/.test(blockedUpgrade.stderr + blockedUpgrade.stdout));

  const blockedRestart = runHbus(['restart'], { HARNESS_BUS_MANAGED_AGENT: 'ws-x~child-1' });
  check('managed child agent cannot invoke hbus restart', blockedRestart.status !== 0 && /受管子代理不允许/.test(blockedRestart.stderr + blockedRestart.stdout));

  const blockedRecover = runHbus(['recover', 'core'], { HARNESS_BUS_MANAGED_AGENT: 'ws-x~child-1' });
  check('managed child agent cannot invoke hbus recover', blockedRecover.status !== 0 && /受管子代理不允许/.test(blockedRecover.stderr + blockedRecover.stdout));

  const missingRecover = runHbus(['recover']);
  check('hbus recover without target exits 2 cleanly', missingRecover.status === 2, missingRecover.stderr);

  const missingRoleShow = runHbus(['role', 'show']);
  check('hbus role show without id exits 2 cleanly without querying undefined', missingRoleShow.status === 2 && !/unknown role "undefined"/.test(missingRoleShow.stderr), missingRoleShow.stderr);

  const listRes = runHbus(['list', '--json']);
  const listJson = listRes.status === 0 ? JSON.parse(listRes.stdout) : null;
  check(
    'hbus list --json auto-starts isolated daemon and returns clis, installed/missing availability, and 6 built-in roles',
    Boolean(
      listJson &&
        listJson.clis?.length >= 6 &&
        Array.isArray(listJson.installedClis) &&
        Array.isArray(listJson.missingClis) &&
        Array.isArray(listJson.cliStatus) &&
        listJson.roles?.length >= 6,
    ),
    listRes.stderr,
  );

  // Seed log lines and verify `hbus logs -n 3` honors short -n flag
  const globalDir = join(process.env.AGENTD_DATA_DIR, 'global');
  mkdirSync(globalDir, { recursive: true });
  writeFileSync(join(globalDir, 'agentd.log'), Array.from({ length: 15 }, (_, i) => `line-${i + 1}`).join('\n') + '\n', 'utf8');
  const shortLogs = runHbus(['logs', '-n', '3', '--json']);
  const shortLogsJson = shortLogs.status === 0 ? JSON.parse(shortLogs.stdout) : null;
  check('hbus logs -n 3 returns exactly 3 lines', shortLogsJson?.lines?.length === 3, shortLogs.stdout);

  // Real-format jobId containing '~' must NOT crash with raw stack trace or misroute to thread error
  const missTail = runHbus(['tail', 'ws-demo~topic-mx7abc-9z8y']);
  check('hbus tail with real ~-containing jobId handles miss cleanly without raw stack trace', missTail.status === 1 && !/at AgentdClient\._onLine/.test(missTail.stderr), missTail.stderr + missTail.stdout);

  const missCancel = runHbus(['cancel', 'ws-demo~topic-mx7abc-9z8y']);
  check('hbus cancel with unknown ~-containing jobId exits cleanly without raw Node stack trace', missCancel.status === 1 && missCancel.stderr.includes('错误:') && !/at AgentdClient\._onLine/.test(missCancel.stderr), missCancel.stderr);

  const modelsOverview = runHbus(['models', '--json']);
  const modelsJson = modelsOverview.status === 0 ? JSON.parse(modelsOverview.stdout) : null;
  check('hbus models --json lists available CLIs and configured providers', Boolean(modelsJson && Array.isArray(modelsJson.clis) && modelsJson.clis.length >= 6 && Array.isArray(modelsJson.providers)), modelsOverview.stderr);

  const psRes = runHbus(['ps']);
  check('hbus ps exits 0 immediately with snapshot table', psRes.status === 0 && psRes.stdout.includes('Harness Bus 状态'));

  // hbus init with zero installed CLIs must not emit a fake Codex icebreaker
  const emptyInitEnv = {
    AGENTD_NODE_MODULES: join(process.env.AGENTD_DATA_DIR, 'empty-nm'),
    AGENTD_BIN_PATH: '',
    AGY_BIN: '',
    GROK_BIN: '',
    QODERCLI_BIN: '',
    HOME: join(process.env.AGENTD_DATA_DIR, 'empty-home'),
    USERPROFILE: join(process.env.AGENTD_DATA_DIR, 'empty-home'),
    APPDATA: join(process.env.AGENTD_DATA_DIR, 'empty-appdata'),
    LOCALAPPDATA: join(process.env.AGENTD_DATA_DIR, 'empty-localappdata'),
  };
  mkdirSync(emptyInitEnv.HOME, { recursive: true });
  const initZero = runHbus(['init', '--json'], emptyInitEnv);
  const initZeroJson = initZero.status === 0 ? JSON.parse(initZero.stdout) : null;
  check(
    'hbus init emits icebreaker=null instead of fake codex prompt when zero CLIs are ready',
    Boolean(initZeroJson && Array.isArray(initZeroJson.readyClis) && initZeroJson.readyClis.length === 0 && initZeroJson.icebreaker === null),
    initZero.stdout + initZero.stderr,
  );

  // HBUS_CWD env var scopes list/ps cleanly without requiring repeated --cwd
  const subDir = mkdtempSync(join(tmpdir(), 'hbus-cwd-'));
  try {
    const envList = runHbus(['list', '--json'], { HBUS_CWD: subDir });
    const envListJson = envList.status === 0 ? JSON.parse(envList.stdout) : null;
    check('HBUS_CWD environment variable works with hbus list without --cwd flag', envList.status === 0 && Array.isArray(envListJson?.workspaces), envList.stderr);
  } finally {
    rmSync(subDir, { recursive: true, force: true });
  }

  // Provider add via CLI (dialogue-direct capability) never echoes raw secret
  const addProv = runHbus([
    'provider',
    'add',
    '--id',
    'cli-test-gw',
    '--name',
    'CLI GW',
    '--openai',
    'https://api.example.test/v1',
    '--api-key',
    'sk-test-1234567890abcdef',
    '--models',
    'gpt-test',
    '--types',
    'codex',
  ]);
  check(
    'hbus provider add saves provider cleanly without echoing raw API key',
    addProv.status === 0 && !addProv.stdout.includes('sk-test-1234567890abcdef') && addProv.stdout.includes('hbus ui'),
    `${addProv.stdout}\n${addProv.stderr}`,
  );

  // Managed child agent is blocked from mutating providers or stopping daemon
  const blockedProv = runHbus(
    ['provider', 'remove', 'cli-test-gw'],
    { HARNESS_BUS_MANAGED_AGENT: 'ws-x~child-1' },
  );
  check('managed child agent cannot mutate providers via hbus CLI', blockedProv.status !== 0 && /not allowed/.test(blockedProv.stderr + blockedProv.stdout));

  const rmProv = runHbus(['provider', 'remove', 'cli-test-gw']);
  check('user/host agent can remove provider via hbus CLI', rmProv.status === 0);
} finally {
  runHbus(['stop']);
}

console.log(process.exitCode ? '\n=> ✗ CLI TESTS BROKEN' : '\n=> ✓ CLI TESTS OK');
process.exit(process.exitCode ?? 0);
