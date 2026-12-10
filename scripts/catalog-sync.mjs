import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { cliHeadlineVersion, describeCliInstall } from '../packages/catalog/index.mjs';

export const DEFAULT_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
export const CATALOG_REL_PATH = 'packages/catalog/clis.json';

export const CLI_MATRIX_BEGIN = '<!-- BEGIN:CLI_VERSIONS_TABLE -->';
export const CLI_MATRIX_END = '<!-- END:CLI_VERSIONS_TABLE -->';

const MARKERS = {
  setupSummary: ['<!-- BEGIN:CLI_SUMMARY_BULLETS -->', '<!-- END:CLI_SUMMARY_BULLETS -->'],
  setupTable: [CLI_MATRIX_BEGIN, CLI_MATRIX_END],
  readmeBadges: ['<!-- BEGIN:CLI_BADGES -->', '<!-- END:CLI_BADGES -->'],
  readmeMatrix: ['<!-- BEGIN:CLI_MATRIX -->', '<!-- END:CLI_MATRIX -->'],
  skillOrigin: ['<!-- BEGIN:SKILL_ORIGIN_RULE -->', '<!-- END:SKILL_ORIGIN_RULE -->'],
  skillOps: ['<!-- BEGIN:SKILL_OPS_SUMMARY -->', '<!-- END:SKILL_OPS_SUMMARY -->'],
  routingTable: ['<!-- BEGIN:ROUTING_ORIGINS_TABLE -->', '<!-- END:ROUTING_ORIGINS_TABLE -->'],
  playbooksProtocols: ['<!-- BEGIN:PLAYBOOKS_PROVIDER_PROTOCOLS -->', '<!-- END:PLAYBOOKS_PROVIDER_PROTOCOLS -->'],
  playbooksDeviceSupported: ['<!-- BEGIN:PLAYBOOKS_DEVICE_LOGIN_SUPPORTED -->', '<!-- END:PLAYBOOKS_DEVICE_LOGIN_SUPPORTED -->'],
  playbooksDeviceUnsupported: ['<!-- BEGIN:PLAYBOOKS_DEVICE_LOGIN_UNSUPPORTED -->', '<!-- END:PLAYBOOKS_DEVICE_LOGIN_UNSUPPORTED -->'],
  themeLight: ['/* BEGIN:CLI_CHIP_THEMES */', '/* END:CLI_CHIP_THEMES */'],
  themeDark: ['/* BEGIN:CLI_CHIP_THEMES_DARK */', '/* END:CLI_CHIP_THEMES_DARK */'],
};

const normEol = (s) => String(s ?? '').replace(/\r\n/g, '\n');
const detectEol = (s) => (s.includes('\r\n') ? '\r\n' : '\n');
const escapeMdCell = (v) => String(v ?? '').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ').trim();
const binaryEnvName = (binName) => `${String(binName).toUpperCase().replace(/[^A-Z0-9]+/g, '_')}_BIN`;

export function readRawCatalog(root = DEFAULT_ROOT) {
  const file = join(root, CATALOG_REL_PATH);
  if (!existsSync(file)) return null;
  return JSON.parse(readFileSync(file, 'utf8'));
}

export function loadCliCatalog(root = DEFAULT_ROOT) {
  const raw = readRawCatalog(root);
  if (!raw) return null;
  return (raw.clis ?? []).map((cli) => describeCliInstall(cli));
}

function orderedClis(raw, orderKey) {
  const list = raw.clis ?? [];
  const byType = new Map(list.map((c) => [c.type, c]));
  const order = Array.isArray(raw[orderKey]) && raw[orderKey].length ? raw[orderKey] : list.map((c) => c.type);
  const picked = order.map((t) => byType.get(t)).filter(Boolean);
  for (const c of list) {
    if (orderKey === 'showcaseOrder' && !picked.includes(c)) picked.push(c);
  }
  return picked;
}

function replaceBlock(rawText, [begin, end], rendered) {
  const eol = detectEol(rawText);
  const beginIdx = rawText.indexOf(begin);
  const endIdx = rawText.indexOf(end);
  if (beginIdx === -1 || endIdx === -1 || endIdx < beginIdx) {
    return { found: false, content: rawText };
  }
  const endLineStart = rawText.lastIndexOf('\n', endIdx) + 1;
  const endPrefix = rawText.slice(endLineStart, endIdx);
  const keepIndent = /^[ \t]*$/.test(endPrefix) ? endPrefix : '';
  const before = rawText.slice(0, beginIdx + begin.length);
  const after = `${keepIndent}${rawText.slice(endIdx)}`;
  const body = rendered.replace(/\r?\n/g, eol);
  return { found: true, content: `${before}${eol}${body}${eol}${after}` };
}

