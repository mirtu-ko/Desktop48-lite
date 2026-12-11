# 回放下载：内置 HLS 下载器

回放（VOD m3u8）下载不再调用外部 ffmpeg：`src-tauri/src/hls/` 用纯 Rust 完成
m3u8 解析 → TS 分片解复用 → H.264/AAC 提取 → MP4 封装。用户没装 FFmpeg 也能下载回放；
录制（RTMP → FLV）与直播播放同样内置（见 `docs/rtmp-native-live.md`），项目已不包含 FFmpeg 依赖。

## 能力边界（刻意画的线）

支持：明文 TS 分片、H.264（含 B 帧）、AAC-LC（ADTS）、收尾列表（`EXT-X-ENDLIST`）、
`EXT-X-DISCONTINUITY`、`EXT-X-KEY:METHOD=NONE`。

显式拒绝并返回具体原因（没有外部 FFmpeg 兜底）：加密（`EXT-X-KEY` 非 NONE）、fMP4（`EXT-X-MAP`）、
`EXT-X-BYTERANGE`、主列表（`EXT-X-STREAM-INF` / `EXT-X-MEDIA`）、未收尾的直播列表。

`moov` 一开始写在文件尾（流式写最省事），收尾时由 `mp4::faststart` 搬到 `ftyp` 之后：
`ftyp | moov | mdat`，等价于 ffmpeg 的 `-movflags +faststart`。这样网页播放器与部分手机播放器
不用先拖到文件末尾读索引就能开播，也不影响本地播放（只是多一次整段数据搬运）。
未做 faststart 的源仍能播，但通过 HTTP Range 边下边播时会卡到整个文件下完。

## 模块

| 文件 | 职责 |
| --- | --- |
| `hls/mod.rs` | 编排：拉列表、并发拉分片、按序解复用落盘、进度与取消；`Mux` 负责两路时间轴对齐 |
| `hls/playlist.rs` | m3u8 解析（`parse(base_url, text)`），分片 URL 解析与白名单校验 |
| `hls/ts.rs` | PAT/PMT/PES 解复用 → 按帧的 H.264（4 字节长度前缀）与裸 AAC，带 PTS/DTS |
| `hls/avc.rs` | Annex-B 切分、AUD 分帧、SPS 尺寸解析、`avcC` 构造 |
| `hls/audio.rs` | ADTS 帧切分、`AudioSpecificConfig` 构造 |
| `hls/mp4.rs` | MP4 写入器：`ftyp` + 64 位 `mdat` + 收尾写 `moov`，每帧一个 chunk；`faststart()` 把 `moov` 前置 |

网络出口复用 `net` 的闸门：`net::fetch_bytes_with_timeout`（白名单 + 限速 + 大小上限），
**不做 UTF-8 转换**——旧的 `net::request` 是 `String`，会把 TS 二进制毁掉。

## 时间轴规则

- 视频：时间基 90000，`dts` 从 PES 取；相邻分片/断点处若 `dts` 回退或跳得太远
  （`> 末帧 + 1 帧 × 10`），一律平移到「末帧 + 1 帧」，避免 MP4 里出现非单调 dts。
- 音频：时间基 = 采样率，`pts` 由 PES 的 90kHz 换算；每帧严格 +1024。
  不用 PES 时间戳逐帧推进——90kHz ↔ 44.1kHz 往返取整会让步长在 1023/1024 之间抖动，
  而 AAC 每帧就是 1024 个采样点。
- 音视频原点：取两路中较早者对齐到 0（按各自时间基等比例换算），保证音画不整体错位。
- B 帧：`pts != dts` 时自动写 `ctts`（version 1，带符号差值）；无 B 帧不写。

## 集成点

- `tasks.rs`：`TaskRuntime::start(kind, url, filename, live_id, save_dir)`。`Download` 只接受
  HLS（`hls::is_hls_url`），`Record` 只接受 RTMP（`rtmp::is_rtmp_url`），其余直接报错；
  两条路径共用快照表、并发上限、`Started/Progress/End/Error` 事件与 `finish_task` 收尾。
  进度字符串为 `HH:MM:SS.ss`，UI 无需分支。
