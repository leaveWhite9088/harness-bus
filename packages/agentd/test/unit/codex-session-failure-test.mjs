import '../lib/isolate.mjs';
import { buildInstance } from '../../core/pool/index.mjs';
import { appendReceipt } from '../../core/records/index.mjs';
import { writeFakeAcp } from '../lib/fake-acp.mjs';
import { settle, withTmp } from '../lib/helpers.mjs';
import { check } from '../lib/scheduler.mjs';

await withTmp('codex-failure-', async (dir) => {
  const script = writeFakeAcp(dir, {
    setup: `
      let negotiated = false;
      const meta = (severity, category) => ({ jetbrains: { air: { version: 1, sessionFailure: {
        severity, category, title: 'private-title', details: 'private-details', actions: []
      } } } });`,
    onMessage: `
      if (m.method === 'initialize') {
        const caps = m.params.clientCapabilities;
        const air = caps._meta?.jetbrains?.air;
        negotiated = air?.version === 1 && air.capabilities.includes('sessionFailure') && caps.fs.readTextFile === false;
      }`,
    onPrompt: `
      if (text === 'handshake') { say(negotiated ? 'typed' : 'plain'); endTurn(m.id); continue; }
      if (text === 'nudge') { endTurn(m.id); continue; }
      if (text === 'warning') {
        upd({ sessionUpdate: 'session_info_update', _meta: meta('warning', 'unknown') });
        say('unchanged');
      } else if (text !== 'empty') say('partial');
      send({ id: m.id, result: {
        stopReason: text === 'cancel' ? 'cancelled' : 'end_turn',
        _meta: meta(text === 'warning' ? 'warning' : 'error', 'service')
      } });`,
  });
  for (const type of ['codex', 'dsh']) {
    const client = buildInstance({ id: 'ws-typed~' + type, type, cwd: dir });
    client.spec.launch = () => ({ cmd: process.execPath, args: [script], env: {}, missing: [] });
    const run = (text) => client.startPrompt(text, { timeoutMs: 2000 }).done;
    try {
      check(type + ' negotiates only its own capabilities', (await run('handshake')).text === (type === 'codex' ? 'typed' : 'plain'));
      if (type !== 'codex') {
        check('unrelated drivers keep successful text', (await run('partial')).text === 'partial');
        continue;
      }
      for (const text of ['partial', 'empty', 'nudge']) {
        const result = await settle(run(text));
        const receipt = appendReceipt(client.name, result.e ?? result.r, text);
        check('terminal failure with ' + text + ' yields a failed receipt without raw metadata',
          !result.ok && result.e.source === 'cli' && receipt.status === 'failed' && receipt.stopReason === 'upstream_error' &&
          receipt.failureSource === 'cli' && receipt.health === 'error' && !JSON.stringify([result.e.message, receipt]).includes('private-'),
          JSON.stringify({ status: receipt.status, stop: receipt.stopReason, health: receipt.health }));
      }
      const warning = await run('warning');
      check('warnings preserve the final answer', warning.text === 'unchanged' && warning.metrics.outcome === 'done');
      check('cancellation takes precedence over failure metadata', (await run('cancel')).metrics.outcome === 'cancelled');
    } finally {
      await client.shutdown();
    }
  }
});
