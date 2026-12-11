import { resolve } from 'node:path';
import { callerMeta, resolveCwd, withDaemon } from './common.mjs';
import { formatFanoutResult, formatList, formatModels, formatQueue, formatRunResult, formatTail, formatThreadDetail, formatTranscript } from './format.mjs';

const SUPPORTED_VERSIONS = new Set(['2024-11-05', '2025-03-26', '2025-06-18']);
const DEFAULT_PROTOCOL_VERSION = '2025-03-26';

const TOOL_DEFINITIONS = [
  {
    name: 'hbus_list',
    description: '列出本机已安装的原生编程 CLI、角色模板、工作区会话与已配置的第三方渠道。',
    annotations: { readOnlyHint: true, idempotentHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        cwd: { type: 'string', description: '工作目录路径（可选，默认使用服务端工作目录）' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'hbus_models',
    description: '查询指定原生 CLI 的可用模型列表与推理强度，不传 cli 时列出全部支持查询的工具与渠道。',
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        cli: { type: 'string', description: '目标 CLI 名称（如 claude、codex、dsh 等）' },
        model: { type: 'string', description: '可选模型 ID，用于同时查询对应推理强度' },
        provider: { type: 'string', description: '可选第三方渠道 ID' },
        refresh: { type: 'boolean', description: '是否忽略缓存强制刷新模型列表' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'hbus_run',
    description: '单路派活给本机原生 CLI，支持命名会话复用上下文或一次性临时会话执行。',
    annotations: { readOnlyHint: false },
    inputSchema: {
      type: 'object',
      required: ['prompt'],
      properties: {
        prompt: { type: 'string', description: '发送给目标 CLI 的具体任务说明' },
        cwd: { type: 'string', description: '项目根目录（可选）' },
        dir: { type: 'string', description: '限定子目录（可选）' },
        cli: { type: 'string', description: '目标原生 CLI（可选，未指定时按角色或默认选型）' },
        topic: { type: 'string', description: '命名会话主题，同主题自动复用上下文' },
        thread: { type: 'string', description: '已有会话完整 key（可选）' },
        role: { type: 'string', description: '绑定角色模板 ID（如 reviewer、coder、architect）' },
        model: { type: 'string', description: '指定模型 ID' },
        effort: { type: 'string', description: '指定推理强度' },
        provider: { type: 'string', description: '指定第三方渠道 ID' },
        native: { type: 'boolean', description: '强制切回原生自带登录' },
        reset: { type: 'boolean', description: '派活前重置该会话上下文' },
        async: { type: 'boolean', description: '异步立即返回 jobId，不等待完成' },
        waitSec: { type: 'number', description: '同步等待秒数（默认 90，<=0 等价异步）' },
        timeoutSec: { type: 'number', description: '单次任务超时秒数' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'hbus_fanout',
    description: '同时调度多款原生 CLI 并行执行同一任务或各自子任务并汇总对比。',
    annotations: { readOnlyHint: false },
    inputSchema: {
      type: 'object',
      required: ['targets'],
      properties: {
        targets: {
          type: 'array',
          description: '目标列表，每项可为 CLI 名称字符串或包含 cli/prompt/topic/role/model/effort/provider/dir 的对象',
          items: {
            anyOf: [
              { type: 'string' },
              {
                type: 'object',
                required: ['cli'],
                properties: {
                  cli: { type: 'string' },
                  prompt: { type: 'string' },
                  topic: { type: 'string' },
                  role: { type: 'string' },
                  model: { type: 'string' },
                  effort: { type: 'string' },
                  provider: { type: 'string' },
                  dir: { type: 'string' },
                },
              },
            ],
          },
        },
        prompt: { type: 'string', description: '共享任务提示词（当目标项未单独指定 prompt 时必填）' },
        cwd: { type: 'string', description: '项目根目录（可选）' },
        dir: { type: 'string', description: '共享子目录（可选）' },
        role: { type: 'string', description: '共享角色模板 ID' },
        model: { type: 'string', description: '共享模型 ID' },
        effort: { type: 'string', description: '共享推理强度' },
        provider: { type: 'string', description: '共享第三方渠道 ID' },
        native: { type: 'boolean', description: '强制切回原生自带登录' },
        async: { type: 'boolean', description: '异步立即返回全部 jobId' },
        waitSec: { type: 'number', description: '同步等待秒数（默认 180）' },
        timeoutSec: { type: 'number', description: '单次任务超时秒数' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'hbus_tail',
    description: '查看运行中任务（jobId）或指定会话（topic/thread key）的实时进度、工具轨迹和输出摘要。',
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: 'object',
      required: ['target'],
      properties: {
        target: { type: 'string', description: 'jobId、会话主题名或 thread key' },
        cwd: { type: 'string', description: '工作目录（按 topic 查找时使用）' },
        mode: { type: 'string', enum: ['summary', 'tools', 'full'], description: '输出详细程度（默认 summary）' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'hbus_wait',
    description: '等待指定 jobId 列表或任意活跃后台任务完成、失败或触发静默预警。',
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        jobIds: { type: 'array', items: { type: 'string' }, description: '等待的目标 jobId 列表（留空表示等待任意运行中任务）' },
        timeoutSec: { type: 'number', description: '最长等待秒数（默认 60）' },
        stallWarnSec: { type: 'number', description: '静默无进展预警秒数（默认 120）' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'hbus_cancel',
    description: '取消运行中的任务，或指定 remove=true 一并移除所属会话。',
    annotations: { readOnlyHint: false, destructiveHint: true },
    inputSchema: {
      type: 'object',
      required: ['target'],
      properties: {
        target: { type: 'string', description: 'jobId、会话主题名或 thread key' },
        cwd: { type: 'string', description: '工作目录（按 topic 查找时使用）' },
        remove: { type: 'boolean', description: '是否同时移除该会话（默认 false）' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'hbus_thread',
    description: '只读查询单个会话的详情（show）、持久化完整对话历史（transcript）或排队状态（queue）。',
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: 'object',
      required: ['action', 'target'],
      properties: {
        action: { type: 'string', enum: ['show', 'transcript', 'queue'], description: '查询动作' },
        target: { type: 'string', description: '会话主题名或 thread key' },
        cwd: { type: 'string', description: '工作目录（按 topic 查找时使用）' },
        limit: { type: 'number', description: 'transcript 返回条数上限' },
        tail: { type: 'boolean', description: 'transcript 是否从末尾截取' },
        afterSeq: { type: 'number', description: 'transcript 增量起始序号' },
      },
      additionalProperties: false,
    },
  },
];

const TOOL_SET = new Set(TOOL_DEFINITIONS.map((t) => t.name));

export function mcpHelpText() {
  return `hbus mcp — 启动标准 stdio MCP 服务（供 Claude Desktop、Cursor、Zed 等客户端直接接入）

用法:
  hbus mcp [-C|--cwd <dir>]

说明:
  通过 stdin/stdout 暴露标准 MCP JSON-RPC 2.0 工具接口（零外部依赖，直连本地 agentd 守护进程）。
  暴露工具: hbus_list / hbus_models / hbus_run / hbus_fanout / hbus_tail / hbus_wait / hbus_cancel / hbus_thread。
  -C / --cwd 可指定未传 cwd 参数时的默认工作目录（也可用环境变量 HBUS_CWD）。
  所有协议帧走 stdout，诊断日志走 stderr；不接受位置参数。`;
}

function defaultCallDaemon(op, params, opts) {
  return withDaemon((c) => c.call(op, params, opts));
}

function resolveTargetArg(target, cwd) {
  const s = String(target ?? '').trim();
  if (!s) throw new Error('target is required');
  return s.includes('~') ? { thread: s } : { cwd, topic: s };
}

function providerSpec(args) {
  if (args.native) return { provider: null };
  if (typeof args.provider === 'string' && args.provider.trim()) return { provider: args.provider.trim() };
  return {};
}

function toolOk(text) {
  return { content: [{ type: 'text', text: String(text ?? '') }] };
}

function toolFail(message) {
  return { content: [{ type: 'text', text: String(message ?? 'unknown error') }], isError: true };
}

export function createMcpServer({ defaultCwd = process.cwd(), version = '0.2.6', callDaemon = defaultCallDaemon } = {}) {
  const pickCwd = (raw) => (typeof raw === 'string' && raw.trim() ? resolve(raw.trim()) : defaultCwd);

  async function executeTool(name, rawArgs = {}) {
    const args = rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs) ? rawArgs : {};
    const meta = callerMeta();

    if (name === 'hbus_list') {
      const cwd = pickCwd(args.cwd);
      const [th, rl, pv] = await Promise.all([
        callDaemon('thread.list', { cwd, ...meta }),
        callDaemon('role.list', { cwd, ...meta }),
        callDaemon('provider.list', { ...meta }),
      ]);
      const data = {
        clis: th.types ?? [],
        cliStatus: Array.isArray(th.clis) ? th.clis : null,
        roles: rl.roles ?? [],
        workspaces: th.workspaces ?? [],
        providers: pv.providers ?? [],
      };
      return toolOk(formatList(data));
    }

    if (name === 'hbus_models') {
      const cli = typeof args.cli === 'string' ? args.cli.trim() : '';
      const refresh = Boolean(args.refresh);
      const [hello, pv] = await Promise.all([callDaemon('hello', { ...meta }), callDaemon('provider.list', { ...meta })]);
      if (!cli) {
        return toolOk(
          JSON.stringify(
            {
              clis: hello.clis ?? hello.types ?? [],
              providers: (pv.providers ?? []).map((p) => ({ id: p.id, name: p.name, types: p.types, models: p.models })),
            },
            null,
            2,
          ),
        );
      }
      if (!(hello.types ?? []).includes(cli)) {
        throw new Error(`未知原生工具 "${cli}"；可选: ${(hello.types ?? []).join(', ')}`);
      }
      const catalog = await callDaemon('cli.models', { type: cli, refresh, ...meta });
      let effort = catalog?.effort ?? null;
      if (args.model || args.provider) {
        effort = await callDaemon('cli.effort', {
          type: cli,
          model: typeof args.model === 'string' && args.model.trim() ? args.model.trim() : undefined,
          refresh,
          provider:
            typeof args.provider === 'string' && args.provider.trim()
              ? { id: args.provider.trim(), model: typeof args.model === 'string' ? args.model.trim() : '' }
              : undefined,
          ...meta,
        }).catch(() => effort);
      }
      return toolOk(formatModels({ cli, catalog, effort, providers: pv.providers ?? [] }));
    }

    if (name === 'hbus_run') {
      const prompt = typeof args.prompt === 'string' ? args.prompt.trim() : '';
      if (!prompt) throw new Error('prompt is required');
      const hasThread = typeof args.thread === 'string' && args.thread.trim();
      const cwd = hasThread && !(typeof args.cwd === 'string' && args.cwd.trim()) ? undefined : pickCwd(args.cwd);
      const waitSec = args.waitSec !== undefined ? Number(args.waitSec) : 90;
      const effectiveAsync = Boolean(args.async) || (args.waitSec !== undefined && Number.isFinite(waitSec) && waitSec <= 0);
      const waitMs = effectiveAsync ? undefined : Number.isFinite(waitSec) && waitSec > 0 ? waitSec * 1000 : 90_000;
      const timeoutMs = args.timeoutSec !== undefined && Number(args.timeoutSec) > 0 ? Number(args.timeoutSec) * 1000 : undefined;
      const rpcTimeoutMs = Math.max(900_000, (waitMs ?? 0) + 30_000);
      const res = await callDaemon(
        'run',
        {
          ...(cwd ? { cwd } : {}),
          ...(hasThread ? { thread: args.thread.trim() } : {}),
          ...(typeof args.topic === 'string' && args.topic.trim() ? { topic: args.topic.trim() } : {}),
          ...(typeof args.cli === 'string' && args.cli.trim() ? { cli: args.cli.trim() } : {}),
          ...(typeof args.role === 'string' && args.role.trim() ? { role: args.role.trim() } : {}),
          ...(typeof args.model === 'string' && args.model.trim() ? { model: args.model.trim() } : {}),
          ...(typeof args.effort === 'string' && args.effort.trim() ? { effort: args.effort.trim() } : {}),
          ...providerSpec(args),
          ...(typeof args.dir === 'string' && args.dir.trim() ? { dir: args.dir.trim() } : {}),
          ...(args.reset ? { reset: true } : {}),
          ...(effectiveAsync ? { async: true } : {}),
          ...(waitMs ? { waitMs } : {}),
          ...(timeoutMs ? { timeoutMs } : {}),
          prompt,
          ...meta,
        },
        { timeoutMs: rpcTimeoutMs },
      );
      return toolOk(formatRunResult(res));
    }

    if (name === 'hbus_fanout') {
      if (!Array.isArray(args.targets) || args.targets.length === 0) throw new Error('targets must be a non-empty array');
      const cwd = pickCwd(args.cwd);
      const sharedProv = providerSpec(args);
      const shared = {
        ...(typeof args.role === 'string' && args.role.trim() ? { role: args.role.trim() } : {}),
        ...(typeof args.model === 'string' && args.model.trim() ? { model: args.model.trim() } : {}),
        ...(typeof args.effort === 'string' && args.effort.trim() ? { effort: args.effort.trim() } : {}),
        ...sharedProv,
        ...(typeof args.dir === 'string' && args.dir.trim() ? { dir: args.dir.trim() } : {}),
      };
      const targets = args.targets.map((item) => {
        if (typeof item === 'string') return { cli: item.trim(), ...shared };
        if (item && typeof item === 'object') {
          return { ...shared, ...item };
        }
        throw new Error('each fanout target must be a string or object');
      });
      const prompt = typeof args.prompt === 'string' ? args.prompt.trim() : '';
      if (!prompt && targets.some((t) => !t.prompt)) throw new Error('prompt is required when any target omits its own prompt');
      const waitSec = args.waitSec !== undefined ? Number(args.waitSec) : 180;
      const effectiveAsync = Boolean(args.async) || (args.waitSec !== undefined && Number.isFinite(waitSec) && waitSec <= 0);
      const waitMs = effectiveAsync ? undefined : Number.isFinite(waitSec) && waitSec > 0 ? waitSec * 1000 : 180_000;
      const timeoutMs = args.timeoutSec !== undefined && Number(args.timeoutSec) > 0 ? Number(args.timeoutSec) * 1000 : undefined;
      const rpcTimeoutMs = Math.max(900_000, (waitMs ?? 0) + 30_000);
      const res = await callDaemon(
        'fanout',
        {
          cwd,
          ...(typeof args.dir === 'string' && args.dir.trim() ? { dir: args.dir.trim() } : {}),
          ...(prompt ? { prompt } : {}),
          targets,
          ...(effectiveAsync ? { async: true } : {}),
          ...(waitMs ? { waitMs } : {}),
          ...(timeoutMs ? { timeoutMs } : {}),
          ...meta,
        },
        { timeoutMs: rpcTimeoutMs },
      );
      return toolOk(formatFanoutResult(res));
    }

    if (name === 'hbus_tail') {
      const target = String(args.target ?? '').trim();
      if (!target) throw new Error('target is required');
      const mode = ['summary', 'tools', 'full'].includes(args.mode) ? args.mode : 'summary';
      const cwd = pickCwd(args.cwd);
      let snap = await callDaemon('tail', { jobId: target, mode, ...meta });
      if (!snap && target.includes('~')) {
        snap = await callDaemon('tail', { thread: target, mode, ...meta }).catch(() => null);
      }
      if (!snap) {
        snap = await callDaemon('tail', { cwd, topic: target, mode, ...meta }).catch(() => null);
      }
      return toolOk(formatTail(snap, mode, { full: mode === 'full' }));
    }

    if (name === 'hbus_wait') {
      const jobIds = Array.isArray(args.jobIds) && args.jobIds.length ? args.jobIds.map((j) => String(j)) : null;
      const timeoutSec = args.timeoutSec !== undefined ? Number(args.timeoutSec) : 60;
      const timeoutMs = Number.isFinite(timeoutSec) && timeoutSec >= 0 ? timeoutSec * 1000 : 60_000;
      const stallWarnSec = args.stallWarnSec !== undefined ? Number(args.stallWarnSec) : 120;
      const stallWarnMs = Number.isFinite(stallWarnSec) && stallWarnSec >= 0 ? stallWarnSec * 1000 : 120_000;
      const rpcTimeoutMs = Math.max(900_000, timeoutMs + 30_000);
      const res = await callDaemon('wait', { jobIds, timeoutMs, stallWarnMs, ...meta }, { timeoutMs: rpcTimeoutMs });
      if (res.reason === 'done') return toolOk(`任务完成: ${res.jobId}\n${formatTail(res.snapshot, 'summary')}`);
      if (res.reason === 'error') return toolFail(`任务失败: ${res.jobId} — ${res.error}\n${formatTail(res.snapshot, 'tools')}`);
      if (res.reason === 'stall') return toolOk(`静默预警: ${res.jobId} 长时间无进展\n${formatTail(res.snapshot, 'tools')}`);
      if (res.reason === 'empty') return toolOk('当前没有在运行的目标任务。');
      return toolOk(`等待超时，仍有 ${(res.active ?? []).length} 个任务在后台运行。`);
    }

    if (name === 'hbus_cancel') {
      const target = String(args.target ?? '').trim();
      if (!target) throw new Error('target is required');
      const cwd = pickCwd(args.cwd);
      if (args.remove) {
        const res = await callDaemon('thread.remove', { ...resolveTargetArg(target, cwd), ...meta });
        return toolOk(`已移除会话: ${res?.removed || target}`);
      }
      let res = null;
      try {
        res = await callDaemon('thread.cancel', { jobId: target, ...meta });
      } catch (err) {
        if (!/unknown job/i.test(err?.message ?? '')) throw err;
        res = await callDaemon('thread.cancel', { ...resolveTargetArg(target, cwd), ...meta });
      }
      return toolOk(`已发送取消信号: ${res?.cancelled || target}`);
    }

    if (name === 'hbus_thread') {
      const action = String(args.action ?? '').trim();
      const target = String(args.target ?? '').trim();
      if (!target) throw new Error('target is required');
      const cwd = pickCwd(args.cwd);
      const spec = resolveTargetArg(target, cwd);
      if (action === 'show') {
        const res = await callDaemon('thread.get', { ...spec, ...meta });
        return toolOk(formatThreadDetail(res));
      }
      if (action === 'transcript') {
        const res = await callDaemon('thread.transcript', {
          ...spec,
          ...(args.limit ? { limit: Number(args.limit) } : {}),
          ...(args.tail ? { tail: true } : {}),
          ...(args.afterSeq !== undefined ? { afterSeq: Number(args.afterSeq) } : {}),
          ...meta,
        });
        return toolOk(formatTranscript(res, target));
      }
      if (action === 'queue') {
        const res = await callDaemon('thread.queue', { ...spec, ...meta });
        return toolOk(formatQueue(res));
      }
      throw new Error(`unsupported thread action "${action}" (allowed: show, transcript, queue)`);
    }

    throw new Error(`unknown tool "${name}"`);
  }

  async function handleMessage(msg) {
    if (!msg || typeof msg !== 'object' || Array.isArray(msg)) {
      return { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } };
    }
    const hasId = Object.hasOwn(msg, 'id') && msg.id !== undefined;
    const id = hasId ? msg.id : null;
    const method = msg.method;
    if (typeof method !== 'string' || !method) {
      return hasId ? { jsonrpc: '2.0', id, error: { code: -32600, message: 'Invalid Request' } } : null;
    }
    if (!hasId) {
      return null;
    }
    if (method === 'initialize') {
      const requested = typeof msg.params?.protocolVersion === 'string' ? msg.params.protocolVersion : DEFAULT_PROTOCOL_VERSION;
      const protocolVersion = SUPPORTED_VERSIONS.has(requested) ? requested : DEFAULT_PROTOCOL_VERSION;
      return {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion,
          capabilities: { tools: {} },
          serverInfo: { name: 'harness-bus', version },
        },
      };
    }
    if (method === 'ping') {
      return { jsonrpc: '2.0', id, result: {} };
    }
    if (method === 'tools/list') {
      return { jsonrpc: '2.0', id, result: { tools: TOOL_DEFINITIONS } };
    }
    if (method === 'tools/call') {
      const toolName = msg.params?.name;
      if (typeof toolName !== 'string' || !TOOL_SET.has(toolName)) {
        return { jsonrpc: '2.0', id, error: { code: -32602, message: `Unknown tool: ${String(toolName ?? '')}` } };
      }
      try {
        const result = await executeTool(toolName, msg.params?.arguments ?? {});
        return { jsonrpc: '2.0', id, result };
      } catch (err) {
        return { jsonrpc: '2.0', id, result: toolFail(err?.message ?? String(err)) };
      }
    }
    return { jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } };
  }

  return { handleMessage, tools: TOOL_DEFINITIONS };
}

export async function runMcpCli({ cmd, flags, readCurrentVersion }) {
  if (cmd !== 'mcp') return null;
  const server = createMcpServer({
    defaultCwd: resolveCwd(flags),
    version: readCurrentVersion(),
  });
  const writeFrame = (obj) => {
    if (!obj) return;
    try {
      process.stdout.write(`${JSON.stringify(obj)}\n`);
    } catch {
    }
  };

  let buf = '';
  const inflight = new Set();

  const processLine = (rawLine) => {
    const line = rawLine.trim();
    if (!line) return;
    let parsed;
    try {
      parsed = JSON.parse(line);
    } catch {
      writeFrame({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
      return;
    }
    const p = Promise.resolve()
      .then(() => server.handleMessage(parsed))
      .then((reply) => writeFrame(reply))
      .catch((err) => {
        if (parsed && Object.hasOwn(parsed, 'id') && parsed.id !== undefined) {
          writeFrame({ jsonrpc: '2.0', id: parsed.id, error: { code: -32603, message: err?.message ?? String(err) } });
        }
      })
      .finally(() => inflight.delete(p));
    inflight.add(p);
  };

  await new Promise((resolveDone) => {
    let closed = false;
    const finish = () => {
      if (closed) return;
      closed = true;
      process.off('SIGINT', finish);
      process.off('SIGTERM', finish);
      process.stdin.off('data', onData);
      process.stdin.off('end', onEnd);
      process.stdin.off('close', finish);
      Promise.allSettled([...inflight]).then(() => resolveDone());
    };
    const onData = (chunk) => {
      buf += String(chunk);
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        processLine(line);
      }
    };
    const onEnd = () => {
      if (buf.trim()) {
        processLine(buf);
        buf = '';
      }
      finish();
    };
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', onData);
    process.stdin.on('end', onEnd);
    process.stdin.on('close', finish);
    process.on('SIGINT', finish);
    process.on('SIGTERM', finish);
    process.stdin.resume();
  });

  return 0;
}
