'use strict';

const runtime = require('./runtime.js');

const FOCUS_REFRESH_COOLDOWN_MS = 15_000;

function createExtension(vscode, deps = {}) {
  const resolveHbus = deps.resolveHbusExecutable || runtime.resolveHbusExecutable;
  const probeHealth = deps.probeDashboardHealth || runtime.probeDashboardHealth;
  const waitReady = deps.waitForDashboardReady || runtime.waitForDashboardReady;

  let statusBarItem = null;
  let lastRefreshAt = 0;

  function getConfig() {
    const cfg = vscode.workspace.getConfiguration('harnessBus');
    return {
      port: runtime.normalizePort(cfg.get('dashboardPort', runtime.DEFAULT_DASHBOARD_PORT)),
      showStatusBar: cfg.get('showStatusBar', true) !== false,
    };
  }

  function workspaceCwd() {
    const folders = vscode.workspace.workspaceFolders;
    return Array.isArray(folders) && folders.length > 0 ? folders[0]?.uri?.fsPath : undefined;
  }

  function findOrCreateTerminal(name) {
    const existing = (vscode.window.terminals || []).find((t) => t.name === name);
    if (existing) return existing;
    const cwd = workspaceCwd();
    return vscode.window.createTerminal(cwd ? { name, cwd } : { name });
  }

  async function openExternalUrl(url) {
    const uri = vscode.Uri.parse(url);
    const target = typeof vscode.env.asExternalUri === 'function' ? await vscode.env.asExternalUri(uri) : uri;
    await vscode.env.openExternal(target);
  }

  async function refreshStatus({ force = false } = {}) {
    if (!statusBarItem) return { installed: false, dashboard: null };
    const { port, showStatusBar } = getConfig();
    if (!showStatusBar) {
      statusBarItem.hide();
      return { installed: false, dashboard: null };
    }
    const now = Date.now();
    if (!force && now - lastRefreshAt < FOCUS_REFRESH_COOLDOWN_MS) {
      statusBarItem.show();
      return null;
    }
    lastRefreshAt = now;
    const hbus = resolveHbus();
    const dashboard = hbus.installed ? await probeHealth(port) : { running: false, activeRuns: 0, threadCount: 0, url: runtime.dashboardUrl(port) };
    const view = runtime.formatStatusBarState({ installed: hbus.installed, dashboard });
    statusBarItem.text = view.text;
    statusBarItem.tooltip = view.tooltip;
    statusBarItem.show();
    return { installed: hbus.installed, dashboard };
  }

  async function promptInstallGuide() {
    const choice = await vscode.window.showInformationMessage(
      '未检测到本机 Harness Bus（hbus）CLI。请先在终端全局安装主包并初始化（绝不静默后台安装）。',
      '在终端中安装并初始化',
      '查看上手文档',
    );
    if (choice === '在终端中安装并初始化') {
      const term = findOrCreateTerminal('Harness Bus');
      term.show(false);
      // Pre-fill visible command without auto-executing so the user confirms with Enter.
      term.sendText(runtime.buildTerminalCommand('install'), false);
    } else if (choice === '查看上手文档') {
      await openExternalUrl(runtime.DOCS_URL);
    }
  }

  async function ensureInstalledOrGuide() {
    const hbus = resolveHbus();
    if (hbus.installed) return true;
    await refreshStatus({ force: true });
    await promptInstallGuide();
    return false;
  }

  async function runCliInTerminal(action, terminalName = 'Harness Bus') {
    if (action !== 'install' && !(await ensureInstalledOrGuide())) return;
    const { port } = getConfig();
    const term = findOrCreateTerminal(terminalName);
    term.show(false);
    term.sendText(runtime.buildTerminalCommand(action, { port }), true);
    void refreshStatus({ force: true });
  }

  async function openDashboard() {
    if (!(await ensureInstalledOrGuide())) return;
    const { port } = getConfig();
    const initial = await probeHealth(port);
    if (initial.running) {
      await openExternalUrl(initial.url);
      void refreshStatus({ force: true });
      return;
    }

    const term = findOrCreateTerminal('Harness Bus UI');
    term.show(true);
    term.sendText(runtime.buildTerminalCommand('ui', { port }), true);

    const ready = await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: `正在启动 Harness Bus 本地仪表盘 (127.0.0.1:${port})…`,
        cancellable: false,
      },
      () => waitReady(port, { probe: probeHealth }),
    );

    void refreshStatus({ force: true });
    if (ready.running) {
      await openExternalUrl(ready.url);
    } else {
      vscode.window.showWarningMessage(`等待本地仪表盘就绪超时，请在 "Harness Bus UI" 终端查看输出或手动访问 ${ready.url}。`);
    }
  }

  async function openQuickMenu() {
    const state = (await refreshStatus({ force: true })) || { installed: resolveHbus().installed, dashboard: null };
    const { port } = getConfig();
    const items = state.installed
      ? [
          {
            label: '$(browser) 打开轻量仪表盘 (hbus ui)',
            description: state.dashboard?.running ? `已在 127.0.0.1:${port} 运行` : `启动本地仪表盘 (127.0.0.1:${port})`,
            action: 'openDashboard',
          },
          { label: '$(pulse) 快速体检 (hbus doctor)', description: '检查已安装原生 CLI、版本与技能状态', action: 'doctor' },
          { label: '$(list-tree) 查看活跃任务 (hbus ps --watch)', description: '实时观测后台子代理会话与任务', action: 'ps' },
          { label: '$(tools) 初始化 / 分发技能 (hbus init)', description: '自检并刷新本地客户端技能目录', action: 'init' },
          { label: '$(cloud-download) 升级 Harness Bus (hbus upgrade)', description: '安全检查并升级全局主包与官方技能', action: 'upgrade' },
          { label: '$(book) 打开主仓上手文档', description: runtime.REPO_URL, action: 'docs' },
        ]
      : [
          {
            label: '$(terminal) 安装并初始化 Harness Bus CLI',
            description: '打开集成终端填入安装命令（需按回车确认执行）',
            action: 'installGuide',
          },
          { label: '$(book) 打开主仓上手文档', description: runtime.REPO_URL, action: 'docs' },
        ];

    const picked = await vscode.window.showQuickPick(items, {
      title: 'Harness Bus',
      placeHolder: state.installed ? '选择一个 Harness Bus 快捷操作' : '未检测到本地 hbus CLI',
    });
    if (!picked) return;

    switch (picked.action) {
      case 'openDashboard':
        await openDashboard();
        break;
      case 'doctor':
      case 'ps':
      case 'init':
      case 'upgrade':
        await runCliInTerminal(picked.action);
        break;
      case 'installGuide': {
        const term = findOrCreateTerminal('Harness Bus');
        term.show(false);
        term.sendText(runtime.buildTerminalCommand('install'), false);
        break;
      }
      case 'docs':
        await openExternalUrl(runtime.DOCS_URL);
        break;
      default:
        break;
    }
  }

  function onActivate(context) {
    statusBarItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
    statusBarItem.command = 'harnessBus.menu';
    context.subscriptions.push(statusBarItem);

    const commands = [
      ['harnessBus.menu', openQuickMenu],
      ['harnessBus.openDashboard', openDashboard],
      ['harnessBus.doctor', () => runCliInTerminal('doctor')],
      ['harnessBus.ps', () => runCliInTerminal('ps')],
      ['harnessBus.init', () => runCliInTerminal('init')],
      ['harnessBus.upgrade', () => runCliInTerminal('upgrade')],
      ['harnessBus.openDocs', () => openExternalUrl(runtime.DOCS_URL)],
    ];
    for (const [id, handler] of commands) {
      context.subscriptions.push(vscode.commands.registerCommand(id, handler));
    }

    if (typeof vscode.workspace.onDidChangeConfiguration === 'function') {
      context.subscriptions.push(
        vscode.workspace.onDidChangeConfiguration((e) => {
          if (e.affectsConfiguration('harnessBus')) {
            void refreshStatus({ force: true });
          }
        }),
      );
    }

    if (typeof vscode.window.onDidChangeWindowState === 'function') {
      context.subscriptions.push(
        vscode.window.onDidChangeWindowState((state) => {
          if (state?.focused) {
            void refreshStatus({ force: false });
          }
        }),
      );
    }

    void refreshStatus({ force: true });
  }

  function onDeactivate() {
    statusBarItem = null;
  }

  return { activate: onActivate, deactivate: onDeactivate, refreshStatus };
}

let activeInstance = null;

function activate(context) {
  // Lazy-require host vscode module so pure Node tests can load createExtension cleanly.
  const vscode = require('vscode');
  activeInstance = createExtension(vscode);
  return activeInstance.activate(context);
}

function deactivate() {
  if (activeInstance) {
    activeInstance.deactivate();
    activeInstance = null;
  }
}

module.exports = { activate, deactivate, createExtension };
