#!/usr/bin/env node
// 跨平台开发启动脚本：npm run dev [-- <nsh run 的参数>]
// 自动定位仓库内 nsh（或 PATH 上的 nsh），并在 apps/desktop48 目录下执行 nsh run。
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { appDir, isWindows, resolveNsh } from './nsh.mjs';

const nsh = resolveNsh();
const localNsh = path.isAbsolute(nsh);
const args = ['run', ...process.argv.slice(2)];

console.log(`> ${nsh} ${args.join(' ')}`);
console.log(`  cwd: ${appDir}`);

const result = spawnSync(nsh, args, {
  cwd: appDir,
  stdio: 'inherit',
  // PATH 回退到 `nsh` 时，Windows 需要经 shell 解析 .exe/.cmd；
  // 仓库内本地二进制直接执行，避免路径含空格被 cmd 拆分。
  shell: isWindows && !localNsh,
});

if (result.error) {
  console.error(result.error.message);
  process.exit(1);
}
process.exit(result.status ?? 1);
