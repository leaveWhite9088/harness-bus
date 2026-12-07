import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { connect } from '../client/index.mjs';
import { isMainModule, killTree, waitForProcessExit } from '../core/base/index.mjs';

function resolveIsolatedEndpoint(dataDir, fallbackPipe) {
  const endpointFile = join(dataDir, 'agentd.endpoint.json');
  try {
    if (existsSync(endpointFile)) {
      const ep = JSON.parse(readFileSync(endpointFile, 'utf8'));
      if (ep?.transport === 'tcp' && typeof ep.port === 'number' && Number.isFinite(ep.port) && ep.port > 0) {
        return { port: ep.port, host: ep.host || '127.0.0.1' };
      }
      if (ep?.transport === 'pipe' && ep.path) return { path: ep.path };
    }
  } catch {
  }
  return fallbackPipe ? { path: fallbackPipe } : null;
}

// Verify daemon identity through the private isolated socket/pipe before shutting down or force-killing.
// Never blindly kill a stale PID read from agentd.endpoint.json when the pipe is unreachable,
// because the OS may have reused that PID for an unrelated process.
export async function stopIsolatedDaemon({ dataDir, pipe = null, timeoutMs = 5_000 } = {}) {
  const endpoint = resolveIsolatedEndpoint(dataDir, pipe);
  if (!endpoint) return { mode: 'not-running', pid: null };

  let client = null;
  try {
    client = await connect({ spawnOnDemand: false, endpoint });
  } catch {
    return { mode: 'not-running', pid: null };
  }

  let livePid = null;
  try {
    const hello = await client.call('hello', {}, { timeoutMs: 2_000 });
    livePid = Number(hello?.pid);
    await client.call('daemon.shutdown', {}, { timeoutMs: 2_000 }).catch(() => {});
  } catch {
  } finally {
    try {
      client.close();
    } catch {
    }
  }

  if (!Number.isInteger(livePid) || livePid <= 0 || livePid === process.pid) {
    return { mode: 'stopped', pid: null };
  }

  if (await waitForProcessExit(livePid, timeoutMs, 100)) {
    return { mode: 'stopped', pid: livePid };
  }

  try {
    killTree({ pid: livePid, kill: (sig) => process.kill(livePid, sig) });
  } catch {
  }
  await waitForProcessExit(livePid, 3_000, 50);
  return { mode: 'killed', pid: livePid };
}

async function main() {
  const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
  const root = mkdtempSync(join(tmpdir(), 'agentd-iso-'));
  const dataDir = join(root, 'data');
  const tmpDir = join(root, 'tmp');
  mkdirSync(dataDir);
  mkdirSync(tmpDir);
  const tag = Date.now().toString(36);
  const pipe = process.platform === 'win32' ? `\\\\.\\pipe\\agentd-iso-${tag}` : join(root, 'agentd.sock');
  const env = { ...process.env, TEMP: tmpDir, TMP: tmpDir, TMPDIR: tmpDir, AGENTD_DATA_DIR: dataDir, AGENTD_PIPE: pipe, AGENTD_PORT: '', AGENTD_STOP_WAIT_MS: '5000' };
  delete env.AGENTD_PORT;
  const scripts = process.argv.slice(2).length ? process.argv.slice(2) : ['test:unit'];
  console.log(`private daemon: data ${dataDir}, pipe ${pipe}`);

  let code = 0;
  for (const script of scripts) {
    code = await new Promise((resolve) => {
      const child = spawn(process.platform === 'win32' ? 'npm.cmd' : 'npm', ['run', script], { cwd: ROOT, env, stdio: 'inherit', shell: process.platform === 'win32' });
      child.on('close', (c) => resolve(c ?? 1));
    });
    if (code) break;
  }

  await stopIsolatedDaemon({ dataDir, pipe });
  await new Promise((r) => setTimeout(r, 200));
  try {
    rmSync(root, { recursive: true, force: true });
  } catch {
  }
  process.exit(code);
}

if (isMainModule(import.meta.url)) {
  await main();
}
