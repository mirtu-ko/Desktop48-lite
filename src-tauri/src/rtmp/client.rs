//! 内置 RTMP 拉流：TCP + 握手 + `connect` / `createStream` / `play`。
//!
//! 只做「只看不推」：拿到服务器的 audio/video 消息（消息体就是 FLV tag body）后
//! 交给 [`flv::Muxer`] 拼成一条 FLV 流。时间戳重排、A/V 交织都由 FLV 的 tag 顺序天然保证，
//! 不需要解码或转码——和 ffmpeg 的 `-c copy -f flv` 是同一件事。

use std::time::Duration;

use bytes::Bytes;
use rml_rtmp::handshake::{Handshake, HandshakeProcessResult, PeerType};
use rml_rtmp::sessions::{
    ClientSession, ClientSessionConfig, ClientSessionEvent, ClientSessionResult,
};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;
use tokio::sync::{mpsc, watch};

use super::aac::AacHeaderRepair;
use super::flv::{self, Muxer};
use super::url::Target;

/// 建连上限：RTMP 是长连接，建连就卡住说明网络或服务端有问题
pub const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
/// 握手上限（等服务器的 S0+S1+S2）
pub const HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(10);
/// 单次读缓冲：RTMP chunk 上限 16KB，批量读减少系统调用
const READ_BUFFER: usize = 64 * 1024;
/// 单次写上限：播放器暂停（不再读管道）时写会永久挂住，
/// 挂住期间 `media.rs` 的会话槽位不会释放，攒够 MAX_STREAMS_PER_SESSION 就是 429
const WRITE_TIMEOUT: Duration = Duration::from_secs(10);

/// 一块 FLV 字节 + 它在流里的位置。
///
/// 播放只关心字节；录制还要拿 `elapsed_ms` 报进度，所以两者绑在一起走同一条通道，
/// 免得为了「顺便报进度」再开一路旁路。
pub struct Chunk {
    pub bytes: Bytes,
    pub elapsed_ms: u32,
}

/// 拉一路 RTMP 直播，把 FLV 字节块推进 `tx`。
///
/// * `idle`：读超时，超过这么久没有字节就结束（由调用方决定是结束响应还是重连）
/// * `cancel`：会话被 stop / 播放器提前断开时置位
/// * 返回 `Ok` 表示「正常结束」（上游收尾、被取消、播放器走了），`Err` 带失败原因
pub async fn play(
    target: &Target,
    idle: Duration,
    mut cancel: watch::Receiver<bool>,
    tx: mpsc::Sender<Result<Chunk, std::io::Error>>,
) -> Result<(), String> {
    if *cancel.borrow() {
        return Ok(());
    }
    let mut stream = tokio::select! {
        biased;
        changed = cancel.changed() => {
            if changed.is_err() || *cancel.borrow() {
                return Ok(());
            }
            connect(target).await?
        }
        res = connect(target) => res?,
    };
    let remaining = tokio::select! {
        biased;
        changed = cancel.changed() => {
            if changed.is_err() || *cancel.borrow() {
                return Ok(());
            }
            handshake(&mut stream).await?
        }
        res = handshake(&mut stream) => res?,
    };

    let (mut state, mut outbound) = State::new(target)?;
    state.connect(target, &mut outbound)?;
    if !write_packets(&mut stream, &mut outbound, &mut cancel).await? {
        return Ok(());
    }

    let mut flv_buf = Vec::with_capacity(READ_BUFFER);
    if !remaining.is_empty() {
        state.handle(&remaining, &mut flv_buf, &mut outbound)?;
        if !write_packets(&mut stream, &mut outbound, &mut cancel).await? {
            return Ok(());
        }
        if !push_chunk(&tx, &mut flv_buf, state.muxer.elapsed_ms(), &mut cancel).await {
            return Ok(());
        }
    }

    let mut buf = vec![0u8; READ_BUFFER];
    loop {
        if *cancel.borrow() {
            return Ok(());
        }
        let read = tokio::select! {
            biased;
            changed = cancel.changed() => {
                if changed.is_err() || *cancel.borrow() {
                    return Ok(());
                }
                continue;
            }
            read = tokio::time::timeout(idle, stream.read(&mut buf)) => read,
        };
        let read = read.map_err(|_| format!("RTMP 上游超过 {}ms 没有数据", idle.as_millis()))?;
        let count = match read {
            Ok(0) => {
                if state.muxer.tags() == 0 {
                    eprintln!(
                        "[rtmp] {} 首帧前收到 EOF (play_requested={})",
                        target.authority(),
                        state.play_requested
                    );
                }
                // 服务器关掉连接：正常情况下播放器会自动重连
                return Ok(());
            }
            Ok(count) => count,
            // 上游被 RST 掐断也是「流结束」，不必报错让上层重试
            Err(err) if err.kind() == std::io::ErrorKind::ConnectionReset => {
                if state.muxer.tags() == 0 {
                    eprintln!(
                        "[rtmp] {} 首帧前连接被重置 (play_requested={})",
                        target.authority(),
                        state.play_requested
                    );
                }
                return Ok(());
            }
            Err(err) => return Err(format!("读取 RTMP 数据失败: {err}")),
        };

        state.handle(&buf[..count], &mut flv_buf, &mut outbound)?;
        // 这时的出站包只有 ack / 心跳。写不出去说明上游已经断开（EPIPE），
        // 等同于读完流的收尾，交给播放器重连，不当成失败。
        // 取消也要能打断写入，否则播放器走了还会继续推数据
        match write_packets(&mut stream, &mut outbound, &mut cancel).await {
            Ok(true) => {}
            Ok(false) | Err(_) => return Ok(()),
        }
        if !push_chunk(&tx, &mut flv_buf, state.muxer.elapsed_ms(), &mut cancel).await {
            return Ok(());
        }
    }
}

