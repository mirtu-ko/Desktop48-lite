# Desktop48 Native

口袋48 的桌面客户端 **NSH 预览版**（TSX 界面 + 共享 Rust 核心 `crates/desktop48-core`）。
本分支 `nsh/main` 用于持续迭代预览版本，暂不替代正式版；仓库 `main` 上仍是旧 Tauri 2 + Vue 3 正式客户端（`v0.2.x`）。两者应用身份与数据目录独立，可同时安装。

## 功能

- **直播与回放**：真实直播/回放列表（列表态 180 秒自动轮询、空态 120 秒待机监控）与详情、直播卡片「视频」角标与 22×22 圆形星标关注角标（与连麦/PK 角标互斥让位）、回放按团体/队伍/成员级联筛选与搜索、回放页关注成员头像快速筛选条（在役优先、暂休/退团/荣誉毕业生折叠、与级联筛选共用筛选轴、成员详情「看 TA 的回放」预置成员筛选）、独立播放浮窗（支持 `live` / `playback` / `video` 三类窗口及 30–34px / 320→1200 标题栏高度曲线）、原生 RTMP → FLV 录制、原生 HLS 回放下载与任务中心；直播与回放统一的 200/500 条常驻滚动弹幕流（悬停复制/`+1` 跟发预填/时间跳转、上翻 10 秒无操作自动回底、3000 条本场历史与全量回放原地检索面板及播放进度分隔线）、等级/粉丝牌/名牌/勋章展示计划、9-patch 自定义气泡皮肤、`libpag` WebGL 进场特效横幅与全屏礼物特效串行队列；直播公告、互动榜 / 连麦贡献榜（「连麦中 / PK 中」卡片角标）与手动发送；直播 / 房间送礼面板与待核对锁定。
- **B 站直播与公演源**：设置保存/扫码登录/校验 B 站 Cookie 后展示「Bilibili」子页与 B 站关注开播列表，独立浮窗播 B 站 HTTP-FLV（FLV 候选全失败时回退本地 HLS 代理）；公演直播可设「B 站优先」，按实时房间标题匹配官方直播间，失败静默回落 48 官方源；B 站弹幕（WBI 签名、合包解压、表情图、公演房间退避匹配、多窗共享会话）与画质切换，B 站图床经主进程 Referer 代理加载。
- **凭证安全**：口袋48账号 token 与 B 站 Cookie 优先写入系统钥匙串（macOS Keychain / Windows Credential Manager / Linux Secret Service），不可用时才降级为 0600 权限明文并提示。
- **公演**：公开排期按团体与开演时间游标分页，进行中公演直播与已结束公演回放。
- **影音**：整合「专辑 / 官方视频 / 官网精选」三标签并受远程紧急开关控制（fail-open 默认全开，5 分钟定时刷新）；曲库与专辑搜索、专辑详情、内嵌音频播放、播放队列/播放列表、随机与自动续播、左下角播放条/迷你黑胶播放呼吸光环；官方视频支持分团/分类筛选、分页加载与独立 `video` 浮窗播放；官网精选支持分团/栏目筛选并通过系统浏览器打开 `http(s)` 外链；全站网络请求接入域名级熔断器，影音三数据源保留本地最后成功快照缓存与失败重试提示。
- **成员与总选**：成员库、关注/屏蔽、搜索/排序/密度、生日墙与数据看板、成员详情与履历、成员微博外链入口（解析 `wbName` / `wbUid` 并在详情卡打开 `https://weibo.com/u/<uid>`）；总选历史档案与成员总选履历。
- **房间与开播提醒**：关注房间列表与排序/置顶、口袋关注/取关双写、大/小房间页签（含关闭标记）与窄宽头部自适应（≤700px 按钮折叠为图标、≤620px 隐藏副标题与队徽、频道页签横向滚动）、精华消息、QChat 只读/实时收发与回复引用（进房与后台共享单连接最多 95 路频道订阅、连接超 8 秒显示快速重连按钮、只看房主/全部消息无闪烁切换）、房间消息装扮（头像框叠加、九宫格气泡皮肤与角标/GIF 四角装饰、聊天背景色/图片与亮度自适应浅深色调）、统一 `inspectChannel` 门禁复核与小房间门禁卡最新消息预览、小房间只读预览（开发调试开关）、大/小房间未读角标与分割线、未读跳转胶囊与一键已读、按成员配置大房间/小房间发言与个人开播系统通知（350ms 合并、前台静默缓冲、点击通知直达大/小房间或直播浮窗）、网页分享卡、删除自己发送的消息、媒体消息与图片查看器单图/相册批量下载、按日期查看历史、临时房间入口/关闭。
- **消息与翻牌**：房间/消息双页签与消息红点；私信消息盒（会话列表与 `lastTime` 游标分页、单会话历史倒序转正序、文字/图片/语音/视频与翻牌记录归一、媒体域名白名单、看过清未读、语音互斥播放）；房间资料卡（口袋已关注非官方成员）与消息会话内发翻牌提问（价格表、回答形式与公开范围、最低鸡腿校验、余额/实名/禁言门禁、防重复提交、确认弹层、偏好记忆）。
- **账号与设置**：真实口袋短信/密码/Token/丝瓜 OAuth 登录、多账号与同账号大/小号切换、签到、关注同步；B 站 Cookie 保存/清除/校验与扫码登录、弹幕四项显示开关（徽章 / 气泡皮肤 / 进场特效 / 礼物特效）、房间消息分区（字号三档 + 头像框 / 气泡皮肤 / 聊天背景三项独立开关）、消息与开播系统通知总览与管理、网络诊断、下载目录、播放窗置顶、屏蔽名单、数据目录健康与还原点恢复；开发构建专属调试组（复制调试 Token、11 项口袋聊天室模拟报文预设与自定义注入、原始报文 NDJSON 抓包、帧率与长帧监控）。
- **数据保护**：独立应用身份与数据目录、首次接管备份、主库损坏恢复与只读保护、写前外部修改检测；旧 Electron 数据一次性导入；运行日志写入 `logs/main.log`（5 MiB 轮转、保留 7 天并镜像 stderr）。
- **应用壳与系统能力**：跨平台系统托盘常驻（点击关闭按钮隐藏至托盘保持后台提醒，托盘菜单一键打开主窗口或彻底退出，单实例二次启动自动唤起）、右下角回顶按钮（滚动超过 240pt 才显示）、应用级快捷键（Cmd/Ctrl+1..7 切 Dock、Cmd/Ctrl+R 刷新当前页、Cmd/Ctrl+, 打开设置、Home 回顶、调试构建 Cmd/Ctrl+Shift+T 复制 Token）、Dock 当前项与页签双击刷新/回顶、标题栏双击最大化、主窗口未读角标同步系统（Dock / 任务栏 / Linux 角标）、按工作区自适应初始窗口并在显示器变化时仅回收越界窗口。
- **匿名统计**：按旧版 Umami 口径直报 `/api/send`（固定主机名 `Desktop48.native`，与原版共用 website），页面访问与功能事件只带低基数枚举/分桶与必要业务名（排障类事件保留原版口径的 liveId），不带 Cookie、提问内容或鸡腿数额；开发构建不上报。

