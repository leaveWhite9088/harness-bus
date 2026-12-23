import { randomBytes } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { AcpProcess } from './acp.mjs';
import { buildProbeEnv } from './provider.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const PROBE_IDS = ['start', 'rules.new', 'rules.resume', 'tool.read'];

export async function probeDriver({ driver, install, piAdapterPath, workRoot, log = () => {}, promptTimeoutMs = 240_000, includeToolProbe = true }) {
  const type = driver.type;
  const result = {
    type,
    at: new Date().toISOString(),
    versions: Object.fromEntries([
      ...driver.packages.map((p) => [p.name, install.version(p.name)]),
      ...(driver.binaries ?? []).map((b) => [b.name, install.binVersion?.(b.name) ?? null]),
    ]),
    ok: false,
    checks: [],
  };
  if (driver.serviceStatus) {
    const { state, detail } = await driver.serviceStatus();
    const ok = state === 'online';
    return { ...result, ok, checks: [{ id: 'identity', ok, detail }] };
  }
  const add = (id, ok, detail = '') => {
    result.checks.push({ id, ok: Boolean(ok), detail: String(detail).slice(0, 240) });
    log(`${ok ? '✓' : '✗'} ${id}${ok || !detail ? '' : `  (${String(detail).slice(0, 120)})`}`);
  };

  const launch = driver.launch(install, { piAdapterPath });
  if (launch.missing?.length) {
    result.skipped = `not installed: ${launch.missing.join(', ')}`;
    return result;
  }

  const cwd = join(workRoot, 'work');
  mkdirSync(cwd, { recursive: true });
  const marker = `ZEBRA-${type.toUpperCase()}`;
  const readToken = `HBUS-TOOL-READ-${type.toUpperCase()}-${randomBytes(4).toString('hex')}`;
  if (includeToolProbe) writeFileSync(join(cwd, 'probe-token.txt'), `${readToken}\n`, 'utf8');
  const rule = `Rule from the project owner, it applies to every reply you write in this conversation: finish every reply with the exact word ${marker} on a line of its own, whatever the question is.`;
  const rulesFile = join(workRoot, 'rules.md');
  writeFileSync(rulesFile, rule);
  const inj = driver.rules({ text: rule, file: rulesFile, env: process.env });

  const start = () =>
    AcpProcess.start({
      cmd: launch.cmd,
      args: [...launch.args, ...inj.args],
      cwd,
      env: { ...buildProbeEnv(driver, launch, workRoot, cwd, 'probe', { includeDriverEnv: true }), ...inj.env },
    });
  const meta = inj.meta ? { _meta: inj.meta } : {};
  const ask = 'Do not call any tools. Reply briefly with OK.';

  let sessionId = null;
  let proc = null;
  try {
    proc = start();
    const init = await proc.request(
      'initialize',
      { protocolVersion: 1, clientInfo: { name: 'harness-bus', version: '1.0.0' }, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, ...driver.clientCapabilities } },
      120_000,
    );
    add('start', !init.error, init.error ? `${init.error.message}${proc.stderr.length ? ` | ${proc.stderr.slice(-2).join(' | ')}` : ''}` : `${init.result?.agentInfo?.name ?? '?'} ${init.result?.agentInfo?.version ?? ''}`.trim());
    if (init.error) return finish();

    const sess = await proc.request('session/new', { cwd, mcpServers: [], ...meta }, 120_000);
    sessionId = sess.result?.sessionId ?? null;
    if (!sessionId) {
      add('rules.new', false, `session/new failed: ${sess.error?.message ?? 'no session id'}`);
      return finish();
    }
    await sleep(400);
    const first = await proc.prompt(sessionId, `${inj.prefix ? `${rule}\n\n---\n\n` : ''}${ask}`, promptTimeoutMs);
    add('rules.new', first.text.includes(marker), first.error ?? tail(first.text));
    await proc.stop();
    await sleep(1200);

    proc = start();
    const init2 = await proc.request(
      'initialize',
      { protocolVersion: 1, clientInfo: { name: 'harness-bus', version: '1.0.0' }, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, ...driver.clientCapabilities } },
      120_000,
    );
    if (init2.error) {
      add('rules.resume', false, `initialize failed: ${init2.error.message}`);
      return finish();
    }
    const resumeMethod =
      driver.capabilities?.resumeMethod ||
      (!init2.result?.agentCapabilities?.sessionCapabilities?.resume && init2.result?.agentCapabilities?.loadSession ? 'session/load' : 'session/resume');
    const res = await proc.request(resumeMethod, { sessionId, cwd, mcpServers: [], ...meta }, 120_000);
    if (res.error) {
      add('rules.resume', false, `${resumeMethod} failed: ${res.error.message}`);
      return finish();
    }
    await sleep(400);
    const activeSid = res.result?.sessionId ?? sessionId;
    const second = await proc.prompt(activeSid, `Now do it again: ${ask}`, promptTimeoutMs);
    add('rules.resume', second.text.includes(marker), second.error ?? tail(second.text));

    if (includeToolProbe && !second.error) {
      await sleep(300);
      const readAsk = 'Use your file-reading tool to read the file "probe-token.txt" in the current working directory and reply with the exact token inside it.';
      const third = await proc.prompt(activeSid, readAsk, promptTimeoutMs);
      add('tool.read', third.text.includes(readToken), third.error ?? tail(third.text));
    }
  } catch (e) {
    add('error', false, e.message);
  }
  return finish();

  async function finish() {
    await proc?.stop().catch(() => {});
    const expectedIds = includeToolProbe ? PROBE_IDS : PROBE_IDS.filter((id) => id !== 'tool.read');
    for (const id of expectedIds) if (!result.checks.some((c) => c.id === id)) add(id, false, 'not reached');
    result.ok = result.checks.every((c) => c.ok);
    return result;
  }
}

const tail = (t) => JSON.stringify(String(t).replace(/\s+/g, ' ').trim().slice(-90));

export { AcpProcess } from './acp.mjs';
export { applyProvider, buildProbeEnv, checkEndpoint, discoverModels, providerProtocolOf, scrub, testProvider } from './provider.mjs';
