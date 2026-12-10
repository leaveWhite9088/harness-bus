import { EventEmitter } from 'node:events';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const HBUS_BIN = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', 'cli', 'hbus.mjs');

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const settle = (p) => p.then((r) => ({ ok: true, r }), (e) => ({ ok: false, e }));

export function parseJson(str) {
  try {
    return JSON.parse(str);
  } catch {
    return null;
  }
}

export function runHbus(args, { dataDir, env = {}, input, cwd, timeout = 20_000 } = {}) {
  const base = { ...process.env };
  delete base.HARNESS_BUS_MANAGED_AGENT;
  delete base.HARNESS_BUS_MANAGED_TOKEN;
  return spawnSync(process.execPath, [HBUS_BIN, ...args], {
    encoding: 'utf8',
    ...(cwd ? { cwd } : {}),
    env: { ...base, ...(dataDir ? { AGENTD_DATA_DIR: dataDir } : {}), HBUS_NO_UPDATE_CHECK: '1', ...env },
    ...(input !== undefined ? { input } : {}),
    timeout,
  });
}

export function catchErr(fn) {
  try {
    fn();
    return null;
  } catch (err) {
    return err;
  }
}

export async function catchAsync(fn) {
  try {
    await fn();
    return null;
  } catch (err) {
    return err;
  }
}

export const throwsMatch = (fn, re = null) => {
  const err = catchErr(fn);
  return err !== null && (!re || re.test(String(err?.message ?? err)));
};

export const rejectsMatch = async (fn, re = null) => {
  const err = await catchAsync(fn);
  return err !== null && (!re || re.test(String(err?.message ?? err)));
};

export async function withEnv(patch, fn) {
  const prev = {};
  for (const [k, v] of Object.entries(patch)) {
    prev[k] = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try {
    return await fn();
  } finally {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

export async function withTmp(prefix, fn) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  try {
    return await fn(dir);
  } finally {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch {
    }
  }
}

export function makeFakeSock() {
  const events = [];
  const sock = { destroyed: false, writableLength: 0, write: (line) => events.push(JSON.parse(line)) };
  return { sock, events };
}

export function makeMockClientSock() {
  const sock = new EventEmitter();
  sock.destroyed = false;
  sock.ended = false;
  sock.unrefCount = 0;
  sock.setEncoding = () => {};
  sock.write = () => {};
  sock.ref = () => {};
  sock.unref = () => {
    sock.unrefCount += 1;
  };
  sock.end = () => {
    sock.ended = true;
  };
  sock.destroy = () => {
    sock.destroyed = true;
  };
  return sock;
}

export function writeBinWrapper(dir, baseName, scriptPath) {
  const isWin = process.platform === 'win32';
  const binPath = join(dir, isWin ? `${baseName}.cmd` : baseName);
  writeFileSync(
    binPath,
    isWin ? `@echo off\r\n"${process.execPath}" "${scriptPath}" %*\r\n` : `#!/bin/sh\nexec "${process.execPath}" "${scriptPath}" "$@"\n`,
    'utf8',
  );
  if (!isWin) chmodSync(binPath, 0o755);
  return binPath;
}
