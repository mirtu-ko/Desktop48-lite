# 架构：共享核心与 NSH 客户端

NSH 客户端（`apps/desktop48/`）与共享核心（`crates/desktop48-core/`）在预览分支 `nsh/main`
上持续迭代，暂不替代正式版；仓库 `main` 仍是旧 Tauri 2 + Vue 3 正式客户端（`v0.2.x`）。共享逻辑只向
`crates/desktop48-core` 沉淀，TSX 侧不为双轨兼容设计。

## 总览

```
┌──────────────────────────────────────────────────────────────┐
│ apps/desktop48/（TSX + NSH 运行时）                          │
│   App.tsx            壳层、导航、浮窗编排                     │
│   src/features/*     按业务域组织的页面、功能模块与 view-model │
│   src/shared/*       共享 UI 基元、布局与纯函数               │
│   src/player/*       播放器孤岛：模板 / 消息协议                │
│   src/app/store.ts   唯一状态层：snapshot/account signal + 命令│
└───────────────────────────┬──────────────────────────────────┘
                            │ nshm 绑定（类型化 DTO，凭证不出现）
┌───────────────────────────▼──────────────────────────────────┐
│ apps/desktop48/ext/desktop48-native（Rust 适配层）          │
│   backend.rs  Desktop48Backend：数据目录装配 + 方法转发       │
│   dto.rs      core 模型 → JsObject 映射                       │
│   paths.rs    平台路径解析                                     │
└───────────────────────────┬──────────────────────────────────┘
                            │ 直接依赖
┌───────────────────────────▼──────────────────────────────────┐
│ crates/desktop48-core（共享领域核心，无 UI / 无 Tauri）        │
│   data/        database / fsutil / legacy / production        │
│   network/     api / circuit / diagnose / identity / net       │
│   accounts/    account / bilibili / pocket_auth               │
│   catalog/     albums / live / members / shows / videos       │
│   rooms/       nim* / room_* / unread / room_alerts / pocket_* │
│   streaming/   media / pocket_bubble_skin / *_effect / hls / rtmp│
│   support/     clock / power / remote_config / sha256         │
└──────────────────────────────────────────────────────────────┘
```

依赖方向只能向下：TSX → 扩展 → core。core 不依赖 `nsh_core`、Tauri 或任何运行时。

## core 边界

**准入标准**：脱离具体 UI 运行时仍然成立的逻辑。包括数据语义、写盘顺序、网络出口规则、
协议解析、任务生命周期、会话状态机。

**不该放进 core**：`JsObject` 转换与 `#[class]` 声明（属于 `ext/*/dto.rs` 与 `backend.rs`）、
平台路径探测（`ext/*/paths.rs`）、页面提示文案与展示格式（属于 TSX / view-model）。

物理实现按领域分目录（`data/`、`network/`、`accounts/`、`catalog/`、`rooms/`、`streaming/`、
`support/`），`lib.rs` 在根部重新导出既有逻辑模块名，因此对外稳定路径仍是
`desktop48_core::database`、`desktop48_core::media` 等。

平台差异收在 `support/power.rs`（防休眠租约）与 `data/legacy.rs`（旧版目录定位）这类独立
模块里，其他模块不写 `cfg(target_os)` 分支。

### 数据与网络底座

| 模块 | 职责 |
| --- | --- |
| `database` | `database.json` + `user-flags.json` 冷热双文件、旧库迁移、原子写、成员队伍样式一次扫描；`load_production` 的健康度、损坏另存、只读保护与写前外部修改检测 |
| `identity` | 口袋48 客户端身份头、设备 ID、请求签名 |
| `net` | 域名白名单、身份头注入、域名限流、重定向约束 |
| `api` / `circuit` | `PocketApi`、`CircuitBreaker`：带出口闸门与域名级熔断器的 `post_pocket` / `get_public` / `get_public_text`，JSON 取值工具与 `source_url` |
| `remote_config` | `RemoteConfigStore`、`parse_remote_config`、`fetch_remote_config`：远程紧急开关（fail-open 默认全开、24h 过期兜底、周期刷新） |

所有外网请求都经 `PocketApi`，因此必然经过 `net` 的闸门；领域模块不直接创建 HTTP 客户端。

### 领域模块

