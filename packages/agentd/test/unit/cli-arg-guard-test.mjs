import '../lib/isolate.mjs';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { walkFiles } from '../lib/source-scan.mjs';

const { helpText, runCli } = await import('../../cli/index.mjs');
const { BOOL_FLAGS, COMMAND_SPECS, KNOWN_FLAGS, QUEUE_SUBCOMMAND_LIMITS, VALUE_FLAGS, maxPositionals, parseArgv } =
  await import('../../cli/common.mjs');
const { check } = await import('../lib/scheduler.mjs');

const ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
const CLI_DIR = join(ROOT, 'cli');

console.log('\n=== hbus CLI unknown-argument & per-command guards ===\n');

async function capture(argv) {
  const out = [];
  const err = [];
  const io = { out: (s) => out.push(String(s)), err: (s) => err.push(String(s)) };
  const code = await runCli(argv, io);
  return { code, out: out.join('\n'), err: err.join('\n') };
}

// 1. Rejections must be loud, exit non-zero, and point at the right top-level command.
// Tuple format: [name, argv, code, errHas, errNot?, outHas?]
const cases = [
  ['doctor rejects a stray positional and points at the top-level command', ['doctor', 'stop'], 2, ['未知参数', '"stop"', 'hbus stop']],
  ['doctor rejects an unknown flag instead of reporting a missing value', ['doctor', '--stop'], 2, ['未知参数', '--stop'], ['缺少取值']],
  ['doctor rejects an unknown flag that carries a value (used to be silently ignored)', ['doctor', '--stop=1'], 2, ['未知参数', '--stop']],
  ['doctor rejects valid flags that belong to other commands (e.g. --reset, --wait)', ['doctor', '--reset'], 2, ['不支持参数', '--reset']],
  ['doctor rejects value flags belonging to other commands instead of claiming missing value', ['doctor', '--wait'], 2, ['不支持参数', '--wait'], ['缺少取值']],
  ['restart rejects --force / --json per its own help spec', ['restart', '--force'], 2, ['不支持参数', '--force']],
  ['stop rejects --all belonging to ps/init', ['stop', '--all'], 2, ['不支持参数', '--all']],
  ['list rejects --model belonging to run/models', ['list', '--model', 'gpt-5'], 2, ['不支持参数', '--model']],
  ['update alias rejects stray positionals just like upgrade', ['update', 'bogus'], 2, ['未知参数', '"bogus"']],
  ['unknown short flags (-m, -a, -t) are rejected instead of swallowed into prompt/positionals', ['run', '-m', 'gpt-5', 'hello'], 2, ['未知短参数', '-m']],
  ['list rejects unknown short flag -a cleanly as short flag', ['list', '-a'], 2, ['未知短参数', '-a']],
  ['doctor --probe still takes exactly one CLI name', ['doctor', '--probe', 'codex', 'extra'], 2, ['未知参数', '"extra"']],
  ['doctor --probe --cli codex rejects an extra positional', ['doctor', '--probe', '--cli', 'codex', 'extra'], 2, ['未知参数', '"extra"']],
  ['list rejects stray positionals', ['list', 'bogus'], 2, ['未知参数', '"bogus"']],
  ['ps rejects unknown flags', ['ps', '--bogusflag'], 2, ['未知参数', '--bogusflag']],
  ['version rejects stray positionals', ['version', 'bogus'], 2, ['未知参数']],
  ['help reports an unknown topic with exit 2 and prints global help', ['help', 'bogus'], 2, ['未知帮助主题'], [], ['hbus list']],
  ['doctor --help prints doctor-specific help even when extra args are present', ['doctor', 'extra', '--help'], 0, [], [], ['hbus doctor', '--probe', 'hbus stop']],
  ['known subcommand help still works', ['help', 'provider'], 0, [], [], ['hbus provider']],
  ['models rejects a second positional or extra positional when --cli is given', ['models', '--cli', 'codex', 'extra'], 2, ['未知参数', '"extra"']],
  ['tail rejects an extra positional when --job is already provided', ['tail', '--job', 'job-1', 'extra'], 2, ['未知参数', '"extra"']],
  ['cancel rejects a second positional', ['cancel', 'job-1', 'extra'], 2, ['未知参数']],
  ['cancel --remove refuses conflicting session selectors', ['cancel', '--remove', '--topic', 'api', '--thread', 'ws~docs'], 2, ['参数冲突', '--topic', '--thread']],
  ['tail never ignores a topic when given a job', ['tail', '--job', 'job-1', '--topic', 'api'], 2, ['参数冲突', '--job', '--topic']],
  ['run --reset requires one unambiguous target', ['run', '--reset', '--topic', 'api', '--thread', 'ws~docs'], 2, ['参数冲突', '--topic', '--thread']],
  ['run rejects a blank session target', ['run', '--topic', '   '], 2, ['--topic', '缺少取值']],
  ['remove never falls back to the current project for an empty -C', ['thread', 'remove', 'api', '-C='], 2, ['--cwd', '缺少取值']],
  ['remove rejects two different workspaces across long and short options', ['thread', 'remove', 'api', '--cwd', 'a', '-C=b'], 2, ['参数冲突', '--cwd']],
  ['remove rejects two different topic values', ['thread', 'remove', '--topic', 'api', '--topic=docs'], 2, ['参数冲突', '--topic']],
  ['remove rejects a job id and a session key together', ['thread', 'remove', '--jobId', 'one', '--thread', 'ws~api'], 2, ['参数冲突', '--jobId', '--thread']],
  ['queue clear never ignores a supplied job id', ['thread', 'queue', 'clear', 'api', '--job', 'one'], 2, ['--job', '全部排队任务', 'hbus cancel']],
  ['queue list rejects job aliases', ['thread', 'queue', '--topic', 'api', '--jobId', 'one'], 2, ['--jobId', 'hbus tail']],
  ['queue promote rejects multiple job aliases', ['thread', 'queue', 'promote', 'api', '--job', 'one', '--jobId', 'two'], 2, ['参数冲突', '--job', '--jobId']],
  ['provider list rejects a second positional', ['provider', 'list', 'extra'], 2, ['未知参数']],
  ['provider show rejects a third positional', ['provider', 'show', 'someid', 'extra'], 2, ['未知参数', '"extra"']],
  ['role show rejects a third positional', ['role', 'show', 'someid', 'extra'], 2, ['未知参数']],
  ['thread show rejects a third positional or extra positional with --topic', ['thread', 'show', '--topic', 'api-fix', 'extra'], 2, ['未知参数', '"extra"']],
  ['thread queue promote allows topic + jobId but rejects extra positional even with --topic', ['thread', 'queue', 'promote', '--topic', 'api-fix', 'job-1', 'extra'], 2, ['未知参数', '"extra"']],
];

