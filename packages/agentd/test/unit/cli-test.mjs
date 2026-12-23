import '../lib/isolate.mjs';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const { defaultPosixPipe } = await import('../../core/base/index.mjs');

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
  parseMaxOutputMap,
  parseMaxOutputSize,
  parseRoleMarkdown,
  providerHelpText,
  runCli,
  skillTargets,
  statusSkills,
  uninstallSkills,
  updateCacheFile,
} = await import('../../cli/index.mjs');
const { targetSpecOf } = await import('../../cli/common.mjs');
const { subHelpText } = await import('../../cli/help.mjs');
const { HBUS_BIN, parseJson, runHbus: runHbusBase, throwsMatch, withTmp } = await import('../lib/helpers.mjs');
const { check } = await import('../lib/scheduler.mjs');

const ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
const runHbus = (args, extraEnv = {}, opts = {}) => runHbusBase(args, { env: extraEnv, ...opts });

const runHbusAsync = (args, extraEnv = {}, { input, keepStdinOpen = false, timeout = 20_000 } = {}) =>
  new Promise((resolveRun) => {
    const base = { ...process.env };
    delete base.HARNESS_BUS_MANAGED_AGENT;
    delete base.HARNESS_BUS_MANAGED_TOKEN;
    const child = spawn(process.execPath, [HBUS_BIN, ...args], {
      env: { ...base, HBUS_NO_UPDATE_CHECK: '1', ...extraEnv },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));
    if (!keepStdinOpen) {
      if (input !== undefined) child.stdin.end(input);
      else child.stdin.end();
    }
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; try { child.kill(); } catch {} }, timeout);
    child.once('close', (code) => { clearTimeout(timer); resolveRun({ status: code ?? 1, timedOut, stdout, stderr }); });
  });

console.log('\n=== hbus CLI & skill distributor ===\n');

// 1. parseArgv, subHelpText prototype guard, runCli flag validation, upgrade guard, role markdown & provider formatters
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

  const logsShort = parseArgv(['logs', '-n', '5']);
  check('parseArgv parses -n <count> short flag for logs', logsShort.flags.n === '5', JSON.stringify(logsShort));

  const shortC = parseArgv(['run', '-C', '/tmp/sub', '--sync-wait', '45', '--cli', 'codex', 'hello']);
  const shortCEq = parseArgv(['list', '-C=/tmp/sub2']);
  check(
    'parseArgv maps -C / -C= to cwd and parses --sync-wait cleanly',
    shortC.flags.cwd === '/tmp/sub' &&
      shortC.flags['sync-wait'] === '45' &&
      shortC.positionals.join('|') === 'run|hello' &&
      shortCEq.flags.cwd === '/tmp/sub2',
    JSON.stringify({ shortC, shortCEq }),
  );

  const tailFull = parseArgv(['tail', 'job-1', '--mode', 'tools', '--full']);
  const docProbe = parseArgv(['doctor', '--probe', 'codex']);
  check(
    'parseArgv treats --full and --probe as boolean flags without consuming positional arguments',
    tailFull.flags.full === true &&
      docProbe.flags.probe === true &&
      docProbe.positionals.join('|') === 'doctor|codex',
    JSON.stringify({ tailFull, docProbe }),
  );

  const provBools = parseArgv(['provider', 'add', '--discover', '--test', 'my-gw', '--api-key-stdin']);
  const fanAsync = parseArgv(['fanout', '--targets', 'codex,dsh', '--sync-wait', '0', 'check all']);
  check(
    'parseArgv handles provider boolean flags and fanout --sync-wait 0 without eating positionals',
    provBools.flags.discover === true &&
      provBools.flags.test === true &&
      provBools.flags['api-key-stdin'] === true &&
      provBools.positionals.join('|') === 'provider|add|my-gw' &&
      fanAsync.flags['sync-wait'] === '0' &&
      fanAsync.positionals.join('|') === 'fanout|check all',
    JSON.stringify({ provBools, fanAsync }),
  );

  // Prototype-chain safety for subHelpText
  const protoHits = ['toString', 'constructor', '__proto__', 'valueOf', 'hasOwnProperty'].filter((k) => subHelpText(k) !== null);
  check(
    'subHelpText ignores Object.prototype keys and only resolves own help topics',
    protoHits.length === 0 && typeof subHelpText('run') === 'string' && typeof subHelpText('provider') === 'string',
    JSON.stringify({ protoHits }),
  );

  // Batch 3 #5a: short flags (-h/-C) not swallowed as values + missing flag values rejected
  const pHelp = parseArgv(['run', '--cli', '-h']);
  const pCwd = parseArgv(['run', '-C', '--cli', 'codex', 'hello']);
  check(
    'parseArgv does not swallow short flags (-h / -C) as missing flag values',
    pHelp.flags.help === true && pHelp.flags.cli === true && pCwd.flags.cwd === true && pCwd.flags.cli === 'codex',
    JSON.stringify({ pHelp, pCwd }),
  );

  const cap = async (argv) => {
    const out = [];
    const err = [];
    const code = await runCli(argv, { out: (s) => out.push(s), err: (s) => err.push(s) });
    return { code, out: out.join('\n'), err: err.join('\n') };
  };
  const rHelp = await cap(['run', '--cli', '-h']);
  const rTimeout = await cap(['wait', '--timeout']);
  const rFile = await cap(['run', '--file', '--async', 'hi']);
  check(
    'runCli displays command help for --cli -h and exits 2 when value-taking flags miss their value',
    rHelp.code === 0 && rHelp.out.includes('hbus run') &&
      rTimeout.code === 2 && rTimeout.err.includes('--timeout') &&
      rFile.code === 2 && rFile.err.includes('--file'),
    JSON.stringify({ rHelp: rHelp.code, rTimeout, rFile }),
  );

  // Batch 1 #9 & Batch 3 #6: upgrade restarts daemon before running new init and only falls back to installSkills on spawn error
  const upgradeSrc = readFileSync(join(ROOT, 'cli', 'upgrade.mjs'), 'utf8');
  const upgBlock = upgradeSrc.slice(upgradeSrc.indexOf('export async function runUpgradeCli'), upgradeSrc.indexOf('export async function runUninstallCli'));
  const restartIdx = upgBlock.indexOf("winCmdSpec(hbusBin, [...hbusEntryArgs, 'restart'])");
  const initIdx = upgBlock.indexOf('winCmdSpec(hbusBin, [...hbusEntryArgs, ...initArgs])');
  check(
    'Batch 1 #9: hbus upgrade restarts daemon before running new init and avoids shell:true',
    restartIdx > 0 && initIdx > restartIdx && !upgBlock.includes('shell:'),
    JSON.stringify({ restartIdx, initIdx }),
  );
  const installFallbackBlock = upgBlock.slice(upgBlock.indexOf('if (initRun.error)'), upgBlock.indexOf('const okMsg ='));
  check(
    'Batch 3 #6: hbus upgrade skips local entry on source checkout, falls back to installSkills only on spawn error, and propagates non-zero init exit',
    upgBlock.includes('installPrefix !== null && existsSync(localHbusEntry)') &&
      installFallbackBlock.includes('installSkills(') &&
      installFallbackBlock.indexOf('installSkills(') < installFallbackBlock.indexOf('else if') &&
      installFallbackBlock.includes('return exitCode;'),
    installFallbackBlock.slice(0, 260),
  );

  const fmParsed = parseRoleMarkdown('---\nname: 安全审计员\nrole: 专注鉴权与注入漏洞\ncli: claude\nmodel: claude-opus-4-6\ndir: packages/api\n---\n\n只读审查，列出高危问题。\n', { filePath: '/tmp/sec-auditor.md' });
  check(
    'parseRoleMarkdown extracts YAML frontmatter fields and strips frontmatter block from prompt body',
    fmParsed.id === 'sec-auditor' && fmParsed.name === '安全审计员' && fmParsed.role === '专注鉴权与注入漏洞' &&
      fmParsed.type === 'claude' && fmParsed.model === 'claude-opus-4-6' && fmParsed.dir === 'packages/api' &&
      fmParsed.prompt === '只读审查，列出高危问题。' && !fmParsed.prompt.includes('---'),
    JSON.stringify(fmParsed),
  );

  const plainParsed = parseRoleMarkdown('# 前端架构师\n\n保持组件单一职责。\n', { filePath: '/tmp/fe-arch.md' });
  const bomParsed = parseRoleMarkdown('\uFEFF---  \r\nname: BOM 审查员\r\nrole: 处理编码头\r\n--- \r\n\r\n只读检查。\r\n', { filePath: '/tmp/bom-check.md' });
  check(
    'parseRoleMarkdown falls back to filename id + H1 heading and tolerates UTF-8 BOM & trailing spaces',
    plainParsed.id === 'fe-arch' && plainParsed.name === '前端架构师' && plainParsed.prompt.includes('保持组件单一职责') &&
      bomParsed.name === 'BOM 审查员' && bomParsed.role === '处理编码头' && bomParsed.prompt === '只读检查。',
    JSON.stringify({ plainParsed, bomParsed }),
  );

  const parsedCtxMap = parseContextMap('glm-4.7=200k,gpt-5=1m,old=0');
  check(
    'parseContextSize and parseContextMap parse K/M suffixes, exact integers, and clear values',
    parseContextSize('200k') === 200_000 && parseContextSize('1M') === 1_000_000 && parseContextSize('128000') === 128_000 && parseContextSize('0') === 0 &&
      JSON.stringify(parsedCtxMap) === JSON.stringify({ 'glm-4.7': 200_000, 'gpt-5': 1_000_000, old: 0 }),
    JSON.stringify(parsedCtxMap),
  );
  check('parseContextMap rejects malformed entries with actionable error', throwsMatch(() => parseContextMap('broken-entry'), /格式无效/));

  const parsedOutMap = parseMaxOutputMap('glm-4.7=64k,deepseek-r1=32768,old=clear');
  const repeatedOut = parseArgv(['provider', 'update', 'relay-1', '--max-outputs', 'a=32k', '--max-outputs', 'b=16k']);
  check(
    'parseMaxOutputSize, parseMaxOutputMap, and repeatable --max-outputs handle 256..10M sizes and clear tokens',
    parseMaxOutputSize('256') === 256 &&
      parseMaxOutputSize('64K') === 64_000 &&
      parseMaxOutputSize('1M') === 1_000_000 &&
      parseMaxOutputSize('off') === 0 &&
      JSON.stringify(parsedOutMap) === JSON.stringify({ 'glm-4.7': 64_000, 'deepseek-r1': 32768, old: 0 }) &&
      repeatedOut.flags['max-outputs'] === 'a=32k,b=16k' &&
      throwsMatch(() => parseMaxOutputSize('128'), /超出范围/) &&
      throwsMatch(() => parseMaxOutputMap('broken-entry'), /格式无效/),
    JSON.stringify({ parsedOutMap, repeatedOut }),
  );

  const provBase = { id: 'relay-1', name: 'My Relay', keyHint: '…9999', endpoints: { openai: 'https://relay.test/v1' }, models: ['glm-4.7'], contexts: { 'glm-4.7': 200_000 } };
  const provListText = formatProviderList({ providers: [{ ...provBase, types: ['codex', 'dsh'], usedBy: [] }], clis: [{ type: 'codex', label: 'Codex', protocol: 'openai', protocols: ['openai'], scope: 'process' }] });
  const provTestText = formatProviderTest({
    id: 'relay-1', model: 'glm-4.7', endpoints: { openai: { ok: true, status: 200, detail: 'answered', ms: 180 } },
    results: [{ type: 'codex', ok: true, detail: 'answered through the provider', ms: 1200 }, { type: 'claude', ok: false, skipped: 'needs an anthropic endpoint', detail: 'needs an anthropic endpoint', ms: 0 }],
  });
  const provShowText = formatProviderShow({ ...provBase, support: [{ type: 'codex', label: 'Codex', supported: true, enabled: true, protocol: 'openai', reason: null }], usedBy: ['ws-a~topic'] });
  const provDiscText = formatProviderDiscover({ models: ['glm-4.7'], contexts: { 'glm-4.7': 200_000 }, errors: {} }, { endpoints: { openai: 'https://relay.test/v1' } });
  const provWithOut = { ...provBase, models: ['glm-4.7', 'm-out'], contexts: { 'glm-4.7': 1_000_000 }, maxOutputs: { 'glm-4.7': 64_000, 'm-out': 32_000 } };
  const provListOutText = formatProviderList({ providers: [{ ...provWithOut, types: ['pi'], usedBy: [] }], clis: [] });
  const provShowOutText = formatProviderShow({ ...provWithOut, types: ['pi'] });
  const provDiscOutText = formatProviderDiscover({ models: ['glm-4.7', 'm-out'], contexts: { 'glm-4.7': 1_000_000 }, maxOutputs: { 'glm-4.7': 64_000, 'm-out': 32_000 }, errors: {} });
  check('formatProviderList shows endpoints, contexts, keyHint, and CLI protocol matrix', ['relay-1', 'https://relay.test/v1', 'glm-4.7(200K)', '…9999', '协议: openai'].every((s) => provListText.includes(s)), provListText);
  check('formatProviderTest renders readable endpoint precheck and per-CLI results', ['接口预检', 'HTTP 200', '工具实测 (1/1 通过', '跳过: needs an anthropic endpoint'].every((s) => provTestText.includes(s)), provTestText);
  check('formatProviderShow renders contexts, CLI support matrix, and active thread usage', ['上下文 200K', '可用 (openai)', 'ws-a~topic'].every((s) => provShowText.includes(s)), provShowText);
  check('formatProviderDiscover renders discovered models and context sizes', ['发现模型 (1)', 'glm-4.7', '[200K]'].every((s) => provDiscText.includes(s)), provDiscText);
  check(
    'provider formatters render maxOutputs compactly when set while leaving output unchanged when absent',
    provListOutText.includes('glm-4.7(1M/64K)') &&
      provListOutText.includes('m-out(out:32K)') &&
      provShowOutText.includes('[上下文 1M · 输出 64K]') &&
      provShowOutText.includes('[输出 32K]') &&
      provDiscOutText.includes('[1M / 输出 64K]') &&
      provDiscOutText.includes('[输出 32K]') &&
      !provShowText.includes('输出'),
    JSON.stringify({ provListOutText, provShowOutText, provDiscOutText }),
  );
  const provHelpStr = providerHelpText();
  check('providerHelpText documents discover, update, show, --max-outputs, and key input options', ['hbus provider discover', 'hbus provider update', '--max-outputs', '--api-key-stdin'].every((s) => provHelpStr.includes(s)), provHelpStr.slice(0, 200));
}

