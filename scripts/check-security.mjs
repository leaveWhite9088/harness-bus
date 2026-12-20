import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { existsSync, lstatSync, readdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const GHSA_RE = /GHSA-[0-9a-z]{4}-[0-9a-z]{4}-[0-9a-z]{4}/i;
const BINARY_EXT_RE = /\.(png|jpg|jpeg|gif|ico|woff2?|zip|pdf|tgz)$/i;
const HIGH_SEVERITIES = new Set(['high', 'critical']);

export const SECRET_RULES = [
  { name: 'Vendor sk- key', re: /\bsk-(?!api-test-|ant-test-|proj-test-|secret-|xxxx|your-|test)[A-Za-z0-9_-]{20,}\b/g },
  { name: 'Google AIza key', re: /\bAIza[0-9A-Za-z_-]{35}\b/g },
  { name: 'GitHub token', re: /\bgh[pousr]_[A-Za-z0-9]{30,}\b/g },
  { name: 'AWS AKIA key', re: /\bAKIA[0-9A-Z]{16}\b/g },
  { name: 'PEM private key', re: /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/g },
];

export function redactSecret(match) {
  const s = String(match ?? '');
  if (s.startsWith('-----BEGIN')) return '-----BEGIN [REDACTED]-----';
  if (s.startsWith('sk-')) return 'sk-***[REDACTED]';
  if (s.startsWith('AIza')) return 'AIza***[REDACTED]';
  if (s.startsWith('AKIA')) return 'AKIA***[REDACTED]';
  const gh = /^gh[pousr]_/.exec(s);
  if (gh) return `${gh[0]}***[REDACTED]`;
  return '[REDACTED]';
}

export function scanLineForSecrets(line, ctx) {
  const hits = [];
  for (const rule of SECRET_RULES) {
    rule.re.lastIndex = 0;
    let m;
    while ((m = rule.re.exec(line)) !== null) {
      hits.push({ ...ctx, rule: rule.name, redacted: redactSecret(m[0]) });
    }
  }
  return hits;
}

export function scanTextForSecrets(text, ctx = {}) {
  const hits = [];
  const lines = String(text ?? '').split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const lineHits = scanLineForSecrets(lines[i], { ...ctx, line: i + 1 });
    for (const h of lineHits) hits.push(h);
  }
  return hits;
}

function normalizeAdvisoryId(value) {
  if (!value) return '';
  const str = String(value).trim();
  const ghsa = GHSA_RE.exec(str);
  return ghsa ? ghsa[0].toUpperCase() : str.toLowerCase();
}