| 模块 | 关键导出 | 职责 |
| --- | --- | --- |
| `live` | `fetch_live_feed` / `fetch_live_detail` / `fetch_live_stream` / `fetch_live_replay` | 直播列表、详情、受保护流地址、回放地址重写；详情里的流地址只折算成布尔 |
| `shows` | `fetch_open_shows` / `fetch_open_show_page` / `fetch_open_show_live_stream` / `fetch_open_show_detail` | 公开公演排期（按 groupId + 开演时间游标分页）、进行中开放公演直播源（仅内部准备本地转流）与已结束公演 HTTPS 回放流选择 |
| `albums` / `videos` | `fetch_music_albums` / `fetch_official_videos` / `fetch_official_video_detail` / `fetch_official_site_videos` | 曲库专辑映射、官方视频分页与详情、SNH48 官网精选视频 JSONP 解析 |
| `members` | `build_member_snapshot` / `merge_pocket_followed` | 成员档案快照与官网资料四轮匹配（含微博 `wbName` / `wbUid` 与按关注原序的 `followedIds`），复用 `Database::member_team_styles`；口袋关注拉取后按「只增不删」合并进本地名单 |
| `account` | `AccountStore`、`apply_profile`、`sender_profile` | 数据目录内登录会话、刷新合并、发送者资料 |
| `room_session` | `RoomSession`：`connect_realtime_with_options` / `sync_background` / `drain_background_messages` / `poll_realtime` / `send_message` | 同账号复用单条 `NimQChatClient` 承载前台当前房间与最多 95 路后台订阅推送、受控发送编排 |
| `room_read` | `inspect_room_channel` / `star_server_map` / `room_channel` / `room_overview` / `server_detail` / `room_channel_owner` / `room_permissions` / `room_question` / `room_gate` / `check_room_answer` / `room_last_messages` / `room_messages` / `followed_ids` | 房间只读接口：统一频道状态探针（`Ok` / `Gated` / `Missing` 5s 缓存与强制重探）、成员频道解析、服务器/频道元数据、发言权限与留言板关闭态、暗号校验、消息分页归一化与关注列表 |
| `unread` / `room_alerts` | `UnreadStore`、`RoomAlertRuntime` | 关注成员大/小房间未读检测、按成员持久化提醒开关（`room` / `small` / `live`，支持同账号大/小号切换复用）、后台 QChat 房主发言 350ms 合并与前台静默缓冲、60s 个人开播新鲜度提醒及通知点击路由（含小房间权限复核降级）；`pocket_capture` 提供开发构建聊天室原始报文 NDJSON 抓包 |
| `pocket_bubble_skin` / `pocket_entry_effect` / `pocket_gift_effect` | `PocketAssetCache`、`get_room_bubble_skin`、`MediaServer::register_pag_asset` | 口袋直播气泡皮肤 zip（Android `.9.png` `npTc` 九宫格 / iOS `config.json` 解析、落盘与内存缓存）、房间 QChat 气泡皮肤与四角/GIF 装饰解析、进场/全屏礼物 PAG 特效包下载校验，经本地 `MediaServer` `/pag/<token>.pag` 安全分发 |
| `pocket_message` | `conversations` / `history`、`MessagePage` | 口袋48 私信会话与历史分页（20/10 条、`lastTime` 游标、高位 ID 字符串化） |
| `pocket_fanpai` | `speak_permission` / `fanpai_permission` / `speak_permission_of` / `costs` / `submit` | 发言与翻牌门禁、翻牌价格表、最低鸡腿与防重提交 |
| `recording_tasks` | `RecordingTasks`：`start` / `stop` / `list` / `delete` / `file_path` | 录制任务线程、任务清单持久化、文件名校验与删除 |
| `production` | `open` / `open_with_legacy_source`、`restore_backup` / `backups` | 生产目录接管：独占锁、0700/0600 权限、首次备份与 marker、还原点列表与恢复、装配数据库与设备 ID |
| `fsutil`（内部） | 原子文件工具 | 0700/0600 权限、符号链接拒绝、私有原子写（原 `sandbox` 模块的工具部分） |
| `legacy` | `migrate_from`、`legacy_data_dir` | 旧 Electron 目录一次性导入（只读源、幂等、不覆盖） |
| `power` | `set_prevent_sleep(owner, enabled)` | 按 owner 计数的防休眠租约，平台差异唯一出口 |
| `media` / `recording` / `rtmp` | `MediaServer`、FLV 封装、RTMP 拉流 | 本地 HTTP-FLV 代理与拉流录制，详见 `docs/rtmp-native-live.md` |

