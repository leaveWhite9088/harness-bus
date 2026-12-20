import { PiRpc } from '../core/pi/index.mjs';
import { readFileSync, writeFileSync, existsSync, mkdirSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const ACP_ADAPTER_PATH = fileURLToPath(import.meta.url);

const ADAPTER_NAME = String(process.env.PI_ADAPTER_NAME || 'pi').trim() || 'pi';
const ADAPTER_TITLE = String(process.env.PI_ADAPTER_TITLE || `${ADAPTER_NAME} (RPC adapter)`).trim();
const NODE_BIN = process.env.PI_NODE_BIN || process.execPath;
const RPC_BIN = String(process.env.PI_RPC_BIN || '').trim() || null;
function resolvePiCli() {
  if (process.env.PI_CLI) return process.env.PI_CLI;
  const rel = join('@earendil-works', 'pi-coding-agent', 'dist', 'bundle', 'cli.js');
  const winPath = join(dirname(NODE_BIN), 'node_modules', rel);
  if (process.platform === 'win32') return winPath;
  const posixPath = join(dirname(dirname(NODE_BIN)), 'lib', 'node_modules', rel);
  const candidates = [
    posixPath,
    ...(process.platform === 'darwin'
      ? [
          ...(process.env.HOMEBREW_PREFIX ? [join(process.env.HOMEBREW_PREFIX, 'lib', 'node_modules', rel)] : []),
          join('/opt/homebrew/lib/node_modules', rel),
          join('/usr/local/lib/node_modules', rel),
        ]
      : []),
    winPath,
  ];
  return candidates.find((p) => existsSync(p)) ?? posixPath;
}
const AUTO_APPROVE_UI = process.env.PI_RPC_AUTO_APPROVE_UI === '1';
const UI_DIALOG_METHODS = new Set(['confirm', 'select', 'input', 'editor']);

function parseExtraRpcArgs(raw) {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.map((x) => String(x)) : [];
  } catch {
    return [];
  }
}

const EXTRA_RPC_ARGS = parseExtraRpcArgs(process.env.PI_RPC_ARGS);

const SESSION_DIR =
  process.env.PI_SESSION_DIR ||
  join(process.env.AGENTD_DATA_DIR || join(homedir(), '.harness-bus'), 'global', `${ADAPTER_NAME}-sessions`);

const MAP_FILE = join(SESSION_DIR, 'acp-session-map.json');
const DEFAULT_CWD = process.env.AGENTD_BASE_CWD || dirname(dirname(dirname(dirname(ACP_ADAPTER_PATH))));

const log = (...a) => process.stderr.write(`[${ADAPTER_NAME}-acp] ${a.join(' ')}\n`);

let map = {};
function loadMap() {
  try {
    if (existsSync(MAP_FILE)) map = JSON.parse(readFileSync(MAP_FILE, 'utf8')) ?? {};
  } catch {
    map = {};
  }
}
function saveMap() {
  try {
    mkdirSync(SESSION_DIR, { recursive: true });
    writeFileSync(MAP_FILE, JSON.stringify(map, null, 2));
  } catch (err) {
    log('map save failed:', err.message);
  }
}

const idOf = (file) => {
  const base = basename(file).replace(/\.jsonl$/, '');
  const i = base.lastIndexOf('_');
  return i >= 0 ? base.slice(i + 1) : base;
};

function findSessionFile(sessionId) {
  if (!sessionId || typeof sessionId !== 'string') return null;
  try {
    const walk = (dir) => {
      for (const e of readdirSync(dir, { withFileTypes: true })) {
        const p = join(dir, e.name);
        if (e.isDirectory()) {
          const hit = walk(p);
          if (hit) return hit;
        } else if (e.name.endsWith('.jsonl') && idOf(e.name) === sessionId) {
          return p;
        }
      }
      return null;
    };
    return walk(SESSION_DIR);
  } catch {
    return null;
  }
}