尚未迁移（按原版源码核对）：应用内自动更新与更新横幅、问题反馈与回复、缓存占用统计与清理；h5.48.cn 应用内网页分享窗（NSH 仍交系统浏览器打开）。按 lite 版范围明确不迁移：成员生日贺卡分享图、预备生/队伍升格期许界面。旧清单中的「提示音、自动弹幕、公演开播提醒、专辑歌单持久化、总选实时榜单」未在原版 v0.3.4 找到对应实现，不再作为对照缺口。B 站登录采用官方扫码 + Cookie 粘贴（NSH WebView 不提供内嵌浏览器 Cookie 读取），明细见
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

需要 NSH 0.11.1（本仓库工具链在 `.tools/nsh`，CI 通过 `native-shell/setup-nsh` 安装）、
Rust 1.90+，本地检查脚本需要 Node 22+。

```bash
# 仓库根目录：跨平台开发启动（自动定位 nsh 与 apps/desktop48，可用 -- 透传 nsh run 参数）
npm run dev
npm run dev -- --target tui        # 例如指定 NSH 目标端
```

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

CI 见 `.github/workflows/ci.yml`（仅 `nsh/main` 分支与 PR，macOS / Windows / Linux 矩阵）；打
`nsh-v*` 标签由 `.github/workflows/release.yml` 打包并发布 **NSH 预览版** GitHub pre-release（与正式版 `v*` 标签隔离）。
本地检查脚本优先使用 `.tools/nsh/bin/nsh`，否则回退 PATH 上的 `nsh`。

## 结构

```text
apps/desktop48/              NSH 客户端（TSX 界面、App.tsx、src/）
  ext/desktop48-native/      nshm Rust 适配层（DTO + Desktop48Backend）
  src/app/                   唯一状态层 store（snapshot/account signal + 命令）
  src/features/              按业务域拆分的页面、纯 view-model 与功能模块
  src/shared/                共享 UI 基元、布局与工具函数
  src/player/                播放器孤岛（模板 / 消息协议；运行时由 Rust 媒体服务提供）
crates/desktop48-core/       共享领域核心（按 data/network/accounts/catalog/rooms/streaming/support 分组）
docs/                        架构、生产接管方案与发行说明
scripts/check.mjs            本地等价 CI
Cargo.toml                   Cargo workspace（core + NSH 扩展）
```

NSH 分层、共享核心边界、状态模型与播放器孤岛见 [docs/architecture.md](docs/architecture.md)；
生产数据接管与回滚方案见 [docs/production-cutover.md](docs/production-cutover.md)。
