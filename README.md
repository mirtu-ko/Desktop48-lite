# Desktop48 lite

口袋48 的桌面客户端，[Desktop48.app](https://github.com/mirtu-ko/Desktop48.app)（Electron + Vue 3）的
Tauri 2 重构版：去掉 Electron 主进程，网络与系统能力改由 Rust 承载。

渲染层（Vue 3 + Vite + Element Plus）基本原样保留，只替换进程边界——所有 `window.mainAPI` 调用
经一个通用桥转发到 Rust。

## 功能

直播 / 回放 / 公演 / 专辑 / 成员 / 总选 / 房间 / 消息 / 设置；RTMP 转流、HLS 回放、独立播放窗、
口袋（可发送）与 B 站弹幕（常驻滚动流、历史检索、徽章与气泡皮肤、进场 / 全屏礼物特效）、
房间未读与小房间、房间提醒（大 / 小房间房主发言与个人开播）与系统通知、下载与录制。

房间可发言、可删除自己发的消息（云信 QChat：需先点输入框建连）；
口袋账号支持大号 / 小号切换（同一账号下已绑定的主号与小号，切换后房间连接与未读按新号重来）；
消息页（`#/rooms/messages`）浏览私信会话，语音 / 视频 / 翻牌内容按类型渲染，并可直接发翻牌提问。
关闭主窗口会隐藏到托盘并保持后台运行；通过托盘“显示主窗口”唤回，或“退出应用”显式退出并停止房间连接与未读检测。

## 开始

```bash
npm install
npm run dev        # tauri dev（自动起 Vite 1420）
npm run build:app  # 日常构建，只出 .app
npm run build      # 发版构建，额外出 .dmg
npm run test       # 前端单测（Vitest）
npm run check      # CI 等价：版本一致性 + 前端单测 + typecheck + build:web + fmt + clippy + cargo test
```

发版前先同步全部版本号并校验，再提交、打 tag：

```bash
npm run version:set -- 0.2.9   # 同步 package / lock / tauri.conf / Cargo.toml / Cargo.lock
npm run check
git add package.json package-lock.json src-tauri/tauri.conf.json src-tauri/Cargo.toml src-tauri/Cargo.lock
git commit -m "chore(release): 同步 v0.2.9 源码版本号"
git tag -a v0.2.9 -m "Desktop48 lite v0.2.9"
git push origin main v0.2.9
```

首次启动会导入旧版 Electron 数据（成员库、关注名单、配置、设备 ID），幂等且只读源目录。
凭证不导入（旧版用 `safeStorage` 加密，跨实现解不开），需要重新登录。

## 安装包大小

以 v0.2.5 的 Release 资产为例（四舍五入到 0.1 MB），最后一列是 Electron 原版 v0.3.2 的同平台安装包：

| 平台 | 安装包 | 大小 | Electron 原版 |
| --- | --- | --- | --- |
| Windows x64 | `.exe`（NSIS） | 4.8 MB | 110 MB |
| Windows x64 | `.msi` | 6.7 MB | / |
| macOS arm64 | `.dmg` | 7.3 MB | 106 MB |
| macOS x64 | `.dmg` | 7.8 MB | 112 MB |
| Linux x64 | `.deb` / `.rpm` | 8.7 MB | 96.9 MB（`.deb`） |
| Linux x64 | `.AppImage` | 82.9 MB | 112 MB |

macOS 的体积是应用本体，Linux 的 `.deb` / `.rpm` 只带二进制、WebKitGTK 用系统的；
`.AppImage` 为了免安装把整套 WebKitGTK 运行时打了进去，所以大一个数量级，
但即便如此仍比 Electron 原版小。

## 结构

```
src/
  main.ts             入口：装 mainAPI 后加载 bootstrap
  mainAPI.ts          Electron preload 契约 → invoke('main_api')
  bridge.ts           通道契约表 + call()
  types.ts            前端 DTO
  App.vue             主窗壳
  components/floats/  播放窗根组件
  common/ preload/    纯类型与 IPC 契约
  renderer/src/       从原版迁入的渲染层
test/                 前端单测
src-tauri/src/
  bridge/mod.rs       上下文 / 窗口权限表 / 按域路由
  bridge/channels/    各域通道实现
  lib.rs              启动装配、唯一 command `main_api`、退出清理
  examples/probe.rs   无 GUI 端到端探针（走同一个桥）
```

数据落盘分冷热两个文件：`database.json` 存成员库与配置，`user-flags.json` 存关注 / 屏蔽 / 隐藏
名单——改名单只重写 KB 级标记文件（300ms 防抖），启动时逐字段合并：新文件缺字段就回退旧库，
并把旧库里的名单字段迁出清理。（算法与凭证口径见 `docs/pocket-pa-sign.md`。）

Rust 模块按域划分：`net`（出口闸门）、`identity`、`database` / `db_slot`、`migrate`、
`pocket`（账号与凭证）、`media` / `tasks`（转流与任务）、
`hls`（回放下载：m3u8 解析 / TS 解封装 / AVC+AAC / MP4 封装 + faststart 重排，纯 Rust 实现）、
`rtmp`（直播拉流与录制：握手 / play / FLV tag 封装，纯 Rust 实现）、
`nim*` / `danmaku` / `room*` / `unread`（弹幕与房间）、`bilibili*`、`float_window` /
`float_chrome` / `window_geometry` / `windows`（窗口）、`platform`（平台差异唯一出口）、
`app_log` / `feedback`。

## 开发环境

需要 Node 22+ 与 Rust **1.90+**（下限来自 `tauri` / `muda` 等依赖；升级 Tauri 后先跑
`cargo metadata` 看依赖最高 MSRV，再改 `src-tauri/Cargo.toml` 的 `rust-version`）。
CI 见 `.github/workflows/ci.yml`（含 Linux 系统依赖清单）。
