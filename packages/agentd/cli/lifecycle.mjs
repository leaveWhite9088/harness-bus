import { spawn, spawnSync } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { CLI_SPECS, DEFAULT_CLI_ORDER } from '@harness-bus/catalog';
import { isRunning, readOfflineDaemonLog, terminateChild, waitForProcessExit } from '../client/index.mjs';
import { collectAuthReport, formatAuthBrief } from './auth.mjs';
import { AGENTD_ROOT, MONO_ROOT, callerMeta, locateScript, openBrowser, parseJsonOr, resolveCwd, runPreflightAsync, splitListArg, strVal, winCmdSpec, withDaemon } from './common.mjs';
import { formatStats } from './format.mjs';
import { formatSkillInstallLines, formatSkillStatusLines, installSkills, skillTargets, statusSkills, uninstallSkills } from './skill-install.mjs';
import { PACKAGE_NAME, buildUpgradeNpmArgs, checkForUpdate, compareSemver, detectInstallPrefix, writeUpdateCache } from './update.mjs';

async function isHarnessBusDashboardListening(port) {
  try {
    const r = await fetch(`http://127.0.0.1:${port}/api/health`, {
      headers: { 'x-harness-bus': '1' },
      signal: AbortSignal.timeout(700),
    });
    if (!r.ok) return false;
    const data = await r.json().catch(() => null);
    return Boolean(data && (data.service === 'harness-bus' || (data.ok === true && Array.isArray(data.threads))));
  } catch {
    return false;
  }
}

function formatDoctorCliLines(rows) {
  return (rows ?? []).flatMap((r) => {
    const mark = r.status === 'broken' ? '✗' : r.status !== 'missing' ? '✓' : '·';
    const pkgs = Array.isArray(r.packages) ? r.packages : [];
    if (r.adapter) {
      const adapter = pkgs.find((p) => p.name === r.adapter);
      const cli = pkgs.find((p) => p.name !== r.adapter);
      const native = r.native.installed ? '原生命令已安装' : r.native.required ? '缺少原生命令' : '未找到原生命令（渠道可用时无需安装）';
      const cliVersion = cli?.version && !cli.providedBy ? ` ${cli.version}（已验证 ${cli.wanted}）` : '';
      const state = adapter.status === 'missing' ? '缺少 ACP 适配器' : adapter.status === 'broken' ? 'ACP 适配器不完整' : '已装 ACP 适配器';
      const version = adapter.version ? ` ${adapter.version}` : '';
      return [
        `  ${mark} ${r.type.padEnd(10)} ${native}${cliVersion}，${state} ${adapter.name}${version}（已验证 ${adapter.wanted}）`,
        ...(r.status === 'broken' ? r.hints.map((h) => `      ${h}`) : []),
        ...(r.repairCommand ? [`      安装/修复: ${r.repairCommand}`] : []),
        ...(!r.native.installed && r.installNote ? [`      ${r.installNote}`] : []),
      ];
    }
    const wantedList = pkgs.map((p) => p.wanted).filter(Boolean);
    const verifiedText = wantedList.length ? `已验证 ${wantedList.join(' + ')}` : '';
    if (r.status === 'missing') {
      const hint = r.installHint ? ` -> ${r.installHint}` : '';
      return [`  ${mark} ${String(r.type).padEnd(10)} ${String(r.status).padEnd(8)} ${verifiedText}${hint}`.trimEnd()];
    }
    const pkgSummary = pkgs
      .map((p) => {
        if (!p.version) return `${p.name} (未装, 已验证 ${p.wanted})`;
        return p.wanted && p.version !== p.wanted ? `${p.name} ${p.version} (已验证 ${p.wanted})` : `${p.name} ${p.version}`;
      })
      .join(' + ');
    const rowLine = `  ${mark} ${String(r.type).padEnd(10)} ${String(r.status).padEnd(8)} ${pkgSummary || verifiedText}`.trimEnd();
    if (r.status === 'broken') {
      const extra = [];
      if (Array.isArray(r.hints)) extra.push(...r.hints.map((h) => `      ${h}`));
      if (r.installHint) extra.push(`      安装/修复: ${r.installHint}`);
      return [rowLine, ...extra];
    }
    return [rowLine];
  });
}

const CLI_LABELS = new Map(CLI_SPECS.map((c) => [c.type, c.label]));
const labelOf = (entry) => entry?.label || CLI_LABELS.get(entry?.type) || entry?.type || '';

function displayTargetName(entry, { nativeReady, providersById }) {
  const label = labelOf(entry);
  if (nativeReady(entry)) return label;
  const chId = entry.channels?.[0];
  const model = chId ? providersById.get(chId)?.models?.[0] : null;
  return model ? `${label}（${model}）` : label;
}

function orderedMissingLabels(rows, excludeTypes = new Set(), limit = 4) {
  const rank = new Map(DEFAULT_CLI_ORDER.map((t, i) => [t, i]));
  return (rows ?? [])
    .filter((r) => (!r.status || r.status === 'missing') && !excludeTypes.has(r.type))
    .sort((a, b) => (rank.get(a.type) ?? 999) - (rank.get(b.type) ?? 999))
    .slice(0, limit)
    .map(labelOf);
}

function isDaemonStale(hello, currentVersion) {
  if (!hello) return false;
  if (currentVersion) {
    if (!hello.version) return true;
    const cmp = compareSemver(hello.version, currentVersion);
    if (cmp < 0) return true;
    if (cmp > 0) return false;
  }
  if (Array.isArray(hello.types) && CLI_SPECS.some((c) => !hello.types.includes(c.type))) return true;
  return false;
}

async function stopRunningDaemon() {
  const res = await withDaemon((c) => c.call('daemon.shutdown', { ...callerMeta() }), {
    start: false,
    allowProtocolMismatch: true,
  });
  const exited = res?.pid ? await waitForProcessExit(res.pid, 15_000, 100) : !(await isRunning());
  return { ...res, exited };
}

