import { providerOps } from './providers.mjs';
import { runOps } from './run.mjs';
import { systemOps } from './system.mjs';
import { threadOps } from './threads.mjs';

export function buildOps(ctx) {
  const ops = Object.create(null);
  for (const part of [threadOps(ctx), runOps(ctx), providerOps(ctx), systemOps(ctx)]) {
    for (const [name, fn] of Object.entries(part)) {
      if (Object.hasOwn(ops, name)) throw new Error(`operation "${name}" is defined twice`);
      ops[name] = fn;
    }
  }
  return Object.assign(Object.create(null), ops);
}
