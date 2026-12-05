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
  const data = (await r.json().catch(() => ({}))) as { error?: string };
  if (!r.ok) throw new Error(data.error || `HTTP ${r.status}`);
  return data as T;
}

export const enc = encodeURIComponent;
