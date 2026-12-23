import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { text } from 'node:stream/consumers';

const now = () => Date.now() / 1000;
const sse = { 'Content-Type': 'text/event-stream' };
const child = { execution_context_id: 'child', parent_tool_call_id: 'call-1' };

export async function mockCore(t) {
  const sessions = new Map();
  const core = {
    sessions, calls: [], processId: 'local-test',
    get posts() { return this.calls.filter((c) => c.method === 'POST'); },
  };
  const runtime_uid = `runtime_${randomUUID().replaceAll('-', '')}`;
  const server = createServer(async (req, res) => {
    const { pathname, searchParams } = new URL(req.url, core.url);
    const { method, headers } = req;
    const body = JSON.parse((await text(req)) || 'null');
    core.calls.push({ method, path: pathname, query: searchParams, headers, body });
    const json = (value, status = 200) => res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(value));
    const route = `${method} ${pathname}`;
    if (route === 'GET /health') return json({ service: 'omicos-core', status: 'ok', version: { display: '0.5.33' } });
    if (route === 'GET /api/process/info') return json({
      process_id: core.processId, port: server.address().port, runtime_header_supported: true, reserved_session_id_supported: true,
    });
    if (route === 'POST /api/conversations/') {
      const { session_id, runtime_location } = body;
      const workspace = core.workspace ?? runtime_location;
      sessions.set(session_id, {
        meta: { session_id, title: 'Mock', created_at: now(), last_active: now() }, workspace, history: [],
        runtime: { runtime_uid, snapshot_version: 1, active_turn_id: null, latest_turn: null, attachable: false, active_turn_seq: null },
      });
      return json({ session_id, workspace, project_category_id: null });
    }
    if (route === 'GET /api/conversations/') return json({
      conversations: [...sessions.values()].map(({ meta, workspace, runtime, history }) => ({
        ...meta, workspace, message_count: history.length, ...(runtime.active_turn_id && { active_turn: true }),
      })),
    });
    const read = /^GET \/api\/(?:conversations|agent\/session)\/([^/]+)(?:\/(history|stream))?$/.exec(route);
    const session_id = read?.[1] ?? (route === 'POST /api/agent/chat/cancel' ? body?.session_id : undefined) ?? headers['x-agent-session-id'];
    const session = sessions.get(session_id);
    if (!session) return json({ error: 'conversation not found' }, 404);
    const { meta, history, runtime } = session;
    if (read) {
      if (read[2] === 'history') return json(searchParams.get('runtime_only') === '1'
        ? { session_id, runtime } : { session_id, runtime, history, messages: history });
      if (read[2] === 'stream') {
        if (!runtime.attachable) return res.writeHead(204).end();
        return res.writeHead(200, sse).end(session.frames.slice(Number(searchParams.get('since_seq'))).join(''));
      }
      // ConversationDetail does not carry the workspace binding. Only the list and create responses do.
      return json({ ...meta, history, last_seq: history.length });
    }
    if (route === 'POST /api/agent/chat/cancel') {
      // Core cancels by session, not by turn_id, even if the client supplied one.
      const cancelled = Boolean(runtime.active_turn_id);
      if (cancelled) session.finish('cancelled');
      return json({ success: true, cancelled, session_id });
    }
    if (route !== 'POST /api/agent/chat/stream') return json({ error: route }, 404);
    if (core.mode === 'busy' || runtime.active_turn_id) return json({
      error: 'session already has an active turn', session_id, active_turn_id: runtime.active_turn_id ?? 'other-turn',
    }, 409);

    const request_id = headers['x-omicos-request-id'] ?? randomUUID();
    const stream_id = randomUUID(), turn_id = randomUUID(), started_at = now();
    const turn = { request_id, stream_id, turn_id, started_at, phase: 'running', terminal_reason: null, finished_at: null, next_seq: 0 };
    Object.assign(runtime, { active_turn_id: turn_id, attachable: true, latest_turn: turn });
    session.frames = [];
    res.writeHead(200, sse);
    function emit(type, fields) {
      const event_seq = turn.next_seq++;
      runtime.active_turn_seq = turn.next_seq;
      const event = { type, session_id, request_id, runtime_uid, stream_id, event_seq, connection_epoch: null, ...fields };
      if (type !== 'request_accepted') event.turn_id = turn_id;
      const frame = `data: ${JSON.stringify(event)}\nid: ${event_seq}\n\n`;
      session.frames.push(frame);
      if (core.mode !== 'eof' || type !== 'done') res.write(frame);
    }
    const row = (role, content, extra) => history.push({ role, content, turn_id, timestamp: now(), ...extra });
    row('user', body.message);
    emit('request_accepted', { accepted_at: started_at });
    emit('turn_started', { started_at });
    emit('llm_chunk', { content: 'draft' });
    emit('llm_chunk', { content: 'child preview', ...child });
    session.finish = (reason) => {
      runtime.active_turn_id = null;
      Object.assign(turn, { phase: reason === 'complete' ? 'completed' : 'cancelled', terminal_reason: reason, finished_at: now() });
      if (reason === 'complete') {
        row('step', 'tool planning');
        if (core.mode !== 'child-only') row('assistant', `answer: ${body.message}`);
        row('assistant', 'child answer', child);
      }
      emit('done', { reason, persisted_through_seq: turn.next_seq });
      res.end();
    };
    if (core.mode === 'approval') emit('tool_approval_request', { call_id: 'call-1', tool_name: 'write_file' });
    else if (core.mode !== 'hold') session.finish(core.terminalReason ?? 'complete');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  core.url = `http://127.0.0.1:${server.address().port}`;
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  return core;
}
