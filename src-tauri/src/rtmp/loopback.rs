//! 单测用的迷你 RTMP 服务器：把给定的 tag 按播放请求推给客户端。
//!
//! 只放在 `cfg(test)` 里：生产不需要服务端，实现尽量短，能完成
//! 握手 / connect / play 并推 media 消息即可。

use std::time::Duration;

use bytes::Bytes;
use rml_rtmp::handshake::{Handshake, HandshakeProcessResult, PeerType};
use rml_rtmp::sessions::{
    ServerSession, ServerSessionConfig, ServerSessionEvent, ServerSessionResult,
};
use rml_rtmp::time::RtmpTimestamp;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};

/// FLV tag 类型（8 = audio / 9 = video）与时间戳、负载
pub type Tag = (u8, u32, Vec<u8>);

/// 起一个只服务一次连接的 RTMP 服务器，返回端口。推完 tag 后关闭连接。
pub async fn spawn(tags: Vec<Tag>) -> u16 {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    tokio::spawn(serve_once(listener, tags));
    port
}

/// 把 FLV 字节拆成 (tag 类型, 时间戳, 负载)
pub fn parse(stream: &[u8]) -> Vec<Tag> {
    let mut out = Vec::new();
    let mut index = crate::rtmp::flv::HEADER_LEN;
    while index + 11 <= stream.len() {
        let kind = stream[index];
        let size = ((stream[index + 1] as usize) << 16)
            | ((stream[index + 2] as usize) << 8)
            | stream[index + 3] as usize;
        let stamp = ((stream[index + 4] as u32) << 16)
            | ((stream[index + 5] as u32) << 8)
            | stream[index + 6] as u32
            | ((stream[index + 7] as u32) << 24);
        if index + 11 + size + 4 > stream.len() {
            break;
        }
        out.push((kind, stamp, stream[index + 11..index + 11 + size].to_vec()));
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
        assert!(count > 0, "客户端提前断开");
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
                    for (kind, stamp, body) in &tags {
                        let timestamp = RtmpTimestamp::new(*stamp);
                        let packet = match kind {
                            9 => session.send_video_data(
                                stream_id,
                                Bytes::from(body.clone()),
                                timestamp,
                                false,
                            ),
                            8 => session.send_audio_data(
                                stream_id,
                                Bytes::from(body.clone()),
                                timestamp,
                                false,
                            ),
                            _ => continue,
                        };
                        let packet = packet.unwrap();
                        socket.write_all(&packet.bytes).await.unwrap();
                    }
                    // 真实服务器推完数据不会立刻断开：留一点时间让客户端读完再收尾
                    tokio::time::sleep(Duration::from_millis(100)).await;
                    socket.shutdown().await.unwrap();
                    return;
                }
                _ => {}
            }
        }
    }
}
