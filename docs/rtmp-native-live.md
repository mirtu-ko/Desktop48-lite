# 直播：内置 RTMP 拉流（播放 / 录制）

直播（`rtmp://`）不再 spawn 外部 ffmpeg：`crates/desktop48-core/src/streaming/rtmp/` 用 `rml_rtmp` 完成
TCP 握手 → `connect` / `createStream` / `play` → 补上 FLV tag 头写进本地 axum 的 chunked 响应，
交给页面里的 mpegts.js。

视频原样直通，画质无损失；**AAC 音频在封装前解码并重编码**：48 官方 RTMP（Zego 推流）的
AAC 音轨缺少 AudioSpecificConfig（序列头只有 `af 00`，解不出合法 ASC），且时间戳按 50ms
取整会让多帧共享同一时间戳。mpegts.js 遇到空 ASC 会报 `Invalid AAC packet`、丢弃音轨元数据，
部分 WebView 更会整路无法起播。`rtmp/aac.rs` 用纯 Rust `ruaac` 解码 AAC-LC 后以 64k 重新编码，
生成合法 ASC（`af 00 12 10`）与严格递增的音频时间戳；无法解码的样本退回直通。

同一条链路还支撑**录制**：`recordTask` 把同样这串 FLV 字节写进文件即可
（`ffmpeg -c copy -f flv out.flv` 的等价物），不再需要 FFmpeg。

## 能力边界

支持：明文 `rtmp://`、单路音视频（H.264 直通 + AAC-LC 重编码）、
时间戳 32 位回绕、上游推流中断（结束响应，播放器自行重连）、`stopLiveStream` 立即中止。

明确不支持：`rtmps://`（需要 TLS，`rtmp::parse` 直接报错并提示「暂不支持 rtmps 加密直播流」）、
AMF0 `onMetaData`（不解也不转发；mpegts.js 只用时间戳和 tag 类型）。

不做的事：不缓存 AVC/AAC sequence header 做「中途加入重放」。播放器总是在流开始处接入，
sequence header 必然先到；真要支持中途加入，应在 `media.rs` 侧补，而不是塞进协议层。

## 模块

| 文件 | 职责 |
| --- | --- |
| `rtmp/mod.rs` | `is_rtmp_url`、对外导出；单测含两个回环集成用例（拉流 / 取消） |
| `rtmp/url.rs` | `Target { host, port, app, stream_key, tc_url }` 与 `parse`（拒绝 rtmps、userinfo、缺段） |
| `rtmp/client.rs` | 握手、会话状态机、`play(target, idle, cancel, tx)`；上游断开/取消都返回 `Ok` |
| `rtmp/flv.rs` | FLV 流头与 tag 头（11 字节 + PreviousTagSize），时间戳搬到 0 起且按音视频分轨不倒退 |
| `rtmp/aac.rs` | AAC 音轨修复：补齐缺失 ASC、用 `ruaac` 解码重编码为 AAC-LC 64k、生成单调音频时间戳 |
| `rtmp/loopback.rs` | 仅 `cfg(test)`：用 `rml_rtmp::ServerSession` 起迷你 RTMP 服务器供回环测试 |

时间轴规则：第一个 tag 的时间戳当原点减掉；`wrapping_sub` 算出超过半量程
（`u32::MAX/2`）的差值一定是「倒退」（音视频起点不齐的典型情形：首条音频 5000、首条视频
4990），按本轨上一条的时间戳处理，否则写进文件就是 49.7 天的时间轴；其余回退夹住
（`max(last_audio / last_video)`）而不是倒退（倒退会让 mpegts.js 判定时间轴异常）；音视频
分轨各自防倒退，避免重编码音频被视频时间戳压成重复值；真正的长时间停顿保留真实间隔。

AAC 重编码路径（播放与录制共用 `Muxer::push_audio`）：

- 收到空/缺失 ASC 时按 FLV 头低 4 位推断 44.1kHz 立体声 AAC-LC（`af 00` → `af 00 12 10`）；
  合法序列头原样规范化输出，同一路里重复出现的相同序列头直接忽略；