function hasActiveDeviceLogin(loginStatus) {
  const list = Array.isArray(loginStatus?.attempts) ? loginStatus.attempts : loginStatus?.attempt ? [loginStatus.attempt] : [];
  return list.some((a) => a && (a.status === 'starting' || a.status === 'waiting'));
}

function summarizePendingTools({ ready, auth, rows, adapterRows }) {
  const readySet = new Set((ready ?? []).map((r) => r.type));
  const needsAdapter = (adapterRows ?? [])
    .filter((r) => {
      const pkg = (r.packages ?? []).find((p) => p.name === r.adapter);
      return Boolean(r.native?.installed && pkg && pkg.status === 'missing' && !readySet.has(r.type));
    })
    .map(labelOf);
  const brokenTools = (rows ?? [])
    .filter((r) => !readySet.has(r.type) && (r.status === 'broken' || (r.packages ?? []).some((p) => !p.providedBy && p.status === 'broken')))
    .map(labelOf);
  const installedUnreadyRows = (auth?.results ?? []).filter((r) => r.installed && !readySet.has(r.type));
  const installedUnconfiguredRows = installedUnreadyRows.filter((r) => r.readiness === 'unconfigured');
  const installedUnknownRows = installedUnreadyRows.filter((r) => r.readiness === 'unknown');
  const installedUnconfigured = installedUnconfiguredRows.map(labelOf);
  const installedUnknown = installedUnknownRows.map(labelOf);
  const unconfiguredSupportsProvider = installedUnconfiguredRows.some((r) => r.supportsProvider !== false);
  const unknownSupportsProvider = installedUnknownRows.some((r) => r.supportsProvider !== false);
  const anySupportsProvider = unconfiguredSupportsProvider || unknownSupportsProvider;
  const installedEnvGap = installedUnreadyRows
    .filter((r) => r.readiness === 'authenticated' && (r.daemonEnvGap || r.daemonDirEnvGap))
    .map(labelOf);

  if (
    !needsAdapter.length &&
    !brokenTools.length &&
    !installedEnvGap.length &&
    !installedUnconfigured.length &&
    !installedUnknown.length
  ) {
    return null;
  }

  const askConfigure = needsAdapter.length
    ? `检测到本机已装 ${needsAdapter.join('、')}，还差轻量连接组件；先用大白话询问用户是否同意由你直接补装接入。`
    : brokenTools.length
      ? `检测到 ${brokenTools.join('、')} 安装不完整；先询问用户是否同意由你直接修复安装。`
      : installedEnvGap.length
        ? `检测到本机已装 ${installedEnvGap.join('、')} 且当前终端已有凭证环境变量，但运行中的守护进程尚未继承；先重启守护进程后即可使用。`
        : installedUnconfigured.length && installedUnknown.length
          ? anySupportsProvider
            ? `检测到本机已装 ${installedUnconfigured.join('、')} 目前尚未登录${unconfiguredSupportsProvider ? '或未配第三方接口' : ''}，另检测到 ${installedUnknown.join('、')} 目前无法从本地线索确认登录状态（可直接试跑验证或在需要时再登录）；先用大白话告知用户，询问是要登录官方账号、直接试跑确认，还是把第三方接口地址和密钥发给你代配。`
            : `检测到本机已装 ${installedUnconfigured.join('、')} 目前尚未登录，另检测到 ${installedUnknown.join('、')} 目前无法从本地线索确认登录状态（可直接试跑验证或在需要时再登录）；先用大白话告知用户，询问是要登录官方账号，还是直接试跑确认。`
          : installedUnconfigured.length
            ? unconfiguredSupportsProvider
              ? `检测到本机已装 ${installedUnconfigured.join('、')}，目前尚未登录或未配第三方接口；先用大白话告知用户，询问是要登录官方账号，还是直接把第三方接口地址和密钥发给你代配。`
              : `检测到本机已装 ${installedUnconfigured.join('、')}，目前尚未登录（仅支持自带官方登录）；先用大白话告知用户，询问是否要按指引完成官方登录。`
            : unknownSupportsProvider
              ? `检测到本机已装 ${installedUnknown.join('、')}，目前无法从本地线索确认登录状态，可直接试跑验证或在需要时再登录，也可以把第三方接口地址和密钥发给你代配。`
              : `检测到本机已装 ${installedUnknown.join('、')}，目前无法从本地线索确认登录状态（仅支持自带官方登录），可直接试跑验证或在需要时再登录。`;

  const humanSteps = [];
  if (needsAdapter.length) {
    humanSteps.push(`已检测到 ${needsAdapter.join('、')}，还差轻量连接组件；运行 "hbus doctor" 查看精确补装命令`);
  }
  if (brokenTools.length) {
    humanSteps.push(`检测到 ${brokenTools.join('、')} 安装不完整；运行 "hbus doctor" 查看修复命令`);
  }
  if (installedEnvGap.length) {
    humanSteps.push(`当前终端已有 ${installedEnvGap.join('、')} 凭证环境变量，运行 "hbus restart" 让后台进程继承即可使用`);
  }
  if (installedUnconfiguredRows.length) {
    const loginCmds = installedUnconfiguredRows
      .map((r) => (r.deviceLogin ? `hbus auth login ${r.type}` : r.login))
      .filter(Boolean);
    const providerHint = unconfiguredSupportsProvider ? '，或运行 "hbus ui" / "hbus provider add" 配置第三方中转渠道' : '';
    humanSteps.push(
      `已安装但未登录 ${installedUnconfigured.join('、')}：${loginCmds.length ? `可运行 "${loginCmds[0]}" 完成登录` : '请先完成官方登录'}${providerHint}`,
    );
  }
  if (installedUnknownRows.length) {
    humanSteps.push(
      `已安装 ${installedUnknown.join('、')}（登录态无法离线确认）：可直接试跑验证，或运行 "hbus auth ${installedUnknownRows[0].type}" 查看详情`,
    );
  }

  return { askConfigure, humanSteps };
}

