import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { CLI_SPECS, CLI_TYPES } from '@harness-bus/catalog';
import { PROTOCOL, isRunning } from '../client/index.mjs';
import { collectAuthReport, formatAuthBrief } from './auth.mjs';
import { callerMeta, parseJsonOr, runPreflightAsync, strVal, withDaemon } from './common.mjs';
import { formatSkillStatusLines, statusSkills } from './skill-install.mjs';
import { compareSemver } from './update.mjs';

const KNOWN_CLI_TYPES = new Set(CLI_TYPES);
const GIT_WORKTREE_MIN_MAJOR = 2;
const GIT_WORKTREE_MIN_MINOR = 40;

export function isDaemonStale(hello, currentVersion) {
  if (!hello) return false;
  if (hello.protocol !== PROTOCOL) return true;
  if (currentVersion) {
    if (!hello.version) return true;
    const cmp = compareSemver(hello.version, currentVersion);
    if (cmp < 0) return true;
    if (cmp > 0) return false;
  }
  if (Array.isArray(hello.types) && CLI_SPECS.some((c) => !hello.types.includes(c.type))) return true;
  return false;
}

export function parseGitVersion(raw) {
  const m = /\b(\d+)\.(\d+)(?:\.(\d+))?/.exec(String(raw ?? ''));
  if (!m) return null;
  const major = Number(m[1]);
  const minor = Number(m[2]);
  const patch = m[3] !== undefined ? Number(m[3]) : 0;
  const version = m[3] !== undefined ? `${major}.${minor}.${patch}` : `${major}.${minor}`;
  const supportsWorktree = major > GIT_WORKTREE_MIN_MAJOR || (major === GIT_WORKTREE_MIN_MAJOR && minor >= GIT_WORKTREE_MIN_MINOR);
  return { version, major, minor, patch, supportsWorktree };
}

export function probeGitWorktreeSupport() {
  try {
    const r = spawnSync('git', ['--version'], { encoding: 'utf8', timeout: 2000, windowsHide: true });
    if (r.error || r.status !== 0) {
      return { installed: false, version: null, supportsWorktree: false };
    }
    const parsed = parseGitVersion(`${r.stdout ?? ''}\n${r.stderr ?? ''}`);
    if (!parsed) {
      return { installed: true, version: null, supportsWorktree: false };
    }
    return { installed: true, version: parsed.version, supportsWorktree: parsed.supportsWorktree };
  } catch {
    return { installed: false, version: null, supportsWorktree: false };
  }
}

