import { CLI_SPECS, DEFAULT_CLI_ORDER } from '@harness-bus/catalog';
import { interactive, verifyTools } from './setup.mjs';
import { collectAuthReport, formatAuthBrief } from './auth.mjs';
import { parseJsonOr, runPreflightAsync, splitListArg, stopRunningDaemon, withDaemon } from './common.mjs';
import { formatDoctorCliLines, isDaemonStale } from './doctor.mjs';
import { formatSkillInstallLines, installSkills, skillTargets } from './skill-install.mjs';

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

export function hasActiveDeviceLogin(loginStatus) {
  const list = Array.isArray(loginStatus?.attempts) ? loginStatus.attempts : loginStatus?.attempt ? [loginStatus.attempt] : [];
  return list.some((a) => a && (a.state === 'starting' || a.state === 'waiting'));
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

  const askParts = [];
  if (needsAdapter.length) {
    askParts.push(`检测到本机已装 ${needsAdapter.join('、')}，还差轻量连接组件；先用大白话询问用户是否同意由你直接补装接入`);
  }
  if (brokenTools.length) {
    askParts.push(`检测到 ${brokenTools.join('、')} 安装不完整；先询问用户是否同意由你直接修复安装`);
  }
  if (installedEnvGap.length) {
    askParts.push(`检测到本机已装 ${installedEnvGap.join('、')} 且当前终端已有凭证环境变量，但运行中的守护进程尚未继承；先重启守护进程后即可使用`);
  }
  if (installedUnconfigured.length && installedUnknown.length) {
    askParts.push(
      anySupportsProvider
        ? `检测到本机已装 ${installedUnconfigured.join('、')} 目前尚未登录${unconfiguredSupportsProvider ? '或未配第三方接口' : ''}，另检测到 ${installedUnknown.join('、')} 目前无法从本地线索确认登录状态（可直接试跑验证或在需要时再登录）；先用大白话告知用户，询问是要登录官方账号、直接试跑确认，还是把第三方接口地址和密钥发给你代配`
        : `检测到本机已装 ${installedUnconfigured.join('、')} 目前尚未登录，另检测到 ${installedUnknown.join('、')} 目前无法从本地线索确认登录状态（可直接试跑验证或在需要时再登录）；先用大白话告知用户，询问是要登录官方账号，还是直接试跑确认`,
    );
  } else if (installedUnconfigured.length) {
    askParts.push(
      unconfiguredSupportsProvider
        ? `检测到本机已装 ${installedUnconfigured.join('、')}，目前尚未登录或未配第三方接口；先用大白话告知用户，询问是要登录官方账号，还是直接把第三方接口地址和密钥发给你代配`
        : `检测到本机已装 ${installedUnconfigured.join('、')}，目前尚未登录（仅支持自带官方登录）；先用大白话告知用户，询问是否要按指引完成官方登录`,
    );
  } else if (installedUnknown.length) {
    askParts.push(
      unknownSupportsProvider
        ? `检测到本机已装 ${installedUnknown.join('、')}，目前无法从本地线索确认登录状态，可直接试跑验证或在需要时再登录，也可以把第三方接口地址和密钥发给你代配`
        : `检测到本机已装 ${installedUnknown.join('、')}，目前无法从本地线索确认登录状态（仅支持自带官方登录），可直接试跑验证或在需要时再登录`,
    );
  }
  const askConfigure = `${askParts.join('；')}。`;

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

function isProtocolMismatchError(err) {
  return err?.code === 'PROTOCOL_MISMATCH' || /protocol mismatch/i.test(String(err?.message ?? ''));
}

export async function runInitCli({ flags, io, print, readCurrentVersion }) {
  const onlyTargets = flags.targets !== undefined ? splitListArg(flags.targets, { unique: true }) : null;
  if (onlyTargets !== null) {
    const known = new Set(skillTargets().map((t) => t.id));
    const unknown = onlyTargets.filter((id) => !known.has(id));
    if (!onlyTargets.length || unknown.length) {
      io.err(`无效技能目标 --targets: ${unknown.length ? unknown.join(', ') : '(空)'}；可选: ${[...known].join(', ')}`);
      return 2;
    }
  }
  const selected = splitListArg(flags.types ?? flags.cli, { unique: true });
  if ((flags.cli !== undefined && (flags.types !== undefined || selected.length !== 1)) || ((flags.yes || flags.types !== undefined) && !selected.length) || selected.some((t) => !CLI_LABELS.has(t))) {
    io.err('请用 --cli <cli> 或 --types <a,b> 明确选择已知工具。');
    return 2;
  }
  if (!selected.length && interactive(flags)) {
    const check = await runPreflightAsync(['check', '--json']);
    for (const row of parseJsonOr(check.stdout, {})?.rows ?? []) {
      if (row.adapter && (row.native?.installed || row.status === 'broken')) selected.push(row.type);
    }
  }
  const tools = await verifyTools(selected, flags);
  // Keep the last published manifest if a requested installation rolled back.
  const pre = await runPreflightAsync([tools.some((t) => !t.ok) ? 'check' : 'write', '--json', '--with-auth']);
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
  let daemonPid = null;
  let daemonProtocol = null;
  const queryDaemon = () =>
    withDaemon(async (c) => {
      const [h, pv, loginStatus] = await Promise.all([
        c.call('hello', {}),
        c.call('provider.list', {}).catch(() => ({ providers: [] })),
        c.call('auth.login.status', {}).catch(() => null),
      ]);
      return { hello: h, providers: pv?.providers ?? [], loginStatus };
    });
  const refreshStaleDaemon = async (loginStatus) => {
    if (hasActiveDeviceLogin(loginStatus)) {
      daemonStale = true;
      return;
    }
    let stopRes = null;
    try {
      stopRes = await stopRunningDaemon();
    } catch {
      daemonStale = true;
      return;
    }
    if (stopRes?.exited) {
      hello = null;
      providers = [];
      const freshInfo = await queryDaemon();
      hello = freshInfo.hello;
      providers = freshInfo.providers;
      if (isDaemonStale(hello, currentVersion)) daemonStale = true;
      else daemonRefreshed = true;
    } else if (stopRes) {
      daemonStale = true;
    }
  };
  try {
    let daemonInfo = null;
    try {
      daemonInfo = await queryDaemon();
    } catch (firstErr) {
      if (!isProtocolMismatchError(firstErr)) throw firstErr;
      let mismatchInfo = null;
      try {
        mismatchInfo = await withDaemon(
          async (c) => {
            const [h, loginStatus] = await Promise.all([
              c.call('hello', {}).catch(() => null),
              c.call('auth.login.status', {}).catch(() => null),
            ]);
            return { hello: h, loginStatus };
          },
          { start: false, allowProtocolMismatch: true },
        );
      } catch {
      }
      daemonPreviousVersion = mismatchInfo?.hello?.version ?? firstErr.daemonVersion ?? null;
      daemonPid = mismatchInfo?.hello?.pid ?? firstErr.daemonPid ?? null;
      daemonProtocol = mismatchInfo?.hello?.protocol ?? firstErr.daemonProtocol ?? null;
      if (hasActiveDeviceLogin(mismatchInfo?.loginStatus)) {
        hello = mismatchInfo?.hello ?? null;
        daemonStale = true;
      } else {
        const stopRes = await stopRunningDaemon();
        if (!stopRes?.exited) {
          throw new Error(`旧协议守护进程未能自动重启，空闲后请运行 "hbus restart"（${firstErr.message}）`);
        }
        daemonInfo = await queryDaemon();
        daemonRefreshed = !isDaemonStale(daemonInfo.hello, currentVersion);
        if (!daemonRefreshed) daemonStale = true;
      }
    }
    if (daemonInfo) {
      hello = daemonInfo.hello;
      providers = daemonInfo.providers;
      if (!daemonStale && !daemonRefreshed && isDaemonStale(hello, currentVersion)) {
        daemonPreviousVersion = hello.version ?? null;
        await refreshStaleDaemon(daemonInfo.loginStatus);
      }
    }
  } catch (e) {
    daemonError = e.message;
  }

  const rows = preData?.rows ?? [];
  const auth = preData.auth ? (await collectAuthReport({ preflight: preData.auth })).report : null;
  const installed = new Set(hello?.clis?.filter((c) => c.installed).map((c) => c.type));
  const nativeReady = (r) => r.readiness === 'authenticated' && !r.daemonEnvGap && !r.daemonDirEnvGap;
  for (const result of tools) {
    if (result.ok && !installed.has(result.type)) {
      result.ok = false;
      result.error = result.type + ' 已通过本地握手，但守护进程未识别，请检查启动环境。';
    }
  }
  const failed = tools.filter((t) => !t.ok);
  const ready = (auth?.results ?? []).filter((r) => !failed.some((t) => t.type === r.type) && r.usable && installed.has(r.type) && (r.channels.length || nativeReady(r)));
  const readyClis = ready.map((r) => r.type);
  const brokenRows = rows.filter((r) => r.status === 'broken');
  const brokenClis = brokenRows.map((r) => r.type);
  const missingClis = rows.filter((r) => !r.status || r.status === 'missing').map((r) => r.type);
  const adapterRows = rows.filter((r) => r.adapter && (r.native.installed || r.packages.some((p) => p.status !== 'missing')));
  const absent = missingClis.filter((type) => !adapterRows.some((r) => r.type === type));
  const onboarding = buildInitOnboarding({ ready, auth, rows, adapterRows, providers, nativeReady, preflightError, daemonError });
  const icebreaker = onboarding.icebreaker;

  const payload = {
    ok: !daemonError && !preflightError && !failed.length,
    tools,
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
      : daemonStale
        ? {
            ...(daemonPid != null ? { pid: daemonPid } : {}),
            ...(daemonProtocol != null ? { protocol: daemonProtocol } : {}),
            ...(daemonPreviousVersion ? { version: daemonPreviousVersion } : {}),
            stale: true,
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
  const readyHeading = preflightError
    ? '已就绪原生工具: (环境预检失败，未能完成本机探测)'
    : daemonError
      ? '已就绪原生工具: (守护进程自检失败，暂无法确认守护进程可见状态；以下为本机安装与登录探测结果)'
      : `已就绪原生工具 (${readyClis.length}): ${readyClis.join(', ') || '(暂无已确认可用的工具)'}`;

  const lines = [
    failed.length ? '=== Harness Bus 初始化存在未通过项 ===' : '=== Harness Bus 初始化完成 ===',
    ...tools.map((t) => t.ok ? '✓ ' + t.type + ' 握手通过' : '✗ ' + t.type + ' ' + t.error),
    ...(preflightError ? [`✗ 环境预检失败: ${preflightError}`] : []),
    readyHeading,
    ...formatDoctorCliLines(adapterRows.filter((r) => r.status === 'missing' || r.status === 'broken')),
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
        ? `⚠ 守护进程运行中但版本落后 (pid ${hello?.pid ?? daemonPid ?? '?'}，运行中 ${daemonPreviousVersion || '旧版'}，当前 CLI ${currentVersion}；有活跃任务未中断，空闲后运行 "hbus restart" 刷新)`
        : daemonRefreshed
          ? `✓ 守护进程已刷新至 ${hello?.version || currentVersion} (pid ${hello?.pid ?? '?'})`
          : `✓ 守护进程就绪 (pid ${hello?.pid ?? '?'})`,
    '',
    ...nextStepLines,
  ];
  print(payload, lines.join('\n'));
  return daemonError || preflightError || failed.length ? 1 : 0;
}
