# 生产接管方案

状态：NSH 预览分支 `nsh/main` 的独立应用身份与数据目录方案已实施（第 1–4 阶段）；旧 Tauri 正式版仍在 `main` 发布，NSH 暂不替代。`nsh.json` 使用 `com.desktop48.nsh`（0.3.0 / build 1）；全部实现与自动验证在临时目录进行，真实数据目录的首次接管验收仍需在测试机/副本上单独执行。

已确认决策：

1. **app id**：最终改为独立身份 `com.desktop48.nsh`（独立数据目录，不自动接管旧 Tauri 的
   `com.desktop48.lite` 数据）；旧预览版 `com.desktop48.lite.nsh.preview` 与新目录互不影响。
2. **凭证先留**：Tauri 的 `pocket48-accounts.json`、`bilibili-cookie.json` 等文件保持原样，
   NSH 不读、不写、不删、不迁移，也不参与权限收紧；首次使用需重新登录。
3. **目录权限**：接管时把数据目录收紧为 `0700`，NSH 自有数据文件收紧为 `0600`
   （Tauri 遗留的凭证与运行态文件除外，权限保持不变）。
4. **备份策略**：按推荐默认 `backups/` 保留最近 3 份 takeover 备份；第 2 阶段已在设置页
   提供还原点列表与从备份恢复入口（恢复前自动另存 `pre-restore-<UTC>`），暂无手动导出。
5. **旧运行态**：`pocket48-unread/`、`pocket48-room-channels.json` 在接管阶段不读，留到未读
   功能迁移时再设计。

## 目标与前提

- 原计划全量替换后删除旧 Tauri + Vue；当前调整为先以预览版独立迭代，`main` 保留旧 Tauri 正式版。
- 取代当前的预览沙盒机制（独立 app id、首次只读导入一次、之后只读写沙盒）。
- 迁移集合沿用 Tauri 与 Electron 迁移的口径：**只搬不需要重新登录的数据**
  （库、配置、关注/屏蔽、设备 ID）；凭证不跨实现迁移。

## 结论：独立 app id 与独立数据目录（决策已变更）

> 最初方案是沿用 `com.desktop48.lite` 原地接管；最终决定 NSH 改用独立身份
> `com.desktop48.nsh`，因此默认是全新独立目录，不再自动读取旧 Tauri 数据。下面保留
> 原方案与目录约定作为背景；需要沿用旧数据时，按发行说明手动把 `database.json` /
> `user-flags.json` 复制到新数据目录，首次打开会走同一条「接管」路径（备份 + marker）。

NSH 与 Tauri 的桌面数据目录约定完全一致：

| 平台 | 路径 |
| --- | --- |
| macOS | `~/Library/Application Support/<id>` |
| Windows | `%APPDATA%\<id>` |
| Linux | `$XDG_DATA_HOME/<id>`（默认 `~/.local/share/<id>`） |

原方案中 NSH 沿用 `id: "com.desktop48.lite"`，`nsh_core::data_dir()` 会直接打开旧 Tauri 的
生产目录，不需要"导入复制"这一步：

- `Database::load(dir.join("database.json"))` 直接读现有库与 `user-flags.json`；
- `identity::load_or_create_device_id(dir)` 复用现有 `pocket48-device.json`，服务端仍视作同一设备；
- 旧 Tauri 的运行时文件原样留在目录里，NSH 不读、不写、不删（保留给回滚与未迁移功能）。

原方案不采用「新 app id + 显式导入到新目录」，是为了避免两套目录分叉；最终仍改为独立 id
`com.desktop48.nsh`，以换取与旧 Tauri 完全隔离（可并存、互不改写）。迁移路径变为：手动复制
`database.json` / `user-flags.json` 到新目录（首次启动前），或继续使用旧 Tauri 版查看旧数据。

### 跳版用户：旧 Electron → NSH

Tauri 版首次启动时做过一次 Electron 数据导入（`src-tauri/src/migrate.rs`，只复制
`database.json` / `database.json.bak` / `pocket48-device.json`，写 `.legacy-migration.json`）。
从未装过 Tauri、直接从 Electron 升到 NSH 的用户需要同一逻辑：把它下沉到 core
（判断条件：生产目录无 `database.json` 且无 `.legacy-migration.json`，只读旧目录，幂等）。

