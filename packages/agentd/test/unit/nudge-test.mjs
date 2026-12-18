import '../lib/isolate.mjs';
process.env.AGENTD_CANCEL_GRACE_MS = '300';
process.env.AGENTD_MAX_UPSTREAM_RETRIES = '3';
const { buildInstance } = await import('../../core/pool/index.mjs');
const { check } = await import('../lib/scheduler.mjs');
const { withTmp } = await import('../lib/helpers.mjs');
const { writeFakeAcp } = await import('../lib/fake-acp.mjs');

console.log('\n=== nudge: a turn that stops halfway ===\n');

await withTmp('agentd-nudge-', async (dir) => {
  const script = writeFakeAcp(dir, {
    setup: `
let current = '', busyOnce = false, dropCount = 0, wedgedForeverInThisProc = false, silentStallId = null;
const tool = () => { const tid = 't' + Math.random(); upd({ sessionUpdate: 'tool_call', toolCallId: tid, title: 'bash', status: 'in_progress' }); upd({ sessionUpdate: 'tool_call_update', toolCallId: tid, status: 'completed' }); };`,
    onCancel: `if (silentStallId != null) { const cid = silentStallId; silentStallId = null; endTurn(cid, 'cancelled'); }`,
    onPrompt: `
      const isNudge = text.includes('系统提示');
      if (!isNudge) current = text;
      if (isNudge && process.env.RECOVER_LABEL) say(process.env.RECOVER_LABEL);
      else if (current.startsWith('halfway')) { if (isNudge) say('finished it'); else tool(); }
      else if (current.startsWith('busy-nudge')) {
        if (isNudge && !busyOnce) { busyOnce = true; send({ id: m.id, error: { code: -32000, message: 'session already in flight' } }); continue; }
        if (isNudge) say('finished after lock settled'); else tool();
      } else if (current.startsWith('wedged-lock')) {
        if (!wedgedForeverInThisProc && process.env.WEDGED_ONCE !== 'done') wedgedForeverInThisProc = true;
        if (wedgedForeverInThisProc) { send({ id: m.id, error: { code: -32000, message: 'another turn is still in progress' } }); continue; }
        say('healed by restarting process on S1');
      } else if (current.startsWith('upstream-stall')) {
        if (process.env.RECOVER_AFTER_RESTART !== 'done') {
          tool();
          for (let i = 1; i <= 3; i += 1) upd({ sessionUpdate: 'session_info_update', _meta: { error: { message: 'Reconnecting... ' + i + '/5 — tls handshake eof', willRetry: true } } });
          continue;
        }
        say('healed-after-upstream-stall');
      } else if (current.startsWith('silent-mid-turn')) {
        if (process.env.RECOVER_AFTER_RESTART !== 'done') { tool(); silentStallId = m.id; continue; }
        say('healed-after-silent-stall');
      } else if (current.startsWith('tls-eof')) {
        if (dropCount === 0) { dropCount += 1; send({ id: m.id, error: { code: -32000, message: 'stream disconnected before completion: tls handshake eof' } }); continue; }
        say('tls-recovered=' + text);
      } else if (current.startsWith('net-drop-zero')) {
        if (dropCount === 0) { dropCount += 1; send({ id: m.id, error: { code: -32000, message: 'model call failed: connection reset by peer' } }); continue; }
        say('resent=' + text);
      } else if (current.startsWith('net-drop')) {
        if (dropCount < 2) { dropCount += 1; tool(); send({ id: m.id, error: { code: -32000, message: 'model call failed: connection reset by peer' } }); continue; }
        say('recovered after 2 net drops');
      } else if (current.startsWith('astext')) { if (isNudge) { tool(); say('done for real'); } else say('<｜DSML｜ invoke name="bash">'); }
      else if (current.startsWith('trunc-recover')) {
        if (isNudge) { say('compressed:' + (text.includes('输出上限') && text.includes('压缩思考') ? 'targeted' : 'generic')); }
        else { think('very long reasoning...'); send({ id: m.id, result: { stopReason: 'max_tokens', _meta: { outputTokens: 16384, reasoningTokens: 16000, thinkingOnly: true } } }); continue; }
      } else if (current.startsWith('trunc-exhaust')) {
        think('still thinking past cap...');
        send({ id: m.id, result: { stopReason: 'max_tokens', _meta: { outputTokens: 16384, reasoningTokens: 16384, thinkingOnly: true } } });
        continue;
      } else if (current.startsWith('trunc-partial')) {
        say('partial reply cut off');
        send({ id: m.id, result: { stopReason: 'length', _meta: { outputTokens: 32768 } } });
        continue;
      }
      else if (current.startsWith('never') || current.startsWith('/')) tool();
      else say('all good');
      endTurn(m.id);`,
  });

  let launches = 0;
  let recoverLabel = '';
  const a = buildInstance({ id: 'nudge-test', type: 'dsh', cwd: dir });
  a.spec.launch = () => {
    const n = launches++;
    return {
      cmd: process.execPath,
      args: [script],
      env: { WEDGED_ONCE: n >= 1 ? 'done' : '', RECOVER_AFTER_RESTART: n >= 1 ? 'done' : '', RECOVER_LABEL: n >= 1 ? recoverLabel : '' },
      missing: [],
    };
  };
  const run = (text, timeoutMs = 30_000) => a.startPrompt(text, { timeoutMs }).done.then((r) => r, (e) => e);
  const restart = async (label = '') => { launches = 0; recoverLabel = label; await a.shutdown(); await a.ensureReady(); };

  const halfway = await run('halfway');
  check('a turn that ended on a tool result is asked to go on, and the answer that follows is the run’s', !(halfway instanceof Error) && /finished it/.test(halfway.text), halfway.text ?? halfway.message);
  check('it says it was asked, and that it went on', halfway.metrics.attention.some((x) => x.code === 'auto_continued'), JSON.stringify(halfway.metrics.attention));

  const astext = await run('astext');
  check('a tool call written as text is asked for again', !(astext instanceof Error) && /done for real/.test(astext.text), astext.text ?? astext.message);

  const never = await run('never');
  check('a turn that never answers is asked twice and then called unfinished', !(never instanceof Error) && never.metrics.attention.some((x) => x.code === 'ended_without_result' && /2 time/.test(x.text)), JSON.stringify(never.metrics?.attention));

  const truncRecover = await run('trunc-recover');
  check(
    'a thinking-only turn truncated by max_tokens receives the targeted max_tokens nudge and records auto_continued with truncation details',
    !(truncRecover instanceof Error) &&
      truncRecover.text === 'compressed:targeted' &&
      truncRecover.stopReason === 'end_turn' &&
      truncRecover.metrics.attention.some((x) => x.code === 'auto_continued' && /16384/.test(x.text) && /max output token limit/i.test(x.text)) &&
      !truncRecover.metrics.attention.some((x) => x.code === 'max_tokens_truncated'),
    JSON.stringify({ text: truncRecover?.text, stopReason: truncRecover?.stopReason, attention: truncRecover?.metrics?.attention }),
  );

  const truncExhaust = await run('trunc-exhaust');
  check(
    'repeated max_tokens truncation exhausts nudges and emits max_tokens_truncated (with --max-outputs guidance) instead of generic ended_without_result',
    !(truncExhaust instanceof Error) &&
      truncExhaust.stopReason === 'max_tokens' &&
      truncExhaust.metrics.stopReason === 'max_tokens' &&
      truncExhaust.metrics.attention.some((x) => x.code === 'max_tokens_truncated' && x.severity === 'warn' && /16384/.test(x.text) && /2/.test(x.text) && x.text.includes('--max-outputs')) &&
      !truncExhaust.metrics.attention.some((x) => x.code === 'ended_without_result'),
    JSON.stringify({ stopReason: truncExhaust?.stopReason, attention: truncExhaust?.metrics?.attention }),
  );

  const truncPartial = await run('trunc-partial');
  check(
    'a partial visible reply ending with stopReason="length" normalizes to "max_tokens" and emits max_tokens_truncated without nudging',
    !(truncPartial instanceof Error) &&
      truncPartial.text === 'partial reply cut off' &&
      truncPartial.stopReason === 'max_tokens' &&
      truncPartial.metrics.stopReason === 'max_tokens' &&
      truncPartial.metrics.attention.some((x) => x.code === 'max_tokens_truncated' && /32768/.test(x.text) && x.text.includes('--max-outputs')) &&
      !truncPartial.metrics.attention.some((x) => x.code === 'auto_continued'),
    JSON.stringify({ text: truncPartial?.text, stopReason: truncPartial?.stopReason, attention: truncPartial?.metrics?.attention }),
  );

  const fine = await run('fine');
  check('a turn that ends with a message is left alone', !(fine instanceof Error) && fine.text === 'all good' && !fine.metrics.attention.some((x) => /auto_continued|ended_without/.test(x.code)));

  const cmd = await run('/compact');
  check('a command is not asked to go on', !(cmd instanceof Error) && !cmd.metrics.attention.some((x) => /auto_continued|ended_without/.test(x.code)), JSON.stringify(cmd.metrics?.attention));

  const busyRes = await run('busy-nudge', 1200);
  check('a nudge rejected once as "already in flight" backs off and succeeds', !(busyRes instanceof Error) && /finished after lock settled/.test(busyRes.text), busyRes.text ?? busyRes.message);

  const netRes = await run('net-drop', 1200);
  check('two consecutive transient upstream resets auto-continue with backoff and preserve the run', !(netRes instanceof Error) && /recovered after 2 net drops/.test(netRes.text), netRes.text ?? netRes.message);

  await restart();
  const netZeroRes = await run('net-drop-zero-original-payload', 1200);
  check('zero-output first-turn transient network drop resends the original prompt rather than generic NET_CONTINUE', !(netZeroRes instanceof Error) && /resent=net-drop-zero-original-payload/.test(netZeroRes.text), netZeroRes.text ?? netZeroRes.message);

  await restart();
  const tlsEofRes = await run('tls-eof-payload', 1200);
  check('transient tls handshake eof / stream disconnected before completion auto-retries cleanly', !(tlsEofRes instanceof Error) && /tls-recovered=tls-eof-payload/.test(tlsEofRes.text), tlsEofRes.text ?? tlsEofRes.message);

  await restart();
  const wedgedRes = await run('wedged-lock', 600);
  check('a permanently wedged session lock restarts the CLI process and reattaches session S1 cleanly', !(wedgedRes instanceof Error) && /healed by restarting process on S1/.test(wedgedRes.text) && wedgedRes.sessionId === 'S1', wedgedRes.text ?? wedgedRes.message);

  await restart('healed-after-upstream-stall');
  const tStall = Date.now();
  const upstreamStallRes = await run('upstream-stall', 30_000);
  const stallTook = Date.now() - tStall;
  check(
    'repeated upstream reconnect warnings trigger early circuit break, restart on same session S1 without marking unstable, and self-heal',
    !(upstreamStallRes instanceof Error) && /healed-after-upstream-stall/.test(upstreamStallRes.text) && upstreamStallRes.sessionId === 'S1' && stallTook < 10_000 && !a.unstable && upstreamStallRes.metrics?.health !== 'error',
    JSON.stringify({ err: upstreamStallRes?.message, text: upstreamStallRes?.text, stallTook, unstable: a.unstable, health: upstreamStallRes?.metrics?.health }),
  );

  await restart('healed-after-silent-stall');
  const silentMidRes = await run('silent-mid-turn', 700);
  check(
    'mid-turn silent stall (after real progress) restarts on same session S1 once and auto-continues cleanly',
    !(silentMidRes instanceof Error) && launches === 2 && /healed-after-silent-stall/.test(silentMidRes.text) && silentMidRes.sessionId === 'S1' && silentMidRes.metrics?.health !== 'error',
    JSON.stringify({ err: silentMidRes?.message, text: silentMidRes?.text, health: silentMidRes?.metrics?.health }),
  );

  await a.shutdown();
});