export function buildInitOnboarding({ ready, auth, rows, adapterRows, providers, nativeReady, preflightError = null, daemonError = null }) {
  if (preflightError || daemonError) {
    const askConfigure = preflightError
      ? '环境预检未能完成，先排查上方预检报错后再继续初始化。'
      : '守护进程自检失败，先按上方错误排查（或检查当前客户端沙盒是否会回收后台进程），排除后再试跑。';
    return {
      mode: 'error',
      icebreaker: null,
      prompts: [],
      readyTargets: [],
      askConfigure,
      textLines: [],
    };
  }
  const providersById = new Map((providers ?? []).map((p) => [p.id, p]));
  const orderedReady = [...ready.filter(nativeReady), ...ready.filter((r) => !nativeReady(r))];
  const readyTargets = orderedReady.map((r) => ({
    type: r.type,
    label: r.label || r.type,
    display: displayTargetName(r, { nativeReady, providersById }),
    via: nativeReady(r) ? 'native' : (r.channels?.[0] ?? 'channel'),
    ...(nativeReady(r) ? {} : providersById.get(r.channels?.[0])?.models?.[0] ? { model: providersById.get(r.channels[0]).models[0] } : {}),
  }));

  if (readyTargets.length >= 2) {
    const [first, second] = readyTargets;
    const prompts = [
      `用 Harness Bus 让 ${first.display} 和 ${second.display} 一起独立审查当前改动或方案，只提关键问题、不改代码`,
      `用 Harness Bus 让 ${first.display} 独立排查当前问题的根因，先别告诉它前面的猜测`,
    ];
    return {
      mode: 'multi',
      icebreaker: prompts[0],
      prompts,
      readyTargets,
      textLines: [
        '下一步（回到你常用的 AI 客户端直接说自然语言即可；部分客户端首次安装技能需新开对话生效）:',
        `  - 试试直接说：“${prompts[0]}”`,
        `  - 或者说：“${prompts[1]}”`,
        '  - 换新对话时带上“用 Harness Bus”更容易触发；个人偏好可写在技能目录的 references/custom.md（升级永不覆盖）。',
      ],
    };
  }

  const pending = summarizePendingTools({ ready, auth, rows, adapterRows });

  if (readyTargets.length === 1) {
    const [first] = readyTargets;
    const suggest = orderedMissingLabels(rows, new Set(adapterRows.map((r) => r.type)), 3);
    const prompts = [
      `用 Harness Bus 让 ${first.display} 独立复核一下当前问题或代码，先别改代码`,
      ...(pending ? [] : suggest.length ? [`帮我再装一个 ${suggest[0]}，以后一起配合干活`] : []),
    ];
    const askExpand = pending
      ? `目前只就绪了 ${first.display}；请优先引导激活本机已有工具：${pending.askConfigure}${suggest.length ? ` 如果用户还想另装其他工具，可再询问 ${suggest.join('、')} 等。` : ''}`
      : suggest.length
        ? `目前只就绪了 ${first.display}；想体验多工具配合时，先询问用户是否要加装 ${suggest.join('、')} 等，征得同意后再由你代装。`
        : null;
    return {
      mode: 'single',
      icebreaker: prompts[0],
      prompts,
      readyTargets,
      ...(askExpand ? { askExpand } : {}),
      textLines: [
        '下一步（当前已就绪 1 款工具；回到其他客户端对话可直接试跑，避免在同一客户端内自己调自己）:',
        `  - 试试说：“${prompts[0]}”`,
        ...(pending?.humanSteps?.length
          ? pending.humanSteps.map((s) => `  - 激活更多搭档：${s}`)
          : suggest.length
            ? [`  - 想多模型协同：运行 "hbus doctor" 查看其他工具的推荐安装方式（如 ${suggest.join('、')} 等）`]
            : []),
        '  - 换新对话时带上“用 Harness Bus”更容易触发；个人偏好可写在技能目录的 references/custom.md。',
      ],
    };
  }

  if (pending) {
    return {
      mode: 'configure',
      icebreaker: null,
      prompts: [],
      readyTargets: [],
      askConfigure: pending.askConfigure,
      textLines: [
        '下一步（补齐组件或登录后即可开始多模型协作）:',
        ...pending.humanSteps.map((s) => `  - ${s}`),
      ],
    };
  }

  const suggest = orderedMissingLabels(rows, new Set(), 4);
  const sampleText = suggest.length ? `（例如 ${suggest.join('、')} 等）` : '';
  const askInstall = `本机目前还没有安装可用的原生编程工具，先用大白话询问用户想先接入哪一款${sampleText}；征得用户同意后再由你参考 "hbus doctor" 的已验证版本代为安装并验通。`;
  return {
    mode: 'install',
    icebreaker: null,
    prompts: [],
    readyTargets: [],
    suggestedTools: suggest,
    askInstall,
    textLines: [
      '下一步（本机暂未检测到已就绪的原生编程工具）:',
      `  - 运行 "hbus doctor" 查看全部 ${CLI_SPECS.length} 款受支持工具与推荐安装方式${sampleText}`,
    ],
  };
}