## 数据目录清单与所有权

以 macOS 生产目录为例（Windows/Linux 同名文件）：

| 文件 / 目录 | 来源 | 生产 NSH 行为 |
| --- | --- | --- |
| `database.json` | 成员库 + `config` | 读写；接管首启先做快照备份 |
| `database.json.bak` | 上一版良好数据 | 读写（首次写主库前由现有逻辑更新） |
| `user-flags.json` / `.bak` | 关注 / 屏蔽 | 读写；沿用防抖 + 原子写 |
| `pocket48-device.json` | 设备 ID | 只读复用；不存在时才创建 |
| `pocket-session.json` | NSH 登录会话（0600） | 新建；不导入 Tauri 凭证，首次需重新登录 |
| `recordings/`、`recording-tasks.json` | NSH 录制 | 新建；不迁移 Tauri 的下载/录制文件 |
| `.desktop48.lock` | 单实例数据锁 | 新建（见下） |
| `backups/takeover-<时间>/`、`.nsh-takeover.json` | 接管备份与标记 | 新建，只写一次 |
| `pocket48-accounts.json` | Tauri 凭证 | **不读不写不删**；回滚需要 |
| `pocket48-unread/`、`pocket48-room-channels.json` | Tauri 运行态 | 保留；未读迁移时再单独设计读取 |
| `bilibili-cookie.json` | B 站登录态 | 保留；B 站源迁入时再设计 |
| `logs/`、`.legacy-migration.json` | Tauri 日志与迁移标记 | 保留；NSH 日志目录需避免覆盖旧 `logs/main.log` |

`downloadDirectory` 配置值随 `database.json` 保留；NSH 录制目前固定写
`<dataDir>/recordings/`，与 Tauri 写到下载目录的语义不同，不在接管阶段改变。

## 接管启动流程（状态机）

1. **单实例**
   - `nsh.json` 设 `"singleInstance": true`：Windows/Linux 二次启动交给运行中实例后退出；
     macOS 由系统保证单实例。
   - Rust 启动时对 `<dataDir>/.desktop48.lock` 取独占 advisory lock（Rust 1.90 的
     `File::try_lock`，无需新依赖）；拿不到则提示"另一个 Desktop48 Native 正在使用数据目录"并退出。
2. **首次接管备份（只做一次）**
   - 若 `.nsh-takeover.json` 不存在：把 `database.json`、`database.json.bak`、
     `user-flags.json`、`user-flags.json.bak`、`pocket48-device.json` 复制到
     `backups/takeover-<UTC 时间>/`，记录文件大小与 SHA-256 后原子写入 marker。
   - 备份失败或写 marker 失败 → 进入只读错误态，不写任何数据文件。
   - marker 存在后不再备份、不再从任何目录导入（幂等）。
   - 备份保留策略：保留最近 3 份，超出按时间清理（含 takeover 之外的手动备份）。
3. **打开数据**
   - `Database::load` + `identity::load_or_create_device_id`。
   - **全新安装**（目录无库文件）：不建备份，沿用现有"缺失即默认数据、首次写入时落盘"的语义。
4. **损坏保护（需要新增）**
   - 现状：主库与 `.bak` 都解析失败时会回退为空库，之后写入会覆盖现场。生产模式不允许：
     - 主库坏、`.bak` 好：沿用 `restored_from_bak` 不覆盖好备份，先把坏主库另存
       `database.json.corrupt-<时间>` 供诊断，成功恢复后再允许写入；
     - 主库与 `.bak` 都坏：进入只读保护态，不写文件，界面给出备份恢复路径。
5. **正常读写**
   - 沿用现有原子写（备份 → tmp → fsync → rename）与 `user-flags.json` 防抖。
   - **外部修改检测（需要新增）**：加载时记录两个数据文件的 `(mtime, size, inode)`；
     每次写前重新 stat，若与上次自己写入后的状态不一致，拒绝写入并提示"数据文件被其他程序修改，
     请重新读取"（覆盖旧 Tauri 仍被打开、云同步回写、手工编辑等场景）。重新读取后更新基线。
   - 权限：现有生产目录是默认 umask（目录 755、数据文件 644），NSH 预览沙盒是 700/600。
     接管时是否顺手收紧为 700/600 见文末待确认项。
