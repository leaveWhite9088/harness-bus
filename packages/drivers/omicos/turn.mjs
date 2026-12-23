import { randomUUID } from 'node:crypto';

export async function checkSession(core, session) {
  const { conversations } = await core.json('/api/conversations/');
  // ConversationDetail does not include the binding; only the summary and create response do.
  const row = conversations.find((item) => item.session_id === session.id);
  if (!row) throw new Error('OmicOS 会话不存在或不可访问，无法续聊');
  if (row.active_turn) throw new Error('OmicOS 会话正在执行其他任务');
  checkBinding(session, row);
}

function checkBinding(session, row) {
  if (row.session_id !== session.id || row.workspace?.locality !== 'local' || row.workspace.folder !== session.cwd) {
    throw new Error('OmicOS 会话或工作区绑定不匹配，未发送任务');
  }
}

async function* events(response) {
  let buffer = '';
  if (!response.body) return;
  for await (const chunk of response.body.pipeThrough(new TextDecoderStream())) {
    buffer += chunk;
    let boundary;
    while ((boundary = /\r?\n\r?\n/.exec(buffer))) {
      const frame = buffer.slice(0, boundary.index);
      buffer = buffer.slice(boundary.index + boundary[0].length);
      const data = frame.split(/\r?\n/).filter((line) => line.startsWith('data:')).map((line) => line.slice(5)).join('\n');
      if (data) yield JSON.parse(data);
    }
  }
}

function toolUpdate(event) {
  if (event.type === 'tool_started' && event.tool_call_id) {
    return { sessionUpdate: 'tool_call', toolCallId: event.tool_call_id, title: event.tool_name, status: 'in_progress' };
  }
  if (event.type === 'tool_completed' && event.tool_call?.id) {
    const { id, name, status } = event.tool_call;
    const failed = ['error', 'failed', 'denied'].includes(status);
    return { sessionUpdate: 'tool_call_update', toolCallId: id, title: name, status: failed ? 'failed' : 'completed' };
  }
}

// A Core turn survives a dropped HTTP connection. Only the existing stream may be reattached.
export class Turn {
  constructor(core, session, update) {
    this.core = core;
    this.session = session;
    this.update = update;
    this.requestId = randomUUID();
    this.controller = new AbortController();
    this.path = `/api/agent/session/${session.id}`;
    this.headers = { 'X-Agent-Session-Id': session.id, 'X-Omicos-Request-Id': this.requestId };
    this.turnIds = new Set();
    this.nextSeq = 0;
  }

  async run(message) {
    const { core, session, headers } = this;
    const signal = this.controller.signal;
    await core.verify();
    signal.throwIfAborted();
    if (session.created) {
      await checkSession(core, session);
    } else {
      const body = { session_id: session.id, title: 'Harness Bus', runtime_location: { locality: 'local', folder: session.cwd } };
      checkBinding(session, await core.json('/api/conversations/', { body }));
      session.created = true;
    }
    signal.throwIfAborted();
    const config = { workspace: session.cwd, permission_mode: 'read_only', memory_disabled: true, enable_review: false, review_autofix: false };
    this.submitted = true;
    const response = await core.request('/api/agent/chat/stream', { headers, body: { message, config }, signal });
    let reason = await this.consume(response);
    if (!reason && this.streamId) {
      await core.verify();
      const query = new URLSearchParams({ since_seq: this.nextSeq, stream_id: this.streamId });
      reason = await this.consume(await core.request(`${this.path}/stream?${query}`, { headers, signal }));
    }
    if (reason === 'cancelled') return { stopReason: 'cancelled' };
    if (reason && reason !== 'complete') throw new Error(`OmicOS 未完成任务：${reason}`);
    await core.verify();
    const { history, runtime, session_id } = await core.json(`${this.path}/history`);
    const latest = runtime?.latest_turn;
    if (session_id !== session.id || !this.matches(runtime) || (latest?.terminal_reason ?? reason) !== 'complete' || this.sawError) {
      throw new Error('无法确认 OmicOS 本轮已成功完成，未自动重发');
    }
    if (latest?.turn_id) this.turnIds.add(latest.turn_id);
    const answer = history.findLast((row) => this.turnIds.has(row.turn_id) && row.role === 'assistant' &&
      !row.execution_context_id && !row.parent_tool_call_id && !row.is_error && !row.summary?.startsWith('runtime_stop:') && row.content?.trim());
    if (!answer) throw new Error('OmicOS 未返回本轮主助手的最终回复');
    signal.throwIfAborted();
    this.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: answer.content } });
    return { stopReason: 'end_turn' };
  }

  matches(runtime) {
    const latest = runtime?.latest_turn;
    return latest?.request_id === this.requestId && (!this.streamId || latest.stream_id === this.streamId) &&
      (!this.runtimeUid || runtime.runtime_uid === this.runtimeUid);
  }

  async consume(response) {
    try {
      for await (const event of events(response)) {
        if (event.type === 'heartbeat') continue;
        if (event.session_id !== this.session.id || event.request_id !== this.requestId || !event.stream_id ||
            (this.streamId && event.stream_id !== this.streamId) || (this.runtimeUid && event.runtime_uid !== this.runtimeUid)) {
          throw new Error('OmicOS 事件不属于本次请求');
        }
        this.streamId = event.stream_id;
        this.runtimeUid = event.runtime_uid;
        if (event.event_seq < this.nextSeq) continue;
        this.nextSeq = event.event_seq + 1;
        if (event.type === 'turn_started') this.turnIds.add(event.turn_id);
        if (event.type === 'error') this.sawError = true;
        if (event.type === 'done') return event.reason ?? (this.sawError ? 'error' : 'complete');
        if (event.type === 'tool_approval_request') {
          await this.stopOwnedTurn();
          throw new Error('OmicOS 只读任务不自动批准工具请求');
        }
        const tool = toolUpdate(event);
        if (tool) this.update(tool);
        else if (event.type === 'llm_chunk' && event.content && Date.now() - (this.lastActivity ?? 0) >= 1000) {
          this.lastActivity = Date.now();
          this.update({ sessionUpdate: 'session_info_update', updatedAt: new Date().toISOString(), _meta: { hbus: { modelProgress: true } } });
        }
      }
    } catch (err) {
      if (this.controller.signal.aborted || !(err instanceof TypeError && err.cause)) throw err;
    }
    return null;
  }

  async stopOwnedTurn() {
    if (!this.submitted) return;
    await this.core.verify();
    // The cancel endpoint accepts only a session id, never an expected turn id.
    const { runtime, session_id } = await this.core.json(`${this.path}/history?runtime_only=1`);
    if (!runtime?.active_turn_id) return;
    if (session_id !== this.session.id || !this.matches(runtime) || runtime.active_turn_id !== runtime.latest_turn.turn_id) {
      throw new Error('OmicOS 活动轮次已变更，未取消其他任务');
    }
    const result = await this.core.json('/api/agent/chat/cancel', { body: { session_id } });
    if (!result.cancelled || result.session_id !== session_id) throw new Error('OmicOS 未确认取消');
  }

  cancel() {
    this.cancelling ??= this.stopOwnedTurn();
    this.controller.abort();
    return this.cancelling;
  }
}