for (const [name, argv, code, errHas = [], errNot = [], outHas = []] of cases) {
  const r = await capture(argv);
  const ok =
    r.code === code &&
    errHas.every((s) => r.err.includes(s)) &&
    errNot.every((s) => !r.err.includes(s)) &&
    outHas.every((s) => r.out.includes(s));
  check(name, ok, JSON.stringify({ argv, code: r.code, err: r.err.slice(0, 240), out: r.out.slice(0, 160) }));
}

// 1b. `--` lets callers pass literal `-x` tokens as positionals without triggering short-flag rejection
{
  const parsed = parseArgv(['run', '--', '-m', 'literal']);
  check(
    'parseArgv preserves -m as positional after -- terminator',
    parsed.unknownShortFlags.length === 0 && parsed.positionals.join('|') === 'run|-m|literal',
    JSON.stringify(parsed),
  );
}

// 2. Global help lists lifecycle commands as top-level entries and accurately describes uninstall.
{
  const help = helpText();
  const doctorLine = help.split('\n').find((l) => l.includes('hbus doctor')) ?? '';
  check(
    'global help lists lifecycle commands as their own top-level entries',
    /^\s*hbus logs \[--lines <N>\]/m.test(help) &&
      /^\s*hbus stop\b/m.test(help) &&
      !/\|\s*logs/.test(doctorLine) &&
      !help.includes('卸载 hbus（'),
    JSON.stringify({ doctorLine }),
  );
}

