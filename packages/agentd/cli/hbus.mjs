#!/usr/bin/env node
const [nodeMajor, nodeMinor] = String(process.versions.node || '0.0').split('.').map(Number);
if (nodeMajor < 22 || (nodeMajor === 22 && nodeMinor < 12)) {
  process.stderr.write(`Harness Bus 需要 Node.js 22.12+，当前为 v${process.versions.node}。请升级 Node.js 后重试。\n`);
  process.exit(1);
}

const { runCli } = await import('./commands.mjs');

for (const stream of [process.stdout, process.stderr]) {
  stream.on('error', (err) => {
    if (err?.code === 'EPIPE') process.exit(0);
  });
}

function exitClean(code) {
  process.exitCode = code;
  const done = () => process.exit(code);
  const flushErr = () => {
    if (!process.stderr.writable || process.stderr.destroyed) done();
    else process.stderr.write('', done);
  };
  if (!process.stdout.writable || process.stdout.destroyed) flushErr();
  else process.stdout.write('', flushErr);
}

try {
  const code = await runCli(process.argv.slice(2));
  exitClean(code);
} catch (err) {
  const msg = err?.message ?? String(err);
  process.stderr.write(`错误: ${msg}\n`);
  if (process.env.HBUS_DEBUG === '1' && err?.stack) {
    process.stderr.write(`${err.stack}\n`);
  }
  exitClean(1);
}
