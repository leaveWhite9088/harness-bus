import { chmodSync, closeSync, existsSync, fstatSync, mkdirSync, openSync, readSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

let seq = 0;

export const DAEMON_LOG_MAX_BYTES = 5 * 1024 * 1024;
const LOG_TAIL_MAX_BYTES = 512 * 1024;

export function atomicWriteFile(file, content, { mode = null } = {}) {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${++seq}`;
  try {
    writeFileSync(tmp, content, mode != null ? { encoding: 'utf8', mode } : 'utf8');
    renameSync(tmp, file);
    if (mode != null) {
      // Best-effort permission tightening (no-op on Windows).
      try { chmodSync(file, mode); } catch {}
    }
  } catch (err) {
    try { rmSync(tmp, { force: true }); } catch {}
    throw err;
  }
}

export function attachLineReader(stream, onLine, { maxLine = 0, onOverflow = null, active = null } = {}) {
  let buf = '';
  stream.setEncoding('utf8');
  stream.on('data', (chunk) => {
    if (active && !active()) return;
    buf += chunk;
    if (maxLine > 0 && buf.length > maxLine) {
      // a client that never ends a line would grow this without limit
      buf = '';
      onOverflow?.();
      return;
    }
    let i;
    while ((i = buf.indexOf('\n')) !== -1) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (line) onLine(line);
    }
  });
}

export function atomicWriteJson(file, value, opts) {
  atomicWriteFile(file, JSON.stringify(value, null, 2) + '\n', opts);
}

export function rotateFileIfLarge(file, maxBytes = DAEMON_LOG_MAX_BYTES, backupFile = `${file}.1`) {
  try {
    if (!existsSync(file)) return false;
    const size = statSync(file).size;
    if (!Number.isFinite(size) || size < maxBytes) return false;
    try { rmSync(backupFile, { force: true }); } catch {}
    renameSync(file, backupFile);
    return true;
  } catch {
    return false;
  }
}

export function readTailLines(file, lines = 80, { maxLines = 1000, maxBytes = LOG_TAIL_MAX_BYTES } = {}) {
  const count = Math.max(1, Math.min(maxLines, Number(lines) || 80));
  let fd = null;
  try {
    fd = openSync(file, 'r');
    const size = fstatSync(fd).size;
    if (!size) return [];
    const byteBudget = Math.max(1024, Number(maxBytes) || LOG_TAIL_MAX_BYTES);
    const toRead = Math.min(size, byteBudget);
    const start = size - toRead;
    const buf = Buffer.allocUnsafe(toRead);
    let offset = 0;
    while (offset < toRead) {
      const n = readSync(fd, buf, offset, toRead - offset, start + offset);
      if (n <= 0) break;
      offset += n;
    }
    let text = buf.subarray(0, offset).toString('utf8');
    if (start > 0) {
      const nl = text.indexOf('\n');
      text = nl >= 0 ? text.slice(nl + 1) : '';
    }
    text = text.replace(/\r?\n$/, '');
    if (!text) return [];
    return text.split(/\r?\n/).slice(-count);
  } finally {
    if (fd !== null) {
      try { closeSync(fd); } catch {}
    }
  }
}
