const JSON_BODY_METHODS = new Set(['POST', 'PUT', 'PATCH']);

export async function api<T = unknown>(method: string, path: string, body?: unknown): Promise<T> {
  const upper = method.toUpperCase();
  const hasJsonBody = JSON_BODY_METHODS.has(upper);
  const headers: Record<string, string> = { 'X-Harness-Bus': '1' };
  if (hasJsonBody || body !== undefined) {
    headers['Content-Type'] = 'application/json';
  }
  const r = await fetch(path, {
    method: upper,
    headers,
    body: hasJsonBody ? JSON.stringify(body ?? {}) : body !== undefined ? JSON.stringify(body) : undefined,
  });
  const data = (await r.json().catch(() => ({}))) as { error?: string; code?: string };
  if (!r.ok) {
    const err = new Error(data.error || `HTTP ${r.status}`) as Error & { code?: string };
    if (typeof data.code === 'string' && data.code) err.code = data.code;
    throw err;
  }
  return data as T;
}

export const enc = encodeURIComponent;

export async function cancelThreadJob(threadKey: string, jobId: string): Promise<void> {
  if (!jobId?.trim()) throw new Error('未获取到任务编号，请刷新会话后重试。');
  const result = await api<{ cancelled: boolean; reason?: string }>('POST', `/api/threads/${enc(threadKey)}/cancel`, { jobId });
  if (!result.cancelled) throw new Error(result.reason || '未能取消该任务，请检查任务状态。');
}