// 2. Skill distribution: idempotent install, selective client detection, custom.md preservation, env targets, provenance & #49 drift fixes
await withTmp('hbus-home-', async (fakeHome) => {
  mkdirSync(join(fakeHome, '.claude'), { recursive: true });
  mkdirSync(join(fakeHome, '.codex'), { recursive: true });

  const first = installSkills({ homeDir: fakeHome });
  const installedIds = first.filter((r) => r.installed).map((r) => r.id).sort().join(',');
  check('installSkills installs shared (.agents) plus detected clients only', installedIds === 'claude,codex,shared', installedIds);

  const claudeDir = join(fakeHome, '.claude', 'skills', 'harness-bus');
  const codexDir = join(fakeHome, '.codex', 'skills', 'harness-bus');
  const sharedDir = join(fakeHome, '.agents', 'skills', 'harness-bus');
  const claudeRouting = join(claudeDir, 'references', 'routing.md');
  const claudePlaybooks = join(claudeDir, 'references', 'playbooks.md');
  const claudeCustom = join(claudeDir, 'references', 'custom.md');
  const skillSrcText = readFileSync(SKILL_SOURCE, 'utf8');
  const playbooksSrcText = readFileSync(PLAYBOOKS_SOURCE, 'utf8');
  const claudeSkillText = readFileSync(join(claudeDir, 'SKILL.md'), 'utf8');
  const codexSkillText = readFileSync(join(codexDir, 'SKILL.md'), 'utf8');
  const sharedSkillText = readFileSync(join(sharedDir, 'SKILL.md'), 'utf8');
  check(
    'skill manuals enforce fixed semantic --topic for persistent work and omitting --topic for one-off ephemeral runs',
    skillSrcText.includes('禁止顺手拼日期/时间戳造一次性唯一名') &&
      skillSrcText.includes('务必省略 `--topic` 走临时会话') &&
      playbooksSrcText.includes('### 命名持久会话 vs 一次性临时会话') &&
      playbooksSrcText.includes('必须省略 `--topic`') &&
      playbooksSrcText.includes('避免挤占每目录 15 个命名会话额度'),
  );
  check(
    'installed SKILL.md renders per-target self-check reminders and references match official sources',
    skillSrcText.includes('<!-- HOST_SELF_CHECK -->') &&
      !claudeSkillText.includes('<!-- HOST_SELF_CHECK -->') &&
      claudeSkillText.includes('Claude Code / Claude 常见主力') &&
      claudeSkillText.includes('以实际运行的模型为准') &&
      !codexSkillText.includes('<!-- HOST_SELF_CHECK -->') &&
      codexSkillText.includes('Codex / GPT 常见主力') &&
      codexSkillText.includes('以实际运行的模型为准') &&
      !sharedSkillText.includes('<!-- HOST_SELF_CHECK -->') &&
      sharedSkillText.includes('> **主控自检提醒** 开展关键论证') &&
      !sharedSkillText.includes('常见主力') &&
      [
        [claudeRouting, ROUTING_SOURCE],
        [claudePlaybooks, PLAYBOOKS_SOURCE],
        [claudeCustom, CUSTOM_SOURCE],
      ].every(([dst, src]) => existsSync(dst) && readFileSync(dst, 'utf8') === readFileSync(src, 'utf8')),
    claudeDir,
  );

  writeFileSync(join(claudeDir, 'SKILL.md'), '# Stale Skill\n', 'utf8');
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
      readFileSync(join(claudeDir, 'SKILL.md'), 'utf8') === claudeSkillText &&
      readFileSync(claudeRouting, 'utf8') === readFileSync(ROUTING_SOURCE, 'utf8') &&
      readFileSync(claudePlaybooks, 'utf8') === readFileSync(PLAYBOOKS_SOURCE, 'utf8') &&
      readFileSync(claudeCustom, 'utf8') === '# My Personal Overrides\n',
    JSON.stringify(second.filter((r) => r.installed)),
  );

  const resetRes = installSkills({ homeDir: fakeHome, resetCustom: true });
  check(
    'installSkills with resetCustom restores starter references/custom.md',
    resetRes.filter((r) => r.customAction === 'reset').length === 3 && readFileSync(claudeCustom, 'utf8') === readFileSync(CUSTOM_SOURCE, 'utf8'),
    JSON.stringify(resetRes.filter((r) => r.installed).map((r) => r.customAction)),
  );

  const statusRows = statusSkills({ homeDir: fakeHome });
  const mountedCount = statusRows.filter((r) => r.installed && r.routingInstalled && r.playbooksInstalled && r.customInstalled).length;
  check('statusSkills reports mounted clients, playbooks, routing, and custom override file accurately', mountedCount === 3, `mounted=${mountedCount}`);

  const removed = uninstallSkills({ homeDir: fakeHome });
  check(
    'uninstallSkills removes every installed skill folder without leaving remnants when custom.md is untouched',
    removed.filter((r) => r.removed && !r.customPreserved).length === 3 &&
      ['.claude', '.codex', '.agents'].every((d) => !existsSync(join(fakeHome, d, 'skills', 'harness-bus'))),
    JSON.stringify(removed.filter((r) => r.removed)),
  );

  installSkills({ homeDir: fakeHome });
  writeFileSync(claudeCustom, '# User Personal Rules\nPrefer codex for Go.\n', 'utf8');
  const claudeKeepRow = uninstallSkills({ homeDir: fakeHome }).find((r) => r.id === 'claude');
  check(
    'uninstallSkills preserves customized references/custom.md by default while removing official skill files',
    Boolean(claudeKeepRow?.removed && claudeKeepRow?.customPreserved) &&
      !existsSync(join(claudeDir, 'SKILL.md')) &&
      !existsSync(claudeRouting) &&
      !existsSync(claudePlaybooks) &&
      existsSync(claudeCustom) &&
      readFileSync(claudeCustom, 'utf8').includes('Prefer codex for Go.'),
    JSON.stringify(claudeKeepRow),
  );
  const purged = uninstallSkills({ homeDir: fakeHome, purgeCustom: true });
  check(
    'uninstallSkills with purgeCustom=true deletes customized references/custom.md and removes skill folder cleanly',
    purged.find((r) => r.id === 'claude')?.removed === true && !existsSync(claudeDir),
    JSON.stringify(purged.find((r) => r.id === 'claude')),
  );

  const customEnv = {
    CLAUDE_CONFIG_DIR: join(fakeHome, 'env-claude'),
    CODEX_HOME: join(fakeHome, 'env-codex'),
    DSH_HOME: join(fakeHome, 'env-dsh'),
    KIMI_CODE_HOME: join(fakeHome, 'env-kimi'),
    MINIMAX_DATA_DIR: join(fakeHome, 'env-mcode'),
    PI_CODING_AGENT_DIR: join(fakeHome, 'env-pi-agent'),
    STEP_CODING_AGENT_DIR: join(fakeHome, 'env-stepcode', 'agent'),
    CODEBUDDY_CONFIG_DIR: join(fakeHome, 'env-codebuddy'),
    ZCODE_HOME: join(fakeHome, 'env-zcode'),
    XDG_CONFIG_HOME: join(fakeHome, 'env-xdg'),
  };
  for (const d of [customEnv.DSH_HOME, customEnv.MINIMAX_DATA_DIR, customEnv.CLAUDE_CONFIG_DIR, customEnv.STEP_CODING_AGENT_DIR, customEnv.CODEBUDDY_CONFIG_DIR, customEnv.ZCODE_HOME]) mkdirSync(d, { recursive: true });
  const envTargets = skillTargets(fakeHome, customEnv);
  const envInstall = installSkills({ homeDir: fakeHome, env: customEnv });
  const expectedSkillDirs = [
    ['dsh', join(customEnv.DSH_HOME, 'skills', 'harness-bus')],
    ['mcode', join(customEnv.MINIMAX_DATA_DIR, 'skills', 'harness-bus')],
    ['claude', join(customEnv.CLAUDE_CONFIG_DIR, 'skills', 'harness-bus')],
    ['opencode', join(customEnv.XDG_CONFIG_HOME, 'opencode', 'skills', 'harness-bus')],
    ['pi', join(customEnv.PI_CODING_AGENT_DIR, 'skills', 'harness-bus')],
    ['stepcode', join(customEnv.STEP_CODING_AGENT_DIR, 'skills', 'harness-bus')],
    ['codebuddy', join(customEnv.CODEBUDDY_CONFIG_DIR, 'skills', 'harness-bus')],
    ['zcode', join(customEnv.ZCODE_HOME, 'skills', 'harness-bus')],
  ];
  check(
    'skillTargets covers dsh, mcode, stepcode, doubao, codebuddy and zcode (15 targets total) and honors custom CLI home env vars',
    envTargets.length === 15 &&
      expectedSkillDirs.every(([id, dir]) => envTargets.some((t) => t.id === id && t.skillDir === dir)) &&
      envTargets.some((t) => t.id === 'doubao' && t.skillDir === join(fakeHome, 'Doubao', 'skills', 'harness-bus')) &&
      ['dsh', 'mcode', 'stepcode', 'codebuddy', 'zcode'].every((id) => envInstall.some((r) => r.id === id && r.installed)) &&
      [customEnv.DSH_HOME, customEnv.MINIMAX_DATA_DIR, customEnv.STEP_CODING_AGENT_DIR, customEnv.CODEBUDDY_CONFIG_DIR, customEnv.ZCODE_HOME].every((d) => existsSync(join(d, 'skills', 'harness-bus', 'SKILL.md'))),
    JSON.stringify(envTargets.map((t) => [t.id, t.skillDir])),
  );

  // Provenance check (PR #50): every skill target keeps a verified date + version or note
  const missingProvenance = envTargets
    .filter((t) => !(typeof t.verified?.on === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(t.verified.on) && (typeof t.verified.version === 'string' || typeof t.verified.note === 'string')))
    .map((t) => t.id);
  check(
    'skillTargets preserves verification provenance metadata (date + version or note) on all 15 targets',
    envTargets.length === 15 && missingProvenance.length === 0,
    JSON.stringify({ count: envTargets.length, missingProvenance }),
  );

  // Per-host self-check matrix + path-collision fallback to neutral reminder (env override & symlink)
  await withTmp('hbus-selfcheck-', async (scHome) => {
    installSkills({ homeDir: scHome, env: {}, all: true });
    const byId = new Map(skillTargets(scHome, {}).map((t) => [t.id, readFileSync(t.skillFile, 'utf8')]));
    const hostSpecificOk = [
      ['agy', 'Antigravity / Gemini 常见主力'],
      ['codex', 'Codex / GPT 常见主力'],
      ['claude', 'Claude Code / Claude 常见主力'],
      ['dsh', 'DeepSeek Harness / DeepSeek 常见主力'],
      ['kimi', 'Kimi Code / Kimi 常见主力'],
      ['mcode', 'MiniMax Code / MiniMax 常见主力'],
    ].every(([id, marker]) => byId.get(id)?.includes(marker) && byId.get(id)?.includes('以实际运行的模型为准'));
    const neutralTargetsOk = ['shared', 'opencode', 'pi', 'qoder', 'grok', 'stepcode', 'doubao', 'codebuddy', 'zcode'].every(
      (id) => byId.get(id)?.includes('> **主控自检提醒** 开展关键论证') && !byId.get(id)?.includes('常见主力'),
    );
    check('installSkills renders target-specific reminders for dedicated clients and neutral reminder for shared/generic tools', hostSpecificOk && neutralTargetsOk);

    await withTmp('hbus-collide-env-', (envColHome) => {
      const sharedRoot = join(envColHome, '.agents');
      mkdirSync(sharedRoot, { recursive: true });
      const collideEnv = { CODEX_HOME: sharedRoot };
      installSkills({ homeDir: envColHome, env: collideEnv });
      const sharedAfterAll = readFileSync(join(sharedRoot, 'skills', 'harness-bus', 'SKILL.md'), 'utf8');
      installSkills({ homeDir: envColHome, env: collideEnv, onlyTargets: ['codex'] });
      const sharedAfterCodexOnly = readFileSync(join(sharedRoot, 'skills', 'harness-bus', 'SKILL.md'), 'utf8');
      check(
        'installSkills degrades colliding env targets (CODEX_HOME -> ~/.agents) to neutral reminder even when installing codex alone',
        sharedAfterAll.includes('> **主控自检提醒** 开展关键论证') &&
          !sharedAfterAll.includes('Codex / GPT 常见主力') &&
          sharedAfterCodexOnly.includes('> **主控自检提醒** 开展关键论证') &&
          !sharedAfterCodexOnly.includes('Codex / GPT 常见主力'),
      );
    });

    await withTmp('hbus-collide-sym-', (symColHome) => {
      const sharedRoot = join(symColHome, '.agents');
      mkdirSync(sharedRoot, { recursive: true });
      let linked = false;
      try {
        symlinkSync(sharedRoot, join(symColHome, '.claude'), process.platform === 'win32' ? 'junction' : 'dir');
        linked = true;
      } catch {
      }
      if (linked) {
        installSkills({ homeDir: symColHome, env: {} });
        const symText = readFileSync(join(sharedRoot, 'skills', 'harness-bus', 'SKILL.md'), 'utf8');
        check(
          'installSkills detects symlinked target collision and degrades to neutral reminder',
          symText.includes('> **主控自检提醒** 开展关键论证') && !symText.includes('Claude Code / Claude 常见主力'),
        );
      }
    });
  });
});