function deriveGroups(raw) {
  const clis = raw.clis ?? [];
  const npmClis = clis.filter((c) => (c.packages?.length ?? 0) > 0);
  const binaryClis = clis.filter((c) => (c.packages?.length ?? 0) === 0);
  const providerClis = clis.filter((c) => Boolean(c.provider));
  const nativeOnlyClis = clis.filter((c) => !c.provider);
  const anthropicOnly = [];
  const openaiOnly = [];
  const dualProto = [];
  for (const c of providerClis) {
    const protos = [...new Set((c.provider.protocols ?? [c.provider.protocol]).filter(Boolean))];
    if (protos.length > 1) dualProto.push(c.type);
    else if (protos[0] === 'anthropic') anthropicOnly.push(c.type);
    else openaiOnly.push(c.type);
  }
  const deviceSupported = clis.filter((c) => Boolean(c.auth?.deviceLogin)).map((c) => c.type).sort();
  const deviceUnsupported = clis.filter((c) => !c.auth?.deviceLogin).map((c) => c.type).sort();
  const noCompact = clis.filter((c) => !c.capabilities?.compact);
  const fallbackClis = clis.filter((c) => c.routing?.genericFallback);
  const bypassEnvKeys = [...new Set(clis.flatMap((c) => (c.platformDepsBypass ?? []).flatMap((b) => b.envKeys ?? [])))];
  const binaryEnvKeys = binaryClis.flatMap((c) => (c.binaries ?? []).map((b) => binaryEnvName(b.name)));
  const skillOrder = Array.isArray(raw.skillTargetOrder) ? raw.skillTargetOrder : ['shared', ...clis.map((c) => c.type)];
  return {
    total: clis.length,
    skillTargetTotal: skillOrder.length,
    npmTypes: npmClis.map((c) => c.type).sort(),
    binaryTypes: binaryClis.map((c) => c.type).sort(),
    providerCount: providerClis.length,
    nativeOnlyTypes: nativeOnlyClis.map((c) => c.type),
    anthropicOnly: anthropicOnly.sort(),
    openaiOnly: openaiOnly.sort(),
    dualProto: dualProto.sort(),
    deviceSupported,
    deviceUnsupported,
    noCompact,
    fallbackClis,
    bypassEnvKeys,
    binaryEnvKeys,
    skillOrder,
  };
}

// ============================================================================
// Renderers (all pure functions of packages/catalog/clis.json)
// ============================================================================

export function renderCliMatrixMarkdown(catalog = []) {
  const header = [
    '| CLI | 工具名 | 已验证版本 | 推荐安装命令 / 获取方式 | 登录命令 |',
    '| --- | --- | --- | --- | --- |',
  ];
  const rows = catalog.map((entry) => {
    const pkgs = Array.isArray(entry.packages) ? entry.packages : [];
    const bins = Array.isArray(entry.binaries) ? entry.binaries : [];
    const versionCell =
      pkgs.length === 1
        ? `\`${pkgs[0].version}\``
        : pkgs.length > 1
          ? pkgs.map((p) => `\`${p.name}@${p.version}\``).join(' + ')
          : bins.map((b) => `\`${b.name} ${b.version}\``).join(' + ') || '-';
    const installCell = entry.installCommand
      ? entry.installNote
        ? `\`${entry.installCommand}\`（${escapeMdCell(entry.installNote)}）`
        : `\`${entry.installCommand}\``
      : escapeMdCell(entry.installHint || '-');
    const loginCell = entry.login ? `\`${entry.login}\`` : '-';
    return `| \`${entry.type}\` | ${escapeMdCell(entry.label || entry.type)} | ${versionCell} | ${installCell} | ${loginCell} |`;
  });
  return [...header, ...rows].join('\n');
}

