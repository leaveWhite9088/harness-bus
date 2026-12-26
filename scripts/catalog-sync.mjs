import { existsSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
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
const xmlEscape = (v) =>
  String(v ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
const binaryEnvName = (binName) => `${String(binName).toUpperCase().replace(/[^A-Z0-9]/g, '_')}_BIN`;

const realEntryPath = (p) => {
  try {
    return (realpathSync.native ?? realpathSync)(p);
  } catch {
    return resolve(p);
  }
};

export function isMainScript(metaUrl) {
  if (!process.argv[1]) return false;
  const a = realEntryPath(process.argv[1]);
  const b = realEntryPath(fileURLToPath(metaUrl));
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
}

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

function orderedClis(raw, orderKey, filterFn = () => true) {
  const list = (raw.clis ?? []).filter(filterFn);
  const byType = new Map(list.map((c) => [c.type, c]));
  const order = Array.isArray(raw[orderKey]) && raw[orderKey].length ? raw[orderKey] : list.map((c) => c.type);
  const picked = order.map((t) => byType.get(t)).filter(Boolean);
  for (const c of list) {
    if (!picked.includes(c)) picked.push(c);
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

function replaceRequired(text, re, replacer, desc) {
  let matched = false;
  const next = text.replace(re, (...args) => {
    matched = true;
    return replacer(...args);
  });
  if (!matched) throw new Error(`Badge SVG missing expected ${desc}`);
  return next;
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
  const fallbackClis = orderedClis(raw, 'showcaseOrder', (c) => Boolean(c.routing?.genericFallback));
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
    '| CLI | 工具名 | 推荐版本 | 推荐安装命令 / 获取方式 | 登录命令 |',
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

function renderSetupSummaryBullets(raw, g) {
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

function renderReadmeBadges(raw, g, lang = 'zh', wallWidth = null) {
  const clis = orderedClis(raw, 'showcaseOrder');
  const summary = clis
    .map((c) => {
      const label = c.badgeLabel || c.label;
      const { version } = cliHeadlineVersion(c);
      return `${label} v${version}`;
    })
    .join(' · ');
  const alt = xmlEscape(lang === 'en' ? `Supported native CLIs: ${summary}` : `支持的原生 CLI：${summary}`);
  const darkSrc = lang === 'en' ? 'assets/badges/wall-en-dark.svg' : 'assets/badges/wall-dark.svg';
  const lightSrc = lang === 'en' ? 'assets/badges/wall-en-light.svg' : 'assets/badges/wall-light.svg';
  const widthAttr = Number.isFinite(wallWidth) && wallWidth > 0 ? ` width="${wallWidth}"` : '';
  const nativeCodes = g.nativeOnlyTypes.map((t) => `<code>${t}</code>`).join(lang === 'en' ? ' &amp; ' : ' / ');
  const sub =
    lang === 'en'
      ? `<p align="center"><sub>Supports both npm-distributed and standalone binary CLIs · Most support process-isolated third-party providers (${nativeCodes} use built-in login)</sub></p>`
      : `<p align="center"><sub>兼容 npm 分发与独立二进制 CLI · 绝大多数支持进程级无痕第三方中转渠道（${nativeCodes} 走官方自带登录）</sub></p>`;
  return [
    '<p align="center">',
    `  <a href="#cli-matrix"><picture><source media="(prefers-color-scheme: dark)" srcset="${darkSrc}" /><img src="${lightSrc}"${widthAttr} alt="${alt}" /></picture></a>`,
    '</p>',
    '',
    sub,
  ].join('\n');
}

function renderReadmeMatrix(raw, lang = 'zh') {
  const clis = orderedClis(raw, 'showcaseOrder');
  const header =
    lang === 'en'
      ? ['| CLI | Tool | Recommended Version | Recommended Install | Login |', '| --- | --- | --- | --- | --- |']
      : ['| 命令 | 工具名 | 推荐版本 | 推荐安装命令 / 获取方式 | 登录命令 |', '| --- | --- | --- | --- | --- |'];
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
  const label = xmlEscape(cliSpec.badgeLabel || cliSpec.label || cliSpec.type);
  const { version } = cliHeadlineVersion(cliSpec);
  if (!version) throw new Error(`CLI "${cliSpec.type}" has no headline version in catalog`);
  const verText = xmlEscape(`v${version}`);
  const rw = Math.round(`v${version}`.length * 6.4 + 17);
  const w = div + rw;
  const innerW = w - 1;
  const cx = Number.isInteger(div + rw / 2) ? String(div + rw / 2) : (div + rw / 2).toFixed(1);

  let next = normEol(existingSvg);
  next = replaceRequired(
    next,
    /<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg" width="\d+" height="31" viewBox="0 0 \d+ 31" role="img" aria-label="[^"]*">/,
    () => `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="31" viewBox="0 0 ${w} 31" role="img" aria-label="${label} ${verText}">`,
    'root <svg> header',
  );
  next = replaceRequired(next, /<title>[^<]*<\/title>/, () => `<title>${label} · verified ${verText}</title>`, '<title>');
  next = replaceRequired(
    next,
    /(<rect x="0\.5" y="(?:0|1)\.5" width=")\d+(" height="29" rx="7\.5")/g,
    (_, a, b) => `${a}${innerW}${b}`,
    'outer frame rects',
  );
  next = replaceRequired(
    next,
    /(<rect x="0" y="0" width=")\d+(" height="30" fill="[^"]+"\s*\/>)/,
    (_, a, b) => `${a}${w}${b}`,
    'background rect',
  );
  next = replaceRequired(
    next,
    new RegExp(`(<rect x="${div}" y="0" width=")\\d+(" height="30" fill="[^"]+"\\s*/>)`),
    (_, a, b) => `${a}${rw}${b}`,
    'right version pill rect',
  );
  next = replaceRequired(
    next,
    /(<line x1="1" y1="1\.2" x2=")\d+(" y2="1\.2")/,
    (_, a, b) => `${a}${innerW}${b}`,
    'top highlight line',
  );
  next = replaceRequired(
    next,
    /(<text x=")[^"]+(" y="15\.5" text-anchor="middle"[^>]*>)[^<]+(<\/text>)/,
    (_, a, b, c) => `${a}${cx}${b}${verText}${c}`,
    'version <text>',
  );
  return next.replace(/\n/g, eol);
}

export function renderBadgeWallSvg(items, { lang = 'zh', perRow = 4, gapX = 8, gapY = 8, eol = '\n' } = {}) {
  const seenIds = new Map();
  const parsed = items.map(({ id, svg }) => {
    const norm = normEol(svg).trim();
    const openMatch = /^<svg\b([^>]*)>/.exec(norm);
    if (!openMatch || !norm.endsWith('</svg>')) {
      throw new Error(`Badge SVG "${id}" has invalid root <svg> wrapper`);
    }
    const attrs = openMatch[1];
    const w = Number(/\bwidth="(\d+(?:\.\d+)?)"/.exec(attrs)?.[1]);
    const h = Number(/\bheight="(\d+(?:\.\d+)?)"/.exec(attrs)?.[1]);
    if (!Number.isFinite(w) || w <= 0 || !Number.isFinite(h) || h <= 0) {
      throw new Error(`Badge SVG "${id}" is missing numeric width/height`);
    }
    const inner = norm
      .slice(openMatch[0].length, -'</svg>'.length)
      .replace(/^\s*<title>[^<]*<\/title>\s*/u, '')
      .trim();
    for (const m of inner.matchAll(/\bid="([^"]+)"/gu)) {
      const prev = seenIds.get(m[1]);
      if (prev) throw new Error(`Duplicate SVG id "${m[1]}" across badges "${prev}" and "${id}"`);
      seenIds.set(m[1], id);
    }
    const aria = /\baria-label="([^"]*)"/.exec(attrs)?.[1] ?? id;
    return { id, w, h, inner, aria };
  });

  const rows = [];
  for (let i = 0; i < parsed.length; i += perRow) {
    const slice = parsed.slice(i, i + perRow);
    const rowWidth = slice.reduce((acc, it) => acc + it.w, 0) + gapX * Math.max(0, slice.length - 1);
    const rowHeight = Math.max(...slice.map((it) => it.h));
    rows.push({ items: slice, rowWidth, rowHeight });
  }

  const canvasW = rows.length ? Math.max(...rows.map((r) => r.rowWidth)) : 0;
  const canvasH = rows.reduce((acc, r) => acc + r.rowHeight, 0) + gapY * Math.max(0, rows.length - 1);
  const titleText =
    lang === 'en'
      ? `Harness Bus supported native CLIs (${parsed.map((it) => it.aria).join(' · ')})`
      : `Harness Bus 支持的原生 CLI（${parsed.map((it) => it.aria).join(' · ')}）`;

  const lines = [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${canvasW}" height="${canvasH}" viewBox="0 0 ${canvasW} ${canvasH}" role="img" aria-label="${xmlEscape(titleText)}">`,
    `  <title>${xmlEscape(titleText)}</title>`,
  ];

  let y = 0;
  for (const row of rows) {
    let x = Math.round((canvasW - row.rowWidth) / 2);
    for (const it of row.items) {
      const indented = it.inner
        .split('\n')
        .map((line) => (line.trim() ? `    ${line.trimStart()}` : ''))
        .filter(Boolean)
        .join('\n');
      lines.push(`  <g transform="translate(${x}, ${y})">`, indented, '  </g>');
      x += it.w + gapX;
    }
    y += row.rowHeight + gapY;
  }
  lines.push('</svg>', '');

  return { svg: lines.join('\n').replace(/\n/g, eol), width: canvasW, height: canvasH };
}

function renderRoutingOriginsTable(raw, g) {
  const originClis = orderedClis(raw, 'routingOrder', (c) => !c.routing?.genericFallback);
  const header = ['| 模型家族 | 首选原厂 Harness | 说明 |', '| --- | --- | --- |'];
  const rows = originClis.map(
    (c) => `| ${escapeMdCell(c.routing?.family || c.label)} | \`${c.type}\` | ${escapeMdCell(c.routing?.note || '-')} |`,
  );
  const fbList = g.fallbackClis.map((c) => `\`${c.type}\``).join(' / ');
  rows.push(`| 无原厂底座的开放模型（如 Qwen / Llama 等）或原厂不可用时的兜底 | ${fbList} | 若因原厂未安装、未登录或渠道未登记该模型而改用通用底座，须在汇报中向用户说明原因 |`);
  return [...header, ...rows].join('\n');
}

function renderSkillOriginRule(raw, g) {
  const originClis = orderedClis(raw, 'routingOrder', (c) => !c.routing?.genericFallback);
  const fallbacks = g.fallbackClis.map((c) => `\`${c.type}\``).join(' / ');
  const pairs = originClis.map((c) => `${c.routing?.shortFamily || c.label} → \`${c.type}\``).join('、');
  return `1. **原厂底座优先**：有自家原生 Harness 的模型家族，无论走官方登录还是第三方兼容渠道，一律**优先使用该模型的原厂底座**（${pairs}），以完整保留原装系统提示、思考格式与工具循环；仅当该模型没有原厂底座（如 Qwen 等开放模型），或原厂未安装/未登录/渠道未配置该模型时，才退回到 ${fallbacks} 等通用底座，并在汇报时顺口说明回退原因。`;
}

function renderSkillOpsSummary(g) {
  const devList = g.deviceSupported.map((t) => `\`${t}\``).join('/');
  return `- \`hbus init\`（自动体检 ${g.total} 款原生 CLI 并向本机已存在的 **${g.skillTargetTotal} 类客户端及共享技能目录**分发技能）/ \`hbus thread recover <topic|key>\` / \`hbus doctor [--probe [cli]] [--json]\`（查看 ${g.total} 款工具本机版本、推荐版本与精确安装命令，含必需适配器；需要帮用户安装或修复某款工具时直接读此输出，勿凭记忆猜测包名）/ \`hbus auth [cli...]\`（探测各 CLI 可用与登录状态；已绑渠道直接可用不催登官方）与 \`hbus auth login|status|wait|cancel <cli>\`（仅在用户明确要求时，对 ${devList} 发起设备码交接并两步收口，详见 \`references/playbooks.md\`）/ \`hbus logs [-n <N>]\`（守护进程未启动时也可离线直读本地 \`agentd.log\` 末尾而不拉起进程）/ \`hbus restart\` / \`hbus stop\` / \`hbus uninstall [--force]\`（默认保留已修改的 \`custom.md\`）；`;
}

function updateSkillFrontmatter(text, raw) {
  const labels = orderedClis(raw, 'showcaseOrder').map((c) => c.badgeLabel || c.label).join('、');
  const re = /(Harness（)[^）]+(）协同作业)/;
  if (!re.test(text)) return { found: false, content: text };
  return { found: true, content: text.replace(re, (_, a, b) => `${a}${labels}${b}`) };
}

function renderPlaybooksProtocols(g) {
  const anth = g.anthropicOnly.map((t) => `\`${t}\``).join('/');
  const oai = g.openaiOnly.map((t) => `\`${t}\``).join('/');
  const dual = g.dualProto.map((t) => `\`${t}\``).join('/');
  const nat = g.nativeOnlyTypes.map((t) => `\`${t}\``).join('/');
  return `1. **先摸清协议对应关系**：运行 \`hbus provider list\` 可见支持第三方渠道的原生 CLI 及其协议要求（${anth} 需 \`--anthropic\`；${oai} 需 \`--openai\`；${dual} 双协议均支持；${nat} 仅走自带登录）。`;
}

function renderPlaybooksDeviceSupported(g) {
  const list = g.deviceSupported.map((t) => `\`${t}\``).join(' / ');
  return `\`hbus\` 绝不会替用户自动登录，也不会在体检或派活报错时自动触发登录；仅当用户明确要求登录支持无头设备码的 ${g.deviceSupported.length} 款工具（${list}）时，严格按下面两步配合（避免代理一边阻塞等待、用户一边看不到链接而卡死）：`;
}

function renderPlaybooksDeviceUnsupported(g) {
  const list = g.deviceUnsupported.map((t) => `\`${t}\``).join(' / ');
  return `3. **边界与不支持的工具**：授权链接与设备码仅暂存守护进程内存、终态立即擦除、绝不写盘或日志；${list} 不支持无头设备码交接，直接指引用户在原终端完成官方登录或改用第三方渠道；受管子代理无权执行任何 \`hbus auth\` 命令。`;
}

function renderThemeChipRules(raw, mode = 'light') {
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

function validateCatalogOrderArrays(raw, mismatches) {
  const allTypes = (raw.clis ?? []).map((c) => c.type);
  if (Array.isArray(raw.showcaseOrder)) {
    const missing = allTypes.filter((t) => !raw.showcaseOrder.includes(t));
    const unknown = raw.showcaseOrder.filter((t) => !allTypes.includes(t));
    if (missing.length || unknown.length) {
      mismatches.push({
        location: `${CATALOG_REL_PATH} (showcaseOrder)`,
        expected: 'exact match with clis',
        actual: JSON.stringify({ missing, unknown }),
      });
    }
  }
  if (Array.isArray(raw.routingOrder)) {
    const originTypes = (raw.clis ?? []).filter((c) => !c.routing?.genericFallback).map((c) => c.type);
    const missing = originTypes.filter((t) => !raw.routingOrder.includes(t));
    const unknown = raw.routingOrder.filter((t) => !originTypes.includes(t));
    if (missing.length || unknown.length) {
      mismatches.push({
        location: `${CATALOG_REL_PATH} (routingOrder)`,
        expected: 'exact match with non-fallback clis',
        actual: JSON.stringify({ missing, unknown }),
      });
    }
  }
}

function checkCompactLines(content, rel, noCompact, mismatches) {
  const compactLines = content.split(/\r?\n/).filter((l) => l.includes('/compact')).join('\n');
  for (const c of noCompact) {
    const ok = compactLines.includes(`\`${c.type}\``) || compactLines.includes(c.label);
    if (!ok) {
      mismatches.push({
        location: `${rel} (/compact exception)`,
        expected: `/compact note mentions ${c.label} or \`${c.type}\``,
        actual: 'missing non-compact CLI on /compact line',
      });
    }
  }
}

function planCatalogDerived(root, raw) {
  const filePlans = [];
  const mismatches = [];
  let checkedTargets = 0;

  validateCatalogOrderArrays(raw, mismatches);

  const catalog = (raw.clis ?? []).map((cli) => describeCliInstall(cli));
  const groups = deriveGroups(raw);

  // 1. SETUP_FOR_AI.md
  const setupPath = join(root, 'SETUP_FOR_AI.md');
  if (existsSync(setupPath)) {
    checkedTargets += 1;
    const prev = readFileSync(setupPath, 'utf8');
    const { content, missingMarkers } = applyBlockEdits(prev, [
      { label: 'CLI_SUMMARY_BULLETS', markers: MARKERS.setupSummary, body: renderSetupSummaryBullets(raw, groups) },
      { label: 'CLI_VERSIONS_TABLE', markers: MARKERS.setupTable, body: renderCliMatrixMarkdown(catalog) },
    ]);
    for (const m of missingMarkers) {
      mismatches.push({ location: `SETUP_FOR_AI.md (${m.label})`, expected: `${m.markers[0]} ... ${m.markers[1]}`, actual: 'missing auto-sync markers' });
    }
    if (!content.includes(`${groups.total} 款原生 CLI`)) {
      mismatches.push({ location: 'SETUP_FOR_AI.md (CLI heading count)', expected: `${groups.total} 款原生 CLI`, actual: 'CLI count out of sync' });
    }
    filePlans.push({ rel: 'SETUP_FOR_AI.md', abs: setupPath, prev, next: content });
  }

  // 2. assets/badges/<type>-{light,dark}.svg + composite wall-{light,dark}.svg / wall-en-{light,dark}.svg
  const badgesDir = join(root, 'assets', 'badges');
  const wallWidths = { zh: null, en: null };
  if (existsSync(badgesDir)) {
    checkedTargets += 1;
    const renderedBadges = { light: new Map(), dark: new Map() };
    let allBadgesReady = true;
    for (const cli of raw.clis ?? []) {
      for (const mode of ['light', 'dark']) {
        const rel = `assets/badges/${cli.type}-${mode}.svg`;
        const abs = join(root, rel);
        if (!existsSync(abs)) {
          allBadgesReady = false;
          mismatches.push({ location: rel, expected: 'existing badge SVG preserving original brand glyph', actual: 'missing file' });
          continue;
        }
        const prev = readFileSync(abs, 'utf8');
        try {
          const next = renderBadgeSvg(prev, cli);
          renderedBadges[mode].set(cli.type, next);
          filePlans.push({ rel, abs, prev, next });
        } catch (err) {
          allBadgesReady = false;
          mismatches.push({ location: rel, expected: 'valid badge SVG template', actual: err?.message ?? String(err) });
        }
      }
    }
    if (allBadgesReady && (raw.clis?.length ?? 0) > 0) {
      const showcaseClis = orderedClis(raw, 'showcaseOrder');
      for (const lang of ['zh', 'en']) {
        for (const mode of ['light', 'dark']) {
          const wallItems = showcaseClis.map((c) => ({ id: `${c.type}-${mode}`, svg: renderedBadges[mode].get(c.type) }));
          const moreName = lang === 'en' ? `more-en-${mode}.svg` : `more-${mode}.svg`;
          const morePath = join(badgesDir, moreName);
          if (existsSync(morePath)) {
            wallItems.push({ id: moreName.replace(/\.svg$/u, ''), svg: readFileSync(morePath, 'utf8') });
          }
          const wallRel = lang === 'en' ? `assets/badges/wall-en-${mode}.svg` : `assets/badges/wall-${mode}.svg`;
          const wallAbs = join(root, wallRel);
          const prev = existsSync(wallAbs) ? readFileSync(wallAbs, 'utf8') : null;
          const eol = prev ? detectEol(prev) : '\n';
          const { svg: next, width } = renderBadgeWallSvg(wallItems, { lang, eol });
          if (mode === 'light') wallWidths[lang] = width;
          filePlans.push({ rel: wallRel, abs: wallAbs, prev, next });
        }
      }
    }
  }

  // 3. README.md & README.en.md
  for (const [rel, lang] of [
    ['README.md', 'zh'],
    ['README.en.md', 'en'],
  ]) {
    const abs = join(root, rel);
    if (!existsSync(abs)) continue;
    checkedTargets += 1;
    const prev = readFileSync(abs, 'utf8');
    const { content, missingMarkers } = applyBlockEdits(prev, [
      { label: 'CLI_BADGES', markers: MARKERS.readmeBadges, body: renderReadmeBadges(raw, groups, lang, wallWidths[lang]) },
      { label: 'CLI_MATRIX', markers: MARKERS.readmeMatrix, body: renderReadmeMatrix(raw, lang) },
    ]);
    for (const m of missingMarkers) {
      mismatches.push({ location: `${rel} (${m.label})`, expected: `${m.markers[0]} ... ${m.markers[1]}`, actual: 'missing auto-sync markers' });
    }
    filePlans.push({ rel, abs, prev, next: content });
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
      { label: 'SKILL_ORIGIN_RULE', markers: MARKERS.skillOrigin, body: renderSkillOriginRule(raw, groups) },
      { label: 'SKILL_OPS_SUMMARY', markers: MARKERS.skillOps, body: renderSkillOpsSummary(groups) },
    ]);
    for (const m of missingMarkers) {
      mismatches.push({ location: `${rel} (${m.label})`, expected: `${m.markers[0]} ... ${m.markers[1]}`, actual: 'missing auto-sync markers' });
    }
    checkCompactLines(content, rel, groups.noCompact, mismatches);
    filePlans.push({ rel, abs: skillPath, prev, next: content });
  }

  const routingPath = join(root, 'packages', 'agentd', 'cli', 'skill', 'references', 'routing.md');
  if (existsSync(routingPath)) {
    checkedTargets += 1;
    const rel = 'packages/agentd/cli/skill/references/routing.md';
    const prev = readFileSync(routingPath, 'utf8');
    const { content, missingMarkers } = applyBlockEdits(prev, [
      { label: 'ROUTING_ORIGINS_TABLE', markers: MARKERS.routingTable, body: renderRoutingOriginsTable(raw, groups) },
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
      { label: 'PLAYBOOKS_PROVIDER_PROTOCOLS', markers: MARKERS.playbooksProtocols, body: renderPlaybooksProtocols(groups) },
      { label: 'PLAYBOOKS_DEVICE_LOGIN_SUPPORTED', markers: MARKERS.playbooksDeviceSupported, body: renderPlaybooksDeviceSupported(groups) },
      { label: 'PLAYBOOKS_DEVICE_LOGIN_UNSUPPORTED', markers: MARKERS.playbooksDeviceUnsupported, body: renderPlaybooksDeviceUnsupported(groups) },
    ]);
    for (const m of missingMarkers) {
      mismatches.push({ location: `${rel} (${m.label})`, expected: `${m.markers[0]} ... ${m.markers[1]}`, actual: 'missing auto-sync markers' });
    }
    if (!content.includes(`全部 ${groups.total} 款工具`)) {
      mismatches.push({ location: `${rel} (doctor CLI count)`, expected: `全部 ${groups.total} 款工具`, actual: 'CLI count out of sync' });
    }
    checkCompactLines(content, rel, groups.noCompact, mismatches);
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

  for (const plan of filePlans) {
    if (plan.prev === null) {
      mismatches.push({
        location: plan.rel,
        expected: `synced with ${CATALOG_REL_PATH}`,
        actual: 'missing generated file (run: npm run catalog:sync)',
      });
    } else if (normEol(plan.prev) !== normEol(plan.next)) {
      mismatches.push({
        location: plan.rel,
        expected: `synced with ${CATALOG_REL_PATH}`,
        actual: 'out of date (run: npm run catalog:sync)',
      });
    }
  }

  return { checked: checkedTargets > 0, checkedTargets, filePlans, mismatches };
}

export function checkCatalogDerived(root = DEFAULT_ROOT, { rawCatalog = null } = {}) {
  const raw = rawCatalog ?? readRawCatalog(root);
  if (!raw) return { ok: true, checked: false, checkedTargets: 0, mismatches: [] };
  const plan = planCatalogDerived(root, raw);
  return { ok: plan.mismatches.length === 0, checked: plan.checked, checkedTargets: plan.checkedTargets, mismatches: plan.mismatches };
}

export function syncCatalogDerived(root = DEFAULT_ROOT, { dryRun = false, rawCatalog = null } = {}) {
  const raw = rawCatalog ?? readRawCatalog(root);
  if (!raw) return { changedFiles: [], dryRun, skipped: true };
  const plan = planCatalogDerived(root, raw);
  const structuralErrors = plan.mismatches.filter(
    (m) =>
      m.actual === 'missing auto-sync markers' ||
      m.actual === 'missing file' ||
      m.actual === 'missing frontmatter CLI list' ||
      m.expected === 'valid badge SVG template',
  );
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
