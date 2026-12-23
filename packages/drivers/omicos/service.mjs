const localHeaders = { 'X-Omicos-Runtime': 'local' };

export function coreClient(env = process.env) {
  const url = env.HBUS_OMICOS_URL?.trim();
  const processId = env.HBUS_OMICOS_PROCESS_ID?.trim();
  const port = Number(/^http:\/\/127\.0\.0\.1:([1-9]\d{0,4})\/?$/.exec(url)?.[1]);
  if (!processId || !port || port > 65535) throw new Error('请配置 HBUS_OMICOS_URL（http://127.0.0.1:端口）和 HBUS_OMICOS_PROCESS_ID');

  async function request(path, { body, headers, signal = AbortSignal.timeout(5000) } = {}) {
    const response = await fetch(`http://127.0.0.1:${port}${path}`, {
      method: body ? 'POST' : 'GET',
      redirect: 'error',
      headers: { ...localHeaders, ...headers, ...(body && { 'Content-Type': 'application/json' }) },
      body: body && JSON.stringify(body),
      signal,
    });
    if (!response.ok) {
      await response.body?.cancel();
      if (response.status === 409) throw new Error('OmicOS 会话忙碌或绑定有冲突，未重发任务');
      throw new Error(`OmicOS HTTP ${response.status}`);
    }
    return response;
  }

  async function json(path, opts) {
    const response = await request(path, opts);
    return response.json().catch(() => { throw new Error('OmicOS 返回了无效的 JSON'); });
  }

  async function verify() {
    const signal = AbortSignal.timeout(2000);
    const health = await json('/health', { signal });
    if (health.service !== 'omicos-core' || health.status !== 'ok') throw new Error('目标不是健康的 OmicOS Core');
    const info = await json('/api/process/info', { signal });
    if (info.process_id !== processId || info.port !== port) throw new Error('OmicOS 实例标识或端口不匹配，已停止连接');
    if (!info.runtime_header_supported || !info.reserved_session_id_supported) throw new Error('OmicOS 不支持指定本地运行时或保留会话 ID');
    return health.version?.display ?? health.version?.semver;
  }

  return { request, json, verify };
}

export async function serviceStatus() {
  let client;
  try {
    client = coreClient();
  } catch (err) {
    return { state: 'unconfigured', detail: err.message };
  }
  try {
    const version = await client.verify();
    return { state: 'online', detail: '本地实例在线，已核对身份（只读，未调用模型）', version };
  } catch (err) {
    return { state: 'offline', detail: `无法确认本地实例：${err.message}` };
  }
}