6. **退出**
   - 确认退出事件路径上调用 `Database::flush()`，再释放锁文件。
   - 异常退出由原子写与 `.bak` 兜底，不依赖退出钩子。

## 第 1 阶段实现（core）

| 模块 | 已实现能力 |
| --- | --- |
| `production` | `open(dir)` / `open_with_legacy_source(dir, source)`：目录 0700 与符号链接拒绝、`.desktop48.lock` 独占锁、自有文件 0600、首次接管备份（5 个数据文件 + SHA-256 记录 + `.nsh-takeover.json`，全新安装写 `fresh: true` 不备份）、保留最近 3 份、装配 `Database` 与设备 ID |
| `database` | `Database::load_production` 与 `DatabaseHealth`（`Fresh` / `Healthy` / `RecoveredFromBackup` / `ReadOnly`）；主库坏 + 备份好时另存 `database.json.corrupt-<UTC>`；主库与备份都坏或缺主库且备份坏时只读保护；写前按 `(len, mtime, inode)` 检测外部修改；新文件与 `.bak` 统一 0600 |
| `legacy` | 从旧 Electron 目录一次性导入（`database.json` / `.bak` / `pocket48-device.json`），只读源、幂等、不覆盖目标、0600 落盘、`.legacy-migration.json` 标记 |
| `identity` | 新建设备文件 0600，拒绝通过符号链接写入 |
| `clock` / `sha256` | UTC 时间戳与 SHA-256 内部工具（不新增依赖） |

职责分工：`production` 管目录级生命周期（锁、权限、备份、导入、装配），`database` 管文件级
读写保护（健康度、损坏恢复、外部修改），`legacy` 只管旧目录一次性导入。ext 侧在第 2 阶段
改叫 `production::open`，预览沙盒 `Sandbox::open` 在第 4 阶段删除。

### 第 2 阶段实现（ext + TSX）

| 位置 | 已实现 |
| --- | --- |
| `production` | 新增 `list_backups` / `ProductionData::backups` 与 `restore_backup(name)`：校验备份名与主库/名单 JSON，恢复前另存 `backups/pre-restore-<UTC>`，写回 `database.json` / `user-flags.json` 及对应 `.bak` 后重新加载数据库；不恢复设备 ID |
| `ext/.../paths.rs` | `resolve_data_dir()` 只解析数据目录（`DESKTOP48_DATA_DIR` > NSH 数据目录 > 每次独立的测试临时目录）；移除旧 Tauri 导入源解析。只有真实 NSH 数据目录启用旧 Electron 导入；`open_at` 与测试兜底不读取用户旧目录 |
| `ext/.../backend.rs` | `open_state` 改走 `production::open` / `open_with_legacy_source`；`BackendState` 持有 `ProductionData`（锁随状态释放）；`reload`/`reopen` 先释放旧锁再重开；新增 `restore_backup` 方法；快照字段改为 `dataDir` / `takeoverState` / `backupDir` / `legacyMigrated` / `health` / `healthMessage` / `backups` |
| `apps/desktop48/src/app/store.ts` | 新增 `restoreBackup(name)`，唯一写入口仍收敛在 store |
| `apps/desktop48/src/features/settings/SettingsPage.tsx` | 「应用」组展示数据目录、健康状态、接管摘要、备份位置与还原点列表，提供重新读取、在文件管理器中显示与确认后从备份恢复；文案去掉"预览沙盒 · 不写生产目录"等表述 |
| 其他页面 | 账号、成员库、成员详情与录制管理文案改为"数据目录"；错误卡片去掉旧的"重试复制现有数据"入口 |

第 2 阶段仍使用预览 app id：`nsh_core::data_dir()` 指向该 app 自己的数据目录，打开语义与
生产完全一致（锁、权限、备份、只读保护）；第 3 阶段切到独立身份 `com.desktop48.nsh` 后，
数据目录是新 app 的独立目录；旧 Tauri 数据需手动复制到新目录后首次打开才会被接管。

### 第 3 阶段实现（正式切换）

