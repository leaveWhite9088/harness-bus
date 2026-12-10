import '../lib/isolate.mjs';
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const { WORKSPACES_DIR } = await import('../../core/base/index.mjs');
const { AGENTS } = await import('../../core/env/index.mjs');
const { probeModels, probeEffort } = await import('../../core/pool/index.mjs');
const { systemOps } = await import('../../daemon/ops/system.mjs');
const { rejectsMatch, sleep, withTmp } = await import('../lib/helpers.mjs');
const { check } = await import('../lib/scheduler.mjs');

console.log('\n=== probe cache ===\n');

const mkModels = (...vals) => ({
  id: 'model',
  currentValue: vals[0] ?? null,
  options: vals.map((v) => ({ value: v, name: v })),
});
const mkEffort = (cur, ...vals) => ({
  id: 'reasoning_effort',
  currentValue: cur,
  options: vals.map((v) => ({ value: v, name: v })),
});

await withTmp('agentd-probe-cache-', async (dir) => {
  const stateFile = join(dir, 'state.json');
  const countFile = join(dir, 'spawns.json');
  writeFileSync(countFile, JSON.stringify({ spawns: 0 }));
  const setFakeState = (state) => writeFileSync(stateFile, JSON.stringify(state));
  const spawnCount = () => JSON.parse(readFileSync(countFile, 'utf8')).spawns;

  const fakeScript = join(dir, 'fake-acp.mjs');
  writeFileSync(
    fakeScript,
    `import { readFileSync, writeFileSync } from 'node:fs';
const countPath = ${JSON.stringify(countFile)};
const statePath = ${JSON.stringify(stateFile)};
const c = JSON.parse(readFileSync(countPath, 'utf8')); c.spawns += 1; writeFileSync(countPath, JSON.stringify(c));
const reply = (id, result) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\\n');
let buf = '';
process.stdin.on('data', (chunk) => {
  buf += String(chunk);
  let i;
  while ((i = buf.indexOf('\\n')) >= 0) {
    const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    const st = JSON.parse(readFileSync(statePath, 'utf8'));
    if (msg.method === 'initialize') reply(msg.id, { agentInfo: { name: 'fake-agy' }, agentCapabilities: {} });
    else if (msg.method === 'session/new') reply(msg.id, { sessionId: 'S-probe', configOptions: st.configOptions ?? [] });
    else if (msg.method === 'session/set_config_option') reply(msg.id, { configOptions: st.afterSetConfig ?? st.configOptions ?? [] });
  }
});`,
  );

  const origLaunch = AGENTS.agy.launch;
  AGENTS.agy.launch = () => ({ cmd: process.execPath, args: [fakeScript], env: {}, missing: [] });

  try {
    setFakeState({ configOptions: [{ id: 'model', currentValue: 'gemini-4-neon', options: [] }] });
    const empty1 = await probeModels('agy');
    check('first probe returns the empty model list as-is', empty1.models.length === 0 && empty1.current === 'gemini-4-neon');
    check('first probe spawned once', spawnCount() === 1, `${spawnCount()}`);

    setFakeState({ configOptions: [mkModels('gemini-4-neon', 'gemini-3.1-pro', 'claude-sonnet-4.6'), mkEffort('high', 'low', 'medium', 'high', 'max')] });
    const recovered = await probeModels('agy');
    check('second probe without refresh re-runs and recovers all models', recovered.models.length === 3 && recovered.effort?.options?.length === 4, JSON.stringify(recovered));
    check('second probe spawned a second time', spawnCount() === 2, `${spawnCount()}`);

    const cached = await probeModels('agy');
    check('subsequent call hits cache without spawning', cached.models.length === 3 && spawnCount() === 2, `${spawnCount()}`);

    setFakeState({ configOptions: [mkModels('gemini-4-neon', 'gemini-3.1-pro', 'claude-sonnet-4.6', 'gpt-5.4')] });
    const refreshed = await probeModels('agy', { refresh: true });
    check('refresh=true bypasses cache and picks up newly added model', refreshed.models.length === 4 && spawnCount() === 3, `${spawnCount()}`);

    setFakeState({ configOptions: [{ id: 'model', currentValue: null, options: [] }] });
    const emptyRefresh = await probeModels('agy', { refresh: true });
    check('transient empty refresh returns empty without poisoning prior non-empty cache', emptyRefresh.models.length === 0 && spawnCount() === 4);
    const stillGood = await probeModels('agy');
    check('cache still holds the last valid non-empty model list', stillGood.models.length === 4 && spawnCount() === 4);

    const oneModel = [mkModels('gemini-4-neon')];
    setFakeState({ configOptions: oneModel, afterSetConfig: oneModel });
    const emptyEffort = await probeEffort('agy', 'gemini-4-neon');
    check('empty effort result returns null', emptyEffort === null && spawnCount() === 5, `${spawnCount()}`);

    setFakeState({ configOptions: oneModel, afterSetConfig: [...oneModel, mkEffort('medium', 'low', 'medium', 'high')] });
    const recoveredEffort = await probeEffort('agy', 'gemini-4-neon');
    check('next probeEffort without refresh recovers effort levels', recoveredEffort?.options?.length === 3 && spawnCount() === 6, `${spawnCount()}`);
    check('valid effort levels are cached on subsequent calls', (await probeEffort('agy', 'gemini-4-neon'))?.options?.length === 3 && spawnCount() === 6, `${spawnCount()}`);
    check('probeEffort refresh=true bypasses effort cache', (await probeEffort('agy', 'gemini-4-neon', { refresh: true }))?.options?.length === 3 && spawnCount() === 7, `${spawnCount()}`);

    // H4 & H4b: failed ephemeral probe creates zero workspaces/probe-* dirs and emits zero unhandledRejections
    const unhandled = [];
    const onUnhandled = (e) => unhandled.push(e);
    process.on('unhandledRejection', onUnhandled);
    AGENTS.agy.launch = () => ({ cmd: process.execPath, args: ['-e', 'process.exit(1)'], env: {}, missing: [] });
    try {
      await probeModels('agy', { refresh: true }).catch(() => {});
      await sleep(30);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
    const probeDirs = existsSync(WORKSPACES_DIR) ? readdirSync(WORKSPACES_DIR).filter((d) => d.startsWith('probe-')) : [];
    check('H4: ephemeral probes create zero data/workspaces/probe-* directories', probeDirs.length === 0, probeDirs.join(','));
    check('H4b: failed probeModels emits zero unhandledRejection events', unhandled.length === 0, String(unhandled.length));

    // H5: cli.effort passes model & provider cleanly (validates unknown provider)
    const sys = systemOps({ protocol: 3, startedAt: 'now', idleInstanceMs: 1000, shutdown: async () => {} });
    check(
      'H5: cli.effort forwards provider and model args accurately to probeEffort',
      await rejectsMatch(() => sys['cli.effort']({ type: 'codex', model: 'gpt-5', provider: { id: 'no-such-prov-xyz', model: 'm1' }, refresh: true }), /unknown provider/),
    );
  } finally {
    AGENTS.agy.launch = origLaunch;
  }
});

console.log(process.exitCode ? '\n=> ✗ PROBE CACHE BROKEN' : '\n=> ✓ PROBE CACHE OK');
process.exitCode = process.exitCode ?? 0;
