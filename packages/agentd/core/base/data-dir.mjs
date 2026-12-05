import { cpSync, existsSync, mkdirSync, readdirSync, renameSync, rmSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

export const DATA_DIR = process.env.AGENTD_DATA_DIR ? resolve(process.env.AGENTD_DATA_DIR) : join(homedir(), '.harness-bus');
export const GLOBAL_DIR = join(DATA_DIR, 'global');
export const WORKSPACES_DIR = join(DATA_DIR, 'workspaces');

export const PROJECT_SEP = '~';

const safe = (s) => {
  const t = String(s).replace(/[^\w.@-]/g, '_');
  return t === '.' || t === '..' || t === '' ? '_' : t;
};

export const projectIdOf = (name) => String(name).split(PROJECT_SEP)[0];

export const instanceIdOf = (name) => {
  const s = String(name);
  const i = s.indexOf(PROJECT_SEP);
  return i < 0 ? s : s.slice(i + PROJECT_SEP.length);
};

export const workspaceDir = (workspaceId) => join(WORKSPACES_DIR, safe(workspaceId));

export function workspacePath(name, ...parts) {
  return join(workspaceDir(projectIdOf(name)), ...parts);
}

export function workspaceIdsOnDisk() {
  try {
    return readdirSync(WORKSPACES_DIR).filter((n) => {
      try {
        return statSync(join(WORKSPACES_DIR, n)).isDirectory();
      } catch {
        return false;
      }
    });
  } catch {
    return [];
  }
}

export const ensureDir = (dir) => mkdirSync(dir, { recursive: true });

function moveTree(src, dst) {
  if (!existsSync(dst)) {
    try {
      renameSync(src, dst);
      return;
    } catch {
      cpSync(src, dst, { recursive: true, force: false, errorOnExist: false });
      rmSync(src, { recursive: true, force: true });
      return;
    }
  }
  const srcStat = statSync(src);
  const dstStat = statSync(dst);
  if (srcStat.isDirectory() && dstStat.isDirectory()) {
    for (const child of readdirSync(src)) {
      moveTree(join(src, child), join(dst, child));
    }
    try {
      if (readdirSync(src).length === 0) rmSync(src, { recursive: true, force: true });
    } catch {
    }
  }
}

// One-time idempotent migration from legacy `<DATA_DIR>/projects/<wsId>/*` into `<DATA_DIR>/workspaces/<wsId>/*`.
export function migrateLegacyProjectsDir() {
  const legacyDir = join(DATA_DIR, 'projects');
  if (!existsSync(legacyDir)) return { migrated: 0 };
  let migrated = 0;
  try {
    for (const name of readdirSync(legacyDir)) {
      const src = join(legacyDir, name);
      try {
        if (!statSync(src).isDirectory()) continue;
        const dst = workspaceDir(name);
        ensureDir(dst);
        for (const child of readdirSync(src)) {
          moveTree(join(src, child), join(dst, child));
        }
        if (readdirSync(src).length === 0) rmSync(src, { recursive: true, force: true });
        migrated += 1;
      } catch {
      }
    }
    if (existsSync(legacyDir) && readdirSync(legacyDir).length === 0) {
      rmSync(legacyDir, { recursive: true, force: true });
    }
  } catch {
  }
  return { migrated };
}
