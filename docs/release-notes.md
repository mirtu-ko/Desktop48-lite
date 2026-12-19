# Desktop48 lite 0.3.0 发行说明

版本：`0.3.0`（build `1`） · 应用身份：`com.desktop48.nsh` · 运行时：Native Shell 0.10.0

从 0.3.0 起，NSH 客户端（应用身份 `com.desktop48.nsh`）成为新的发布客户端，与旧 Tauri 2 +
Vue 3 客户端（`com.desktop48.lite`）**各自使用独立数据目录**。两者数据格式兼容，可同时安装，
但**不会自动共享或迁移数据**。

## 功能概览

- **直播与回放**：真实直播/回放列表与详情、独立播放浮窗、复制播放地址/置顶/旋转/倍速/全屏/结束卡；原生 RTMP → FLV 录制；原生 HLS 回放下载与任务中心；口袋聊天室实时弹幕、互动榜与手动发送。
- **公演**：公开排期、团体 Tab 与开演时间游标分页、即将开始/最近/历史三区自动衔接、进行中公演直播源与已结束公演回放。
- **专辑**：曲库搜索、专辑详情、内嵌音频播放、播放队列/播放列表/随机与自动续播。
- **成员与总选**：成员库、关注/屏蔽、搜索/排序/密度、生日墙与数据看板、成员详情与履历；总选历史档案与成员总选履历。
- **房间**：关注房间列表与排序/置顶/直播状态/预览、大/小房间页签、精华消息、QChat 只读/实时接收/手动发送/回复引用、暗号门禁、未读角标与分割线、文字/图片/语音/视频/翻牌/礼物/直播分享消息、图片查看器与下载。
- **账号与设置**：真实口袋短信/密码/Token 登录、多账号与同账号大/小号切换、签到、拉取关注；B 站 Cookie 保存/校验、网络诊断、默认下载目录、播放窗置顶、消息字号、屏蔽名单、数据目录健康状态与还原点恢复。
- **数据与保护**：独立应用身份与数据目录、首次接管备份、主库损坏自动恢复/只读保护、写前外部修改检测、应用内/手动恢复与回滚；旧 Electron 数据一次性导入。

### 界面与交互收尾

- 主页面右上角悬浮刷新按钮按原版 FloatingRefreshDock 圆钮样式统一：浅紫柔底与深紫图标随窗高 28–32px 过渡，悬停切品牌渐变与白图标并带轻投影，按压轻微回弹，键盘聚焦显示淡紫环，加载中显示旋转圆环并遵循减少动态效果；已接入直播、公演、专辑、成员四个页面。
- 视频浮窗按 v0.2.7 补齐壳层功能与样式：直播/回放标识在悬停时淡换为链环并可点击复制当前播放地址（toast 使用原版「播放地址已复制」/「复制失败，请重试」文案与图标）；图钉切换后提示「本窗已置顶 · 始终在最前」或「本窗已取消置顶 · 播放时也不置顶」；新增画面旋转胶囊（逆时针 / 当前角度重置 / 顺时针，快捷键 R / Shift+R / 0 同步角度显示）；回放倍速以 `desktop48:playback:rate` 持久化；直播结束后显示原生结束卡（标题、主播、已观看时长与关闭浮窗按钮）；浮窗继续默认不静音。
- 成员/主播直播播放器修复 `NetworkError: Exception [object Object]` 与重连三次仍失败：直播内联页面改用独立 HTTP 来源 `http://desktop48.invalid/` 访问本机 HTTP-FLV，避免 WKWebView 的 HTTPS 混合内容拦截；本地转流服务 Origin 白名单加入该来源（VOD 页面保持 HTTPS）。公演/回放浮窗不受影响。
- 专辑页与全局原生播放条按 v0.2.7 对齐：页内全曲库搜索与命中高亮（无音源曲目保留置灰）、Dock 文字胶囊、动态年份网格/悬浮快捷操作、骨屏与刷新弱化、查看专辑详情（92vw×980 上限、右上关闭、文字外链、线性上下切专辑）、播放完成后自动续播/错误跳过、左下角播放条与播放列表、竖向音量与滚轮调节、随机 15 首避开上一批并按 URL 去重。
- 成员页与成员详情按 v0.2.7 对齐：Tab 去掉计数并支持双击刷新，右上改为「更新成员数据库」；搜索恢复原版占位、120ms 防抖、`/` 聚焦与 Esc 清空；密度切换图标顺序修正并持久化；成员卡恢复拼音副行、原版皇冠排名与 hover 状态（浅白底、强调色边框、阴影上浮 2px、头像放大 1.03 与快捷关注/屏蔽显隐）；快捷按钮使用独立层，hover 即时响应（无延迟定时器）且悬停后立即点击仍能打开详情；屏蔽弱化与分区/空态/footer；生日墙与简化生日贺卡、数据看板口径（排除衍生团体、班底/荣誉判定、身高与月份分布）对齐；成员详情改为队色、互斥关注/屏蔽标识、状态标签、原版资料/标签/引用/经历时间线、底栏动作与条件提示，并保持弹窗卡外点击（260ms 防抖）关闭；快照成员保持原版成员树顺序（团体 groupSort → 队伍 teamSort），列表行改为响应式读取复用 accessor，修复切换分团/成员库 Tab、搜索、排序与密度后行内容不刷新或串行的问题。

