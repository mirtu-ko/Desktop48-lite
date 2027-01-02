# Desktop48 Native NSH 预览版发行说明

版本：`0.3.0`（build `1`） · 应用身份：`com.desktop48.nsh` · 运行时：Native Shell 0.11.1

本说明对应 NSH 预览版（0.3.0，分支 `nsh/main`，应用身份 `com.desktop48.nsh`）。NSH 暂不替代正式版；
仓库 `main` 上的旧 Tauri 2 + Vue 3 客户端（`com.desktop48.lite`，`v0.2.x`）继续作为正式版发布。
两者**各自使用独立数据目录**，数据格式兼容、可同时安装，但**不会自动共享或迁移数据**。

## 功能概览

- **直播与回放**：真实直播/回放列表与详情、回放级联筛选与关注成员头像快速筛选条、成员详情「看 TA 的回放」预置筛选、独立播放浮窗、复制播放地址/置顶/旋转/倍速/全屏/结束卡；原生 RTMP → FLV 录制；原生 HLS 回放下载与任务中心；口袋聊天室实时弹幕、互动榜与手动发送。
- **B 站直播与公演源**：B 站 Cookie 扫码/粘贴登录与校验、B 站关注开播列表与「Bilibili」子页、独立浮窗 B 站 HTTP-FLV 播放与画质切换、公演「B 站优先」直播源（匹配失败回落 48 官方源）、B 站弹幕（WBI 握手、brotli/zlib 合包、表情、公演房间退避匹配、多窗共享会话）。
- **公演**：公开排期、团体 Tab 与开演时间游标分页、即将开始/最近/历史三区自动衔接、进行中公演直播源与已结束公演回放。
- **专辑**：曲库搜索、专辑详情、内嵌音频播放、播放队列/播放列表/随机与自动续播。
- **成员与总选**：成员库、关注/屏蔽、搜索/排序/密度、生日墙与数据看板、成员详情与履历、成员微博外链入口；总选历史档案与成员总选履历。
- **房间**：关注房间列表与排序/置顶/直播状态/预览、大/小房间页签、精华消息、QChat 只读/实时接收/手动发送/回复引用、暗号门禁、未读角标与分割线、文字/图片/语音/视频/翻牌/礼物/直播分享消息、图片查看器与下载。
- **消息与翻牌**：房间/消息双页签与消息红点；私信消息盒（会话/历史 `lastTime` 游标分页、ID 精度保真、媒体归一与域名白名单、看过清未读、语音互斥播放）；房间资料卡与消息页发翻牌提问（价格表、最低鸡腿、余额/实名/禁言门禁、防重与确认弹层、偏好记忆）。
- **账号与设置**：真实口袋短信/密码/Token 登录、多账号与同账号大/小号切换、签到、拉取关注；B 站 Cookie 扫码登录/保存/清除/校验、网络诊断、默认下载目录、播放窗置顶、消息字号、屏蔽名单、数据目录健康状态与还原点恢复。
- **数据与保护**：独立应用身份与数据目录、首次接管备份、主库损坏自动恢复/只读保护、写前外部修改检测、应用内/手动恢复与回滚；旧 Electron 数据一次性导入；`logs/main.log` 运行日志（5 MiB 轮转、保留 7 天、镜像 stderr）。
- **应用壳与系统能力**：回顶按钮、应用级快捷键、Dock/页签双击刷新与回顶、标题栏双击最大化、系统未读角标同步、自适应主窗口几何。

### 界面与交互收尾

- 主页面右上角悬浮刷新按钮按原版 FloatingRefreshDock 圆钮样式统一：浅紫柔底与深紫图标随窗高 28–32px 过渡，悬停切品牌渐变与白图标并带轻投影，按压轻微回弹，键盘聚焦显示淡紫环，加载中显示旋转圆环并遵循减少动态效果；已接入直播、公演、专辑、成员四个页面。
- 视频浮窗按 v0.2.7 补齐壳层功能与样式：直播/回放标识在悬停时淡换为链环并可点击复制当前播放地址（toast 使用原版「播放地址已复制」/「复制失败，请重试」文案与图标）；图钉切换后提示「本窗已置顶 · 始终在最前」或「本窗已取消置顶 · 播放时也不置顶」；新增画面旋转胶囊（逆时针 / 当前角度重置 / 顺时针，快捷键 R / Shift+R / 0 同步角度显示）；回放倍速以 `desktop48:playback:rate` 持久化；直播结束后显示原生结束卡（标题、主播、已观看时长与关闭浮窗按钮）；浮窗继续默认不静音。
- 成员/主播直播播放器修复 `NetworkError: Exception [object Object]` 与重连三次仍失败：直播内联页面改用独立 HTTP 来源 `http://desktop48.invalid/` 访问本机 HTTP-FLV，避免 WKWebView 的 HTTPS 混合内容拦截；本地转流服务 Origin 白名单加入该来源（VOD 页面保持 HTTPS）。公演/回放浮窗不受影响。
- 专辑页与全局原生播放条按 v0.2.7 对齐：页内全曲库搜索与命中高亮（无音源曲目保留置灰）、Dock 文字胶囊、动态年份网格/悬浮快捷操作、骨屏与刷新弱化、查看专辑详情（92vw×980 上限、右上关闭、文字外链、线性上下切专辑）、播放完成后自动续播/错误跳过、左下角播放条与播放列表、竖向音量与滚轮调节、随机 15 首避开上一批并按 URL 去重。
- 成员页与成员详情按 v0.2.7 对齐：Tab 去掉计数并支持双击刷新，右上改为「更新成员数据库」；搜索恢复原版占位、120ms 防抖、`/` 聚焦与 Esc 清空；密度切换图标顺序修正并持久化；成员卡恢复拼音副行、原版皇冠排名与 hover 状态（浅白底、强调色边框、阴影上浮 2px、头像放大 1.03 与快捷关注/屏蔽显隐）；快捷按钮使用独立层，hover 即时响应（无延迟定时器）且悬停后立即点击仍能打开详情；屏蔽弱化与分区/空态/footer；生日墙与简化生日贺卡、数据看板口径（排除衍生团体、班底/荣誉判定、身高与月份分布）对齐；成员详情改为队色、互斥关注/屏蔽标识、状态标签、原版资料/标签/引用/经历时间线、底栏动作与条件提示，并保持弹窗卡外点击（260ms 防抖）关闭；快照成员保持原版成员树顺序（团体 groupSort → 队伍 teamSort），列表行改为响应式读取复用 accessor，修复切换分团/成员库 Tab、搜索、排序与密度后行内容不刷新或串行的问题。

