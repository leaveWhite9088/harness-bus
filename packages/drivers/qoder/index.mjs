import { NO_RULES, RULES_IN_PROMPT, packageDir } from '../shared/index.mjs';

const PKG = '@qoder-ai/qodercli';

export default {
  type: 'qoder',
  label: 'Qoder',
  description: 'Alibaba Qoder CLI; native ACP, uses its own qodercli login and model catalog.',
  authHint: '运行 "qodercli login" 完成登录，或设置环境变量 QODER_PERSONAL_ACCESS_TOKEN',

  packages: [{ name: PKG, version: '1.1.105' }],
  verified: {
    on: '2026-12-04',
    note: 'ACP v1 over stdio, --yolo, --append-system-prompt-file, MCP servers, /compact and session/resume checked on 1.1.105',
  },
  capabilities: { compact: '/compact', rules: 'arg', mcp: 'acp', mcpStart: 'eager' },

  launch(install) {
    const missing = [];
    const dir = packageDir(install, PKG, missing);
    return {
      cmd: install.node,
      args: [`${dir}/bundle/qodercli.js`, '--acp', '--yolo'],
      env: {},
      missing,
    };
  },

  rules({ file }) {
    return file ? { ...NO_RULES, args: ['--append-system-prompt-file', file] } : RULES_IN_PROMPT;
  },
};