// 3. Commands that legitimately take many positionals must stay uncapped.
{
  check(
    'prompt-taking and list-taking commands keep every positional',
    maxPositionals('run', ['a', 'b', 'c']) === undefined &&
      maxPositionals('fanout', ['a', 'b']) === undefined &&
      maxPositionals('wait', ['job-1', 'job-2']) === undefined &&
      maxPositionals('auth', ['claude', 'codex']) === undefined &&
      maxPositionals('role', ['add', 'auditor', 'prompt', 'text']) === undefined,
    JSON.stringify({
      run: maxPositionals('run', ['a', 'b', 'c']),
      fanout: maxPositionals('fanout', ['a', 'b']),
      wait: maxPositionals('wait', ['job-1', 'job-2']),
      auth: maxPositionals('auth', ['claude', 'codex']),
      roleAdd: maxPositionals('role', ['add', 'auditor', 'prompt', 'text']),
    }),
  );
  check(
    'thread queue arity follows its subcommand and adjusts for --topic/--job flags',
    maxPositionals('thread', ['queue', 'topic']) === 2 &&
      maxPositionals('thread', ['queue', 'list', 'topic']) === 3 &&
      maxPositionals('thread', ['queue', 'promote', 'topic', 'job-1']) === 4 &&
      maxPositionals('thread', ['queue', 'promote', 'job-1'], { topic: 'api-fix' }) === 3,
    JSON.stringify({
      bare: maxPositionals('thread', ['queue', 'topic']),
      list: maxPositionals('thread', ['queue', 'list', 'topic']),
      promote: maxPositionals('thread', ['queue', 'promote', 'topic', 'job-1']),
      promoteTopic: maxPositionals('thread', ['queue', 'promote', 'job-1'], { topic: 'api-fix' }),
    }),
  );
  check(
    'unknown subcommands are left to their handler',
    maxPositionals('provider', ['bogus', 'x']) === undefined &&
      maxPositionals('role', ['bogus', 'x']) === undefined &&
      maxPositionals('thread', ['bogus', 'x']) === undefined,
    'unknown sub must not be capped so the handler can report it',
  );
}

// 4. Drift guard: every subcommand literal in handlers and every flag in COMMAND_SPECS must stay aligned.
{
  const subsOf = (file, name) => {
    const src = readFileSync(join(CLI_DIR, file), 'utf8');
    return new Set([...src.matchAll(new RegExp(`${name} === '([a-zA-Z][a-zA-Z0-9-]*)'`, 'g'))].map((m) => m[1]));
  };

  const providerSubs = subsOf('provider.mjs', 'sub');
  const uncoveredProvider = [...providerSubs].filter((s) => !(s in COMMAND_SPECS.provider.subcommands)).sort();
  check('every provider subcommand has a positional limit', uncoveredProvider.length === 0, JSON.stringify(uncoveredProvider));

  const toolSubs = subsOf('tool.mjs', 'sub');
  const uncoveredTool = [...toolSubs].filter((s) => !(s in COMMAND_SPECS.tool.subcommands)).sort();
  check('every tool subcommand has a positional limit', uncoveredTool.length === 0, JSON.stringify(uncoveredTool));

  const manageSubs = subsOf('manage.mjs', 'sub');
  const covered = new Set([...Object.keys(COMMAND_SPECS.thread.subcommands), ...Object.keys(COMMAND_SPECS.role.subcommands), 'add', 'save', 'edit']);
  const uncoveredManage = [...manageSubs].filter((s) => !covered.has(s)).sort();
  check('every thread/role subcommand has a positional limit or takes prompt text', uncoveredManage.length === 0, JSON.stringify(uncoveredManage));

  const queueSubs = subsOf('manage.mjs', 'qSub');
  const uncoveredQueue = [...queueSubs].filter((s) => !(s in QUEUE_SUBCOMMAND_LIMITS)).sort();
  check('every thread queue subcommand has a positional limit', uncoveredQueue.length === 0, JSON.stringify(uncoveredQueue));

  const badSpecFlags = [];
  for (const [cmd, spec] of Object.entries(COMMAND_SPECS)) {
    for (const f of spec.flags) {
      if (!KNOWN_FLAGS.has(f)) badSpecFlags.push(`${cmd}:${f}`);
    }
  }
  check('every flag declared in COMMAND_SPECS exists in KNOWN_FLAGS', badSpecFlags.length === 0, JSON.stringify(badSpecFlags));
}