## 安装与数据迁移

1. 安装 NSH 预览版 0.3.0：macOS 将 `Desktop48 Native.app` 拖入「应用程序」；Windows 运行安装包；
   Linux 使用对应软件包。新版与旧 Tauri 版是不同 app id，可并存，不会覆盖旧版。
2. 首次启动使用全新数据目录：
   - macOS `~/Library/Application Support/com.desktop48.nsh`，
     Windows `%APPDATA%\com.desktop48.nsh`，Linux `$XDG_DATA_HOME/com.desktop48.nsh`；
   - 若目录内已有数据库，首次打开会自动生成一次备份到
     `<数据目录>/backups/takeover-<UTC 时间>/` 并写入 `.nsh-takeover.json` 标记，之后不重复备份；
     全新安装则只写标记、不建备份；
   - 数据目录权限收紧为 `0700`，NSH 自有数据文件收紧为 `0600`。
3. **不会自动读取旧 Tauri 数据**（旧目录 `com.desktop48.lite` 保持原样）。如需沿用旧版的
   成员关注、屏蔽与配置：
   - 完全退出新版与旧版；
   - 将旧数据目录中的 `database.json`、`user-flags.json` 复制到新数据目录（首次启动前完成，
     这样首次打开会按「接管」生成一次备份）；不要复制旧版凭证与运行态文件；
   - 重新打开新版，在「设置 → 应用」确认成员档案、关注名单与配置已带入。
   - 设备 ID 不会随之迁移，服务端会视为新设备；需要在新版中重新登录口袋账号。
4. **凭证不迁移，需要重新登录**：旧版的 `pocket48-accounts.json`、`bilibili-cookie.json`
   等凭证与运行态文件不读取、不修改、不删除；首次使用请在新版中重新登录口袋账号。
5. 直接从旧 Electron 版升级（数据目录全新且没有 `.legacy-migration.json`）的用户：首次启动仍会
   从旧 Electron 数据目录一次性导入 `database.json` / `database.json.bak` /
   `pocket48-device.json`（只读源目录，幂等，不覆盖已有数据）。

## 首次启动后建议确认

- 设置 → 应用：确认数据目录路径、健康状态（全新 / 数据正常 / 已从备份恢复 / 只读保护）、
  接管摘要与还原点列表；
- 如手工复制了旧数据：确认成员与关注名单、设置项已带入；开启一次配置写入并重启确认持久化；
- 若健康状态显示「只读保护」，说明 `database.json` 与 `database.json.bak` 都无法解析，
  应用不会覆盖现场；请在「设置 → 应用 → 还原点备份」选择可用还原点恢复，或按下方手动恢复
  步骤处理后再重启。

## 数据恢复与回滚

### 应用内恢复

设置 → 应用 → 「还原点备份」列出 `backups/` 下所有含主库的还原点，点击「恢复此备份」并确认：
- 仅覆盖 `database.json`、`user-flags.json` 及对应 `.bak`；设备 ID 与账号会话不受影响；
- 恢复前当前数据会自动另存为 `backups/pre-restore-<UTC>/`；
- 备份中的主库或名单无法解析时拒绝恢复，不改动当前文件。

### 损坏自动保护

- 主库损坏、`.bak` 正常：自动从 `.bak` 恢复，不覆盖正常备份，坏主库另存为
  `database.json.corrupt-<UTC>` 供诊断；
- 主库与 `.bak` 都损坏：进入只读保护，不写任何数据文件，直到从还原点恢复或手动修复；
- 数据文件被其他程序修改：写前拒绝并提示，重新读取（重新打开应用或「重新读取数据目录」）
  后恢复写入。

### 手动恢复

1. 完全退出应用；
2. 在数据目录 `backups/` 中选择一个可用备份目录（`takeover-<UTC>` 或 `pre-restore-<UTC>`）；
3. 将其中 `database.json`、`user-flags.json`（以及需要时的对应 `.bak`）复制回数据目录，
   覆盖现有同名文件；
4. 重新打开应用，在「设置 → 应用」确认健康状态为「数据正常」。

### 回滚到旧 Tauri 版

1. 完全退出 NSH 版；
2. 新版与旧版是不同 app id、不同数据目录，旧 Tauri 版（`com.desktop48.lite`，0.2.x）的数据
   从未被新版改动，可直接继续使用旧版；新版自己的数据在其独立目录中。
3. 如需把旧版状态带回旧 Tauri 版：退出新版，把新版数据目录中的 `database.json` /
   `user-flags.json` 复制回旧 Tauri 数据目录（先备份旧文件）；旧版专有凭证与运行态文件保持原样。

## 签名与平台说明

- macOS：本地/CI 默认使用 ad-hoc 签名（`--sign -`），`codesign --verify --deep --strict`
  可通过；未做 Apple 公证时首次打开需右键「打开」。配置 Apple Developer ID 后可改用正式
  签名与公证，并把 `--sign -` 替换为对应身份名。
- Windows / Linux：由 `nsh package` 生成安装包/归档；未配置平台签名证书时为未签名产物。
- 支持平台：macOS（Apple Silicon / Intel，发布包按实际构建架构提供）、Windows x64、
  Linux x64。

## 已知限制与尚未迁移

仍待后续迁移（旧 Tauri 版中的能力）：

- 应用内自动更新与更新横幅、问题反馈与回复、缓存占用统计与清理；
- Windows / Ubuntu 真机验收尚未完成。

按 lite 版范围明确**不迁移**：成员生日贺卡分享图、预备生/队伍升格期许界面。

旧版 Tauri 数据目录（`com.desktop48.lite`）里的 `pocket48-accounts.json`、`pocket48-unread/`、
`pocket48-room-channels.json`、`bilibili-cookie.json`、`logs/` 等文件保持原样，未被新版读取或改动；
如需使用旧版凭证或运行态请回退旧版。

## Umami 匿名统计（v0.3.4 对齐）

