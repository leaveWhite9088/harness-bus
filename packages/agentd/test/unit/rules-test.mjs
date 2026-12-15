import '../lib/isolate.mjs';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { GLOBAL_DIR } from '../../core/base/index.mjs';
import { formatList } from '../../cli/format.mjs';
import { parseRoleMarkdown } from '../../cli/manage.mjs';
import { executorRules, executorRulesFor, getRole, listRoles, removeRole, saveRole } from '../../core/prompts/index.mjs';
import { withTmp } from '../lib/helpers.mjs';
import { check } from '../lib/scheduler.mjs';

console.log('\n=== rules & built-in roles ===\n');

const base = executorRules();
check('executor base rules exist and contain no editor comments', base.length > 100 && !base.includes('<!--'));
check('executor base rules cover boundaries and reporting', base.includes('## 基本边界') && base.includes('## 汇报规范'));
check('executor base rules warn against hanging dev servers', /--watch|tail -f|长驻进程/.test(base));

const roles = listRoles();
const expected = ['advisor', 'architect', 'coder', 'debugger', 'researcher', 'reviewer', 'tester'];
check('seven official built-in roles are available', expected.every((id) => roles.some((r) => r.id === id && r.source === 'builtin')), roles.map((r) => r.id).join(', '));

const rev = getRole('reviewer');
const adv = getRole('advisor');
const resRole = getRole('researcher');
check('reviewer role carries name, description, preferred CLI, cautions, and prompt', Boolean(rev?.name && rev?.role && rev?.type && rev?.cautions && rev?.prompt.length > 40));
check(
  'advisor built-in role omits preset type/model, enforces read-only independent review, and carries dispatch cautions',
  Boolean(adv && adv.source === 'builtin' && !adv.type && !adv.model && adv.cautions?.length > 10 && adv.prompt.includes('严格只读') && adv.prompt.includes('反例')),
  JSON.stringify(adv),
);
check(
  'researcher built-in role keeps kimi default and covers literature/experiment source verification',
  Boolean(resRole && resRole.name === '资料与代码调研员' && resRole.type === 'kimi' && resRole.prompt.includes('实验记录')),
  JSON.stringify(resRole),
);
check('all seven built-in roles carry concise dispatch cautions', expected.every((id) => Boolean(getRole(id)?.cautions?.length > 10)));

const composed = executorRulesFor('reviewer');
check('executorRulesFor merges base executor rules with role prompt', composed.includes('## 基本边界') && composed.includes(rev.prompt));
check('executorRulesFor keeps dispatcher cautions out of executor system prompt', !composed.includes(rev.cautions));
check(
  'executor base rules enforce evaluation integrity and separate verified facts from unverified claims',
  base.includes('## 实验与评测纪律') && base.includes('不得修改评测脚本') && base.includes('失败样本') && base.includes('尚未验证') && base.includes('直接影响结果的问题'),
);

const listRendered = formatList({ clis: ['codex'], roles });
check('formatList renders role dispatch cautions for the coordinator', listRendered.includes('派活注意:') && listRendered.includes(rev.cautions));

const parsedRole = parseRoleMarkdown('---\nname: 盲审员\nrole: 独立核查\ncautions: 隐去主控观点并只给原始材料\ntype: codex\n---\n\n只读检查。\n', { filePath: '/tmp/blind-check.md' });
check('parseRoleMarkdown extracts cautions from YAML frontmatter', parsedRole.id === 'blind-check' && parsedRole.cautions === '隐去主控观点并只给原始材料');
check('parseRoleMarkdown returns undefined cautions when key is omitted and empty string when explicitly blank', parseRoleMarkdown('---\nname: 简洁\n---\n\n正文\n').cautions === undefined && parseRoleMarkdown('---\nname: 简洁\ncautions:\n---\n\n正文\n').cautions === '');

await withTmp('hbus-role-ws-', async (wsTmp) => {
  const wsRoles = join(wsTmp, '.harness-bus', 'roles');
  mkdirSync(wsRoles, { recursive: true });
  writeFileSync(join(wsRoles, 'reviewer.md'), '\uFEFF---  \r\nname: 本地审查员\r\nrole: 项目专属安全审查\r\ncautions: "只给鉴权相关文件，隐藏主控结论_ONLY_COORDINATOR"\r\ntype: codex\r\n--- \r\n\r\n仅关注本项目鉴权与越权问题。\r\n', 'utf8');
  const localRev = getRole('reviewer', { cwd: wsTmp });
  const localComposed = executorRulesFor('reviewer', { cwd: wsTmp });
  check('workspace .harness-bus/roles parses BOM/trailing-space/CRLF frontmatter cleanly and overrides cautions', localRev?.source === 'workspace' && localRev?.type === 'codex' && localRev?.cautions === '只给鉴权相关文件，隐藏主控结论_ONLY_COORDINATOR' && localRev?.prompt === '仅关注本项目鉴权与越权问题。');
  check('executorRulesFor keeps BOM/CRLF workspace cautions out of executor system prompt', localComposed.includes('仅关注本项目鉴权与越权问题。') && !localComposed.includes('ONLY_COORDINATOR'));
});

// P1-2: user roles persist strictly inside AGENTD_DATA_DIR/global/roles without mutating built-in contexts/templates
const builtInDir = join(dirname(dirname(dirname(fileURLToPath(import.meta.url)))), 'contexts', 'templates');
const builtInTesterFile = join(builtInDir, 'tester.md');
const builtInTesterBefore = readFileSync(builtInTesterFile, 'utf8');
const userRolesDir = join(GLOBAL_DIR, 'roles');

saveRole({ id: 'p1-custom', name: 'P1 Custom', cautions: '仅给最小复现样本', prompt: 'custom rules' });
check(
  'P1-2: saving custom role writes only into global/roles and never touches contexts/templates',
  existsSync(join(userRolesDir, 'p1-custom.md')) && !existsSync(join(builtInDir, 'p1-custom.md')) && getRole('p1-custom')?.prompt === 'custom rules' && getRole('p1-custom')?.cautions === '仅给最小复现样本',
);
saveRole({ id: 'p1-custom', name: 'P1 Custom Updated', prompt: 'updated rules' });
check(
  'P1-2c: saveRole preserves existing cautions when caller omits cautions field',
  getRole('p1-custom')?.cautions === '仅给最小复现样本' && getRole('p1-custom')?.prompt === 'updated rules',
);
saveRole({ id: 'p1-custom', name: 'P1 Custom Cleared', cautions: '', prompt: 'cleared rules' });
check(
  'P1-2d: saveRole clears cautions when empty string is explicitly provided',
  getRole('p1-custom')?.cautions === '' && !readFileSync(join(userRolesDir, 'p1-custom.md'), 'utf8').includes('cautions:'),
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
