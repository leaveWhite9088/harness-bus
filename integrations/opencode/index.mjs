import { existsSync } from 'node:fs';
import { appendPathEntry, hasGlobalHbus, resolveBundledHbus, resolveNodeExecutable, SKILLS_DIR } from './runtime.mjs';

// OpenCode's plugin loader invokes exported functions from the plugin entry module;
// keep helper exports in ./runtime.mjs so this entry exposes only HarnessBusPlugin.
export const HarnessBusPlugin = async () => {
  const bundled = resolveBundledHbus();

  return {
    config: async (config) => {
      if (!config || typeof config !== 'object') return;
      if (existsSync(SKILLS_DIR)) {
        config.skills = config.skills && typeof config.skills === 'object' ? config.skills : {};
        config.skills.paths = Array.isArray(config.skills.paths) ? config.skills.paths : [];
        if (!config.skills.paths.includes(SKILLS_DIR)) {
          config.skills.paths.push(SKILLS_DIR);
        }
      }
      config.command = config.command && typeof config.command === 'object' ? config.command : {};
      if (!config.command.hbus) {
        config.command.hbus = {
          description: 'Inspect Harness Bus status/CLIs or dispatch a task via hbus',
          template:
            'Load the `harness-bus` skill. If arguments were provided (`$ARGUMENTS`), handle that Harness Bus request; otherwise run `hbus list` and `hbus ps` (read-only) and summarize ready local native CLIs and active threads in plain language.',
        };
      }
      if (!config.command['hbus-ui']) {
        config.command['hbus-ui'] = {
          description: 'Open the local Harness Bus lightweight dashboard',
          template:
            'Load the `harness-bus` skill and start the local Harness Bus dashboard (`hbus ui`) in the background without blocking this conversation, then share the local URL with the user.',
        };
      }
    },

    'shell.env': async (_input, output) => {
      if (!output?.env || typeof output.env !== 'object') return;
      if (bundled?.scriptPath && !output.env.OPENCODE_HARNESS_BUS_CLI) {
        output.env.OPENCODE_HARNESS_BUS_CLI = bundled.scriptPath;
      }
      const nodeBin = resolveNodeExecutable({ env: { ...process.env, ...output.env } });
      if (nodeBin && nodeBin !== 'node' && !output.env.HBUS_NODE_BIN) {
        output.env.HBUS_NODE_BIN = nodeBin;
      }
      if (bundled?.binDir) {
        appendPathEntry(output.env, bundled.binDir);
      }
    },

    'experimental.chat.system.transform': async (_input, output) => {
      if (!Array.isArray(output?.system) || !bundled?.scriptPath) return;
      if (hasGlobalHbus()) return;
      const nodeBin = resolveNodeExecutable();
      const hint = `Harness Bus fallback: if \`hbus\` is not directly on PATH, invoke it via Node.js 22+ as \`"${nodeBin}" "${bundled.scriptPath}" <args>\` (or \`"$HBUS_NODE_BIN" "$OPENCODE_HARNESS_BUS_CLI" <args>\`). Never invoke the \`opencode\` binary to run \`hbus.mjs\`.`;
      if (!output.system.includes(hint)) {
        output.system.push(hint);
      }
    },
  };
};

export default HarnessBusPlugin;