await withTmp('hbus-drift-', async (driftHome) => {
  const agyTarget = skillTargets(driftHome, {}).find((t) => t.id === 'agy');
  check(
    'agy target follows the 1.5.x global discovery root ~/.gemini/config instead of the retired antigravity dir',
    agyTarget?.detectDir === join(driftHome, '.gemini', 'config') &&
      agyTarget?.skillDir === join(driftHome, '.gemini', 'config', 'skills', 'harness-bus') &&
      agyTarget?.legacy?.skillDir === join(driftHome, '.gemini', 'antigravity', 'skills', 'harness-bus'),
    JSON.stringify(agyTarget),
  );

  const qoderEnv = skillTargets(driftHome, { QODER_CONFIG_DIR: join(driftHome, 'qoder-cfg'), QODER_HOME: join(driftHome, 'qoder-home') }).find((t) => t.id === 'qoder');
  check('qoder target honours QODER_CONFIG_DIR and ignores QODER_HOME', qoderEnv?.skillDir === join(driftHome, 'qoder-cfg', 'skills', 'harness-bus'), qoderEnv?.skillDir);

  const stepOverride = skillTargets(driftHome, { STEP_CODING_AGENT_DIR: join(driftHome, 'sc', 'agent') }).find((t) => t.id === 'stepcode');
  const stepDefault = skillTargets(driftHome, {}).find((t) => t.id === 'stepcode');
  check(
    'stepcode target writes into <agentDir>/skills when STEP_CODING_AGENT_DIR is set and keeps ~/.stepcode/skills otherwise',
    stepOverride?.skillDir === join(driftHome, 'sc', 'agent', 'skills', 'harness-bus') &&
      stepDefault?.skillDir === join(driftHome, '.stepcode', 'skills', 'harness-bus'),
    JSON.stringify({ override: stepOverride?.skillDir, def: stepDefault?.skillDir }),
  );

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

  mkdirSync(join(legacyDir, 'references'), { recursive: true });
  writeFileSync(join(legacyDir, 'references', 'custom.md'), '# Newer legacy overrides\n', 'utf8');
  writeFileSync(newCustom, '# Existing new overrides\n', 'utf8');
  const kept = installSkills({ homeDir: driftHome, env: {} }).find((r) => r.id === 'agy');
  check(
    'installSkills keeps a legacy custom.md when the new root already holds a different customization',
    kept?.legacyAction === 'kept-custom' && readFileSync(newCustom, 'utf8') === '# Existing new overrides\n' && existsSync(join(legacyDir, 'references', 'custom.md')),
    JSON.stringify(kept),
  );

  const rows = installSkills({ homeDir: driftHome, env: {} });
  const skippedIds = rows.filter((r) => r.action === 'skipped').map((r) => r.id);
  const installLines = formatSkillInstallLines(rows);
  check(
    'init skill section ends with a summary line naming every skipped target',
    skippedIds.length > 0 &&
      Boolean(installLines.at(-1)?.includes(`已跳过 ${skippedIds.length} 个未探测到的目标`)) &&
      skippedIds.every((id) => installLines.at(-1)?.includes(id)),
    installLines.at(-1),
  );
  const statusLines = formatSkillStatusLines(statusSkills({ homeDir: driftHome, env: {} }));
  check(
    'doctor skill section lists all 15 targets and marks the undetected ones',
    statusLines.length === 15 && statusLines.filter((l) => l.includes('未探测到')).length === skippedIds.length,
    statusLines.join('\n'),
  );
});

