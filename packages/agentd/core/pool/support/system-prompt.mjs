import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { getDriver } from '@harness-bus/drivers';
import { instanceIdOf, workspacePath } from '../../base/index.mjs';
import { log } from '../../env/index.mjs';

const safe = (s) => String(s).replace(/[^A-Za-z0-9._~-]/g, '_');

function rulesFilePath(name) {
  return join(workspacePath(name, 'rules'), `${safe(instanceIdOf(name))}.md`);
}

export function cleanupRulesFile(name) {
  if (!name) return;
  try {
    rmSync(rulesFilePath(name), { force: true });
  } catch {}
}

export function injectionFor(type, text, name) {
  const none = { args: [], env: {}, meta: null, prefix: false, file: null };
  if (!text?.trim()) return none;

  const dir = workspacePath(name, 'rules');
  let file = rulesFilePath(name);
  try {
    mkdirSync(dir, { recursive: true });
    writeFileSync(file, text, 'utf8');
  } catch (err) {
    log(`[${name}] could not write the rules file:`, err.message);
    file = null;
  }

  const d = getDriver(type);
  const how = d ? d.rules({ text, file, env: process.env }) : { ...none, prefix: true };
  return { ...none, ...how, file };
}
