# Desktop48 lite · NSH 客户端

Native Shell（NSH）预览客户端，由 `nsh/main` 分支持续迭代，暂不替代正式版（旧 Tauri 2 + Vue 3
仍在 `main` 发布 `v0.2.x`）。应用名 `Desktop48 lite`，应用身份 `com.desktop48.nsh`，运行时 NSH 0.10.1。

## 目录结构

```text
App.tsx                 壳层、导航与浮窗编排
nsh.json                应用配置（id / version / singleInstance / 扩展依赖）
nsh.lock                扩展依赖锁
icon.png                应用图标
src/
  app/store.ts          唯一状态层：snapshot/account signal + 命令
  features/
    account/            账号页、口袋关注镜像
    albums/             专辑页、详情、播放器控制器与 view-model
    downloads/          下载中心与 view-model
    elections/          总选页、履历弹窗、数据与 view-model
    live/               直播页、Bilibili 子页、弹幕、公演源与 view-model
    members/            成员库、详情、资料卡与 view-model
    rooms/              房间页、图片查看器、消息/房间 view-model
    settings/           设置页与静态链接
    shows/              公演页与 view-model
  shared/
    lib/                布局计算、拼音排序、窗口几何与 Umami 匿名统计等纯函数/基础设施
    ui/                 按钮、图标、Toast、动效、刷新按钮与主题常量
  player/               播放器孤岛：模板 / 消息协议
  assets/               图标与静态资源
ext/desktop48-native/   原生扩展（Rust）：DTO + Desktop48Backend
```

领域逻辑在共享核心 [`../../crates/desktop48-core`](../../crates/desktop48-core)，扩展只做
nshm 适配与薄转发。凭证、受保护流地址与上游 secret 保留在 Rust，不进入任何 DTO。

## 运行与验证

```sh
# 在仓库根目录启动开发模式（跨平台，自动定位 nsh 与 apps/desktop48）
npm run dev

# 在仓库根目录一次跑完：Cargo workspace fmt/clippy/core 测试 + nsh check/test
npm run check

# 或在 apps/desktop48/ 下单独执行（优先使用 ../../.tools/nsh/bin/nsh）
../../.tools/nsh/bin/nsh run       # 开发模式
../../.tools/nsh/bin/nsh check     # TSX + Rust 扩展类型/编译
../../.tools/nsh/bin/nsh test      # Rust 后端 + 无头 UI/模型测试
../../.tools/nsh/bin/nsh package --target macos --arch arm64 --sign - -o dist/macos
```

## 数据目录

应用使用自己的数据目录（macOS `~/Library/Application Support/com.desktop48.nsh`，Windows
`%APPDATA%\com.desktop48.nsh`，Linux `$XDG_DATA_HOME/com.desktop48.nsh`），目录 0700、
自有数据文件 0600、`.desktop48.lock` 独占锁、首次接管备份与损坏保护由
`desktop48-core::production` 负责。旧 Tauri 版（`com.desktop48.lite`）的数据目录不会被读取或
改写；如需沿用旧数据，按发行说明手动复制 `database.json` / `user-flags.json` 到新数据目录。

## 文档

- 仓库说明与发版：[`../../README.md`](../../README.md)
- 架构与边界：[`../../docs/architecture.md`](../../docs/architecture.md)
- 数据目录接管与回滚：[`../../docs/production-cutover.md`](../../docs/production-cutover.md)
- 0.3.0 发行说明：[`../../docs/release-notes.md`](../../docs/release-notes.md)
