import { existsSync, readFileSync } from 'node:fs';
import { ENDPOINT_FILE, PIPE_NAME, PORT, PROJECT_SEP, PROTOCOL } from '../core/base/index.mjs';

export { ENDPOINT_FILE, PIPE_NAME, PORT, PROJECT_SEP, PROTOCOL };

export function resolveEndpoint() {
  try {
    if (existsSync(ENDPOINT_FILE)) {
      const ep = JSON.parse(readFileSync(ENDPOINT_FILE, 'utf8'));
      if (ep?.transport === 'tcp' && typeof ep.port === 'number' && Number.isFinite(ep.port) && ep.port > 0) {
        return { port: ep.port, host: ep.host || '127.0.0.1' };
      }
      if (ep?.transport === 'pipe' && ep.path) return { path: ep.path };
    }
  } catch {
  }
  if (typeof PORT === 'number' && Number.isFinite(PORT) && PORT >= 0) {
    return { port: PORT, host: process.env.AGENTD_HOST || '127.0.0.1' };
  }
  return { path: PIPE_NAME };
}
