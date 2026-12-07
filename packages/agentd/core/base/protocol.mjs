import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join, posix } from 'node:path';
import { DATA_DIR } from './data-dir.mjs';

export const PROTOCOL = 3;
export function defaultPosixPipe(dataDir, { tmpDir = tmpdir(), uid = process.getuid?.() } = {}) {
  const direct = posix.join(dataDir, 'agentd.sock');
  if (Buffer.byteLength(direct) <= 100) return direct;
  const hash = createHash('sha1').update(dataDir).digest('hex').slice(0, 12);
  const uidTag = uid ?? 'u';
  const fileName = `hbus-${uidTag}-${hash}.sock`;
  const candidate = posix.join(tmpDir, fileName);
  return Buffer.byteLength(candidate) <= 100 ? candidate : posix.join('/tmp', fileName);
}
function defaultWinPipe() {
  if (!process.env.AGENTD_DATA_DIR) return '\\\\.\\pipe\\pi-agentd';
  const hash = createHash('sha1').update(DATA_DIR.toLowerCase()).digest('hex').slice(0, 12);
  return `\\\\.\\pipe\\harness-bus-${hash}`;
}
export const PIPE_NAME = process.env.AGENTD_PIPE || (process.platform === 'win32' ? defaultWinPipe() : defaultPosixPipe(DATA_DIR));
export const PORT = process.env.AGENTD_PORT?.trim() ? Number(process.env.AGENTD_PORT) : null;
export const ENDPOINT_FILE = join(DATA_DIR, 'agentd.endpoint.json');
