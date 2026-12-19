# 直播：内置 RTMP 拉流（播放 / 录制）

直播（`rtmp://`）不再 spawn 外部 ffmpeg：`src-tauri/src/rtmp/` 用 `rml_rtmp` 完成
TCP 握手 → `connect` / `createStream` / `play` → 把 audio/video 消息**原样**补上 FLV tag 头
写进本地 axum 的 chunked 响应，交给页面里的 mpegts.js。

因为不做解码/编码，画质与 CPU 开销和 `ffmpeg -c copy -f flv pipe:1` 等价；一条直播流
从 1 个进程（起进程本身在 macOS 上有几十毫秒）变成一个异步任务。

同一条链路还支撑**录制**：`recordTask` 把同样这串 FLV 字节写进文件即可
（`ffmpeg -c copy -f flv out.flv` 的等价物），不再需要 FFmpeg。

## 能力边界

支持：明文 `rtmp://`、单路音视频（H.264 + AAC，`-c copy` 能转的都能播）、
时间戳 32 位回绕、上游推流中断（结束响应，播放器自行重连）、`stopLiveStream` 立即中止。

明确不支持：`rtmps://`（需要 TLS，`rtmp::parse` 直接报错并提示「暂不支持 rtmps 加密直播流」）、
AMF0 `onMetaData`（不解也不转发；mpegts.js 只用时间戳和 tag 类型）。

不做的事：不缓存 AVC sequence header 做「中途加入重放」。播放器总是在流开始处接入，
AVC 的 sequence header 必然先到；AAC 的缺失头由 `aac.rs` 在首个裸帧前补上（见下节）。
真要支持中途加入，应在 `media.rs` 侧补，而不是塞进协议层。

## 48 / Zego 推流的 AAC 缺 AudioSpecificConfig

48 官方 RTMP（Zego 推流）的 audio 消息有时直接就是 `af 01 …` 的裸 AAC 帧，整条流
**没有任何 AAC sequence header**；旧 FFmpeg `-c:a copy` 转流时则只会写出空头
`af 00`。mpegts.js 靠 `af 00 <AudioSpecificConfig>` 建音频轨：收不到合法 ASC 时
`audioCodec` 是 undefined、永不派发音轨元数据，媒体信息不完整 → 连首段都出不来；
收到空头还会报 `Flv: Invalid AAC packet, missing AACPacketType or/and Data!`。

这类流是标准的 AAC-LC。FLV audio tag 头的 legacy 位（`af`：44 kHz / stereo）与
首个裸帧的 CPE 语法元素一致，所以 `rtmp/aac.rs` 在首个裸帧前补一条
`af 00 12 10`（2 字节 ASC：AAC-LC / 44.1 kHz / stereo）的 sequence header，并丢掉
空头 / 非法头；**音频负载逐字节不变，不重编码**，不需要 FFmpeg。
上游若本来就给了合法 ASC 则原样放行；补过头之后再来合法头也照传，mpegts.js 会自行
比较 config 并忽略或重建初始化分段。播放与录制共用 `client::play` 的这条链路，
录出来的 FLV 也会带上补好的头。

## 模块

| 文件 | 职责 |
| --- | --- |
| `rtmp/mod.rs` | `is_rtmp_url`、对外导出；单测含两个回环集成用例（拉流 / 取消） |
| `rtmp/url.rs` | `Target { host, port, app, stream_key, tc_url }` 与 `parse`（拒绝 rtmps、userinfo、缺段） |
| `rtmp/client.rs` | 握手、会话状态机、`play(target, idle, cancel, tx)`；上游断开/取消都返回 `Ok` |
| `rtmp/flv.rs` | FLV 流头与 tag 头（11 字节 + PreviousTagSize），时间戳搬到 0 起且不倒退 |
| `rtmp/aac.rs` | 缺 AudioSpecificConfig 的 AAC 流修复：首个裸帧前补 ASC、丢弃空头 / 坏头 |
| `rtmp/loopback.rs` | 仅 `cfg(test)`：用 `rml_rtmp::ServerSession` 起迷你 RTMP 服务器供回环测试 |

时间轴规则只有四条：第一个 tag 的时间戳当原点减掉；`wrapping_sub` 算出超过半量程
（`u32::MAX/2`）的差值一定是「倒退」（音视频起点不齐的典型情形：首条音频 5000、首条视频
4990），按上一条的时间戳处理，否则写进文件就是 49.7 天的时间轴；其余回退夹住
（`max(last)`）而不是倒退（倒退会让 mpegts.js 判定时间轴异常）；真正的长时间停顿保留真实间隔。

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
- 前端：`use-live-guard` 已删除，`float-players.ts` 开播不再做 FFmpeg 门禁——
  直播播放不再需要它，提前拦反而挡住了可用功能。

## 验证

```bash
# 单测 + 回环集成（迷你 RTMP 服务器 → 内置客户端 → FLV tag）
cargo test --manifest-path src-tauri/Cargo.toml --lib rtmp
# 录制：回环推流 → FLV 落盘 → 逐 tag 比对
cargo test --manifest-path src-tauri/Cargo.toml --lib tasks::tests::records_rtmp
# media 侧：内置拉流出流；连不上时首帧门控返回 502 / 超时 504
cargo test --manifest-path src-tauri/Cargo.toml --lib media

# 真实素材对拍：把 FLV 文件的 tag 通过 RTMP 推给内置客户端，逐 tag 比对
ffmpeg -f lavfi -i testsrc2=size=320x240:rate=25 \
       -f lavfi -i sine=frequency=440:sample_rate=44100 -t 3 \
       -c:v libx264 -pix_fmt yuv420p -g 25 -c:a aac -b:a 64k -f flv /tmp/probe.flv
D48_FLV=/tmp/probe.flv cargo test --manifest-path src-tauri/Cargo.toml --test rtmp_real -- --ignored --nocapture
```

实测（3 秒 / 209 个音视频 tag / 320x240 H.264 Main + AAC 44.1k）：

- 逐 tag 比对：类型、时间戳、负载**全部相同**（音频比视频超前一帧时按规则夹住）；
- 产物 `ffmpeg -f null -` 解码无错误，`duration=3.075`；
- 视频 / 音频 `framemd5` 汇总与源文件完全相同。

## 后续

- 项目已不再包含任何 FFmpeg 依赖：播放 / 录制 / 下载都走内置实现；
- `rtmps://` 若出现，用 `tokio-rustls` 套在同一条连接上，其余状态机不变；
- 录制若能拿到 `onMetaData`（AMF0）可以选择写进文件头，播放器就不必靠猜时长。