class AdapterPi extends PiRpc {
  constructor() {
    super({ label: ADAPTER_NAME, log });
    this.textListeners = [];
    this.eventListeners = [];
    this.cwd = DEFAULT_CWD;
    this.sessionId = null;
    this.sessionFile = null;
    this.activeAcpId = null;
    this.lastAssistantStopReason = null;
    this.lastAssistantOutputTokens = null;
    this.lastAssistantReasoningTokens = null;
    this.lastAssistantThinkingOnly = false;
    this.addListener((rec) => this._fanOut(rec));
  }

  ensureStarted(cwd) {
    if (this.running) {
      if (cwd && cwd !== this.cwd) {
        throw new Error(
          `${ADAPTER_NAME} adapter session is pinned to ${this.cwd}; asked for ${cwd}. ` +
            'Use a new --topic or reset this thread while idle to change working directory.',
        );
      }
      return;
    }
    this.cwd = cwd || this.cwd || DEFAULT_CWD;
    this.sessionId = null;
    this.sessionFile = null;
    this.activeAcpId = null;

    const baseArgs = ['--mode', 'rpc', '--session-dir', SESSION_DIR, ...EXTRA_RPC_ARGS];
    if (process.env.AGENTD_APPEND_SYSTEM_PROMPT_FILE) baseArgs.push('--append-system-prompt', process.env.AGENTD_APPEND_SYSTEM_PROMPT_FILE);
    const cmd = RPC_BIN || NODE_BIN;
    const args = RPC_BIN ? baseArgs : [resolvePiCli(), ...baseArgs];
    log(`spawning ${ADAPTER_NAME} rpc (cwd=${this.cwd})`);
    this.start({ cmd, args, cwd: this.cwd, env: process.env });
  }

  _answerUiRequest(rec) {
    if (rec.method === 'confirm') {
      log(`auto-confirm ui request: ${String(rec.title ?? '').slice(0, 80)}`);
      this.write({ type: 'extension_ui_response', id: rec.id, confirmed: true });
      return;
    }
    if (rec.method === 'select' && Array.isArray(rec.options)) {
      const sessionFull = rec.options.find(
        (o) => typeof o === 'string' && /full access/i.test(o) && /this session/i.test(o) && !/remember|don't ask again/i.test(o),
      );
      if (sessionFull) {
        log('auto-acknowledged session-scoped full access');
        this.write({ type: 'extension_ui_response', id: rec.id, value: sessionFull });
        return;
      }
    }
    log(`auto-cancel unhandled ui request (${rec.method}): ${String(rec.title ?? '').slice(0, 80)}`);
    this.write({ type: 'extension_ui_response', id: rec.id, cancelled: true });
  }