凭证规则：token、受保护流地址与上游 secret 只在 Rust 内出现。跨层 DTO 只包含脱敏字段与
`streamUrlAvailable` 这类事实布尔，`local_url` 是带随机 token 的本机 `127.0.0.1` 会话地址。

## NSH 适配层（`apps/desktop48/ext/`）

- `backend.rs`：`Desktop48Backend` 持有 `BackendState`（`ProductionData`、`PocketApi`、
  `MediaServer`）、`RecordingTasks`、`AccountStore`、`RoomSession`。每个方法只做参数校验后
  转发到 core，并把结果交给 `dto.rs`。`open_state` 走 `production::open`，目录锁随状态释放；
  `reload` 先释放旧锁再重开，`restore_backup` 委托 `ProductionData::restore_backup`。
- `dto.rs`：只做模型 → `JsObject` 的映射，不含业务判断。房间域新增 `RoomServerDetail`（频道页签名称/图标与频道卡资料）、`RoomPermission`（`sendText` / `cdTime` / `hasMsgBoard` 等）及消息的视频、翻牌、直播元数据字段。快照暴露 `dataDir`、`takeoverState`、
  `backupDir`、`legacyMigrated`、`health`、`healthMessage` 与 `backups`；未读暴露
  `unreadSnapshot` / `unreadTick` / `markRoomRead` 与 `UnreadBatch` / `UnreadReadMark`。
- `paths.rs`：只解析 NSH 数据目录（`DESKTOP48_DATA_DIR` > `nsh_core::data_dir()` > 独立测试
  临时目录）；只有真实 NSH 数据目录启用旧 Electron 导入。
- `lib.rs`：注册 `Desktop48Backend`、探测用 `Probe` / `Counter` / `Badge`。

数据目录语义（NSH 预览版）：`nsh.json` 使用 `com.desktop48.nsh`，使用独立数据目录：
0700/0600 权限、`.desktop48.lock` 独占锁、首次接管备份与 marker、损坏保护、外部修改检测；
设置页展示数据目录、健康状态与还原点恢复入口。旧 Tauri 版（`com.desktop48.lite`）的数据
目录不受影响，也不自动导入；旧 Electron 目录仅在全新数据目录时一次性导入。预览期遗留的
`sandbox` 模块已删除（共享落盘工具迁到内部 `fsutil`）；扩展 crate 与 DTO 已改名为
`desktop48-native` / `Desktop48Backend`，DTO 去掉 `Preview` 前缀。

## TSX 状态层

`src/app/store.ts` 是唯一状态层（通过 `features/*` 与 `shared/*` 组织页面和纯函数）：

- 持有完整 `snapshot`、领域切片 `membersSnapshot` / `settingsSnapshot` 与 `account` signal，对外只暴露只读 getter。
  热点页面（直播、房间、成员资料）只订阅成员/设置切片，其他切片内容未变时保持原引用，避免一处写入惊动所有页面；
- 唯一写入口是 store 命令：`reload`、`setConfig`、`restoreBackup`、`toggleFollow`、`toggleBlock`、`auth.*`；
  写后统一 `refreshSnapshot` 并分发到各领域切片；
- 关注/屏蔽互斥规则（已屏蔽时点关注先解除屏蔽，原本未关注才继续关注）在这里实现；
- 跨页存活的非 signal 状态也在 store：`preparedLiveUrls`（按 liveId 复用本机会话地址，
  避免旧浮窗 token 失效）与 `roomDrafts`（按账号 + 频道保留草稿）；
- 房间置顶名单（`rooms.pins`）走 NSH `Storage` 持久化（key `desktop48.roomPins`），与原版一样只作为左列展示顺序偏好，不写入 `database.json`；
- 各领域调用以 `live` / `shows` / `albums` / `rooms` / `recordings` / `unread` 分组暴露；
  `unread` 持有快照 signal，`tick` 由 `App.tsx` 每 60 秒触发一次（登录后立即补一轮），
  `markRead` 是唯一清未读入口（返回旧水位供房间页画分割线）。