- 原始 AAC 帧解码为 PCM 后交给 `ruaac::AacEncoder`（64k），编码器有 1 帧前瞻，结束/收尾时
  由 `Muxer::finish` 冲刷尾部；输出时间戳按 `1024 / sample_rate` 计算，严格递增；
- 非 AAC、无序列头且首帧无法解码的样本保持原样直通，避免破坏既有测试与其他编码。

写方向不会无限期挂住：`write_packets`/`push_chunk` 都 `select!` 上取消信号与 `WRITE_TIMEOUT`
（10s），播放器暂停不再消费时立刻收尾，`media.rs` 的会话槽位才会释放（否则攒够
`MAX_STREAMS_PER_SESSION` 后同一场直播一直 429）。

## 录制（`tasks.rs`）

`TaskKind::Record` + `rtmp://` → `record_native`：拉流 → `BufWriter<File>` → FLV 文件。
一个字节都没录到就失败的（上游未开播、连接被拒）会删掉 spawn 前建的 0 字节文件，
免得下载目录里攒一堆空 `.flv` 并被 `next_available_path` 判成重名。

- 进度：`flv::Muxer` 的 `elapsed_ms()`（最后一个 tag 的相对时间戳）按 0.5s 节流上报，
  格式与 ffmpeg `time=HH:MM:SS.ss` 一致，UI 无需区分实现；
- 停止：录制没有 stdin 可写 `q`，`stop()` 置的原子标记由 100ms 轮询桥成 `watch`，
  拉流立刻收尾 —— **已有数据就按成功结束**（文件保留），一个字节都没有才算失败，
  且此时 `finish_task` 收到的是「标记已置位」，快照记 `cancelled`（卡片显示灰色「已取消」），
  不会和真正的故障混成一片红色「失败」；
- 读超时 20s（`RECORD_IDLE_TIMEOUT`）：上游停推时不会无限挂着，内置实现自己收尾；

## 集成点（`media.rs`）

- `MediaServer::create_session(live_id, url)`：`createLiveStream` 只登记会话与 token，
  不校验任何外部依赖（FFmpeg 已移除，也没有回落分支）。
- `live_flv` 只走 `spawn_native`：拉流任务把 `Result<Chunk, io::Error>` 推进 `mpsc`，
  后面的首帧门控 / 空闲超时 / 并发上限 / token 校验共用同一条通道。
- **首帧门控**直接等 `rx.recv()`：`Some(Ok(chunk))` → 200（chunk 用
  `tokio_stream::once(..).chain(..)` 拼回响应体最前面，不多拷一份）；`Some(Err(_))` → 500；
  `None` → 502；超时 → 504。
- 前端：播放器孤岛 `apps/desktop48/src/player/` 直接用本机 HTTP-FLV 会话开播，
  不再有外部 FFmpeg 门禁；提前拦截反而会挡住可用功能。

## 验证

```bash
# 单测 + 回环集成（迷你 RTMP 服务器 → 内置客户端 → FLV tag）
cargo test -p desktop48-core rtmp
# 录制任务与文件管理
cargo test -p desktop48-core recording_tasks
# media 侧：内置拉流出流；连不上时首帧门控返回 502 / 超时 504
cargo test -p desktop48-core media
```

实测（3 秒 / 209 个音视频 tag / 320x240 H.264 Main + AAC 44.1k）：

- 逐 tag 比对：类型、时间戳、负载**全部相同**（音频比视频超前一帧时按规则夹住）；
- 产物 `ffmpeg -f null -` 解码无错误，`duration=3.075`；
- 视频 / 音频 `framemd5` 汇总与源文件完全相同。

## 后续

- 项目已不再包含任何 FFmpeg 依赖：播放 / 录制 / 下载都走内置实现；
- `rtmps://` 若出现，用 `tokio-rustls` 套在同一条连接上，其余状态机不变；
- 录制若能拿到 `onMetaData`（AMF0）可以选择写进文件头，播放器就不必靠猜时长。