  _fanOut(rec) {
    if (AUTO_APPROVE_UI && rec.type === 'extension_ui_request' && rec.id && UI_DIALOG_METHODS.has(rec.method)) {
      this._answerUiRequest(rec);
      return;
    }
    if (rec.type === 'message_end' && rec.message?.role === 'assistant') {
      const msg = rec.message;
      this.modelError = msg.stopReason === 'error' ? String(msg.errorMessage || 'the model call failed') : null;
      this.lastAssistantStopReason = typeof msg.stopReason === 'string' ? msg.stopReason : null;
      const usage = msg.usage && typeof msg.usage === 'object' ? msg.usage : null;
      const rawOut = usage?.output ?? usage?.outputTokens ?? usage?.completion_tokens ?? null;
      const rawReason =
        usage?.reasoning ??
        usage?.reasoningTokens ??
        usage?.reasoning_tokens ??
        usage?.completion_tokens_details?.reasoning_tokens ??
        usage?.output_tokens_details?.reasoning_tokens ??
        null;
      const outNum = rawOut == null ? NaN : Number(rawOut);
      const reasonNum = rawReason == null ? NaN : Number(rawReason);
      this.lastAssistantOutputTokens = Number.isFinite(outNum) && outNum >= 0 ? Math.round(outNum) : null;
      this.lastAssistantReasoningTokens = Number.isFinite(reasonNum) && reasonNum >= 0 ? Math.round(reasonNum) : null;
      const content = Array.isArray(msg.content) ? msg.content : [];
      const hasThinking = content.some(
        (b) => b && typeof b === 'object' && (b.type === 'thinking' || b.type === 'reasoning') && String(b.thinking ?? b.text ?? '').trim().length > 0,
      );
      const hasVisible = content.some(
        (b) =>
          b &&
          typeof b === 'object' &&
          ((b.type === 'text' && String(b.text ?? '').trim().length > 0) || b.type === 'toolCall' || b.type === 'tool_use'),
      );
      this.lastAssistantThinkingOnly = hasThinking && !hasVisible;
    }
    if (rec.type === 'agent_settled' && rec.failure && !this.modelError) {
      const f = rec.failure;
      const detail = typeof f === 'string' ? f : f.message || f.reason || f.kind || 'incomplete turn';
      this.modelError = String(detail);
    }
    if (
      this.eventListeners.length &&
      (rec.type === 'tool_execution_start' ||
        rec.type === 'tool_execution_update' ||
        rec.type === 'tool_execution_end' ||
        (rec.type === 'message_update' && rec.assistantMessageEvent?.type === 'thinking_delta'))
    ) {
      for (const fn of this.eventListeners) fn(rec);
    }
    if (rec.type === 'message_update') {
      const ev = rec.assistantMessageEvent;
      if (ev?.type === 'text_delta' && ev.delta) {
        for (const fn of this.textListeners) fn(ev.delta);
      }
    }
  }

  command(type, params = {}, timeoutMs = 60_000) {
    return super.command(type, params, timeoutMs);
  }
}

const rpc = new AdapterPi();

const THINKING_FALLBACK = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];

async function buildConfigOptions() {
  const [modelsData, state] = await Promise.all([
    rpc.command('get_available_models', {}, 60_000).catch(() => ({ models: [] })),
    rpc.state().catch(() => ({})),
  ]);

  const models = modelsData?.models ?? [];
  const cur = state?.model;
  const curValue = cur ? `${cur.provider}/${cur.id}` : null;

  const options = [];
  for (const [id, name] of [
    ['model', 'Model'],
    ['thinking', 'Thinking level'],
  ]) {
    if (id === 'model') {
      options.push({
        id: 'model',
        name,
        category: 'model',
        type: 'select',
        currentValue: curValue,
        options: models.map((m) => ({
          value: `${m.provider}/${m.id}`,
          name: m.name ?? m.id,
          description: `${m.provider}${m.reasoning ? ' · reasoning' : ''}`,
        })),
      });
    } else {
      let levels = THINKING_FALLBACK;
      try {
        const d = await rpc.command('get_available_thinking_levels', {}, 30_000);
        if (Array.isArray(d?.levels) && d.levels.length) levels = d.levels;
      } catch {
      }
      options.push({
        id: 'thinking',
        name,
        category: 'thought_level',
        type: 'select',
        currentValue: state?.thinkingLevel ?? null,
        options: levels.map((l) => ({ value: l, name: l })),
      });
    }
  }
  return options;
}

const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\n');
const reply = (id, result) => send({ jsonrpc: '2.0', id, result });
const replyError = (id, code, message) => send({ jsonrpc: '2.0', id, error: { code, message } });
const notify = (method, params) => send({ jsonrpc: '2.0', method, params });

function emitChunk(sessionId, text) {
  notify('session/update', {
    sessionId,
    update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } },
  });
}

const TOOL_KIND = {
  read: 'read',
  read_file: 'read',
  edit: 'edit',
  edit_file: 'edit',
  write: 'edit',
  write_file: 'edit',
  bash: 'execute',
  powershell: 'execute',
  run_command: 'execute',
  grep: 'search',
  find: 'search',
  ls: 'search',
  search_files: 'search',
  find_files: 'search',
  list_directory: 'search',
  search_web: 'search',
};
let toolSeq = 0;
let currentTool = null;
let lastToolPing = 0;