- `bridge/channels/tasks.rs`：`downloadTaskStart` / `recordTaskStart` 不再有任何外部依赖校验。
- 前端 `use-download-guard`：`checkDownloadDirectory()` 只校验下载目录，不再检查 FFmpeg。
- 取消：`stop()` 对内置下载置取消标记，编排层 250ms 轮询一次（`CANCEL_POLL`）。
  **中途停止不丢数据**：已经写进 MP4 的采样直接收尾（写 moov + `rename`），
  产物是能播的半截 MP4（时长 = 已下载部分），`Outcome.cancelled = true`；
  一片都没写完时不留空文件。渲染层据 `Error{cancelled: true, filePath}` 显示
  灰色「已取消」但仍给「打开文件夹」。
- 收尾顺序：`mux.finish()`（写 moov）→ `mp4::faststart(&part)`（`moov` 前置）→ `rename`。
  faststart 是幂等的（已经前置就直接返回），取消路径也走同一条收尾逻辑，所以半截文件同样能边下边播；
  它先写 `<文件名>.faststart` 再原子替换，不会出现半个索引（`faststart` 自身失败会清理 `.faststart`，
  随后下载外层的 `PartialFile` 也会清理 `.part`，不留半成品）。
  采样偏移（`stco`，超过 4GB 用 `co64`）统一加 `moov` 的长度；`stco` 装不下时（>4GB 且原本用 stco）
  明确报「应由 co64 承载」而不是写坏索引。
- 落盘：先写同目录的 `<文件名>.part`，全部成功才 `rename` 覆盖正式文件。失败只清 `.part`，
  正式路径上的旧产物在整个过程里都不动（以前是「先 `File::create` 截断 → 出错再删」，
  一次失败的重新下载会连旧文件一起吃掉）。启动任务时同名的旧 `.part` 直接被截断复用；
  App 启动时 `tasks::cleanup_stale_parts` 会删掉下载目录里超过一天没动过的 `.part`
  （进程被强杀留下的半截文件）。
- 终态区分：`finish_task` 收到的是 `Result<(), String>` 加一个 `cancelled` 标记（来自强杀
  标记）。成功 → 快照 `finish`；失败且标记已置位 → `cancelled` + `Error{cancelled: true}`；
  否则 → `error` + `Error{cancelled: false}`。渲染层据此显示绿色「已完成」/ 灰色「已取消」/
  红色「失败 + 原因」，只有 `finished` 才给「打开文件夹」。

## 验证

单测（`cargo test --lib`）覆盖列表解析、URL 拼接、NAL 切分、SPS 尺寸、ADTS、MP4 box 结构。
真正靠得住的是对拍：

```bash
# 1) 真实回放（需要网络与一个可用的 m3u8）
D48_HLS_URL='https://…/xxx.m3u8' \
  cargo test --manifest-path src-tauri/Cargo.toml --test hls_real -- --ignored --nocapture

# 2) 与 ffmpeg 自己的「HLS → MP4 直通」逐帧比对
ffmpeg -y -i 'https://…/xxx.m3u8' -c copy ref.mp4
for f in "$TMPDIR/d48-hls-real.mp4" ref.mp4; do
  ffmpeg -i "$f" -map 0:v -f framemd5 - | grep -v '^#' | awk -F, '{print $6}' | md5
  ffmpeg -i "$f" -map 0:a -f framemd5 - | grep -v '^#' | awk -F, '{print $6}' | md5
done
```

实测（289 片 / 28 分 07 秒 / 603MB / 2.9Mbps 的真实回放）：

- 下载 57s（4 并发），产物 `duration=1687.279`、视频 33744 帧、音频 72663 帧，与 ffmpeg 一致；
- `ffmpeg -f null -` 全片解码无错误；
- 视频 framemd5 汇总与 ffmpeg 直通产物**完全相同**（音频逐帧内容也相同，
  仅时间戳步长不同：本模块固定 1024，ffmpeg 在 1023/1024 间抖动）。

带 B 帧的源（`-bf 3`）同样逐帧一致，`ctts` 路径有效。

## 后续

- RTMP → FLV 内置拉流已完成（直播播放 + 录制，见 `docs/rtmp-native-live.md`）；
- 若要支持加密/fMP4 回放，宁可在这里显式加分支，也不要退回「静默产出坏文件」。
