import assert from 'node:assert/strict';
import { unlinkSync } from 'node:fs';
import net from 'node:net';
import { join, posix } from 'node:path';
import { spawn } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { attachLineReader, defaultPosixPipe } from '../../core/base/index.mjs';
import { sleep, withTmp } from '../lib/helpers.mjs';

async function connectWithRetry(pipe, attempts = 80) {
  let lastError;
  for (let i = 0; i < attempts; i += 1) {
    try {
      return await new Promise((resolve, reject) => {
        const socket = net.createConnection({ path: pipe });
        const onError = (err) => { socket.destroy(); reject(err); };
        socket.once('connect', () => { socket.off('error', onError); resolve(socket); });
        socket.once('error', onError);
      });
    } catch (err) {
      lastError = err;
      await sleep(50);
    }
  }
  throw lastError;
}

const callPipe = (socket, id, op) =>
  new Promise((resolve, reject) => {
    const onError = (err) => reject(err);
    let done = false;
    attachLineReader(socket, (line) => {
      if (done) return;
      done = true;
      socket.off('error', onError);
      const msg = JSON.parse(line);
      if (!msg.ok) reject(new Error(msg.error ?? `agentd ${op} failed`));
      else resolve(msg.result);
    }, { active: () => !done });
    socket.once('error', onError);
    socket.write(`${JSON.stringify({ id, op, args: {} })}\n`);
  });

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
  assert.equal(defaultPosixPipe(dataDir, { tmpDir: posix.join('/tmp', 't'.repeat(120)), uid: 42 }), shortTmpPipe);
});

test('agentd cold-starts with a long data directory over unix socket', { skip: process.platform === 'win32' }, async () => {
  await withTmp('hbus-unix-socket-', async (root) => {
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
      assert.equal((await callPipe(socket, 'hello', 'hello')).protocol, 3);
      assert.equal((await callPipe(socket, 'shutdown', 'daemon.shutdown')).stopping, true);
      await waitForExit(child);
    } finally {
      socket?.destroy();
      if (!child.killed && child.exitCode === null) child.kill('SIGTERM');
      try { unlinkSync(pipe); } catch {}
    }
  });
});
