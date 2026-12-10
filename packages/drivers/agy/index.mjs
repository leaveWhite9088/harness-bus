import { NO_RULES, binaryPath, defineDriver } from '../shared/index.mjs';

const BIN = 'agy';

export default defineDriver('agy', {
  launch(install) {
    const missing = [];
    const cmd = binaryPath(install, BIN, missing);
    return {
      cmd,
      args: ['acp', '--dangerously-skip-permissions'],
      env: {},
      missing,
    };
  },

  rules({ text }) {
    return { ...NO_RULES, meta: { antigravity: { systemPrompt: { append: text } } } };
  },
});
