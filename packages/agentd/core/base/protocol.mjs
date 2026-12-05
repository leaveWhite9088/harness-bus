import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { DATA_DIR } from './data-dir.mjs';

export const PROTOCOL = 3;
function defaultWinPipe() {
  if (!process.env.AGENTD_DATA_DIR) return '\\\\.\\pipe\\pi-agentd';
  const hash = createHash('sha1').update(DATA_DIR.toLowerCase()).digest('hex').slice(0, 12);
  return `\\\\.\\pipe\\harness-bus-${hash}`;
}
export const PIPE_NAME = process.env.AGENTD_PIPE || (process.platform === 'win32' ? defaultWinPipe() : join(DATA_DIR, 'agentd.sock'));
export const PORT = process.env.AGENTD_PORT?.trim() ? Number(process.env.AGENTD_PORT) : null;
export const ENDPOINT_FILE = join(DATA_DIR, 'agentd.endpoint.json');