- 新增 `apps/desktop48/src/shared/lib/umami.ts`：NSH 没有页面脚本注入，改为直接 `fetch` 旧版同一端点 `https://log.v2ing.com/api/send` 与 website id，请求头/请求体保持 Umami 脚本口径；固定 `hostname: Desktop48.native`（不复用 `Desktop48.app`），响应里的 `cache` / `disabled` 继续回带与熔断；开发构建不上报。

## 影音三标签、远程开关、房间消息装扮与浮窗曲线对齐（v0.2.11 对齐）

保持 NSH 预览版独立版本号 `0.3.0` 与应用身份 `com.desktop48.nsh`，完成主仓库 `v0.2.10..v0.2.11`（`61cac41` / `60bc09d` / `819a84b`）的核心能力对齐：

- **影音三标签与远程紧急开关**：原「专辑」Dock 升级为「影音」，整合「专辑 / 官方视频 / 官网精选」三个子页签；`desktop48-core` 新增 `support/remote_config.rs`（fail-open 默认全开、过期回退、启动与每 5 分钟异步刷新），动态控制影音入口与三个子页签可见性；官方视频支持分团/分类筛选、游标分页与独立 `video` 浮窗播放；官网精选解析 JSONP 并在系统浏览器打开 `http(s)` 外链（拒绝非 `http(s)` 协议）。
- **域名级熔断与本地快照缓存**：核心 `network/circuit.rs` 与前端 `shared/lib/net-circuit.ts` 实现域名级熔断器（连续失败 5 次打开、基础冷却 30s 指数退避封顶 5min、单半开探针、成功复位）；影音三个数据源均接入 `media-cache.ts` 本地最后成功快照缓存，接口失败时保留上次数据并展示重试提示。
- **房间消息装扮与自适应头部**：`database.json` 新增 `roomMessageShowAvatarFrames` / `roomMessageShowBubbleSkins` / `roomMessageShowBackground` 三项独立开关（默认关闭）；设置页「消息字号」升级为「房间消息」2×2 卡片（字号三档 + 三项开关）；`pocket_auth.rs` 查询并 60s 缓存当前账号生效装扮（换号清理）；`pocket_bubble_skin.rs` 新增房间 QChat 气泡皮肤与角标/GIF 四角装饰解析，TSX 侧以 9-cell 裁剪拉伸 `<RoomSkinnedBubble>` 渲染；`room-background.ts` 支持颜色（兼容 Android `#AARRGGBB`/`#ARGB`）与图片背景及相对亮度浅/深色调自适应；窄宽房间头部自适应（≤700px 图标化按钮、≤620px 隐藏副标题与队徽、页签横向滚动）。
- **直播卡片与浮窗标题栏曲线**：直播与房间分享卡片角标文案由「直播」调整为「视频」，录屏角标色值加深为 `#8846c9`，直播卡新增 22×22 圆形星标关注角标（与连麦/PK 角标互斥让位）；独立播放窗新增 `video` 类型，标题栏高度曲线按宽度 `320→1200` 从 `30→34px` 收敛（`--fp-step` 分母 `880`）。
- **保留边界**：未引入 Tauri/Vue 专属 ESLint 格式提交，独立版本号维持 `0.3.0`，凭证与受保护流地址严格留在 Rust 核心不跨入 DTO。
- `App.tsx` 启动上报 `app:start { version }` 与 `/lives` pageview，Dock/页内导航按原版 hash 路由路径上报 pageview；独立播放窗上报 `/float` pageview 并隔离事件路径，播放时长按窗口分槽在关窗前上报 `live:duration` / `playback:duration`（`failed` / `<1m` / `1-5m` / `5-15m` / `15m+`）。
- 迁移原版功能埋点：专辑播放/入队/购买页、B 站子页与关注直播、成员详情/关注/屏蔽及设置页名单清理、口袋登录/退出/签到、设置项与 B 站 Cookie、打开 Releases、房间进入每日去重/置顶/暗号解锁/发言与发言墙/关注双写/日期历史/图片查看与保存/相册批量、翻牌四段链路、直播与回放启停/加载失败/卡顿/错误/弹幕连接发送与摆放/任务开始停止。
- 事件属性按原版口径脱敏：数量与时长分桶，不携带 Cookie、提问内容、鸡腿数额或路径，仅排障事件保留原版口径的 `liveId`；`danmaku:room` 一场只报一条终态，`room:send_blocked` 与 toast 共用 3 秒节流，`room:send` 的 `hasReply` 在发送前取材。
- 按 lite 版范围不迁移成员生日贺卡分享图与预备生/队伍升格期许界面，因此对应生日/期许埋点不接入。

## 消息盒与翻牌提问（v0.3.4 对齐）

- 核心新增 `rooms/pocket_message.rs`（会话列表与单会话历史、20/10 分页、超过 JS 安全整数的 ID 字符串化、尾页游标归 0）并补齐 `rooms/pocket_fanpai.rs`（价格表、实名/禁言门禁、余额与最低鸡腿校验、10 秒防重、提交返回剩余鸡腿）。
- 原生适配层新增 `PocketMessagePage` / `PocketFanpaiCost` / `PocketFanpaiQuestionInput` / `PocketFanpaiResult` DTO 与 `pocket_get_conversations` / `pocket_get_conversation_messages` / `pocket_get_fanpai_costs` / `pocket_submit_fanpai_question` / `pocket_get_speak_permission`，统一做换号回包丢弃与登录过期清理。
- TSX 新增 `MessagesPage`、消息纯模型 `messages-view.ts`、共享 `RoomsSectionSwitch` 与 `FanpaiComposer`：房间/消息切换与未读红点、会话/历史分页与滚动锚定、图片/语音/视频/翻牌记录渲染、房间资料卡翻牌入口、确认提交与本地偏好。
- 按 lite 版范围不迁移成员生日贺卡分享图与预备生/队伍升格期许界面。

## 成员微博入口与回放关注成员快速筛选条（v0.3.4 对齐）

- 成员快照解析并透传 `wbName` / `wbUid`（主表缺失时回退官网 `weibo_uid`），成员详情卡在统计项下展示微博外链按钮并以系统浏览器打开 `https://weibo.com/u/<uid>`。
- 快照透传按本地关注名单原始顺序排列的 `followedIds`；回放页右上角新增关注成员头像快速筛选条：在役优先、暂休/退团/荣誉毕业生折叠（展开/收起，选中的非现役成员置顶保留）、选中角标与点击取消、横向滚动/滚轮转横向/两端渐隐。
- 头像条与右上角级联筛选共用同一筛选轴；官方号等不在成员树里的账号走 `quickMemberId` 旁路直接按 userId 请求回放；成员详情「看 TA 的回放」跳转会预置该成员筛选并随成员树更新重试。

