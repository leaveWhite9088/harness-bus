import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { isRunning } from '../client/index.mjs';
import { AGENTD_ROOT, MONO_ROOT, callerMeta, parseJsonOr, runPreflightAsync, splitListArg, stopRunningDaemon, winCmdSpec, withDaemon } from './common.mjs';
import { managedTools, verifyTools } from './setup.mjs';
import { installSkills, skillTargets, uninstallSkills } from './skill-install.mjs';
import { PACKAGE_NAME, buildUpgradeNpmArgs, checkForUpdate, detectInstallPrefix, writeUpdateCache } from './update.mjs';

function boundedTail(raw, maxChars = 2000) {
  const s = String(raw ?? '').trim();
  if (!s) return '';
  return s.length <= maxChars ? s : `…${s.slice(-maxChars)}`;
}

export async function runUpgradeCli({ flags, io, print, readCurrentVersion }) {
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
  const used = new Set();
  if (daemonWasRunning && !flags.force) {
    try {
      const list = await withDaemon((c) => c.call('thread.list', { ...callerMeta() }), { start: false });
      if (!Array.isArray(list.threads)) throw new Error('无法确认会话状态');
      for (const t of list.threads) {
        if (list.clis?.some((c) => c.type === t.type && c.installed)) used.add(t.type);
      }
      const busy = (list.threads ?? []).filter((t) => t.busy || (t.waiting ?? 0) > 0);
      if (busy.length) {
        const names = busy.map((t) => `${t.topic || t.id}(${t.type})`).join(', ');
        io.err(`当前仍有 ${busy.length} 个会话正在运行或排队: ${names}\n为避免中断任务已暂停升级，请等待完成后重试，或加 --force 强制升级。`);
        return 1;
      }
    } catch (err) {
      io.err(`[upgrade] 查询活跃会话状态失败 (${err?.message ?? err})，已暂停升级。`);
      return 1;
    }
  }

  const baseline = await runPreflightAsync(['check', '--json']);
  const rows = parseJsonOr(baseline.stdout, null)?.rows;
  if (baseline.status || !Array.isArray(rows)) {
    io.err('无法读取升级前的工具清单，已暂停升级。');
    return 1;
  }
  for (const type of managedTools(rows)) used.add(type);
  const wantResetCustom = Boolean(flags['reset-custom'] || flags['reset-routing']);
  const explicitTarget = typeof flags.tag === 'string' ? flags.tag : typeof flags.to === 'string' ? flags.to : null;
  let target = explicitTarget || 'latest';
  if (!explicitTarget) {
    const checkRes = await checkForUpdate({ currentVersion, force: true, timeoutMs: 4000 });
    if (checkRes.ok && !checkRes.hasUpdate && !flags.force) {
      const skillRows = installSkills({ resetCustom: wantResetCustom });
      const tools = await verifyTools(used, flags);
      const failures = tools.filter((r) => !r.ok);
      if (failures.length) {
        print({ ok: false, upgraded: false, current: currentVersion, tools }, failures.map((r) => r.type + ': ' + r.error).join('\n'));
        return 1;
      }
      print(
        { ok: true, tools, upgraded: false, current: currentVersion, latest: checkRes.latest, skills: skillRows, resetCustom: wantResetCustom },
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

  const runSpec = (spec, env = process.env) =>
    flags.json
      ? spawnSync(spec.cmd, spec.args, {
          stdio: ['ignore', 'pipe', 'pipe'],
          encoding: 'utf8',
          windowsVerbatimArguments: spec.windowsVerbatimArguments,
          windowsHide: true,
          env,
        })
      : spawnSync(spec.cmd, spec.args, {
          stdio: 'inherit',
          windowsVerbatimArguments: spec.windowsVerbatimArguments,
          env,
        });

  if (!flags.json) io.out(`正在从 npm 安装 ${PACKAGE_NAME}@${target} ...`);
  const npmBin = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  const installPrefix = detectInstallPrefix(MONO_ROOT);
  const inst = runSpec(winCmdSpec(npmBin, buildUpgradeNpmArgs(target, { installPrefix })));
  if (inst.status !== 0) {
    const npmExitCode = inst.status ?? 1;
    const npmStderr = boundedTail(inst.stderr);
    const npmStdout = boundedTail(inst.stdout);
    const errMsg = `npm 全局安装失败（退出码 ${npmExitCode}），请检查网络或权限后重试。`;
    if (flags.json) {
      print(
        {
          ok: false,
          upgraded: false,
          target,
          npmExitCode,
          error: inst.error?.message || errMsg,
          ...(npmStderr ? { stderr: npmStderr } : {}),
          ...(npmStdout ? { stdout: npmStdout } : {}),
        },
        '',
      );
    } else {
      io.err(errMsg);
    }
    return npmExitCode;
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
  const upgradeEnv = { ...process.env, HBUS_NO_UPDATE_CHECK: '1' };
  let restartExitCode = 0;
  let restartStderr = '';
  if (daemonWasRunning) {
    const restartRun = runSpec(winCmdSpec(hbusBin, [...hbusEntryArgs, 'restart']), upgradeEnv);
    restartExitCode = restartRun.status ?? (restartRun.error ? 1 : 0);
    restartStderr = boundedTail(
      [restartRun.stderr, restartRun.stdout, restartRun.error?.message]
        .map((s) => String(s ?? '').trim())
        .filter(Boolean)
        .join('\n'),
    );
  }

  const initArgs = ['init', ...(wantResetCustom ? ['--reset-custom'] : []),
    ...(used.size ? ['--types', [...used].join(','), ...(flags.yes ? ['--yes'] : [])] : []),
    ...(flags.json ? ['--json'] : [])];
  const initRun = runSpec(winCmdSpec(hbusBin, [...hbusEntryArgs, ...initArgs]), upgradeEnv);
  const tools = parseJsonOr(initRun.stdout, null)?.tools ?? [];
  if (initRun.error) {
    installSkills({ resetCustom: wantResetCustom });
    print({ ok: false, upgraded: true, target, error: initRun.error.message }, '升级后无法启动初始化：' + initRun.error.message);
    return 1;
  } else if ((initRun.status ?? 1) !== 0) {
    const exitCode = initRun.status ?? 1;
    const initStderr = boundedTail(initRun.stderr);
    const initStdout = boundedTail(initRun.stdout);
    const msg = `Harness Bus 已安装 ${target}，但升级后执行初始化失败（退出码 ${exitCode}），请手动运行 "hbus init" 排查。`;
    if (flags.json) {
      print(
        {
          ok: false,
          upgraded: true,
          target,
          tools,
          initExitCode: exitCode,
          restartExitCode,
          ...(daemonWasRunning && restartExitCode !== 0 ? { daemonStale: true } : {}),
          error: msg,
          ...(initStderr ? { stderr: initStderr } : {}),
          ...(initStdout ? { stdout: initStdout } : {}),
          ...(restartStderr ? { restartStderr } : {}),
        },
        msg,
      );
    } else {
      io.err(`✗ ${msg}`);
    }
    return exitCode;
  }

  if (daemonWasRunning && restartExitCode !== 0) {
    const warnMsg = `⚠ Harness Bus 已升级至 ${target}，官方技能与默认选型/实战手册已刷新，${wantResetCustom ? '个人 custom.md 已重置' : '个人 custom.md 已保留'}；但运行中的旧守护进程未能自动重启（退出码 ${restartExitCode}），请待任务空闲后手动运行 "hbus restart"。`;
    print(
      {
        ok: false,
        upgraded: true,
        current: currentVersion,
        target,
        restartExitCode,
        daemonStale: true,
        resetCustom: wantResetCustom,
        warning: warnMsg,
        ...(restartStderr ? { restartStderr } : {}),
      },
      warnMsg,
    );
    return restartExitCode || 1;
  }

  const okMsg = `✓ Harness Bus 已升级至 ${target}，官方技能与默认选型/实战手册已刷新，${wantResetCustom ? '个人 custom.md 已重置。' : '个人 custom.md 已保留。'}`;
  print({ ok: true, tools, upgraded: true, current: currentVersion, target, restartExitCode, resetCustom: wantResetCustom }, okMsg);
  return 0;
}

export async function runUninstallCli({ flags, io, print }) {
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
  const preservedOnly = removed.filter((r) => !r.removed && r.customPreserved);
  const lines = [
    '=== Harness Bus 卸载清理结果 ===',
    ...removed
      .filter((r) => r.removed)
      .map((r) =>
        r.customPreserved
          ? `  ✓ 已移除官方技能: ${r.label}（已保留个人偏好 ${r.customFile}；如需一并删除请加 --force）`
          : `  ✓ 已移除技能: ${r.label} -> ${r.skillFile}`,
      ),
    ...(removed.every((r) => !r.removed)
      ? [
          preservedOnly.length
            ? '  · 官方技能文件已清理；以下目标仍保留个人 custom.md（如需一并删除请加 --force）:'
            : '  · 未发现已分发的技能文件',
          ...preservedOnly.map((r) => `      - ${r.label}: ${r.customFile}`),
        ]
      : preservedOnly.map((r) => `  · 已保留个人偏好: ${r.label} -> ${r.customFile}（如需一并删除请加 --force）`)),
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
