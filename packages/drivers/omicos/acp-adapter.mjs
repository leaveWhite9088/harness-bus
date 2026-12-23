import { randomUUID } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { coreClient } from './service.mjs';
import { Turn, checkSession } from './turn.mjs';

function start() {
  const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
  const send = (frame) => process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...frame })}\n`);
  let core, session, active;

  async function handle(method, params) {
    if (method === 'initialize') {
      if (core) throw new Error('OmicOS 适配器已初始化');
      const client = coreClient();
      const version = await client.verify();
      core = client;
      return {
        protocolVersion: 1,
        agentInfo: { name: 'omicos', title: 'OmicOS', version },
        agentCapabilities: { sessionCapabilities: { resume: {} } },
      };
    }
    if (!core) throw new Error('请先连接 OmicOS');
    if (method === 'session/cancel') {
      if (active && params.sessionId === session.id) await active.cancel();
      return {};
    }
    if (active) throw new Error('OmicOS 正在执行任务');
    if (method === 'session/new' || method === 'session/resume') {
      const resume = method === 'session/resume';
      const id = resume ? params.sessionId : `hbus_${randomUUID()}`;
      if (!/^hbus_[0-9a-f-]{36}$/.test(id) || !isAbsolute(params.cwd)) throw new Error('无效的 OmicOS 会话或工作区');
      const next = { id, cwd: await realpath(params.cwd), created: resume };
      if (resume) {
        await core.verify();
        await checkSession(core, next);
      }
      session = next;
      return { sessionId: id, configOptions: [] };
    }
    if (method !== 'session/prompt') throw new Error(`OmicOS 不支持 ${method}`);
    if (!session || params.sessionId !== session.id) throw new Error('OmicOS 会话不匹配');
    if (!Array.isArray(params.prompt) || params.prompt.some((p) => p.type !== 'text' || typeof p.text !== 'string')) {
      throw new Error('OmicOS 只支持文本任务');
    }
    const message = params.prompt.map((p) => p.text).join('\n');
    if (!message.trim()) throw new Error('OmicOS 任务不能为空');
    active = new Turn(core, session, (update) => send({ method: 'session/update', params: { sessionId: session.id, update } }));
    try {
      return await active.run(message);
    } catch (err) {
      if (!active.cancelling) throw err;
      await active.cancelling;
      return { stopReason: 'cancelled' };
    } finally {
      active = null;
    }
  }

  input.on('line', async (line) => {
    let frame;
    try {
      frame = JSON.parse(line);
      if (!frame?.method) return;
      const result = await handle(frame.method, frame.params ?? {});
      if (frame.id != null) send({ id: frame.id, result });
    } catch (err) {
      if (frame?.id != null) send({ id: frame.id, error: { code: -32000, message: err.message } });
    }
  });
  const shutdown = async () => {
    try { await active?.cancel(); } catch (err) { process.stderr.write(`${err.message}\n`); }
    process.exit(0);
  };
  input.once('close', shutdown);
  process.once('SIGTERM', shutdown);
  process.once('SIGINT', shutdown);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) start();