## 统一动效迁移（0.3.0 视觉收尾）

- 统一过渡：`apps/desktop48/src/shared/ui/chrome.ts` 提供 `MOTION_SURFACE` / `MOTION_COLORS` / `MOTION_TRANSFORM` / `MOTION_OPACITY` 等 Tailwind 原生过渡类（`duration-200 ease-out motion-reduce:transition-none`），在 App 标题栏/Dock、成员页 Tab/工具条/卡片/快捷按钮、专辑页卡片/Tab/搜索/快捷操作、专辑详情弹窗、底部音频条与队列、直播/房间/设置/账号/成员详情等按钮上统一接入，过渡由 NSH UI 线程执行，不占用 JS 帧。
- 专辑黑胶与均衡器：新增 `apps/desktop48/src/shared/ui/motion-widgets.tsx`，用 NSH `createMotion`/`motions.spin` 实现 7s 匀速旋转的黑胶盘标（专辑列表 hover 才转，详情常驻，底部音频条随播放状态转）；三柱均衡器用 0.9s 循环关键帧（0/200/400ms 错峰），播放时跳动、暂停时回到静态三柱，接入专辑详情曲目行、队列和底部播放条。
- 成员卡动效沿用单卡隔离状态，无页面级重算；`nsh check` 通过、`nsh test` 40 passed / 0 failed。

## 房间关闭检测修复

- 房间页左侧关注列表接入原版关闭判据：未读快照暴露 `closedChannelMap` 线索，房间映射补充当前频道 `channelId`；仅对带关闭线索的非官方房间调用 `room/info`，按 `hasMsgBoard === false` / 错误文案含「关闭」复核；`pickClosureHints` / `resolveRoomClosure` 按 serverId 归属并忽略与当前频道重合的线索，进房实时权限结论优先于线索。
- 已关闭房间行显示「已关闭」标签，并在原排序第三级沉底；官方号不参与关闭判定。`nsh check` 通过、`nsh test` 43 passed、`cargo test` 158 passed；以真实会话数据验证刘增艳（userId 63566）房间显示已关闭并排在列表末尾。

## 房间历史消息上翻防连发

- 房间页向上滚动加载更早消息改为单次手势闸门：每次请求开始即消费触发状态，滚动回弹/惯性在顶部重复事件不会连续翻页；需离开顶部超过 120px 再回到距顶 60px 内才会重新触发，并加 500ms 冷却；切换房间/频道/范围时重置。
- 新增 `shouldRearmRoomHistory` / `shouldTriggerRoomHistoryLoad` 纯函数与模型测试；`nsh check` 通过、`nsh test` 44 passed / 0 failed。

## 总选页样式对齐（v0.2.7）

- `apps/desktop48/src/features/elections/ElectionsPage.tsx` 对照原版重排：移除右上角统计胶囊与页头大蓝条，只保留左上浮动年份 Tab（最新届在左、红渐变激活态）；Scroll 内容由整页加冕领奖台、居中榜单 Tab + 右侧搜索胶囊、星光/高飞/梦想/未来名次分区组成。
- 领奖台采用原版 `fluid(min,max)` 随窗高缩放：庆祝红/香槟金聚光背景、金银铜头像环与底座、冠军皇冠/光环/御三家徽章、亚军季军官名次徽章、团体纯文字压深色、票数仅在公布时显示；名次卡改为原版透明默认态 + hover 浅白浮起（`translateY(-2px)`）、头像放大/光环、右下名次徽章、团体淡底胶囊；新增完整 `RankChangeChip`（▲/▼/—/NEW/回归）。
- 新增 `formatElectionDate` 与总选专用团色 `electionGroupColor`（原版 `Constants.GroupTabs` + SHY48/IDFT 历史色）；新人榜按原版在无新人数据年份隐藏；`nsh check` 通过、`nsh test` 44 passed / 0 failed。

## 房间历史加载保持当前阅读位置

- 房间页加载更早消息前记录当前滚动偏移与内容高度；旧消息插入顶部、内容区布局完成后，按新增高度同步还原滚动偏移，使当前正在看的那条消息留在原来的位置，不再跳回新加载消息的顶部；内容未增长或切换房间/频道/范围时自动丢弃挂起锚点。
- 新增 `roomHistoryAnchoredOffset` 纯函数与模型测试；`nsh check` 通过、`nsh test` 45 passed / 0 failed。


## 图片预览组件迁移（v0.2.7）

- 房间图片预览改为独立原生 `RoomImageViewer`：全屏深色遮罩（点击空白关闭）、顶部关闭、左右 40px 圆形切图与循环索引、底部工具条（缩小/放大/适应窗口/左旋/右旋/下载），支持滚轮、双指捏合、双击缩放、放大/旋转后拖拽平移、Esc 与左右方向键、原图尺寸适应窗口且小图不放大、加载失败提示；不再使用旧固定尺寸内联预览。
- 新增 `apps/desktop48/src/features/rooms/room-image-preview.ts` 纯模型与 6 个工具条 SVG；消息图片、相册图片与精华图片三处入口都按当前已加载图片列表打开，并定位到点击的图片。下载使用原版文件名规则（昵称_YYYYMMDD-HHmmss_宽x高，非法字符替换，无昵称回退 URL 原名/MIME 扩展名、重名自动 `-1`），由原生后端写入 `downloadDirectory` 配置目录或默认 `~/Downloads`；成功后提示「已下载到下载目录：文件名」，失败提示原版域名跨域文案。
- 验证：`nsh check` 通过、`nsh test` 47 passed / 0 failed；并用真机探针验证切图、下载回调、重置、Esc/方向键、点击遮罩关闭与关闭按钮。


## 弹层与图片预览遮罩优化（v0.2.7 对齐）