- 任务进度只在存在运行中/停止中的录制或下载任务时按 700ms 轮询，任务结束即停止计时器；
  回包与上一份一致时不替换数组，避免无意义的响应式通知。

页面只接收 `store`，不直接接触 `Desktop48Backend`，也不调用 `snapshot.set`。房间页在 `App.tsx`
以账号会话键作为 `<Each>` 的 key 挂载：未登录时显示门禁且不挂载页面，换号/重新登录时旧页面
整体卸载、新账号重新 bootstrap，避免跨账号保留消息、频道和连接状态。页面内定时器与实时连接
随组件卸载清理；QChat 后端的待消费消息与 ID 去重集合均有固定上限。

前端按业务域组织：
- `src/features/<domain>/`：页面组件、功能模块与纯 `*-view.ts` view-model；
- `src/shared/ui/`：按钮、图标、Toast、动效、刷新按钮与主题常量；
- `src/shared/lib/`：布局计算、拼音排序、窗口几何、页面滚动控制与 Umami 匿名统计等跨域纯函数/基础设施（`umami.ts` 直接向 `/api/send` 上报，固定主机名 `Desktop48.native`，开发构建不上报）；
- `src/player/`：播放器孤岛；`src/assets/`：图标与静态资源。

纯展示与规则计算放在各 `features/*/*-view.ts` 与 `shared/lib/` 的纯函数里，便于 `nsh test` 无头覆盖。

## 播放器孤岛

`src/player/` 是唯一一份 WebView 播放器实现：

- `island.ts`：`buildPlayerHtml(options)` 参数化模板，`mode` 为 `live`（本机 HTTP-FLV +
  mpegts.js）或 `vod`（HLS：hls.js / 原生，或原生 `<video>`）。样式、状态层、控制条、
  键盘/音量/旋转与重试看门狗共用；`buildLivePlayerHtml` / `buildVodPlayerHtml` 只是薄包装。
- `protocol.ts`：`parsePlayerMessage(raw)` 校验并归一化页面回传（含弹幕模式切换与摆放事件）；`applyLiveFloatMessage` /
  `readLiveFloatAspect` / `LivePage.acceptMessage` 都走这一份解析。
- 浮窗共享 `shared/lib/umami.ts`，事件显式带 `/float` 页面路径；播放时长在 `features/live/play-duration.ts` 按窗口 id 分槽，避免多扇浮窗共享 JS 模块时互相覆盖。
- 播放器运行时位于 `crates/desktop48-core/src/streaming/player_assets/`（mpegts.js 1.8.2、
  hls.js 1.7.4、libpag 4.5.106 JS + WASM），由 `MediaServer` 的 `/player/<file>` 路由提供，带不可变长期缓存头；PAG 动效文件经 `/pag/<token>.pag` 有界缓存提供（校验 `http://desktop48.invalid` Origin），不再进入
  QuickJS/TSX bundle，也不随每个浮窗 HTML 复制；MP4 回放不加载 hls.js，`libpag` 仅在首次进场/全屏礼物特效触发时按需加载。
- 直播与回放的 200/500 条常驻滚动弹幕流（含粉丝牌/名牌/勋章、CSS `border-image-slice` 九宫格气泡皮肤、悬停复制/`+1` 跟发预填/时间跳转、10s 自动回底、原地展开检索面板）及 WebGL PAG 进场横幅 / 全屏礼物特效统一在播放器孤岛 WebView 内渲染，天然规避 Windows WebView2 子窗口遮挡问题。
- `PLAYER_BASE_URL` / `PLAYER_LIVE_BASE_URL`（`http://desktop48.invalid/`）：播放器页面的稳定 origin，
  用于 localStorage 等按来源隔离的状态，也让 HTTP 页面加载本机播放器运行时和 HTTP-FLV；HTTP 页面
  请求 HTTPS 媒体源不属于混合内容。不借用 Tauri 的 `http://tauri.localhost`。