export function renderSetupSummaryBullets(raw) {
  const g = deriveGroups(raw);
  const byType = new Map((raw.clis ?? []).map((c) => [c.type, c]));
  const skillCliTypes = g.skillOrder.filter((id) => id !== 'shared' && byType.has(id));
  const skillEnvGroups = [];
  for (const id of skillCliTypes) {
    const s = byType.get(id)?.skill;
    const keys = [...new Set([...(s?.dir?.env ?? []), ...(s?.fallbackDetectDir?.env ?? [])])];
    if (keys.length) skillEnvGroups.push(keys.map((k) => `\`${k}\``).join(' / '));
  }
  const npmList = g.npmTypes.map((t) => `\`${t}\``).join('、');
  const binList = g.binaryTypes.map((t) => `\`${t}\``).join('、');
  const nativeList = g.nativeOnlyTypes.map((t) => `\`${t}\``).join(' 与 ');
  const bypassList = g.bypassEnvKeys.map((k) => `\`${k}\``).join(' / ');
  const binEnvList = g.binaryEnvKeys.map((k) => `\`${k}\``).join(' / ');
  const skillCliList = skillCliTypes.map((t) => `\`${t}\``).join('、');
  return [
    `1. 只读离线体检本机已安装的 **${g.total} 款原生编码工具**（${g.npmTypes.length} 款 npm 分发：${npmList}；${g.binaryTypes.length} 款独立二进制：${binList}；其中 ${g.providerCount} 款支持进程级第三方渠道，${nativeList} 走自带登录）并落盘清单；若用户以自定义路径放置 Codex 二进制，体检会自动识别 ${bypassList} 环境变量，独立二进制亦支持 ${binEnvList} 覆盖；`,
    `2. 自动识别本机已存在的 **${g.skillTargetTotal} 类客户端及共享技能目录**（\`~/.agents\` 必装，按需覆盖 ${skillCliList}，并尊重 ${skillEnvGroups.join('、')} 等自定义主目录环境变量），幂等分发**一主三辅分层技能**：精简主入口 \`SKILL.md\`、官方默认选型手册 \`references/routing.md\`、官方实战排障手册 \`references/playbooks.md\`（3 份官方文件每次 \`hbus init\` 或 \`hbus upgrade\` 均自动覆盖刷新），以及供用户自由定制的 \`references/custom.md\`（最高优先级，初始化与升级永不覆盖，除非显式传 \`--reset-custom\`）；`,
  ].join('\n');
}

export function renderReadmeBadges(raw, lang = 'zh') {
  const clis = orderedClis(raw, 'showcaseOrder');
  const g = deriveGroups(raw);
  const items = clis.map((c) => {
    const label = c.badgeLabel || c.label;
    const { version } = cliHeadlineVersion(c);
    const alt = `${label} v${version}`;
    return `<a href="#cli-matrix"><picture><source media="(prefers-color-scheme: dark)" srcset="assets/badges/${c.type}-dark.svg" /><img src="assets/badges/${c.type}-light.svg" height="31" alt="${alt}" /></picture></a>`;
  });
  const moreBadge =
    lang === 'en'
      ? '<a href="#cli-matrix"><picture><source media="(prefers-color-scheme: dark)" srcset="assets/badges/more-en-dark.svg" /><img src="assets/badges/more-en-light.svg" height="31" alt="More native CLIs coming soon" /></picture></a>'
      : '<a href="#cli-matrix"><picture><source media="(prefers-color-scheme: dark)" srcset="assets/badges/more-dark.svg" /><img src="assets/badges/more-light.svg" height="31" alt="持续扩展更多原生 CLI" /></picture></a>';
  items.push(moreBadge);

  const badgeLines = items.map((html, idx) => {
    const isLast = idx === items.length - 1;
    const suffix = isLast ? '' : (idx + 1) % 4 === 0 ? '<br />' : '&nbsp;';
    return `  ${html}${suffix}`;
  });
  const nativeCodes = g.nativeOnlyTypes.map((t) => `<code>${t}</code>`).join(lang === 'en' ? ' &amp; ' : ' / ');
  const sub =
    lang === 'en'
      ? `<p align="center"><sub>Supports both npm-distributed and standalone binary CLIs · Most support process-isolated third-party providers (${nativeCodes} use built-in login)</sub></p>`
      : `<p align="center"><sub>兼容 npm 分发与独立二进制 CLI · 绝大多数支持进程级无痕第三方中转渠道（${nativeCodes} 走官方自带登录）</sub></p>`;
  return ['<p align="center">', ...badgeLines, '</p>', '', sub].join('\n');
}

