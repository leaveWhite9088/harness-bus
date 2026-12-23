import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { killProcessTree } from '../shared/index.mjs';
import { mockCore } from './omicos-mock.mjs';

const adapter = fileURLToPath(new URL('../omicos/acp-adapter.mjs', import.meta.url));
const create = '/api/conversations/', stream = '/api/agent/chat/stream', cancel = '/api/agent/chat/cancel';

function scenario(name, run) {
  test(`omicos: ${name}`, { timeout: 12_000 }, async (t) => {
    const core = await mockCore(t);
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'hbus-omicos-')));
    const cwd = mkdtempSync(join(root, 'workspace-'));
    const children = [];
    t.after(async () => {
      for (const { child, closed } of children) {
        if (child.exitCode === null && child.signalCode === null) killProcessTree(child);
        await closed;
      }
      rmSync(root, { recursive: true, force: true, maxRetries: 3 });
    });
    function start() {
      const child = spawn(process.execPath, [adapter], {
        cwd: root, windowsHide: true,
        env: {
          HOME: root, USERPROFILE: root, AGENTD_DATA_DIR: join(root, 'data'), OMICOS_KERNEL_PYTHON: process.env.OMICOS_KERNEL_PYTHON,
          HBUS_OMICOS_URL: core.url, HBUS_OMICOS_PROCESS_ID: 'local-test',
        },
      });
      children.push({ child, closed: once(child, 'close') });
      const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
      const activity = Promise.withResolvers();
      let stderr = '', id = 0;
      child.stderr.on('data', (chunk) => { stderr += chunk; });
      const send = (msg) => child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...msg })}\n`);
      async function rpc(method, params) {
        send({ id: ++id, method, params });
        let text = '';
        for (;;) {
          const line = await lines.next();
          assert.ok(!line.done, stderr || `adapter exited during ${method}`);
          const msg = JSON.parse(line.value);
          assert.equal(msg.jsonrpc, '2.0');
          if (msg.method === 'session/update') {
            assert.equal(msg.params.sessionId, params.sessionId);
            const { sessionUpdate, content } = msg.params.update;
            if (sessionUpdate === 'session_info_update') {
              assert.equal(msg.params.update._meta?.hbus?.modelProgress, true);
              assert.equal(content, undefined);
              activity.resolve(params.sessionId);
            }
            if (sessionUpdate === 'agent_message_chunk') {
              assert.equal(content.type, 'text');
              text += content.text;
            }
            continue;
          }
          assert.equal(msg.id, id);
          if (msg.error) assert.ok(Number.isInteger(msg.error.code));
          return { ...msg.result, error: msg.error, text };
        }
      }
      return {
        active: activity.promise,
        initialize: () => rpc('initialize', { protocolVersion: 1, clientCapabilities: {} }),
        async newSession() {
          const init = await this.initialize();
          assert.equal(init.protocolVersion, 1, init.error?.message);
          const reply = await rpc('session/new', { cwd, mcpServers: [] });
          assert.match(reply.sessionId, /^hbus_[a-f0-9-]{32,36}$/, reply.error?.message);
          return reply.sessionId;
        },
        resume: (sessionId) => rpc('session/resume', { sessionId, cwd }),
        prompt: (sessionId, text) => rpc('session/prompt', { sessionId, prompt: [{ type: 'text', text }] }),
        cancel: (sessionId) => send({ method: 'session/cancel', params: { sessionId } }),
      };
    }
    await run({ core, cwd, start });
  });
}

function answer(reply, expected) {
  assert.equal(reply.stopReason, 'end_turn', reply.error?.message);
  assert.equal(reply.text, `answer: ${expected}`);
}

scenario('new is read-only until prompt; history supplies only the main answer', async ({ core, cwd, start }) => {
  const client = start();
  const sid = await client.newSession();
  assert.deepEqual(core.calls.map((c) => c.path), ['/health', '/api/process/info']);
  assert.equal(core.posts.length, 0);
  answer(await client.prompt(sid, '首轮'), '首轮');
  assert.deepEqual(core.posts.map((p) => p.path), [create, stream]);
  const [created, chat] = core.posts;
  assert.equal(created.body.session_id, sid);
  assert.deepEqual(created.body.runtime_location, { folder: cwd, locality: 'local' });
  assert.equal(chat.headers['x-agent-session-id'], sid);
  assert.ok(chat.headers['x-omicos-request-id']);
  assert.equal(chat.body.message, '首轮');
  const { config } = chat.body;
  assert.equal(config.workspace, cwd);
  assert.equal(config.permission_mode, 'read_only');
  assert.equal(config.memory_disabled, true);
  assert.equal(config.enable_review, false);
  assert.equal(config.model, undefined);
  assert.equal(config.provider, undefined);
  assert.notEqual(config.allow_shell, true);
  assert.notEqual(config.allow_file_write, true);
  assert.ok(core.calls.some((c) => c.path === `/api/agent/session/${sid}/history`));
  for (const call of core.calls) assert.equal(call.headers['x-omicos-runtime'], 'local', call.path);
});

scenario('fresh adapter resumes only the requested conversation without creating another', async ({ core, start }) => {
  const a = start(), b = start();
  const first = await a.newSession(), second = await b.newSession();
  assert.notEqual(first, second);
  answer(await a.prompt(first, 'A'), 'A');
  answer(await b.prompt(second, 'B'), 'B');
  const resumed = start();
  await resumed.initialize();
  const resume = await resumed.resume(first);
  assert.equal(resume.error, undefined);
  assert.equal(resume.text, '');
  assert.equal(core.posts.length, 4);
  answer(await resumed.prompt(first, 'A2'), 'A2');
  assert.deepEqual(core.posts.map((p) => p.path), [create, stream, create, stream, stream]);
  assert.deepEqual(core.posts.filter((p) => p.path === stream).map((p) => p.headers['x-agent-session-id']), [first, second, first]);
});

scenario('wrong process identity fails initialization before any write', async ({ core, start }) => {
  core.processId = 'different-instance';
  assert.ok((await start().initialize()).error);
  assert.equal(core.posts.length, 0);
});

scenario('instance replacement after initialization blocks the first write', async ({ core, start }) => {
  const client = start();
  const sid = await client.newSession();
  core.processId = 'replacement';
  assert.ok((await client.prompt(sid, 'wrong instance')).error);
  assert.equal(core.posts.length, 0);
});

scenario('no main answer never falls back to a prior turn or a child', async ({ core, start }) => {
  const client = start();
  const sid = await client.newSession();
  answer(await client.prompt(sid, 'prior'), 'prior');
  core.mode = 'child-only';
  const reply = await client.prompt(sid, 'no main');
  assert.ok(reply.error);
  assert.equal(reply.text, '');
  assert.deepEqual(core.posts.map((p) => p.path), [create, stream, stream]);
});

scenario('wrong workspace returned by create blocks the chat', async ({ core, cwd, start }) => {
  core.workspace = { folder: join(cwd, 'other'), locality: 'local' };
  const client = start();
  assert.ok((await client.prompt(await client.newSession(), 'wrong binding')).error);
  assert.deepEqual(core.posts.map((p) => p.path), [create]);
});

for (const problem of ['workspace', 'active turn']) {
  scenario(`resume rejects a conflicting ${problem}`, async ({ core, cwd, start }) => {
    const original = start();
    const sid = await original.newSession();
    answer(await original.prompt(sid, 'original'), 'original');
    const session = core.sessions.get(sid);
    if (problem === 'workspace') session.workspace.folder = join(cwd, 'other');
    else session.runtime.active_turn_id = 'other-turn';
    const resumed = start();
    await resumed.initialize();
    assert.ok((await resumed.resume(sid)).error);
    assert.deepEqual(core.posts.map((p) => p.path), [create, stream]);
  });
}

for (const stale of [false, true]) {
  scenario(stale ? 'cancel never stops a successor turn' : 'cancel stops only the owned turn', async ({ core, start }) => {
    core.mode = 'hold';
    const client = start();
    const sid = await client.newSession();
    const pending = client.prompt(sid, 'running');
    assert.equal(await Promise.race([client.active, pending]), sid);
    if (stale) {
      const { runtime } = core.sessions.get(sid);
      runtime.active_turn_id = 'other-turn';
      runtime.latest_turn = { ...runtime.latest_turn, turn_id: 'other-turn', stream_id: 'other-stream', request_id: 'other-request' };
    }
    client.cancel(sid);
    const reply = await pending;
    if (stale) assert.ok(reply.error, 'a superseded turn must not be reported as cancelled');
    else assert.equal(reply.stopReason, 'cancelled', reply.error?.message);
    assert.deepEqual(core.posts.map((p) => p.path), stale ? [create, stream] : [create, stream, cancel]);
    if (!stale) {
      const stop = core.posts.at(-1);
      assert.equal(stop.body?.session_id ?? stop.headers['x-agent-session-id'], sid);
    }
  });
}

scenario('an unexpected tool approval stops the turn without granting permission', async ({ core, start }) => {
  core.mode = 'approval';
  const client = start();
  const reply = await client.prompt(await client.newSession(), 'read only');
  assert.match(reply.error?.message, /只读/);
  assert.equal(reply.text, '');
  assert.deepEqual(core.posts.map((p) => p.path), [create, stream, cancel]);
});

scenario('a stopped turn is not a successful answer', async ({ core, start }) => {
  core.terminalReason = 'continuation_cap';
  const client = start();
  const reply = await client.prompt(await client.newSession(), 'stopped');
  assert.match(reply.error?.message, /continuation_cap/);
  assert.equal(reply.text, '');
  assert.deepEqual(core.posts.map((p) => p.path), [create, stream]);
});

for (const mode of ['busy', 'eof']) {
  scenario(`${mode === 'busy' ? '409' : 'SSE EOF'} never resubmits a prompt`, async ({ core, start }) => {
    core.mode = mode;
    const client = start();
    const sid = await client.newSession();
    const reply = await client.prompt(sid, 'once');
    assert.deepEqual(core.posts.map((p) => p.path), [create, stream]);
    if (mode === 'busy') {
      assert.ok(reply.error);
      assert.equal(reply.text, '');
    } else {
      answer(reply, 'once');
      const attach = core.calls.find((c) => c.method === 'GET' && c.path === `/api/agent/session/${sid}/stream`);
      const turn = core.sessions.get(sid).runtime.latest_turn;
      assert.equal(attach.query.get('stream_id'), turn.stream_id);
      assert.equal(attach.query.get('since_seq'), String(turn.next_seq - 1));
      assert.equal(attach.headers['x-omicos-request-id'], turn.request_id);
    }
  });
}
