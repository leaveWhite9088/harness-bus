#!/usr/bin/env node
import { runCli } from './commands.mjs';

try {
  const code = await runCli(process.argv.slice(2));
  process.exit(code);
} catch (err) {
  const msg = err?.message ?? String(err);
  process.stderr.write(`错误: ${msg}\n`);
  if (process.env.HBUS_DEBUG === '1' && err?.stack) {
    process.stderr.write(`${err.stack}\n`);
  }
  process.exit(1);
}
