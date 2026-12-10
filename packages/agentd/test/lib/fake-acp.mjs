import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

export function writeFakeAcp(
  dir,
  {
    file = 'fake.mjs',
    imports = '',
    setup = '',
    name = 'fake',
    sessionId = 'S1',
    onMessage = '',
    onCancel = '',
    onPrompt = '',
    onOther = 'if (m.id != null) send({ id: m.id, result: {} });',
    asyncLoop = false,
  } = {},
) {
  const script = join(dir, file);
  writeFileSync(
    script,
    `${imports}
const send = (o) => console.log(JSON.stringify({ jsonrpc: '2.0', ...o }));
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const upd = (u) => send({ method: 'session/update', params: { sessionId: ${JSON.stringify(sessionId)}, update: u } });
const say = (t) => upd({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: t } });
const think = (t) => upd({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: t } });
const endTurn = (id, stopReason = 'end_turn') => send({ id, result: { stopReason } });
${setup}
process.stdin.on('data', ${asyncLoop ? 'async ' : ''}(d) => {
  for (const line of String(d).split(String.fromCharCode(10)).filter(Boolean)) {
    const m = JSON.parse(line);
    ${onMessage}
    if (m.method === 'initialize') send({ id: m.id, result: { agentInfo: { name: ${JSON.stringify(name)} }, agentCapabilities: {} } });
    else if (m.method === 'session/new') send({ id: m.id, result: { sessionId: ${JSON.stringify(sessionId)} } });
    else if (m.method === 'session/resume') send({ id: m.id, result: { sessionId: m.params.sessionId || ${JSON.stringify(sessionId)} } });
    else if (m.method === 'session/cancel') { ${onCancel} }
    else if (m.method === 'session/prompt') {
      const text = m.params?.prompt?.[0]?.text ?? '';
      ${onPrompt}
    } else { ${onOther} }
  }
});
`,
  );
  return script;
}
