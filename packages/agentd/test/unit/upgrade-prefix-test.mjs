import { PACKAGE_NAME, buildUpgradeNpmArgs, detectInstallPrefix } from '../../cli/update.mjs';
import { check } from '../lib/scheduler.mjs';

console.log('\n=== upgrade install prefix ===\n');

check(
  'detects a POSIX npm global package prefix',
  detectInstallPrefix(`/usr/local/lib/node_modules/${PACKAGE_NAME}`, { platform: 'linux' }) === '/usr/local',
);
check(
  'detects a Windows npm global package prefix',
  detectInstallPrefix('C:\\Users\\Ada\\AppData\\Roaming\\npm\\node_modules\\@leavewhite9088\\harness-bus', { platform: 'win32' }) === 'C:\\Users\\Ada\\AppData\\Roaming\\npm',
);
check(
  'rejects source checkouts and other package paths',
  detectInstallPrefix('/workspace/harness-bus', { platform: 'linux' }) === null
    && detectInstallPrefix('/usr/local/node_modules/@leavewhite9088/harness-bus', { platform: 'linux' }) === null
    && detectInstallPrefix('C:\\workspace\\harness-bus', { platform: 'win32' }) === null,
);
check(
  'builds npm arguments with an install prefix',
  JSON.stringify(buildUpgradeNpmArgs('1.2.3', { installPrefix: '/opt/homebrew' }))
    === JSON.stringify(['install', '-g', '--prefix', '/opt/homebrew', `${PACKAGE_NAME}@1.2.3`]),
);
check(
  'builds standard global npm arguments without an install prefix',
  JSON.stringify(buildUpgradeNpmArgs('latest'))
    === JSON.stringify(['install', '-g', `${PACKAGE_NAME}@latest`]),
);

console.log(process.exitCode ? '\n=> ✗ UPGRADE PREFIX TEST FAILED' : '\n=> ✓ UPGRADE PREFIX TEST OK');
process.exit(process.exitCode ?? 0);
