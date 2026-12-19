// 共享的仓库路径与 NSH 可执行文件解析（跨 macOS / Windows / Linux）。
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

export const root = fileURLToPath(new URL('..', import.meta.url));
export const isWindows = process.platform === 'win32';
export const appDir = path.join(root, 'apps', 'desktop48');

// 优先使用仓库自带的 .tools/nsh/bin/nsh(.exe)，否则回退 PATH 上的 nsh。
export function resolveNsh() {
  const local = path.join(root, '.tools', 'nsh', 'bin', isWindows ? 'nsh.exe' : 'nsh');
  return existsSync(local) ? local : 'nsh';
}
