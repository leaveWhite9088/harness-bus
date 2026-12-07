import http from 'node:http';
import { spawn, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const PORT = 18000 + Math.floor(Math.random() * 1000);
const BASE = `http://127.0.0.1:${PORT}`;
let failed = false;
const check = (label, ok, detail = '') => {
  console.log(`  ${ok ? '✓' : '✗'} ${label}${detail ? `  (${detail})` : ''}`);
  if (!ok) failed = true;
};

console.log('\n=== backend API ===\n');

const wsRoot = mkdtempSync(join(tmpdir(), 'backend-ws-'));
const fakeDist = mkdtempSync(join(tmpdir(), 'backend-dist-'));
mkdirSync(join(fakeDist, 'assets'), { recursive: true });
writeFileSync(join(fakeDist, 'index.html'), '<!doctype html><html><body>ok</body></html>', 'utf8');
writeFileSync(join(fakeDist, 'assets', 'app.js'), 'console.log("ok");\n', 'utf8');

const server = spawn(process.execPath, [fileURLToPath(new URL('../src/server.mjs', import.meta.url))], {
  env: { ...process.env, BACKEND_PORT: String(PORT), SERVE_WEB_DIST: '1', WEB_DIST_DIR: fakeDist },
  stdio: ['ignore', 'ignore', 'inherit'],
});

const api = async (method, path, body, headers = {}) => {
  const upper = method.toUpperCase();
  const hasJsonBody = upper === 'POST' || upper === 'PUT' || upper === 'PATCH';
  const baseHeaders = { 'x-harness-bus': '1' };
  if (hasJsonBody || body !== undefined) baseHeaders['content-type'] = 'application/json';
  const r = await fetch(BASE + path, {
    method: upper,
    headers: { ...baseHeaders, ...headers },
    body: body !== undefined ? JSON.stringify(body) : hasJsonBody ? '{}' : undefined,
  });
  return { status: r.status, body: await r.json().catch(() => null), headers: r.headers };
};

try {
  for (let i = 0; i < 40; i++) {
    try {
      await fetch(BASE + '/api/health');
      break;
    } catch {
      await new Promise((r) => setTimeout(r, 150));
    }
  }

  const health = await api('GET', '/api/health');
  check('GET /api/health answers', health.status === 200 && health.body?.ok === true);

  const list0 = await api('GET', '/api/threads');
  check('GET /api/threads returns workspaces, threads, types, limits', list0.status === 200 && Array.isArray(list0.body.workspaces) && list0.body.limits?.maxProcesses > 0);

  const unknown = await api('GET', '/api/nope');
  check('unknown route is 404', unknown.status === 404);

  const badHost = await new Promise((resolve) => {
    http.get({ host: '127.0.0.1', port: PORT, path: '/api/threads', headers: { host: 'evil.example.com' } }, (r) => {
      r.resume();
      resolve(r.statusCode);
    });
  });
  check('non-local Host is refused', badHost === 403);

  const gatewayHost = await new Promise((resolve) => {
    http.get({ host: '127.0.0.1', port: PORT, path: '/api/threads', headers: { host: 'gateway:8787' } }, (r) => {
      r.resume();
      resolve(r.statusCode);
    });
  });
  check('Host: gateway:8787 is rejected by default (403)', gatewayHost === 403, String(gatewayHost));

  const badOrigin = await api('POST', '/api/threads', { cwd: wsRoot, topic: 'csrf' }, { origin: 'https://evil.example.com' });
  check('cross-site POST is refused', badOrigin.status === 403);

  const noBusHeaderPost = await fetch(BASE + '/api/threads', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ cwd: wsRoot, topic: 'no-header' }),
  });
  check('POST without X-Harness-Bus: 1 is refused (403)', noBusHeaderPost.status === 403, String(noBusHeaderPost.status));

  const noBusHeaderDelete = await fetch(BASE + '/api/roles/custom-gw', { method: 'DELETE' });
  check('DELETE without X-Harness-Bus: 1 is refused (403)', noBusHeaderDelete.status === 403, String(noBusHeaderDelete.status));

  const textPlainPost = await fetch(BASE + '/api/threads', {
    method: 'POST',
    headers: { 'x-harness-bus': '1', 'content-type': 'text/plain' },
    body: JSON.stringify({ cwd: wsRoot, topic: 'text-plain' }),
  });
  check('POST with Content-Type: text/plain is refused (415)', textPlainPost.status === 415, String(textPlainPost.status));

  const missingCtPost = await fetch(BASE + '/api/threads', {
    method: 'POST',
    headers: { 'x-harness-bus': '1' },
  });
  check('POST without Content-Type is refused (415)', missingCtPost.status === 415, String(missingCtPost.status));

  const crossSiteHealth = await fetch(BASE + '/api/health', { headers: { 'sec-fetch-site': 'cross-site' } });
  check('GET /api/health with Sec-Fetch-Site: cross-site is refused (403)', crossSiteHealth.status === 403, String(crossSiteHealth.status));

  const crossSiteModels = await fetch(BASE + '/api/models?type=codex', { headers: { 'sec-fetch-site': 'cross-site' } });
  check('GET /api/models with Sec-Fetch-Site: cross-site is refused (403)', crossSiteModels.status === 403, String(crossSiteModels.status));

  const crossSitePage = await fetch(BASE + '/', { headers: { 'sec-fetch-site': 'cross-site' } });
  check(
    'GET / with Sec-Fetch-Site: cross-site still serves dashboard HTML (200)',
    crossSitePage.status === 200 && /text\/html/i.test(crossSitePage.headers.get('content-type') ?? ''),
    `${crossSitePage.status} ${crossSitePage.headers.get('content-type')}`,
  );

  const okAsset = await fetch(BASE + '/assets/app.js');
  check(
    'GET /assets/app.js serves static asset with immutable cache',
    okAsset.status === 200 && /javascript/i.test(okAsset.headers.get('content-type') ?? '') && /immutable/i.test(okAsset.headers.get('cache-control') ?? ''),
  );

  const missingAsset = await fetch(BASE + '/assets/missing-chunk.js');
  check(
    'GET /assets/missing-chunk.js returns 404 (not 200 text/html)',
    missingAsset.status === 404 && !/text\/html/i.test(missingAsset.headers.get('content-type') ?? ''),
    `${missingAsset.status} ${missingAsset.headers.get('content-type')}`,
  );

  const assetDir = await fetch(BASE + '/assets/');
  check(
    'GET /assets/ directory returns 404 (not 200 text/html)',
    assetDir.status === 404 && !/text\/html/i.test(assetDir.headers.get('content-type') ?? ''),
    `${assetDir.status} ${assetDir.headers.get('content-type')}`,
  );

  const created = await api('POST', '/api/threads', { cwd: wsRoot, topic: 'api-check', cli: 'codex', role: 'reviewer' });
  check('POST /api/threads creates named thread on demand', created.status === 200 && created.body?.created === true && created.body?.thread?.topic === 'api-check');
  const key = created.body.key;

  const esc = await api('POST', '/api/threads', { cwd: wsRoot, topic: 'esc', dir: '..', cli: 'codex' });
  check('dir escaping workspace root is refused (4xx)', esc.status === 400 && /escapes/.test(esc.body.error));

  const noPrompt = await api('POST', `/api/threads/${encodeURIComponent(key)}/run`, {});
  check('run without prompt is 400', noPrompt.status === 400);

  const patched = await api('PATCH', `/api/threads/${encodeURIComponent(key)}`, { role: 'coder', type: 'dsh' });
  check('PATCH /api/threads/:key updates role and switches CLI', patched.status === 200 && patched.body?.role === 'coder' && patched.body?.type === 'dsh');

  const emptyTx = await api('GET', `/api/threads/${encodeURIComponent(key)}/transcript`);
  check('GET /api/threads/:key/transcript returns empty entries on fresh 1:1 thread', emptyTx.status === 200 && Array.isArray(emptyTx.body?.entries) && emptyTx.body.entries.length === 0);

  const legacySessions = await api('GET', `/api/threads/${encodeURIComponent(key)}/sessions`);
  const legacyUse = await api('POST', `/api/threads/${encodeURIComponent(key)}/use`, { sessionId: 'S1' });
  const legacyRename = await api('POST', `/api/threads/${encodeURIComponent(key)}/rename`, { sessionId: 'S1', label: 'X' });
  const legacyDelSess = await api('DELETE', `/api/threads/${encodeURIComponent(key)}/sessions/S1`);
  check(
    'removed legacy 1:N session routes return 404',
    legacySessions.status === 404 && legacyUse.status === 404 && legacyRename.status === 404 && legacyDelSess.status === 404,
    `${legacySessions.status}/${legacyUse.status}/${legacyRename.status}/${legacyDelSess.status}`,
  );

  const ac = new AbortController();
  const sse = await fetch(BASE + '/api/events', { signal: ac.signal });
  check('GET /api/events opens an SSE event stream', sse.status === 200 && /event-stream/.test(sse.headers.get('content-type')));
  ac.abort();

  const rolesRes = await api('GET', '/api/roles');
  check('GET /api/roles returns built-in roles', rolesRes.status === 200 && rolesRes.body.roles.some((r) => r.id === 'reviewer'));

  const saveRole = await api('PUT', '/api/roles/custom-gw', { name: 'Custom GW', role: 'test role', prompt: 'rules' });
  check('PUT /api/roles/:id saves custom role', saveRole.status === 200 && saveRole.body?.id === 'custom-gw');
  const delRole = await api('DELETE', '/api/roles/custom-gw');
  check('DELETE /api/roles/:id removes custom role', delRole.status === 200);

  const KEY = 'sk-test-api-0123456789';
  const provId = `api${Date.now().toString(36)}`;
  const saved = await api('POST', '/api/providers', { id: provId, name: 'api test', apiKey: KEY, endpoints: { openai: 'https://api.example.test/v1' }, models: ['m1'] });
  check('POST /api/providers saves one without echoing key', saved.status === 200 && saved.body?.id === provId && saved.body?.keyHint === '…6789');

  const plist = await api('GET', '/api/providers');
  check('GET /api/providers omits literal key', plist.status === 200 && !JSON.stringify(plist.body).includes(KEY));

  const badKey = await api('POST', '/api/providers', { id: provId, apiKey: '!rm -rf', endpoints: { openai: 'https://x.test/v1' }, models: ['m1'] });
  check('apiKey starting with ! is refused', badKey.status === 400);

  const delp = await api('DELETE', `/api/providers/${provId}`);
  check('DELETE /api/providers/:id removes it', delp.status === 200);

  const delTh = await api('DELETE', `/api/threads/${encodeURIComponent(key)}`);
  check('DELETE /api/threads/:key removes thread', delTh.status === 200);

  // Verify BACKEND_ALLOW_GATEWAY_HOST=1, ALLOWED_ORIGIN CORS header, and BACKEND_SPAWN_DAEMON=0 -> 502.
  const PORT2 = PORT + 1;
  const deadPipe = process.platform === 'win32' ? `\\\\.\\pipe\\agentd-dead-${Date.now().toString(36)}` : join(wsRoot, 'dead.sock');
  const server2Env = {
    ...process.env,
    BACKEND_PORT: String(PORT2),
    BACKEND_ALLOW_GATEWAY_HOST: '1',
    BACKEND_SPAWN_DAEMON: '0',
    ALLOWED_ORIGIN: 'http://127.0.0.1:5173',
    AGENTD_DATA_DIR: join(wsRoot, 'no-daemon-data'),
    AGENTD_PIPE: deadPipe,
    AGENTD_PORT: '',
  };
  delete server2Env.AGENTD_PORT;
  const server2 = spawn(process.execPath, [fileURLToPath(new URL('../src/server.mjs', import.meta.url))], {
    env: server2Env,
    stdio: ['ignore', 'ignore', 'ignore'],
  });
  try {
    for (let i = 0; i < 30; i++) {
      try {
        await fetch(`http://127.0.0.1:${PORT2}/api/nope`);
        break;
      } catch {
        await new Promise((r) => setTimeout(r, 100));
      }
    }
    const gwAllowed = await new Promise((resolve) => {
      http.get({ host: '127.0.0.1', port: PORT2, path: '/api/nope', headers: { host: 'gateway:8787' } }, (r) => {
        r.resume();
        resolve(r.statusCode);
      });
    });
    check('BACKEND_ALLOW_GATEWAY_HOST=1 permits Host: gateway:8787', gwAllowed === 404, String(gwAllowed));

    const corsPreflight = await fetch(`http://127.0.0.1:${PORT2}/api/threads`, {
      method: 'OPTIONS',
      headers: { origin: 'http://127.0.0.1:5173', 'sec-fetch-site': 'cross-site' },
    });
    check(
      'ALLOWED_ORIGIN preflight allows x-harness-bus header',
      corsPreflight.status === 204 && /x-harness-bus/i.test(corsPreflight.headers.get('access-control-allow-headers') ?? ''),
      `${corsPreflight.status} ${corsPreflight.headers.get('access-control-allow-headers')}`,
    );

    const noSpawnHealth = await fetch(`http://127.0.0.1:${PORT2}/api/health`);
    check('BACKEND_SPAWN_DAEMON=0 fails with 502 instead of spawning agentd', noSpawnHealth.status === 502, String(noSpawnHealth.status));
  } finally {
    server2.kill();
    await new Promise((r) => server2.once('exit', r));
  }

  // Batch 2 #5: busy port exits cleanly without raw stack trace, and missing web dist serves friendly 503 hint
  const busyRes = spawnSync(process.execPath, [fileURLToPath(new URL('../src/server.mjs', import.meta.url))], {
    env: { ...process.env, BACKEND_PORT: String(PORT) },
    encoding: 'utf8',
    timeout: 5000,
    windowsHide: true,
  });
  check(
    'Batch 2 #5a: busy port reports friendly Chinese hint without raw uncaught EADDRINUSE stack',
    busyRes.status === 1 && busyRes.stderr.includes('已被占用') && !busyRes.stderr.includes('at Server.setupListenHandle'),
    busyRes.stderr.trim(),
  );

  const PORT3 = PORT + 2;
  const serverNoDist = spawn(process.execPath, [fileURLToPath(new URL('../src/server.mjs', import.meta.url))], {
    env: { ...process.env, BACKEND_PORT: String(PORT3), SERVE_WEB_DIST: '1', WEB_DIST_DIR: join(wsRoot, 'missing-dist') },
    stdio: ['ignore', 'ignore', 'ignore'],
  });
  try {
    for (let i = 0; i < 30; i++) {
      try {
        await fetch(`http://127.0.0.1:${PORT3}/`);
        break;
      } catch {
        await new Promise((r) => setTimeout(r, 100));
      }
    }
    const rMissing = await fetch(`http://127.0.0.1:${PORT3}/`);
    const bodyMissing = await rMissing.text();
    check(
      'Batch 2 #5b: missing web dist returns 503 with build command hint instead of raw 404',
      rMissing.status === 503 && bodyMissing.includes('npm run build -w @harness-bus/web'),
      `${rMissing.status}`,
    );
  } finally {
    serverNoDist.kill();
    await new Promise((r) => serverNoDist.once('exit', r));
  }
} finally {
  server.kill();
  rmSync(wsRoot, { recursive: true, force: true });
  rmSync(fakeDist, { recursive: true, force: true });
}

console.log(failed ? '\n=> ✗ BACKEND BROKEN' : '\n=> ✓ BACKEND OK');
process.exit(failed ? 1 : 0);
