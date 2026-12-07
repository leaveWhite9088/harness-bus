import { existsSync, readdirSync, statSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { GLOBAL_DIR, readTailLines, workspaceDir, workspaceIdsOnDisk } from '../base/index.mjs';
import { forgetProject as forgetJournal } from './journal.mjs';
import { forgetReceipts } from './receipts.mjs';
import { forgetTranscripts } from './transcripts.mjs';

export const RUN_LOG_KEEP_MS = 14 * 24 * 3600 * 1000;

export function pruneRunLogs(runsDir, keepMs = RUN_LOG_KEEP_MS, now = Date.now()) {
  let removed = 0;
  let names = [];
  try {
    names = readdirSync(runsDir);
  } catch {
    return 0;
  }
  for (const name of names) {
    if (!name.endsWith('.log')) continue;
    const file = join(runsDir, name);
    try {
      if (now - statSync(file).mtimeMs > keepMs) {
        unlinkSync(file);
        removed++;
      }
    } catch {
    }
  }
  return removed;
}

export function pruneAllRunLogs(keepMs = RUN_LOG_KEEP_MS, now = Date.now()) {
  const fromWorkspaces = workspaceIdsOnDisk().reduce((sum, id) => sum + pruneRunLogs(join(workspaceDir(id), 'runs'), keepMs, now), 0);
  const fromLegacyProbe = pruneRunLogs(join(GLOBAL_DIR, 'probe', 'runs'), keepMs, now);
  return fromWorkspaces + fromLegacyProbe;
}

export function forgetProject(project) {
  forgetJournal(project);
  forgetReceipts(project);
  forgetTranscripts(project);
}

export function readDaemonLog(lines = 80) {
  const file = join(GLOBAL_DIR, 'agentd.log');
  if (!existsSync(file)) return { file, lines: [] };
  try {
    return { file, lines: readTailLines(file, lines, { maxLines: 1000 }) };
  } catch {
    return { file, lines: [] };
  }
}
