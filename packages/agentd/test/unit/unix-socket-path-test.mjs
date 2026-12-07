import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, unlinkSync } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join, posix } from 'node:path';
import { spawn } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { defaultPosixPipe } from '../../core/base/index.mjs';

function connect(pipe) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ path: pipe });
    const onError = (err) => {
      socket.destroy();
      reject(err);
    };
    socket.once('connect', () => {
      socket.off('error', onError);
      resolve(socket);
    });
    socket.once('error', onError);
  });
}

function call(socket, id, op) {
  return new Promise((resolve, reject) => {
    let buf = '';
    const onData = (chunk) => {
      buf += chunk;
      const end = buf.indexOf('\n');
      if (end === -1) return;
      socket.off('data', onData);
      socket.off('error', onError);
      const message = JSON.parse(buf.slice(0, end));
      if (!message.ok) reject(new Error(message.error ?? `agentd ${op} failed`));
      else resolve(message.result);
    };
    const onError = (err) => {
      socket.off('data', onData);
      reject(err);
    };
    socket.on('data', onData);
    socket.once('error', onError);
    socket.write(JSON.stringify({ id, op, args: {} }) + '\n');
  });
}

async function connectWithRetry(pipe, attempts = 80) {
  let lastError;
  for (let i = 0; i < attempts; i += 1) {
    try {
      return await connect(pipe);
    } catch (err) {
      lastError = err;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }
  throw lastError;
}

function waitForExit(child, timeoutMs = 10_000) {
  return new Promise((resolve, reject) => {
    const onExit = (...args) => {
      clearTimeout(timer);
      resolve(args);
    };
    const timer = setTimeout(() => {
      child.off('exit', onExit);
      reject(new Error('agentd did not exit after shutdown'));
    }, timeoutMs);
    child.once('exit', onExit);
  });
}

test('defaultPosixPipe keeps short paths and hashes long paths', () => {
  assert.equal(defaultPosixPipe('/tmp/harness-bus'), '/tmp/harness-bus/agentd.sock');

  const dataDir = posix.join('/tmp', 'd'.repeat(130));
  const shortTmpPipe = defaultPosixPipe(dataDir, { tmpDir: '/tmp', uid: 42 });
  assert.ok(Buffer.byteLength(posix.join(dataDir, 'agentd.sock')) > 100);
  assert.match(shortTmpPipe, /^\/tmp\/hbus-42-[0-9a-f]{12}\.sock$/);
  assert.ok(Buffer.byteLength(shortTmpPipe) <= 100);

  const longTmpDir = posix.join('/tmp', 't'.repeat(120));
  assert.equal(defaultPosixPipe(dataDir, { tmpDir: longTmpDir, uid: 42 }), shortTmpPipe);
});

test('agentd cold-starts with a long data directory over unix socket', { skip: process.platform === 'win32' }, async () => {
  const root = mkdtempSync(join(tmpdir(), 'hbus-unix-socket-'));
  const dataDir = join(root, 'd'.repeat(130));
  const pipe = defaultPosixPipe(dataDir);
  const daemon = fileURLToPath(new URL('../../daemon/agentd.mjs', import.meta.url));
  const env = { ...process.env, AGENTD_DATA_DIR: dataDir };
  delete env.AGENTD_PIPE;
  delete env.AGENTD_PORT;

  const child = spawn(process.execPath, [daemon], { cwd: process.cwd(), env, stdio: ['ignore', 'pipe', 'pipe'] });
  let socket;
  try {
    socket = await connectWithRetry(pipe);
    const hello = await call(socket, 'hello', 'hello');
    assert.equal(hello.protocol, 3);
    const shutdown = await call(socket, 'shutdown', 'daemon.shutdown');
    assert.equal(shutdown.stopping, true);
    await waitForExit(child);
  } finally {
    socket?.destroy();
    if (!child.killed && child.exitCode === null) child.kill('SIGTERM');
    rmSync(root, { recursive: true, force: true });
    try {
      unlinkSync(pipe);
    } catch {
    }
  }
});