async fn connect(target: &Target) -> Result<TcpStream, String> {
    let authority = target.authority();
    let stream = tokio::time::timeout(
        CONNECT_TIMEOUT,
        TcpStream::connect((target.host.as_str(), target.port)),
    )
    .await
    .map_err(|_| format!("连接 RTMP 服务器超时: {authority}"))?
    .map_err(|err| format!("连接 RTMP 服务器失败 ({authority}): {err}"))?;
    // 直播是低延迟场景，Nagle 会把小包攒成 40ms 的延迟
    let _ = stream.set_nodelay(true);
    Ok(stream)
}

/// 完成握手，返回紧跟在握手后面的剩余字节（可能已经有服务器主动发的消息）
async fn handshake(stream: &mut TcpStream) -> Result<Vec<u8>, String> {
    let mut handshake = Handshake::new(PeerType::Client);
    let outbound = handshake
        .generate_outbound_p0_and_p1()
        .map_err(|err| format!("RTMP 握手初始化失败: {err}"))?;
    stream
        .write_all(&outbound)
        .await
        .map_err(|err| format!("RTMP 握手写入失败: {err}"))?;

    let mut buf = vec![0u8; 4096];
    loop {
        let count = tokio::time::timeout(HANDSHAKE_TIMEOUT, stream.read(&mut buf))
            .await
            .map_err(|_| "RTMP 握手超时".to_string())?
            .map_err(|err| format!("RTMP 握手读取失败: {err}"))?;
        if count == 0 {
            return Err("RTMP 服务器在握手阶段断开".to_string());
        }
        match handshake
            .process_bytes(&buf[..count])
            .map_err(|err| format!("RTMP 握手失败: {err}"))?
        {
            HandshakeProcessResult::InProgress { response_bytes } => {
                stream
                    .write_all(&response_bytes)
                    .await
                    .map_err(|err| format!("RTMP 握手写入失败: {err}"))?;
            }
            HandshakeProcessResult::Completed {
                response_bytes,
                remaining_bytes,
            } => {
                stream
                    .write_all(&response_bytes)
                    .await
                    .map_err(|err| format!("RTMP 握手写入失败: {err}"))?;
                return Ok(remaining_bytes);
            }
        }
    }
}

/// 写出队列；返回 false 表示期间被取消（调用方直接收尾）。
///
/// **队列必须边写边清空**：`outbound` 在整条连接里复用，`state.handle` 会把新的
/// play / ACK 包追到同一份缓冲里。残留的 `connect` 会被重发给服务端，真实 RTMP 服务器
/// 收到重复 `connect` 会直接断开（表现为「未产出首帧即结束」）。
/// `drain(..)` 的 Drop 会清掉没来得及发出去的部分，所以提前 return 也不会留下残包。
async fn write_packets(
    stream: &mut TcpStream,
    packets: &mut Vec<Vec<u8>>,
    cancel: &mut watch::Receiver<bool>,
) -> Result<bool, String> {
    for packet in packets.drain(..) {
        let sent = tokio::select! {
            biased;
            changed = cancel.changed() => {
                let _ = changed;
                return Ok(false);
            }
            sent = tokio::time::timeout(WRITE_TIMEOUT, stream.write_all(&packet)) => sent,
        };
        match sent {
            Err(_) => return Err("RTMP 请求写入超时".to_string()),
            Ok(Err(err)) => return Err(format!("RTMP 请求写入失败: {err}")),
            Ok(Ok(())) => {}
        }
    }
    Ok(true)
}

