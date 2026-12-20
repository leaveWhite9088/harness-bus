import http from 'node:http';
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { extname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { call, close as closeDaemon, ensureReconnect, onLive, setShouldReconnect } from './daemon.mjs';

const PORT = Number(process.env.BACKEND_PORT) || 8787;
const HOST = process.env.BACKEND_HOST || '127.0.0.1';
const GIT_SHA = process.env.APP_GIT_SHA || 'dev';
const ALLOWED_ORIGIN = process.env.ALLOWED_ORIGIN || '';
const WEB_DIST =
  process.env.SERVE_WEB_DIST === '1' ? resolve(process.env.WEB_DIST_DIR || fileURLToPath(new URL('../../web/dist', import.meta.url))) : null;
const MAX_BODY = 1_000_000;
const MAX_SSE_BACKLOG = 8 * 1024 * 1024;
const ALLOW_GATEWAY_HOST = process.env.BACKEND_ALLOW_GATEWAY_HOST === '1';

const LOCAL_HOST = ALLOW_GATEWAY_HOST
  ? /^(localhost|127\.0\.0\.1|\[::1\]|gateway)(:\d+)?$/i
  : /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i;

const STATE_CHANGING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
const JSON_BODY_METHODS = new Set(['POST', 'PUT', 'PATCH']);

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const json = (res, status, body) => {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(body));
};

async function readBody(req) {
  let size = 0;
  const chunks = [];
  for await (const c of req) {
    size += c.length;
    if (size > MAX_BODY) throw new HttpError(413, 'request body too large');
    chunks.push(c);
  }
  if (!chunks.length) return {};
  let text;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks));
  } catch {
    throw new HttpError(400, 'body must be UTF-8 text');
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new HttpError(400, 'body must be JSON');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new HttpError(400, 'body must be a JSON object');
  }
  return parsed;
}

