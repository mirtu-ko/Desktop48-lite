// 统一维护仓库内所有版本号，避免发版时只改了一处：
//   node scripts/version.mjs check [expected]
//   node scripts/version.mjs set <version>
//
// 发布流程：先提交版本号改动，再打 v<version> tag；release workflow 只校验，不改文件。

import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const root = fileURLToPath(new URL('..', import.meta.url));
const VERSION_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;

const files = {
  packageJson: 'package.json',
  packageLock: 'package-lock.json',
  tauriConf: 'src-tauri/tauri.conf.json',
  cargoToml: 'src-tauri/Cargo.toml',
  cargoLock: 'src-tauri/Cargo.lock',
};

function read(rel) {
  // Windows checkout 默认把文本文件转换成 CRLF；版本正则与 JSON 里的换行按 LF 书写，
  // 这里统一归一化，避免只有 Windows job 在读取 Cargo.lock / Cargo.toml 时校验失败。
  return readFileSync(path.join(root, rel), 'utf8').replace(/\r\n/g, '\n');
}

function writeIfChanged(rel, content) {
  if (read(rel) !== content) write(rel, content);
}

function readJson(rel) {
  return JSON.parse(read(rel));
}

function write(rel, content) {
  writeFileSync(path.join(root, rel), content);
}

function readVersions() {
  const packageJson = readJson(files.packageJson);
  const packageLock = readJson(files.packageLock);
  const tauriConf = readJson(files.tauriConf);
  const cargoToml = read(files.cargoToml);
  const cargoLock = read(files.cargoLock);

  const tomlPackage = cargoToml.match(/^\[package\][\s\S]*?^version\s*=\s*"([^"]+)"/m);
  if (!tomlPackage) throw new Error(`${files.cargoToml} 的 [package] 未找到 version`);

  const cargoPackageName = cargoToml.match(/^\[package\][\s\S]*?^name\s*=\s*"([^"]+)"/m);
  if (!cargoPackageName) throw new Error(`${files.cargoToml} 的 [package] 未找到 name`);
  const escapedName = cargoPackageName[1].replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const lockPackage = cargoLock.match(
    new RegExp(`\\[\\[package\\]\\]\\nname = "${escapedName}"\\nversion = "([^"]+)"`),
  );
  if (!lockPackage) throw new Error(`${files.cargoLock} 未找到 ${cargoPackageName[1]} 的 package 版本`);

  return {
    packageJson: packageJson.version,
    packageLock: packageLock.version,
    packageLockRoot: packageLock.packages?.['']?.version,
    tauriConf: tauriConf.version,
    cargoToml: tomlPackage[1],
    cargoLock: lockPackage[1],
  };
}

function check(expected) {
  const actual = readVersions();
  const src = actual.packageJson;
  if (!VERSION_RE.test(src ?? '')) {
    throw new Error(`${files.packageJson} 的版本 ${src} 不是合法 semver`);
  }

  const mismatches = Object.entries(actual).filter(([, value]) => value !== src);
  if (mismatches.length > 0) {
    const lines = mismatches.map(([key, value]) => `  ${key}: ${value}（应为 ${src}）`);
    throw new Error(`仓库版本号不一致：\n${lines.join('\n')}`);
  }
  if (expected !== undefined && src !== expected) {
    throw new Error(`仓库版本 ${src} 与期望版本 ${expected} 不一致`);
  }

  console.log(`版本一致：${src}`);
  return src;
}

function sync(expected) {
  if (!expected || !VERSION_RE.test(expected)) {
    throw new Error('用法：node scripts/version.mjs set <version>（例如 0.2.9）');
  }

  const packageJson = readJson(files.packageJson);
  packageJson.version = expected;
  writeIfChanged(files.packageJson, `${JSON.stringify(packageJson, null, 2)}\n`);

  const packageLock = readJson(files.packageLock);
  packageLock.version = expected;
  if (!packageLock.packages?.['']) {
    throw new Error(`${files.packageLock} 缺少 packages[""]`);
  }
  packageLock.packages[''].version = expected;
  writeIfChanged(files.packageLock, `${JSON.stringify(packageLock, null, 2)}\n`);

  const tauriConf = readJson(files.tauriConf);
  tauriConf.version = expected;
  writeIfChanged(files.tauriConf, `${JSON.stringify(tauriConf, null, 2)}\n`);

  const cargoToml = read(files.cargoToml);
  const sectionStart = cargoToml.search(/^\[package\]$/m);
  if (sectionStart < 0) throw new Error(`${files.cargoToml} 缺少 [package]`);
  const afterStart = cargoToml.slice(sectionStart + '[package]'.length);
  const nextHeaderOffset = afterStart.search(/^\[/m);
  const sectionEnd =
    nextHeaderOffset < 0 ? cargoToml.length : sectionStart + '[package]'.length + nextHeaderOffset;
  const packageSection = cargoToml.slice(sectionStart, sectionEnd);
  const nameMatch = packageSection.match(/^name\s*=\s*"([^"]+)"/m);
  if (!nameMatch) throw new Error(`${files.cargoToml} 的 [package] 缺少 name`);
  if (!/^version\s*=\s*"[^"]*"/m.test(packageSection)) {
    throw new Error(`${files.cargoToml} 的 [package] 缺少 version`);
  }
  const nextSection = packageSection.replace(
    /^version\s*=\s*"[^"]*"/m,
    `version = "${expected}"`,
  );
  writeIfChanged(files.cargoToml, cargoToml.slice(0, sectionStart) + nextSection + cargoToml.slice(sectionEnd));

  const cargoLock = read(files.cargoLock);
  const escapedName = nameMatch[1].replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const lockRe = new RegExp(
    `(\\[\\[package\\]\\]\\nname = "${escapedName}"\\nversion = ")[^"]+(")`,
  );
  if (!lockRe.test(cargoLock)) throw new Error(`${files.cargoLock} 未找到 ${nameMatch[1]}`);
  writeIfChanged(files.cargoLock, cargoLock.replace(lockRe, `$1${expected}$2`));

  check(expected);
  console.log(`已将全部版本号更新为 ${expected}；请运行 npm run check 后提交并打 tag v${expected}`);
}

try {
  const [command, expected] = process.argv.slice(2);
  if (command === 'check') {
    check(expected);
  } else if (command === 'set') {
    sync(expected);
  } else {
    throw new Error('用法：node scripts/version.mjs <check [expected] | set <version>>');
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
}
