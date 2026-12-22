import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join, sep } from 'node:path';

const HARNESS_BUS_PACKAGE = '@leavewhite9088/harness-bus';
const SKILL_NAME = 'harness-bus';
const PROVIDER_NAME = 'harness-bus';
const BUNDLED_SKILL_RANK = 600;
const HOST_SELF_CHECK_MARKER = '<!-- HOST_SELF_CHECK -->';

const DSH_SELF_CHECK_NOTE = [
  '> **主控自检提醒（DeepSeek Harness / DeepSeek 常见主力）** 给出结论前把推理依据、前置条件和上下游调用链影响补全，避免回答过短漏掉周边约束。',
  '> 如果当前通过第三方渠道切换了其他模型，以实际运行的模型为准，关键任务前对照 `references/routing.md` 第三、四节校准判断。',
].join('\n');

export const name = 'harness-bus';
export const inject = ['skills'];

export function resolveHarnessBusPaths(fromUrl = import.meta.url) {
  const require = createRequire(fromUrl);
  const pkgJsonPath = require.resolve(`${HARNESS_BUS_PACKAGE}/package.json`);
  const packageDir = dirname(pkgJsonPath);
  const skillDir = join(packageDir, 'packages', 'agentd', 'cli', 'skill');
  return {
    packageDir,
    cliEntry: join(packageDir, 'bin', 'hbus.mjs'),
    skillDir,
    skillFile: join(skillDir, 'SKILL.md'),
  };
}

export function parseSkillMarkdown(raw, filePath = 'SKILL.md') {
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/u.exec(raw);
  if (!match) {
    throw new Error(`harness-bus: ${filePath} is missing YAML frontmatter`);
  }
  let description = '';
  for (const line of match[1].split(/\r?\n/u)) {
    const idx = line.indexOf(':');
    if (idx <= 0) continue;
    const key = line.slice(0, idx).trim();
    if (key !== 'description') continue;
    description = line.slice(idx + 1).trim().replace(/^(['"])(.*)\1$/u, '$2');
    break;
  }
  if (!description) {
    throw new Error(`harness-bus: ${filePath} is missing a description field`);
  }
  return {
    description,
    content: raw.slice(match[0].length).trim(),
  };
}

export function renderDshSkillBody(body, cliEntry) {
  const withSelfCheck = body.includes(HOST_SELF_CHECK_MARKER)
    ? body.replace(HOST_SELF_CHECK_MARKER, DSH_SELF_CHECK_NOTE)
    : body;

  const pluginNote = [
    '',
    '## DeepSeek Harness 插件运行入口',
    '',
    '- 若当前终端已全局安装 `hbus`，可直接执行 `hbus <子命令>`。',
    '- 若未全局安装，请直接调用本插件随附的主程序入口（无需再全局装包，复用同一套 `~/.harness-bus` 后台守护进程与数据目录）：',
    '  - Bash / macOS / Linux：`"$DSH_NODE_EXECUTABLE" "$DSH_HARNESS_BUS_CLI" <子命令>`',
    '  - PowerShell / Windows：`& $env:DSH_NODE_EXECUTABLE $env:DSH_HARNESS_BUS_CLI <子命令>`',
    `  - 兜底入口路径：\`node "${cliEntry}" <子命令>\``,
  ].join('\n');

  return `${withSelfCheck}\n${pluginNote}`;
}

function isMissingFileError(error) {
  const code = error && typeof error === 'object' ? error.code : undefined;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

export function apply(ctx) {
  const paths = resolveHarnessBusPaths();
  let lastWarning = null;

  async function readBundledSkill(signal) {
    try {
      const raw = await readFile(paths.skillFile, { encoding: 'utf8', signal });
      const parsed = parseSkillMarkdown(raw, paths.skillFile);
      lastWarning = null;
      return { ok: true, ...parsed };
    } catch (error) {
      if (signal?.aborted) throw error;
      const message = String(error);
      if (lastWarning !== message) {
        lastWarning = message;
        ctx.logger?.warn?.(`harness-bus: skill unavailable: ${message}`);
      }
      return { ok: false, error, persistent: isMissingFileError(error) };
    }
  }

  ctx.skills.registerProvider((control) => ({
    name: PROVIDER_NAME,
    async list(options) {
      const read = await readBundledSkill(options?.signal);
      if (!read.ok) {
        return { candidates: [], complete: read.persistent };
      }
      return {
        candidates: [
          {
            name: SKILL_NAME,
            description: read.description,
            invocation: { modelInvocable: true, userInvocable: true },
            provider: PROVIDER_NAME,
            source: 'bundled',
            rank: BUNDLED_SKILL_RANK,
            resourceBase: { kind: 'directory', path: paths.skillDir.split(sep).join('/') },
            locator: paths.skillFile,
          },
        ],
        complete: true,
      };
    },
    async get(candidate, options) {
      const { rank: _rank, locator: _locator, ...summary } = candidate;
      const read = await readBundledSkill(options?.signal);
      if (!read.ok) {
        if (!read.persistent) throw read.error;
        control.invalidate();
        return undefined;
      }
      return {
        ...summary,
        content: renderDshSkillBody(read.content, paths.cliEntry),
      };
    },
  }));

  if (typeof ctx.inject === 'function') {
    ctx.inject(['shellEnv'], (shellCtx) => {
      shellCtx.shellEnv.register({
        name: PROVIDER_NAME,
        variables: {
          DSH_HARNESS_BUS_CLI: {
            description:
              'Absolute path to the bundled @leavewhite9088/harness-bus CLI entry (use with $DSH_NODE_EXECUTABLE when hbus is not installed globally).',
          },
        },
        resolve: () => ({ DSH_HARNESS_BUS_CLI: paths.cliEntry }),
      });
    });
  }
}