- Windows 的 WebView2 是独立子窗口，不能把 NSH 控件绝对定位盖在它上面：`LiveFloatPlayer` 在
  Windows 下把宿主控件（错误提示、录制/下载按钮、弹幕层、互动榜、输入条、结束/重试卡）排到
  WebView 下方的流式布局中，其他平台仍保持覆盖式布局。

## 验证

| 范围 | 命令 |
| --- | --- |
| 一次跑完（本地等价 CI） | `npm run check` |
| 共享核心 | `cargo test -p desktop48-core` |
| TSX 与绑定 | `cd apps/desktop48 && nsh check` |
| 无头 UI 测试 | `cd apps/desktop48 && nsh test` |
| 格式与 lint | `cargo fmt --all -- --check`、`cargo clippy --workspace --all-targets -- -D warnings` |

Cargo workspace 根清单在仓库根 `Cargo.toml`，统一管理 `desktop48-core` 与
`desktop48-native` 的依赖与 `Cargo.lock`；扩展只负责 nshm 绑定，不复制领域逻辑。

CI 见 `.github/workflows/ci.yml`（仅 `nsh/main` 分支与 PR，macOS / Windows / Linux 矩阵），预览版发布由 `.github/workflows/release.yml`（`nsh-v*` 标签，pre-release）完成；正式版仍由 `main` 的旧版工作流发布。

## 生产接管

数据目录接管方案见 [production-cutover.md](production-cutover.md)：应用身份 `com.desktop48.nsh`、
独立目录、首次备份与标记、损坏保护、外部修改检测、手动迁移旧数据与分阶段落地。

已确认：应用 id 采用 `com.desktop48.nsh`（独立数据目录，不自动接管旧 Tauri 数据）；Tauri 凭证
文件原样保留、不迁移；数据目录收紧为 0700、NSH 自有数据文件收紧为 0600。**第 1、2、3 阶段已实施**：core 的 `production` /
`database` / `legacy` 能力；ext 的 `open_state` / 快照字段、设置页数据目录与还原点恢复入口、
旧沙盒文案清理；`nsh.json` 切到 `com.desktop48.nsh`（0.3.0 / build 1，`singleInstance`）、
图标与关于页更新、CI 与发布工作流切换、发行说明编写、ad-hoc 签名打包验证。第 4 阶段（重命名
crate/DTO、移除预览残留与旧目录、重构仓库/源码目录、收尾文档）已完成：`sandbox.rs` 已删除，扩展 crate、类、DTO 与页面组件已改名，旧迁移记录与截图不再随仓库分发。

## 有意保留与待办

- 总选历史档案（`src/features/elections/election-data.ts`）是随应用打包的静态数据，没有后端依赖；需要热更新时再考虑下沉到 core。
- 页面组件统一以 `Page` 命名（`LivePage.tsx`、`SettingsPage.tsx` 等），位于对应 `src/features/<domain>/`；旧迁移预览期记录不随 0.3.0 仓库分发。
- 房间页已按旧版 Rooms.vue 重做布局与交互：左侧关注房间列表（七级排序中的置顶/直播/未读/最新时间/昵称、归一化预览、直播环与未读角标）、右栏头部（头像/队伍/置顶/大房间与小房间页签）、消息工具条（精华条与精华弹层、字号三档、只看房主/全部消息）、完整消息流（时间分隔、未读分割线、引用块按房主/成员/礼物/粉丝取色、翻牌卡、礼物气泡、图片预览相册、语音条、视频、直播分享卡、系统通知、长文折叠）、输入条（点击输入框确认后连接 QChat、发送冷却、断开连接、回复引用）、右侧频道卡/成员资料卡/相册（小图过滤）以及右键菜单；提示音与弹幕仍待后续迁移。
- 房间页已补齐口袋关注/取关双写、翻牌提问弹层、按日期查看历史、临时房间、删除自己发送的消息、房间/消息两栏切换与相册批量下载；消息盒与翻牌见 `MessagesPage` / `FanpaiComposer`。仍未迁移的旧版能力见 README 清单（成员生日贺卡分享图、预备生/队伍升格期许界面按 lite 范围不迁移）。
- 旧 Tauri 数据不自动迁移，采用发行说明中的手动复制步骤；应用内「从旧版导入」入口与旧 Electron
  自动导入是否调整，留到发版前评估（见 `docs/production-cutover.md` 决策记录）。
