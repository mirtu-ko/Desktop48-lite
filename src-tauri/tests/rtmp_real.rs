//! 临时对拍：把真实 FLV 文件的 tag 通过 rml_rtmp 服务器推给内置客户端，
//! 校验「补 tag 头」的结果与源文件逐 tag 一致（时间戳整体平移归零）。
//! 素材用本机 ffmpeg 生成：
//! `ffmpeg -f lavfi -i testsrc2=size=320x240:rate=25 -f lavfi -i sine=frequency=440:sample_rate=44100 -t 3 -c:v libx264 -pix_fmt yuv420p -g 25 -c:a aac -f flv /tmp/probe.flv`
//! 跑：`D48_FLV=/tmp/probe.flv cargo test --test rtmp_real -- --ignored --nocapture`

use std::time::Duration;

use bytes::Bytes;
use desktop48_lite_lib::rtmp::{Target, client};
use rml_rtmp::handshake::{Handshake, HandshakeProcessResult, PeerType};
use rml_rtmp::sessions::{
    ServerSession, ServerSessionConfig, ServerSessionEvent, ServerSessionResult,
};
use rml_rtmp::time::RtmpTimestamp;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{mpsc, watch};

type Tag = (u8, u32, Vec<u8>);

fn parse_flv(data: &[u8]) -> Vec<Tag> {
    let mut out = Vec::new();
    let mut index = 13;
    while index + 11 <= data.len() {
        let kind = data[index];
        let size = ((data[index + 1] as usize) << 16)
            | ((data[index + 2] as usize) << 8)
            | data[index + 3] as usize;
        let stamp = ((data[index + 4] as u32) << 16)
            | ((data[index + 5] as u32) << 8)
            | data[index + 6] as u32
            | ((data[index + 7] as u32) << 24);
        out.push((kind, stamp, data[index + 11..index + 11 + size].to_vec()));
        index += 11 + size + 4;
    }
    out
}

async fn write_packets(socket: &mut TcpStream, results: Vec<ServerSessionResult>) {
    for result in results {
        if let ServerSessionResult::OutboundResponse(packet) = result {
            socket.write_all(&packet.bytes).await.unwrap();
        }
    }
}

async fn serve_once(listener: TcpListener, tags: Vec<Tag>) {
    let (mut socket, _) = listener.accept().await.unwrap();
    let mut handshake = Handshake::new(PeerType::Server);
    let mut buf = vec![0u8; 8192];
    let mut session: Option<ServerSession> = None;

    loop {
        let count = socket.read(&mut buf).await.unwrap();
        assert!(count > 0);
        let mut chunk = buf[..count].to_vec();

        if session.is_none() {
            match handshake.process_bytes(&chunk).unwrap() {
                HandshakeProcessResult::InProgress { response_bytes } => {
                    socket.write_all(&response_bytes).await.unwrap();
                    continue;
                }
                HandshakeProcessResult::Completed {
                    response_bytes,
                    remaining_bytes,
                } => {
                    socket.write_all(&response_bytes).await.unwrap();
                    let (new_session, results) =
                        ServerSession::new(ServerSessionConfig::new()).unwrap();
                    write_packets(&mut socket, results).await;
                    session = Some(new_session);
                    chunk = remaining_bytes;
                    if chunk.is_empty() {
                        continue;
                    }
                }
            }
        }

        let session = session.as_mut().unwrap();
        let results = session.handle_input(&chunk).unwrap();
        let events: Vec<ServerSessionEvent> = results
            .iter()
            .filter_map(|result| match result {
                ServerSessionResult::RaisedEvent(event) => Some(event.clone()),
                _ => None,
            })
            .collect();
        for result in results {
            if let ServerSessionResult::OutboundResponse(packet) = result {
                socket.write_all(&packet.bytes).await.unwrap();
            }
        }

        for event in events {
            match event {
                ServerSessionEvent::ConnectionRequested { request_id, .. } => {
                    let results = session.accept_request(request_id).unwrap();
                    write_packets(&mut socket, results).await;
                }
                ServerSessionEvent::PlayStreamRequested {
                    request_id,
                    stream_id,
                    ..
                } => {
                    let results = session.accept_request(request_id).unwrap();
                    write_packets(&mut socket, results).await;
                    // 服务端时钟与文件时间轴无关：整体加 5 秒，验证客户端会重排到 0
                    for (kind, stamp, body) in &tags {
                        let timestamp = RtmpTimestamp::new(stamp + 5000);
                        let packet = if *kind == 9 {
                            session.send_video_data(
                                stream_id,
                                Bytes::from(body.clone()),
                                timestamp,
                                false,
                            )
                        } else if *kind == 8 {
                            session.send_audio_data(
                                stream_id,
                                Bytes::from(body.clone()),
                                timestamp,
                                false,
                            )
                        } else {
                            continue;
                        };
                        let packet = packet.unwrap();
                        socket.write_all(&packet.bytes).await.unwrap();
                    }
                    tokio::time::sleep(Duration::from_millis(200)).await;
                    socket.shutdown().await.unwrap();
                    return;
                }
                _ => {}
            }
        }
    }
}

