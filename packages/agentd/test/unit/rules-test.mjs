import '../lib/isolate.mjs';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { GLOBAL_DIR } from '../../core/base/index.mjs';
import { executorRules, executorRulesFor, getRole, listRoles, removeRole, saveRole } from '../../core/prompts/index.mjs';
import { withTmp } from '../lib/helpers.mjs';
import { check } from '../lib/scheduler.mjs';

console.log('\n=== rules & built-in roles ===\n');

const base = executorRules();
check('executor base rules exist and contain no editor comments', base.length > 100 && !base.includes('<!--'));
check('executor base rules cover boundaries and reporting', base.includes('## 基本边界') && base.includes('## 汇报规范'));
check('executor base rules warn against hanging dev servers', /--watch|tail -f|长驻进程/.test(base));

const roles = listRoles();
const expected = ['architect', 'coder', 'debugger', 'researcher', 'reviewer', 'tester'];
check('six official built-in roles are available', expected.every((id) => roles.some((r) => r.id === id && r.source === 'builtin')), roles.map((r) => r.id).join(', '));

const rev = getRole('reviewer');
check('reviewer role carries name, description, preferred CLI, and prompt', Boolean(rev?.name && rev?.role && rev?.type && rev?.prompt.length > 40));

const composed = executorRulesFor('reviewer');
check('executorRulesFor merges base executor rules with role prompt', composed.includes('## 基本边界') && composed.includes(rev.prompt));

await withTmp('hbus-role-ws-', async (wsTmp) => {
  const wsRoles = join(wsTmp, '.harness-bus', 'roles');
  mkdirSync(wsRoles, { recursive: true });
  writeFileSync(join(wsRoles, 'reviewer.md'), '---\nname: 本地审查员\nrole: 项目专属安全审查\ntype: codex\n---\n\n仅关注本项目鉴权与越权问题。\n', 'utf8');
  const localRev = getRole('reviewer', { cwd: wsTmp });
  check('workspace .harness-bus/roles overrides built-in role with highest precedence', localRev?.source === 'workspace' && localRev?.type === 'codex' && localRev?.prompt.includes('鉴权'));
});

// P1-2: user roles persist strictly inside AGENTD_DATA_DIR/global/roles without mutating built-in contexts/templates
const builtInDir = join(dirname(dirname(dirname(fileURLToPath(import.meta.url)))), 'contexts', 'templates');
const builtInTesterFile = join(builtInDir, 'tester.md');
const builtInTesterBefore = readFileSync(builtInTesterFile, 'utf8');
const userRolesDir = join(GLOBAL_DIR, 'roles');

saveRole({ id: 'p1-custom', name: 'P1 Custom', prompt: 'custom rules' });
check(
  'P1-2: saving custom role writes only into global/roles and never touches contexts/templates',
  existsSync(join(userRolesDir, 'p1-custom.md')) && !existsSync(join(builtInDir, 'p1-custom.md')) && getRole('p1-custom')?.prompt === 'custom rules',
);
saveRole({ id: 'tester', name: 'Overridden Tester', prompt: 'overridden tester rules' });
check(
  'P1-2: overriding built-in role overlays in global/roles while built-in file stays untouched',
  getRole('tester')?.prompt === 'overridden tester rules' && readFileSync(builtInTesterFile, 'utf8') === builtInTesterBefore,
);
removeRole('tester');
check(
  'P1-2: deleting built-in role tombstones in global/roles without deleting built-in source file',
  getRole('tester') === null && !listRoles().some((t) => t.id === 'tester') && existsSync(builtInTesterFile) && readFileSync(builtInTesterFile, 'utf8') === builtInTesterBefore,
);
saveRole({ id: 'tester', name: 'Restored Tester', prompt: 'restored rules' });
check('P1-2: re-saving a deleted built-in role clears its tombstone', getRole('tester')?.prompt === 'restored rules' && listRoles().some((t) => t.id === 'tester'));
removeRole('p1-custom');
check('P1-2: deleting custom role removes its file from global/roles', !existsSync(join(userRolesDir, 'p1-custom.md')) && getRole('p1-custom') === null);

// P1-2b: legacy global/templates/<id>.md is readable as fallback and superseded/removed on saveRole
const legacyDir = join(GLOBAL_DIR, 'templates');
mkdirSync(legacyDir, { recursive: true });
writeFileSync(join(legacyDir, 'legacy-role.md'), '---\nname: Legacy\n---\nOLD LEGACY\n', 'utf8');
const readLegacy = getRole('legacy-role');
const savedFresh = saveRole({ id: 'legacy-role', name: 'Fresh Role', prompt: 'FRESH BODY' });
check(
  'P1-2b: legacy global/templates/<id>.md reads as fallback and is superseded into global/roles on saveRole',
  readLegacy?.prompt === 'OLD LEGACY' &&
    savedFresh.name === 'Fresh Role' &&
    getRole('legacy-role')?.prompt === 'FRESH BODY' &&
    existsSync(join(userRolesDir, 'legacy-role.md')) &&
    !existsSync(join(legacyDir, 'legacy-role.md')),
);
removeRole('legacy-role');

console.log(process.exitCode ? '\n=> ✗ RULES BROKEN' : '\n=> ✓ RULES OK');
process.exit(process.exitCode ?? 0);
