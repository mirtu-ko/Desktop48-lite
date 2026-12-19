# Desktop48 lite

口袋48 的桌面客户端。自 0.3.0 起使用 Native Shell（NSH 0.10）构建：TSX 界面 + 共享 Rust
核心 `crates/desktop48-core`；旧 Tauri 2 + Vue 3 客户端停止构建与发布。

## 功能

- **直播与回放**：真实直播/回放列表与详情、独立播放浮窗、原生 RTMP → FLV 录制、原生 HLS 回放下载与任务中心；口袋聊天室实时弹幕、互动榜与手动发送。
- **公演**：公开排期按团体与开演时间游标分页，进行中公演直播与已结束公演回放。
- **专辑**：曲库与专辑搜索、专辑详情、内嵌音频播放、播放队列/播放列表、随机与自动续播。
- **成员与总选**：成员库、关注/屏蔽、搜索/排序/密度、生日墙与数据看板、成员详情与履历；总选历史档案与成员总选履历。
- **房间**：关注房间列表与排序/置顶、大/小房间页签、精华消息、QChat 只读/实时收发与回复引用、暗号门禁、大/小房间未读角标与分割线、媒体消息与图片查看器下载。
- **账号与设置**：真实口袋短信/密码/Token 登录、多账号与同账号大/小号切换、签到、关注同步；B 站 Cookie 保存/校验、网络诊断、下载目录、播放窗置顶、消息字号、屏蔽名单、数据目录健康与还原点恢复。
- **数据保护**：独立应用身份与数据目录、首次接管备份、主库损坏恢复与只读保护、写前外部修改检测；旧 Electron 数据一次性导入。

尚未迁移：B 站直播源、B 站关注列表与 B 站弹幕（当前仅保留 B 站 Cookie 保存/校验），系统钥匙串（凭证以 0600 权限明文保存在数据目录），房间部分能力（口袋关注/取关双写、翻牌提问、按日期查看历史、临时房间、删除自己发送的消息、两栏切换、相册批量下载），以及提示音、自动弹幕、公演开播提醒、专辑歌单持久化与总选实时榜单等；明细见
[docs/release-notes.md](docs/release-notes.md)。

## 数据与首次启动

- 应用 id 为 `com.desktop48.nsh`，使用独立数据目录；不会自动读取或改写旧 Tauri 版（`com.desktop48.lite`）的数据，
  先备份到 `backups/takeover-<UTC>/`（保留最近 3 份），目录 `0700` / 自有文件 `0600`。
- 主库损坏但 `.bak` 正常时自动恢复并另存损坏副本；两者都损坏时进入只读保护；设置 → 应用
  可查看数据目录、健康状态、备份位置与还原点恢复。
- 旧 Tauri 凭证（`pocket48-accounts.json`、B 站 cookie）与运行态保持原样、不读取不迁移，
  首次使用需重新登录。升级前请先完全退出旧版。
- 升级、回滚、备份与手动恢复步骤见 [docs/release-notes.md](docs/release-notes.md)。

## 开发

需要 NSH 0.10.0（本仓库工具链在 `.tools/nsh`，CI 通过 `native-shell/setup-nsh` 安装）、
Rust 1.90+，本地检查脚本需要 Node 22+。

```bash
# 应用开发与单独检查
cd apps/desktop48
../../.tools/nsh/bin/nsh run       # 开发模式（热更新）
../../.tools/nsh/bin/nsh check     # TSX + Rust 扩展类型/编译
../../.tools/nsh/bin/nsh test      # Rust 扩展 + 无头 UI/模型测试
../../.tools/nsh/bin/nsh package --target macos --arch arm64 --sign - -o dist/macos
```

```bash
# 仓库根目录：本地等价 CI（Cargo workspace fmt/clippy/core 测试 + nsh check/test）
npm run check
```

CI 见 `.github/workflows/ci.yml`（macOS / Windows / Linux 矩阵），打 `v*` 标签由
`.github/workflows/release.yml` 打包并发布 GitHub Release。本地检查脚本优先使用
`.tools/nsh/bin/nsh`，否则回退 PATH 上的 `nsh`。

## 结构

```text
apps/desktop48/              NSH 客户端（TSX 界面、App.tsx、src/）
  ext/desktop48-native/      nshm Rust 适配层（DTO + Desktop48Backend）
  src/app/                   唯一状态层 store（snapshot/account signal + 命令）
  src/features/              按业务域拆分的页面、纯 view-model 与功能模块
  src/shared/                共享 UI 基元、布局与工具函数
  src/player/                播放器孤岛（模板 / 消息协议 / 内联运行时）
crates/desktop48-core/       共享领域核心（按 data/network/accounts/catalog/rooms/streaming/support 分组）
docs/                        架构、生产接管方案与发行说明
scripts/check.mjs            本地等价 CI
Cargo.toml                   Cargo workspace（core + NSH 扩展）
```

NSH 分层、共享核心边界、状态模型与播放器孤岛见 [docs/architecture.md](docs/architecture.md)；
生产数据接管与回滚方案见 [docs/production-cutover.md](docs/production-cutover.md)。
