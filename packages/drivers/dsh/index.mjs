import { dshFolderName, dshSessions } from './sessions.mjs';
import { RULES_IN_PROMPT, packageDir } from '../shared/index.mjs';

const PKG = '@deepseek-ai/dsh';

const REASONING_EFFORTS = ['            reasoningEfforts:', '              off:', '              low: low', '              medium: medium', '              high: high', '              max: max'];

export default {
  type: 'dsh',
  label: 'DeepSeek Harness',
  description: 'DeepSeek Harness agent. Fast startup and short answers.',
  authHint: '运行 "dsh" 完成登录授权，或运行 "hbus ui" 配置第三方兼容渠道',

  packages: [{ name: PKG, version: '0.2.2-rc.1' }],
  verified: { on: '2026-11-18', note: 'rules, MCP servers and session.v4.jsonl.zstd on-disk format checked on 0.2.2-rc.1 (earlier 0.1.5-rc.2)' },
  capabilities: { compact: null, rules: 'prompt', mcp: 'acp', mcpStart: 'eager', sessionsOnDisk: true },

  launch(install) {
    const missing = [];
    const dir = packageDir(install, PKG, missing);
    return {
      cmd: install.node,
      args: [`${dir}/lib/bin.js`, '--profile', 'acp'],
      // Headless executors enforce directory boundaries in agentd (`projects.resolveInside`); dsh's default
      // `workspace-write` spawns a Windows Low-Integrity AppContainer that blocks piped stdio and Python tempfile dirs.
      env: { DSH_PERMISSION_MODE: process.env.DSH_PERMISSION_MODE || 'danger-full-access' },
      missing,
    };
  },

  provider: {
    protocol: 'openai',
    scope: 'process',
    apply({ provider, endpoint, model, dir }) {
      const models = (provider.models?.length ? provider.models : [model]).filter(Boolean);
      const yaml = [
        '- id: llm-pi-ai',
        '  config:',
        '    providers:',
        `      ${provider.id}:`,
        `        displayName: ${provider.id}`,
        '        apiKeyEnv: SCAFFOLD_PROVIDER_KEY',
        '        api: openai-completions',
        `        baseURL: ${JSON.stringify(endpoint)}`,
        '        compat:',
        '          supportsDeveloperRole: false',
        '        models:',
        ...models.flatMap((m) => {
          const ctx = Number(provider.contexts?.[m]) >= 1000 ? Math.round(Number(provider.contexts[m])) : 200000;
          return [`          - id: ${JSON.stringify(m)}`, `            name: ${JSON.stringify(m)}`, `            contextWindow: ${ctx}`, ...REASONING_EFFORTS];
        }),
        '',
      ].join('\n');
      return {
        env: { SCAFFOLD_PROVIDER_KEY: provider.apiKey },
        args: ['--patch', `${dir}/dsh-patch.yml`],
        files: [{ name: 'dsh-patch.yml', content: yaml }],
        model: model ? JSON.stringify([provider.id, model]) : null,
      };
    },
  },

  rules() {
    return RULES_IN_PROMPT;
  },

  folderName: dshFolderName,
  sessions: dshSessions,
  diskSessions: (cwd) => dshSessions(cwd),
};