- 成员详情、专辑详情、总选履历、房间相册/精华/确认弹层统一使用 `MODAL_BACKDROP`（`rgba(20,16,36,0.32)`、无全屏 blur），沿用原版 scrim 色相但避免底层页面被糊成不可辨色块。
- 图片预览移除 Dialog 背景与内层重复叠色，改为单层 `rgba(0,0,0,0.55)`，与 Element Plus 图片查看器默认蒙版一致，底层窗口内容在图片周围仍可辨。
- 验证：`nsh check` 通过、`nsh test` 47 passed；临时探针已删除。


## 房间页 server / 频道 / 消息链路对齐（v0.2.7）

- `RoomsPage.tsx selectMember`：已缓存频道（落盘 map / 内存 channel 映射）时直接进入频道，不再先 `await fetchOverview` 串行往返；server 资料由并行的 `server/detail` 补齐。
- `openChannel` / `reloadAfterUnlock`：`ensureServerDetail`、`loadPermissions`、`fetchEssence`、`ensureSmallChannel` 与首屏 `fetchMessages` 并行发起，与原版一致；`startListDeferred`（图标/直播）仍等首屏消息就绪后执行，避免首包与列表刷新争限流。
- 官方号（袋王/团官）默认 scope 改为 `all`，普通成员仍默认 `homeowner`；消息 5s 轮询 / QChat 覆盖时 30s 轮询沿用原版口径。
- 验证：`nsh check` 通过、`nsh test` 47 passed / 0 failed。

## 直播浮窗弹幕与互动榜（v0.2.7 对齐）

- 移植原版口袋聊天室协议到核心：`nim_chatroom.rs` 复用登录/心跳/重连/ACK 机制，新增登录态 `fetch_live_chatroom_id`（getLiveOne 的 chatroomId / roomId），后端提供聊天室连接、400ms 事件轮询、弹幕发送与断开命令；登出或刷新失效时清理连接。
- 前端新增 `apps/desktop48/src/features/live/live-danmaku.ts`，按原版归一弹幕/礼物/系统提示/互动榜/禁言/下播/换流事件，跨 liveId 串台与连麦静默类型过滤，自己发送的弹幕乐观上屏并用 uuid 或正文+userId 去重回显。
- `LiveFloatPlayer` 接入原生弹幕气泡层、底部弹幕输入框与发送按钮（100 字上限、IME 组合保护、未连接/被禁言/失败提示及重试）、可收起互动榜（前 10 名头像/昵称/等级/贡献、在线人数、累计礼物流水，展开状态写入本地存储）；全屏或直播结束时隐藏，非口袋来源的公演浮窗不连聊天室。
- 验证：`nsh check` 通过、`nsh test` 49 passed / 0 failed；核心 `nim_chatroom` 测试通过。边界：B 站弹幕源、分享/下载榜单图片与连麦/禁言通知版通道仍未迁移，本轮未发送真实弹幕。

## 播放器 MiniControls 交互补齐（v0.2.7 对齐）

- 对照原版 `MiniControls.vue` 重构内嵌播放器控制条：VOD 进度条拖动期间只更新本地预览时间/气泡与当前时间，`change` / `pointercancel` / `blur` 才提交 seek，事件结束后释放；窄屏（<420px）时间文本改为只显示当前时间。
- 音量交互对齐：整条音量区域支持滚轮每格 5%（静音态以 0 为基准），音量输入/滚轮/键盘调音量统一显示 1000ms 音量或静音提示；修复静音/归零恢复逻辑，保留静音前音量（`volumeBeforeMute` + `lastAudibleVolume`），静音态按 ↑ 恢复音量后再加一档；音量持久化升级为 `{volume,muted}` JSON 并兼容旧数值格式。
- 倍速/音量面板互斥打开，离开 220ms 延迟收起，面板双击阻止冒泡，按钮维护 `aria-expanded`/`aria-checked` 与滑条动态 `aria-label`；控制条自动隐藏时设置 `inert` 并隐藏光标，聚焦/进入保持显示，focusout 按 relatedTarget 判断，补充 focus-visible 轮廓。
- 验证：`nsh check` 通过、`nsh test` **50 passed / 0 failed**。

## 直播浮窗 MiniControls 迁移（v0.2.7 对齐）

- 直播内嵌控制条补齐原版 `LivePlayer` 的 leading 区域：LIVE 状态胶囊（红点、已播时长、在线人数）、弹幕发送/显隐开关、左侧黑边摆放开关、互动榜显隐开关；无聊天室能力时只保留 LIVE 状态，回放/纯视频页不显示这些直播控件。
- 新增 `live-action` 播放器消息协议：WebView 控件将 compose / danmaku / float / rank 状态同步给原生浮窗；浮窗按状态控制原生弹幕层、互动榜与底部输入条，发送按钮打开输入条并聚焦，点击视频画面自动收起，关闭弹幕时同时收起输入条；`danmakuPlacement` 通过设置持久化，`startTimeMs`/`onlineNum` 传入并支持在线人数后续更新。
- 弹幕安全区由 `computeLiveDanmakuLayout` 统一计算：画面左侧黑边至少 60px 才允许浮动到左侧；输入条展开时气泡下边界升至 102px，收起时为 58px；在线人数为 0 时 live-online 隐藏但保留可动态更新节点。
- 验证：`nsh check` 通过；`nsh test` **52 passed / 0 failed**；对内嵌 HTML 的两段脚本用 Node 做语法解析校验通过。

## 视频浮窗全屏修复

- 全屏改走原生窗口全屏：WebView 内全屏按钮 / `F` / 双击视频发送 `fullscreen-request`，宿主通过 `WindowRef.setMode("fullScreen")` 进入或恢复进入前的窗口模式（记录 `maximized`/`normal`），不再依赖 WKWebView 不支持的元素全屏。
- 宿主监听窗口模式变化并把状态同步回 WebView（`window.__setWindowFullscreen`），全屏图标/按钮文案随之更新；全屏时标题栏隐藏、弹幕安全区与互动榜/结束卡自动按无标题栏重新定位，并同步更新窗口尺寸。
- 修正焦点在控制条按钮上时快捷键被忽略的问题：仅输入框/文本域/下拉框拦截快捷键，空格仍尊重按钮原生行为；`F`、`M`、`R`、数字键与方向键在按钮聚焦时可用。
- 验证：`nsh check` 通过、`nsh test` **52 passed / 0 failed**，内嵌播放器脚本经 Node 语法解析通过。

