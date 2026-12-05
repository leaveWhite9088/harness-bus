export { AcpClient } from './acp/index.mjs';
export { buildInstance, listInstances } from './instances.mjs';
export { probeEffort, probeModels, probeThread } from './probe.mjs';
export { aliveCount, assertProcessLimit, ensureProcessSlot, getAgent, maxProcesses, pickIdleEvictionVictim, pool, withStartLock } from './registry.mjs';
export { canCompact, contextOf, forgetProject, formatMetrics, injectionFor, isCompactCommand, issueManagedToken, resolveManagedToken, revokeManagedTokens, saved, seedContexts, unmarkEphemeral } from './support/index.mjs';
