import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

// `hbus ui` opens the dashboard with xdg-open/open/cmd. When an opener is not installed,
// spawn reports ENOENT as an async 'error' event; unhandled, it kills the CLI.
const commonUrl = new URL('../../cli/common.mjs', import.meta.url).href;
const cliDir = fileURLToPath(new URL('../../cli', import.meta.url));
const emptyPath = mkdtempSync(join(tmpdir(), 'hbus-no-opener-'));

try {
  // On Windows, CreateProcess still resolves System32\cmd.exe even with an empty PATH,
  // which would launch the user's real browser during tests. Force the linux opener path
  // on win32 so we still exercise a real async ENOENT 'error' event from child_process.spawn.
  const callExpr =
    process.platform === 'darwin'
      ? "openBrowser('http://127.0.0.1:1/', { platform: 'darwin', env: { PATH: process.env.PATH } })"
      : "openBrowser('http://127.0.0.1:1/', { platform: 'linux', env: { PATH: process.env.PATH, DISPLAY: ':0' } })";
  const script = `import(${JSON.stringify(commonUrl)}).then(({ openBrowser, resolveBrowserOpener }) => {
    const macDesktop = resolveBrowserOpener('http://127.0.0.1:1/', { platform: 'darwin', env: {} });
    const macSsh = resolveBrowserOpener('http://127.0.0.1:1/', { platform: 'darwin', env: { SSH_CONNECTION: '1.2.3.4 22 5.6.7.8 22' } });
    const macSshBrowser = resolveBrowserOpener('http://127.0.0.1:1/', { platform: 'darwin', env: { SSH_TTY: '/dev/ttys001', BROWSER: '/usr/local/bin/remote-open' } });
    const headless = resolveBrowserOpener('http://127.0.0.1:1/', { platform: 'linux', env: {} });
    const desktop = resolveBrowserOpener('http://127.0.0.1:1/', { platform: 'linux', env: { DISPLAY: ':0' } });
    const wayland = resolveBrowserOpener('http://127.0.0.1:1/', { platform: 'linux', env: { WAYLAND_DISPLAY: 'wayland-0' } });
    const custom = resolveBrowserOpener('http://127.0.0.1:1/', { platform: 'linux', env: { BROWSER: '/usr/bin/custom-browser:firefox' } });
    const wsl = resolveBrowserOpener('http://127.0.0.1:1/', { platform: 'linux', env: { WSL_DISTRO_NAME: 'Ubuntu' } });
    if (macDesktop?.cmd !== 'open') process.exit(10);
    if (macSsh !== null) process.exit(17);
    if (macSshBrowser?.cmd !== '/usr/local/bin/remote-open') process.exit(18);
    if (openBrowser('http://127.0.0.1:1/', { platform: 'darwin', env: { SSH_CONNECTION: '1 2 3 4' } }) !== false) process.exit(19);
    if (headless !== null) process.exit(11);
    if (desktop?.cmd !== 'xdg-open') process.exit(12);
    if (wayland?.cmd !== 'xdg-open') process.exit(13);
    if (custom?.cmd !== '/usr/bin/custom-browser') process.exit(14);
    if (wsl?.cmd !== 'cmd.exe') process.exit(15);
    if (openBrowser('http://127.0.0.1:1/', { platform: 'linux', env: {} }) !== false) process.exit(16);
    ${callExpr};
    setTimeout(() => process.exit(0), 300);
  });`;
  const env = { ...process.env };
  for (const k of Object.keys(env)) {
    if (k.toLowerCase() === 'path') delete env[k];
  }
  env.PATH = emptyPath;
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    encoding: 'utf8',
    env,
  });
  assert.equal(r.status, 0, `openBrowser crashed without an opener: ${r.stderr}`);
  assert.equal(r.stderr.trim(), '', `unexpected stderr from openBrowser: ${r.stderr}`);
} finally {
  rmSync(emptyPath, { recursive: true, force: true });
}

// Guard all async spawn() calls in cli/*.mjs so none can emit an unhandled 'error' event.
for (const name of readdirSync(cliDir).filter((f) => f.endsWith('.mjs'))) {
  const lines = readFileSync(join(cliDir, name), 'utf8').split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    if (!/\bspawn\s*\(/.test(lines[i])) continue;
    const windowText = lines.slice(i, i + 16).join('\n');
    assert.match(
      windowText,
      /\.(?:on|once)\s*\(\s*['"]error['"]/,
      `${name}:${i + 1} calls spawn() without an 'error' listener`,
    );
  }
}

console.log('open-browser test passed');