// 3. Formatters & auth error hint
{
  const ephThread = { id: 'run-codex-aaa111', topic: null, ephemeral: true, type: 'codex', model: 'gpt-6-sol', busy: false, waiting: 0, alive: true };
  const psText = formatPs({
    workspaces: [{ id: 'ws-demo', label: 'demo', threads: [{ id: 'auth', topic: 'auth', type: 'codex', model: 'gpt-6-sol', activeEffort: 'medium', busy: true, waiting: 0, activity: { phase: 'tool', elapsedMs: 12_400, idleMs: 400, openToolSummary: 'read src/auth.ts' } }, ephThread] }],
  });
  const psAllText = formatPs({ workspaces: [{ id: 'ws-demo', label: 'demo', threads: [ephThread] }] }, { all: true });
  check(
    'formatPs shows model(effort), folds finished ephemeral threads by default, and reveals them with --all',
    ['1 个运行/排队中', 'RUNNING', 'gpt-6-sol(medium)', 'read src/auth.ts', '已折叠 1 个'].every((s) => psText.includes(s)) &&
      !psText.includes('run-codex-aaa111') &&
      psAllText.includes('run-codex-aaa111'),
    `${psText}\n---\n${psAllText}`,
  );

  const timedText = formatRunResult({ cli: 'codex', model: 'gpt-6-sol', effort: 'medium', topic: 'auth', jobId: 'job-99', thread: 'ws-demo~auth', timedOut: true, running: true, tail: { phase: 'tool', elapsedMs: 90_000, toolCalls: 4, openToolSummary: 'npm test' } });
  check('formatRunResult prints [cli / model(effort) / topic] and follow-up wait/tail commands', ['[codex / gpt-6-sol(medium) / auth]', 'job-99', 'hbus wait job-99', 'hbus tail job-99'].every((s) => timedText.includes(s)), timedText);

  const fanoutText = formatFanoutResult({ totalMs: 4200, succeeded: 1, running: 0, failed: 0, results: [{ ok: true, cli: 'codex', model: 'gpt-6-sol', effort: 'high', role: 'reviewer', jobId: 'j-f1', metrics: { durationMs: 4000, toolCalls: 2 }, reply: { text: 'LGTM' } }] });
  check('formatFanoutResult displays model(effort) in each branch header', fanoutText.includes('[codex/gpt-6-sol(high)/reviewer]'), fanoutText);

  const longScript = `node --input-type=module <<'NODE'\n${'console.log(1234567890);\n'.repeat(10)}NODE`;
  const toolsTail = formatTail({ jobId: 'j-t1', thread: 'ws-demo~rev', cli: 'codex', model: 'gpt-6.2-sol', effort: 'high', running: true, phase: 'thought', elapsedMs: 246_000, idleMs: 120_000, toolCalls: 1, thinkingChars: 4200, thinkingRecent60s: 380, lastThoughtMs: 4_000, thoughtTail: 'verifying edge case in scheduler timeout', openToolSummary: longScript, openToolMs: 5_000, recentTools: [{ id: 't1', status: 'completed', title: longScript }] }, 'tools');
  const fullToolsTail = formatTail({ jobId: 'j-t1', thread: 'ws-demo~rev', running: false, elapsedMs: 1000, idleMs: 0, toolCalls: 1, recentTools: [{ id: 't1', status: 'completed', title: longScript }] }, 'tools', { full: true });
  check(
    'formatTail clips multiline commands in tools mode, shows thinking activity, and keeps full commands with --full',
    ['[codex / gpt-6.2-sol(high)]', '思考活跃度: 累计 4200 字', '近60s +380字', 'verifying edge case in scheduler timeout', '…'].every((s) => toolsTail.includes(s)) &&
      !toolsTail.includes('\nconsole.log(1234567890);') &&
      fullToolsTail.includes('\nconsole.log(1234567890);'),
    toolsTail,
  );

  const upstreamRetry = { count: 2, at: Date.now(), message: 'Reconnecting... 2/5 — tls handshake eof', willRetry: true };
  const reconPs = formatPs({ workspaces: [{ id: 'ws-demo', label: 'demo', threads: [{ id: 'codex-net', topic: 'codex-net', type: 'codex', model: 'gpt-6.2-sol', busy: true, waiting: 0, activity: { phase: 'reconnecting', elapsedMs: 90_000, idleMs: 80_000, upstreamRetry } }] }] });
  const reconTail = formatTail({ jobId: 'j-recon-1', thread: 'ws-demo~codex-net', cli: 'codex', running: true, phase: 'reconnecting', elapsedMs: 90_000, idleMs: 80_000, toolCalls: 1, upstreamRetry }, 'tools');
  check(
    'formatPs and formatTail display upstream reconnect count and cause clearly',
    reconPs.includes('reconnecting') && reconPs.includes('重连(2)') &&
      reconTail.includes('运行中(reconnecting)') &&
      reconTail.includes('上游重连中 (第 2 次): Reconnecting... 2/5 — tls handshake eof'),
    `${reconPs}\n---\n${reconTail}`,
  );

  const truncText = formatRunResult({ cli: 'codex', topic: 'auth', metrics: { durationMs: 1200, toolCalls: 1, context: { used: 78_000, size: 100_000, percent: 78.2 } }, reply: { text: 'head...tail', omitted: 2500, file: '/tmp/full.md' } });
  check('formatRunResult prints context usage percent and full reply path when fitReply omits characters', ['上下文 78%', '回复已自动头尾裁剪', '/tmp/full.md'].every((s) => truncText.includes(s)), truncText);

  const hint = authFixHint('codex', 'Error: Authentication required');
  check('authFixHint produces clear human-friendly guidance on auth failures', Boolean(hint?.includes('codex') && hint.includes('hbus ui')), String(hint));
  check('authFixHint treats a missing API key as a login problem', Boolean(authFixHint('pi', 'No API key found for the selected model.')?.includes('hbus ui')));
  const qoderHint = authFixHint('qoder', 'Authentication required', { qoder: '运行 "qodercli login" 登录' });
  const qoderDup = authFixHint('qoder', 'Authentication required\n登录提示（qoder）：运行 "qodercli login" 登录');
  check(
    'authFixHint uses driver-specific hint map and avoids duplicating existing daemon login hints',
    Boolean(qoderHint?.includes('qodercli login')) && qoderDup === null,
    JSON.stringify({ qoderHint, qoderDup }),
  );

  const listFormatted = formatList({
    clis: ['claude', 'codex', 'qoder'],
    cliStatus: [{ type: 'claude', installed: true }, { type: 'codex', installed: false }, { type: 'qoder', installed: true }],
    roles: [],
    workspaces: [{ id: 'ws-1', threads: [{ id: 'auth', topic: 'auth', type: 'claude', key: 'ws-1~auth', context: { used: 76_000, size: 100_000, percent: 76 } }] }],
    providers: [],
  });
  check(
    'formatList clearly separates installed/missing CLIs, reminds auth/channel readiness, surfaces thread context percentage, and links routing guide',
    listFormatted.includes('已安装工具 (2): claude, qoder') &&
      listFormatted.includes('hbus auth') &&
      listFormatted.includes('未安装工具 (1): codex') &&
      listFormatted.includes('ctx=76%') &&
      listFormatted.includes('references/routing.md 第三、四节'),
    listFormatted,
  );

  const padCjk = padDisplay('算术引擎', 20);
  const padAsc = padDisplay('run-agy-ea6b8e', 20);
  check(
    'padDisplay aligns CJK wide characters to exact terminal column width',
    displayWidth(padCjk) === 20 && displayWidth(padAsc) === 20,
    JSON.stringify({ cjk: displayWidth(padCjk), asc: displayWidth(padAsc) }),
  );

  const [midHigh, midMed, midCjk] = [padDisplayMiddle('v5-gemini-4-carbon-high', 20), padDisplayMiddle('v5-gemini-4-carbon-med', 20), padDisplayMiddle('极长中文会话名称-高思考档', 20)];
  check(
    'padDisplayMiddle preserves distinguishing tail suffixes and exact column width for ASCII and CJK',
    [midHigh, midMed, midCjk].every((s) => displayWidth(s) === 20) && midHigh.trimEnd().endsWith('high') && midMed.trimEnd().endsWith('med') && midHigh !== midMed,
    JSON.stringify({ midHigh, midMed, midCjk }),
  );

  const modelsText = formatModels({
    cli: 'codex',
    catalog: { endpoint: { mode: 'custom', baseUrl: 'https://relay.example.test', models: { default: 'deepseek-reasoner' } }, default: 'gpt-5.4', models: [{ value: 'gpt-5.4', name: 'GPT-5.4' }, { value: 'gpt-5.4-mini', name: 'gpt-5.4-mini' }], effort: { current: 'high', options: [{ value: 'medium' }, { value: 'high' }] } },
    providers: [{ id: 'my-gw', name: 'My GW', types: ['codex', 'dsh'], models: ['custom-1'] }],
  });
  check(
    'formatModels renders endpoint mapping source, native models, default tag, effort options, and compatible providers',
    ['本机自定义映射', 'default→deepseek-reasoner', 'gpt-5.4 (GPT-5.4) [默认]', 'high[当前]', '--provider my-gw'].every((s) => modelsText.includes(s)),
    modelsText,
  );

  const currentDefaultModels = formatModels({ cli: 'codex', catalog: { default: null, current: 'gpt-6-sol', models: [{ value: 'gpt-6-sol', name: 'gpt-6-sol', description: 'Fast balanced coding model' }, { value: 'gpt-6.2-sol', name: 'gpt-6.2-sol' }] } });
  check(
    'formatModels falls back to catalog.current for [默认] marker and displays native model description',
    currentDefaultModels.includes('默认模型: gpt-6-sol') && currentDefaultModels.includes('gpt-6-sol [默认] — Fast balanced coding model'),
    currentDefaultModels,
  );
}

