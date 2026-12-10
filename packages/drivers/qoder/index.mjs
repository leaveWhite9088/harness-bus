import { NO_RULES, RULES_IN_PROMPT, defineDriver, packageDir } from '../shared/index.mjs';

const PKG = '@qoder-ai/qodercli';

export default defineDriver('qoder', {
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
});