export function renderReadmeMatrix(raw, lang = 'zh') {
  const clis = orderedClis(raw, 'showcaseOrder');
  const header =
    lang === 'en'
      ? ['| CLI | Tool | Verified Version | Recommended Install | Login |', '| --- | --- | --- | --- | --- |']
      : ['| 命令 | 工具名 | 已验证版本 | 推荐安装命令 / 获取方式 | 登录命令 |', '| --- | --- | --- | --- | --- |'];
  const rows = clis.map((c) => {
    const info = describeCliInstall(c);
    const { version, adapterVersion } = cliHeadlineVersion(c);
    const versionCell = adapterVersion
      ? lang === 'en'
        ? `\`${version}\` (adapter \`${adapterVersion}\`)`
        : `\`${version}\`（适配器 \`${adapterVersion}\`）`
      : `\`${version}\``;
    let installCell;
    if (info.installCommand) {
      const note = lang === 'en' ? c.install?.noteEn : c.install?.noteShort || c.install?.note;
      installCell = note
        ? lang === 'en'
          ? `\`${info.installCommand}\` (${escapeMdCell(note)})`
          : `\`${info.installCommand}\`（${escapeMdCell(note)}）`
        : `\`${info.installCommand}\``;
    } else {
      const note = lang === 'en' ? c.install?.noteEn || info.installHint : c.install?.noteShort || info.installHint;
      installCell = escapeMdCell(note || '-');
    }
    const loginCell = info.login ? `\`${info.login}\`` : '-';
    return `| \`${c.type}\` | ${escapeMdCell(c.label || c.type)} | ${versionCell} | ${installCell} | ${loginCell} |`;
  });
  return [...header, ...rows].join('\n');
}