/// 把攒好的 FLV 字节推给消费者；返回 false 表示播放器走了 / 录制已停止
async fn push_chunk(
    tx: &mpsc::Sender<Result<Chunk, std::io::Error>>,
    buf: &mut Vec<u8>,
    elapsed_ms: u32,
    cancel: &mut watch::Receiver<bool>,
) -> bool {
    if buf.is_empty() {
        return true;
    }
    let chunk = Chunk {
        bytes: Bytes::from(std::mem::take(buf)),
        elapsed_ms,
    };
    // 通道满（播放器暂停/录制写盘卡住）时不能永久 await，否则取消请求进不来
    tokio::select! {
        biased;
        changed = cancel.changed() => {
            let _ = changed;
            false
        }
        sent = tx.send(Ok(chunk)) => sent.is_ok(),
    }
}

/// 客户端的协议状态机：会话、FLV 封装、play 请求是否已发出
struct State {
    session: ClientSession,
    muxer: Muxer,
    aac: AacHeaderRepair,
    stream_key: String,
    play_requested: bool,
}

impl State {
    fn new(target: &Target) -> Result<(Self, Vec<Vec<u8>>), String> {
        let mut config = ClientSessionConfig::new();
        // 有些服务端要靠 tcUrl 推断应用，缺了会直接拒连
        config.tc_url = Some(target.tc_url.clone());
        let (session, initial) =
            ClientSession::new(config).map_err(|err| format!("RTMP 会话初始化失败: {err}"))?;
        let mut state = Self {
            session,
            muxer: Muxer::new(),
            aac: AacHeaderRepair::new(),
            stream_key: target.stream_key.clone(),
            play_requested: false,
        };
        let mut outbound = Vec::new();
        for result in initial {
            state.apply(result, &mut Vec::new(), &mut outbound)?;
        }
        Ok((state, outbound))
    }

    fn connect(&mut self, target: &Target, outbound: &mut Vec<Vec<u8>>) -> Result<(), String> {
        let result = self
            .session
            .request_connection(target.app.clone())
            .map_err(|err| format!("RTMP connect 请求失败: {err}"))?;
        self.apply(result, &mut Vec::new(), outbound)?;
        Ok(())
    }

    fn handle(
        &mut self,
        bytes: &[u8],
        flv: &mut Vec<u8>,
        outbound: &mut Vec<Vec<u8>>,
    ) -> Result<(), String> {
        let results = self
            .session
            .handle_input(bytes)
            .map_err(|err| format!("RTMP 数据解析失败: {err}"))?;
        for result in results {
            self.apply(result, flv, outbound)?;
        }
        Ok(())
    }