// 3b. Daily cached version check & update notice
await withTmp('hbus-upd-', async (updDir) => {
  check(
    'compareSemver orders versions and prereleases accurately',
    compareSemver('2.0.1', '2.0.0') > 0 && compareSemver('2.1.0', '2.0.9') > 0 && compareSemver('2.0.0', '2.0.0-rc.1') > 0 && compareSemver('2.0.0', '2.0.0') === 0,
  );
  let fetchCalls = 0;
  const mockFetch = async () => {
    fetchCalls += 1;
    return { ok: true, json: async () => ({ version: '2.1.0' }) };
  };
  const t0 = 1_700_000_000_000;
  const firstCheck = await checkForUpdate({ currentVersion: '2.0.0', dataDir: updDir, now: t0, fetchImpl: mockFetch });
  check(
    'checkForUpdate detects newer version and caches it inside global/update-check.json',
    firstCheck.ok && firstCheck.hasUpdate && firstCheck.latest === '2.1.0' && fetchCalls === 1 &&
      updateCacheFile(updDir) === join(updDir, 'global', 'update-check.json') &&
      existsSync(join(updDir, 'global', 'update-check.json')) &&
      !existsSync(join(updDir, 'update-check.json')),
    JSON.stringify({ firstCheck, fetchCalls }),
  );
  const secondCheck = await checkForUpdate({ currentVersion: '2.0.0', dataDir: updDir, now: t0 + 60_000, fetchImpl: mockFetch });
  check('checkForUpdate uses 24h cache without hitting network again', secondCheck.ok && secondCheck.fromCache && secondCheck.hasUpdate && fetchCalls === 1, JSON.stringify({ secondCheck, fetchCalls }));
  const notice = maybeNotifyUpdate({ currentVersion: '2.0.0', dataDir: updDir, command: 'list', asJson: false, now: t0 + 60_000, spawnBg: false });
  check('maybeNotifyUpdate emits friendly notice for human output when update is cached', Boolean(notice?.includes('2.1.0') && notice.includes('hbus upgrade')), String(notice));
  const jsonNotice = maybeNotifyUpdate({ currentVersion: '2.0.0', dataDir: updDir, command: 'list', asJson: true, now: t0 + 60_000, spawnBg: false });
  const upgNotice = maybeNotifyUpdate({ currentVersion: '2.0.0', dataDir: updDir, command: 'upgrade', asJson: false, now: t0 + 60_000, spawnBg: false });
  check('maybeNotifyUpdate suppresses notice on --json and upgrade commands', jsonNotice === null && upgNotice === null, JSON.stringify({ jsonNotice, upgNotice }));
  const failCheck = await checkForUpdate({ currentVersion: '2.0.0', dataDir: updDir, force: true, fetchImpl: async () => { throw new Error('offline'); } });
  check('checkForUpdate degrades gracefully offline without throwing', failCheck.ok === false && /offline/.test(failCheck.error), JSON.stringify(failCheck));
});