function guard(req, res, pathname) {
  if (!LOCAL_HOST.test(req.headers.host ?? '')) throw new HttpError(403, 'host not allowed');
  const origin = req.headers.origin;
  const isApiPath = pathname === '/api' || pathname.startsWith('/api/');
  const isAllowedOrigin = Boolean(origin && ALLOWED_ORIGIN && origin === ALLOWED_ORIGIN);
  if (isAllowedOrigin) {
    res.setHeader('access-control-allow-origin', ALLOWED_ORIGIN);
    res.setHeader('access-control-allow-methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
    res.setHeader('access-control-allow-headers', 'content-type, x-harness-bus');
    res.setHeader('vary', 'Origin');
  } else if (origin && (isApiPath || (req.method !== 'GET' && req.method !== 'HEAD'))) {
    let o;
    try {
      o = new URL(origin);
    } catch {
      throw new HttpError(403, 'bad origin');
    }
    if (!LOCAL_HOST.test(o.host)) throw new HttpError(403, 'origin not allowed');
  }

  const secFetchSite = String(req.headers['sec-fetch-site'] ?? '').trim().toLowerCase();
  if (isApiPath && secFetchSite === 'cross-site' && !isAllowedOrigin) {
    throw new HttpError(403, 'cross-site API request blocked');
  }

  if (STATE_CHANGING_METHODS.has(req.method)) {
    if (req.headers['x-harness-bus'] !== '1') {
      throw new HttpError(403, 'missing required X-Harness-Bus header');
    }
    if (JSON_BODY_METHODS.has(req.method)) {
      const contentType = String(req.headers['content-type'] ?? '').split(';', 1)[0].trim().toLowerCase();
      if (contentType !== 'application/json') {
        throw new HttpError(415, 'content-type must be application/json');
      }
    }
  }
}

const num = (v) => (v == null || v === '' ? undefined : Number(v));
const posInt = (v, max = 200_000) => {
  const n = num(v);
  if (n === undefined || !Number.isFinite(n)) return undefined;
  const floored = Math.floor(n);
  return floored >= 1 ? Math.min(max, floored) : undefined;
};

const routes = [
  ['GET', '/api/health', async () => ({ ...(await call('health')), ok: true, gitSha: GIT_SHA })],
  ['GET', '/api/metrics', ({ query }) => call('metrics', { windowSec: num(query.windowSec) })],
  ['GET', '/api/receipts', ({ query }) => call('receipts', { limit: num(query.limit), workspace: query.workspace || undefined })],
  ['GET', '/api/stats', ({ query }) => call('stats', { days: num(query.days), workspace: query.workspace || undefined, cwd: query.cwd || undefined, limit: num(query.limit) })],
  ['GET', '/api/audits', ({ query }) => call('audits', { limit: num(query.limit), workspace: query.workspace || undefined })],
  ['GET', '/api/models', ({ query }) => call('cli.models', { type: query.type, refresh: query.refresh === '1' })],
  ['GET', '/api/effort', ({ query }) => call('cli.effort', { type: query.type, model: query.model || undefined, refresh: query.refresh === '1', provider: query.provider ? { id: query.provider, model: query.providerModel || '' } : undefined })],

  ['GET', '/api/threads', ({ query }) => call('thread.list', { cwd: query.cwd || undefined, onlyBusy: query.onlyBusy === '1' })],
  ['POST', '/api/threads', ({ body }) => call('thread.resolve', body)],
  ['GET', '/api/threads/:key', ({ params }) => call('thread.get', { thread: params.key })],
  ['PATCH', '/api/threads/:key', ({ params, body }) => call('thread.update', { thread: params.key, title: body.title, type: body.type, role: body.role, model: body.model, effort: body.effort, provider: body.provider, native: body.native })],
  ['DELETE', '/api/threads/:key', ({ params, query }) => call('thread.remove', { thread: params.key, ...(query.force === '1' || query.force === 'true' ? { force: true } : {}) })],
  ['POST', '/api/threads/:key/run', ({ params, body }) => startRun(params.key, body)],
  ['GET', '/api/threads/:key/tail', ({ params, query }) => call('tail', { thread: params.key, mode: query.mode || 'full' })],
  ['POST', '/api/threads/:key/start', ({ params }) => call('thread.start', { thread: params.key })],
  ['POST', '/api/threads/:key/probe', ({ params, body }) => call('thread.probe', { thread: params.key, timeoutMs: num(body?.timeoutMs) })],
  ['POST', '/api/threads/:key/recover', ({ params }) => call('thread.recover', { thread: params.key })],
  ['POST', '/api/threads/:key/cancel', ({ params, body }) => call('thread.cancel', { thread: params.key, jobId: body?.jobId })],
  ['POST', '/api/threads/:key/promote', ({ params, body }) => call('thread.promote', { thread: params.key, jobId: body.jobId })],
  ['POST', '/api/threads/:key/queue/clear', ({ params }) => call('thread.queue.clear', { thread: params.key })],
  ['POST', '/api/threads/:key/reset', ({ params, body }) => call('thread.new', { thread: params.key, cwd: body?.cwd })],
  ['GET', '/api/threads/:key/diff', ({ params, query }) => call('thread.diff', { thread: params.key, includePatch: query.patch !== '0', maxDiffChars: posInt(query.maxDiffChars) })],
  ['POST', '/api/threads/:key/absorb', ({ params }) => call('thread.absorb', { thread: params.key })],
  ['POST', '/api/threads/:key/discard', ({ params, body }) => call('thread.discard', { thread: params.key, force: Boolean(body?.force) })],
  ['GET', '/api/threads/:key/transcript', ({ params, query }) => call('thread.transcript', { thread: params.key, afterSeq: num(query.afterSeq), limit: num(query.limit), tail: query.tail === '1' })],

  ['GET', '/api/providers', () => call('provider.list')],
  ['POST', '/api/providers', ({ body }) => call('provider.save', body)],
  ['POST', '/api/providers/discover', ({ body }) => call('provider.discover', body)],
  ['DELETE', '/api/providers/:id', ({ params }) => call('provider.remove', { id: params.id })],
  ['POST', '/api/providers/:id/test', ({ params, body }) => call('provider.test', { id: params.id, model: body?.model, types: body?.types })],

  ['GET', '/api/roles', ({ query }) => call('role.list', { cwd: query.cwd || undefined })],
  ['PUT', '/api/roles/:id', ({ params, body }) => call('role.save', { ...body, id: params.id })],
  ['DELETE', '/api/roles/:id', ({ params }) => call('role.remove', { id: params.id })],
];

async function startRun(thread, body) {
  if (typeof body.prompt !== 'string' || !body.prompt.trim()) throw new HttpError(400, 'prompt is required');
  return call('run', { thread, prompt: body.prompt, async: true, subscribe: true });
}

const compiled = routes.map(([method, pattern, handler]) => {
  const names = [];
  const re = new RegExp(
    '^' +
      pattern.replace(/:([a-z]+)/g, (_, n) => {
        names.push(n);
        return '([^/]+)';
      }) +
      '$',
  );
  return { method, re, names, handler };
});

function match(method, path) {
  for (const r of compiled) {
    if (r.method !== method) continue;
    const m = r.re.exec(path);
    if (m) return { r, params: Object.fromEntries(r.names.map((n, i) => [n, decodeURIComponent(m[i + 1])])) };
  }
  return null;
}

const sseClients = new Set();
setShouldReconnect(() => sseClients.size > 0);

function writeSse(entry, frame) {
  const { res, cleanup } = entry;
  if (res.destroyed || res.writableEnded || res.writableLength > MAX_SSE_BACKLOG) {
    cleanup();
    res.destroy();
    return;
  }
  try {
    res.write(frame);
  } catch {
    cleanup();
    res.destroy();
  }
}

onLive((name, payload) => {
  if (!sseClients.size) return;
  const frame = `event: ${name}\ndata: ${JSON.stringify(payload ?? {})}\n\n`;
  for (const entry of [...sseClients]) writeSse(entry, frame);
});

async function events(req, res) {
  if (req.destroyed || res.destroyed || res.writableEnded) return;
  res.writeHead(200, {
    'content-type': 'text/event-stream',
    'cache-control': 'no-store',
    connection: 'keep-alive',
    'x-accel-buffering': 'no',
  });
  let cleaned = false;
  let ping = null;
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    if (ping) {
      clearInterval(ping);
      ping = null;
    }
    sseClients.delete(entry);
  };
  const entry = { res, cleanup };
  sseClients.add(entry);
  ping = setInterval(() => writeSse(entry, ': ping\n\n'), 20_000);
  ping.unref?.();
  res.on('close', cleanup);
  req.on('close', cleanup);
  writeSse(entry, 'retry: 2000\n\n');
  try {
    await call('hello');
    if (!cleaned) {
      writeSse(entry, `event: daemon.connected\ndata: ${JSON.stringify({ ts: new Date().toISOString() })}\n\n`);
    }
  } catch {
    if (!cleaned) {
      writeSse(entry, `event: daemon.disconnected\ndata: ${JSON.stringify({ ts: new Date().toISOString() })}\n\n`);
      ensureReconnect();
    }
  }
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

function nativeRealpath(p) {
  try {
    return (realpathSync.native ?? realpathSync)(p);
  } catch {
    return realpathSync(p);
  }
}

function isInsideDist(target) {
  const rel = relative(WEB_DIST, target);
  if (rel.startsWith('..') || isAbsolute(rel)) return false;
  if (!existsSync(target)) return true;
  const realRel = relative(nativeRealpath(WEB_DIST), nativeRealpath(target));
  return !realRel.startsWith('..') && !isAbsolute(realRel);
}

const sendNotFound = (res, headOnly) => {
  res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
  res.end(headOnly ? undefined : 'Not Found');
  return true;
};

function isMissingOrDir(target) {
  try {
    return !existsSync(target) || statSync(target).isDirectory();
  } catch {
    return true;
  }
}

function tryServeStatic(pathname, res, headOnly = false) {
  if (!WEB_DIST || pathname.startsWith('/api/') || pathname === '/api') return false;
  const indexPath = join(WEB_DIST, 'index.html');
  if (!existsSync(indexPath)) {
    if (pathname !== '/' && pathname !== '/index.html') return false;
    res.writeHead(503, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
    res.end(
      headOnly
        ? undefined
        : '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>Harness Bus 前端未构建</title>' +
            '<body style="font-family:system-ui,sans-serif;max-width:560px;margin:64px auto;padding:0 20px;line-height:1.7">' +
            '<h2>Harness Bus 本地仪表盘静态资源尚未构建</h2>' +
            '<p>源码环境下请先执行前端构建命令，然后刷新本页面：</p>' +
            '<pre style="background:#f4f4f5;padding:12px;border-radius:8px">npm run build -w @harness-bus/web</pre>' +
            '</body></html>',
    );
    return true;
  }
  const rel = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
  let target = resolve(WEB_DIST, rel);
  if (!isInsideDist(target)) return false;
  const isAssetPath = /^\/assets(?:\/|$)/i.test(pathname);
  const pathExt = extname(pathname).toLowerCase();
  if (isMissingOrDir(target)) {
    if (isAssetPath || (pathExt && pathExt !== '.html')) return sendNotFound(res, headOnly);
    target = indexPath;
  }
  if (!existsSync(target) || !isInsideDist(target)) return false;
  let content;
  try {
    content = readFileSync(target);
  } catch (err) {
    if (err?.code === 'ENOENT') return sendNotFound(res, headOnly);
    throw new HttpError(500, 'failed to read static asset');
  }
  res.writeHead(200, {
    'content-type': MIME[extname(target).toLowerCase()] || 'application/octet-stream',
    'cache-control': isAssetPath && target !== indexPath ? 'public, max-age=31536000, immutable' : 'no-store',
  });
  res.end(headOnly ? undefined : content);
  return true;
}

const server = http.createServer(async (req, res) => {
  try {
    let url;
    try {
      url = new URL(req.url ?? '/', 'http://local');
    } catch {
      throw new HttpError(400, 'invalid request url');
    }
    guard(req, res, url.pathname);
    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      return res.end();
    }
    if (req.method === 'GET' && url.pathname === '/api/events') return await events(req, res);
    if ((req.method === 'GET' || req.method === 'HEAD') && tryServeStatic(url.pathname, res, req.method === 'HEAD')) return;

    const hit = match(req.method, url.pathname);
    if (!hit) throw new HttpError(404, `no route for ${req.method} ${url.pathname}`);
    const body = req.method === 'POST' || req.method === 'PUT' || req.method === 'PATCH' ? await readBody(req) : {};
    const result = await hit.r.handler({ params: hit.params, query: Object.fromEntries(url.searchParams), body });
    if (url.pathname === '/api/metrics' && url.searchParams.get('format') === 'prom' && typeof result?.prometheus === 'string') {
      res.writeHead(200, { 'content-type': 'text/plain; version=0.0.4; charset=utf-8', 'cache-control': 'no-store' });
      return res.end(result.prometheus);
    }
    json(res, 200, result ?? {});
  } catch (err) {
    if (res.headersSent) return res.end();
    const errMsg = err?.message ?? String(err);
    const isDaemonConnErr =
      err?.code === 'ECONNREFUSED' ||
      /agentd (?:connection )?(?:closed|disconnected|did not start|not running)|could not connect to agentd|timed out waiting for agentd/i.test(errMsg);
    const status = err?.status ?? (isDaemonConnErr ? 502 : 400);
    json(res, status, { error: errMsg, ...(typeof err?.code === 'string' && err.code ? { code: err.code } : {}) });
  }
});

server.on('error', (err) => {
  if (err?.code === 'EADDRINUSE') {
    process.stderr.write(
      `[backend] 端口 ${PORT} 已被占用。若 Harness Bus 仪表盘已在运行可直接访问 http://${HOST}:${PORT}，或改用 --port <其他端口> 启动。\n`,
    );
  } else {
    process.stderr.write(`[backend] 启动失败: ${err?.message ?? err}\n`);
  }
  process.exit(1);
});

const shutdownServer = () => {
  setShouldReconnect(() => false);
  for (const entry of [...sseClients]) {
    entry.cleanup();
    entry.res.end();
  }
  closeDaemon();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 1500).unref();
};
process.on('SIGINT', shutdownServer);
process.on('SIGTERM', shutdownServer);

server.listen(PORT, HOST, () => {
  process.stderr.write(`[backend] http://${HOST}:${PORT}  (agentd is started on first request)\n`);
});