- `apps/desktop48/nsh.json`：`name = "Desktop48 Native"`、`id = "com.desktop48.nsh"`、
  `version = "0.3.0"`、`build = 1`、`singleInstance: true`、`icon: "icon.png"`
  （1024×1024，从旧 Tauri `icon.icns` 提取）。
- 壳层窗口标题与设置「关于」组更新为正式名称/版本/应用身份。
- 发行说明：[release-notes.md](release-notes.md)（安装、独立数据目录、手动迁移旧数据步骤、
  首次备份位置、凭证重新登录、应用内/手动恢复、回滚旧 Tauri、签名与已知限制）。
- 工作流：`.github/workflows/ci.yml` 改为 NSH 三平台检查 + 打包；`.github/workflows/release.yml`
  在 `v*` 标签校验版本、打包三平台并发布 GitHub Release（macOS 为 universal ad-hoc 签名）。
- 根 `package.json` / `scripts/check.mjs` 收敛为 NSH 本地检查入口，移除旧 npm/Tauri 依赖。
- 本地打包验证：`nsh package --target macos --arch arm64 --sign -` 产出 `Desktop48 Native.app`
  （26 MB，`CFBundleIdentifier=com.desktop48.nsh`、`0.3.0` / build `1`），
  `codesign --verify --deep --strict` 通过。**未在真实数据目录上启动应用**，真实接管的人工
  验收按下方清单在测试机/副本执行。

### 真实数据验收清单（发布前，测试机/副本）

1. 测试机先装旧 Tauri 0.2.7 并准备副本数据（成员库、关注、配置），完全退出；
2. 覆盖安装 0.3.0，确认首启在数据目录生成 `backups/takeover-<UTC>/` 与 `.nsh-takeover.json`，
   设置 → 应用显示「数据正常」与备份位置；
3. 关注/配置写入、重启保留；退出前 flush；`database.json.bak` 保留上一版；
4. 旧 Tauri 回滚：退出 0.3.0，重装 0.2.7，确认旧版可读同一数据；Tauri 凭证文件未被改动；
5. 备份恢复：设置页恢复还原点，确认生成 `pre-restore-<UTC>` 且数据回退；手动按发行说明恢复一次；
6. Windows / Linux 路径与权限验证，以及无旧数据全新安装。

## 代码改动点

| 位置 | 改动 |
| --- | --- |
| `crates/desktop48-core/src/data/fsutil.rs` | 从原 `sandbox.rs` 保留下来的共享落盘工具（0700/0600 权限、符号链接拒绝、私有原子写）；`sandbox.rs` 已删除 |
| `crates/desktop48-core/src/data/database.rs` | 区分"全新安装 / 损坏"两种加载结果；损坏保护；写前外部修改检测 |
| `crates/desktop48-core/src/network/identity.rs` | 不变（已按 dataDir 读写 `pocket48-device.json`） |
| core 新模块 | 从 `src-tauri/src/migrate.rs` 下沉 Electron 旧目录一次性导入 |
| `apps/desktop48/ext/.../src/paths.rs` | 生产模式只解析 NSH 数据目录；保留测试用显式覆盖环境变量；移除 `resolve_import_source` |
| `apps/desktop48/ext/.../src/backend.rs` | `open_state` 改走生产打开；`seeded` 字段改为接管/备份状态；随切换改名为 `Backend` 与 `Backend*` DTO |
| `apps/desktop48/nsh.json` | `id` → `com.desktop48.nsh`；`name` 去掉 Preview；`version`/`build` 重定基线；加 `"singleInstance": true` |
| TSX | 移除"预览沙盒 · 不写生产目录"等文案；设置页显示数据目录、备份位置与从备份恢复入口 |
| 删除 | `src/`、`src-tauri/`、Vue/Tauri 依赖与脚本、预览沙盒环境变量、旧 CI 与根 README 的 Tauri 结构说明 |

## 回滚与故障处理