// 4. End-to-end isolated CLI invocations against live isolated agentd
try {
  const stoppedLogs = runHbus(['logs', '--json']);
  check('hbus logs does not spawn daemon when stopped', stoppedLogs.status === 0 && parseJson(stoppedLogs.stdout)?.running === false, stoppedLogs.stdout + stoppedLogs.stderr);

  const stoppedRes = runHbus(['stop', '--json']);
  const stoppedJson = parseJson(stoppedRes.stdout);
  check('hbus stop --json emits structured JSON when daemon is already stopped', stoppedRes.status === 0 && stoppedJson?.running === false && stoppedJson?.stopping === false, stoppedRes.stdout + stoppedRes.stderr);

  const helpRes = runHbus(['--help']);
  const threadHelpRes = runHbus(['thread', '--help']);
  check(
    'hbus --help and hbus thread --help list unified thread subcommands (recover/transcript/queue) and core flags',
    helpRes.status === 0 && threadHelpRes.status === 0 &&
      ['hbus run', 'hbus thread <show|update|reset|diff|absorb|discard|remove|isolation|probe|recover|transcript|queue>', '--provider', '--worktree', '--dir', '-C', 'HBUS_CWD', '--sync-wait', '--probe', '--prune-worktrees', '--effort', '--timeout', 'hbus models', 'hbus upgrade', 'hbus init'].every((s) => helpRes.stdout.includes(s)) &&
      ['  hbus recover ', '  hbus transcript ', '  hbus queue '].every((s) => !helpRes.stdout.includes(s)) &&
      ['hbus thread diff', 'hbus thread absorb', 'hbus thread discard', 'hbus thread isolation', 'hbus thread recover', 'hbus thread transcript', 'hbus thread queue'].every((s) => threadHelpRes.stdout.includes(s)),
    helpRes.stderr || threadHelpRes.stderr || helpRes.stdout.slice(0, 240),
  );

  // Regression: prototype key on hbus help must report unknown topic instead of printing [native code]
  const protoHelpRes = runHbus(['help', 'toString']);
  check(
    'hbus help toString reports unknown help topic (exit 2) without leaking Object.prototype function source',
    protoHelpRes.status === 2 && protoHelpRes.stderr.includes('未知帮助主题') && !protoHelpRes.stdout.includes('[native code]'),
    JSON.stringify({ status: protoHelpRes.status, stderr: protoHelpRes.stderr, stdout: protoHelpRes.stdout.slice(0, 160) }),
  );

  const upgRes = runHbus(['upgrade', '--json']);
  check(
    'hbus upgrade safely skips npm overwrite when running inside source checkout',
    upgRes.status === 0 && parseJson(upgRes.stdout)?.skipped === 'source-checkout',
    `${upgRes.status}: ${upgRes.stdout}${upgRes.stderr}`,
  );

  for (const argv of [['upgrade'], ['restart'], ['thread', 'recover', 'core']]) {
    const r = runHbus(argv, { HARNESS_BUS_MANAGED_AGENT: 'ws-x~child-1' });
    check(`managed child agent cannot invoke hbus ${argv.join(' ')}`, r.status !== 0 && /受管子代理不允许/.test(r.stderr + r.stdout), `${r.status}: ${r.stderr}${r.stdout}`);
  }

  const missingTargets = [['thread', 'recover'], ['thread', 'transcript'], ['thread', 'queue']].map((a) => runHbus(a));
  const legacyRemoved = [['recover'], ['transcript'], ['queue']].map((a) => runHbus(a));
  check(
    'unified hbus thread recover/transcript/queue validate missing targets and removed legacy top-level commands exit 2',
    missingTargets.every((r) => r.status === 2) && legacyRemoved.every((r) => r.status === 2 && /未知子命令/.test(r.stderr)),
    JSON.stringify({ missing: missingTargets.map((r) => r.status), legacy: legacyRemoved.map((r) => [r.status, r.stderr.trim()]) }),
  );

  const missingRoleShow = runHbus(['role', 'show']);
  check(
    'hbus role show without id exits 2 cleanly without querying undefined',
    missingRoleShow.status === 2 && !/unknown role "undefined"/.test(missingRoleShow.stderr),
    `${missingRoleShow.status}: ${missingRoleShow.stderr}`,
  );

  const listRes = runHbus(['list', '--json']);
  const listJson = listRes.status === 0 ? parseJson(listRes.stdout) : null;
  check(
    'hbus list --json auto-starts isolated daemon and returns clis, installed/missing availability, and 7 built-in roles',
    Boolean(listRes.status === 0 && listJson && listJson.clis?.length >= 6 && Array.isArray(listJson.installedClis) && Array.isArray(listJson.missingClis) && Array.isArray(listJson.cliStatus) && listJson.roles?.length >= 7 && listJson.roles.some((r) => r.id === 'advisor')),
    `${listRes.status}: ${listRes.stderr || listRes.stdout.slice(0, 240)}`,
  );

  check('list keeps local services out of installed and missing CLI groups',
    listJson?.cliStatus?.some((c) => c.type === 'omicos' && c.service && c.serviceStatus) &&
    !listJson.installedClis.includes('omicos') && !listJson.missingClis.includes('omicos'));

  const globalDir = join(process.env.AGENTD_DATA_DIR, 'global');
  mkdirSync(globalDir, { recursive: true });
  writeFileSync(join(globalDir, 'agentd.log'), Array.from({ length: 15 }, (_, i) => `line-${i + 1}`).join('\n') + '\n', 'utf8');
  const logs3Res = runHbus(['logs', '-n', '3', '--json']);
  check(
    'hbus logs -n 3 returns exactly 3 lines',
    logs3Res.status === 0 && parseJson(logs3Res.stdout)?.lines?.length === 3,
    `${logs3Res.status}: ${logs3Res.stdout}${logs3Res.stderr}`,
  );

  const missTail = runHbus(['tail', 'ws-demo~topic-mx7abc-9z8y']);
  check(
    'hbus tail with real ~-containing jobId handles miss cleanly without raw stack trace',
    missTail.status === 1 && !/at AgentdClient\._onLine/.test(missTail.stderr),
    `${missTail.status}: ${missTail.stderr}`,
  );
  const missCancel = runHbus(['cancel', 'ws-demo~topic-mx7abc-9z8y']);
  check(
    'hbus cancel with unknown ~-containing jobId exits cleanly without raw Node stack trace',
    missCancel.status === 1 && missCancel.stderr.includes('错误:') && !/at AgentdClient\._onLine/.test(missCancel.stderr),
    `${missCancel.status}: ${missCancel.stderr}`,
  );

  const modelsRes = runHbus(['models', '--json']);
  const modelsJson = parseJson(modelsRes.stdout);
  check(
    'hbus models --json lists available CLIs and configured providers',
    Boolean(modelsRes.status === 0 && modelsJson && Array.isArray(modelsJson.clis) && modelsJson.clis.length >= 6 && Array.isArray(modelsJson.providers)),
    `${modelsRes.status}: ${modelsRes.stderr || modelsRes.stdout.slice(0, 240)}`,
  );
  const psRes = runHbus(['ps']);
  check('hbus ps exits 0 immediately with snapshot table', psRes.status === 0 && psRes.stdout.includes('Harness Bus 状态'), `${psRes.status}: ${psRes.stdout}${psRes.stderr}`);

  const emptyHome = join(process.env.AGENTD_DATA_DIR, 'empty-home');
  mkdirSync(emptyHome, { recursive: true });
  const initZeroRes = runHbus(['init', '--json'], { AGENTD_NODE_MODULES: join(process.env.AGENTD_DATA_DIR, 'empty-nm'), AGENTD_BIN_PATH: '', AGY_BIN: '', GROK_BIN: '', QODERCLI_BIN: '', HOME: emptyHome, USERPROFILE: emptyHome, APPDATA: join(process.env.AGENTD_DATA_DIR, 'empty-appdata'), LOCALAPPDATA: join(process.env.AGENTD_DATA_DIR, 'empty-localappdata') });
  const initZeroJson = parseJson(initZeroRes.stdout);
  check(
    'hbus init emits icebreaker=null and install-consent onboarding when zero CLIs are installed',
    Boolean(
      initZeroRes.status === 0 &&
      initZeroJson &&
      Array.isArray(initZeroJson.readyClis) &&
      initZeroJson.readyClis.length === 0 &&
      initZeroJson.icebreaker === null &&
      initZeroJson.onboarding?.mode === 'install' &&
      Array.isArray(initZeroJson.onboarding?.suggestedTools) &&
      initZeroJson.onboarding.suggestedTools.length >= 3 &&
      /征得.*同意/.test(initZeroJson.onboarding?.askInstall ?? ''),
    ),
    `${initZeroRes.status}: ${initZeroRes.stderr || initZeroRes.stdout.slice(0, 360)}`,
  );

  await withTmp('hbus-cwd-', async (subDir) => {
    const envList = runHbus(['list', '--json'], { HBUS_CWD: subDir });
    check(
      'HBUS_CWD environment variable works with hbus list without --cwd flag',
      envList.status === 0 && Array.isArray(parseJson(envList.stdout)?.workspaces),
      `${envList.status}: ${envList.stderr || envList.stdout.slice(0, 240)}`,
    );

    // Batch 3 #5b: explicit --topic containing '~' stays topic lookup + queue promote arg order
    const specExplicit = targetSpecOf('v1~v2', { topic: 'v1~v2', cwd: subDir });
    const specRawKey = targetSpecOf('ws123~topic1', { cwd: subDir });
    const promoRes = runHbus(['thread', 'queue', 'promote', '--topic', 'v1~v2', 'job-999', '-C', subDir]);
    check(
      'targetSpecOf keeps explicit --topic containing "~" as topic and queue promote accepts --topic <name> <jobId>',
      specExplicit.topic === 'v1~v2' && !specExplicit.thread && specRawKey.thread === 'ws123~topic1' && promoRes.status !== 2 && !/请指定要置顶的排队 jobId/.test(promoRes.stderr),
      JSON.stringify({ specExplicit, specRawKey, promoStatus: promoRes.status, promoErr: promoRes.stderr }),
    );

    // Batch 3 #4: fanout --spec-file does not hang on open non-TTY stdin pipe
    const specPath = join(subDir, 'fanout-spec.json');
    writeFileSync(specPath, JSON.stringify([{ cli: 'nonexistent-cli-b3', prompt: 'check security' }]), 'utf8');
    const fanRes = await runHbusAsync(['fanout', '--spec-file', specPath, '--native', '--json'], {}, { keepStdinOpen: true, timeout: 10_000 });
    check(
      'hbus fanout --spec-file completes without blocking on open non-TTY stdin pipe',
      !fanRes.timedOut && fanRes.stdout.includes('"results"'),
      JSON.stringify({ timedOut: fanRes.timedOut, status: fanRes.status, stderr: fanRes.stderr }),
    );
  });

  // Batch 3 #3: hbus ui fails non-zero when port is occupied by foreign HTTP server
  {
    const foreign = createServer((_req, res) => { res.writeHead(200, { 'content-type': 'text/plain' }); res.end('foreign app'); });
    await new Promise((r) => foreign.listen(0, '127.0.0.1', r));
    try {
      const uiRes = await runHbusAsync(['ui', '--port', String(foreign.address().port), '--no-open']);
      check(
        'hbus ui fails non-zero instead of reporting startup success when port is occupied by foreign service',
        uiRes.status !== 0 && !uiRes.stdout.includes('本地仪表盘已启动'),
        JSON.stringify({ status: uiRes.status, stdout: uiRes.stdout, stderr: uiRes.stderr }),
      );
    } finally {
      await new Promise((r) => foreign.close(r));
    }
  }

  const provHelp = runHbus(['provider', '--help']);
  const provHelpAlt = runHbus(['help', 'provider']);
  check(
    'hbus provider --help and hbus help provider display detailed provider usage',
    provHelp.status === 0 && provHelpAlt.status === 0 &&
      ['hbus provider discover', 'hbus provider update', '--api-key-stdin'].every((s) => provHelp.stdout.includes(s)) &&
      provHelpAlt.stdout === provHelp.stdout,
    JSON.stringify({ s1: provHelp.status, s2: provHelpAlt.status, match: provHelpAlt.stdout === provHelp.stdout }),
  );

  const addProv = runHbus(['provider', 'add', '--id', 'cli-test-gw', '--name', 'CLI GW', '--openai', 'https://api.example.test/v1', '--api-key', 'sk-test-1234567890abcdef', '--models', 'gpt-test', '--contexts', 'gpt-test=200k', '--types', 'codex']);
  check(
    'hbus provider add saves provider cleanly without echoing raw API key',
    addProv.status === 0 && !addProv.stdout.includes('sk-test-1234567890abcdef') && addProv.stdout.includes('hbus ui') && addProv.stdout.includes('gpt-test(200K)'),
    `${addProv.status}: ${addProv.stdout}${addProv.stderr}`,
  );
  const showProv = runHbus(['provider', 'show', 'cli-test-gw']);
  check(
    'hbus provider show renders detailed provider view without raw secret',
    showProv.status === 0 && ['https://api.example.test/v1', '上下文 200K', '…cdef'].every((s) => showProv.stdout.includes(s)) && !showProv.stdout.includes('sk-test-1234567890abcdef'),
    `${showProv.status}: ${showProv.stdout}${showProv.stderr}`,
  );

  // Mock remote relay server for discover / add --discover / incremental update
  const [KEY_ONE, KEY_TWO] = ['sk-test-mockrelay-1111aaaa', 'sk-test-mockrelay-2222bbbb'];
  const mockServer = createServer((req, res) => {
    const auth = req.headers.authorization || '';
    const xKey = req.headers['x-api-key'] || '';
    if (![KEY_ONE, KEY_TWO].some((k) => auth === `Bearer ${k}` || xKey === k)) {
      res.writeHead(401, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ error: { message: `bad key ${auth || xKey}` } }));
    }
    if (req.url === '/v1/models' || req.url?.startsWith('/anthropic/v1/models')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ data: [{ id: 'glm-4.7', context_length: 200_000, max_output_tokens: 64_000 }, { id: 'deepseek-r1', context_window: 128_000, limit: { output: 32_768 } }] }));
    }
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { message: 'not found' } }));
  });
  await new Promise((r) => mockServer.listen(0, '127.0.0.1', r));
  const mockBase = `http://127.0.0.1:${mockServer.address().port}`;
  try {
    const discBefore = await runHbusAsync(['provider', 'discover', '--base-url', `${mockBase}/v1`, '--api-key-env', 'MOCK_RELAY_KEY', '--json'], { MOCK_RELAY_KEY: KEY_ONE });
    const discBeforeJson = parseJson(discBefore.stdout);
    check(
      'hbus provider discover probes remote models, contexts, and maxOutputs via --base-url and --api-key-env',
      discBefore.status === 0 &&
        discBeforeJson?.models?.includes('glm-4.7') &&
        discBeforeJson?.contexts?.['glm-4.7'] === 200_000 &&
        discBeforeJson?.maxOutputs?.['glm-4.7'] === 64_000 &&
        discBeforeJson?.maxOutputs?.['deepseek-r1'] === 32_768 &&
        !discBefore.stdout.includes(KEY_ONE),
      `${discBefore.status}: ${discBefore.stdout}${discBefore.stderr}`,
    );

    const badKeyDisc = await runHbusAsync(['provider', 'discover', '--openai', `${mockBase}/v1`, '--api-key', 'sk-test-wrongsecret9999']);
    check(
      'hbus provider discover fails non-zero on 401 and scrubs raw secret from error output',
      badKeyDisc.status === 1 && !`${badKeyDisc.stdout}${badKeyDisc.stderr}`.includes('sk-test-wrongsecret9999'),
      `${badKeyDisc.status}: ${badKeyDisc.stderr}`,
    );

    const addAuto = await runHbusAsync(['provider', 'add', '--name', 'My Relay', '--base-url', `${mockBase}/v1`, '--api-key-stdin', '--discover', '--json'], {}, { input: `${KEY_ONE}\n` });
    const addAutoJson = parseJson(addAuto.stdout);
    check(
      'hbus provider add supports auto-slug, --base-url, --api-key-stdin, and --discover (including discovered maxOutputs)',
      addAuto.status === 0 && addAutoJson?.id === 'my-relay' && addAutoJson?.keyHint === '…aaaa' &&
        addAutoJson?.models?.includes('glm-4.7') && addAutoJson?.models?.includes('deepseek-r1') &&
        addAutoJson?.contexts?.['glm-4.7'] === 200_000 && addAutoJson?.maxOutputs?.['glm-4.7'] === 64_000 &&
        addAutoJson?.maxOutputs?.['deepseek-r1'] === 32_768 && !addAuto.stdout.includes(KEY_ONE),
      `${addAuto.status}: ${addAuto.stdout}${addAuto.stderr}`,
    );

    const updPatch = await runHbusAsync(['provider', 'update', 'my-relay', '--anthropic', `${mockBase}/anthropic`, '--add-models', 'gpt-5', '--remove-models', 'deepseek-r1', '--contexts', 'gpt-5=1m', '--max-outputs', 'gpt-5=48k', '--api-key-env', 'MOCK_RELAY_KEY_2', '--json'], { MOCK_RELAY_KEY_2: KEY_TWO });
    const updPatchJson = parseJson(updPatch.stdout);
    check(
      'hbus provider update merges endpoints, models, contexts, maxOutputs, and rotates key without wiping existing fields',
      updPatch.status === 0 && updPatchJson?.endpoints?.openai === `${mockBase}/v1` && updPatchJson?.endpoints?.anthropic === `${mockBase}/anthropic` &&
        updPatchJson?.keyHint === '…bbbb' && updPatchJson?.models?.includes('glm-4.7') && updPatchJson?.models?.includes('gpt-5') &&
        !updPatchJson?.models?.includes('deepseek-r1') && updPatchJson?.contexts?.['glm-4.7'] === 200_000 &&
        updPatchJson?.contexts?.['gpt-5'] === 1_000_000 && updPatchJson?.maxOutputs?.['glm-4.7'] === 64_000 &&
        updPatchJson?.maxOutputs?.['gpt-5'] === 48_000 && !('deepseek-r1' in (updPatchJson?.maxOutputs ?? {})) &&
        !updPatch.stdout.includes(KEY_TWO),
      `${updPatch.status}: ${updPatch.stdout}${updPatch.stderr}`,
    );

    const updOnlyMaxOut = await runHbusAsync(['provider', 'update', 'my-relay', '--max-outputs', 'glm-4.7=0', '--max-output', 'gpt-5=32k', '--json']);
    const updOnlyMaxOutJson = parseJson(updOnlyMaxOut.stdout);
    const showMaxOut = await runHbusAsync(['provider', 'show', 'my-relay']);
    check(
      'hbus provider update --max-outputs alone updates and clears output limits cleanly and provider show displays them',
      updOnlyMaxOut.status === 0 &&
        !('glm-4.7' in (updOnlyMaxOutJson?.maxOutputs ?? {})) &&
        updOnlyMaxOutJson?.maxOutputs?.['gpt-5'] === 32_000 &&
        showMaxOut.status === 0 &&
        showMaxOut.stdout.includes('[上下文 1M · 输出 32K]'),
      JSON.stringify({ upd: updOnlyMaxOutJson?.maxOutputs, show: showMaxOut.stdout }),
    );

    const updClearEp = await runHbusAsync(['provider', 'update', 'my-relay', '--clear-openai', '--json']);
    const updClearEpJson = parseJson(updClearEp.stdout);
    check(
      'hbus provider update --clear-openai drops only openai endpoint while keeping key and anthropic endpoint',
      updClearEp.status === 0 && !updClearEpJson?.endpoints?.openai && updClearEpJson?.endpoints?.anthropic === `${mockBase}/anthropic` && updClearEpJson?.keyHint === '…bbbb',
      `${updClearEp.status}: ${updClearEp.stdout}${updClearEp.stderr}`,
    );

    const updReDisc = await runHbusAsync(['provider', 'update', 'my-relay', '--openai', `${mockBase}/v1`, '--discover', '--json']);
    const updReDiscJson = parseJson(updReDisc.stdout);
    check(
      'Batch 2 #4: hbus provider update --discover merges newly discovered remote models into provider.models',
      updReDisc.status === 0 && ['glm-4.7', 'gpt-5', 'deepseek-r1'].every((m) => updReDiscJson?.models?.includes(m)),
      `${updReDisc.status}: ${updReDisc.stdout}${updReDisc.stderr}`,
    );

    const discSaved = await runHbusAsync(['provider', 'discover', 'my-relay', '--json']);
    check(
      'hbus provider discover <id> reuses stored endpoint and key cleanly',
      discSaved.status === 0 && parseJson(discSaved.stdout)?.models?.includes('glm-4.7'),
      `${discSaved.status}: ${discSaved.stdout}${discSaved.stderr}`,
    );
    const rmRelay = await runHbusAsync(['provider', 'remove', 'my-relay']);
    check('hbus provider remove deletes auto-created relay cleanly', rmRelay.status === 0, `${rmRelay.status}: ${rmRelay.stderr}`);
  } finally {
    await new Promise((r) => mockServer.close(r));
  }

  const blockedProv = runHbus(['provider', 'remove', 'cli-test-gw'], { HARNESS_BUS_MANAGED_AGENT: 'ws-x~child-1' });
  const blockedDisc = runHbus(['provider', 'discover', 'cli-test-gw'], { HARNESS_BUS_MANAGED_AGENT: 'ws-x~child-1' });
  check(
    'managed child agent cannot mutate or discover providers via hbus CLI',
    [blockedProv, blockedDisc].every((r) => r.status !== 0 && /not allowed|requires a valid managed token/.test(r.stderr + r.stdout)),
    JSON.stringify({ remove: [blockedProv.status, blockedProv.stderr], discover: [blockedDisc.status, blockedDisc.stderr] }),
  );
  const rmGw = runHbus(['provider', 'remove', 'cli-test-gw']);
  check('user/host agent can remove provider via hbus CLI', rmGw.status === 0, `${rmGw.status}: ${rmGw.stderr}`);

  // role --help, add (--file & piped stdin without --stdin), remove, and invalid --port check
  const roleHelp = runHbus(['role', '--help']);
  const roleAdd = runHbus(['role', 'add', 'b2-audit', '--name', 'B2 审计', '--prompt', '专注核查边界条件', '--json']);
  const roleRm = runHbus(['role', 'remove', 'b2-audit']);
  check(
    'Batch 2 #2: hbus role --help, role add --prompt, and role remove work cleanly',
    roleHelp.status === 0 && roleHelp.stdout.includes('hbus role — 角色模板管理') && roleHelp.stdout.includes('--cautions') && roleAdd.status === 0 && roleRm.status === 0,
    JSON.stringify({ help: roleHelp.status, add: roleAdd.status, rm: roleRm.status }),
  );

  await withTmp('hbus-role-md-', (roleMdTmp) => {
    const roleMdFile = join(roleMdTmp, 'sec-review.md');
    writeFileSync(roleMdFile, '---\nname: 安全复核官\nrole: 专查越权与注入\ncautions: 仅提供变更文件与调用入口，不剧透主控判断\ncli: claude\n---\n\n请只读审查并按风险分级输出。\n', 'utf8');
    const mdImport = runHbus(['role', 'add', '--file', roleMdFile, '--json']);
    const mdShow = runHbus(['role', 'show', 'sec-review', '--json']);
    const mdShowText = runHbus(['role', 'show', 'sec-review']);
    const mdListText = runHbus(['role', 'list']);
    const mdShowJson = parseJson(mdShow.stdout);
    const mdOverride = runHbus(['role', 'add', '--file', roleMdFile, '--cautions', '覆盖后的派活注意', '--json']);
    const roleMdNoCaution = join(roleMdTmp, 'sec-review-body.md');
    writeFileSync(roleMdNoCaution, '---\nname: 安全复核官\nrole: 专查越权与注入\ncli: claude\n---\n\n更新后的只读审查正文。\n', 'utf8');
    const mdKeepCaution = runHbus(['role', 'add', 'sec-review', '--file', roleMdNoCaution, '--json']);
    const mdClearCaution = runHbus(['role', 'add', 'sec-review', '--prompt', '更新后的只读审查正文。', '--cautions', '', '--json']);
    const mdMissingCaution = runHbus(['role', 'add', 'sec-review', '--prompt', '正文', '--cautions']);
    const mdRm = runHbus(['role', 'remove', 'sec-review']);
    check(
      'hbus role add --file imports markdown frontmatter cleanly and role show returns stripped prompt and cautions',
      mdImport.status === 0 && parseJson(mdImport.stdout)?.id === 'sec-review' &&
        mdShow.status === 0 && mdShowJson?.name === '安全复核官' && mdShowJson?.role === '专查越权与注入' &&
        mdShowJson?.cautions === '仅提供变更文件与调用入口，不剧透主控判断' &&
        mdShowJson?.type === 'claude' && mdShowJson?.prompt === '请只读审查并按风险分级输出。' &&
        !String(mdShowJson?.prompt ?? '').includes('---') &&
        mdShowText.stdout.includes('派活注意: 仅提供变更文件与调用入口，不剧透主控判断') &&
        mdShowText.stdout.includes('隔离模式: 默认直通主目录') &&
        mdListText.stdout.includes('派活注意: 仅提供变更文件与调用入口，不剧透主控判断') &&
        mdListText.stdout.includes('[默认隔离]') &&
        mdOverride.status === 0 && parseJson(mdOverride.stdout)?.cautions === '覆盖后的派活注意' &&
        mdKeepCaution.status === 0 && parseJson(mdKeepCaution.stdout)?.cautions === '覆盖后的派活注意' &&
        mdClearCaution.status === 0 && parseJson(mdClearCaution.stdout)?.cautions === '' &&
        mdMissingCaution.status === 2 &&
        mdRm.status === 0,
      JSON.stringify({
        importStatus: mdImport.status,
        show: mdShowJson,
        override: parseJson(mdOverride.stdout)?.cautions,
        kept: parseJson(mdKeepCaution.stdout)?.cautions,
        cleared: parseJson(mdClearCaution.stdout)?.cautions,
        missing: mdMissingCaution.status,
        rmStatus: mdRm.status,
      }),
    );
  });

  const pipeAdd = runHbus(['role', 'add', 'piped-auditor', '--json'], {}, { input: '\uFEFF--- \nname: 管道角色\nrole: 自动读取管道\n---\n\n请只读审查。\n' });
  const pipeJson = parseJson(pipeAdd.stdout);
  const pipeRm = runHbus(['role', 'remove', 'piped-auditor']);
  check(
    'Batch 3 #5c: hbus role add auto-reads piped markdown stdin with BOM without --stdin',
    pipeAdd.status === 0 && pipeJson?.id === 'piped-auditor' && pipeJson?.name === '管道角色' && pipeJson?.prompt === '请只读审查。' && pipeRm.status === 0,
    `${pipeAdd.status}: ${pipeAdd.stdout}${pipeAdd.stderr}`,
  );

  const uiBadPort = runHbus(['ui', '--port', 'abc', '--no-open']);
  check(
    'Batch 2 #5: hbus ui rejects non-numeric --port with exit 2',
    uiBadPort.status === 2 && /无效端口号/.test(uiBadPort.stderr),
    `${uiBadPort.status}: ${uiBadPort.stderr}`,
  );

  const b2MetaSample = {
    clis: ['codex'],
    workspaces: [{ id: 'ws-b2', label: 'b2-app', threads: [{ key: 'ws-b2~api', id: 'api', topic: 'api', type: 'codex', dir: 'packages/api', model: 'gpt-5', provider: { id: 'relay-x', model: 'gpt-5' }, busy: false, waiting: 0, alive: false, unstable: false, interrupted: { jobId: 'j1', startedAt: new Date().toISOString(), prompt: 'x' } }] }],
  };
  const b2List = formatList(b2MetaSample);
  const b2Ps = formatPs(b2MetaSample);
  check(
    'Batch 2 #9: formatList and formatPs display provider, subdir, and interrupted markers',
    ['provider=relay-x', 'dir=packages/api', '上次中断'].every((s) => b2List.includes(s)) &&
      ['@relay-x', 'packages/api', 'interrupted'].every((s) => b2Ps.includes(s)),
    `${b2List}\n---\n${b2Ps}`,
  );
} finally {
  runHbus(['stop']);
}

