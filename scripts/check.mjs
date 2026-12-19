// 本地等价 CI：与 .github/workflows/ci.yml 的检查步骤保持一致，跨平台。
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { appDir, isWindows, resolveNsh, root } from './nsh.mjs';

const nsh = resolveNsh();

const steps = [
  ['cargo', ['fmt', '--all', '--', '--check']],
  ['cargo', ['clippy', '--workspace', '--all-targets', '--', '-D', 'warnings']],
  ['cargo', ['test', '-p', 'desktop48-core']],
  [nsh, ['check'], appDir],
  [nsh, ['test'], appDir],
];

for (const [command, args, stepCwd] of steps) {
  const result = spawnSync(command, args, {
    cwd: stepCwd ?? root,
    stdio: 'inherit',
    // Windows 下 PATH 命令经 shell 解析；仓库内绝对路径的 nsh.exe 直接执行，避免空格被 cmd 拆分。
    shell: isWindows && !path.isAbsolute(command),
  });
  if (result.error) {
    console.error(result.error.message);
    process.exit(1);
  }
  if (result.status !== 0) process.exit(result.status ?? 1);
}
console.log('OK: 本地检查全部通过');
