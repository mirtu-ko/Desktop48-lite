// 本地等价 CI：与 .github/workflows/ci.yml 的检查步骤保持一致，跨平台。
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const root = fileURLToPath(new URL('..', import.meta.url));
const useShell = process.platform === 'win32';
const localNsh = path.join(
  root,
  '.tools',
  'nsh',
  'bin',
  process.platform === 'win32' ? 'nsh.exe' : 'nsh',
);
const nsh = existsSync(localNsh) ? localNsh : 'nsh';
const appDir = 'apps/desktop48';

const steps = [
  ['cargo', ['fmt', '--all', '--', '--check']],
  ['cargo', ['clippy', '--workspace', '--all-targets', '--', '-D', 'warnings']],
  ['cargo', ['test', '-p', 'desktop48-core']],
  [nsh, ['check'], appDir],
  [nsh, ['test'], appDir],
];

for (const [command, args, stepCwd] of steps) {
  const result = spawnSync(command, args, {
    cwd: stepCwd ? path.join(root, stepCwd) : root,
    stdio: 'inherit',
    shell: useShell,
  });
  if (result.error) {
    console.error(result.error.message);
    process.exit(1);
  }
  if (result.status !== 0) process.exit(result.status ?? 1);
}
console.log('OK: 本地检查全部通过');