// Offline logs & doctor metadata checks
await withTmp('hbus-offlog-', (offlineDir) => {
  const offlinePipe = process.platform === 'win32' ? `\\\\.\\pipe\\hbus-offlog-${Date.now().toString(36)}` : defaultPosixPipe(offlineDir);
  const offlineLogFile = join(offlineDir, 'global', 'agentd.log');
  mkdirSync(dirname(offlineLogFile), { recursive: true });
  writeFileSync(offlineLogFile, '[agentd] offline line alpha\n[agentd] offline line beta\n');
  const offEnv = { AGENTD_DATA_DIR: offlineDir, AGENTD_PIPE: offlinePipe };
  const offLogs = runHbus(['logs', '--lines', '5'], offEnv);
  const offLogsManaged = runHbus(['logs', '--lines', '5'], { ...offEnv, HARNESS_BUS_MANAGED_AGENT: 'ws-x~child-1' });
  check(
    'Batch 2 #3: hbus logs reads local agentd.log offline and still blocks managed child agents',
    offLogs.status === 0 && offLogs.stdout.includes('offline line beta') && offLogs.stdout.includes(offlineLogFile) &&
      offLogsManaged.status === 1 && /受管子代理不允许执行/.test(offLogsManaged.stderr),
    JSON.stringify({ offStatus: offLogs.status, managedStatus: offLogsManaged.status, managedErr: offLogsManaged.stderr }),
  );
});

