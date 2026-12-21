import { isAbsolute } from 'node:path';
import { RULES_IN_PROMPT, defineDriver, isFileSafe, packageDir } from '../shared/index.mjs';

const PKG = 'zcode-acp-server';
const HEADLESS_MODE = 'yolo';

export default defineDriver('zcode', {
  setupError(env = process.env) {
    const bin = String(env.ZCODE_BIN ?? '').trim();
    if (bin && isAbsolute(bin) && !isFileSafe(bin)) {
      return 'ZCODE_BIN 未指向有效的 ZCode 可执行文件，请检查路径。';
    }
    return null;
  },

  launch(install) {
    const missing = [];
    const dir = packageDir(install, PKG, missing);
    const mode = String(process.env.ZCODE_ACP_MODE ?? '').trim() || HEADLESS_MODE;
    return {
      cmd: install.node,
      args: [`${dir}/dist/cli.js`, 'server', '--backend', 'zcode'],
      env: {
        // Stay on Harness Bus's managed Node runtime (no Bun handover or background compile).
        ZCODE_ACP_RUNTIME: 'node',
        ZCODE_ACP_COMPILE: '0',
        // Headless full-access baseline without sandbox prompts or remote hub auto-spawn.
        ZCODE_ACP_MODE: mode,
        ZCODE_ACP_SANDBOX: '0',
        ZCODE_ACP_REMOTE: '0',
        ...(install.node ? { ZCODE_NODE: install.node } : {}),
      },
      missing,
    };
  },

  rules() {
    return RULES_IN_PROMPT;
  },
});