function extractViaAdvisoryIds(viaObj) {
  const ids = new Set();
  for (const field of [viaObj?.advisory, viaObj?.url, viaObj?.id, viaObj?.source]) {
    if (field == null || field === '') continue;
    const raw = String(field).trim();
    const ghsa = GHSA_RE.exec(raw);
    if (ghsa) ids.add(ghsa[0].toUpperCase());
    if (/^https?:\/\//i.test(raw)) ids.add(raw.toLowerCase());
  }
  return [...ids];
}

function formatViaLabel(viaObj) {
  const ids = extractViaAdvisoryIds(viaObj);
  if (ids.length) return ids[0];
  if (viaObj?.source != null) return `advisory#${viaObj.source}`;
  if (viaObj?.title) return String(viaObj.title).slice(0, 60);
  return 'unknown-advisory';
}

export function evaluateAuditVulnerabilities(vulns, allowEntries = [], nowIso = new Date().toISOString().slice(0, 10)) {
  const activeAllow = (allowEntries ?? [])
    .filter((item) => item && item.reviewBy && item.reviewBy >= nowIso)
    .map((item) => {
      const advisoryIds = new Set(
        [item.advisory, item.advisoryUrl, ...(Array.isArray(item.advisories) ? item.advisories : [])]
          .filter(Boolean)
          .map(normalizeAdvisoryId),
      );
      const packages = new Set((item.affectedChains ?? [item.package]).filter(Boolean));
      if (item.package) packages.add(item.package);
      return { item, advisoryIds, packages };
    })
    .filter((entry) => entry.advisoryIds.size > 0);

  const map = vulns && typeof vulns === 'object' ? vulns : {};

  function matchingAllowEntriesForAdvisory(pkgName, viaObj) {
    const viaIds = extractViaAdvisoryIds(viaObj);
    if (!viaIds.length) return [];
    const targetPkg = viaObj?.name || pkgName;
    return activeAllow.filter(
      (entry) =>
        (entry.packages.has(targetPkg) || entry.packages.has(pkgName)) &&
        viaIds.some((id) => entry.advisoryIds.has(id)),
    );
  }

  function analyzePackage(pkgName, visiting = new Set()) {
    const v = map[pkgName];
    if (!v) return { covered: false, advisoryGroups: [], reasons: [`missing vulnerability metadata for ${pkgName}`] };
    if (!HIGH_SEVERITIES.has(v.severity)) return { covered: true, advisoryGroups: [], reasons: [] };
    if (visiting.has(pkgName)) return { covered: true, advisoryGroups: [], reasons: [] };

    const viaList = Array.isArray(v.via) ? v.via : [];
    if (viaList.length === 0) {
      return { covered: false, advisoryGroups: [], reasons: [`${pkgName}(${v.severity}: no advisory metadata)`] };
    }

    const nextVisiting = new Set(visiting);
    nextVisiting.add(pkgName);
    const advisoryGroups = [];
    const reasons = [];

    for (const via of viaList) {
      if (typeof via === 'string') {
        const depRes = analyzePackage(via, nextVisiting);
        if (!depRes.covered) {
          reasons.push(...depRes.reasons);
          continue;
        }
        for (const group of depRes.advisoryGroups) {
          const chainAllowed = group.entries.filter((entry) => entry.packages.has(pkgName));
          if (chainAllowed.length === 0) {
            reasons.push(`${pkgName}(${v.severity}: ${group.label} via ${via} not in allowlist affectedChains)`);
          } else {
            advisoryGroups.push({ label: group.label, entries: chainAllowed });
          }
        }
      } else if (via && typeof via === 'object') {
        const viaSeverity = via.severity ?? v.severity;
        if (!HIGH_SEVERITIES.has(viaSeverity)) continue;
        const label = formatViaLabel(via);
        const hits = matchingAllowEntriesForAdvisory(pkgName, via);
        if (hits.length === 0) {
          reasons.push(`${pkgName}(${viaSeverity}: ${label})`);
        } else {
          advisoryGroups.push({ label, entries: hits });
        }
      } else {
        reasons.push(`${pkgName}(${v.severity}: malformed via entry)`);
      }
    }

    return {
      covered: reasons.length === 0 && advisoryGroups.length > 0,
      advisoryGroups,
      reasons: [...new Set(reasons)],
    };
  }

  const highOrCritical = Object.values(map).filter((v) => v && HIGH_SEVERITIES.has(v.severity));
  const covered = [];
  const unhandled = [];
  for (const v of highOrCritical) {
    const res = analyzePackage(v.name);
    if (res.covered) covered.push(v);
    else unhandled.push({ name: v.name, severity: v.severity, reasons: res.reasons });
  }
  return { highOrCritical, covered, unhandled };
}

function walkFiles(dir, { skipDirs = null } = {}) {
  if (!existsSync(dir)) return [];
  const out = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    let st;
    try {
      st = lstatSync(p);
    } catch {
      continue;
    }
    if (st.isSymbolicLink()) continue;
    if (st.isDirectory()) {
      if (skipDirs?.has(name)) continue;
      out.push(...walkFiles(p, { skipDirs }));
    } else if (st.isFile() && st.size <= 5 * 1024 * 1024 && !BINARY_EXT_RE.test(name)) out.push(p);
  }
  return out;
}

function listGitWorkspaceFiles(root) {
  const parseZ = (buf) => buf.toString('utf8').split('\0').filter(Boolean);
  const tracked = parseZ(execFileSync('git', ['ls-files', '-z'], { cwd: root }));
  const untracked = parseZ(execFileSync('git', ['ls-files', '--others', '--exclude-standard', '-z'], { cwd: root }));
  const files = [];
  for (const relPath of new Set([...tracked, ...untracked])) {
    if (BINARY_EXT_RE.test(relPath)) continue;
    const full = join(root, relPath);
    let st;
    try {
      st = lstatSync(full);
    } catch {
      continue;
    }
    if (st.isFile() && !st.isSymbolicLink() && st.size <= 5 * 1024 * 1024) files.push(full);
  }
  return files;
}

