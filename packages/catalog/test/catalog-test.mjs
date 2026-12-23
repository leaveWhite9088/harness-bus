import { join, resolve } from 'node:path';
import {
  CLI_SPECS,
  CLI_TYPES,
  DEFAULT_CLI_ORDER,
  PLATFORM_DEPS_BYPASS_ENV_KEYS,
  SHOWCASE_ORDER,
  binaryEnvOverridesFor,
  buildSkillTargetSpecs,
  cliBinaryDirs,
  cliCapabilityGroups,
  cliHeadlineVersion,
  cliNodeModuleDirs,
  describeCliInstall,
  detectModelFamily,
  getCliSpec,
  platformDepsBypassEnvFor,
  resolveDirSpec,
} from '../index.mjs';

let failed = 0;
const check = (name, ok, detail = '') => {
  console.log(`  ${ok ? '✓' : '✗'} ${name}${ok || !detail ? '' : `  (${detail})`}`);
  if (!ok) failed += 1;
};

console.log('\n=== catalog ===\n');

check('CLI_SPECS has unique types and matches CLI_TYPES', CLI_SPECS.length === 15 && new Set(CLI_TYPES).size === CLI_SPECS.length, CLI_TYPES.join(','));
check(
  'DEFAULT_CLI_ORDER covers CLI_TYPES exactly with zero duplicates',
  DEFAULT_CLI_ORDER.length === CLI_TYPES.length &&
    new Set(DEFAULT_CLI_ORDER).size === CLI_TYPES.length &&
    CLI_TYPES.every((t) => DEFAULT_CLI_ORDER.includes(t)),
  DEFAULT_CLI_ORDER.join(','),
);
check(
  'CLI_SPECS are deeply frozen against accidental caller mutation',
  Object.isFrozen(CLI_SPECS) &&
    Object.isFrozen(getCliSpec('codex').auth) &&
    Object.isFrozen(getCliSpec('codex').auth.envKeys) &&
    Object.isFrozen(getCliSpec('stepcode').binaryMatch.preferDirs),
);
check(
  'every driver has identity and theme metadata; installable CLIs also declare login, skill and verification',
  CLI_SPECS.every(
    (c) =>
      c.type &&
      c.label &&
      c.description &&
      c.authHint &&
      c.theme?.light?.bg &&
      c.theme?.light?.ink &&
      c.theme?.dark?.bg &&
      c.theme?.dark?.ink &&
      (c.install?.kind === 'service' || (
        c.auth?.login && c.auth?.dir && c.skill?.dir && c.skill?.verified?.on && c.verified?.on &&
        (c.packages.length > 0 || c.binaries.length > 0)
      )),
  ),
);

const omicos = getCliSpec('omicos');
const service = describeCliInstall(omicos);
check(
  'OmicOS connects only to an existing service with both environment settings and no CLI, login, provider, skill or version',
  CLI_TYPES.at(-1) === 'omicos' && DEFAULT_CLI_ORDER.at(-1) === 'omicos' &&
    omicos.install?.kind === 'service' && service.kind === 'service' &&
    omicos.install.requiredEnv.join() === 'HBUS_OMICOS_URL,HBUS_OMICOS_PROCESS_ID' &&
    omicos.install.requiredEnv.every((key) => service.installHint.includes(key)) &&
    !omicos.skill && !omicos.provider && !omicos.auth?.login && !omicos.auth?.dir &&
    service.packages.length === 0 && service.binaries.length === 0 && service.providerProtocols.length === 0 &&
    service.installCommand === null && service.latestCommand === null && service.login === null &&
    service.verified === null && describeCliInstall({ ...omicos, verified: {} }).verified === null &&
    cliHeadlineVersion(omicos).version === null,
);
check(
  'OmicOS requires read-only prompt rules, strict resume, no replay, no model or effort selection and no compact',
  omicos.capabilities.access === 'read_only' && omicos.capabilities.rules === 'prompt' &&
    omicos.capabilities.strictResume === true && omicos.capabilities.replayPrompt === false &&
    omicos.capabilities.modelSwitch === false && omicos.capabilities.effort === false && omicos.capabilities.compact === null,
);

