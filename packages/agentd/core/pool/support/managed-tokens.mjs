import { createHash, randomBytes } from 'node:crypto';

const hashToAgent = new Map();
const agentToHashes = new Map();

function hashToken(rawToken) {
  return createHash('sha256').update(rawToken).digest('hex');
}

export function issueManagedToken(agentName) {
  const name = String(agentName ?? '').trim();
  if (!name) throw new Error('agentName is required to issue managed token');
  const token = randomBytes(24).toString('hex');
  const digest = hashToken(token);
  hashToAgent.set(digest, name);
  let set = agentToHashes.get(name);
  if (!set) {
    set = new Set();
    agentToHashes.set(name, set);
  }
  set.add(digest);
  return { token };
}

export function revokeManagedTokens(agentName) {
  const name = String(agentName ?? '').trim();
  if (!name) return 0;
  const set = agentToHashes.get(name);
  if (!set) return 0;
  for (const digest of set) hashToAgent.delete(digest);
  agentToHashes.delete(name);
  return set.size;
}

export function resolveManagedToken(rawToken) {
  if (typeof rawToken !== 'string' || !rawToken) return null;
  return hashToAgent.get(hashToken(rawToken)) ?? null;
}