export function formatDoctorCliLines(rows) {
  return (rows ?? []).flatMap((r) => {
    if (r.serviceStatus) {
      const { state, version, detail } = r.serviceStatus;
      const [mark, label] = { online: ['✓', '在线'], offline: ['✗', '离线'], unconfigured: ['·', '未配置'] }[state];
      return [`  ${mark} ${r.type.padEnd(10)} 只读服务${label}${version ? ` ${version}` : ''}：${detail}`];
    }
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

function formatGitWorktreeLine(git) {
  if (!git?.installed) {
    return 'Git 工作树隔离: · 未检测到 git（写码任务将直通主目录；安装 Git 2.40+ 可开启自动工作树隔离）';
  }
  if (!git.version) {
    return 'Git 工作树隔离: ? 已检测到 git 但未能解析版本号（自动工作树隔离需要 Git 2.40+）';
  }
  if (git.supportsWorktree) {
    return `Git 工作树隔离: ✓ Git ${git.version}（满足 2.40+ 要求，支持自动隔离工作树）`;
  }
  return `Git 工作树隔离: ⚠ Git ${git.version}（低于 2.40，无法开启自动工作树隔离；请升级 Git 至 2.40+ 后启用）`;
}

export async function runDoctorCli({ rest, flags, io, print, readCurrentVersion }) {
  const cliFlag = strVal(flags.cli).trim();
  const targetCli = (flags.probe ? rest[0] || cliFlag : cliFlag) || null;
  if (targetCli && !KNOWN_CLI_TYPES.has(targetCli)) {
    io.err(`未知原生工具 "${targetCli}"；可选: ${CLI_TYPES.join(', ')}`);
    return 2;
  }
  if (flags.fix || flags.yes) {
    if (!flags.fix || !cliFlag || flags.probe || flags['prune-worktrees']) {
      io.err('用法: hbus doctor --fix --cli <cli> [--yes] [--json]');
      return 2;
    }
    const { runFix } = await import('./repair.mjs');
    return runFix(cliFlag, { flags, print });
  }
  const wantPruneWorktrees = Boolean(flags['prune-worktrees']);
  const git = probeGitWorktreeSupport();
  const checkArgs = ['check', '--json', '--with-auth', ...(targetCli ? ['--type', targetCli] : [])];
  const [pre, hRes, running] = await Promise.all([
    runPreflightAsync(checkArgs),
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
      if (err?.code === 'PROTOCOL_MISMATCH' || /protocol mismatch/i.test(err?.message ?? '')) {
        try {
          daemonInfo = await withDaemon((c) => c.call('hello', {}), { start: false, allowProtocolMismatch: true });
        } catch {
        }
      }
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
  const parsedHealth = hRes && parseJsonOr(hRes.stdout, null);
  const healthData = !hRes ? null : Array.isArray(parsedHealth?.results)
    ? parsedHealth : { results: [], error: hRes.stderr || 'health check failed' };
  const serviceOnly = preData.rows?.length && preData.rows.every((r) => r.kind === 'service');
  const authReport = auth && !serviceOnly ? (await collectAuthReport({ preflight: auth })).report : null;
  const skills = statusSkills();
  const daemonStale = Boolean(daemonRunning && daemonInfo && isDaemonStale(daemonInfo, currentVersion));
  const payload = {
    daemonRunning,
    ...(daemonInfo?.version ? { daemonVersion: daemonInfo.version } : {}),
    ...(daemonStale ? { daemonStale: true } : {}),
    git,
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
        '零模型消耗检查 (--probe):',
        ...(healthData.results ?? []).map((r) => {
          if (r.skipped) return `  · ${String(r.type).padEnd(10)} skipped (${r.skipped})`;
          if (r.ok) return `  ✓ ${String(r.type).padEnd(10)} ready (${r.agent}, ${r.ms}ms)`;
          return `  ✗ ${String(r.type).padEnd(10)} failed (${r.ms}ms): ${r.error}`;
        }),
        ...(healthData.error ? [`  ✗ ${healthData.error}`] : []),
      ]
    : serviceOnly ? [] : ['提示: 运行 "hbus doctor --probe [cli]" 可实际拉起适配器做零模型消耗的协议握手检查。'];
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
    formatGitWorktreeLine(git),
    serviceOnly ? '本地服务探测:' : '原生 CLI 探测:',
    ...cliLines,
    ...healthLines,
    ...orphanLines,
    ...(serviceOnly ? [] : [
      '登录状态 (运行 "hbus auth" 查看完整登录指引):',
      ...(authReport ? formatAuthBrief(authReport) : ['  · (登录探测失败)']),
    ]),
    '技能安装状态:',
    ...formatSkillStatusLines(skills),
    ...(process.platform === 'win32'
      ? ['', 'Windows 驻留提示: 若在会自动回收子进程树的代理沙盒内高频调用短命令，建议在独立常驻终端启动 "hbus ui" 保持守护进程长驻，避免反复冷重启。']
      : []),
  ];
  print(payload, lines.join('\n'));
  if (preflightError) return 1;
  if (healthData && (hRes.status !== 0 || healthData.error ||
      (targetCli && !healthData.results.some((r) => r.type === targetCli && r.ok === true && !r.skipped)) ||
      healthData.results.some((r) => !r.skipped && !r.ok))) {
    return 1;
  }
  if (orphanReport?.errors?.length) return 1;
  return 0;
}
