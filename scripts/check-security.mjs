import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, lstatSync, readdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const ignoreAllowlist = process.argv.includes('--no-allowlist');
const allowOffline = process.argv.includes('--allow-offline') || process.env.HARNESS_BUS_OFFLINE_AUDIT === '1';
let failed = false;

const SECRET_RULES = [
  { name: 'Vendor sk- key', re: /\bsk-(?!api-test-|ant-test-|proj-test-|secret-|xxxx|your-|test)[A-Za-z0-9_-]{20,}\b/g },
  { name: 'Google AIza key', re: /\bAIza[0-9A-Za-z_-]{35}\b/g },
  { name: 'GitHub token', re: /\bgh[pousr]_[A-Za-z0-9]{30,}\b/g },
  { name: 'AWS AKIA key', re: /\bAKIA[0-9A-Z]{16}\b/g },
  { name: 'PEM private key', re: /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/g },
];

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
    } else if (st.isFile() && st.size <= 5 * 1024 * 1024 && !/\.(png|jpg|jpeg|gif|ico|woff2?|zip|pdf)$/i.test(name)) out.push(p);
  }
  return out;
}

function scanText(text) {
  let count = 0;
  for (const rule of SECRET_RULES) {
    const m = text.match(rule.re);
    if (m) count += m.length;
  }
  return count;
}

function reportScan(label, hits) {
  console.log(`  ${hits === 0 ? '✓' : '✗'} ${label} …… ${hits === 0 ? '通过（0 命中）' : `失败（${hits} 命中）`}`);
  if (hits > 0) failed = true;
}

const scanFiles = (files) => files.reduce((sum, f) => sum + scanText(readFileSync(f, 'utf8')), 0);

console.log('=== [1/3] SEC-05 明文密钥泄漏扫描 ===');

let historyHits = 0;
try {
  historyHits = scanText(execFileSync('git', ['log', '-p', '--all'], { cwd: ROOT, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }));
} catch (err) {
  console.error('  ✗ 无法读取 Git 提交历史:', err.message);
  failed = true;
}
reportScan('扫描提交历史', historyHits);

const tracked = execFileSync('git', ['ls-files'], { cwd: ROOT, encoding: 'utf8' })
  .trim()
  .split('\n')
  .filter((f) => f && !/\.(png|jpg|jpeg|gif|ico|woff2?)$/i.test(f))
  .map((f) => join(ROOT, f))
  .filter((p) => existsSync(p));
reportScan('扫描工作区与前端产物', scanFiles([...new Set([...tracked, ...walkFiles(join(ROOT, 'packages', 'web', 'dist'))])]));

function collectRuntimeArtifactFiles(baseDir) {
  if (!existsSync(baseDir)) return [];
  return [
    ...walkFiles(join(baseDir, 'global'), { skipDirs: new Set(['tools']) }).filter((f) => f.endsWith('.log') || /[\\/]audit\.jsonl$/i.test(f)),
    ...walkFiles(join(baseDir, 'workspaces'), { skipDirs: new Set(['worktrees']) }).filter((f) => /\.(?:log|jsonl|md)$/i.test(f)),
  ];
}

const dataDir = process.env.AGENTD_DATA_DIR ? resolve(process.env.AGENTD_DATA_DIR) : join(homedir(), '.harness-bus');
reportScan(
  '扫描运行日志',
  scanFiles([
    ...new Set([
      ...walkFiles(join(ROOT, 'logs')),
      ...collectRuntimeArtifactFiles(dataDir),
      ...collectRuntimeArtifactFiles(join(ROOT, 'packages', 'agentd', 'data')),
    ]),
  ]),
);

console.log('\n=== [2/3] SEC-06 依赖漏洞基线审计 ===');

const allowFile = join(ROOT, 'scripts', 'security-allowlist.json');
const allowEntries = !ignoreAllowlist && existsSync(allowFile) ? JSON.parse(readFileSync(allowFile, 'utf8')).allowlist ?? [] : [];
const nowIso = new Date().toISOString().slice(0, 10);
const activeAllowedPkgs = new Set();
for (const item of allowEntries) {
  if (item.reviewBy && item.reviewBy >= nowIso) {
    for (const pkg of item.affectedChains ?? [item.package]) activeAllowedPkgs.add(pkg);
  }
}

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

function semverLte(a, b) {
  const pa = String(a || '').split('.').map((x) => Number.parseInt(x, 10) || 0);
  const pb = String(b || '').split('.').map((x) => Number.parseInt(x, 10) || 0);
  for (let i = 0; i < 3; i += 1) {
    if (pa[i] !== pb[i]) return pa[i] < pb[i];
  }
  return true;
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
      for (const pkg of ['picomatch', 'fdir', 'tinyglobby', 'vite', '@vitejs/plugin-react', '@tailwindcss/vite']) {
        if (lock.packages?.[`node_modules/${pkg}`]) vulns[pkg] = { name: pkg, severity: 'high' };
      }
    }
    console.log('  ! 在线审计接口连接超时或受限，已按 --allow-offline 回退至 package-lock.json 离线基线核验');
  }
}

const highOrCritical = Object.values(vulns).filter((v) => v.severity === 'high' || v.severity === 'critical');
const unhandled = highOrCritical.filter((v) => !activeAllowedPkgs.has(v.name));
const covered = highOrCritical.filter((v) => activeAllowedPkgs.has(v.name));

if (unhandled.length > 0) {
  console.log(`  ✗ 发现未登记处置的高危/严重依赖项 ${unhandled.length} 条: ${unhandled.map((v) => `${v.name}(${v.severity})`).join(', ')}`);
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