function scanGitHistoryStream(root) {
  return new Promise((resolveScan, rejectScan) => {
    const proc = spawn('git', ['log', '-p', '--all'], { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] });
    const hits = [];
    let stderr = '';
    let currentCommit = 'unknown';
    let currentFile = '(diff)';

    proc.stderr.on('data', (chunk) => {
      if (stderr.length < 4096) stderr += chunk.toString('utf8');
    });

    const rl = createInterface({ input: proc.stdout, crlfDelay: Infinity });
    rl.on('line', (line) => {
      const commitMatch = /^commit ([0-9a-f]{7,40})\b/.exec(line);
      if (commitMatch) {
        currentCommit = commitMatch[1].slice(0, 12);
        currentFile = '(commit-meta)';
        return;
      }
      const fileMatch = /^\+\+\+ b\/(.+)$/.exec(line);
      if (fileMatch) {
        currentFile = fileMatch[1];
        return;
      }
      const lineHits = scanLineForSecrets(line, { scope: 'git-history', commit: currentCommit, file: currentFile });
      for (const h of lineHits) hits.push(h);
    });

    proc.on('error', rejectScan);
    proc.on('close', (code) => {
      if (code !== 0) rejectScan(new Error(stderr.trim() || `git log exited with code ${code}`));
      else resolveScan(hits);
    });
  });
}

function scanFileList(files, scope, root) {
  const hits = [];
  for (const file of files) {
    let text;
    try {
      text = readFileSync(file, 'utf8');
    } catch {
      continue;
    }
    const rel = file.startsWith(root) ? relative(root, file).replace(/\\/g, '/') : file;
    for (const h of scanTextForSecrets(text, { scope, file: rel })) hits.push(h);
  }
  return hits;
}

function collectRuntimeArtifactFiles(baseDir) {
  if (!existsSync(baseDir)) return [];
  return [
    ...walkFiles(join(baseDir, 'global'), { skipDirs: new Set(['tools']) }).filter((f) => f.endsWith('.log') || /[\\/]audit\.jsonl$/i.test(f)),
    ...walkFiles(join(baseDir, 'workspaces'), { skipDirs: new Set(['worktrees']) }).filter((f) => /\.(?:log|jsonl|md)$/i.test(f)),
  ];
}

function semverLte(a, b) {
  const pa = String(a || '').split('.').map((x) => Number.parseInt(x, 10) || 0);
  const pb = String(b || '').split('.').map((x) => Number.parseInt(x, 10) || 0);
  for (let i = 0; i < 3; i += 1) {
    if (pa[i] !== pb[i]) return pa[i] < pb[i];
  }
  return true;
}

function isMain() {
  if (!process.argv[1]) return false;
  return resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));
}