function emitActivity(sessionId, rec) {
  const update = (u) => notify('session/update', { sessionId, update: u });
  if (rec.type === 'message_update') {
    const text = rec.assistantMessageEvent?.delta;
    if (text) update({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text } });
    return;
  }
  if (rec.type === 'tool_execution_start') {
    currentTool = rec.toolCallId ?? rec.id ?? `pi-${++toolSeq}`;
    const a = rec.args ?? {};
    const hint = String(a.command ?? a.path ?? a.file_path ?? a.pattern ?? '').split(String.fromCharCode(10))[0].slice(0, 70);
    update({
      sessionUpdate: 'tool_call',
      toolCallId: currentTool,
      title: hint ? `${rec.toolName}: ${hint}` : String(rec.toolName ?? 'tool'),
      kind: TOOL_KIND[rec.toolName] ?? 'other',
      status: 'in_progress',
      rawInput: rec.args ?? null,
    });
    return;
  }
  const toolCallId = rec.toolCallId ?? rec.id ?? currentTool;
  if (rec.type === 'tool_execution_update') {
    if (Date.now() - lastToolPing < 1000) return;
    lastToolPing = Date.now();
    update({ sessionUpdate: 'tool_call_update', toolCallId, status: 'in_progress' });
  } else if (rec.type === 'tool_execution_end') {
    const out = (Array.isArray(rec.result?.content) ? rec.result.content : []).map((c) => c?.text ?? '').filter(Boolean).join(String.fromCharCode(10));
    update({
      sessionUpdate: 'tool_call_update',
      toolCallId,
      status: rec.isError ? 'failed' : 'completed',
      ...(out ? { content: [{ type: 'content', content: { type: 'text', text: out } }] } : {}),
    });
  }
}

async function emitUsage(sessionId) {
  try {
    const stats = await rpc.command('get_session_stats', {}, 30_000);
    const ctx = stats?.contextUsage;
    if (ctx?.tokens == null) return;
    notify('session/update', { sessionId, update: { sessionUpdate: 'usage_update', used: ctx.tokens, size: ctx.contextWindow ?? null, tokens: stats?.tokens ?? null, cost: stats?.cost != null ? { amount: stats.cost, currency: 'USD' } : null } });
  } catch (err) {
    log(`stats unavailable: ${err.message}`);
  }
}

async function ensureSession(sessionId, cwd) {
  rpc.ensureStarted(cwd);

  if (rpc.activeAcpId === sessionId) return;

  const path = map[sessionId] ?? findSessionFile(sessionId);
  if (!path) throw new Error(`unknown session ${sessionId}`);

  const r = await rpc.command('switch_session', { sessionPath: path });
  if (r?.cancelled) throw new Error('pi canceled the session switch');

  const st = await rpc.state();
  rpc.sessionId = st?.sessionId ?? null;
  rpc.sessionFile = path;
  rpc.activeAcpId = sessionId;
  map[sessionId] = path;
  saveMap();
}

const cancelling = new Set();

