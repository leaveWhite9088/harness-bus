import '../lib/isolate.mjs';
import { spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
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
  formatProviderDiscover,
  formatProviderList,
  formatProviderShow,
  formatProviderTest,
  formatPs,
  formatRunResult,
  formatSkillInstallLines,
  formatSkillStatusLines,
  formatTail,
  installSkills,
  maybeNotifyUpdate,
  padDisplay,
  padDisplayMiddle,
  parseArgv,
  parseContextMap,
  parseContextSize,
  parseRoleMarkdown,
  providerHelpText,
  skillTargets,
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
  const provBools = parseArgv(['provider', 'add', '--discover', '--test', 'my-gw', '--api-key-stdin']);
  const fanAsync = parseArgv(['fanout', '--targets', 'codex,dsh', '--sync-wait', '0', 'check all']);
  check(
    'parseArgv supports -C / -C=, --sync-wait, --full, --probe, fanout --sync-wait 0, and provider boolean flags without eating positionals',
    shortC.flags.cwd === '/tmp/sub' &&
      shortC.flags['sync-wait'] === '45' &&
      shortC.positionals.join('|') === 'run|hello' &&
      shortCEq.flags.cwd === '/tmp/sub2' &&
      tailFull.flags.full === true &&
      docProbe.flags.probe === true &&
      docProbe.positionals.join('|') === 'doctor|codex' &&
      provBools.flags.discover === true &&
      provBools.flags.test === true &&
      provBools.flags['api-key-stdin'] === true &&
      provBools.positionals.join('|') === 'provider|add|my-gw' &&
      fanAsync.flags['sync-wait'] === '0' &&
      fanAsync.positionals.join('|') === 'fanout|check all',
    JSON.stringify({ shortC, shortCEq, tailFull, docProbe, provBools, fanAsync }),
  );
  // Batch 1 #9: upgrade restarts daemon before running new init and only falls back to in-process installSkills on spawn error
  const lifecycleSrc = readFileSync(join(ROOT, 'cli', 'lifecycle.mjs'), 'utf8');
  const upgBlock = lifecycleSrc.slice(lifecycleSrc.indexOf("if (cmd === 'upgrade'"), lifecycleSrc.indexOf("if (cmd === 'uninstall')"));
  const restartIdx = upgBlock.indexOf("winCmdSpec(hbusBin, [...hbusEntryArgs, 'restart'])");
  const initIdx = upgBlock.indexOf('winCmdSpec(hbusBin, [...hbusEntryArgs, ...initArgs])');
  const installFallbackBlock = upgBlock.slice(upgBlock.indexOf('if (initRun.error)'), upgBlock.indexOf('const okMsg ='));
  check(
    'Batch 1 #9 & Batch 3 #6: hbus upgrade restarts daemon before running new init, avoids shell:true, skips local entry on source checkout, only falls back to installSkills on spawn error, and propagates non-zero init exit',
    restartIdx > 0 &&
      initIdx > restartIdx &&
      !upgBlock.includes('shell:') &&
      upgBlock.includes('installPrefix !== null && existsSync(localHbusEntry)') &&
      installFallbackBlock.includes('installSkills(') &&
      installFallbackBlock.indexOf('installSkills(') < installFallbackBlock.indexOf('else if') &&
      installFallbackBlock.includes('return exitCode;'),
    JSON.stringify({ restartIdx, initIdx }),
  );

  // Role Markdown frontmatter & heading parser (agent-assisted role import from user .md file)
  const fmParsed = parseRoleMarkdown(
    '---\nname: 安全审计员\nrole: 专注鉴权与注入漏洞\ncli: claude\nmodel: claude-opus-4-6\ndir: packages/api\n---\n\n只读审查，列出高危问题。\n',
    { filePath: '/tmp/sec-auditor.md' },
  );
  const plainParsed = parseRoleMarkdown('# 前端架构师\n\n保持组件单一职责。\n', { filePath: '/tmp/fe-arch.md' });
  check(
    'parseRoleMarkdown extracts YAML frontmatter, strips duplicate frontmatter, and falls back to filename id + H1 heading',
    fmParsed.id === 'sec-auditor' &&
      fmParsed.name === '安全审计员' &&
      fmParsed.role === '专注鉴权与注入漏洞' &&
      fmParsed.type === 'claude' &&
      fmParsed.model === 'claude-opus-4-6' &&
      fmParsed.dir === 'packages/api' &&
      fmParsed.prompt === '只读审查，列出高危问题。' &&
      !fmParsed.prompt.includes('---') &&
      plainParsed.id === 'fe-arch' &&
      plainParsed.name === '前端架构师' &&
      plainParsed.prompt.includes('保持组件单一职责'),
    JSON.stringify({ fmParsed, plainParsed }),
  );
  check(
    'parseContextSize and parseContextMap parse K/M suffixes, exact integers, and clear values',
    parseContextSize('200k') === 200_000 &&
      parseContextSize('1M') === 1_000_000 &&
      parseContextSize('128000') === 128_000 &&
      parseContextSize('0') === 0 &&
      JSON.stringify(parseContextMap('glm-4.7=200k,gpt-5=1m,old=0')) === JSON.stringify({ 'glm-4.7': 200_000, 'gpt-5': 1_000_000, old: 0 }),
  );
  let badCtxErr = '';
  try {
    parseContextMap('broken-entry');
  } catch (e) {
    badCtxErr = e.message;
  }
  check('parseContextMap rejects malformed entries with actionable error', /格式无效/.test(badCtxErr), badCtxErr);
  const provListText = formatProviderList({
    providers: [
      {
        id: 'relay-1',
        name: 'My Relay',
        keyHint: '…9999',
        endpoints: { openai: 'https://relay.test/v1' },
        models: ['glm-4.7'],
        contexts: { 'glm-4.7': 200_000 },
        types: ['codex', 'dsh'],
        usedBy: [],
      },
    ],
    clis: [{ type: 'codex', label: 'Codex', protocol: 'openai', protocols: ['openai'], scope: 'process' }],
  });
  check(
    'formatProviderList shows endpoints, contexts, keyHint, and CLI protocol matrix',
    provListText.includes('relay-1') &&
      provListText.includes('https://relay.test/v1') &&
      provListText.includes('glm-4.7(200K)') &&
      provListText.includes('…9999') &&
      provListText.includes('协议: openai'),
    provListText,
  );
  const provTestText = formatProviderTest({
    id: 'relay-1',
    model: 'glm-4.7',
    endpoints: { openai: { ok: true, status: 200, detail: 'answered', ms: 180 } },
    results: [
      { type: 'codex', ok: true, detail: 'answered through the provider', ms: 1200 },
      { type: 'claude', ok: false, skipped: 'needs an anthropic endpoint', detail: 'needs an anthropic endpoint', ms: 0 },
    ],
  });
  check(
    'formatProviderTest renders readable endpoint precheck and per-CLI results',
    provTestText.includes('接口预检') &&
      provTestText.includes('HTTP 200') &&
      provTestText.includes('工具实测 (1/1 通过') &&
      provTestText.includes('跳过: needs an anthropic endpoint'),
    provTestText,
  );
  const provShowText = formatProviderShow({
    id: 'relay-1',
    name: 'My Relay',
    keyHint: '…9999',
    endpoints: { openai: 'https://relay.test/v1' },
    models: ['glm-4.7'],
    contexts: { 'glm-4.7': 200_000 },
    support: [{ type: 'codex', label: 'Codex', supported: true, enabled: true, protocol: 'openai', reason: null }],
    usedBy: ['ws-a~topic'],
  });
  check(
    'formatProviderShow renders contexts, CLI support matrix, and active thread usage',
    provShowText.includes('上下文 200K') && provShowText.includes('可用 (openai)') && provShowText.includes('ws-a~topic'),
    provShowText,
  );
  const provDiscText = formatProviderDiscover(
    { models: ['glm-4.7'], contexts: { 'glm-4.7': 200_000 }, errors: {} },
    { endpoints: { openai: 'https://relay.test/v1' } },
  );
  check(
    'formatProviderDiscover renders discovered models and context sizes',
    provDiscText.includes('发现模型 (1)') && provDiscText.includes('glm-4.7') && provDiscText.includes('[200K]'),
    provDiscText,
  );
  check(
    'providerHelpText documents discover, update, show, and key input options',
    providerHelpText().includes('hbus provider discover') &&
      providerHelpText().includes('hbus provider update') &&
      providerHelpText().includes('--api-key-env'),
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

  // Batch 3 #9: skillTargets includes dsh & mcode (11 total targets) and respects custom home env vars
  const customEnv = {
    CLAUDE_CONFIG_DIR: join(fakeHome, 'env-claude'),
    CODEX_HOME: join(fakeHome, 'env-codex'),
    DSH_HOME: join(fakeHome, 'env-dsh'),
    KIMI_CODE_HOME: join(fakeHome, 'env-kimi'),
    MINIMAX_DATA_DIR: join(fakeHome, 'env-mcode'),
    PI_CODING_AGENT_DIR: join(fakeHome, 'env-pi-agent'),
    STEP_CODING_AGENT_DIR: join(fakeHome, 'env-stepcode', 'agent'),
    XDG_CONFIG_HOME: join(fakeHome, 'env-xdg'),
  };
  mkdirSync(customEnv.DSH_HOME, { recursive: true });
  mkdirSync(customEnv.MINIMAX_DATA_DIR, { recursive: true });
  mkdirSync(customEnv.CLAUDE_CONFIG_DIR, { recursive: true });
  mkdirSync(customEnv.STEP_CODING_AGENT_DIR, { recursive: true });
  const envTargets = skillTargets(fakeHome, customEnv);
  const envInstall = installSkills({ homeDir: fakeHome, env: customEnv });
  check(
    'skillTargets covers dsh, mcode and stepcode (12 targets total) and honors custom CLI home env vars',
    envTargets.length === 12 &&
      envTargets.some((t) => t.id === 'dsh' && t.skillDir === join(customEnv.DSH_HOME, 'skills', 'harness-bus')) &&
      envTargets.some((t) => t.id === 'mcode' && t.skillDir === join(customEnv.MINIMAX_DATA_DIR, 'skills', 'harness-bus')) &&
      envTargets.some((t) => t.id === 'claude' && t.skillDir === join(customEnv.CLAUDE_CONFIG_DIR, 'skills', 'harness-bus')) &&
      envTargets.some((t) => t.id === 'opencode' && t.skillDir === join(customEnv.XDG_CONFIG_HOME, 'opencode', 'skills', 'harness-bus')) &&
      envTargets.some((t) => t.id === 'pi' && t.skillDir === join(customEnv.PI_CODING_AGENT_DIR, 'skills', 'harness-bus')) &&
      envTargets.some((t) => t.id === 'stepcode' && t.skillDir === join(customEnv.STEP_CODING_AGENT_DIR, 'skills', 'harness-bus')) &&
      existsSync(join(customEnv.DSH_HOME, 'skills', 'harness-bus', 'SKILL.md')) &&
      existsSync(join(customEnv.MINIMAX_DATA_DIR, 'skills', 'harness-bus', 'SKILL.md')) &&
      existsSync(join(customEnv.STEP_CODING_AGENT_DIR, 'skills', 'harness-bus', 'SKILL.md')) &&
      envInstall.some((r) => r.id === 'dsh' && r.installed) &&
      envInstall.some((r) => r.id === 'mcode' && r.installed) &&
      envInstall.some((r) => r.id === 'stepcode' && r.installed),
    JSON.stringify(envTargets.map((t) => [t.id, t.skillDir])),
  );
} finally {
  rmSync(fakeHome, { recursive: true, force: true });
}

// 2b. Drift fixes (issue #49): agy global root, qoder/stepcode env overrides, legacy agy migration, skipped-target visibility
{
  const driftHome = mkdtempSync(join(tmpdir(), 'hbus-drift-'));
  try {
    const agyTarget = skillTargets(driftHome, {}).find((t) => t.id === 'agy');
    check(
      'agy target follows the 1.5.x global discovery root ~/.gemini/config instead of the retired antigravity dir',
      agyTarget?.detectDir === join(driftHome, '.gemini', 'config') &&
        agyTarget?.skillDir === join(driftHome, '.gemini', 'config', 'skills', 'harness-bus') &&
        agyTarget?.legacy?.skillDir === join(driftHome, '.gemini', 'antigravity', 'skills', 'harness-bus'),
      JSON.stringify(agyTarget),
    );

    const qoderEnv = skillTargets(driftHome, { QODER_CONFIG_DIR: join(driftHome, 'qoder-cfg'), QODER_HOME: join(driftHome, 'qoder-home') }).find((t) => t.id === 'qoder');
    check(
      'qoder target honours QODER_CONFIG_DIR and ignores QODER_HOME',
      qoderEnv?.skillDir === join(driftHome, 'qoder-cfg', 'skills', 'harness-bus'),
      qoderEnv?.skillFile ?? '',
    );

    const stepOverride = skillTargets(driftHome, { STEP_CODING_AGENT_DIR: join(driftHome, 'sc', 'agent') }).find((t) => t.id === 'stepcode');
    const stepDefault = skillTargets(driftHome, {}).find((t) => t.id === 'stepcode');
    check(
      'stepcode target writes into <agentDir>/skills when STEP_CODING_AGENT_DIR is set and keeps ~/.stepcode/skills otherwise',
      stepOverride?.skillDir === join(driftHome, 'sc', 'agent', 'skills', 'harness-bus') &&
        stepDefault?.skillDir === join(driftHome, '.stepcode', 'skills', 'harness-bus'),
      JSON.stringify([stepOverride?.skillDir, stepDefault?.skillDir]),
    );

    // Legacy agy dir holding a customized custom.md: migrate it into the new root, then drop the hbus-owned leftovers.
    const legacyDir = join(driftHome, '.gemini', 'antigravity', 'skills', 'harness-bus');
    const newCustom = join(driftHome, '.gemini', 'config', 'skills', 'harness-bus', 'references', 'custom.md');
    mkdirSync(join(legacyDir, 'references'), { recursive: true });
    mkdirSync(join(driftHome, '.gemini', 'config'), { recursive: true });
    writeFileSync(join(legacyDir, 'SKILL.md'), 'legacy skill\n', 'utf8');
    writeFileSync(join(legacyDir, 'references', 'routing.md'), 'legacy routing\n', 'utf8');
    writeFileSync(join(legacyDir, 'references', 'custom.md'), '# My agy overrides\n', 'utf8');
    const migrated = installSkills({ homeDir: driftHome, env: {} }).find((r) => r.id === 'agy');
    check(
      'installSkills migrates a customized legacy agy custom.md into the new root and removes the legacy copy',
      migrated?.legacyAction === 'migrated' && readFileSync(newCustom, 'utf8') === '# My agy overrides\n' && !existsSync(legacyDir),
      JSON.stringify(migrated),
    );

    // When the new root already holds its own customization, the legacy custom.md is preserved instead of deleted.
    mkdirSync(join(legacyDir, 'references'), { recursive: true });
    writeFileSync(join(legacyDir, 'references', 'custom.md'), '# Newer legacy overrides\n', 'utf8');
    writeFileSync(newCustom, '# Existing new overrides\n', 'utf8');
    const kept = installSkills({ homeDir: driftHome, env: {} }).find((r) => r.id === 'agy');
    check(
      'installSkills keeps a legacy custom.md when the new root already holds a different customization',
      kept?.legacyAction === 'kept-custom' &&
        readFileSync(newCustom, 'utf8') === '# Existing new overrides\n' &&
        existsSync(join(legacyDir, 'references', 'custom.md')),
      JSON.stringify(kept),
    );

    const rows = installSkills({ homeDir: driftHome, env: {} });
    const skippedIds = rows.filter((r) => r.action === 'skipped').map((r) => r.id);
    const installLines = formatSkillInstallLines(rows);
    check(
      'init skill section ends with a summary line naming every skipped target',
      skippedIds.length > 0 &&
        installLines.at(-1)?.includes(`已跳过 ${skippedIds.length} 个未探测到的目标`) &&
        skippedIds.every((id) => installLines.at(-1)?.includes(id)),
      installLines.join(' | '),
    );
    const statusLines = formatSkillStatusLines(statusSkills({ homeDir: driftHome, env: {} }));
    check(
      'doctor skill section lists all 12 targets and marks the undetected ones',
      statusLines.length === 12 && statusLines.filter((l) => l.includes('未探测到')).length === skippedIds.length,
      statusLines.join(' | '),
    );
  } finally {
    rmSync(driftHome, { recursive: true, force: true });
  }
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

  const reconPs = formatPs({
    workspaces: [
      {
        id: 'ws-demo',
        label: 'demo',
        threads: [
          {
            id: 'codex-net',
            topic: 'codex-net',
            type: 'codex',
            model: 'gpt-6.2-sol',
            busy: true,
            waiting: 0,
            activity: {
              phase: 'reconnecting',
              elapsedMs: 90_000,
              idleMs: 80_000,
              upstreamRetry: { count: 2, at: Date.now(), message: 'Reconnecting... 2/5 — tls handshake eof', willRetry: true },
            },
          },
        ],
      },
    ],
  });
  const reconTail = formatTail(
    {
      jobId: 'j-recon-1',
      thread: 'ws-demo~codex-net',
      cli: 'codex',
      running: true,
      phase: 'reconnecting',
      elapsedMs: 90_000,
      idleMs: 80_000,
      toolCalls: 1,
      upstreamRetry: { count: 2, at: Date.now(), message: 'Reconnecting... 2/5 — tls handshake eof', willRetry: true },
    },
    'tools',
  );
  check(
    'formatPs and formatTail display upstream reconnect count and cause clearly',
    reconPs.includes('reconnecting') &&
      reconPs.includes('重连(2)') &&
      reconTail.includes('运行中(reconnecting)') &&
      reconTail.includes('上游重连中 (第 2 次): Reconnecting... 2/5 — tls handshake eof'),
    `${reconPs}\n---\n${reconTail}`,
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
const runHbus = (args, extraEnv = {}, opts = {}) =>
  spawnSync(process.execPath, [HBUS_BIN, ...args], {
    encoding: 'utf8',
    env: { ...isoEnv, ...extraEnv },
    ...(opts.input !== undefined ? { input: opts.input } : {}),
    timeout: 20_000,
  });

const runHbusAsync = (args, extraEnv = {}, opts = {}) =>
  new Promise((resolveRun) => {
    const child = spawn(process.execPath, [HBUS_BIN, ...args], {
      env: { ...isoEnv, ...extraEnv },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));
    if (opts.input !== undefined) child.stdin.end(opts.input);
    else child.stdin.end();
    const timer = setTimeout(() => child.kill(), 20_000);
    child.once('close', (code) => {
      clearTimeout(timer);
      resolveRun({ status: code ?? 1, stdout, stderr });
    });
  });

try {
  const stoppedLogs = runHbus(['logs', '--json']);
  const stoppedLogsJson = stoppedLogs.status === 0 ? JSON.parse(stoppedLogs.stdout) : null;
  check('hbus logs does not spawn daemon when stopped', stoppedLogs.status === 0 && stoppedLogsJson?.running === false, stoppedLogs.stdout + stoppedLogs.stderr);

  const helpRes = runHbus(['--help']);
  const threadHelpRes = runHbus(['thread', '--help']);
  check(
    'hbus --help and hbus thread --help list unified thread subcommands (recover/transcript/queue) and core flags',
    helpRes.status === 0 &&
      helpRes.stdout.includes('hbus run') &&
      helpRes.stdout.includes('hbus thread <show|update|reset|probe|recover|transcript|queue>') &&
      !helpRes.stdout.includes('  hbus recover ') &&
      !helpRes.stdout.includes('  hbus transcript ') &&
      !helpRes.stdout.includes('  hbus queue ') &&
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
      helpRes.stdout.includes('hbus init') &&
      threadHelpRes.status === 0 &&
      threadHelpRes.stdout.includes('hbus thread recover') &&
      threadHelpRes.stdout.includes('hbus thread transcript') &&
      threadHelpRes.stdout.includes('hbus thread queue'),
  );

  const srcUpgrade = runHbus(['upgrade', '--json']);
  const srcUpgradeJson = srcUpgrade.status === 0 ? JSON.parse(srcUpgrade.stdout) : null;
  check('hbus upgrade safely skips npm overwrite when running inside source checkout', Boolean(srcUpgradeJson && srcUpgradeJson.skipped === 'source-checkout'), srcUpgrade.stdout + srcUpgrade.stderr);

  const blockedUpgrade = runHbus(['upgrade'], { HARNESS_BUS_MANAGED_AGENT: 'ws-x~child-1' });
  check('managed child agent cannot invoke hbus upgrade', blockedUpgrade.status !== 0 && /受管子代理不允许/.test(blockedUpgrade.stderr + blockedUpgrade.stdout));

  const blockedRestart = runHbus(['restart'], { HARNESS_BUS_MANAGED_AGENT: 'ws-x~child-1' });
  check('managed child agent cannot invoke hbus restart', blockedRestart.status !== 0 && /受管子代理不允许/.test(blockedRestart.stderr + blockedRestart.stdout));

  const blockedRecover = runHbus(['thread', 'recover', 'core'], { HARNESS_BUS_MANAGED_AGENT: 'ws-x~child-1' });
  check('managed child agent cannot invoke hbus thread recover', blockedRecover.status !== 0 && /受管子代理不允许/.test(blockedRecover.stderr + blockedRecover.stdout));

  const missingRecover = runHbus(['thread', 'recover']);
  const missingTranscript = runHbus(['thread', 'transcript']);
  const missingQueue = runHbus(['thread', 'queue']);
  const legacyRemoved = [runHbus(['recover']), runHbus(['transcript']), runHbus(['queue'])];
  check(
    'unified hbus thread recover/transcript/queue validate missing targets and removed legacy top-level commands exit 2',
    missingRecover.status === 2 &&
      missingTranscript.status === 2 &&
      missingQueue.status === 2 &&
      legacyRemoved.every((r) => r.status === 2 && /未知子命令/.test(r.stderr)),
    JSON.stringify({
      missing: [missingRecover.status, missingTranscript.status, missingQueue.status],
      legacy: legacyRemoved.map((r) => [r.status, r.stderr.trim()]),
    }),
  );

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

  // Provider CLI subcommand help
  const provHelp = runHbus(['provider', '--help']);
  const provHelpAlt = runHbus(['help', 'provider']);
  check(
    'hbus provider --help and hbus help provider display detailed provider usage',
    provHelp.status === 0 &&
      provHelpAlt.status === 0 &&
      provHelp.stdout.includes('hbus provider discover') &&
      provHelp.stdout.includes('hbus provider update') &&
      provHelp.stdout.includes('--api-key-stdin') &&
      provHelpAlt.stdout === provHelp.stdout,
    provHelp.stdout + provHelp.stderr,
  );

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
    '--contexts',
    'gpt-test=200k',
    '--types',
    'codex',
  ]);
  check(
    'hbus provider add saves provider cleanly without echoing raw API key',
    addProv.status === 0 &&
      !addProv.stdout.includes('sk-test-1234567890abcdef') &&
      addProv.stdout.includes('hbus ui') &&
      addProv.stdout.includes('gpt-test(200K)'),
    `${addProv.stdout}\n${addProv.stderr}`,
  );

  const showProv = runHbus(['provider', 'show', 'cli-test-gw']);
  check(
    'hbus provider show renders detailed provider view without raw secret',
    showProv.status === 0 &&
      showProv.stdout.includes('https://api.example.test/v1') &&
      showProv.stdout.includes('上下文 200K') &&
      showProv.stdout.includes('…cdef') &&
      !showProv.stdout.includes('sk-test-1234567890abcdef'),
    showProv.stdout + showProv.stderr,
  );

  // Mock remote relay server for discover / add --discover / incremental update
  const KEY_ONE = 'sk-test-mockrelay-1111aaaa';
  const KEY_TWO = 'sk-test-mockrelay-2222bbbb';
  const mockServer = createServer((req, res) => {
    const auth = req.headers.authorization || '';
    const xKey = req.headers['x-api-key'] || '';
    const okAuth = auth === `Bearer ${KEY_ONE}` || auth === `Bearer ${KEY_TWO}` || xKey === KEY_ONE || xKey === KEY_TWO;
    if (!okAuth) {
      res.writeHead(401, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ error: { message: `bad key ${auth || xKey}` } }));
    }
    if (req.url === '/v1/models' || req.url?.startsWith('/anthropic/v1/models')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(
        JSON.stringify({
          data: [
            { id: 'glm-4.7', context_length: 200_000 },
            { id: 'deepseek-r1', context_window: 128_000 },
          ],
        }),
      );
    }
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { message: 'not found' } }));
  });
  await new Promise((r) => mockServer.listen(0, '127.0.0.1', r));
  const mockBase = `http://127.0.0.1:${mockServer.address().port}`;
  try {
    const discBefore = await runHbusAsync(
      ['provider', 'discover', '--base-url', `${mockBase}/v1`, '--api-key-env', 'MOCK_RELAY_KEY', '--json'],
      { MOCK_RELAY_KEY: KEY_ONE },
    );
    const discBeforeJson = discBefore.status === 0 ? JSON.parse(discBefore.stdout) : null;
    check(
      'hbus provider discover probes remote models and contexts via --base-url and --api-key-env',
      discBefore.status === 0 &&
        discBeforeJson?.models?.includes('glm-4.7') &&
        discBeforeJson?.contexts?.['glm-4.7'] === 200_000 &&
        !discBefore.stdout.includes(KEY_ONE),
      discBefore.stdout + discBefore.stderr,
    );

    const badKeyDisc = await runHbusAsync(['provider', 'discover', '--openai', `${mockBase}/v1`, '--api-key', 'sk-test-wrongsecret9999']);
    check(
      'hbus provider discover fails non-zero on 401 and scrubs raw secret from error output',
      badKeyDisc.status === 1 && !badKeyDisc.stdout.includes('sk-test-wrongsecret9999') && !badKeyDisc.stderr.includes('sk-test-wrongsecret9999'),
      badKeyDisc.stdout + badKeyDisc.stderr,
    );

    const addAuto = await runHbusAsync(
      ['provider', 'add', '--name', 'My Relay', '--base-url', `${mockBase}/v1`, '--api-key-stdin', '--discover', '--json'],
      {},
      { input: `${KEY_ONE}\n` },
    );
    const addAutoJson = addAuto.status === 0 ? JSON.parse(addAuto.stdout) : null;
    check(
      'hbus provider add supports auto-slug, --base-url, --api-key-stdin, and --discover',
      addAuto.status === 0 &&
        addAutoJson?.id === 'my-relay' &&
        addAutoJson?.keyHint === '…aaaa' &&
        addAutoJson?.models?.includes('glm-4.7') &&
        addAutoJson?.models?.includes('deepseek-r1') &&
        addAutoJson?.contexts?.['glm-4.7'] === 200_000 &&
        !addAuto.stdout.includes(KEY_ONE),
      addAuto.stdout + addAuto.stderr,
    );

    const updPatch = await runHbusAsync(
      [
        'provider',
        'update',
        'my-relay',
        '--anthropic',
        `${mockBase}/anthropic`,
        '--add-models',
        'gpt-5',
        '--remove-models',
        'deepseek-r1',
        '--contexts',
        'gpt-5=1m',
        '--api-key-env',
        'MOCK_RELAY_KEY_2',
        '--json',
      ],
      { MOCK_RELAY_KEY_2: KEY_TWO },
    );
    const updPatchJson = updPatch.status === 0 ? JSON.parse(updPatch.stdout) : null;
    check(
      'hbus provider update merges endpoints, models, contexts, and rotates key without wiping existing fields',
      updPatch.status === 0 &&
        updPatchJson?.endpoints?.openai === `${mockBase}/v1` &&
        updPatchJson?.endpoints?.anthropic === `${mockBase}/anthropic` &&
        updPatchJson?.keyHint === '…bbbb' &&
        updPatchJson?.models?.includes('glm-4.7') &&
        updPatchJson?.models?.includes('gpt-5') &&
        !updPatchJson?.models?.includes('deepseek-r1') &&
        updPatchJson?.contexts?.['glm-4.7'] === 200_000 &&
        updPatchJson?.contexts?.['gpt-5'] === 1_000_000 &&
        !updPatch.stdout.includes(KEY_TWO),
      updPatch.stdout + updPatch.stderr,
    );

    const updClearEp = await runHbusAsync(['provider', 'update', 'my-relay', '--clear-openai', '--json']);
    const updClearEpJson = updClearEp.status === 0 ? JSON.parse(updClearEp.stdout) : null;
    check(
      'hbus provider update --clear-openai drops only openai endpoint while keeping key and anthropic endpoint',
      updClearEp.status === 0 &&
        !updClearEpJson?.endpoints?.openai &&
        updClearEpJson?.endpoints?.anthropic === `${mockBase}/anthropic` &&
        updClearEpJson?.keyHint === '…bbbb',
      updClearEp.stdout + updClearEp.stderr,
    );

    // Batch 2 #4: hbus provider update --discover merges newly discovered models instead of discarding them
    const updReDiscover = await runHbusAsync(['provider', 'update', 'my-relay', '--openai', `${mockBase}/v1`, '--discover', '--json']);
    const updReDiscoverJson = updReDiscover.status === 0 ? JSON.parse(updReDiscover.stdout) : null;
    check(
      'Batch 2 #4: hbus provider update --discover merges newly discovered remote models into provider.models',
      updReDiscover.status === 0 &&
        updReDiscoverJson?.models?.includes('glm-4.7') &&
        updReDiscoverJson?.models?.includes('gpt-5') &&
        updReDiscoverJson?.models?.includes('deepseek-r1'),
      updReDiscover.stdout + updReDiscover.stderr,
    );

    const discSaved = await runHbusAsync(['provider', 'discover', 'my-relay', '--json']);
    const discSavedJson = discSaved.status === 0 ? JSON.parse(discSaved.stdout) : null;
    check(
      'hbus provider discover <id> reuses stored endpoint and key cleanly',
      discSaved.status === 0 && discSavedJson?.models?.includes('glm-4.7'),
      discSaved.stdout + discSaved.stderr,
    );

    const rmAuto = await runHbusAsync(['provider', 'remove', 'my-relay']);
    check('hbus provider remove deletes auto-created relay cleanly', rmAuto.status === 0, rmAuto.stderr);
  } finally {
    await new Promise((r) => mockServer.close(r));
  }

  // Managed child agent is blocked from mutating or discovering providers
  const blockedProv = runHbus(
    ['provider', 'remove', 'cli-test-gw'],
    { HARNESS_BUS_MANAGED_AGENT: 'ws-x~child-1' },
  );
  const blockedDisc = runHbus(
    ['provider', 'discover', 'cli-test-gw'],
    { HARNESS_BUS_MANAGED_AGENT: 'ws-x~child-1' },
  );
  check(
    'managed child agent cannot mutate or discover providers via hbus CLI',
    blockedProv.status !== 0 &&
      /not allowed|requires a valid managed token/.test(blockedProv.stderr + blockedProv.stdout) &&
      blockedDisc.status !== 0 &&
      /not allowed|requires a valid managed token/.test(blockedDisc.stderr + blockedDisc.stdout),
  );

  const rmProv = runHbus(['provider', 'remove', 'cli-test-gw']);
  check('user/host agent can remove provider via hbus CLI', rmProv.status === 0);

  // Batch 2 #2, #5, #9 + role .md import: role --help / role add (--file frontmatter auto-id) / remove, invalid ui port
  const roleHelp = runHbus(['role', '--help']);
  const roleAdd = runHbus(['role', 'add', 'b2-audit', '--name', 'B2 审计', '--prompt', '专注核查边界条件', '--json']);
  const roleRm = runHbus(['role', 'remove', 'b2-audit']);
  const roleMdTmp = mkdtempSync(join(tmpdir(), 'hbus-role-md-'));
  let roleMdOk = false;
  try {
    const roleMdFile = join(roleMdTmp, 'sec-review.md');
    writeFileSync(
      roleMdFile,
      '---\nname: 安全复核官\nrole: 专查越权与注入\ncli: claude\n---\n\n请只读审查并按风险分级输出。\n',
      'utf8',
    );
    const mdImport = runHbus(['role', 'add', '--file', roleMdFile, '--json']);
    const mdJson = mdImport.status === 0 ? JSON.parse(mdImport.stdout) : null;
    const mdShow = runHbus(['role', 'show', 'sec-review', '--json']);
    const mdShowJson = mdShow.status === 0 ? JSON.parse(mdShow.stdout) : null;
    const mdRm = runHbus(['role', 'remove', 'sec-review']);
    roleMdOk =
      mdImport.status === 0 &&
      mdJson?.id === 'sec-review' &&
      mdShowJson?.name === '安全复核官' &&
      mdShowJson?.role === '专查越权与注入' &&
      mdShowJson?.type === 'claude' &&
      mdShowJson?.prompt === '请只读审查并按风险分级输出。' &&
      !String(mdShowJson?.prompt ?? '').includes('---') &&
      mdRm.status === 0;
  } finally {
    rmSync(roleMdTmp, { recursive: true, force: true });
  }
  const uiBadPort = runHbus(['ui', '--port', 'abc', '--no-open']);
  check(
    'Batch 2 #2 & #5 + role .md import: hbus role --help, role add --file (frontmatter + auto-id), role remove, and invalid --port check',
    roleHelp.status === 0 &&
      roleHelp.stdout.includes('hbus role — 角色模板管理') &&
      roleAdd.status === 0 &&
      roleRm.status === 0 &&
      roleMdOk &&
      uiBadPort.status === 2 &&
      /无效端口号/.test(uiBadPort.stderr),
    JSON.stringify({ roleHelpHead: roleHelp.stdout.slice(0, 60), roleAdd: roleAdd.status, roleMdOk, uiBadPort: uiBadPort.stderr }),
  );

  const b2MetaSample = {
    clis: ['codex'],
    workspaces: [
      {
        id: 'ws-b2',
        label: 'b2-app',
        threads: [
          {
            key: 'ws-b2~api',
            id: 'api',
            topic: 'api',
            type: 'codex',
            dir: 'packages/api',
            model: 'gpt-5',
            provider: { id: 'relay-x', model: 'gpt-5' },
            busy: false,
            waiting: 0,
            alive: false,
            unstable: false,
            interrupted: { jobId: 'j1', startedAt: new Date().toISOString(), prompt: 'x' },
          },
        ],
      },
    ],
  };
  const b2List = formatList(b2MetaSample);
  const b2Ps = formatPs(b2MetaSample);
  check(
    'Batch 2 #9: formatList and formatPs display provider, subdir, and interrupted markers',
    b2List.includes('provider=relay-x') &&
      b2List.includes('dir=packages/api') &&
      b2List.includes('上次中断') &&
      b2Ps.includes('@relay-x') &&
      b2Ps.includes('packages/api') &&
      b2Ps.includes('interrupted'),
    `${b2List}\n---\n${b2Ps}`,
  );
} finally {
  runHbus(['stop']);
}

