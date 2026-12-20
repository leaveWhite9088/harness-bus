import http from 'node:http';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { evaluateAuditVulnerabilities, redactSecret, scanTextForSecrets } from '../../../scripts/check-security.mjs';
import { parseAuditArgs } from '../../../scripts/audit-upstream.mjs';

const SERVER_BIN = fileURLToPath(new URL('../src/server.mjs', import.meta.url));
const HBUS_BIN = fileURLToPath(new URL('../../agentd/cli/hbus.mjs', import.meta.url));
const AGENTD_BIN = fileURLToPath(new URL('../../agentd/daemon/agentd.mjs', import.meta.url));
const PORT = 18000 + Math.floor(Math.random() * 1000);
const BASE = `http://127.0.0.1:${PORT}`;
let failed = false;
const check = (label, ok, detail = '') => {
  console.log(`  ${ok ? '✓' : '✗'} ${label}${detail ? `  (${detail})` : ''}`);
  if (!ok) failed = true;
};
const httpStatus = (port, path, headers = {}) =>
  new Promise((resolve) =>
    http.get({ host: '127.0.0.1', port, path, headers }, (r) => {
      r.resume();
      resolve(r.statusCode);
    }),
  );

async function withServer(port, env, probePath, fn, stdioErr = 'ignore') {
  const procEnv = { ...process.env, ...env, BACKEND_PORT: String(port) };
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined) delete procEnv[k];
  }
  const proc = spawn(process.execPath, [SERVER_BIN], { env: procEnv, stdio: ['ignore', 'ignore', stdioErr] });
  try {
    for (let i = 0; i < 40; i++) {
      try {
        await fetch(`http://127.0.0.1:${port}${probePath}`);
        break;
      } catch {
        await new Promise((r) => setTimeout(r, 120));
      }
    }
    return await fn();
  } finally {
    if (proc.exitCode === null && proc.signalCode === null) {
      proc.kill();
      await new Promise((r) => proc.once('exit', r));
    }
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

    const unknown = await api('GET', '/api/nope');
    check('unknown route is 404', unknown.status === 404);

    const badHost = await httpStatus(PORT, '/api/threads', { host: 'evil.example.com' });
    check('non-local Host is refused', badHost === 403, String(badHost));

    const gatewayHost = await httpStatus(PORT, '/api/threads', { host: 'gateway:8787' });
    check('Host: gateway:8787 is rejected by default (403)', gatewayHost === 403, String(gatewayHost));

    const badOrigin = await api('POST', '/api/threads', { cwd: wsRoot, topic: 'csrf' }, { origin: 'https://evil.example.com' });
    const badGetOrigin = await fetch(BASE + '/api/health', { headers: { origin: 'https://evil.example.com' } });
    const badHeadOrigin = await fetch(BASE + '/api/health', { method: 'HEAD', headers: { origin: 'https://evil.example.com' } });
    check(
      'cross-site Origin is refused on both POST and GET/HEAD /api/* routes (403)',
      badOrigin.status === 403 && badGetOrigin.status === 403 && badHeadOrigin.status === 403,
      `${badOrigin.status}/${badGetOrigin.status}/${badHeadOrigin.status}`,
    );

    const guardCases = [
      ['POST without X-Harness-Bus: 1 is refused (403)', '/api/threads', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ cwd: wsRoot, topic: 'no-header' }) }, 403],
      ['DELETE without X-Harness-Bus: 1 is refused (403)', '/api/roles/custom-gw', { method: 'DELETE' }, 403],
      ['POST with Content-Type: text/plain is refused (415)', '/api/threads', { method: 'POST', headers: { 'x-harness-bus': '1', 'content-type': 'text/plain' }, body: JSON.stringify({ cwd: wsRoot, topic: 'text-plain' }) }, 415],
      ['POST without Content-Type is refused (415)', '/api/threads', { method: 'POST', headers: { 'x-harness-bus': '1' } }, 415],
      ['GET /api/health with Sec-Fetch-Site: cross-site is refused (403)', '/api/health', { headers: { 'sec-fetch-site': 'cross-site' } }, 403],
      ['GET /api/models with Sec-Fetch-Site: cross-site is refused (403)', '/api/models?type=codex', { headers: { 'sec-fetch-site': 'cross-site' } }, 403],
    ];
    for (const [label, path, init, code] of guardCases) {
      const r = await fetch(BASE + path, init);
      check(label, r.status === code, String(r.status));
    }

    const crossSiteDotApi = await httpStatus(PORT, '/x/../api/threads', { 'sec-fetch-site': 'cross-site' });
    const crossSiteCurApi = await httpStatus(PORT, '/./api/health', { 'sec-fetch-site': 'cross-site' });
    const crossSiteApiDocs = await httpStatus(PORT, '/api-docs', { 'sec-fetch-site': 'cross-site' });
    check(
      'Sec-Fetch-Site: cross-site blocks dot-segment /api paths while allowing non-API /api-docs page',
      crossSiteDotApi === 403 && crossSiteCurApi === 403 && crossSiteApiDocs === 200,
      `${crossSiteDotApi}/${crossSiteCurApi}/${crossSiteApiDocs}`,
    );

    const crossSitePage = await fetch(BASE + '/', { headers: { 'sec-fetch-site': 'cross-site' } });
    check(
      'GET / with Sec-Fetch-Site: cross-site still serves dashboard HTML with no-store (200)',
      crossSitePage.status === 200 &&
        /text\/html/i.test(crossSitePage.headers.get('content-type') ?? '') &&
        /no-store/i.test(crossSitePage.headers.get('cache-control') ?? ''),
      `${crossSitePage.status} ${crossSitePage.headers.get('content-type')} ${crossSitePage.headers.get('cache-control')}`,
    );

    const headPage = await fetch(BASE + '/', { method: 'HEAD' });
    check('HEAD / serves dashboard headers (200)', headPage.status === 200 && /text\/html/i.test(headPage.headers.get('content-type') ?? ''));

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

    const missingUpperAsset = await fetch(BASE + '/ASSETS/missing.js');
    const missingFavicon = await fetch(BASE + '/favicon.ico');
    check(
      'missing /ASSETS/* and non-HTML files return 404 instead of SPA fallback',
      missingUpperAsset.status === 404 && missingFavicon.status === 404,
      `${missingUpperAsset.status}/${missingFavicon.status}`,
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
    const ek = encodeURIComponent(key);

    const statsRes = await api('GET', '/api/stats?days=7&limit=10');
    check(
      'GET /api/stats returns structured receipt summary and breakdowns',
      statsRes.status === 200 &&
        statsRes.body?.summary &&
        typeof statsRes.body.summary.total === 'number' &&
        Array.isArray(statsRes.body.byCli) &&
        Array.isArray(statsRes.body.byModel) &&
        Array.isArray(statsRes.body.daily) &&
        Array.isArray(statsRes.body.recent),
      JSON.stringify(statsRes.body?.window ?? statsRes.status),
    );

    const esc = await api('POST', '/api/threads', { cwd: wsRoot, topic: 'esc', dir: '..', cli: 'codex' });
    check('dir escaping workspace root is refused (4xx)', esc.status === 400 && /escapes/.test(esc.body.error));

    const noPrompt = await api('POST', `/api/threads/${ek}/run`, {});
    check('run without prompt is 400', noPrompt.status === 400);

    const nullBody = await fetch(BASE + `/api/threads/${ek}/run`, {
      method: 'POST',
      headers: { 'x-harness-bus': '1', 'content-type': 'application/json' },
      body: 'null',
    });
    const strBody = await fetch(BASE + '/api/roles/bad-str', {
      method: 'PUT',
      headers: { 'x-harness-bus': '1', 'content-type': 'application/json' },
      body: '"hello"',
    });
    const arrBody = await fetch(BASE + '/api/threads', {
      method: 'POST',
      headers: { 'x-harness-bus': '1', 'content-type': 'application/json' },
      body: '[]',
    });
    check(
      'non-object JSON bodies (null/string/array) return 400 instead of TypeError or spread corruption',
      nullBody.status === 400 && strBody.status === 400 && arrBody.status === 400,
      `${nullBody.status}/${strBody.status}/${arrBody.status}`,
    );

    const patched = await api('PATCH', `/api/threads/${ek}`, { role: 'coder', type: 'dsh' });
    check('PATCH /api/threads/:key updates role and switches CLI', patched.status === 200 && patched.body?.role === 'coder' && patched.body?.type === 'dsh');

    const titled = await api('PATCH', `/api/threads/${ek}`, { title: '修复后端鉴权' });
    const clearedTitle = await api('PATCH', `/api/threads/${ek}`, { title: null });
    check(
      'PATCH /api/threads/:key sets and clears human-friendly display title without altering topic',
      titled.status === 200 &&
        titled.body?.title === '修复后端鉴权' &&
        titled.body?.topic === 'api-check' &&
        clearedTitle.status === 200 &&
        clearedTitle.body?.title === null &&
        clearedTitle.body?.topic === 'api-check',
      JSON.stringify({ titled: titled.body?.title, cleared: clearedTitle.body?.title, topic: clearedTitle.body?.topic }),
    );

    const emptyTx = await api('GET', `/api/threads/${ek}/transcript`);
    check('GET /api/threads/:key/transcript returns empty entries on fresh 1:1 thread', emptyTx.status === 200 && Array.isArray(emptyTx.body?.entries) && emptyTx.body.entries.length === 0);

    // Phase 3 worktree isolation API routes (non-worktree errors, CSRF guard, and real Git repo worktree thread)
    const nonWtDiff = await api('GET', `/api/threads/${ek}/diff`);
    const nonWtAbsorb = await api('POST', `/api/threads/${ek}/absorb`);
    const nonWtDiscard = await api('POST', `/api/threads/${ek}/discard`);
    const csrfAbsorb = await fetch(BASE + `/api/threads/${ek}/absorb`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    const csrfDiscard = await fetch(BASE + `/api/threads/${ek}/discard`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    check(
      'worktree isolation API rejects non-worktree threads with 400 and enforces X-Harness-Bus CSRF guard (403)',
      nonWtDiff.status === 400 &&
        nonWtAbsorb.status === 400 &&
        nonWtDiscard.status === 400 &&
        csrfAbsorb.status === 403 &&
        csrfDiscard.status === 403,
      `${nonWtDiff.status}/${nonWtAbsorb.status}/${nonWtDiscard.status}/${csrfAbsorb.status}/${csrfDiscard.status}`,
    );

    const gitRepo = join(wsRoot, 'wt-api-repo');
    mkdirSync(gitRepo, { recursive: true });
    writeFileSync(join(gitRepo, 'index.js'), 'export const v = 1;\n', 'utf8');
    const gitEnv = {
      ...process.env,
      GIT_AUTHOR_NAME: 'API Test',
      GIT_AUTHOR_EMAIL: 'api@local',
      GIT_COMMITTER_NAME: 'API Test',
      GIT_COMMITTER_EMAIL: 'api@local',
    };
    execFileSync('git', ['init', '-b', 'main'], { cwd: gitRepo, env: gitEnv, windowsHide: true });
    execFileSync('git', ['add', '-A'], { cwd: gitRepo, env: gitEnv, windowsHide: true });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: gitRepo, env: gitEnv, windowsHide: true });

    const wtCreated = await api('POST', '/api/threads', { cwd: gitRepo, topic: 'iso-api', cli: 'codex', role: 'coder' });
    const wtKey = wtCreated.body?.key;
    const wtEk = encodeURIComponent(wtKey ?? '');
    const wtDiff = await api('GET', `/api/threads/${wtEk}/diff?maxDiffChars=8000`);
    const wtDiffBadChars = await api('GET', `/api/threads/${wtEk}/diff?maxDiffChars=notanumber`);
    const wtAbsorbInactive = await api('POST', `/api/threads/${wtEk}/absorb`);
    const wtDiscard = await api('POST', `/api/threads/${wtEk}/discard`, {});
    const wtDel = await api('DELETE', `/api/threads/${wtEk}`);
    check(
      'worktree isolation API exposes diff/absorb/discard cleanly on Git worktree threads',
      wtCreated.status === 200 &&
        wtCreated.body?.thread?.isolation?.mode === 'worktree' &&
        wtDiff.status === 200 &&
        wtDiff.body?.active === false &&
        wtDiff.body?.hasChanges === false &&
        wtDiffBadChars.status === 200 &&
        wtAbsorbInactive.status === 400 &&
        wtDiscard.status === 200 &&
        wtDiscard.body?.discarded === true &&
        wtDel.status === 200,
      JSON.stringify({
        created: wtCreated.status,
        mode: wtCreated.body?.thread?.isolation?.mode,
        diff: wtDiff.status,
        badChars: wtDiffBadChars.status,
        absorbInactive: wtAbsorbInactive.status,
        discard: wtDiscard.status,
        del: wtDel.status,
      }),
    );

    const [legacySessions, legacyUse, legacyRename, legacyDelSess] = await Promise.all([
      api('GET', `/api/threads/${ek}/sessions`),
      api('POST', `/api/threads/${ek}/use`, { sessionId: 'S1' }),
      api('POST', `/api/threads/${ek}/rename`, { sessionId: 'S1', label: 'X' }),
      api('DELETE', `/api/threads/${ek}/sessions/S1`),
    ]);
    check(
      'removed legacy 1:N session routes return 404',
      legacySessions.status === 404 && legacyUse.status === 404 && legacyRename.status === 404 && legacyDelSess.status === 404,
      `${legacySessions.status}/${legacyUse.status}/${legacyRename.status}/${legacyDelSess.status}`,
    );

    const ac = new AbortController();
    const sse = await fetch(BASE + '/api/events', { signal: ac.signal });
    const sseReader = sse.body?.getReader();
    const sseDec = new TextDecoder();
    let sseUpChunk = '';
    const deadlineUp = Date.now() + 4000;
    while (sseReader && !sseUpChunk.includes('event: daemon.connected') && Date.now() < deadlineUp) {
      const next = await Promise.race([
        sseReader.read(),
        new Promise((resolve) => setTimeout(() => resolve({ timeout: true }), Math.max(50, deadlineUp - Date.now()))),
      ]);
      if (next.timeout || next.done) break;
      sseUpChunk += sseDec.decode(next.value, { stream: true });
    }
    check(
      'GET /api/events opens SSE with x-accel-buffering: no and emits daemon.connected when daemon is up',
      sse.status === 200 &&
        /event-stream/.test(sse.headers.get('content-type') ?? '') &&
        sse.headers.get('x-accel-buffering') === 'no' &&
        sseUpChunk.includes('event: daemon.connected'),
      `${sse.status} ${sse.headers.get('x-accel-buffering')} ${sseUpChunk.slice(0, 80).replace(/\n/g, '\\n')}`,
    );
    ac.abort();

    if (process.platform !== 'win32' && typeof process.getuid === 'function' && process.getuid() !== 0) {
      const unreadableAsset = join(fakeDist, 'assets', 'unreadable.js');
      writeFileSync(unreadableAsset, 'console.log(1);\n', 'utf8');
      chmodSync(unreadableAsset, 0o000);
      try {
        const res500 = await fetch(BASE + '/assets/unreadable.js');
        check('unexpected static-file read failure returns 500 instead of 400', res500.status === 500, String(res500.status));
      } finally {
        chmodSync(unreadableAsset, 0o644);
      }
    }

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

    const delTh = await api('DELETE', `/api/threads/${ek}`);
    check('DELETE /api/threads/:key removes thread', delTh.status === 200);

    // Verify BACKEND_ALLOW_GATEWAY_HOST=1, ALLOWED_ORIGIN CORS header, and BACKEND_SPAWN_DAEMON=0 -> 502.
    const PORT2 = PORT + 1;
    const candidateDeadSock = join(wsRoot, 'dead.sock');
    const deadPipe =
      process.platform === 'win32'
        ? `\\\\.\\pipe\\agentd-dead-${Date.now().toString(36)}`
        : Buffer.byteLength(candidateDeadSock) <= 100
          ? candidateDeadSock
          : `/tmp/agentd-dead-${process.pid}-${Date.now().toString(36)}.sock`;
    await withServer(
      PORT2,
      { BACKEND_ALLOW_GATEWAY_HOST: '1', BACKEND_SPAWN_DAEMON: '0', ALLOWED_ORIGIN: 'http://127.0.0.1:5173', AGENTD_DATA_DIR: join(wsRoot, 'no-daemon-data'), AGENTD_PIPE: deadPipe, AGENTD_PORT: undefined },
      '/api/nope',
      async () => {
        const gwAllowed = await httpStatus(PORT2, '/api/nope', { host: 'gateway:8787' });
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

        const ac2 = new AbortController();
        const noSpawnSse = await fetch(`http://127.0.0.1:${PORT2}/api/events`, { signal: ac2.signal });
        const reader = noSpawnSse.body?.getReader();
        const dec = new TextDecoder();
        let sseChunk = '';
        const readUntil = async (needle, timeoutMs = 6000) => {
          if (!reader) return false;
          const deadline = Date.now() + timeoutMs;
          while (!sseChunk.includes(needle) && Date.now() < deadline) {
            const left = Math.max(50, deadline - Date.now());
            const next = await Promise.race([
              reader.read(),
              new Promise((resolve) => setTimeout(() => resolve({ timeout: true }), left)),
            ]);
            if (next.timeout || next.done) break;
            sseChunk += dec.decode(next.value, { stream: true });
          }
          return sseChunk.includes(needle);
        };
        const gotDisconn = await readUntil('daemon.disconnected', 4000);
        check(
          'GET /api/events stays 200 event-stream and emits daemon.disconnected when daemon is down',
          noSpawnSse.status === 200 && /event-stream/.test(noSpawnSse.headers.get('content-type') ?? '') && gotDisconn,
          String(noSpawnSse.status),
        );

        const noDaemonDir = join(wsRoot, 'no-daemon-data');
        const lateEnv = { ...process.env, AGENTD_DATA_DIR: noDaemonDir, AGENTD_PIPE: deadPipe };
        delete lateEnv.AGENTD_PORT;
        const lateDaemon = spawn(process.execPath, [AGENTD_BIN], { env: lateEnv, stdio: 'ignore', windowsHide: true });
        try {
          const gotReconn = await readUntil('event: reconnected', 8000);
          check(
            'cold-start SSE emits reconnected when external daemon later comes online',
            gotReconn,
            gotReconn ? 'reconnected' : sseChunk.slice(-120),
          );
        } finally {
          ac2.abort();
          spawnSync(process.execPath, [HBUS_BIN, 'stop'], {
            env: { ...lateEnv, HBUS_NO_UPDATE_CHECK: '1' },
            stdio: 'ignore',
            timeout: 8000,
            windowsHide: true,
          });
          if (lateDaemon.exitCode === null && lateDaemon.signalCode === null) lateDaemon.kill();
        }
      },
    );

    // Batch 2 #5: busy port exits cleanly without raw stack trace, and missing web dist serves friendly 503 hint
    const busyRes = spawnSync(process.execPath, [SERVER_BIN], {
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
    await withServer(PORT3, { SERVE_WEB_DIST: '1', WEB_DIST_DIR: join(wsRoot, 'missing-dist') }, '/', async () => {
      const rMissing = await fetch(`http://127.0.0.1:${PORT3}/`);
      const bodyMissing = await rMissing.text();
      check(
        'Batch 2 #5b: missing web dist returns 503 with build command hint instead of raw 404',
        rMissing.status === 503 && bodyMissing.includes('npm run build -w @harness-bus/web'),
        `${rMissing.status}`,
      );
    });

    // Phase 3 active worktree end-to-end HTTP tests (diff, patch=0, maxDiffChars truncation & 0.5 guard, clean absorb, conflict absorb, active discard, CSRF/Content-Type)
    const PORT4 = PORT + 3;
    const isoDataDir = join(wsRoot, 'iso-active-data');
    const activeRepoRaw = join(wsRoot, 'iso-active-repo');
    mkdirSync(activeRepoRaw, { recursive: true });
    const activeRepo = (realpathSync.native ?? realpathSync)(activeRepoRaw);
    const activeGitEnv = {
      ...process.env,
      GIT_AUTHOR_NAME: 'API Active',
      GIT_AUTHOR_EMAIL: 'active@local',
      GIT_COMMITTER_NAME: 'API Active',
      GIT_COMMITTER_EMAIL: 'active@local',
    };
    writeFileSync(join(activeRepo, 'src.js'), 'line1\nline2\nline3\n', 'utf8');
    writeFileSync(join(activeRepo, 'conflict.js'), 'base-a\nbase-b\n', 'utf8');
    execFileSync('git', ['init', '-b', 'main'], { cwd: activeRepo, env: activeGitEnv, windowsHide: true });
    execFileSync('git', ['add', '-A'], { cwd: activeRepo, env: activeGitEnv, windowsHide: true });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: activeRepo, env: activeGitEnv, windowsHide: true });
    const headCommit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: activeRepo, env: activeGitEnv, encoding: 'utf8', windowsHide: true }).trim();
    const commonDir = join(activeRepo, '.git');
    const wsId = 'ws-api-active-iso';
    const wtBaseDir = join(isoDataDir, 'workspaces', wsId, 'worktrees');
    mkdirSync(wtBaseDir, { recursive: true });

    const mkActiveThread = (id, topic) => {
      const slotPath = join(wtBaseDir, id);
      execFileSync('git', ['worktree', 'add', '--detach', slotPath, headCommit], { cwd: activeRepo, env: activeGitEnv, windowsHide: true });
      const nowIso = new Date().toISOString();
      return {
        id,
        topic,
        ephemeral: false,
        type: 'codex',
        dir: '.',
        role: 'coder',
        model: null,
        effort: null,
        provider: null,
        sessionId: null,
        createdAt: nowIso,
        lastActiveAt: nowIso,
        isolation: {
          mode: 'worktree',
          repoRoot: activeRepo,
          commonDir,
          repoSubDir: '.',
          slotPath,
          state: 'pending_review',
          baseCommit: headCommit,
          baseRef: null,
          baseRefName: null,
          createdAt: nowIso,
          ports: null,
          linkedDirs: [],
          lastDiff: null,
          conflicts: [],
          warnings: [],
        },
      };
    };

    const thClean = mkActiveThread('clean-absorb', 'clean-absorb');
    const thConflict = mkActiveThread('conflict-absorb', 'conflict-absorb');
    const thDiscard = mkActiveThread('active-discard', 'active-discard');
    writeFileSync(join(thClean.isolation.slotPath, 'src.js'), 'line1-edited\nline2\nline3\n', 'utf8');
    writeFileSync(join(thConflict.isolation.slotPath, 'conflict.js'), 'room-conflict\nbase-b\n', 'utf8');
    writeFileSync(join(thDiscard.isolation.slotPath, 'src.js'), 'discard-me\nline2\nline3\n', 'utf8');
    writeFileSync(join(activeRepo, 'conflict.js'), 'main-conflict\nbase-b\n', 'utf8');

    writeFileSync(
      join(isoDataDir, 'workspaces', wsId, 'threads.json'),
      JSON.stringify({ id: wsId, root: activeRepo, label: 'iso-active-repo', updatedAt: new Date().toISOString(), threads: [thClean, thConflict, thDiscard] }, null, 2),
      'utf8',
    );

    const activePipeCandidate = join(wsRoot, 'active-iso.sock');
    const activePipe =
      process.platform === 'win32'
        ? `\\\\.\\pipe\\agentd-active-iso-${Date.now().toString(36)}`
        : Buffer.byteLength(activePipeCandidate) <= 100
          ? activePipeCandidate
          : `/tmp/agentd-active-iso-${process.pid}-${Date.now().toString(36)}.sock`;
    const activeEnv = { AGENTD_DATA_DIR: isoDataDir, AGENTD_PIPE: activePipe, AGENTD_PORT: undefined };
    const api4 = async (method, path, body) => {
      const upper = method.toUpperCase();
      const hasJsonBody = upper === 'POST' || upper === 'PUT' || upper === 'PATCH';
      const r = await fetch(`http://127.0.0.1:${PORT4}${path}`, {
        method: upper,
        headers: { 'x-harness-bus': '1', ...(hasJsonBody || body !== undefined ? { 'content-type': 'application/json' } : {}) },
        body: body !== undefined ? JSON.stringify(body) : hasJsonBody ? '{}' : undefined,
      });
      return { status: r.status, body: await r.json().catch(() => null) };
    };
    try {
      await withServer(PORT4, activeEnv, '/api/health', async () => {
        const ekClean = encodeURIComponent(`${wsId}~clean-absorb`);
        const ekConflict = encodeURIComponent(`${wsId}~conflict-absorb`);
        const ekDiscard = encodeURIComponent(`${wsId}~active-discard`);

        const crossDiff = await fetch(`http://127.0.0.1:${PORT4}/api/threads/${ekClean}/diff`, {
          headers: { 'sec-fetch-site': 'cross-site' },
        });
        const badCtAbsorb = await fetch(`http://127.0.0.1:${PORT4}/api/threads/${ekClean}/absorb`, {
          method: 'POST',
          headers: { 'x-harness-bus': '1', 'content-type': 'text/plain' },
          body: '{}',
        });
        const badCtDiscard = await fetch(`http://127.0.0.1:${PORT4}/api/threads/${ekDiscard}/discard`, {
          method: 'POST',
          headers: { 'x-harness-bus': '1', 'content-type': 'text/plain' },
          body: '{}',
        });

        const diffFull = await api4('GET', `/api/threads/${ekClean}/diff?maxDiffChars=8000`);
        const diffNoPatch = await api4('GET', `/api/threads/${ekClean}/diff?patch=0`);
        const diffTrunc = await api4('GET', `/api/threads/${ekClean}/diff?maxDiffChars=20`);
        const diffFrac = await api4('GET', `/api/threads/${ekClean}/diff?maxDiffChars=0.5`);

        const delGuard = await api4('DELETE', `/api/threads/${ekDiscard}`);
        const absClean = await api4('POST', `/api/threads/${ekClean}/absorb`);
        const absConflict = await api4('POST', `/api/threads/${ekConflict}/absorb`);
        const discActive = await api4('POST', `/api/threads/${ekDiscard}/discard`, { force: true });

        const mainSrc = readFileSync(join(activeRepo, 'src.js'), 'utf8').replace(/\r\n/g, '\n');
        const mainConflict = readFileSync(join(activeRepo, 'conflict.js'), 'utf8').replace(/\r\n/g, '\n');

        check(
          'active worktree HTTP API supports diff/patch=0/truncation/fractional guard, WORKTREE_UNABSORBED delete code, clean & conflict absorb, active discard, and strict security headers',
          crossDiff.status === 403 &&
            badCtAbsorb.status === 415 &&
            badCtDiscard.status === 415 &&
            delGuard.status === 400 &&
            delGuard.body?.code === 'WORKTREE_UNABSORBED' &&
            diffFull.status === 200 &&
            diffFull.body?.active === true &&
            diffFull.body?.hasChanges === true &&
            diffFull.body?.changedFiles === 1 &&
            String(diffFull.body?.patch ?? '').includes('line1-edited') &&
            diffNoPatch.status === 200 &&
            diffNoPatch.body?.patch === '' &&
            diffTrunc.status === 200 &&
            diffTrunc.body?.patchTruncated === true &&
            diffFrac.status === 200 &&
            diffFrac.body?.patchTruncated === false &&
            String(diffFrac.body?.patch ?? '').includes('line1-edited') &&
            absClean.status === 200 &&
            absClean.body?.absorbed === true &&
            absClean.body?.changed === true &&
            absClean.body?.tornDown === true &&
            !existsSync(thClean.isolation.slotPath) &&
            mainSrc === 'line1-edited\nline2\nline3\n' &&
            absConflict.status === 200 &&
            absConflict.body?.absorbed === false &&
            absConflict.body?.conflicted === true &&
            absConflict.body?.conflicts?.includes('conflict.js') &&
            mainConflict.includes('<<<<<<<') &&
            discActive.status === 200 &&
            discActive.body?.discarded === true &&
            discActive.body?.tornDown === true &&
            !existsSync(thDiscard.isolation.slotPath),
          JSON.stringify({
            sec: [crossDiff.status, badCtAbsorb.status, badCtDiscard.status],
            diff: [diffFull.status, diffNoPatch.body?.patch === '', diffTrunc.body?.patchTruncated, diffFrac.body?.patchTruncated],
            absClean: [absClean.status, absClean.body?.absorbed, absClean.body?.tornDown],
            absConflict: [absConflict.status, absConflict.body?.conflicted, absConflict.body?.conflicts],
            discActive: [discActive.status, discActive.body?.discarded, discActive.body?.tornDown],
          }),
        );
      });
    } finally {
      spawnSync(process.execPath, [HBUS_BIN, 'stop'], {
        env: { ...process.env, AGENTD_DATA_DIR: isoDataDir, AGENTD_PIPE: activePipe, HBUS_NO_UPDATE_CHECK: '1' },
        stdio: 'ignore',
        timeout: 10_000,
        windowsHide: true,
      });
    }
  }, 'inherit');

  // Security allowlist advisory matching, redacted secret reporting, and repeated --cli audit flags
  const allowlist = [
    {
      package: 'picomatch',
      advisory: 'GHSA-fc5q-39xc-vjpf',
      affectedChains: ['picomatch', 'fdir', 'tinyglobby', 'vite', '@tailwindcss/vite'],
      reviewBy: '2027-03-01',
    },
  ];
  const onlyAllowlisted = evaluateAuditVulnerabilities(
    {
      picomatch: { name: 'picomatch', severity: 'high', via: [{ name: 'picomatch', severity: 'high', url: 'https://github.com/advisories/GHSA-fc5q-39xc-vjpf' }] },
      tinyglobby: { name: 'tinyglobby', severity: 'high', via: ['picomatch'] },
      vite: { name: 'vite', severity: 'high', via: ['tinyglobby'] },
    },
    allowlist,
    '2026-12-20',
  );
  const newViteCve = evaluateAuditVulnerabilities(
    {
      picomatch: { name: 'picomatch', severity: 'high', via: [{ name: 'picomatch', severity: 'high', url: 'https://github.com/advisories/GHSA-fc5q-39xc-vjpf' }] },
      tinyglobby: { name: 'tinyglobby', severity: 'high', via: ['picomatch'] },
      vite: {
        name: 'vite',
        severity: 'high',
        via: ['tinyglobby', { name: 'vite', severity: 'high', url: 'https://github.com/advisories/GHSA-9999-aaaa-bbbb' }],
      },
    },
    allowlist,
    '2026-12-20',
  );
  const expiredAllowlist = evaluateAuditVulnerabilities(
    {
      picomatch: { name: 'picomatch', severity: 'high', via: [{ name: 'picomatch', severity: 'high', url: 'https://github.com/advisories/GHSA-fc5q-39xc-vjpf' }] },
    },
    allowlist,
    '2027-04-01',
  );
  const noViaVuln = evaluateAuditVulnerabilities(
    { vite: { name: 'vite', severity: 'high', via: [] } },
    allowlist,
    '2026-12-20',
  );
  const multiAdvAllowlist = [
    { package: 'dep', advisory: 'GHSA-1111-2222-3333', affectedChains: ['dep', 'mid', 'app'], reviewBy: '2027-03-01' },
    { package: 'dep', advisory: 'GHSA-4444-5555-6666', affectedChains: ['dep', 'mid'], reviewBy: '2027-03-01' },
  ];
  const multiAdvBypassBlocked = evaluateAuditVulnerabilities(
    {
      dep: {
        name: 'dep',
        severity: 'high',
        via: [
          { name: 'dep', severity: 'high', url: 'https://github.com/advisories/GHSA-1111-2222-3333' },
          { name: 'dep', severity: 'high', url: 'https://github.com/advisories/GHSA-4444-5555-6666' },
        ],
      },
      mid: { name: 'mid', severity: 'high', via: ['dep'] },
      app: { name: 'app', severity: 'high', via: ['mid'] },
    },
    multiAdvAllowlist,
    '2026-12-20',
  );
  const multiAdvBothCovered = evaluateAuditVulnerabilities(
    {
      dep: {
        name: 'dep',
        severity: 'high',
        via: [
          { name: 'dep', severity: 'high', url: 'https://github.com/advisories/GHSA-1111-2222-3333' },
          { name: 'dep', severity: 'high', url: 'https://github.com/advisories/GHSA-4444-5555-6666' },
        ],
      },
      mid: { name: 'mid', severity: 'high', via: ['dep'] },
      app: { name: 'app', severity: 'high', via: ['mid'] },
    },
    [
      multiAdvAllowlist[0],
      { package: 'dep', advisory: 'GHSA-4444-5555-6666', affectedChains: ['dep', 'mid', 'app'], reviewBy: '2027-03-01' },
    ],
    '2026-12-20',
  );
  check(
    'SEC-06 allowlist matches exact advisories/chains, rejects new CVEs/expired/missing via, and enforces per-advisory affectedChains across multi-advisory transitive deps',
    onlyAllowlisted.unhandled.length === 0 &&
      onlyAllowlisted.covered.length === 3 &&
      newViteCve.unhandled.length === 1 &&
      newViteCve.unhandled[0].name === 'vite' &&
      newViteCve.unhandled[0].reasons.some((r) => r.includes('GHSA-9999-AAAA-BBBB')) &&
      expiredAllowlist.unhandled.length === 1 &&
      noViaVuln.unhandled.length === 1 &&
      multiAdvBypassBlocked.covered.map((v) => v.name).sort().join(',') === 'dep,mid' &&
      multiAdvBypassBlocked.unhandled.length === 1 &&
      multiAdvBypassBlocked.unhandled[0].name === 'app' &&
      multiAdvBypassBlocked.unhandled[0].reasons.some((r) => r.includes('GHSA-4444-5555-6666')) &&
      multiAdvBothCovered.unhandled.length === 0 &&
      multiAdvBothCovered.covered.length === 3,
    JSON.stringify({
      onlyAllowlisted: onlyAllowlisted.unhandled,
      newViteCve: newViteCve.unhandled,
      expired: expiredAllowlist.unhandled.length,
      multiAdvBypassBlocked: multiAdvBypassBlocked.unhandled,
    }),
  );

  const syntheticLeak = ['sk', 'live', 'ABCDEFGHIJKLMNOPQRSTUVWXYZ123456'].join('-');
  const leakHits = scanTextForSecrets(`const k = "${syntheticLeak}";\n`, { scope: 'workspace', file: 'demo.js' });
  check(
    'SEC-05 secret scanner pinpoints scope/rule/file/line and redacts the secret value',
    leakHits.length === 1 &&
      leakHits[0].scope === 'workspace' &&
      leakHits[0].file === 'demo.js' &&
      leakHits[0].line === 1 &&
      !leakHits[0].redacted.includes('ABCDEFGHIJKLMNOPQRSTUVWXYZ') &&
      redactSecret(syntheticLeak) === 'sk-***[REDACTED]',
    JSON.stringify(leakHits),
  );

  const parsedAudit = parseAuditArgs(['--cli', 'codex', '--cli', 'claude,pi', '--type=dsh', '--offline']);
  check(
    'audit-upstream parseAuditArgs accumulates repeated --cli/--type flags instead of overwriting',
    parsedAudit.online === false && JSON.stringify(parsedAudit.types) === JSON.stringify(['codex', 'claude', 'pi', 'dsh']),
    JSON.stringify(parsedAudit),
  );
} finally {
  rmSync(wsRoot, { recursive: true, force: true });
  rmSync(fakeDist, { recursive: true, force: true });
}

console.log(failed ? '\n=> ✗ BACKEND BROKEN' : '\n=> ✓ BACKEND OK');
process.exit(failed ? 1 : 0);
