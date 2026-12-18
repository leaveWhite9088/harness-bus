import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, sep } from 'node:path';
import { instanceIdOf, workspaceDir, workspacePath } from '../base/index.mjs';

const safe = (s) => String(s).replace(/[^A-Za-z0-9._~-]/g, '_');
const dirFor = (instance) => workspacePath(instance, 'transcripts', safe(instanceIdOf(instance)));
const fileFor = (instance, sessionId) => join(dirFor(instance), `${safe(sessionId)}.jsonl`);

export function findJobSessionInfo(instance, jobId) {
  try {
    const dir = dirFor(instance);
    const files = readdirSync(dir)
      .filter((f) => f.endsWith('.jsonl'))
      .map((f) => ({ f, t: statSync(join(dir, f)).mtimeMs }))
      .sort((a, b) => b.t - a.t)
      .slice(0, 8);
    const needle = `"jobId":"${jobId}"`;
    for (const { f } of files) {
      const content = readFileSync(join(dir, f), 'utf8');
      if (!content.includes(needle)) continue;
      let model = null;
      for (const line of content.split('\n')) {
        if (!line.includes(needle)) continue;
        try {
          const rec = JSON.parse(line);
          if (rec?.jobId === jobId && typeof rec.model === 'string' && rec.model.trim()) {
            model = rec.model.trim();
            break;
          }
        } catch {
        }
      }
      return { sessionId: f.slice(0, -'.jsonl'.length), model };
    }
  } catch {
  }
  return null;
}

export function findJobSession(instance, jobId) {
  return findJobSessionInfo(instance, jobId)?.sessionId ?? null;
}

export function appendEntry(instance, sessionId, entry) {
  if (!instance || !sessionId) return false;
  try {
    const file = fileFor(instance, sessionId);
    mkdirSync(dirname(file), { recursive: true });
    appendFileSync(file, JSON.stringify({ ts: new Date().toISOString(), ...entry }) + '\n', 'utf8');
    return true;
  } catch {
    return false;
  }
}

const indexes = new Map();
const NEWLINE = 0x0a;

function indexOf(file, size) {
  let ix = indexes.get(file);
  if (!ix || size < ix.size) ix = { size: 0, scanned: 0, starts: [], lineStart: 0, blank: true };
  if (size > ix.scanned) {
    const fd = openSync(file, 'r');
    try {
      const CHUNK = 1 << 20;
      const buf = Buffer.allocUnsafe(Math.min(CHUNK, size - ix.scanned));
      let pos = ix.scanned;
      while (pos < size) {
        const n = readSync(fd, buf, 0, Math.min(buf.length, size - pos), pos);
        if (n <= 0) break;
        for (let i = 0; i < n; i += 1) {
          const b = buf[i];
          if (b === NEWLINE) {
            if (!ix.blank) ix.starts.push(ix.lineStart);
            ix.lineStart = pos + i + 1;
            ix.blank = true;
          } else if (ix.blank && b !== 0x20 && b !== 0x0d && b !== 0x09) {
            ix.blank = false;
          }
        }
        pos += n;
      }
      ix.scanned = pos;
    } finally {
      closeSync(fd);
    }
  }
  ix.size = size;
  indexes.set(file, ix);
  return ix;
}

function readRange(file, from, to) {
  const fd = openSync(file, 'r');
  try {
    const buf = Buffer.allocUnsafe(Math.max(0, to - from));
    let got = 0;
    while (got < buf.length) {
      const n = readSync(fd, buf, got, buf.length - got, from + got);
      if (n <= 0) break;
      got += n;
    }
    return buf.toString('utf8', 0, got);
  } finally {
    closeSync(fd);
  }
}

export function readTranscript(instance, sessionId, { afterSeq = 0, limit = 200, tail = false } = {}) {
  const max = Math.min(Math.max(Number(limit) || 200, 1), 1000);
  const file = fileFor(instance, sessionId);
  if (!existsSync(file)) {
    return { agent: instance, sessionId, recorded: false, total: 0, entries: [], hasMore: false };
  }

  const ix = indexOf(file, statSync(file).size);
  const total = ix.starts.length;
  const after = Math.min(Math.max(Number(afterSeq) || 0, 0), total);
  const first = tail ? Math.max(after, total - max) : after;
  const last = Math.min(total, first + max);
  const entries = [];
  if (last > first) {
    const from = ix.starts[first];
    const to = last < total ? ix.starts[last] : ix.lineStart;
    const lines = readRange(file, from, to).split('\n').filter((l) => l.trim());
    lines.forEach((line, i) => {
      try {
        entries.push({ seq: first + i + 1, ...JSON.parse(line) });
      } catch {
      }
    });
  }
  return { agent: instance, sessionId, recorded: true, total, entries, hasMore: total - after > max };
}

function forgetByPrefix(prefix) {
  const prefixWithSep = prefix.endsWith(sep) ? prefix : `${prefix}${sep}`;
  for (const key of indexes.keys()) {
    if (key === prefix || key.startsWith(prefixWithSep)) indexes.delete(key);
  }
}

export const forgetTranscripts = (project) => forgetByPrefix(workspaceDir(project));
export const forgetTranscriptsForInstance = (instance) => forgetByPrefix(dirFor(instance));
