import http from 'node:http';
import { spawn, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const SERVER_BIN = fileURLToPath(new URL('../src/server.mjs', import.meta.url));
const PORT = 18000 + Math.floor(Math.random() * 1000);
const BASE = `http://127.0.0.1:${PORT}`;
let failed = false;
const check = (label, ok, detail = '') => {
  console.log(`  ${ok ? '✓' : '✗'} ${label}${detail ? `  (${detail})` : ''}`);
  if (!ok) failed = true;
};
const httpStatus = (port, path, headers = {}) =>
  new Promise((resolve) =>
    http.get({ host: '127.0.0.1', port, path, headers }, (r) => { r.resume(); resolve(r.statusCode); }),
  );

async function withServer(port, env, probePath, fn, stdioErr = 'ignore') {
  const proc = spawn(process.execPath, [SERVER_BIN], { env: { ...process.env, ...env, BACKEND_PORT: String(port) }, stdio: ['ignore', 'ignore', stdioErr] });
  try {
    for (let i = 0; i < 40; i++) {
      try { await fetch(`http://127.0.0.1:${port}${probePath}`); break; }
      catch { await new Promise((r) => setTimeout(r, 120)); }
    }
    return await fn();
  } finally {
    proc.kill();
    await new Promise((r) => proc.once('exit', r));
  }
}

console.log('\n=== backend API ===\n');

const wsRoot = mkdtempSync(join(tmpdir(), 'backend-ws-'));
const fakeDist = mkdtempSync(join(tmpdir(), 'backend-dist-'));
mkdirSync(join(fakeDist, 'assets'), { recursive: true });
writeFileSync(join(fakeDist, 'index.html'), '<!doctype html><html><body>ok</body></html>', 'utf8');
writeFileSync(join(fakeDist, 'assets', 'app.js'), 'console.log("ok");\n', 'utf8');

const api = async (method, path, body, headers = {}) => {
  const upper = method.toUpperCase();
  const hasJsonBody = upper === 'POST' || upper === 'PUT' || upper === 'PATCH';
  const baseHeaders = { 'x-harness-bus': '1', ...(hasJsonBody || body !== undefined ? { 'content-type': 'application/json' } : {}) };
  const r = await fetch(BASE + path, {
    method: upper,
    headers: { ...baseHeaders, ...headers },
    body: body !== undefined ? JSON.stringify(body) : hasJsonBody ? '{}' : undefined,
  });
  return { status: r.status, body: await r.json().catch(() => null), headers: r.headers };
};

try {
  await withServer(PORT, { SERVE_WEB_DIST: '1', WEB_DIST_DIR: fakeDist }, '/api/health', async () => {
    const health = await api('GET', '/api/health');
    check('GET /api/health answers', health.status === 200 && health.body?.ok === true);

    const list0 = await api('GET', '/api/threads');
    check('GET /api/threads returns workspaces, threads, types, limits', list0.status === 200 && Array.isArray(list0.body.workspaces) && list0.body.limits?.maxProcesses > 0);
    check('unknown route is 404', (await api('GET', '/api/nope')).status === 404);

    // Host, CSRF, Content-Type, Sec-Fetch-Site security gates
    check('non-local Host and Host: gateway:8787 are rejected (403)', (await httpStatus(PORT, '/api/threads', { host: 'evil.example.com' })) === 403 && (await httpStatus(PORT, '/api/threads', { host: 'gateway:8787' })) === 403);
    check('cross-site POST is refused (403)', (await api('POST', '/api/threads', { cwd: wsRoot, topic: 'csrf' }, { origin: 'https://evil.example.com' })).status === 403);
    const guardCases = [
      ['POST without X-Harness-Bus: 1', '/api/threads', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ cwd: wsRoot, topic: 'no-header' }) }, 403],
      ['DELETE without X-Harness-Bus: 1', '/api/roles/custom-gw', { method: 'DELETE' }, 403],
      ['POST with Content-Type: text/plain', '/api/threads', { method: 'POST', headers: { 'x-harness-bus': '1', 'content-type': 'text/plain' }, body: JSON.stringify({ cwd: wsRoot, topic: 'text-plain' }) }, 415],
      ['POST without Content-Type', '/api/threads', { method: 'POST', headers: { 'x-harness-bus': '1' } }, 415],
      ['GET /api/health with Sec-Fetch-Site: cross-site', '/api/health', { headers: { 'sec-fetch-site': 'cross-site' } }, 403],
      ['GET /api/models with Sec-Fetch-Site: cross-site', '/api/models?type=codex', { headers: { 'sec-fetch-site': 'cross-site' } }, 403],
    ];
    for (const [label, path, init, code] of guardCases) {
      const r = await fetch(BASE + path, init);
      check(`${label} is refused (${code})`, r.status === code, String(r.status));
    }

    // Static web serving & SPA fallback boundaries
    const crossSitePage = await fetch(BASE + '/', { headers: { 'sec-fetch-site': 'cross-site' } });
    const headPage = await fetch(BASE + '/', { method: 'HEAD' });
    const okAsset = await fetch(BASE + '/assets/app.js');
    const [missingAsset, missingUpper, missingFavicon, assetDir] = await Promise.all(['/assets/missing-chunk.js', '/ASSETS/missing.js', '/favicon.ico', '/assets/'].map((p) => fetch(BASE + p)));
    check('static HTML (GET/HEAD + no-store), immutable /assets/*.js, and 404 for missing assets/dirs/favicon',
      crossSitePage.status === 200 && /text\/html/i.test(crossSitePage.headers.get('content-type') ?? '') && /no-store/i.test(crossSitePage.headers.get('cache-control') ?? '') &&
      headPage.status === 200 && /text\/html/i.test(headPage.headers.get('content-type') ?? '') &&
      okAsset.status === 200 && /javascript/i.test(okAsset.headers.get('content-type') ?? '') && /immutable/i.test(okAsset.headers.get('cache-control') ?? '') &&
      [missingAsset, missingUpper, missingFavicon, assetDir].every((r) => r.status === 404 && !/text\/html/i.test(r.headers.get('content-type') ?? '')),
    );

    // Threads, roles, providers, SSE, and legacy 1:N 404s
    const created = await api('POST', '/api/threads', { cwd: wsRoot, topic: 'api-check', cli: 'codex', role: 'reviewer' });
    check('POST /api/threads creates named thread on demand', created.status === 200 && created.body?.created && created.body?.thread?.topic === 'api-check');
    const key = created.body.key;
    const ek = encodeURIComponent(key);

    const esc = await api('POST', '/api/threads', { cwd: wsRoot, topic: 'esc', dir: '..', cli: 'codex' });
    check('dir escaping workspace root is refused (400)', esc.status === 400 && /escapes/.test(esc.body.error));
    check('run without prompt is 400', (await api('POST', `/api/threads/${ek}/run`, {})).status === 400);
    const patched = await api('PATCH', `/api/threads/${ek}`, { role: 'coder', type: 'dsh' });
    check('PATCH /api/threads/:key updates role and switches CLI', patched.status === 200 && patched.body?.role === 'coder' && patched.body?.type === 'dsh');
    const emptyTx = await api('GET', `/api/threads/${ek}/transcript`);
    check('GET /api/threads/:key/transcript returns empty entries on fresh 1:1 thread', emptyTx.status === 200 && Array.isArray(emptyTx.body?.entries) && emptyTx.body.entries.length === 0);

    const legacyRes = await Promise.all([
      api('GET', `/api/threads/${ek}/sessions`),
      api('POST', `/api/threads/${ek}/use`, { sessionId: 'S1' }),
      api('POST', `/api/threads/${ek}/rename`, { sessionId: 'S1', label: 'X' }),
      api('DELETE', `/api/threads/${ek}/sessions/S1`),
    ]);
    check('removed legacy 1:N session routes return 404', legacyRes.every((r) => r.status === 404));

    const ac = new AbortController();
    const sse = await fetch(BASE + '/api/events', { signal: ac.signal });
    check('GET /api/events opens an SSE event stream', sse.status === 200 && /event-stream/.test(sse.headers.get('content-type')));
    ac.abort();

    check('GET/PUT/DELETE /api/roles lifecycle works',
      (await api('GET', '/api/roles')).body?.roles?.some((r) => r.id === 'reviewer') &&
      (await api('PUT', '/api/roles/custom-gw', { name: 'Custom GW', role: 'test role', prompt: 'rules' })).body?.id === 'custom-gw' &&
      (await api('DELETE', '/api/roles/custom-gw')).status === 200,
    );

    const KEY = 'sk-test-api-0123456789';
    const provId = `api${Date.now().toString(36)}`;
    const saved = await api('POST', '/api/providers', { id: provId, name: 'api test', apiKey: KEY, endpoints: { openai: 'https://api.example.test/v1' }, models: ['m1'] });
    const plist = await api('GET', '/api/providers');
    check('providers CRUD omits literal key and refuses ! command prefix',
      saved.status === 200 && saved.body?.id === provId && saved.body?.keyHint === '…6789' &&
      plist.status === 200 && !JSON.stringify(plist.body).includes(KEY) &&
      (await api('POST', '/api/providers', { id: provId, apiKey: '!rm -rf', endpoints: { openai: 'https://x.test/v1' }, models: ['m1'] })).status === 400 &&
      (await api('DELETE', `/api/providers/${provId}`)).status === 200,
    );
    check('DELETE /api/threads/:key removes thread', (await api('DELETE', `/api/threads/${ek}`)).status === 200);

    // Secondary server: BACKEND_ALLOW_GATEWAY_HOST=1, ALLOWED_ORIGIN CORS, BACKEND_SPAWN_DAEMON=0 -> 502 + SSE daemon.disconnected
    const PORT2 = PORT + 1;
    const deadPipe = process.platform === 'win32' ? `\\\\.\\pipe\\agentd-dead-${Date.now().toString(36)}` : join(wsRoot, 'dead.sock');
    await withServer(PORT2, { BACKEND_ALLOW_GATEWAY_HOST: '1', BACKEND_SPAWN_DAEMON: '0', ALLOWED_ORIGIN: 'http://127.0.0.1:5173', AGENTD_DATA_DIR: join(wsRoot, 'no-daemon-data'), AGENTD_PIPE: deadPipe, AGENTD_PORT: undefined }, '/api/nope', async () => {
      check('BACKEND_ALLOW_GATEWAY_HOST=1 permits Host: gateway:8787', (await httpStatus(PORT2, '/api/nope', { host: 'gateway:8787' })) === 404);
      const cors = await fetch(`http://127.0.0.1:${PORT2}/api/threads`, { method: 'OPTIONS', headers: { origin: 'http://127.0.0.1:5173', 'sec-fetch-site': 'cross-site' } });
      check('ALLOWED_ORIGIN preflight allows x-harness-bus header', cors.status === 204 && /x-harness-bus/i.test(cors.headers.get('access-control-allow-headers') ?? ''));
      check('BACKEND_SPAWN_DAEMON=0 fails with 502 instead of spawning agentd', (await fetch(`http://127.0.0.1:${PORT2}/api/health`)).status === 502);

      const ac2 = new AbortController();
      const noSpawnSse = await fetch(`http://127.0.0.1:${PORT2}/api/events`, { signal: ac2.signal });
      const reader = noSpawnSse.body?.getReader();
      let sseChunk = '';
      if (reader) {
        const dec = new TextDecoder();
        for (let i = 0; i < 4 && !sseChunk.includes('daemon.disconnected'); i++) {
          const next = await reader.read();
          if (next.done) break;
          sseChunk += dec.decode(next.value, { stream: true });
        }
      }
      ac2.abort();
      check('GET /api/events stays 200 event-stream and emits daemon.disconnected when daemon is down', noSpawnSse.status === 200 && /event-stream/.test(noSpawnSse.headers.get('content-type') ?? '') && sseChunk.includes('daemon.disconnected'));
    });

    // Busy port friendly error & missing web dist 503 hint
    const busyRes = spawnSync(process.execPath, [SERVER_BIN], { env: { ...process.env, BACKEND_PORT: String(PORT) }, encoding: 'utf8', timeout: 5000, windowsHide: true });
    check('Batch 2 #5a: busy port reports friendly Chinese hint without raw uncaught EADDRINUSE stack', busyRes.status === 1 && busyRes.stderr.includes('已被占用') && !busyRes.stderr.includes('at Server.setupListenHandle'));

    const PORT3 = PORT + 2;
    await withServer(PORT3, { SERVE_WEB_DIST: '1', WEB_DIST_DIR: join(wsRoot, 'missing-dist') }, '/', async () => {
      const rMissing = await fetch(`http://127.0.0.1:${PORT3}/`);
      check('Batch 2 #5b: missing web dist returns 503 with build command hint instead of raw 404', rMissing.status === 503 && (await rMissing.text()).includes('npm run build -w @harness-bus/web'));
    });
  }, 'inherit');
} finally {
  rmSync(wsRoot, { recursive: true, force: true });
  rmSync(fakeDist, { recursive: true, force: true });
}

console.log(failed ? '\n=> ✗ BACKEND BROKEN' : '\n=> ✓ BACKEND OK');
process.exit(failed ? 1 : 0);