## 直播/回放浮窗打开加速

- 根因：点击卡片后 `selectLive` 先请求一次 `getLiveOne` 取详情，随后 `preparePlayback` / `prepareReplay` 内部又请求同一次 `getLiveOne`，两次串行网络等待结束后才 `Window.open`，上游稍慢时窗口要等数秒。
- 修复：核心新增 `fetch_live_detail_and_stream`、`fetch_live_detail_and_replay`，从一次 `getLiveOne` 响应同时产出安全详情和受保护流地址/校验后的回放地址；原生后端新增 `prepare_live_playback_bundle`（一次上游请求 + 本地 HTTP-FLV 会话准备）与 `prepare_live_replay_bundle`；store 暴露对应 bundle 方法；`LivePage.selectLive` 直播/回放均只发一次网络请求再打开浮窗，仍保留「同一路浮窗已打开时复用本地会话、不重建 token」逻辑。
- 验证：`nsh check` 通过、核心 Rust 单测（新增 bundle 同包解析测试）通过、`nsh test` 52 passed / 0 failed。

## 直播浮窗弹幕与互动榜布局/样式对齐（v0.2.7）

- 弹幕层按原版 `useDanmakuLayer` 重新定位：`top = 标题栏高度 + inset`、左右锚定视频渲染区（左侧栏模式铺满窗口减去 inset），底部避让量随窗口宽度按 `--fp-*` 曲线计算（控制条胶囊高度 + 控制间距）；控制条自动隐藏时气泡层下沉到边缘 inset，输入条展开时再抬起避让输入条高度。弹幕字号按画面短边 × 0.033 计算，并采用紧凑（<420px）/全屏/窗口三档上限。
- 弹幕气泡拆为独立 `LiveDanmakuBubble`：作者名独立着色（默认/系统浅紫、礼物金色，单行 8em 截断）、等级金色小徽标、正文自动换行，气泡为原版 82% 深底 + 内侧描边圆角胶囊；左侧黑边模式自动切换无背景、无左右内距的 plain 样式；入场使用原生 `createMotion` + `fadeInUp`（280ms）。同时将弹幕最大显示数放宽到原版 30 条。
- 互动榜从右上角迁移到原版左上角（与气泡层共用的 `left/top` 锚点，z-index 29 高于输入条与弹幕层）；收起态为奖杯图标 + 前三头像叠环 + 金色累计礼物，去掉「互动榜」「礼」文字；展开面板改为实色深底、金色标题行（奖杯 + 互动榜 + 右端累计礼物 + 箭头）、前 10 行含排名序号/头像/昵称省略/等级品牌胶囊/金色贡献值，并支持列表区域滚动。
- 弹幕输入条对齐原版：玻璃胶囊、宽度 `min(窗口宽 - 2*inset, 520px)`，高度随胶囊曲线缩放，输入提示按连接状态切换「发条弹幕，和大家聊聊」/「互动消息连接中…」，发送按钮改为玫红 `#ec4899` 且禁用仅降透明度；整体位于控制条上方。
- `live-action` 协议新增 `controls` 动作，WebView 控制条显隐时通知宿主同步弹幕层底部避让。
- 修复弹幕持续闪烁：气泡不再在每次 250ms tick 时重新播放原生入场动画，改为稳定静态渲染。验证：`nsh check` 通过、`nsh test` 52 passed / 0 failed。

## 设置页按原版迁移（v0.2.7 对齐）

- 重写 `apps/desktop48/src/features/settings/SettingsPage.tsx` 为原版五组结构与交互：账号、播放与文件、内容与可见性、应用、关于；左侧 152px 粘性导航支持滚动联动（40px 判定线、底部贴底、1200ms 锁定、窄窗 <1000px 隐藏并收窄内容区），移除此前粗迁版的开发说明与占位文案。
- 账号组：账号卡支持头像点击校验登录态、明文存储标记、签到（`签到成功：成长值 +N，鸡翅 +N[，鸡腿 +N][，累计签到 N 天]`）、切换账号与退出登录确认；多账号弹窗支持游客模式、账号切换/失效重新登录/移除、当前账号同账号大/小号切换与「添加账号」；登录弹窗支持短信验证码（区号与手机号本地校验、验证码图形/问答选项、60s 倒计时、区号锁定）、密码登录（连点登录头锁图标 5 次显示，AES-128-ECB 与官方客户端同款密钥加密后提交）及 Token 粘贴；验证弹窗展示服务端校验状态、头像/昵称/等级/签名、鸡腿/鸡翅/粉丝/获赞统计、实名认证与发言状态两行、凭证保存说明与已保存天数，并支持拉取关注与失败重新登录。
- 核心与后端：`desktop48-core` 新增多账号存储 `pocket48-accounts.json`（兼容迁移旧单会话文件、账号隔离未读与身份键、失效过期保留资料、登出仅移除当前账号）、密码/Token 登录、登录态校验、签到、同账号大/小号列表与切换、`showLiveSource` 配置项、B 站 Cookie 持久化/归一化/有效性校验（`bilibili-cookie.json`，优先系统钥匙串，不可用时 0600 明文降级）、网络诊断 7 个目标（站点/App 身份对照、成员名单主备源、媒体源、官网、CGT48 曲库）；`desktop48-native` 暴露对应类型化命令与目录选择对话框（`rfd`），`store.ts` 扩展账号、B 站 Cookie、网络诊断与目录选择命令。
- 播放与文件组：默认下载目录改为目录选择框 + 打开目录；新增公演直播源（48 官方 / B 站优先）；新增 B 站登录 Cookie（状态、保存/清除/验证有效性；点击「登录 B 站」打开内置扫码登录弹窗自动保存 Cookie，也可在浏览器登录后粘贴包含 SESSDATA 的 Cookie）；播放窗置顶三档；保留真实直播录制任务列表与数据目录内文件操作。
- 内容与可见性组：消息字号仅登录后显示（紧凑 12px / 标准 13px / 大 15px）；屏蔽成员卡保留团色标签、解除、清空二次确认（「清空屏蔽名单」/「确定清空全部 N 个屏蔽成员？」）。
- 应用与关于组：版本卡与 GitHub Releases 下载更新；新增网络诊断卡与结果弹窗（状态标签、判定说明、复制结果文本、重新诊断）；保留 NSH 0.3.0 的数据目录健康状态、还原点备份恢复与接管摘要；关于折叠保留相关链接、版权与免责声明、参考项目致谢。
- 验证：`node scripts/check.mjs` 全部通过（fmt/clippy/`cargo test` 176 passed/`nsh check`/`nsh test` 55 passed）；`App.test.tsx` 覆盖设置页登录弹窗（隐藏密码 Tab 解锁、短信/密码/Token 切换、区号选择）、未登录隐藏消息字号、公演直播源/置顶保存、B 站 Cookie 空保存提示、关于折叠与数据目录/诊断入口。
- 样式与权限修正：设置页改为整页单个 `<Scroll>` 包裹居中内容行（窄窗 880 / 常规 1120，顶部/底部内边距移入滚动内容，粘性导航 `sticky top:20`），消除顶部横条遮挡并让滚动条贴窗口最右侧；公演直播源、播放窗置顶、消息字号、屏蔽成员等行描述恢复 `flex:1`，右侧单选/操作区固定靠右，B 站 Cookie 输入框与按钮拆为同级弹性行避免「保存」换行。`nsh.json` 增加 `capabilities`（`fs.read: ["/"]`、`fs.write: ["${dataDir}"]`、`network`/`webview`、`clipboard`、`openUrl`、`audio`、`windows`），修复打开目录/在文件管理器显示录制文件时的 `not granted by capabilities.fs.read` 报错。