await withTmp('agentd-reconnect-', async (dir) => {
  for (const warnings of [3, 1]) {
    const script = writeFakeAcp(dir, {
      setup: 'let pending;',
      onPrompt: `
        pending = m.id;
        say('partial');
        for (let i = 1; i <= ${warnings}; i += 1) {
          upd({ sessionUpdate: 'session_info_update', _meta: { codex: { error: { message: 'Reconnecting... ' + i + '/5', willRetry: true } } } });
        }`,
      onCancel: "endTurn(pending, 'cancelled');",
    });
    const client = buildInstance({ id: 'reconnect-' + warnings, type: 'codex', cwd: dir });
    client.spec.launch = () => ({ cmd: process.execPath, args: [script], env: {}, missing: [] });
    try {
      const err = await client.startPrompt('reconnect', { timeoutMs: 500 }).done.catch((e) => e);
      check(
        `after ${warnings} reconnect warning(s) per prompt, exhausting both network retries never spends the silent stall retry`,
        err.kind === 'timeout' && Boolean(err.upstreamStall) === (warnings === 3) && client.spawnCount === 3,
        JSON.stringify({ launches: client.spawnCount, error: err.message }),
      );
    } finally {
      await client.shutdown();
    }
  }
});

console.log(process.exitCode ? '\n=> ✗ NUDGE BROKEN' : '\n=> ✓ NUDGE OK');
process.exit(process.exitCode ?? 0);