check(
  'platformDepsBypassEnvFor and binaryEnvOverridesFor expose Codex bypass keys cleanly',
  platformDepsBypassEnvFor('@openai/codex').join(',') === 'CODEX_PATH,CODEX_BINARY_PATH' &&
    platformDepsBypassEnvFor('unknown-pkg').length === 0 &&
    binaryEnvOverridesFor('codex').join(',') === 'CODEX_PATH,CODEX_BINARY_PATH' &&
    binaryEnvOverridesFor('agy').length === 0 &&
    PLATFORM_DEPS_BYPASS_ENV_KEYS.includes('CODEX_PATH') &&
    PLATFORM_DEPS_BYPASS_ENV_KEYS.includes('CODEX_BINARY_PATH'),
  JSON.stringify(PLATFORM_DEPS_BYPASS_ENV_KEYS),
);

check(
  'catalog declares supportsMaxOutputs accurately and read-only status env flags for kimi/grok/stepcode',
  ['mcode', 'dsh', 'opencode', 'claude', 'pi', 'stepcode'].every((t) => getCliSpec(t).provider?.supportsMaxOutputs === true) &&
    ['codex', 'kimi', 'grok'].every((t) => getCliSpec(t).provider?.supportsMaxOutputs === false) &&
    getCliSpec('kimi').auth.status.env?.KIMI_CODE_NO_AUTO_UPDATE === '1' &&
    getCliSpec('grok').auth.status.env?.GROK_DISABLE_AUTOUPDATER === '1' &&
    getCliSpec('grok').auth.status.env?.GROK_TELEMETRY_ENABLED === '0' &&
    getCliSpec('stepcode').auth.status.env?.STEPCODE_DISABLE_UPDATE_CHECK === '1' &&
    getCliSpec('stepcode').auth.status.env?.STEPCODE_DISABLE_TELEMETRY === '1',
);

check(
  'cliBinaryDirs preserves platform-specific candidate binary order',
  (() => {
    const win = cliBinaryDirs({ LOCALAPPDATA: 'C:/LocalApp' }, 'C:/Users/me', 'win32');
    const posix = cliBinaryDirs({}, '/home/me', 'darwin');
    return (
      win.length === 3 &&
      win[0] === join('C:/LocalApp', 'agy', 'bin') &&
      win[1] === join('C:/Users/me', '.grok', 'bin') &&
      win[2] === join('C:/Users/me', '.stepcode', 'bin') &&
      posix.length === 2 &&
      posix[0] === join('/home/me', '.grok', 'bin') &&
      posix[1] === join('/home/me', '.stepcode', 'bin')
    );
  })(),
);

check(
  'cliNodeModuleDirs resolves per-platform CLI prefix node_modules directories',
  (() => {
    const mac = cliNodeModuleDirs({}, '/Users/me', 'darwin');
    const win = cliNodeModuleDirs({}, 'C:/Users/me', 'win32');
    return (
      mac.includes(join('/Users/me', '.minimax-code', 'lib', 'node_modules')) &&
      win.includes(join('C:/Users/me', '.minimax-code', 'node_modules'))
    );
  })(),
);

check(
  'resolveDirSpec supports env overrides, subdir mode, parent mode, and resolve mode',
  resolveDirSpec(getCliSpec('stepcode').auth.dir, { STEP_CODING_AGENT_DIR: join('/tmp/sc', 'agent') }, '/home/me', { resolveEnv: true }) === resolve('/tmp/sc') &&
    resolveDirSpec(getCliSpec('stepcode').skill.dir, { STEP_CODING_AGENT_DIR: join('/tmp/sc', 'agent') }, '/home/me') === resolve('/tmp/sc', 'agent') &&
    resolveDirSpec(getCliSpec('opencode').auth.dir, { XDG_DATA_HOME: '/tmp/xdg' }, '/home/me', { resolveEnv: true }) === resolve('/tmp/xdg', 'opencode') &&
    resolveDirSpec(getCliSpec('qoder').auth.dir, { QODER_CONFIG_DIR: '/tmp/q', QODER_HOME: '/tmp/wrong' }, '/home/me', { resolveEnv: true }) === resolve('/tmp/q'),
);