## B 站直播与公演 B 站源补全（v0.2.8 对齐）

- 核心新增 `accounts/bilibili_live.rs`、`streaming/bilibili_danmaku.rs`、`catalog/bilibili_rooms.rs`：Cookie 安全存取与 `/nav` 校验、官方网页扫码登录（qrcode SVG，成功轮询仅在 Rust 内部解析并保存 Cookie）、关注开播列表分页/缓存/风控冷却、B 站 playurl WBI 解析与 CDN 探测、HTTP-FLV 本地转流会话与画质/可用上限；弹幕 WBI 握手、brotli/zlib 合包、心跳重连、表情解析与多窗口共享会话。
- 原生扩展新增类型化命令：`bilibiliLoginQrCreate`/`Poll`、`bilibiliImageDataUrl`、`bilibiliRoomInfos`、`getBilibiliFollowedLiveRooms`、`createBilibiliLiveStream`、`stopLiveStream`、`bilibiliDanmakuStart`/`Poll`/`Stop`；`media.rs` 支持 B 站 HTTP-FLV 候选 CDN 回退与 Referer 透传，白名单仅放行 `bilivideo.com` HTTPS 域；图片代理白名单仅放行 B 站官方/图床域。
- 前端新增「Bilibili」子页签（Cookie 有效才显示）与 B 站关注直播卡片网格（加载/错误/空态/骨架/刷新、图床 Referer 代理兜底）；直播页空态展示 B 站正在直播；独立浮窗播放 B 站流并隐藏录制入口、复制房间页地址；5 秒/6 秒弹幕气泡支持表情图（失败回退占位符）。
- 公演直播源：设置「B 站优先」时先按实时房间标题匹配官方直播间（仅开播中），登记 B 站会话失败静默回落 48 官方源；重试时强制刷新并重新解析；弹幕房间在播放窗内独立退避匹配（0/8/16/32/48 秒），耗尽显示「暂无弹幕」；B 站画质菜单（自动 + 服务端档位，降级回自动、超上限置灰）切换时新会话成功后再停旧会话。
- 修复浮窗关闭时 B 站流转流会话泄漏、重复打开同一房间重建 token、打开浮窗失败时残留会话；B 站转流会话随窗卸载清理。
- 验证：`npm run check` 全部通过（Rust core 231 tests、扩展测试、`nsh check`、UI 63 tests）。
- 已知边界：NSH WebView 不暴露内嵌浏览器 Cookie 存储，因此归档版的 Tauri 内嵌登录窗口改为内置 B 站 App 扫码登录 + 手动粘贴 Cookie；B 站关注直播不开录屏（与归档一致）。


## 应用壳、快捷键与系统能力补全（v0.2.8 对齐）

- 新增 `shared/lib/page-control.ts` 页面滚动/刷新注册表与 `BackTopButton`：直播、回放、Bilibili、公演、专辑、成员、总选、设置、账号页的滚动容器上报滚动量；可滚动余量 > 40pt 且滚动超过 240pt 时右下角显示回顶按钮（`right:18 / bottom:74 / z-index:95`，位于下载入口上方），点击平滑回顶并立即隐藏。
- 应用级快捷键通过 NSH `keymap` 注册（`when: "notEditing"` 不抢输入框/WebView）：`mod+1..9` 按 Dock 顺序切页（macOS 同时支持 `ctrl+1..9`，保留上次直播子页），`mod+r` 回顶并刷新当前页注册的刷新入口，`mod+,` 打开设置，`Home` 回顶。
- 双击行为：Dock 当前项双击回顶，直播菜单内同时刷新当前直播/回放/Bilibili 子页；直播页签 `LiveTabBar` 补齐双击当前页签刷新（回放 / Bilibili 同）；公演/专辑/成员沿用并校验当前页签双击刷新逻辑。
- 标题栏外层增加双击最大化/还原（兼容原生 TitleBar 双击行为，350ms 内两次点击或 `clickCount >= 2` 触发）。
- 系统未读角标：`nsh.json` 增加 `"notifications": true`，App 监听未读总数变化调用 `Notifications.setBadge(total)`（macOS Dock / Windows 任务栏 / Linux 角标；0 清除、非负整数）。
- 新增核心 `support/app_log.rs`：`logs/main.log` 异步有界队列写入并镜像 stderr，单文件 5 MiB 轮转、轮转文件名同秒去重、自动清理超过 7 天的 `main.log.*`；核心与原生后端日志统一改走 `app_log_line!`，后端启动安装日志并在退出/刷新路径 `flush()`。
- 新增 `shared/lib/window-geometry.ts` 移植归档 `window_geometry.rs`：基准 1400×900、最小 720×560，大屏按工作区等比放大封顶 1.2 倍、小屏按轴收敛并夹住 1.7 长宽比；启动按主显示器可见工作区居中，`displays()` 变化时仅将越界/超出工作区的正常模式窗口收回可见区（不覆盖用户手动尺寸，最大化/全屏/最小化跳过）。
- 验证：`npm run check` 全部通过（核心 235 tests、扩展测试、`nsh check`、UI 66 tests）。