| 场景 | 行为 / 恢复 |
| --- | --- |
| 首次备份失败 | 只读错误态，不写任何数据文件；修复磁盘后重启即可 |
| 需要退回旧 Tauri | 退出 NSH，重新安装旧 Tauri 包即可：`database.json` / `user-flags.json` 由同一 core 读写、格式兼容，Tauri 专有文件未被改动；NSH 额外的 `pocket-session.json`、`recordings/`、`backups/` 被旧版忽略 |
| NSH 写坏数据 | 先用 `database.json.bak`；仍不行用 `backups/takeover-<时间>/` 恢复；损坏文件另存供诊断 |
| NSH 与旧 Tauri 同时被打开 | 锁只约束 NSH 自身；旧 Tauri 不认锁，由写前外部修改检测拦截并提示；发行说明要求覆盖安装前退出旧版 |
| 升级到生产后想回到预览版 | 预览版继续使用独立 app id 与自己的沙盒，互不影响 |

## 验证计划（不碰真实数据）

全部用临时目录与脱敏夹具；真实目录演练需单独确认，不在本轮执行。

第 1 阶段已覆盖（`cargo test -p desktop48-core`）：
首次接管备份与幂等、全新安装不备份、0700/0600 权限、符号链接拒绝、主库损坏恢复并另存、
主库与备份均坏只读、主库缺失且备份坏只读、外部修改拒绝并在重新打开后恢复、目录锁互斥与释放、
旧 Electron 导入、备份保留 3 份。

- **core 单测（临时目录）**
  - 首次接管：已有数据 → 不覆盖不导入、生成一份备份与 marker；二次启动不重复备份；
  - 权限（0700/0600）、符号链接拒绝、路径逃逸拒绝；
  - 全新空目录：不生成备份，首次写入正常落盘；
  - 损坏：主库坏 + `.bak` 好 → 恢复且不放坏文件覆盖 `.bak`；两者都坏 → 只读且不写；
  - 外部修改：加载后由另一个句柄改写文件 → 下一次写被拒绝，`reload` 后恢复；
  - 锁：同一目录第二个实例获取锁失败；退出后锁释放；
  - Electron 旧目录导入：幂等、只读源、目标已存在不覆盖。
- **ext 集成测试（已覆盖，5 条）**：接管后 `snapshot()` 读到既有成员/关注/配置；写入后保留 `.bak`；备份目录只含约定文件；主库与备份均坏时只读并可从还原点恢复；第二实例被目录锁拒绝；全新目录首次写入落盘。
- **无头 UI 测试**：`nsh check` 与 `nsh test` 全部通过（33 条）；设置页展示数据目录与还原点入口，旧"沙盒"文案已清理。
- **发布前手工清单（测试机/副本）**：首次启动、关注与配置写入、重启保留、旧 Tauri 回滚可读、
  备份恢复、退出时 flush、Windows/Linux 路径验证。

## 分阶段落地

1. **core 能力（已完成）**：生产打开 + 接管备份/marker + 损坏保护 + 锁 + 外部修改检测 + Electron 旧目录导入 + 单测。
2. **ext + TSX 接入（已完成）**：`open_state` 切生产语义；设置页数据目录/备份/恢复；文案清理。
3. **正式切换（已完成配置/文档/CI/本地打包验证）**：`nsh.json`（`com.desktop48.nsh`）、图标、
   关于页、发行说明、CI/发布工作流、本地 ad-hoc 签名打包；真实数据验收待测试机执行。
4. **收尾（已完成）**：已删除 `sandbox.rs`、重命名扩展 crate/类/DTO 与页面组件（`*Page.tsx`）、
   删除旧 Tauri/Vue 与旧 CI、重构仓库与源码目录、清理旧迁移预览期记录与截图；旧历史保留在旧版归档 tag/分支。

## 已确认决策记录

1. **app id**：采用独立身份 `com.desktop48.nsh`，独立数据目录，不自动接管旧 Tauri 数据。
2. **凭证**：Tauri 凭证与 B 站 cookie 保持原样、不迁移，首次重新登录。
3. **目录权限**：接管时收紧为 700/600（Tauri 遗留文件除外）。
4. **备份策略**：`backups/` 保留最近 3 份 takeover 备份；设置页提供还原点恢复入口。
5. **旧运行态**：`pocket48-unread/`、`pocket48-room-channels.json` 接管阶段不读。
6. **旧数据迁移入口**：暂不做应用内导入；保留发行说明中的手动复制步骤
   （`database.json` / `user-flags.json` 复制到新数据目录，首次打开走接管路径），发版前再评估
   是否增加显式的「从旧版导入」入口，以及是否关闭全新目录对旧 Electron 目录的全自动导入。