check(
  'buildSkillTargetSpecs generates all 15 targets with dynamic skillName, legacy agy migration, and verified provenance',
  (() => {
    const targets = buildSkillTargetSpecs('/home/me', {});
    const customTargets = buildSkillTargetSpecs('/home/me', {}, 'custom-skill');
    const agy = targets.find((t) => t.id === 'agy');
    const agyCustom = customTargets.find((t) => t.id === 'agy');
    const pi = targets.find((t) => t.id === 'pi');
    const doubao = targets.find((t) => t.id === 'doubao');
    const codebuddy = targets.find((t) => t.id === 'codebuddy');
    const zcode = targets.find((t) => t.id === 'zcode');
    return (
      targets.length === 15 &&
      targets[0].id === 'shared' &&
      targets[0].alwaysInstall === true &&
      CLI_SPECS.every((c) => targets.some((x) => x.id === c.type) === Boolean(c.skill)) &&
      agy?.skillDir === join('/home/me', '.gemini', 'config', 'skills', 'harness-bus') &&
      agy?.legacy?.skillDir === join('/home/me', '.gemini', 'antigravity', 'skills', 'harness-bus') &&
      agyCustom?.legacy?.skillDir === join('/home/me', '.gemini', 'antigravity', 'skills', 'custom-skill') &&
      pi?.detectDir === join('/home/me', '.pi') &&
      pi?.skillDir === join('/home/me', '.pi', 'agent', 'skills', 'harness-bus') &&
      doubao?.skillDir === join('/home/me', 'Doubao', 'skills', 'harness-bus') &&
      codebuddy?.skillDir === join('/home/me', '.codebuddy', 'skills', 'harness-bus') &&
      zcode?.skillDir === join('/home/me', '.zcode', 'skills', 'harness-bus')
    );
  })(),
);

check(
  'describeCliInstall derives npm/binary install metadata and provider protocols cleanly',
  (() => {
    const claude = describeCliInstall(getCliSpec('claude'));
    const grok = describeCliInstall(getCliSpec('grok'));
    return (
      claude?.kind === 'npm' &&
      claude.installCommand.includes('@anthropic-ai/claude-code@') &&
      claude.providerProtocols.join(',') === 'anthropic' &&
      grok?.kind === 'binary' &&
      grok.installCommand === null &&
      grok.providerProtocols.join(',') === 'openai,anthropic'
    );
  })(),
);

check(
  'detectModelFamily recognizes deepseek, zai/glm, and qwen families cleanly',
  detectModelFamily('deepseek-reasoner') === 'deepseek' &&
    detectModelFamily('glm-5') === 'zai' &&
    detectModelFamily('zhipu/glm-4.7') === 'zai' &&
    detectModelFamily('builtin:bigmodel-coding-plan\\GLM-5.3') === 'zai' &&
    detectModelFamily('qwen3-coder') === 'qwen' &&
    detectModelFamily('gpt-5') === null,
);

const groups = cliCapabilityGroups();
check(
  'cliCapabilityGroups derives accurate capability breakdowns from CLI_SPECS',
  groups.total === 15 &&
    groups.skillTargetTotal === 15 &&
    groups.npmTypes.length === 11 &&
    groups.binaryTypes.join(',') === 'agy,grok,stepcode' &&
    groups.serviceTypes.join(',') === 'omicos' &&
    groups.providerTypes.length === 10 &&
    groups.nativeOnlyTypes.join(',') === 'agy,qoder,doubao,zcode,omicos' &&
    groups.statusCommandTypes.length === 8 &&
    groups.deviceLoginTypes.length === 7 &&
    groups.openaiChatTypes.includes('dsh') &&
    groups.openaiChatTypes.includes('codebuddy') &&
    !groups.openaiChatTypes.includes('codex'),
  JSON.stringify(groups),
);

check(
  'SHOWCASE_ORDER covers CLI_TYPES exactly and cliHeadlineVersion distinguishes primary vs adapter packages',
  SHOWCASE_ORDER.length === CLI_TYPES.length &&
    CLI_TYPES.every((t) => SHOWCASE_ORDER.includes(t)) &&
    cliHeadlineVersion(getCliSpec('claude')).version === getCliSpec('claude').packages[1].version &&
    cliHeadlineVersion(getCliSpec('claude')).adapterVersion === getCliSpec('claude').packages[0].version &&
    cliHeadlineVersion(getCliSpec('codex')).version === getCliSpec('codex').packages[0].version &&
    cliHeadlineVersion(getCliSpec('codex')).adapterVersion === null &&
    cliHeadlineVersion(getCliSpec('agy')).version === getCliSpec('agy').binaries[0].version,
);

console.log(failed ? `\n=> ✗ ${failed} FAILED` : '\n=> ✓ CATALOG OK');
process.exit(failed ? 1 : 0);