## 上游房间 / 直播 / 账号能力对齐（2026-12-30）

- **QChat 稳定性与只读订阅**：同步上游 NIM 会话读写拆分、订阅 2 秒超时同连接重发、成员/访客订阅回退与连接世代校验；QChat 只读订阅过滤实时 Message 批次，推送前权限复核沿用统一 room/info 出口。
- **room/info 统一状态出口**：`desktop48-core` 新增 5 秒短缓存与在途请求合并，权限、门禁、暗号题面、房主反查共用；权限 DTO 补充 `sendGift` 与频道名 / 背景 / 气泡 / 房主等元数据。
- **小房间只读预览**：设置 → 内容与可见性新增开发调试开关；门禁未通过时通过 QChat 24/16 历史只读展示消息，不解除门禁、不接收实时推送、禁止发言 / 回复 / 删除 / 送礼，门禁层收紧为底部验证栏。
- **房间消息与分享**：支持 `SHARE_WEB` 网页分享卡（标题 / 摘要 / 封面 / 仅 http(s) 外链，点击交系统浏览器打开、可复制链接），tip(10) 归一与扩展正文兜底；房间页进房自动连接 QChat，移除手动连接确认与断开入口，新增一键已读。
- **直播**：支持公告（`LIVE_ANNOUNCE` 推送与详情补拉按场次时序合并、标题栏入口与 7 秒自动收起）、连麦贡献榜（`MICROPHONE_CONNECTION_SCORE`，与互动榜切换）、直播列表「连麦中 / PK 中」角标；B 站 FLV 候选全失败时首帧前切换本地 HLS 代理兜底。
- **送礼**：移植直播 / 房间送礼核心（礼物目录、数量规则、严格余额校验、理性消费提醒、结果不明落盘待核对锁定与一次性客户端请求），新增 `GiftPanel` 进入直播浮窗与房间输入条。
- **账号**：新增丝瓜账号 OAuth 登录弹窗（官方授权页 + dsbridge 垫片捕获一次性 code），登录 tab 与设置页接入。
- **成员**：成员页搜索在有关键词时跨分团按全库检索，清空恢复当前 tab 范围。
- **数据配置**：`database.json` 配置 key 新增 `smallRoomQChatPreview`（默认关闭）。
- **兼容性**：保留 NSH 自有虚拟消息列表、播放器孤岛、独立应用身份与数据目录、虚拟列表与消息派生缓存等既有优化；未引入旧 Tauri 前端拆分。


## 常驻弹幕流、勋章皮肤、PAG 特效与系统托盘/开播提醒对齐（v0.2.10+ 对齐）

- **常驻弹幕流与展开检索面板**：直播与回放统一升级为 200 条常驻正序滚动弹幕流（上翻回看历史时暂缓裁剪并放宽至 500 条硬上限、顶部渐隐遮罩、10 秒无操作自动回底与未读新弹幕回底胶囊）；支持右键与悬停复制、直播 `+1` 跟发预填、回放时间戳点击跳转；悬停顶部工具条（或回放 `00:00` 空态入口）可原地展开检索面板（直播保留 3000 条本场历史，回放展示全量弹幕与「当前播放进度」分隔线）。
- **发送者装饰与九宫格气泡皮肤**：完整归一口袋直播聊天室粉丝牌（`monthCardBadge`）、名牌（`nameplateList` `cat1`/`cat2`）、专属与通用徽章（双端去重与槽位预算）、榜单身份（`榜1`/`榜` 与金色昵称高亮）、等级分档胶囊（蓝/紫/金）、头像框与进场着色；`desktop48-core` 新增气泡皮肤 zip 解析（优先 Android `.9.png` `npTc` 块九宫格切片与内容内边距，失败自动回退 iOS `config.json`）并在孤岛内以 CSS `border-image-slice` 渲染。
- **`libpag` 进场横幅与全屏礼物特效**：`MediaServer` 内置 `libpag` 4.5.106 Web SDK + WASM 与 `/pag/<token>.pag` 有界缓存路由；`desktop48-core` 下载并校验进场/全屏礼物（`PRESENT_FULLSCREEN_TWO`）zip 包中的 `.pag` 动效，播放器孤岛按需初始化 WebGL PAG 画布，分别以串行队列驱动右上飞入进场横幅（`z-index 12`，无动效回落渐变横幅）与全屏礼物特效（`z-index 15`，窄画布自动左右羽化）；设置 → 播放与文件新增徽章、气泡皮肤、进场特效、礼物特效四项独立开关并实时同步已打开浮窗。
- **跨平台系统托盘与房间/开播系统通知**：应用接入 `Tray.set` 与显式退出模式（关闭主窗口隐藏至托盘驻留，托盘菜单与二次启动唤起主窗口）；`RoomSession` 同账号单条 QChat 连接共享前台进房与最多 95 路后台订阅，`RoomAlertRuntime` 实现成员大/小房间本人发言提醒（350ms 合并、主窗前台浏览该频道时静默缓冲并在失焦/切房后补投）与 60 秒个人直播开播提醒（首轮建基线不刷屏、120 秒新鲜度过滤），点击系统通知精准唤起主窗跳至对应大/小房间（小房间失效自动降级大房间）或直接打开直播浮窗；房间页头部新增通知弹窗，设置 → 内容与可见性新增消息通知总览与批量管理弹窗。
- **房间门禁、慢连重试与细节打磨**：统一 `inspectChannel` 门禁状态复核，小房间暗号校验通过后强制复核再放行，运行期遭遇「暂无权限」自动清解锁缓存并回退门禁卡，门禁卡展示小房间最新消息预览；QChat 连接超过 8 秒或断线时输入条旁浮出快速重试按钮；切换「只看房主 / 全部消息」保持旧列表与输入条不闪烁；直播页列表态补齐 180 秒自动轮询；左下角专辑播放条与迷你黑胶新增 `transform + opacity` 播放呼吸光环；开发构建新增设置「开发」分组（复制调试 Token `Mod+Shift+T`、11 项口袋聊天室模拟推送预设与自定义 JSON 注入、原始报文 NDJSON 抓包、FPS 与长帧监控）。