// Batch 2 #3: hbus logs works offline (reads local agentd.log) and still blocks managed child agents
{
  const offlineDir = mkdtempSync(join(tmpdir(), 'hbus-offlog-'));
  const offlinePipe = process.platform === 'win32' ? `\\\\.\\pipe\\hbus-offlog-${Date.now().toString(36)}` : join(offlineDir, 'dead.sock');
  const offlineLogFile = join(offlineDir, 'global', 'agentd.log');
  mkdirSync(dirname(offlineLogFile), { recursive: true });
  writeFileSync(offlineLogFile, '[agentd] offline line alpha\n[agentd] offline line beta\n');
  const offEnv = { AGENTD_DATA_DIR: offlineDir, AGENTD_PIPE: offlinePipe };
  try {
    const offLogs = runHbus(['logs', '--lines', '5'], offEnv);
    const offLogsManaged = runHbus(['logs', '--lines', '5'], { ...offEnv, HARNESS_BUS_MANAGED_AGENT: 'ws-x~child-1' });
    check(
      'Batch 2 #3: hbus logs reads local agentd.log offline and still blocks managed child agents',
      offLogs.status === 0 &&
        offLogs.stdout.includes('offline line beta') &&
        offLogs.stdout.includes(offlineLogFile) &&
        offLogsManaged.status === 1 &&
        /受管子代理不允许执行/.test(offLogsManaged.stderr),
      JSON.stringify({ status: offLogs.status, offLogs: offLogs.stdout, stderr: offLogs.stderr, managed: offLogsManaged.stderr }),
    );
  } finally {
    rmSync(offlineDir, { recursive: true, force: true });
  }
}