await withTmp('hbus-doc-meta-', (docDir) => {
  const emptyMods = join(docDir, 'empty-node-modules');
  mkdirSync(emptyMods, { recursive: true });
  const docEnv = { AGENTD_DATA_DIR: docDir, AGENTD_PIPE: process.platform === 'win32' ? `\\\\.\\pipe\\hbus-doc-meta-${Date.now().toString(36)}` : defaultPosixPipe(docDir), AGENTD_NODE_MODULES: emptyMods };
  const docJsonRes = runHbus(['doctor', '--json'], docEnv);
  const rows = parseJson(docJsonRes.stdout)?.preflight?.rows ?? [];
  const claudeRow = rows.find((r) => r.type === 'claude');
  const grokRow = rows.find((r) => r.type === 'grok');
  const omicosRow = rows.find((r) => r.type === 'omicos');
  check(
    'hbus doctor --json lists 14 installable CLIs and a service without an install command',
    docJsonRes.status === 0 && rows.length === 15 &&
      omicosRow?.kind === 'service' && omicosRow.packages.length === 0 && !omicosRow.installCommand &&
      rows.filter((r) => r.kind !== 'service').every((r) => typeof r.installHint === 'string' && r.installHint.length > 0 && Array.isArray(r.packages) && r.packages.every((p) => p.wanted)) &&
      Boolean(claudeRow?.installCommand?.includes('@agentclientprotocol/claude-agent-acp@') && claudeRow?.installCommand?.includes('@anthropic-ai/claude-code@')) &&
      grokRow?.kind === 'binary' && /GROK_BIN/.test(grokRow?.installHint ?? ''),
    `${docJsonRes.status}: rows=${rows.length} ${docJsonRes.stderr}`,
  );
  const docTextRes = runHbus(['doctor'], docEnv);
  check(
    'hbus doctor text output renders native CLI probe section and verified package hints',
    docTextRes.status === 0 && docTextRes.stdout.includes('原生 CLI 探测:') && docTextRes.stdout.includes('@agentclientprotocol/claude-agent-acp'),
    `${docTextRes.status}: ${docTextRes.stderr || docTextRes.stdout.slice(0, 260)}`,
  );
});

// 7. JSON 失败输出结构化且不双写；wait 指定任务查不到时返回 1
{
  const out = [];
  const err = [];
  const code = await runCli(['list', '--json', '--definitely-not-a-flag'], { out: (s) => out.push(s), err: (s) => err.push(s) });
  const doc = parseJson(out.join('\n'));
  check(
    'JSON mode failures emit one machine-readable {ok:false,error} document instead of an empty stdout',
    code === 2 && doc?.ok === false && typeof doc?.error?.message === 'string' && doc.error.message.length > 0 && err.length === 0,
    `code=${code} out=${out.join(' ').slice(0, 160)} err=${err.join(' ').slice(0, 160)}`,
  );

  const out2 = [];
  const err2 = [];
  const code2 = await runCli(['wait', 'nosuchjob', '--timeout', '3', '--json'], { out: (s) => out2.push(s), err: (s) => err2.push(s) });
  const waitDoc = parseJson(out2.join('\n'));
  check(
    'JSON mode never appends a second error document after the command already wrote stdout, and an unknown job id exits 1',
    code2 === 1 && typeof waitDoc?.reason === 'string' && waitDoc.reason.length > 0 && out2.length === 1 && !out2.join('\n').includes('"ok"'),
    `code=${code2} out=${JSON.stringify(out2).slice(0, 200)} err=${JSON.stringify(err2).slice(0, 120)}`,
  );

  const out3 = [];
  const err3 = [];
  const code3 = await runCli(['help', 'nosuchtopic', '--help', '--json'], { out: (s) => out3.push(s), err: (s) => err3.push(s) });
  check(
    'JSON mode skips fallback error JSON when a non-zero command wrote both stderr and stdout, while preserving stderr',
    code3 === 2 && out3.length === 1 && !out3[0].includes('"ok": false') && err3.some((line) => line.includes('未知帮助主题')),
    `code=${code3} outLen=${out3.length} err=${JSON.stringify(err3)}`,
  );
}

console.log(process.exitCode ? '\n=> ✗ CLI TESTS BROKEN' : '\n=> ✓ CLI TESTS OK');
process.exit(process.exitCode ?? 0);