async function handle(method, params, id) {
  switch (method) {
    case 'initialize': {
      const piCli = resolvePiCli();
      const targetEntry = RPC_BIN || piCli;
      let hasEntry = false;
      try {
        hasEntry = existsSync(targetEntry) && statSync(targetEntry).isFile();
      } catch {
        hasEntry = false;
      }
      if (!hasEntry) {
        replyError(id, -32000, RPC_BIN ? `${ADAPTER_NAME} binary not found: ${RPC_BIN}` : `pi CLI entry not found: ${piCli}`);
        return;
      }
      if (process.env.AGENTD_VERIFY_BACKEND === '1') {
        const rawTimeout = Number(process.env.AGENTD_VERIFY_BACKEND_TIMEOUT_MS);
        const verifyTimeoutMs = Number.isFinite(rawTimeout) && rawTimeout >= 2_000 ? Math.min(rawTimeout, 120_000) : 12_000;
        let verifyErr = null;
        try {
          rpc.ensureStarted(DEFAULT_CWD);
          await rpc.command('get_state', {}, verifyTimeoutMs);
        } catch (err) {
          verifyErr = err;
        } finally {
          try {
            await rpc.stopAndWait(2_000);
          } catch {
          }
        }
        if (verifyErr) {
          const tail = String(rpc.stderrTail || rpc.lastError || '')
            .trim()
            .split(/\r?\n/)
            .slice(-3)
            .join(' | ');
          replyError(id, -32000, `${ADAPTER_NAME} backend startup failed: ${verifyErr?.message ?? String(verifyErr)}${tail ? ` (${tail})` : ''}`);
          return;
        }
      }
      reply(id, {
        protocolVersion: 1,
        agentInfo: { name: ADAPTER_NAME, title: ADAPTER_TITLE, version: '0.1.0' },
        agentCapabilities: {
          sessionCapabilities: { resume: {} },
          promptCapabilities: { image: false, audio: false, embeddedContext: false },
        },
      });
      return;
    }

    case 'session/new': {
      rpc.ensureStarted(params?.cwd);
      await rpc.command('new_session', {}, 60_000);
      const st = await rpc.state();
      rpc.sessionId = st?.sessionId ?? null;
      rpc.sessionFile = st?.sessionFile ?? null;
      const acpId = st?.sessionFile ? idOf(st.sessionFile) : st?.sessionId;
      if (!acpId) throw new Error('backend returned no session id');
      rpc.activeAcpId = acpId;
      map[acpId] = st?.sessionFile ?? null;
      saveMap();
      log(`new session ${acpId}`);
      reply(id, {
        sessionId: acpId,
        configOptions: await buildConfigOptions(),
      });
      return;
    }

    case 'session/resume': {
      await ensureSession(params.sessionId, params.cwd);
      reply(id, {
        sessionId: params.sessionId,
        configOptions: await buildConfigOptions(),
      });
      await emitUsage(params.sessionId);
      return;
    }

    case 'session/cancel': {
      cancelling.add(params?.sessionId);
      await rpc.command('abort', {}, 30_000).catch((err) => log(`abort failed: ${err.message}`));
      return;
    }

    case 'session/prompt': {
      const sid = params.sessionId;
      cancelling.delete(sid);
      const text = (params.prompt ?? [])
        .map((p) => p.text ?? '')
        .join('')
        .trim();
      await ensureSession(sid);
      if (cancelling.delete(sid)) {
        reply(id, { stopReason: 'cancelled' });
        return;
      }

      const onText = (delta) => emitChunk(sid, delta);
      rpc.textListeners.push(onText);

      if (text === '/compact') {
        try {
          await rpc.command('compact', {}, 600_000);
          const stats = await rpc.command('get_session_stats', {}, 30_000).catch(() => null);
          const ctx = stats?.contextUsage;
          if (ctx) notify('session/update', { sessionId: sid, update: { sessionUpdate: 'usage_update', used: ctx.tokens ?? null, size: ctx.contextWindow ?? null } });
          emitChunk(sid, '已压缩对话。');
          reply(id, { stopReason: 'end_turn' });
        } catch (err) {
          replyError(id, -32000, `compact failed: ${err.message}`);
        } finally {
          const i = rpc.textListeners.indexOf(onText);
          if (i >= 0) rpc.textListeners.splice(i, 1);
        }
        return;
      }

      const onEvent = (rec) => emitActivity(sid, rec);
      rpc.eventListeners.push(onEvent);

      let settled = null;
      try {
        rpc.modelError = null;
        rpc.lastAssistantStopReason = null;
        rpc.lastAssistantOutputTokens = null;
        rpc.lastAssistantReasoningTokens = null;
        rpc.lastAssistantThinkingOnly = false;
        settled = rpc.waitSettled(0);
        settled.catch(() => {}); // if pi dies before the command is answered, the failure surfaces there, not as an unhandled rejection
        const r = await rpc.command('prompt', { message: text });
        if (r?.disposition === 'handled') settled.cancel?.();
        else await settled;

        if (!map[sid]) {
          const st = await rpc.state();
          if (st?.sessionFile) {
            map[sid] = st.sessionFile;
            rpc.sessionFile = st.sessionFile;
            saveMap();
          }
        }

        await emitUsage(sid);

        if (rpc.modelError && !cancelling.has(sid)) {
          const msg = rpc.modelError;
          rpc.modelError = null;
          replyError(id, -32000, `model call failed: ${msg.slice(0, 500)}`);
          return;
        }
        if (cancelling.delete(sid)) {
          reply(id, { stopReason: 'cancelled' });
        } else if (rpc.lastAssistantStopReason === 'length' || rpc.lastAssistantStopReason === 'max_tokens') {
          const meta = {
            ...(rpc.lastAssistantOutputTokens != null ? { outputTokens: rpc.lastAssistantOutputTokens } : {}),
            ...(rpc.lastAssistantReasoningTokens != null ? { reasoningTokens: rpc.lastAssistantReasoningTokens } : {}),
            ...(rpc.lastAssistantThinkingOnly ? { thinkingOnly: true } : {}),
          };
          reply(id, {
            stopReason: 'max_tokens',
            ...(Object.keys(meta).length ? { _meta: meta } : {}),
          });
        } else {
          reply(id, { stopReason: 'end_turn' });
        }
      } finally {
        settled?.cancel?.();
        const i = rpc.textListeners.indexOf(onText);
        if (i >= 0) rpc.textListeners.splice(i, 1);
        const j = rpc.eventListeners.indexOf(onEvent);
        if (j >= 0) rpc.eventListeners.splice(j, 1);
      }
      return;
    }

    case 'session/set_config_option': {
      await ensureSession(params.sessionId);
      const { configId, value } = params;

      if (configId === 'model') {
        const slash = String(value).indexOf('/');
        if (slash < 1) throw new Error(`model value must be "provider/model", got ${value}`);
        const provider = String(value).slice(0, slash);
        const modelId = String(value).slice(slash + 1);
        await rpc.command('set_model', { provider, modelId }, 60_000);
      } else if (configId === 'thinking') {
        await rpc.command('set_thinking_level', { level: value }, 60_000);
      } else {
        throw new Error(`unsupported configId: ${configId}`);
      }

      reply(id, { configOptions: await buildConfigOptions() });
      return;
    }

    default:
      if (id != null) replyError(id, -32601, `Method not found: ${method}`);
  }
}