async function runCli() {
  const ignoreAllowlist = process.argv.includes('--no-allowlist');
  const secretsOnly = process.argv.includes('--secrets-only');
  const allowOffline = process.argv.includes('--allow-offline') || process.env.HARNESS_BUS_OFFLINE_AUDIT === '1';
  const scanPersonalLogs =
    process.argv.includes('--scan-personal-logs') || process.env.HARNESS_BUS_SCAN_PERSONAL_LOGS === '1';
  let failed = false;

  const reportScan = (label, hits) => {
    console.log(`  ${hits.length === 0 ? '✓' : '✗'} ${label} …… ${hits.length === 0 ? '通过（0 命中）' : `失败（${hits.length} 命中）`}`);
    if (hits.length > 0) {
      failed = true;
      for (const h of hits.slice(0, 20)) {
        const loc = h.commit ? `${h.commit} ${h.file}` : `${h.file}${h.line ? `:${h.line}` : ''}`;
        console.error(`    - [${h.scope}] ${h.rule} @ ${loc} (${h.redacted})`);
      }
      if (hits.length > 20) {
        console.error(`    - ... 其余 ${hits.length - 20} 条已省略`);
      }
    }
  };

  console.log(secretsOnly ? '=== [1/1] SEC-05 明文密钥泄漏扫描 ===' : '=== [1/3] SEC-05 明文密钥泄漏扫描 ===');

  let historyHits = [];
  try {
    historyHits = await scanGitHistoryStream(ROOT);
  } catch (err) {
    console.error('  ✗ 无法读取 Git 提交历史:', err.message);
    failed = true;
  }
  reportScan('扫描提交历史', historyHits);

  const workspaceFiles = [...new Set([...listGitWorkspaceFiles(ROOT), ...walkFiles(join(ROOT, 'packages', 'web', 'dist'))])];
  reportScan('扫描工作区与前端产物', scanFileList(workspaceFiles, 'workspace', ROOT));

  const runtimeFiles = [
    ...walkFiles(join(ROOT, 'logs')),
    ...collectRuntimeArtifactFiles(join(ROOT, 'packages', 'agentd', 'data')),
  ];
  if (process.env.AGENTD_DATA_DIR) {
    runtimeFiles.push(...collectRuntimeArtifactFiles(resolve(process.env.AGENTD_DATA_DIR)));
  } else if (scanPersonalLogs) {
    runtimeFiles.push(...collectRuntimeArtifactFiles(join(homedir(), '.harness-bus')));
  }
  reportScan('扫描运行日志', scanFileList([...new Set(runtimeFiles)], 'runtime-logs', ROOT));

  if (secretsOnly) {
    console.log(failed ? '\n=> ✗ CHECK-SECURITY (SECRETS-ONLY) FAILED (退出码 1)' : '\n=> ✓ CHECK-SECURITY (SECRETS-ONLY) PASSED (退出码 0)');
    process.exit(failed ? 1 : 0);
  }

  console.log('\n=== [2/3] SEC-06 依赖漏洞基线审计 ===');

  const allowFile = join(ROOT, 'scripts', 'security-allowlist.json');
  const allowEntries = !ignoreAllowlist && existsSync(allowFile) ? JSON.parse(readFileSync(allowFile, 'utf8')).allowlist ?? [] : [];

  const npmCmd = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  const auditProc = spawnSync(npmCmd, ['audit', '--json', '--registry=https://registry.npmjs.org'], {
    cwd: ROOT,
    encoding: 'utf8',
    timeout: 15_000,
    shell: process.platform === 'win32',
  });

  let vulns = null;
  try {
    const parsed = JSON.parse(auditProc.stdout || '{}');
    if (parsed.vulnerabilities) vulns = parsed.vulnerabilities;
  } catch {
  }

  if (!vulns) {
    if (!allowOffline) {
      console.log('  ✗ 在线审计接口连接超时或受限；离线开发请显式传 --allow-offline 或设置 HARNESS_BUS_OFFLINE_AUDIT=1 进行离线基线核验');
      failed = true;
      vulns = {};
    } else {
      const lock = JSON.parse(readFileSync(join(ROOT, 'package-lock.json'), 'utf8'));
      const picoVer = lock.packages?.['node_modules/picomatch']?.version ?? '';
      vulns = {};
      if (picoVer && semverLte(picoVer, '4.0.7')) {
        if (lock.packages?.['node_modules/picomatch']) {
          vulns.picomatch = {
            name: 'picomatch',
            severity: 'high',
            via: [{ name: 'picomatch', severity: 'high', url: 'https://github.com/advisories/GHSA-fc5q-39xc-vjpf' }],
          };
        }
        const chainVia = {
          fdir: ['picomatch'],
          tinyglobby: ['fdir', 'picomatch'],
          vite: ['tinyglobby'],
          '@vitejs/plugin-react': ['vite'],
          '@tailwindcss/vite': ['vite'],
        };
        for (const [pkg, via] of Object.entries(chainVia)) {
          if (lock.packages?.[`node_modules/${pkg}`]) {
            vulns[pkg] = { name: pkg, severity: 'high', via };
          }
        }
      }
      console.log('  ! 在线审计接口连接超时或受限，已按 --allow-offline 回退至 package-lock.json 离线基线核验');
    }
  }

  const { covered, unhandled } = evaluateAuditVulnerabilities(vulns, allowEntries);
  if (unhandled.length > 0) {
    console.log(
      `  ✗ 发现未登记处置的高危/严重依赖项 ${unhandled.length} 条: ${unhandled.map((v) => v.reasons.join(' | ') || `${v.name}(${v.severity})`).join(', ')}`,
    );
    failed = true;
  } else {
    console.log(
      `  ✓ 未登记高危/严重漏洞 0 条（已书面登记受控构建期依赖 ${covered.length} 条，复审有效期内）`,
    );
  }

  console.log('\n=== [3/3] SEC-01..04 / SEC-07..08 与注入反例回归 ===');
  const secTest = spawnSync(process.execPath, [join(ROOT, 'packages', 'agentd', 'test', 'unit', 'security-audit-test.mjs')], {
    cwd: ROOT,
    stdio: 'inherit',
  });
  if (secTest.status !== 0) failed = true;

  console.log(failed ? '\n=> ✗ CHECK-SECURITY FAILED (退出码 1)' : '\n=> ✓ CHECK-SECURITY PASSED (退出码 0)');
  process.exit(failed ? 1 : 0);
}

if (isMain()) {
  runCli().catch((err) => {
    console.error(`✗ ${err?.message ?? err}`);
    process.exit(1);
  });
}