## 安装与数据迁移

1. 安装 0.3.0：macOS 将 `Desktop48 lite.app` 拖入「应用程序」；Windows 运行安装包；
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

- B 站直播源、B 站关注列表与 B 站弹幕；当前仅支持 B 站 Cookie 保存/校验，设置中的「公演直播源」可保存配置，但 B 站流解析尚未接入；
- 房间：口袋关注/取关双写、翻牌提问、按日期查看历史、临时房间、删除自己发送的消息、房间/消息两栏切换、相册批量下载；
- 提示音、自动弹幕；
- 系统钥匙串：NSH 客户端没有系统钥匙串能力，口袋账号会话与 B 站 Cookie 以 `0600` 权限明文保存在应用数据目录；
- 公演开播提醒、专辑播放队列/歌单持久化、总选实时榜单；
- Windows / Ubuntu 真机验收尚未完成。

旧版 Tauri 数据目录（`com.desktop48.lite`）里的 `pocket48-accounts.json`、`pocket48-unread/`、
`pocket48-room-channels.json`、`bilibili-cookie.json`、`logs/` 等文件保持原样，未被新版读取或改动；
如需使用旧版凭证或运行态请回退旧版。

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
- 核心与后端：`desktop48-core` 新增多账号存储 `pocket48-accounts.json`（兼容迁移旧单会话文件、账号隔离未读与身份键、失效过期保留资料、登出仅移除当前账号）、密码/Token 登录、登录态校验、签到、同账号大/小号列表与切换、`showLiveSource` 配置项、B 站 Cookie 持久化/归一化/有效性校验（`bilibili-cookie.json`，无系统钥匙串故明文保存）、网络诊断 7 个目标（站点/App 身份对照、成员名单主备源、媒体源、官网、CGT48 曲库）；`desktop48-native` 暴露对应类型化命令与目录选择对话框（`rfd`），`store.ts` 扩展账号、B 站 Cookie、网络诊断与目录选择命令。
- 播放与文件组：默认下载目录改为目录选择框 + 打开目录；新增公演直播源（48 官方 / B 站优先）；新增 B 站登录 Cookie（状态、保存/清除/验证有效性；无内嵌 WebView 登录，点击「登录 B 站」打开浏览器登录页并提示复制包含 SESSDATA 的 Cookie 粘贴）；播放窗置顶三档；保留真实直播录制任务列表与数据目录内文件操作。
- 内容与可见性组：消息字号仅登录后显示（紧凑 12px / 标准 13px / 大 15px）；屏蔽成员卡保留团色标签、解除、清空二次确认（「清空屏蔽名单」/「确定清空全部 N 个屏蔽成员？」）。
- 应用与关于组：版本卡与 GitHub Releases 下载更新；新增网络诊断卡与结果弹窗（状态标签、判定说明、复制结果文本、重新诊断）；保留 NSH 0.3.0 的数据目录健康状态、还原点备份恢复与接管摘要；关于折叠保留相关链接、版权与免责声明、参考项目致谢。
- 验证：`node scripts/check.mjs` 全部通过（fmt/clippy/`cargo test` 176 passed/`nsh check`/`nsh test` 55 passed）；`App.test.tsx` 覆盖设置页登录弹窗（隐藏密码 Tab 解锁、短信/密码/Token 切换、区号选择）、未登录隐藏消息字号、公演直播源/置顶保存、B 站 Cookie 空保存提示、关于折叠与数据目录/诊断入口。
- 样式与权限修正：设置页改为整页单个 `<Scroll>` 包裹居中内容行（窄窗 880 / 常规 1120，顶部/底部内边距移入滚动内容，粘性导航 `sticky top:20`），消除顶部横条遮挡并让滚动条贴窗口最右侧；公演直播源、播放窗置顶、消息字号、屏蔽成员等行描述恢复 `flex:1`，右侧单选/操作区固定靠右，B 站 Cookie 输入框与按钮拆为同级弹性行避免「保存」换行。`nsh.json` 增加 `capabilities`（`fs.read: ["/"]`、`fs.write: ["${dataDir}"]`、`network`/`webview`、`clipboard`、`openUrl`、`audio`、`windows`），修复打开目录/在文件管理器显示录制文件时的 `not granted by capabilities.fs.read` 报错。
