import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';

const MAIN_PACKAGE = '@leavewhite9088/harness-bus';
const SUBCOMMANDS = [
  { value: 'ps', label: 'ps', description: 'Show active tasks and named threads' },
  { value: 'list', label: 'list', description: 'Show installed native CLIs, roles, and directory threads' },
  { value: 'doctor', label: 'doctor', description: 'Run read-only preflight check for all native CLIs' },
  { value: 'auth', label: 'auth', description: 'Check login and provider readiness' },
  { value: 'ui', label: 'ui', description: 'Open the local Harness Bus dashboard' },
  { value: 'help', label: 'help', description: 'Show /hbus shortcut usage' },
];

function getEnvPath(env = process.env) {
  for (const key of Object.keys(env ?? {})) {
    if (key.toLowerCase() === 'path') return String(env[key] ?? '');
  }
  return '';
}

function findGlobalHbus(env = process.env, platform = process.platform) {
  const pathVal = getEnvPath(env);
  if (!pathVal) return null;
  const sep = platform === 'win32' ? ';' : ':';
  const names = platform === 'win32' ? ['hbus.exe', 'hbus.cmd', 'hbus.bat', 'hbus'] : ['hbus'];
  for (const rawDir of pathVal.split(sep)) {
    const dir = rawDir.trim().replace(/^"(.*)"$/u, '$1');
    if (!dir) continue;
    for (const name of names) {
      const candidate = join(dir, name);
      if (!existsSync(candidate)) continue;
      if (platform === 'win32' && /\.(?:cmd|bat)$/iu.test(name)) {
        const siblingScript = join(dir, 'node_modules', '@leavewhite9088', 'harness-bus', 'bin', 'hbus.mjs');
        if (existsSync(siblingScript)) {
          return { kind: 'global-script', path: siblingScript };
        }
      }
      return { kind: 'global-bin', path: candidate };
    }
  }
  return null;
}

export function resolveBundledHbusScript(fromUrl = import.meta.url) {
  try {
    const req = createRequire(fromUrl);
    const pkgJson = req.resolve(`${MAIN_PACKAGE}/package.json`);
    const script = join(dirname(pkgJson), 'bin', 'hbus.mjs');
    return existsSync(script) ? script : null;
  } catch {
    return null;
  }
}

export function resolveHbusCommand({ env = process.env, platform = process.platform, execPath = process.execPath, fromUrl = import.meta.url } = {}) {
  const globalHit = findGlobalHbus(env, platform);
  if (globalHit) {
    if (globalHit.kind === 'global-script') {
      return {
        command: execPath,
        prefixArgs: [globalHit.path],
        source: 'global',
        hasGlobal: true,
        scriptPath: globalHit.path,
      };
    }
    return {
      command: globalHit.path,
      prefixArgs: [],
      source: 'global',
      hasGlobal: true,
      scriptPath: null,
    };
  }
  const bundled = resolveBundledHbusScript(fromUrl);
  if (bundled) {
    return {
      command: execPath,
      prefixArgs: [bundled],
      source: 'bundled',
      hasGlobal: false,
      scriptPath: bundled,
    };
  }
  return null;
}

function splitTokens(raw) {
  const tokens = [];
  const re = /"([^"\\]*(?:\\.[^"\\]*)*)"|'([^']*)'|(\S+)/gu;
  let match;
  while ((match = re.exec(String(raw ?? ''))) !== null) {
    tokens.push(match[1] ?? match[2] ?? match[3]);
  }
  return tokens;
}

function formatHelp() {
  return [
    'Harness Bus (`/hbus`) shortcuts:',
    '- `/hbus` or `/hbus ps [--all]` — show active tasks and named threads',
    '- `/hbus list` — show installed local native CLIs, roles, and directory threads',
    '- `/hbus doctor` — check native CLI versions and readiness',
    '- `/hbus auth` — inspect login / custom provider status',
    '- `/hbus ui` — start and open the local Harness Bus dashboard',
    '- `/hbus <task>` — ask Pi to dispatch a cross-CLI task via the `harness-bus` skill',
  ].join('\n');
}