export async function runLifecycleCli({ cmd, rest, flags, io, print, readCurrentVersion }) {
  if (cmd === '__bg-update-check') {
    await checkForUpdate({ currentVersion: readCurrentVersion(), force: true, timeoutMs: 2500 });
    return 0;
  }

  if (cmd === 'init') {
    const onlyTargets = flags.targets !== undefined ? splitListArg(flags.targets, { unique: true }) : null;
    if (onlyTargets !== null) {
      const known = new Set(skillTargets().map((t) => t.id));
      const unknown = onlyTargets.filter((id) => !known.has(id));
      if (!onlyTargets.length || unknown.length) {
        io.err(`无效技能目标 --targets: ${unknown.length ? unknown.join(', ') : '(空)'}；可选: ${[...known].join(', ')}`);
        return 2;
      }
    }
    const pre = await runPreflightAsync(['write', '--json', '--with-auth']);
    const preData = parseJsonOr(pre.stdout, { rows: [], raw: pre.stdout, error: pre.stderr });
    const preflightError =
      pre.status !== 0 ? String(pre.stderr || pre.stdout || `preflight exited with code ${pre.status}`).trim() : null;
    const skillRows = installSkills({
      all: Boolean(flags.all),
      resetCustom: Boolean(flags['reset-custom'] || flags['reset-routing']),
      onlyTargets,
    });
    const currentVersion = readCurrentVersion();
    let hello = null;
    let providers = [];
    let daemonError = null;
    let daemonRefreshed = false;
    let daemonStale = false;
    let daemonPreviousVersion = null;
    const queryDaemon = () =>
      withDaemon(async (c) => {
        const [h, pv, loginStatus] = await Promise.all([
          c.call('hello', {}),
          c.call('provider.list', {}).catch(() => ({ providers: [] })),
          c.call('auth.login.status', {}).catch(() => null),
        ]);
        return { hello: h, providers: pv?.providers ?? [], loginStatus };
      });
    try {
      const daemonInfo = await queryDaemon();
      hello = daemonInfo.hello;
      providers = daemonInfo.providers;
      if (isDaemonStale(hello, currentVersion)) {
        daemonPreviousVersion = hello.version ?? null;
        if (hasActiveDeviceLogin(daemonInfo.loginStatus)) {
          daemonStale = true;
        } else {
          let stopRes = null;
          try {
            stopRes = await stopRunningDaemon();
          } catch {
            daemonStale = true;
          }
          if (stopRes?.exited) {
            hello = null;
            providers = [];
            const freshInfo = await queryDaemon();
            hello = freshInfo.hello;
            providers = freshInfo.providers;
            if (isDaemonStale(hello, currentVersion)) {
              daemonStale = true;
            } else {
              daemonRefreshed = true;
            }
          } else if (stopRes) {
            daemonStale = true;
          }
        }
      }
    } catch (e) {
      daemonError = e.message;
    }

    const rows = preData?.rows ?? [];
    const auth = preData.auth ? (await collectAuthReport({ preflight: preData.auth })).report : null;
    const installed = new Set(hello?.clis?.filter((c) => c.installed).map((c) => c.type));
    const nativeReady = (r) => r.readiness === 'authenticated' && !r.daemonEnvGap && !r.daemonDirEnvGap;
    const ready = (auth?.results ?? []).filter((r) => r.usable && installed.has(r.type) && (r.channels.length || nativeReady(r)));
    const readyClis = ready.map((r) => r.type);
    const brokenRows = rows.filter((r) => r.status === 'broken');
    const brokenClis = brokenRows.map((r) => r.type);
    const missingClis = rows.filter((r) => !r.status || r.status === 'missing').map((r) => r.type);
    const adapterRows = rows.filter((r) => r.adapter && (r.native.installed || r.packages.some((p) => p.status !== 'missing')));
    const absent = missingClis.filter((type) => !adapterRows.some((r) => r.type === type));
    const onboarding = buildInitOnboarding({ ready, auth, rows, adapterRows, providers, nativeReady, preflightError, daemonError });
    const icebreaker = onboarding.icebreaker;

    const payload = {
      ok: !daemonError && !preflightError,
      readyClis,
      brokenClis,
      missingClis,
      ...(preflightError ? { preflightError } : {}),
      daemon: hello
        ? {
            pid: hello.pid,
            protocol: hello.protocol,
            ...(hello.version ? { version: hello.version } : {}),
            ...(daemonRefreshed ? { refreshed: true } : {}),
            ...(daemonStale ? { stale: true } : {}),
          }
        : { error: daemonError },
      icebreaker,
      onboarding: {
        mode: onboarding.mode,
        prompts: onboarding.prompts,
        readyTargets: onboarding.readyTargets,
        ...(onboarding.suggestedTools ? { suggestedTools: onboarding.suggestedTools } : {}),
        ...(onboarding.askExpand ? { askExpand: onboarding.askExpand } : {}),
        ...(onboarding.askConfigure ? { askConfigure: onboarding.askConfigure } : {}),
        ...(onboarding.askInstall ? { askInstall: onboarding.askInstall } : {}),
      },
      skills: skillRows,
      auth,
      preflight: { rows },
    };

    const nextStepLines = !preflightError && !daemonError ? onboarding.textLines : [];

    const lines = [
      '=== Harness Bus 初始化完成 ===',
      ...(preflightError ? [`✗ 环境预检失败: ${preflightError}`] : []),
      `已就绪原生工具 (${readyClis.length}): ${readyClis.join(', ') || '(暂无已确认可用的工具)'}`,
      ...formatDoctorCliLines(adapterRows.filter((r) => r.status !== 'ok' && r.status !== 'outdated')),
      ...(auth ? formatAuthBrief(auth) : []),
      ...(brokenRows.length
        ? [
            `安装不完整工具 (${brokenRows.length}): ${brokenClis.join(', ')}`,
            ...brokenRows.filter((r) => !r.adapter).flatMap((r) => [
              ...(r.hints ?? []).map((h) => `  ✗ ${r.type}: ${h}`),
              ...(r.installHint ? [`  → ${r.type} 安装/修复: ${r.installHint}`] : []),
            ]),
          ]
        : []),
      ...(absent.length ? [`未安装工具: ${absent.join(', ')}（可运行 "hbus doctor" 查看已验证版本与安装命令）`] : []),
      '',
      '技能分发结果:',
      ...formatSkillInstallLines(skillRows),
      '',
      daemonError
        ? `✗ 守护进程自检失败: ${daemonError}`
        : daemonStale
          ? `⚠ 守护进程运行中但版本落后 (pid ${hello.pid}，运行中 ${daemonPreviousVersion || '旧版'}，当前 CLI ${currentVersion}；有活跃任务未中断，空闲后运行 "hbus restart" 刷新)`
          : daemonRefreshed
            ? `✓ 守护进程已刷新至 ${hello.version || currentVersion} (pid ${hello.pid})`
            : `✓ 守护进程就绪 (pid ${hello.pid})`,
      '',
      ...nextStepLines,
    ];
    print(payload, lines.join('\n'));
    return daemonError || preflightError ? 1 : 0;
  }

  if (cmd === 'doctor') {
    const targetCli = flags.probe ? rest[0] || (flags.cli ? String(flags.cli) : null) : null;
    const wantPruneWorktrees = Boolean(flags['prune-worktrees']);
    const [pre, hRes, running] = await Promise.all([
      runPreflightAsync(['check', '--json', '--with-auth']),
      flags.probe ? runPreflightAsync(['health', '--json', ...(targetCli ? ['--type', targetCli] : [])]) : Promise.resolve(null),
      isRunning(),
    ]);
    const currentVersion = readCurrentVersion();
    let orphanReport = null;
    let offlineWorktreeDirs = 0;
    let daemonRunning = Boolean(running);
    let daemonInfo = null;
    if (wantPruneWorktrees || running) {
      try {
        const res = await withDaemon(
          async (c) => {
            const [h, orphans] = await Promise.all([
              c.call('hello', {}).catch(() => null),
              c.call('thread.orphans', { prune: wantPruneWorktrees, ...callerMeta() }).catch((err) => ({
                orphans: [],
                pruned: [],
                errors: [{ slotPath: '', error: err?.message ?? String(err) }],
              })),
            ]);
            return { hello: h, orphans };
          },
          { start: wantPruneWorktrees },
        );
        daemonInfo = res.hello;
        orphanReport = res.orphans;
        if (wantPruneWorktrees && !daemonRunning) {
          daemonRunning = Boolean(await isRunning());
        }
      } catch (err) {
        orphanReport = { orphans: [], pruned: [], errors: [{ slotPath: '', error: err?.message ?? String(err) }] };
      }
    } else {
      const wsDir = join(process.env.AGENTD_DATA_DIR || join(homedir(), '.harness-bus'), 'workspaces');
      if (existsSync(wsDir)) {
        let wsEntries = [];
        try {
          wsEntries = readdirSync(wsDir);
        } catch {
        }
        for (const id of wsEntries) {
          try {
            const wtDir = join(wsDir, id, 'worktrees');
            if (existsSync(wtDir)) offlineWorktreeDirs += readdirSync(wtDir).length;
          } catch {
          }
        }
      }
    }
    const preParsed = parseJsonOr(pre.stdout, null);
    const preflightError =
      pre.status !== 0 || !preParsed || !Array.isArray(preParsed.rows)
        ? String(pre.stderr || pre.stdout || `preflight exited with code ${pre.status}`).trim()
        : null;
    const { auth, ...preData } = preParsed && typeof preParsed === 'object' ? preParsed : { rows: [], raw: pre.stdout };
    const healthData = hRes ? parseJsonOr(hRes.stdout, { results: [], error: hRes.stderr || hRes.stdout || 'health check failed' }) : null;
    const authReport = auth ? (await collectAuthReport({ preflight: auth })).report : null;
    const skills = statusSkills();
    const daemonStale = Boolean(daemonRunning && daemonInfo && isDaemonStale(daemonInfo, currentVersion));
    const payload = {
      daemonRunning,
      ...(daemonInfo?.version ? { daemonVersion: daemonInfo.version } : {}),
      ...(daemonStale ? { daemonStale: true } : {}),
      ...(preflightError ? { preflightError } : {}),
      preflight: preData,
      ...(healthData ? { health: healthData } : {}),
      ...(authReport ? { auth: authReport } : {}),
      ...(orphanReport ? { orphanWorktrees: orphanReport } : {}),
      ...(!orphanReport && offlineWorktreeDirs > 0 ? { offlineWorktreeDirs } : {}),
      skills,
    };
    const cliLines = formatDoctorCliLines(preData?.rows);
    const healthLines = healthData
      ? [
          '适配器实测握手 (--probe):',
          ...(healthData.results ?? []).map((r) => {
            if (r.skipped) return `  · ${String(r.type).padEnd(10)} skipped (${r.skipped})`;
            if (r.ok) return `  ✓ ${String(r.type).padEnd(10)} ready (${r.agent}, ${r.ms}ms)`;
            return `  ✗ ${String(r.type).padEnd(10)} failed (${r.ms}ms): ${r.error}`;
          }),
          ...(healthData.error ? [`  ✗ ${healthData.error}`] : []),
        ]
      : ['提示: 运行 "hbus doctor --probe [cli]" 可实际拉起适配器做零模型消耗的协议握手检查。'];
    const orphanLines = [];
    if (orphanReport) {
      const orphanErrs = orphanReport.errors ?? [];
      if (wantPruneWorktrees) {
        orphanLines.push('隔离工作树孤儿清理 (--prune-worktrees):');
        if (orphanReport.pruned?.length) {
          orphanLines.push(`  ✓ 已安全修剪 ${orphanReport.pruned.length} 个孤儿隔离工作树`);
        } else if (orphanErrs.length === 0) {
          orphanLines.push('  ✓ 未发现需要清理的孤儿隔离工作树');
        }
        for (const e of orphanErrs) {
          orphanLines.push(`  ✗ ${e.slotPath || 'prune'}: ${e.error}`);
        }
      } else if (orphanReport.orphans?.length || orphanErrs.length) {
        orphanLines.push(`孤儿隔离工作树 (${orphanReport.orphans?.length ?? 0} 个残留):`);
        for (const o of orphanReport.orphans ?? []) {
          orphanLines.push(
            `  ! ${o.workspaceId}/${o.dirName} -> ${o.repoRoot ? `${o.repoRoot}${o.repoExists ? '' : ' (主仓已不存在)'}` : '未知主仓'}`,
          );
        }
        for (const e of orphanErrs) {
          orphanLines.push(`  ✗ ${e.slotPath || 'scan'}: ${e.error}`);
        }
        if (orphanReport.orphans?.length) {
          orphanLines.push('  提示: 运行 "hbus doctor --prune-worktrees" 一键安全修剪自家数据区内的孤儿工作树。');
        }
      }
    } else if (offlineWorktreeDirs > 0) {
      orphanLines.push(
        `隔离工作树提示: 自家数据区存在 ${offlineWorktreeDirs} 个隔离目录（守护进程未启动），可运行 "hbus doctor --prune-worktrees" 核查并清理孤儿。`,
      );
    }
    const lines = [
      '=== Harness Bus Doctor ===',
      ...(preflightError ? [`✗ 环境预检失败: ${preflightError}`] : []),
      `守护进程: ${
        !daemonRunning
          ? '未启动（按需自动拉起）'
          : daemonStale
            ? `运行中（版本落后：运行中 ${daemonInfo?.version || '旧版'}，当前 CLI ${currentVersion}，空闲后运行 "hbus restart" 刷新）`
            : '运行中'
      }`,
      '原生 CLI 探测:',
      ...cliLines,
      ...healthLines,
      ...orphanLines,
      '登录状态 (运行 "hbus auth" 查看完整登录指引):',
      ...(authReport ? formatAuthBrief(authReport) : ['  · (登录探测失败)']),
      '技能安装状态:',
      ...formatSkillStatusLines(skills),
      ...(process.platform === 'win32'
        ? ['', 'Windows 驻留提示: 若在会自动回收子进程树的代理沙盒内高频调用短命令，建议在独立常驻终端启动 "hbus ui" 保持守护进程长驻，避免反复冷重启。']
        : []),
    ];
    print(payload, lines.join('\n'));
    if (preflightError) return 1;
    if (healthData && ((healthData.results ?? []).some((r) => !r.skipped && !r.ok) || healthData.error)) {
      return 1;
    }
    if (orphanReport?.errors?.length) return 1;
    return 0;
  }

  if (cmd === 'ui') {
    const rawPort =
      flags.port !== undefined && flags.port !== true
        ? String(flags.port).trim()
        : process.env.BACKEND_PORT?.trim() || '8787';
    const port = rawPort ? Number(rawPort) : NaN;
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      io.err(`无效端口号: "${rawPort}"，请指定 1-65535 之间的整数，例如: hbus ui --port 8788`);
      return 2;
    }
    const serverScript = locateScript(join('packages', 'backend', 'src', 'server.mjs'), join('..', 'backend', 'src', 'server.mjs'));
    if (!existsSync(serverScript)) {
      io.err(`找不到本地网关入口: ${serverScript}`);
      return 1;
    }
    const url = `http://127.0.0.1:${port}`;
    if (await isHarnessBusDashboardListening(port)) {
      io.out(`Harness Bus 本地仪表盘已在运行: ${url}`);
      if (!flags['no-open'] && !openBrowser(url)) {
        io.out(`未检测到图形界面，已跳过自动打开浏览器，请手动访问: ${url}`);
      }
      return 0;
    }
    const child = spawn(process.execPath, [serverScript], {
      env: { ...process.env, BACKEND_PORT: String(port), SERVE_WEB_DIST: '1' },
      stdio: 'inherit',
    });
    let exitedEarly = null;
    let stopping = false;
    const exitPromise = new Promise((resolveCode) => {
      const finish = (code) => {
        if (exitedEarly === null) exitedEarly = code;
        resolveCode(exitedEarly);
      };
      child.once('error', (err) => {
        io.err(`启动本地网关失败: ${err.message}`);
        finish(1);
      });
      child.once('exit', (code, signal) => finish(stopping ? 0 : (code ?? (signal ? 0 : 1))));
    });
    const onStopSignal = () => {
      if (stopping) return;
      stopping = true;
      terminateChild(child);
    };
    process.on('SIGINT', onStopSignal);
    process.on('SIGTERM', onStopSignal);
    try {
      let ready = false;
      const deadline = Date.now() + 5000;
      while (exitedEarly === null && !stopping && Date.now() < deadline) {
        if (await isHarnessBusDashboardListening(port)) {
          ready = true;
          break;
        }
        await new Promise((r) => setTimeout(r, 120));
      }
      if (exitedEarly !== null) return exitedEarly;
      if (ready && !stopping) {
        io.out(`Harness Bus 本地仪表盘已启动: ${url}  (按 Ctrl+C 停止)`);
        if (!flags['no-open'] && !openBrowser(url)) {
          io.out(`未检测到图形界面，已跳过自动打开浏览器，请手动访问: ${url}`);
        }
      }
      return await exitPromise;
    } finally {
      process.off('SIGINT', onStopSignal);
      process.off('SIGTERM', onStopSignal);
    }
  }

  if (cmd === 'stats') {
    const rawDays = strVal(flags.days);
    const days = rawDays ? Number(rawDays) : null;
    if (rawDays && (!Number.isFinite(days) || days <= 0)) {
      io.err(`无效天数: "${rawDays}"，请指定正整数，例如: hbus stats --days 7`);
      return 2;
    }
    const rawLimit = strVal(flags.limit || flags.n);
    const limit = rawLimit ? Number(rawLimit) : 20;
    if (rawLimit && (!Number.isFinite(limit) || limit <= 0)) {
      io.err(`无效条数: "${rawLimit}"，请指定正整数，例如: hbus stats --limit 30`);
      return 2;
    }
    const cwd = flags.all ? null : resolveCwd(flags, { fallbackNull: true });
    const res = await withDaemon((c) => c.call('stats', { ...(days ? { days } : {}), ...(cwd ? { cwd } : {}), limit, ...callerMeta() }));
    print(res, formatStats(res));
    return 0;
  }

  if (cmd === 'logs') {
    const lines = Number(flags.lines || flags.n || 80);
    if (!(await isRunning())) {
      const off = readOfflineDaemonLog(lines);
      const payload = { running: false, ...off };
      const body = off.lines.length
        ? `(守护进程当前未运行，以下为本地日志文件 ${off.file} 末尾 ${off.lines.length} 行)\n${off.lines.join('\n')}`
        : `(守护进程当前未运行，且本地暂无日志内容: ${off.file})`;
      print(payload, body);
      return 0;
    }
    const res = await withDaemon((c) => c.call('logs', { lines, ...callerMeta() }), { start: false });
    print(res, res.lines.length ? res.lines.join('\n') : `(暂无日志: ${res.file})`);
    return 0;
  }

  if (cmd === 'restart') {
    const script = join(AGENTD_ROOT, 'scripts', 'restart-daemon.mjs');
    const r = spawnSync(process.execPath, [script], { stdio: 'inherit', env: process.env });
    if (r.error) {
      io.err(`重启守护进程失败: ${r.error.message}`);
      return 1;
    }
    return r.status ?? 1;
  }

  if (cmd === 'stop') {
    const running = await isRunning();
    if (!running) {
      print({ running: false, stopping: false, exited: true }, '守护进程当前未运行。');
      return 0;
    }
    const res = await stopRunningDaemon();
    print(res, res.exited ? `守护进程已停止 (pid ${res.pid})。` : `守护进程正在停止，等待退出超时 (pid ${res.pid})。`);
    return res.exited ? 0 : 1;
  }

  if (cmd === 'upgrade' || cmd === 'update') {
    const currentVersion = readCurrentVersion();
    if (flags.check) {
      const checkRes = await checkForUpdate({ currentVersion, force: true, timeoutMs: 4000 });
      if (!checkRes.ok) {
        print(checkRes, `无法连接 npm 仓库检查更新 (${checkRes.error})；当前本地版本: ${currentVersion}`);
        return 1;
      }
      print(
        checkRes,
        checkRes.hasUpdate
          ? `发现新版本 ${checkRes.latest}（当前 ${currentVersion}）。运行 "hbus upgrade" 即可一键升级并刷新技能（保留个人选型手册）。`
          : `当前已是最新版本 (${currentVersion})。`,
      );
      return 0;
    }

    const isSourceCheckout = existsSync(join(MONO_ROOT, 'scripts', 'build-release.mjs'));
    if (isSourceCheckout && !flags.force) {
      const payload = { ok: true, skipped: 'source-checkout', current: currentVersion };
      print(payload, `当前在源码仓库中运行 (${currentVersion})，请通过 git pull 与本地构建更新；如需强制执行 npm 全局安装，请加 --force。`);
      return 0;
    }

    const daemonWasRunning = await isRunning();
    if (daemonWasRunning && !flags.force) {
      try {
        const list = await withDaemon((c) => c.call('thread.list', { ...callerMeta() }), { start: false });
        const busy = (list.threads ?? []).filter((t) => t.busy || (t.waiting ?? 0) > 0);
        if (busy.length) {
          const names = busy.map((t) => `${t.topic || t.id}(${t.type})`).join(', ');
          io.err(`当前仍有 ${busy.length} 个会话正在运行或排队: ${names}\n为避免中断任务已暂停升级，请等待完成后重试，或加 --force 强制升级。`);
          return 1;
        }
      } catch (err) {
        io.err(`[upgrade] 查询活跃会话状态失败 (${err?.message ?? err})，继续升级；如遇中断可加 --force 重试。`);
      }
    }

    const wantResetCustom = Boolean(flags['reset-custom'] || flags['reset-routing']);
    const explicitTarget = typeof flags.tag === 'string' ? flags.tag : typeof flags.to === 'string' ? flags.to : null;
    let target = explicitTarget || 'latest';
    if (!explicitTarget) {
      const checkRes = await checkForUpdate({ currentVersion, force: true, timeoutMs: 4000 });
      if (checkRes.ok && !checkRes.hasUpdate && !flags.force) {
        const skillRows = installSkills({ resetCustom: wantResetCustom });
        print(
          { ok: true, upgraded: false, current: currentVersion, latest: checkRes.latest, skills: skillRows, resetCustom: wantResetCustom },
          `当前已是最新版本 (${currentVersion})，已同步官方主技能、默认路由表与实战手册（${wantResetCustom ? '个人 custom.md 已重置' : '个人 custom.md 已保留'}）。`,
        );
        return 0;
      }
      if (checkRes.ok && checkRes.latest) target = checkRes.latest;
    }

    if (!/^[0-9A-Za-z._-]+$/.test(target)) {
      io.err(`非法版本号或标签: ${target}`);
      return 2;
    }

    const childStdio = flags.json ? 'ignore' : 'inherit';
    const runSpec = (spec, env = process.env) =>
      spawnSync(spec.cmd, spec.args, { stdio: childStdio, windowsVerbatimArguments: spec.windowsVerbatimArguments, env });
    if (!flags.json) io.out(`正在从 npm 安装 ${PACKAGE_NAME}@${target} ...`);
    const npmBin = process.platform === 'win32' ? 'npm.cmd' : 'npm';
    const installPrefix = detectInstallPrefix(MONO_ROOT);
    const inst = runSpec(winCmdSpec(npmBin, buildUpgradeNpmArgs(target, { installPrefix })));
    if (inst.status !== 0) {
      if (flags.json) print({ ok: false, upgraded: false, target, npmExitCode: inst.status ?? 1 }, '');
      else io.err(`npm 全局安装失败（退出码 ${inst.status ?? 1}），请检查网络或权限后重试。`);
      return inst.status ?? 1;
    }

    if (!explicitTarget && target !== 'latest') {
      try {
        writeUpdateCache({ checkedAt: Date.now(), latest: target });
      } catch {}
    }

    const localHbusEntry = join(AGENTD_ROOT, 'cli', 'hbus.mjs');
    const useLocalHbusEntry = installPrefix !== null && existsSync(localHbusEntry);
    const hbusBin = useLocalHbusEntry ? process.execPath : process.platform === 'win32' ? 'hbus.cmd' : 'hbus';
    const hbusEntryArgs = useLocalHbusEntry ? [localHbusEntry] : [];
    // Restart the old daemon first so the upgraded hbus init connects to the matching protocol version.
    const upgradeEnv = { ...process.env, HBUS_NO_UPDATE_CHECK: '1' };
    let restartExitCode = 0;
    if (daemonWasRunning) {
      const restartRun = runSpec(winCmdSpec(hbusBin, [...hbusEntryArgs, 'restart']), upgradeEnv);
      restartExitCode = restartRun.status ?? (restartRun.error ? 1 : 0);
    }

    const initArgs = ['init', ...(wantResetCustom ? ['--reset-custom'] : [])];
    const initRun = runSpec(winCmdSpec(hbusBin, [...hbusEntryArgs, ...initArgs]), upgradeEnv);
    // Only fall back to in-process installSkills if the newly installed binary itself could not be spawned;
    // never overwrite upgraded skills with the old process's bundled copies on daemon/protocol errors.
    if (initRun.error) {
      installSkills({ resetCustom: wantResetCustom });
    } else if ((initRun.status ?? 1) !== 0) {
      const exitCode = initRun.status ?? 1;
      const msg = `Harness Bus 已安装 ${target}，但升级后执行初始化失败（退出码 ${exitCode}），请手动运行 "hbus init" 排查。`;
      if (flags.json) {
        print({ ok: false, upgraded: true, target, initExitCode: exitCode, restartExitCode, error: msg }, msg);
      } else {
        io.err(`✗ ${msg}`);
      }
      return exitCode;
    }

    const okMsg = `✓ Harness Bus 已升级至 ${target}，官方技能与默认选型/实战手册已刷新，${wantResetCustom ? '个人 custom.md 已重置。' : '个人 custom.md 已保留。'}`;
    print({ ok: true, upgraded: true, current: currentVersion, target, restartExitCode, resetCustom: wantResetCustom }, okMsg);
    return 0;
  }

  if (cmd === 'uninstall') {
    const onlyTargets = flags.targets !== undefined ? splitListArg(flags.targets, { unique: true }) : null;
    if (onlyTargets !== null) {
      const known = new Set(skillTargets().map((t) => t.id));
      const unknown = onlyTargets.filter((id) => !known.has(id));
      if (!onlyTargets.length || unknown.length) {
        io.err(`无效技能目标 --targets: ${unknown.length ? unknown.join(', ') : '(空)'}；可选: ${[...known].join(', ')}`);
        return 2;
      }
    }
    const removed = uninstallSkills({
      onlyTargets,
      purgeCustom: Boolean(flags.force),
    });
    let daemonWasRunning = false;
    let stopped = false;
    let exited = false;
    let daemonStopErr = null;
    if (await isRunning()) {
      daemonWasRunning = true;
      try {
        const res = await stopRunningDaemon();
        stopped = true;
        exited = Boolean(res.exited);
      } catch (err) {
        daemonStopErr = err?.message ?? String(err);
      }
    }
    const dataDir = process.env.AGENTD_DATA_DIR || join(homedir(), '.harness-bus');
    const payload = {
      skills: removed,
      daemonStopped: stopped,
      daemonExited: exited,
      ...(daemonStopErr ? { daemonStopError: daemonStopErr } : {}),
      dataDir,
    };
    const lines = [
      '=== Harness Bus 卸载清理结果 ===',
      ...removed
        .filter((r) => r.removed)
        .map((r) =>
          r.customPreserved
            ? `  ✓ 已移除官方技能: ${r.label}（已保留个人偏好 ${r.customFile}；如需一并删除请加 --force）`
            : `  ✓ 已移除技能: ${r.label} -> ${r.skillFile}`,
        ),
      ...(removed.every((r) => !r.removed) ? ['  · 未发现已分发的技能文件'] : []),
      stopped
        ? exited
          ? '  ✓ 已停止后台守护进程'
          : '  ✓ 已请求停止后台守护进程（仍在收尾退出）'
        : daemonWasRunning
          ? `  ! 后台守护进程未能停止（${daemonStopErr || '可能存在忙碌任务'}）`
          : '  · 后台守护进程未运行',
      ...(existsSync(dataDir)
        ? [`  · 仍保留本地数据目录: ${dataDir}（含中转渠道配置、会话历史与日志，可按需手动删除）`]
        : []),
      `  · 如通过 npm 全局安装，还需手动执行: npm uninstall -g ${PACKAGE_NAME}`,
    ];
    print(payload, lines.join('\n'));
    return daemonWasRunning && (!stopped || !exited) ? 1 : 0;
  }

  return null;
}
