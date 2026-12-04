import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve, win32 } from 'node:path';
import { zstdDecompressSync } from 'node:zlib';

const BS = String.fromCharCode(92);
const resolveAny = (p) => {
  const s = String(p ?? '');
  return /^[A-Za-z]:(?:[/\\]|$)/.test(s) ? win32.resolve(s) : resolve(s);
};
const norm = (p) => resolveAny(p).split(BS).join('/').replace(/[/]+$/, '').toLowerCase();

export function dshFolderName(cwd) {
  const flat = resolveAny(cwd).split(BS).join('/').replace(/[/:]+/g, '-').replace(/^-+/, '').replace(/-+$/, '');
  let out = '';
  for (const ch of flat) {
    if (ch.charCodeAt(0) < 128) out += ch;
    else for (let i = 0; i < ch.length; i++) out += `~${ch.charCodeAt(i).toString(16).toUpperCase().padStart(4, '0')}`;
  }
  return `--${out}--`;
}

const MAGIC = [0x28, 0xb5, 0x2f, 0xfd];

function frames(buf, limit) {
  const at = [];
  for (let i = 0; i <= Math.min(buf.length, limit) - 4; i++) {
    if (buf[i] === MAGIC[0] && buf[i + 1] === MAGIC[1] && buf[i + 2] === MAGIC[2] && buf[i + 3] === MAGIC[3]) at.push(i);
  }
  return at;
}

function readDsh(file) {
  const buf = readFileSync(file);
  const starts = frames(buf, 256 * 1024);
  if (!starts.length) return null;
  let header = null;
  let title = null;
  for (let k = 0; k < Math.min(starts.length, 12) && (!header || !title); k++) {
    let text;
    try {
      text = zstdDecompressSync(buf.subarray(starts[k], starts[k + 1] ?? buf.length)).toString('utf8');
    } catch {
      continue;
    }
    for (const line of text.split(String.fromCharCode(10))) {
      if (!line) continue;
      let ev;
      try {
        ev = JSON.parse(line);
      } catch {
        continue;
      }
      if (ev.type === 'session' && !header) header = ev;
      if (!title && ev.type === 'session/title' && typeof ev.data?.title === 'string' && ev.data.title.trim()) {
        title = ev.data.title.split(/[ \t\r\n]+/).join(' ').trim().slice(0, 60);
      }
      if (!title && ev.type === 'user/message' && (!ev.data?.source || ev.data.source.kind === 'user')) {
        const t = ev.data?.content?.find((c) => c.type === 'text')?.text;
        if (t) title = t.split(/[ \t\r\n]+/).join(' ').trim().slice(0, 60);
      }
      if (!title && ev.type === 'agent/inbox/spliced') {
        const m = ev.data?.inserted?.find((x) => x.role === 'user') ?? ev.data?.inserted?.[0];
        const t = m?.content?.find((c) => c.type === 'text')?.text;
        if (t) title = t.split(/[ \t\r\n]+/).join(' ').trim().slice(0, 60);
      }
    }
  }
  return header?.id ? { header, title } : null;
}

function pickSessionFile(sessionDir) {
  try {
    const candidates = readdirSync(sessionDir)
      .map((name) => {
        const m = /^session\.v(\d+)\.jsonl\.zstd$/.exec(name);
        return m ? { name, ver: Number(m[1]) } : null;
      })
      .filter(Boolean)
      .sort((a, b) => b.ver - a.ver);
    return candidates.length ? join(sessionDir, candidates[0].name) : null;
  } catch {
    return null;
  }
}

export function dshSessions(cwd, { home = process.env.DSH_HOME || join(homedir(), '.dsh') } = {}) {
  try {
    const root = join(home, 'sessions');
    if (!existsSync(root)) return null;
    const dir = join(root, dshFolderName(cwd));
    if (!existsSync(dir)) return { sessions: [] };
    const out = [];
    for (const id of readdirSync(dir)) {
      const file = pickSessionFile(join(dir, id));
      if (!file) continue;
      let got = null;
      try {
        got = readDsh(file);
      } catch {
        continue;
      }
      if (!got) continue;
      if (got.header.cwd && norm(got.header.cwd) !== norm(cwd)) continue;
      out.push({
        sessionId: got.header.id,
        cwd: got.header.cwd ?? cwd,
        title: got.title,
        updatedAt: new Date(statSync(file).mtimeMs).toISOString(),
        source: 'agent',
      });
    }
    out.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    return { sessions: out };
  } catch {
    return null;
  }
}