export function renderBadgeSvg(existingSvg, cliSpec) {
  const eol = detectEol(existingSvg);
  const divMatch = /<line x1="(\d+)" y1="0"/.exec(existingSvg);
  if (!divMatch) throw new Error(`Badge SVG for "${cliSpec.type}" is missing divider <line x1="..." y1="0">`);
  const div = Number(divMatch[1]);
  const label = cliSpec.badgeLabel || cliSpec.label;
  const { version } = cliHeadlineVersion(cliSpec);
  const verText = `v${version}`;
  const rw = Math.round(verText.length * 6.4 + 17);
  const w = div + rw;
  const innerW = w - 1;
  const cx = Number.isInteger(div + rw / 2) ? String(div + rw / 2) : (div + rw / 2).toFixed(1);

  let next = normEol(existingSvg);
  next = next.replace(
    /<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg" width="\d+" height="31" viewBox="0 0 \d+ 31" role="img" aria-label="[^"]*">/,
    `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="31" viewBox="0 0 ${w} 31" role="img" aria-label="${label} ${verText}">`,
  );
  next = next.replace(/<title>[^<]*<\/title>/, `<title>${label} · verified ${verText}</title>`);
  next = next.replace(/(<rect x="0\.5" y="(?:0|1)\.5" width=")\d+(" height="29" rx="7\.5")/g, `$1${innerW}$2`);
  next = next.replace(/(<rect x="0" y="0" width=")\d+(" height="30" fill="[^"]+"\/>)/, `$1${w}$2`);
  next = next.replace(new RegExp(`(<rect x="${div}" y="0" width=")\\d+(" height="30" fill="[^"]+"/>)`), `$1${rw}$2`);
  next = next.replace(/(<line x1="1" y1="1\.2" x2=")\d+(" y2="1\.2")/, `$1${innerW}$2`);
  next = next.replace(
    /(<text x=")[^"]+(" y="15\.5" text-anchor="middle"[^>]*>)[^<]+(<\/text>)/,
    `$1${cx}$2${verText}$3`,
  );
  return next.replace(/\n/g, eol);
}

export function renderRoutingOriginsTable(raw) {
  const originClis = orderedClis(raw, 'routingOrder').filter((c) => !c.routing?.genericFallback);
  const fallbacks = (raw.clis ?? []).filter((c) => c.routing?.genericFallback).sort((a, b) => (a.type === 'pi' ? -1 : b.type === 'pi' ? 1 : a.type.localeCompare(b.type)));
  const header = ['| 模型家族 | 首选原厂 Harness | 说明 |', '| --- | --- | --- |'];
  const rows = originClis.map(
    (c) => `| ${escapeMdCell(c.routing?.family || c.label)} | \`${c.type}\` | ${escapeMdCell(c.routing?.note || '-')} |`,
  );
  const fbList = fallbacks.map((c) => `\`${c.type}\``).join(' / ');
  rows.push(`| 无原厂底座的开放模型（如 GLM / Qwen 等）或原厂不可用时的兜底 | ${fbList} | 若因原厂未安装、未登录或渠道未登记该模型而改用通用底座，须在汇报中向用户说明原因 |`);
  return [...header, ...rows].join('\n');
}

export function renderSkillOriginRule(raw) {
  const originClis = orderedClis(raw, 'routingOrder').filter((c) => !c.routing?.genericFallback);
  const fallbacks = (raw.clis ?? []).filter((c) => c.routing?.genericFallback).map((c) => `\`${c.type}\``).join(' / ');
  const pairs = originClis.map((c) => `${c.routing?.shortFamily || c.label} → \`${c.type}\``).join('、');
  return `1. **原厂底座优先**：有自家原生 Harness 的模型家族，无论走官方登录还是第三方兼容渠道，一律**优先使用该模型的原厂底座**（${pairs}），以完整保留原装系统提示、思考格式与工具循环；仅当该模型没有原厂底座（如 GLM 等开放模型），或原厂未安装/未登录/渠道未配置该模型时，才退回到 ${fallbacks} 等通用底座，并在汇报时顺口说明回退原因。`;
}

export function renderSkillOpsSummary(raw) {
  const g = deriveGroups(raw);
  const devList = g.deviceSupported.map((t) => `\`${t}\``).join('/');
  return `- \`hbus init\`（自动体检 ${g.total} 款原生 CLI 并向本机已存在的 **${g.skillTargetTotal} 类客户端及共享技能目录**分发技能）/ \`hbus thread recover <topic|key>\` / \`hbus doctor [--probe [cli]] [--json]\`（查看 ${g.total} 款工具本机版本、官方已验证版本与精确安装命令，含必需适配器；需要帮用户安装或修复某款工具时直接读此输出，勿凭记忆猜测包名）/ \`hbus auth [cli...]\`（探测各 CLI 可用与登录状态；已绑渠道直接可用不催登官方）与 \`hbus auth login|status|wait|cancel <cli>\`（仅在用户明确要求时，对 ${devList} 发起设备码交接并两步收口，详见 \`references/playbooks.md\`）/ \`hbus logs [-n <N>]\`（守护进程未启动时也可离线直读本地 \`agentd.log\` 末尾而不拉起进程）/ \`hbus restart\` / \`hbus stop\` / \`hbus uninstall [--force]\`（默认保留已修改的 \`custom.md\`）；`;
}

function updateSkillFrontmatter(text, raw) {
  const labels = orderedClis(raw, 'showcaseOrder').map((c) => c.badgeLabel || c.label).join('、');
  const re = /(Harness（)[^）]+(）协同作业)/;
  if (!re.test(text)) return { found: false, content: text };
  return { found: true, content: text.replace(re, `$1${labels}$2`) };
}

export function renderPlaybooksProtocols(raw) {
  const g = deriveGroups(raw);
  const anth = g.anthropicOnly.map((t) => `\`${t}\``).join('/');
  const oai = g.openaiOnly.map((t) => `\`${t}\``).join('/');
  const dual = g.dualProto.map((t) => `\`${t}\``).join('/');
  const nat = g.nativeOnlyTypes.map((t) => `\`${t}\``).join('/');
  return `1. **先摸清协议对应关系**：运行 \`hbus provider list\` 可见支持第三方渠道的原生 CLI 及其协议要求（${anth} 需 \`--anthropic\`；${oai} 需 \`--openai\`；${dual} 双协议均支持；${nat} 仅走自带登录）。`;
}

export function renderPlaybooksDeviceSupported(raw) {
  const g = deriveGroups(raw);
  const list = g.deviceSupported.map((t) => `\`${t}\``).join(' / ');
  return `\`hbus\` 绝不会替用户自动登录，也不会在体检或派活报错时自动触发登录；仅当用户明确要求登录支持无头设备码的 ${g.deviceSupported.length} 款工具（${list}）时，严格按下面两步配合（避免代理一边阻塞等待、用户一边看不到链接而卡死）：`;
}

export function renderPlaybooksDeviceUnsupported(raw) {
  const g = deriveGroups(raw);
  const list = g.deviceUnsupported.map((t) => `\`${t}\``).join(' / ');
  return `3. **边界与不支持的工具**：授权链接与设备码仅暂存守护进程内存、终态立即擦除、绝不写盘或日志；${list} 不支持无头设备码交接，直接指引用户在原终端完成官方登录或改用第三方渠道；受管子代理无权执行任何 \`hbus auth\` 命令。`;
}

export function renderThemeChipRules(raw, mode = 'light') {
  const clis = raw.clis ?? [];
  const prefix = mode === 'dark' ? "  :root[data-theme='dark'] .cli-chip" : '  .cli-chip';
  return clis
    .filter((c) => c.theme?.[mode]?.bg && c.theme?.[mode]?.ink)
    .map((c) => `${prefix}[data-cli='${c.type}'] { background: ${c.theme[mode].bg}; color: ${c.theme[mode].ink}; }`)
    .join('\n');
}

// ============================================================================
// Unified Plan / Check / Sync Pipeline
// ============================================================================

function applyBlockEdits(rawText, edits) {
  let content = rawText;
  const missingMarkers = [];
  for (const { label, markers, body } of edits) {
    const res = replaceBlock(content, markers, body);
    if (!res.found) missingMarkers.push({ label, markers });
    else content = res.content;
  }
  return { content, missingMarkers };
}

function planCatalogDerived(root, raw) {
  const filePlans = [];
  const mismatches = [];
  let checkedTargets = 0;

  const catalog = (raw.clis ?? []).map((cli) => describeCliInstall(cli));
  const groups = deriveGroups(raw);

  // 1. SETUP_FOR_AI.md
  const setupPath = join(root, 'SETUP_FOR_AI.md');
  if (existsSync(setupPath)) {
    checkedTargets += 1;
    const prev = readFileSync(setupPath, 'utf8');
    const edits = [{ label: 'CLI_VERSIONS_TABLE', markers: MARKERS.setupTable, body: renderCliMatrixMarkdown(catalog) }];
    if (prev.includes(MARKERS.setupSummary[0])) {
      edits.unshift({ label: 'CLI_SUMMARY_BULLETS', markers: MARKERS.setupSummary, body: renderSetupSummaryBullets(raw) });
    }
    const { content, missingMarkers } = applyBlockEdits(prev, edits);
    for (const m of missingMarkers) {
      mismatches.push({ location: `SETUP_FOR_AI.md (${m.label})`, expected: `${m.markers[0]} ... ${m.markers[1]}`, actual: 'missing auto-sync markers' });
    }
    filePlans.push({ rel: 'SETUP_FOR_AI.md', abs: setupPath, prev, next: content });
  }

  // 2. README.md & README.en.md
  for (const [rel, lang] of [
    ['README.md', 'zh'],
    ['README.en.md', 'en'],
  ]) {
    const abs = join(root, rel);
    if (!existsSync(abs)) continue;
    checkedTargets += 1;
    const prev = readFileSync(abs, 'utf8');
    const { content, missingMarkers } = applyBlockEdits(prev, [
      { label: 'CLI_BADGES', markers: MARKERS.readmeBadges, body: renderReadmeBadges(raw, lang) },
      { label: 'CLI_MATRIX', markers: MARKERS.readmeMatrix, body: renderReadmeMatrix(raw, lang) },
    ]);
    for (const m of missingMarkers) {
      mismatches.push({ location: `${rel} (${m.label})`, expected: `${m.markers[0]} ... ${m.markers[1]}`, actual: 'missing auto-sync markers' });
    }
    filePlans.push({ rel, abs, prev, next: content });
  }

  // 3. assets/badges/<type>-{light,dark}.svg
  const badgesDir = join(root, 'assets', 'badges');
  if (existsSync(badgesDir)) {
    checkedTargets += 1;
    for (const cli of raw.clis ?? []) {
      for (const mode of ['light', 'dark']) {
        const rel = `assets/badges/${cli.type}-${mode}.svg`;
        const abs = join(root, rel);
        if (!existsSync(abs)) {
          mismatches.push({ location: rel, expected: 'existing badge SVG preserving original brand glyph', actual: 'missing file' });
          continue;
        }
        const prev = readFileSync(abs, 'utf8');
        const next = renderBadgeSvg(prev, cli);
        filePlans.push({ rel, abs, prev, next });
      }
    }
  }

  // 4. Skill manuals
  const skillPath = join(root, 'packages', 'agentd', 'cli', 'skill', 'SKILL.md');
  if (existsSync(skillPath)) {
    checkedTargets += 1;
    const rel = 'packages/agentd/cli/skill/SKILL.md';
    const prev = readFileSync(skillPath, 'utf8');
    const fm = updateSkillFrontmatter(prev, raw);
    if (!fm.found) {
      mismatches.push({ location: `${rel} (frontmatter CLI list)`, expected: 'Harness（...）协同作业', actual: 'missing frontmatter CLI list' });
    }
    const { content, missingMarkers } = applyBlockEdits(fm.content, [
      { label: 'SKILL_ORIGIN_RULE', markers: MARKERS.skillOrigin, body: renderSkillOriginRule(raw) },
      { label: 'SKILL_OPS_SUMMARY', markers: MARKERS.skillOps, body: renderSkillOpsSummary(raw) },
    ]);
    for (const m of missingMarkers) {
      mismatches.push({ location: `${rel} (${m.label})`, expected: `${m.markers[0]} ... ${m.markers[1]}`, actual: 'missing auto-sync markers' });
    }
    for (const c of groups.noCompact) {
      if (!content.includes(c.label) && !content.includes(c.type)) {
        mismatches.push({ location: `${rel} (compact exception)`, expected: `mentions ${c.label}`, actual: 'missing non-compact CLI note' });
      }
    }
    filePlans.push({ rel, abs: skillPath, prev, next: content });
  }

  const routingPath = join(root, 'packages', 'agentd', 'cli', 'skill', 'references', 'routing.md');
  if (existsSync(routingPath)) {
    checkedTargets += 1;
    const rel = 'packages/agentd/cli/skill/references/routing.md';
    const prev = readFileSync(routingPath, 'utf8');
    const { content, missingMarkers } = applyBlockEdits(prev, [
      { label: 'ROUTING_ORIGINS_TABLE', markers: MARKERS.routingTable, body: renderRoutingOriginsTable(raw) },
    ]);
    for (const m of missingMarkers) {
      mismatches.push({ location: `${rel} (${m.label})`, expected: `${m.markers[0]} ... ${m.markers[1]}`, actual: 'missing auto-sync markers' });
    }
    filePlans.push({ rel, abs: routingPath, prev, next: content });
  }

  const playbooksPath = join(root, 'packages', 'agentd', 'cli', 'skill', 'references', 'playbooks.md');
  if (existsSync(playbooksPath)) {
    checkedTargets += 1;
    const rel = 'packages/agentd/cli/skill/references/playbooks.md';
    const prev = readFileSync(playbooksPath, 'utf8');
    const { content, missingMarkers } = applyBlockEdits(prev, [
      { label: 'PLAYBOOKS_PROVIDER_PROTOCOLS', markers: MARKERS.playbooksProtocols, body: renderPlaybooksProtocols(raw) },
      { label: 'PLAYBOOKS_DEVICE_LOGIN_SUPPORTED', markers: MARKERS.playbooksDeviceSupported, body: renderPlaybooksDeviceSupported(raw) },
      { label: 'PLAYBOOKS_DEVICE_LOGIN_UNSUPPORTED', markers: MARKERS.playbooksDeviceUnsupported, body: renderPlaybooksDeviceUnsupported(raw) },
    ]);
    for (const m of missingMarkers) {
      mismatches.push({ location: `${rel} (${m.label})`, expected: `${m.markers[0]} ... ${m.markers[1]}`, actual: 'missing auto-sync markers' });
    }
    if (!content.includes(`全部 ${groups.total} 款工具`)) {
      mismatches.push({ location: `${rel} (doctor CLI count)`, expected: `全部 ${groups.total} 款工具`, actual: 'CLI count out of sync' });
    }
    for (const c of groups.noCompact) {
      if (!content.includes(`\`${c.type}\``)) {
        mismatches.push({ location: `${rel} (compact exception)`, expected: `mentions \`${c.type}\``, actual: 'missing non-compact CLI note' });
      }
    }
    filePlans.push({ rel, abs: playbooksPath, prev, next: content });
  }

  // 5. packages/web/src/theme.css
  const themePath = join(root, 'packages', 'web', 'src', 'theme.css');
  if (existsSync(themePath)) {
    checkedTargets += 1;
    const rel = 'packages/web/src/theme.css';
    const prev = readFileSync(themePath, 'utf8');
    const { content, missingMarkers } = applyBlockEdits(prev, [
      { label: 'CLI_CHIP_THEMES', markers: MARKERS.themeLight, body: renderThemeChipRules(raw, 'light') },
      { label: 'CLI_CHIP_THEMES_DARK', markers: MARKERS.themeDark, body: renderThemeChipRules(raw, 'dark') },
    ]);
    for (const m of missingMarkers) {
      mismatches.push({ location: `${rel} (${m.label})`, expected: `${m.markers[0]} ... ${m.markers[1]}`, actual: 'missing auto-sync markers' });
    }
    filePlans.push({ rel, abs: themePath, prev, next: content });
  }

  // 6. ARCHITECTURE.md (consistency audit, never auto-rewritten)
  const archPath = join(root, 'ARCHITECTURE.md');
  if (existsSync(archPath)) {
    checkedTargets += 1;
    const archText = readFileSync(archPath, 'utf8');
    if (!archText.includes(`**${groups.total} 款**原生`) && !archText.includes(`${groups.total} 款原生`)) {
      mismatches.push({ location: 'ARCHITECTURE.md (CLI count)', expected: `${groups.total} 款原生`, actual: 'out of date' });
    }
    if (!archText.includes(`${groups.npmTypes.length} 款 npm 分发`) || !archText.includes(`${groups.binaryTypes.length} 款独立二进制`)) {
      mismatches.push({
        location: 'ARCHITECTURE.md (npm/binary split)',
        expected: `${groups.npmTypes.length} 款 npm 分发 + ${groups.binaryTypes.length} 款独立二进制`,
        actual: 'out of date',
      });
    }
    if (!archText.includes(`${groups.skillTargetTotal} 类`)) {
      mismatches.push({ location: 'ARCHITECTURE.md (skill target count)', expected: `${groups.skillTargetTotal} 类`, actual: 'out of date' });
    }
    if (!archText.includes(`**${groups.providerCount} 款 CLI**`)) {
      mismatches.push({ location: 'ARCHITECTURE.md (provider CLI count)', expected: `**${groups.providerCount} 款 CLI**`, actual: 'out of date' });
    }
    const missingTypes = (raw.clis ?? []).map((c) => c.type).filter((t) => !new RegExp(`\\b${t}\\b`).test(archText));
    if (missingTypes.length) {
      mismatches.push({ location: 'ARCHITECTURE.md (CLI list)', expected: `lists all CLIs (${missingTypes.join(', ')})`, actual: 'missing CLI type(s)' });
    }
  }

  for (const plan of filePlans) {
    if (normEol(plan.prev) !== normEol(plan.next)) {
      mismatches.push({
        location: plan.rel,
        expected: `synced with ${CATALOG_REL_PATH}`,
        actual: 'out of date (run: npm run catalog:sync)',
      });
    }
  }

  return { checked: checkedTargets > 0, checkedTargets, filePlans, mismatches };
}

export function checkCatalogDerived(root = DEFAULT_ROOT) {
  const raw = readRawCatalog(root);
  if (!raw) return { ok: true, checked: false, checkedTargets: 0, mismatches: [] };
  const plan = planCatalogDerived(root, raw);
  return { ok: plan.mismatches.length === 0, checked: plan.checked, checkedTargets: plan.checkedTargets, mismatches: plan.mismatches };
}

export function syncCatalogDerived(root = DEFAULT_ROOT, { dryRun = false } = {}) {
  const raw = readRawCatalog(root);
  if (!raw) return { changedFiles: [], dryRun, skipped: true };
  const plan = planCatalogDerived(root, raw);
  const structuralErrors = plan.mismatches.filter((m) => m.actual === 'missing auto-sync markers' || m.actual === 'missing file' || m.actual === 'missing frontmatter CLI list');
  if (structuralErrors.length) {
    throw new Error(`Cannot sync derived artifacts:\n${structuralErrors.map((e) => `  - ${e.location}: ${e.actual}`).join('\n')}`);
  }
  const changedFiles = [];
  for (const item of plan.filePlans) {
    if (item.next !== item.prev) {
      changedFiles.push(item.rel);
      if (!dryRun) writeFileSync(item.abs, item.next, 'utf8');
    }
  }
  return { changedFiles, dryRun, skipped: false };
}

function isMainScript(metaUrl) {
  if (!process.argv[1]) return false;
  const a = resolve(process.argv[1]);
  const b = resolve(fileURLToPath(metaUrl));
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
}

if (isMainScript(import.meta.url)) {
  const argv = process.argv.slice(2);
  if (argv.includes('-h') || argv.includes('--help')) {
    console.log(`Harness Bus Catalog Derived-Artifact Sync

Usage:
  node scripts/catalog-sync.mjs [--check] [--dry-run] [--json]
      Synchronize (or verify with --check) SETUP_FOR_AI.md, README.md, README.en.md,
      assets/badges/*-{light,dark}.svg, skill manuals, and theme.css from packages/catalog/clis.json.
`);
    process.exit(0);
  }
  const checkOnly = argv.includes('--check');
  const dryRun = argv.includes('--dry-run');
  const asJson = argv.includes('--json');
  if (checkOnly) {
    const res = checkCatalogDerived(DEFAULT_ROOT);
    if (asJson) {
      console.log(JSON.stringify(res, null, 2));
    } else if (res.ok) {
      console.log(`✓ All ${res.checkedTargets} catalog-derived targets are synchronized with ${CATALOG_REL_PATH}.`);
    } else {
      console.error('✗ Catalog-derived drift detected:');
      for (const m of res.mismatches) console.error(`  - ${m.location}: expected ${m.expected}, got ${m.actual}`);
    }
    process.exit(res.ok ? 0 : 1);
  }
  const res = syncCatalogDerived(DEFAULT_ROOT, { dryRun });
  if (asJson) {
    console.log(JSON.stringify(res, null, 2));
  } else if (res.changedFiles.length) {
    console.log(`${dryRun ? '[dry-run] ' : ''}Synced ${res.changedFiles.length} file(s) from ${CATALOG_REL_PATH}:`);
    for (const f of res.changedFiles) console.log(`  - ${f}`);
  } else {
    console.log(`✓ All derived docs, badges, skill manuals, and theme rules are already up to date with ${CATALOG_REL_PATH}.`);
  }
}