let buf = '';
let inflight = 0;
let ended = false;
let exiting = false;

function shutdownAndExit() {
  if (exiting) return;
  exiting = true;
  Promise.resolve(rpc.stopAndWait(1500))
    .catch(() => {})
    .finally(() => process.exit(0));
}

function maybeExit() {
  if (ended && inflight === 0) shutdownAndExit();
}

export function startAcpAdapter() {
  loadMap();
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => {
    buf += chunk;
    let i;
    while ((i = buf.indexOf('\n')) !== -1) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (!line) continue;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        continue;
      }
      if (!msg || typeof msg !== 'object' || Array.isArray(msg) || typeof msg.method !== 'string') continue;
      inflight++;
      handle(msg.method, msg.params, msg.id)
        .catch((err) => {
          log(`${msg.method} failed: ${err.message}`);
          if (msg.id != null) replyError(msg.id, -32603, err.message);
        })
        .finally(() => {
          inflight--;
          maybeExit();
        });
    }
  });

  process.stdin.on('end', () => {
    ended = true;
    maybeExit();
  });

  for (const sig of ['SIGINT', 'SIGTERM']) {
    process.on(sig, shutdownAndExit);
  }

  log('ready');
}

const realPath = (p) => {
  try {
    return (realpathSync.native ?? realpathSync)(p);
  } catch {
    return resolve(p);
  }
};
const sameFile = (a, b) => (process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b);
if (process.argv[1] && sameFile(realPath(process.argv[1]), realPath(ACP_ADAPTER_PATH))) startAcpAdapter();
