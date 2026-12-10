import { existsSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

const DEFAULT_SKIP = new Set(['node_modules', 'dist', 'dist-pkg', 'data', 'logs']);

export function walkFiles(dir, filterRe, skip = DEFAULT_SKIP) {
  if (!existsSync(dir)) return [];
  const out = [];
  for (const name of readdirSync(dir)) {
    if (skip.has(name)) continue;
    const p = join(dir, name);
    const st = statSync(p);
    if (st.isDirectory()) out.push(...walkFiles(p, filterRe, skip));
    else if (!filterRe || filterRe.test(name)) out.push(p);
  }
  return out;
}

export const stripJsComments = (text) =>
  text
    .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '))
    .replace(/(^|[^:\\])\/\/[^\n]*/g, '$1');

export const stripCssComments = (text) => text.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '));

export function findGraphCycles(graph, resolveNode = (x) => x) {
  const cycles = [];
  const state = new Map();
  const stack = [];
  const dfs = (node) => {
    state.set(node, 1);
    stack.push(node);
    for (const raw of graph.get(node) ?? []) {
      const next = resolveNode(raw);
      if (!next) continue;
      const st = state.get(next) ?? 0;
      if (st === 1) cycles.push([...stack.slice(stack.indexOf(next)), next].join(' -> '));
      else if (st === 0) dfs(next);
    }
    stack.pop();
    state.set(node, 2);
  };
  for (const node of graph.keys()) if ((state.get(node) ?? 0) === 0) dfs(node);
  return cycles;
}