    fn apply(
        &mut self,
        result: ClientSessionResult,
        flv: &mut Vec<u8>,
        outbound: &mut Vec<Vec<u8>>,
    ) -> Result<(), String> {
        match result {
            ClientSessionResult::OutboundResponse(packet) => outbound.push(packet.bytes),
            ClientSessionResult::RaisedEvent(event) => match event {
                ClientSessionEvent::ConnectionRequestAccepted => {
                    if !self.play_requested {
                        self.play_requested = true;
                        let key = self.stream_key.clone();
                        let play = self
                            .session
                            .request_playback(key)
                            .map_err(|err| format!("RTMP play 请求失败: {err}"))?;
                        self.apply(play, flv, outbound)?;
                    }
                }
                // play 被接受后服务器直接开始推音视频，没有别的动作要做
                ClientSessionEvent::PlaybackRequestAccepted => {}
                ClientSessionEvent::ConnectionRequestRejected { description } => {
                    return Err(format!("RTMP 服务器拒绝连接: {description}"));
                }
                ClientSessionEvent::VideoDataReceived { timestamp, data } => {
                    self.muxer
                        .push(flv::TAG_TYPE_VIDEO, timestamp.value, &data, flv);
                }
                ClientSessionEvent::AudioDataReceived { timestamp, data } => {
                    // Zego 推流没有 AAC sequence header；交给修复器在首个裸帧前
                    // 补一个 AudioSpecificConfig，否则 mpegts.js 建不出音轨。
                    // 录制与播放共用这条链路，FLV 文件也会带上补好的头。
                    self.aac.push(&mut self.muxer, timestamp.value, &data, flv);
                }
                // 播放失败时服务端只用 onStatus 报错，没有专门事件
                ClientSessionEvent::UnhandleableOnStatusCode { code }
                    if code.contains("Failed")
                        || code.contains("NotFound")
                        || code.contains("Bad") =>
                {
                    return Err(format!("RTMP 服务器拒绝播放: {code}"));
                }
                _ => {}
            },
            // 服务器发了我们看不懂的消息（例如自定义命令）：忽略，不影响音视频
            ClientSessionResult::UnhandleableMessageReceived(_) => {}
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn push_chunk_returns_when_cancelled_even_if_channel_is_full() {
        let (tx, mut rx) = mpsc::channel::<Result<Chunk, std::io::Error>>(1);
        // 塞满通道：不取消的话 push_chunk 会永久 await
        tx.send(Ok(Chunk {
            bytes: Bytes::from_static(b"first"),
            elapsed_ms: 0,
        }))
        .await
        .unwrap();

        let (cancel_tx, mut cancel) = watch::channel(false);
        let mut buf = vec![1u8, 2, 3];
        tokio::spawn(async move {
            let _ = cancel_tx.send(true);
        });

        async fn push_once(
            tx: &mpsc::Sender<Result<Chunk, std::io::Error>>,
            buf: &mut Vec<u8>,
            cancel: &mut watch::Receiver<bool>,
        ) -> (bool, bool) {
            let kept = push_chunk(tx, buf, 10, cancel).await;
            (kept, buf.is_empty())
        }

        let (kept, drained) = tokio::time::timeout(
            Duration::from_secs(2),
            push_once(&tx, &mut buf, &mut cancel),
        )
        .await
        .expect("通道满 + 已取消时必须立刻返回");
        assert!(!kept);
        assert!(drained, "取出的数据不该还留在缓冲区里");
        let _ = rx.recv().await;
    }

    /// `outbound` 是复用的：写完必须清空，否则下一次 `state.handle` 追包时会把
    /// `connect` 重发一遍，真实服务端会直接断开（「未产出首帧即结束」的根因）
    #[tokio::test]
    async fn write_packets_drains_the_reused_buffer() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let accept = tokio::spawn(async move { listener.accept().await.unwrap() });
        let mut stream = tokio::net::TcpStream::connect(addr).await.unwrap();
        let (peer, _) = accept.await.unwrap();
        let (_cancel_tx, mut cancel) = watch::channel(false);

        let mut packets = vec![b"connect".to_vec(), b"play".to_vec()];
        assert!(
            write_packets(&mut stream, &mut packets, &mut cancel)
                .await
                .unwrap()
        );
        assert!(packets.is_empty(), "发出去的命令不能留在复用缓冲里");

        // 第二次只追加一个新包：对端应当只再收到这一个
        packets.push(b"ack".to_vec());
        assert!(
            write_packets(&mut stream, &mut packets, &mut cancel)
                .await
                .unwrap()
        );
        assert!(packets.is_empty());

        let mut peer = peer;
        let mut received = vec![0u8; 64];
        let mut total = Vec::new();
        while let Ok(n) =
            tokio::time::timeout(Duration::from_millis(200), peer.read(&mut received)).await
        {
            let n = n.expect("读超时");
            if n == 0 {
                break;
            }
            total.extend_from_slice(&received[..n]);
        }
        assert_eq!(total, b"connectplayack", "不能重发旧命令");
    }

    #[tokio::test]
    async fn write_packets_stops_when_cancelled() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let accept = tokio::spawn(async move { listener.accept().await });
        let mut stream = tokio::net::TcpStream::connect(addr).await.unwrap();
        // 对端只建连、从不读：写满内核缓冲后 write_all 就会挂住
        let _peer = accept.await.unwrap().unwrap();

        async fn write_once(
            stream: &mut TcpStream,
            packets: &mut Vec<Vec<u8>>,
            cancel: &mut watch::Receiver<bool>,
        ) -> (bool, usize) {
            let done = write_packets(stream, packets, cancel)
                .await
                .unwrap_or(false);
            (done, packets.len())
        }

        let (cancel_tx, mut cancel) = watch::channel(false);
        let mut packets = vec![vec![0u8; 4 * 1024 * 1024]; 4];
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(50)).await;
            let _ = cancel_tx.send(true);
        });
        let (done, remaining) = tokio::time::timeout(
            Duration::from_secs(5),
            write_once(&mut stream, &mut packets, &mut cancel),
        )
        .await
        .expect("取消必须能打断写阻塞");
        assert!(!done, "取消不算错误");
        // 提前 return 时 Drain 的 Drop 会清掉没发出去的部分，缓冲不能残留
        assert_eq!(remaining, 0);
    }
}