#[tokio::test]
#[ignore = "需要本机 FLV 素材（D48_FLV=/path/to/file.flv）"]
async fn real_flv_tags_survive_the_round_trip() {
    let path = std::env::var("D48_FLV").expect("需要 D48_FLV=/path/to/file.flv");
    let source = std::fs::read(&path).unwrap();
    // 只对比音视频 tag：onMetaData（类型 18）走 AMF0 消息，客户端不解也不转发
    let source_tags: Vec<Tag> = parse_flv(&source)
        .into_iter()
        .filter(|tag| tag.0 == 8 || tag.0 == 9)
        .collect();
    assert!(source_tags.len() > 10, "素材太小，没有意义");
    let (videos, audios) =
        source_tags.iter().fold(
            (0, 0),
            |(v, a), tag| {
                if tag.0 == 9 { (v + 1, a) } else { (v, a + 1) }
            },
        );
    println!(
        "源文件: {} 个 tag（视频 {videos} / 音频 {audios}）",
        source_tags.len()
    );

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let tags = source_tags.clone();
    let server = tokio::spawn(serve_once(listener, tags));

    let (tx, mut rx) = mpsc::channel(64);
    let (_cancel_tx, cancel_rx) = watch::channel(false);
    let target = Target {
        host: "127.0.0.1".to_string(),
        port,
        app: "live".to_string(),
        stream_key: "probe".to_string(),
        tc_url: format!("rtmp://127.0.0.1:{port}/live"),
    };
    client::play(&target, Duration::from_secs(5), cancel_rx, tx)
        .await
        .expect("拉流失败");
    server.await.unwrap();

    let mut stream = Vec::new();
    while let Some(chunk) = rx.recv().await {
        stream.extend_from_slice(&chunk.unwrap().bytes);
    }
    let out = std::env::temp_dir().join("d48-rtmp-roundtrip.flv");
    std::fs::write(&out, &stream).unwrap();
    println!("产物: {}", out.display());
    let got = parse_flv(&stream);
    println!("收到: {} 个 tag", got.len());

    let origin = source_tags.first().map(|tag| tag.1).unwrap_or(0);
    // 客户端把时间轴搬到 0 起，并且绝不倒退（源文件尾部音频比视频超前一帧就会触发夹住）
    let mut last = 0;
    let expected: Vec<Tag> = source_tags
        .iter()
        .map(|(kind, stamp, body)| {
            last = (stamp - origin).max(last);
            (*kind, last, body.clone())
        })
        .collect();
    if got.len() != expected.len() {
        for (index, (left, right)) in got.iter().zip(expected.iter()).enumerate() {
            if left != right {
                println!(
                    "首个不一致 #{index}: 收到 {:?}/{} 字节, 期望 {:?}/{} 字节",
                    (left.0, left.1),
                    left.2.len(),
                    (right.0, right.1),
                    right.2.len()
                );
                break;
            }
        }
        println!(
            "源 tag 尾部: {:?}",
            expected
                .iter()
                .rev()
                .take(3)
                .map(|t| (t.0, t.1, t.2.len()))
                .collect::<Vec<_>>()
        );
        println!(
            "收 tag 尾部: {:?}",
            got.iter()
                .rev()
                .take(3)
                .map(|t| (t.0, t.1, t.2.len()))
                .collect::<Vec<_>>()
        );
    }
    assert_eq!(got.len(), expected.len(), "tag 数量不一致");
    for (index, (left, right)) in got.iter().zip(expected.iter()).enumerate() {
        assert_eq!(left.0, right.0, "第 {index} 个 tag 类型不一致");
        assert_eq!(left.1, right.1, "第 {index} 个 tag 时间戳不一致");
        assert_eq!(left.2, right.2, "第 {index} 个 tag 负载不一致");
    }
    println!("逐 tag 一致：类型 / 时间戳 / 负载全部相同");
}
