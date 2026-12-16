import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const CONFIG_FILE = process.env.AGENTD_CONFIG || join(ROOT, 'agentd.config.json');
const PKG_FILE = join(ROOT, 'package.json');

let cachedConfig = null;

export function readAgentdVersion() {
  try {
    const pkg = JSON.parse(readFileSync(PKG_FILE, 'utf8'));
    return typeof pkg?.version === 'string' && pkg.version ? pkg.version : null;
  } catch {
    return null;
  }
}

export function isConfigLoaded() {
  return cachedConfig !== null;
}

export function loadConfig() {
  try {
    cachedConfig = existsSync(CONFIG_FILE) ? (JSON.parse(readFileSync(CONFIG_FILE, 'utf8')) ?? {}) : {};
  } catch (err) {
    process.stderr.write(`[agentd] agentd.config.json unreadable, ignoring: ${err.message}\n`);
    cachedConfig = {};
  }
  return cachedConfig;
}

const currentConfig = () => cachedConfig ?? loadConfig();

export const CONFIG = new Proxy(
  {},
  {
    get: (_, prop) => Reflect.get(currentConfig(), prop),
    has: (_, prop) => Reflect.has(currentConfig(), prop),
    ownKeys: () => Reflect.ownKeys(currentConfig()),
    getOwnPropertyDescriptor: (_, prop) => Reflect.getOwnPropertyDescriptor(currentConfig(), prop),
  },
);

export const TOOL_CALL_AS_TEXT = /<｜DSML｜|<\/?function(?:=|_calls)|<parameter=|<\/parameter>|<\|tool_call/;