// 5. Every top-level command must answer --help with its own usage instead of the global help.
{
  const { subHelpText } = await import('../../cli/help.mjs');
  const listed = [...new Set([...helpText().matchAll(/^ {2}hbus ([a-z]+)/gm)].map((m) => m[1]))];
  const required = [...new Set([...listed, 'version', 'help'])];

  const missing = required.filter((c) => subHelpText(c) === null);
  check('every top-level command has its own help text', missing.length === 0, JSON.stringify({ required, missing }));

  const missingSpec = required.filter((c) => !(c in COMMAND_SPECS));
  check('every help-listed top-level command is declared in COMMAND_SPECS', missingSpec.length === 0, JSON.stringify({ required, missingSpec }));

  const notOwnHelp = [];
  for (const c of required) {
    const r = await capture([c, '--help']);
    if (r.code !== 0 || !r.out.includes(`hbus ${c}`)) notOwnHelp.push(c);
  }
  check('hbus <command> --help prints that command usage', notOwnHelp.length === 0, JSON.stringify(notOwnHelp));

  const viaTopic = [];
  for (const c of required) {
    const r = await capture(['help', c]);
    if (r.code !== 0 || !r.out.includes(`hbus ${c}`)) viaTopic.push(c);
  }
  check('hbus help <command> prints that command usage', viaTopic.length === 0, JSON.stringify(viaTopic));
}

// 6. Drift guard: every flag the CLI reads must be declared in KNOWN_FLAGS and at least one command spec.
{
  const read = new Set();
  for (const file of walkFiles(CLI_DIR, /\.mjs$/)) {
    const src = readFileSync(file, 'utf8');
    for (const m of src.matchAll(/flags\.([A-Za-z_][A-Za-z0-9_]*)/g)) read.add(m[1]);
    for (const m of src.matchAll(/flags\['([a-zA-Z0-9_-]+)'\]/g)) read.add(m[1]);
  }

  const undeclared = [...read].filter((n) => !KNOWN_FLAGS.has(n)).sort();
  check(
    'every flag read by the CLI is declared in BOOL_FLAGS or VALUE_FLAGS',
    undeclared.length === 0,
    JSON.stringify({ undeclared, readCount: read.size }),
  );

  const specFlagUnion = new Set(['help', 'version']);
  for (const spec of Object.values(COMMAND_SPECS)) {
    for (const f of spec.flags) specFlagUnion.add(f);
  }
  const missingFromSpecs = [...read].filter((n) => !specFlagUnion.has(n)).sort();
  check('every flag read by the CLI is allowed by at least one command in COMMAND_SPECS', missingFromSpecs.length === 0, JSON.stringify(missingFromSpecs));

  const overlap = [...VALUE_FLAGS].filter((n) => BOOL_FLAGS.has(n)).sort();
  check('no flag is declared as both boolean and value-taking', overlap.length === 0, JSON.stringify(overlap));

  const unreadBools = [...BOOL_FLAGS].filter((n) => !read.has(n)).sort();
  check('every declared boolean flag is actually read somewhere', unreadBools.length === 0, JSON.stringify(unreadBools));
}
