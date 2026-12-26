// Tauri / Cargo 命令的跨平台入口：npm scripts 统一调用本文件。
// POSIX 下加载 ~/.cargo/env；Windows 下直接调用项目内 CLI，不改写 PATH。
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { platform } from 'node:os';
import { fileURLToPath } from 'node:url';

const [command, ...args] = process.argv.slice(2);
if (!command) {
  console.error('用法: node scripts/tauri.mjs <command> [args...]');
  process.exit(1);
}

const isWindows = platform() === 'win32';
let child;
let childEnv = process.env;

if (isWindows) {
  // Windows 的 Rust 默认是 MSVC 工具链；缺 Visual Studio Build Tools 的 C++ 组件时
  // rustc 找不到 link.exe，会卡在所有依赖的 build script 上。
  // 本机只有 MSYS2/MinGW 时，回退到 GNU 工具链即可正常 dev / build。
  const vswhere = 'C:\\Program Files (x86)\\Microsoft Visual Studio\\Installer\\vswhere.exe';
  const hasMsvc = existsSync(vswhere) && spawnSync(vswhere, [
    '-latest',
    '-products', '*',
    '-requires', 'Microsoft.VisualStudio.Component.VC.Tools.x86.x64',
    '-property', 'installationPath',
  ], { encoding: 'utf8' }).stdout?.trim().length > 0;
  const hasExplicitLinker = Boolean(process.env.LINK || process.env.CARGO_TARGET_X86_64_PC_WINDOWS_MSVC_LINKER);
  if (!hasMsvc && !hasExplicitLinker && !process.env.RUSTUP_TOOLCHAIN) {
    const gnuToolchain = 'stable-x86_64-pc-windows-gnu';
    const hasGnu = spawnSync('rustup', ['run', gnuToolchain, 'rustc', '--version'], {
      encoding: 'utf8',
      // rustup 是 .exe，直接按绝对名解析，避免依赖 cmd 的 PATH 查找
      shell: false,
    }).status === 0;
    if (hasGnu) {
      childEnv = { ...process.env, RUSTUP_TOOLCHAIN: gnuToolchain };
      console.warn(`[tauri] 未检测到 MSVC 链接器，使用 GNU 工具链（${gnuToolchain}）`);
    }
  }
}

if (!isWindows) {
  child = spawnSync(
    'bash',
    ['-c', '. "$HOME/.cargo/env" 2>/dev/null || true; exec "$@"', 'bash', command, ...args],
    { stdio: 'inherit' },
  );
} else if (command === 'tauri') {
  // 绕开 cmd 的 PATH 解析，直接使用本地安装的 CLI。
  const cli = fileURLToPath(new URL('../node_modules/@tauri-apps/cli/tauri.js', import.meta.url));
  child = spawnSync(process.execPath, [cli, ...args], { stdio: 'inherit', env: childEnv });
} else {
  // cargo 由用户终端的 PATH 解析（rustup 安装时写入）。
  child = spawnSync(command, args, { stdio: 'inherit', shell: true, env: childEnv });
}

if (child.error) {
  console.error(child.error.message);
  process.exit(1);
}
process.exit(child.status ?? 1);