// Doctor surfaces driver-derived verified versions and exact install commands in both text and JSON modes
{
  const docDir = mkdtempSync(join(tmpdir(), 'hbus-doc-meta-'));
  const docPipe = process.platform === 'win32' ? `\\\\.\\pipe\\hbus-doc-meta-${Date.now().toString(36)}` : join(docDir, 'dead.sock');
  const emptyMods = join(docDir, 'empty-node-modules');
  mkdirSync(emptyMods, { recursive: true });
  const docEnv = {
    AGENTD_DATA_DIR: docDir,
    AGENTD_PIPE: docPipe,
    AGENTD_NODE_MODULES: emptyMods,
  };
  try {
    const docJsonRes = runHbus(['doctor', '--json'], docEnv);
    const docJson = docJsonRes.status === 0 ? JSON.parse(docJsonRes.stdout) : null;
    const rows = docJson?.preflight?.rows ?? [];
    const claudeRow = rows.find((r) => r.type === 'claude');
    const grokRow = rows.find((r) => r.type === 'grok');
    const docTextRes = runHbus(['doctor'], docEnv);
    check(
      'hbus doctor --json and text output expose driver-derived verified versions and install hints for all 11 CLIs',
      docJsonRes.status === 0 &&
        rows.length === 11 &&
        rows.every((r) => typeof r.installHint === 'string' && r.installHint.length > 0 && Array.isArray(r.packages) && r.packages.every((p) => p.wanted)) &&
        claudeRow?.installCommand?.includes('@agentclientprotocol/claude-agent-acp@') &&
        claudeRow?.installCommand?.includes('@anthropic-ai/claude-code@') &&
        grokRow?.kind === 'binary' &&
        /GROK_BIN/.test(grokRow?.installHint ?? '') &&
        docTextRes.status === 0 &&
        docTextRes.stdout.includes('原生 CLI 探测:') &&
        docTextRes.stdout.includes('@agentclientprotocol/claude-agent-acp'),
      JSON.stringify({ jsonStatus: docJsonRes.status, textStatus: docTextRes.status, rowCount: rows.length, claudeRow, grokRow }),
    );
  } finally {
    rmSync(docDir, { recursive: true, force: true });
  }
}

console.log(process.exitCode ? '\n=> ✗ CLI TESTS BROKEN' : '\n=> ✓ CLI TESTS OK');
process.exit(process.exitCode ?? 0);
