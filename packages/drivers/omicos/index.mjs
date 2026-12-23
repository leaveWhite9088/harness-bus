import { fileURLToPath } from 'node:url';
import { RULES_IN_PROMPT, defineDriver } from '../shared/index.mjs';
import { serviceStatus } from './service.mjs';

export default defineDriver('omicos', {
  serviceStatus,
  launch(install, { env = process.env } = {}) {
    const missing = this.install.requiredEnv.filter((key) => !env[key]?.trim());
    return {
      cmd: install.node,
      args: [fileURLToPath(new URL('./acp-adapter.mjs', import.meta.url))],
      env: {},
      missing,
      installHint: this.install.note,
    };
  },
  rules() {
    return RULES_IN_PROMPT;
  },
});