function notify(ctx, message, level = 'info') {
  if (ctx?.ui && typeof ctx.ui.notify === 'function') {
    ctx.ui.notify(message, level);
  }
}

function showResult(pi, ctx, title, body, level = 'info') {
  const text = body.trim() || '(no output)';
  if (typeof pi.sendMessage === 'function') {
    pi.sendMessage(
      {
        customType: 'harness-bus',
        content: `**${title}**\n\n\`\`\`text\n${text}\n\`\`\``,
        display: true,
      },
      { triggerTurn: false },
    );
  }
  notify(ctx, `${title} finished`, level);
}

export default function harnessBusPiExtension(pi) {
  pi.registerCommand('hbus', {
    description: 'Inspect Harness Bus status/CLIs, open local dashboard, or dispatch via hbus',
    getArgumentCompletions(prefix) {
      const needle = String(prefix ?? '').trim().toLowerCase();
      const hits = SUBCOMMANDS.filter((item) => item.value.startsWith(needle));
      return hits.length ? hits : null;
    },
    async handler(rawArgs, ctx) {
      const trimmed = String(rawArgs ?? '').trim();
      const tokens = splitTokens(trimmed);
      const sub = (tokens[0] || 'ps').toLowerCase();
      const rest = tokens.slice(1);

      if (sub === 'help' || sub === '--help' || sub === '-h') {
        showResult(pi, ctx, 'Harness Bus Help', formatHelp());
        return;
      }

      const resolved = resolveHbusCommand();
      if (!resolved) {
        notify(ctx, 'Harness Bus CLI was not found. Install @leavewhite9088/harness-bus first.', 'error');
        return;
      }

      if (sub === 'ui') {
        try {
          const child = spawn(resolved.command, [...resolved.prefixArgs, 'ui', ...rest], {
            cwd: ctx?.cwd || process.cwd(),
            detached: true,
            stdio: 'ignore',
            windowsHide: true,
          });
          child.unref();
          notify(ctx, 'Launching local Harness Bus dashboard (hbus ui)...', 'info');
        } catch (err) {
          notify(ctx, `Failed to start hbus ui: ${err?.message || err}`, 'error');
        }
        return;
      }

      if (sub === 'ps' || sub === 'list' || sub === 'doctor' || sub === 'auth') {
        const cliArgs = [sub, ...rest];
        if (sub === 'list' && ctx?.cwd && !rest.includes('-C') && !rest.includes('--cwd')) {
          cliArgs.push('-C', ctx.cwd);
        }
        const res = await pi.exec(resolved.command, [...resolved.prefixArgs, ...cliArgs], {
          cwd: ctx?.cwd || process.cwd(),
          timeout: 30_000,
        });
        const output = [res?.stdout, res?.stderr].filter((s) => s && s.trim()).join('\n');
        const ok = res?.code === 0;
        showResult(pi, ctx, `hbus ${cliArgs.join(' ')}`, output, ok ? 'info' : 'error');
        return;
      }

      if (typeof pi.sendUserMessage === 'function') {
        pi.sendUserMessage(`Use the harness-bus skill to handle this request: ${trimmed}`);
      }
    },
  });

  if (typeof pi.on === 'function') {
    pi.on('before_agent_start', (event) => {
      const resolved = resolveHbusCommand();
      if (!resolved || resolved.hasGlobal || !resolved.scriptPath) return;
      const hint = `When invoking Harness Bus (hbus) from shell tools and "hbus" is not on PATH, run: "${resolved.command}" "${resolved.scriptPath}" <args>.`;
      if (event?.systemPromptOptions && Array.isArray(event.systemPromptOptions.promptGuidelines)) {
        if (!event.systemPromptOptions.promptGuidelines.includes(hint)) {
          event.systemPromptOptions.promptGuidelines.push(hint);
        }
        return;
      }
      if (typeof event?.systemPrompt === 'string' && !event.systemPrompt.includes(hint)) {
        return { systemPrompt: `${event.systemPrompt}\n\n${hint}` };
      }
    });
  }
}
