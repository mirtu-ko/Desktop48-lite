//! B 站直播弹幕（对照 Electron `main/bilibili/danmaku-*.ts` + `wbi.ts` + `buvid.ts`）。
//!
//! 链路：房间号 → `get_info` 拿真实房间号 → `nav` 拿 WBI 口令 → `getDanmuInfo`（带 `w_rid` 签名）
//! 拿弹幕服务器与 token → WSS `/sub` 鉴权 → 收 `op=5` 消息 → 拆包（可能的 brotli/deflate 压缩）
//! → 取 `DANMU_MSG` 的正文与用户名 → 攒批下发。
//!
//! 必须放 Rust：渲染层直接建 WS 会绕过出口白名单，而且没有 brotli 解不了 `protover=3`。
//! 失败一律静默降级——弹幕拿不到不能影响播放，除首次握手外不向渲染层抛错。
//!
//! 两个层次：`DanmakuSession` = 一个房间一条连接；`DanmakuSessions` = 「房间 → 会话 +
//! 订阅者（窗口 label）」的表。同一窗口重复 `start` 只登记一次，最后一个订阅者离开才关连接；
//! 窗口销毁由 `float_window` 的 `Destroyed` 调 `stop_window` 兜底（关窗不会触发渲染层退订）。

use std::collections::{BTreeMap, HashMap};
use std::sync::Arc;
use std::sync::atomic::{AtomicU32, AtomicU64, Ordering};
use std::time::Duration;

use futures_util::{SinkExt, StreamExt};
use serde::Serialize;
use serde_json::Value;
use tokio::sync::broadcast;
use tokio::sync::watch;
use tokio::task::JoinHandle;
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;

use crate::app_log::log_line;
use crate::bilibili_live::BilibiliLive;

const ROOM_INFO_URL: &str = "https://api.live.bilibili.com/room/v1/Room/get_info";
const WBI_NAV_URL: &str = "https://api.bilibili.com/x/web-interface/nav";
const DANMU_INFO_URL: &str = "https://api.live.bilibili.com/xlive/web-room/v1/index/getDanmuInfo";
const BUVID_SPI_URL: &str = "https://api.bilibili.com/x/frontend/finger/spi";

/// 与 B 站浏览器标识同源（弹幕握手与 room-info 打同一批接口，标识必须一致）
const USER_AGENT: &str = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) \
    AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const REFERER: &str = "https://live.bilibili.com/";

const API_TIMEOUT: Duration = Duration::from_secs(10);
const HEARTBEAT_INTERVAL: Duration = Duration::from_secs(30);
/// 攒批下发间隔：逐条 IPC 在热门房间会打爆渲染层
const BATCH_INTERVAL: Duration = Duration::from_millis(150);
/// 待发队列上限：渲染层异常慢时丢最旧的，弹幕过期即无意义
const MAX_PENDING: usize = 200;
/// 重连退避 1s → 2s … 上限 30s
const RECONNECT_BASE_MS: u64 = 1_000;
const RECONNECT_MAX_MS: u64 = 30_000;
/// 连续失败到这个次数就重新握手（token 与服务器列表可能已失效）
const REINIT_AFTER_ATTEMPTS: u32 = 5;

const PACKET_HEADER_SIZE: usize = 16;
const OP_HEARTBEAT: u32 = 2;
const OP_MESSAGE: u32 = 5;
const OP_AUTH: u32 = 7;
/// 鉴权回包：`{"code":0}` 才算这次连接真的可用（正文偶尔是空包）
const OP_AUTH_REPLY: u32 = 8;
/// 鉴权被服务端明确拒绝（token 失效）：先换 token 重来，连续失败再放弃。
const AUTH_FAILED: &str = "弹幕鉴权失败";
/// 会话内信号：Cookie 变更后旧连接必须立刻退出重握手
const AUTH_CHANGED: &str = "弹幕认证凭据已变更";
/// 服务端提示当前连接被当作匿名（登录态被降级）
const LOGIN_NOTICE: &str = "LOG_IN_NOTICE";
/// 连续鉴权失败上限：换过 token 仍被拒说明不是 token 的问题，再退避也没用。
const AUTH_FAIL_LIMIT: u32 = 3;
const HEARTBEAT_BODY: &str = "[object Object]";
/// 鉴权时请求的协议版本：3 = 正文为 brotli 压缩
const PROTOVER: u32 = 3;
const DEFLATE_PROTOVER: u16 = 2;
const BROTLI_PROTOVER: u16 = 3;

/// 单条弹幕（与 `common/live-danmaku.ts` 的 `LiveDanmaku` 同形）。
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LiveDanmaku {
    pub text: String,
    pub username: String,
    /// 发送者 uid；匿名连接或服务端掩码时缺省
    #[serde(skip_serializing_if = "Option::is_none")]
    pub user_id: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub emots: Option<BTreeMap<String, DanmakuEmote>>,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DanmakuEmote {
    pub url: String,
    pub width: u32,
    pub height: u32,
}

/// 批次（与 `IpcEventMap` 的 `danmakuBatch` 同形）。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DanmakuBatch {
    pub room_id: u64,
    pub items: Vec<LiveDanmaku>,
}

// ===== 二进制包协议（纯函数，便于单测） =====

/// 组装一个发往服务端的包（正文恒为未压缩的 JSON 文本）。
pub fn pack_packet(body: &str, op: u32) -> Vec<u8> {
    let payload = body.as_bytes();
    let mut out = Vec::with_capacity(PACKET_HEADER_SIZE + payload.len());
    out.extend_from_slice(&((PACKET_HEADER_SIZE + payload.len()) as u32).to_be_bytes());
    out.extend_from_slice(&(PACKET_HEADER_SIZE as u16).to_be_bytes());
    out.extend_from_slice(&1u16.to_be_bytes());
    out.extend_from_slice(&op.to_be_bytes());
    out.extend_from_slice(&1u32.to_be_bytes());
    out.extend_from_slice(payload);
    out
}

/// 鉴权包正文。匿名连接 `uid=0`；Cookie 认证连接 `uid` 必须是 getDanmuInfo 所用账号的 mid，
/// 否则会被服务端强制断开。`buvid` 必须非空，留空会被降级到稀疏通道。
pub fn build_auth_body(room_id: u64, token: &str, buvid: &str, uid: u64) -> String {
    serde_json::json!({
        "uid": uid,
        "roomid": room_id,
        "protover": PROTOVER,
        "buvid": buvid,
        "platform": "web",
        "type": 2,
        "key": token,
    })
    .to_string()
}

struct Packet {
    op: u32,
    body: Option<serde_json::Value>,
}

/// 拆出缓冲区里的全部包（含压缩包展开后的内层包）。
///
/// 一个 TCP 帧里可能拼着多个包，压缩包的正文里还嵌着一层包，故按包头长度循环 + 递归展开。
/// 长度字段不自洽（半包 / 脏数据）时立即停止：继续按错误偏移读会切出一串垃圾包。
pub fn unpack_packets(buffer: &[u8]) -> Vec<(u32, Option<serde_json::Value>)> {
    let mut out = Vec::new();
    append_packets(buffer, &mut out, 0);
    out.into_iter()
        .map(|packet| (packet.op, packet.body))
        .collect()
}

fn append_packets(buffer: &[u8], out: &mut Vec<Packet>, depth: usize) {
    // 递归深度上限：防止恶意/损坏数据构造出无限嵌套
    if depth > 4 {
        return;
    }
    let mut offset = 0usize;
    while offset + PACKET_HEADER_SIZE <= buffer.len() {
        let total = u32::from_be_bytes([
            buffer[offset],
            buffer[offset + 1],
            buffer[offset + 2],
            buffer[offset + 3],
        ]) as usize;
        let header_len = u16::from_be_bytes([buffer[offset + 4], buffer[offset + 5]]) as usize;
        let protover = u16::from_be_bytes([buffer[offset + 6], buffer[offset + 7]]);
        let op = u32::from_be_bytes([
            buffer[offset + 8],
            buffer[offset + 9],
            buffer[offset + 10],
            buffer[offset + 11],
        ]);
        if header_len < PACKET_HEADER_SIZE || total < header_len || offset + total > buffer.len() {
            return;
        }
        let body = &buffer[offset + header_len..offset + total];
        offset += total;

        if protover == DEFLATE_PROTOVER || protover == BROTLI_PROTOVER {
            if let Some(inflated) = inflate_body(body, protover) {
                append_packets(&inflated, out, depth + 1);
            }
            continue;
        }
        out.push(Packet {
            op,
            body: if op == OP_MESSAGE || op == OP_AUTH_REPLY {
                serde_json::from_slice(body).ok()
            } else {
                None
            },
        });
    }
}

/// 单帧解压上限（4 MiB）：防止异常或恶意压缩包导致内存暴涨。
const MAX_INFLATE_BYTES: u64 = 4 * 1024 * 1024;

fn inflate_body(body: &[u8], protover: u16) -> Option<Vec<u8>> {
    use std::io::Read as _;
    let mut out = Vec::new();
    let limit = MAX_INFLATE_BYTES + 1;
    if protover == BROTLI_PROTOVER {
        brotli::Decompressor::new(body, 4096)
            .take(limit)
            .read_to_end(&mut out)
            .ok()?;
    } else {
        flate2::read::ZlibDecoder::new(body)
            .take(limit)
            .read_to_end(&mut out)
            .ok()?;
    }
    if out.len() as u64 > MAX_INFLATE_BYTES {
        log_line(&format!(
            "[danmaku] 丢弃超过解压上限（{MAX_INFLATE_BYTES} 字节）的压缩帧"
        ));
        return None;
    }
    Some(out)
}

/// 从消息正文里取出弹幕。非 `DANMU_MSG` 一律丢弃：
/// 进场 / 人气 / 榜单格式各异，部分还是 base64 protobuf，没有通用文本可显示。
pub fn extract_danmaku(payload: &serde_json::Value) -> Vec<LiveDanmaku> {
    let items: Vec<&serde_json::Value> = match payload {
        serde_json::Value::Array(list) => list.iter().collect(),
        other => vec![other],
    };
    items.into_iter().filter_map(extract_one).collect()
}

fn extract_one(item: &serde_json::Value) -> Option<LiveDanmaku> {
    let cmd = item.get("cmd")?.as_str()?;
    // cmd 常带后缀（如 `DANMU_MSG:4:0:2:2:2:0`），比对冒号前的主指令名
    if cmd.split(':').next()? != "DANMU_MSG" {
        return None;
    }
    let info = item.get("info")?.as_array()?;
    let text = info.get(1)?.as_str()?.to_string();
    if text.is_empty() {
        return None;
    }
    // info[2] = [uid, 用户名, ...]；匿名连接 uid 常为 0，登录态才有真实用户 id
    let sender = info.get(2).and_then(|sender| sender.as_array());
    let username = sender
        .and_then(|sender| sender.get(1))
        .and_then(|name| name.as_str())
        .unwrap_or_default()
        .to_string();
    let user_id = sender
        .and_then(|sender| sender.first())
        .and_then(|uid| {
            uid.as_u64()
                .or_else(|| uid.as_f64().filter(|id| *id > 0.0).map(|id| id as u64))
        })
        .filter(|uid| *uid > 0);
    let emots = extract_emotes(info.first(), &text);
    Some(LiveDanmaku {
        text,
        username,
        user_id,
        emots,
    })
}

/// 取正文里各条消息的主指令名（诊断用）：弹幕数对不上网页时，靠它分清「没发」与「没认」。
pub fn list_commands(payload: &serde_json::Value) -> Vec<String> {
    let items: Vec<&serde_json::Value> = match payload {
        serde_json::Value::Array(list) => list.iter().collect(),
        other => vec![other],
    };
    items
        .into_iter()
        .filter_map(|item| {
            item.get("cmd")
                .and_then(|cmd| cmd.as_str())
                .filter(|cmd| !cmd.is_empty())
                .map(|cmd| cmd.split(':').next().unwrap_or(cmd).to_string())
        })
        .collect()
}

const EMOTE_FALLBACK_SIZE: u32 = 20;

/// 表情：普通表情在 `info[0][15].extra.emots`（键即占位符），
/// 粉丝装扮 / 大表情在 `info[0][13]`（单条，名字藏在 `emoticon_unique` 的方括号里）。
fn extract_emotes(
    meta: Option<&serde_json::Value>,
    content: &str,
) -> Option<BTreeMap<String, DanmakuEmote>> {
    let meta = meta?.as_array()?;
    let mut emots: BTreeMap<String, DanmakuEmote> = BTreeMap::new();

    if let Some(extra) = meta
        .get(15)
        .and_then(|slot| slot.get("extra"))
        .and_then(parse_json_object)
        && let Some(raw) = extra.get("emots").and_then(|value| value.as_object())
    {
        for (name, value) in raw {
            if let Some(emote) = to_emote(value)
                && !name.is_empty()
            {
                emots.insert(name.clone(), emote);
            }
        }
    }

    if let Some(bulge) = meta.get(13).and_then(parse_json_object)
        && let Some(emote) = to_emote(&serde_json::Value::Object(bulge.clone()))
    {
        let key = bulge
            .get("emoticon_unique")
            .and_then(|value| value.as_str())
            .and_then(|unique| {
                let start = unique.find('[')?;
                let end = unique[start..].find(']')? + start;
                Some(unique[start..=end].to_string())
            })
            .unwrap_or_else(|| content.to_string());
        if !key.is_empty() {
            emots.insert(key, emote);
        }
    }

    (!emots.is_empty()).then_some(emots)
}

/// 字段可能是对象，也可能是字符串化 JSON（B 站两种都下发过）。
fn parse_json_object(
    value: &serde_json::Value,
) -> Option<serde_json::Map<String, serde_json::Value>> {
    match value {
        serde_json::Value::String(text) => {
            let parsed: serde_json::Value = serde_json::from_str(text).ok()?;
            parsed.as_object().cloned()
        }
        serde_json::Value::Object(map) => Some(map.clone()),
        _ => None,
    }
}

fn to_emote(value: &serde_json::Value) -> Option<DanmakuEmote> {
    let url = value.get("url").and_then(|url| url.as_str())?;
    if url.is_empty() {
        return None;
    }
    // 协议下发的是 http，统一升级：渲染层在 file:// 下加载 http 图片会被混合内容拦
    let url = url.replacen("http://", "https://", 1);
    Some(DanmakuEmote {
        url,
        width: emote_size(value.get("width")),
        height: emote_size(value.get("height")),
    })
}

fn emote_size(value: Option<&serde_json::Value>) -> u32 {
    value
        .and_then(|value| value.as_u64())
        .filter(|size| *size > 0)
        .map(|size| size as u32)
        .unwrap_or(EMOTE_FALLBACK_SIZE)
}

// ===== WBI 签名 =====

/// wbi 口令重排表（B 站前端同一张表，非项目自有常量）
const MIXIN_KEY_TABLE: [usize; 32] = [
    46, 47, 18, 2, 53, 8, 23, 32, 15, 50, 10, 31, 58, 3, 45, 35, 27, 43, 5, 49, 33, 9, 42, 19, 29,
    28, 14, 39, 12, 38, 41, 13,
];

fn filename_key(url: &str) -> String {
    url.split('/')
        .next_back()
        .unwrap_or_default()
        .split('.')
        .next()
        .unwrap_or_default()
        .to_string()
}

/// 由 nav 接口的 `img_url` / `sub_url` 推出 32 位签名口令。
pub fn build_wbi_key(img_url: &str, sub_url: &str) -> String {
    let shuffled = format!("{}{}", filename_key(img_url), filename_key(sub_url));
    MIXIN_KEY_TABLE
        .iter()
        .map(|index| shuffled.chars().nth(*index).unwrap_or_default())
        .collect()
}

/// 生成带 `wts` 与 `w_rid` 的查询串（不含 `?`）。
/// 签名串是「键升序 urlencode + 口令」的 md5；值里 `!'()*` 已剔除故与 Python quote_plus 等价。
pub fn build_wbi_query(params: &[(&str, String)], wbi_key: &str, wts: u64) -> String {
    let mut pairs: Vec<(String, String)> = params
        .iter()
        .map(|(key, value)| {
            let cleaned: String = value
                .chars()
                .filter(|ch| !matches!(ch, '!' | '\'' | '(' | ')' | '*'))
                .collect();
            (key.to_string(), cleaned)
        })
        .collect();
    // wts 最后加：时戳必须由调用方给定，同名业务参数不得把它顶掉
    pairs.push(("wts".to_string(), wts.to_string()));
    // 键升序（B 站按字典序拼接）
    pairs.sort_by(|a, b| a.0.cmp(&b.0));

    let query = pairs
        .iter()
        .map(|(key, value)| {
            format!(
                "{}={}",
                urlencode(key),
                urlencode(value).replace("%20", "+")
            )
        })
        .collect::<Vec<_>>()
        .join("&");
    let digest = md5_hex(&format!("{query}{wbi_key}"));
    format!("{query}&w_rid={digest}")
}

fn urlencode(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    for byte in text.bytes() {
        let keep = byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.' | b'~');
        if keep {
            out.push(byte as char);
        } else {
            out.push_str(&format!("%{byte:02X}"));
        }
    }
    out
}

/// 极简 MD5（WBI 需要，且不想为一个 32 位摘要拉整条 crypto 依赖链）。
fn md5_hex(text: &str) -> String {
    let digest = md5_bytes(text.as_bytes());
    digest.iter().map(|byte| format!("{byte:02x}")).collect()
}

fn md5_bytes(input: &[u8]) -> [u8; 16] {
    const S: [u32; 64] = [
        7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 5, 9, 14, 20, 5, 9, 14, 20, 5,
        9, 14, 20, 5, 9, 14, 20, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 6, 10,
        15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21,
    ];
    const K: [u32; 64] = [
        0xd76aa478, 0xe8c7b756, 0x242070db, 0xc1bdceee, 0xf57c0faf, 0x4787c62a, 0xa8304613,
        0xfd469501, 0x698098d8, 0x8b44f7af, 0xffff5bb1, 0x895cd7be, 0x6b901122, 0xfd987193,
        0xa679438e, 0x49b40821, 0xf61e2562, 0xc040b340, 0x265e5a51, 0xe9b6c7aa, 0xd62f105d,
        0x02441453, 0xd8a1e681, 0xe7d3fbc8, 0x21e1cde6, 0xc33707d6, 0xf4d50d87, 0x455a14ed,
        0xa9e3e905, 0xfcefa3f8, 0x676f02d9, 0x8d2a4c8a, 0xfffa3942, 0x8771f681, 0x6d9d6122,
        0xfde5380c, 0xa4beea44, 0x4bdecfa9, 0xf6bb4b60, 0xbebfbc70, 0x289b7ec6, 0xeaa127fa,
        0xd4ef3085, 0x04881d05, 0xd9d4d039, 0xe6db99e5, 0x1fa27cf8, 0xc4ac5665, 0xf4292244,
        0x432aff97, 0xab9423a7, 0xfc93a039, 0x655b59c3, 0x8f0ccc92, 0xffeff47d, 0x85845dd1,
        0x6fa87e4f, 0xfe2ce6e0, 0xa3014314, 0x4e0811a1, 0xf7537e82, 0xbd3af235, 0x2ad7d2bb,
        0xeb86d391,
    ];

    let mut message = input.to_vec();
    let bit_len = (input.len() as u64) * 8;
    message.push(0x80);
    while message.len() % 64 != 56 {
        message.push(0);
    }
    message.extend_from_slice(&bit_len.to_le_bytes());

    let mut a0: u32 = 0x67452301;
    let mut b0: u32 = 0xefcdab89;
    let mut c0: u32 = 0x98badcfe;
    let mut d0: u32 = 0x10325476;

    for chunk in message.chunks(64) {
        let mut m = [0u32; 16];
        for (index, slot) in m.iter_mut().enumerate() {
            *slot = u32::from_le_bytes([
                chunk[index * 4],
                chunk[index * 4 + 1],
                chunk[index * 4 + 2],
                chunk[index * 4 + 3],
            ]);
        }
        let (mut a, mut b, mut c, mut d) = (a0, b0, c0, d0);
        for i in 0..64 {
            let (f, g) = match i / 16 {
                0 => ((b & c) | (!b & d), i),
                1 => ((d & b) | (!d & c), (5 * i + 1) % 16),
                2 => (b ^ c ^ d, (3 * i + 5) % 16),
                _ => (c ^ (b | !d), (7 * i) % 16),
            };
            let f = f.wrapping_add(a).wrapping_add(K[i]).wrapping_add(m[g]);
            a = d;
            d = c;
            c = b;
            b = b.wrapping_add(f.rotate_left(S[i]));
        }
        a0 = a0.wrapping_add(a);
        b0 = b0.wrapping_add(b);
        c0 = c0.wrapping_add(c);
        d0 = d0.wrapping_add(d);
    }

    let mut out = [0u8; 16];
    out[..4].copy_from_slice(&a0.to_le_bytes());
    out[4..8].copy_from_slice(&b0.to_le_bytes());
    out[8..12].copy_from_slice(&c0.to_le_bytes());
    out[12..].copy_from_slice(&d0.to_le_bytes());
    out
}

// ===== 会话 =====

struct SessionState {
    /// 真实房间号（短号在这一步被换掉）
    real_room_id: u64,
    token: String,
    hosts: Vec<(String, u16)>,
    /// WS 认证包里的 uid：0=匿名；登录态为 nav.data.mid
    uid: u64,
    /// 当前 token 是否按登录态申请（用于识别 LOG_IN_NOTICE 降级）
    authenticated: bool,
    /// 收到 LOG_IN_NOTICE 降级后，本会话不再尝试 Cookie 认证，直到 Cookie 变更
    auth_disabled: bool,
    /// 当前握手使用的 buvid，与认证包及 Cookie 中的 buvid3 对齐
    buvid: String,
}

/// 单房间弹幕会话：一条 WSS 连接 + 订阅者广播。
pub struct DanmakuSession {
    pub room_id: u64,
    batches: broadcast::Sender<DanmakuBatch>,
    /// 关闭信号：用 watch 而不是标志位轮询——读循环卡在 `reader.next()` 时只有它能把人叫醒。
    /// watch 保留当前值，订阅方晚一步也能立刻看到 true（`Notify` 的许可会丢）。
    closed: watch::Sender<bool>,
    reconnect_attempt: AtomicU64,
    /// 连续鉴权失败次数：只在连上并跑到结束（说明 token 可用）时清零
    auth_failed: AtomicU32,
}

impl DanmakuSession {
    /// 起会话：握手 + 建连 + 后台读帧。`Err` = 握手失败（房间号 / WBI 被拒）。
    pub async fn start(
        room_id: u64,
        http: reqwest::Client,
        live: BilibiliLive,
    ) -> Result<Arc<Self>, String> {
        let (batches, _) = broadcast::channel(64);
        let (closed, _) = watch::channel(false);
        let session = Arc::new(Self {
            room_id,
            batches,
            closed,
            reconnect_attempt: AtomicU64::new(0),
            auth_failed: AtomicU32::new(0),
        });

        // 首次握手在途时 Cookie 变更：旧身份结果作废，按新凭据重新握手
        let (state, initial_auth_epoch) = loop {
            let epoch = live.auth_epoch();
            let state = handshake(&http, room_id, &live, false).await?;
            if epoch == live.auth_epoch() {
                break (state, epoch);
            }
        };
        log_line(&format!(
            "[danmaku] 房间 {room_id} 握手完成：realRoomId={} servers={} {}",
            state.real_room_id,
            state.hosts.len(),
            if state.authenticated {
                "Cookie 认证"
            } else {
                "匿名"
            }
        ));

        let session_for_loop = session.clone();
        tokio::spawn(async move {
            session_for_loop
                .run_loop(http, state, live, initial_auth_epoch)
                .await;
        });
        Ok(session)
    }

    pub fn subscribe(&self) -> broadcast::Receiver<DanmakuBatch> {
        self.batches.subscribe()
    }

    pub fn is_closed(&self) -> bool {
        *self.closed.borrow()
    }

    pub fn close(&self) {
        let _ = self.closed.send(true);
    }

    /// 等到会话被关闭（已关闭则立即返回）。
    async fn wait_closed(&self) {
        let mut rx = self.closed.subscribe();
        if *rx.borrow() {
            return;
        }
        // 只关心「变成 true」，中间值变化不算
        while rx.changed().await.is_ok() {
            if *rx.borrow() {
                return;
            }
        }
    }

    async fn run_loop(
        self: Arc<Self>,
        http: reqwest::Client,
        mut state: SessionState,
        live: BilibiliLive,
        initial_auth_epoch: u64,
    ) {
        let mut auth_watch = live.subscribe_auth_epoch();
        let mut auth_epoch_seen = initial_auth_epoch;
        let mut needs_reinit = false;
        let mut first_loop = true;

        loop {
            if self.is_closed() {
                return;
            }
            let attempt = self.reconnect_attempt.load(Ordering::Relaxed) as u32;
            if auth_epoch_seen != live.auth_epoch() {
                // Cookie 变更了：清掉匿名降级标记，允许新 Cookie 重新认证
                state.auth_disabled = false;
                state.authenticated = false;
                state.uid = 0;
                needs_reinit = true;
                auth_epoch_seen = live.auth_epoch();
            }
            let should_reinit =
                needs_reinit || (!first_loop && attempt.is_multiple_of(REINIT_AFTER_ATTEMPTS));
            first_loop = false;
            if should_reinit {
                let epoch = live.auth_epoch();
                match handshake(&http, self.room_id, &live, state.auth_disabled).await {
                    Ok(next) => {
                        // 握手期间 Cookie 又变了：旧身份结果作废，立刻重来
                        if epoch != live.auth_epoch() {
                            needs_reinit = true;
                            continue;
                        }
                        state = next;
                        auth_epoch_seen = epoch;
                        needs_reinit = false;
                    }
                    Err(err) => {
                        log_line(&format!(
                            "[danmaku] 房间 {} 重新握手失败: {err}",
                            self.room_id
                        ));
                        needs_reinit = true;
                        self.reconnect_attempt.fetch_add(1, Ordering::Relaxed);
                        let attempt = self.reconnect_attempt.load(Ordering::Relaxed) as u32;
                        let delay =
                            (RECONNECT_BASE_MS * 2u64.pow(attempt.min(5))).min(RECONNECT_MAX_MS);
                        tokio::select! {
                            _ = tokio::time::sleep(Duration::from_millis(delay)) => {}
                            _ = self.wait_closed() => return,
                            result = auth_watch.changed() => {
                                if result.is_err() {
                                    return;
                                }
                                state.auth_disabled = false;
                                state.authenticated = false;
                                state.uid = 0;
                                needs_reinit = true;
                                auth_epoch_seen = live.auth_epoch();
                                self.reconnect_attempt.store(0, Ordering::Relaxed);
                            }
                        }
                        continue;
                    }
                }
            }

            let attempt = self.reconnect_attempt.load(Ordering::Relaxed) as u32;
            // 服务器列表按序轮换，重连一次换一台，避免持续撞同一台故障机
            let host = match state.hosts.get(attempt as usize % state.hosts.len().max(1)) {
                Some(host) => host.clone(),
                None => return,
            };
            let url = format!("wss://{}:{}/sub", host.0, host.1);
            match self.connect_once(&url, &state, &mut auth_watch).await {
                Ok(()) => {
                    // 正常关闭（本端主动 close）：直接退出
                    if self.is_closed() {
                        return;
                    }
                    // 连上并跑到了收尾，说明这份 token 是通的
                    self.auth_failed.store(0, Ordering::Relaxed);
                }
                Err(err) if err == AUTH_CHANGED => {
                    // Cookie 变更：保留订阅，按新凭据重新握手
                    state.auth_disabled = false;
                    state.authenticated = false;
                    state.uid = 0;
                    needs_reinit = true;
                    auth_epoch_seen = live.auth_epoch();
                    self.reconnect_attempt.store(0, Ordering::Relaxed);
                    continue;
                }
                Err(err) if err == LOGIN_NOTICE => {
                    // 登录态被服务端降级：本连接只尝试一次 Cookie 认证，之后回落匿名
                    self.reconnect_attempt.store(0, Ordering::Relaxed);
                    if state.authenticated {
                        log_line(&format!(
                            "[danmaku] 房间 {} 登录态被降级，回落匿名重连",
                            self.room_id
                        ));
                    }
                    state.authenticated = false;
                    state.uid = 0;
                    state.auth_disabled = true;
                    needs_reinit = true;
                    continue;
                }
                Err(err) => {
                    log_line(&format!("[danmaku] 房间 {} 连接失败: {err}", self.room_id));
                    if err.contains(AUTH_FAILED) {
                        self.auth_failed.fetch_add(1, Ordering::Relaxed);
                        let failures = self.auth_failed.load(Ordering::Relaxed);
                        if failures >= AUTH_FAIL_LIMIT {
                            // 换过 token 还是被拒：不是 token 的问题（IP / 风控），
                            // 再退避也只会一直占着房间的会话位。关掉，等重新订阅。
                            log_line(&format!(
                                "[danmaku] 房间 {} 连续 {failures} 次鉴权失败，停止重连（等重新订阅）",
                                self.room_id
                            ));
                            self.close();
                            return;
                        }
                        // 同一份废 token 重连几次都是同样的结果：先换一份再试
                        needs_reinit = true;
                        self.reconnect_attempt.store(0, Ordering::Relaxed);
                        continue;
                    }
                }
            }
            if self.is_closed() {
                return;
            }
            self.reconnect_attempt.fetch_add(1, Ordering::Relaxed);
            let attempt = self.reconnect_attempt.load(Ordering::Relaxed) as u32;
            let delay = (RECONNECT_BASE_MS * 2u64.pow(attempt.min(5))).min(RECONNECT_MAX_MS);
            // 退避期间关会话 / Cookie 变更也要立刻唤醒：最长 30s 的 sleep 不能拖住
            tokio::select! {
                _ = tokio::time::sleep(Duration::from_millis(delay)) => {}
                _ = self.wait_closed() => return,
                result = auth_watch.changed() => {
                    if result.is_err() {
                        return;
                    }
                    state.auth_disabled = false;
                    state.authenticated = false;
                    state.uid = 0;
                    needs_reinit = true;
                    auth_epoch_seen = live.auth_epoch();
                    self.reconnect_attempt.store(0, Ordering::Relaxed);
                }
            }
        }
    }

    async fn connect_once(
        &self,
        url: &str,
        state: &SessionState,
        auth_watch: &mut watch::Receiver<u64>,
    ) -> Result<(), String> {
        let mut request = url
            .into_client_request()
            .map_err(|err| format!("弹幕地址无效: {err}"))?;
        request
            .headers_mut()
            .insert("user-agent", USER_AGENT.parse().map_err(|_| "UA 无效")?);
        request.headers_mut().insert(
            "origin",
            "https://live.bilibili.com"
                .parse()
                .map_err(|_| "Origin 无效")?,
        );

        let (socket, _) = tokio_tungstenite::connect_async(request)
            .await
            .map_err(|err| format!("连接弹幕服务器失败: {err}"))?;
        let (mut writer, mut reader) = socket.split();

        // 退避计数不在这里清零：TCP 连上不代表 token 还有效（服务端会先接受鉴权再踢），
        // 「连上就清零」会让失效 token 永远到不了重新握手的阈值，弹幕就此永久消失。
        writer
            .send(Message::Binary(
                pack_packet(
                    &build_auth_body(state.real_room_id, &state.token, &state.buvid, state.uid),
                    OP_AUTH,
                )
                .into(),
            ))
            .await
            .map_err(|err| format!("发送鉴权包失败: {err}"))?;

        // 心跳：30s 一次（服务端要求 30 秒内至少一次，否则主动断开）
        let closed = self.closed.clone();
        let heartbeat = tokio::spawn(async move {
            loop {
                tokio::time::sleep(HEARTBEAT_INTERVAL).await;
                if *closed.borrow() {
                    return;
                }
                let packet = pack_packet(HEARTBEAT_BODY, OP_HEARTBEAT);
                if writer.send(Message::Binary(packet.into())).await.is_err() {
                    return;
                }
            }
        });

        // 读帧 + 攒批
        let mut pending: Vec<LiveDanmaku> = Vec::new();
        let mut flush_timer: Option<tokio::time::Instant> = None;
        let mut closed_rx = self.closed.subscribe();
        // 订阅前一刻刚好被关闭：`changed()` 只等「之后的变化」，这里不拦就永远等不到
        if *closed_rx.borrow() {
            heartbeat.abort();
            return Ok(());
        }
        loop {
            let timeout = match flush_timer {
                Some(deadline) => {
                    let now = tokio::time::Instant::now();
                    if now >= deadline {
                        flush_batch(&self.batches, self.room_id, &mut pending);
                        flush_timer = None;
                        Duration::from_secs(5)
                    } else {
                        deadline - now
                    }
                }
                None => Duration::from_secs(5),
            };
            // 热门房间几乎不会有 5 秒静默，只在读超时里看关闭标志会让会话永远退不掉
            tokio::select! {
                _ = closed_rx.changed() => {
                    heartbeat.abort();
                    return Ok(());
                }
                result = auth_watch.changed() => {
                    if result.is_ok() {
                        heartbeat.abort();
                        return Err(AUTH_CHANGED.to_string());
                    }
                    heartbeat.abort();
                    return Ok(());
                }
                read = tokio::time::timeout(timeout, reader.next()) => match read {
                    Ok(Some(Ok(Message::Binary(data)))) => {
                        let mut found = 0usize;
                        for (op, body) in unpack_packets(&data) {
                            if op == OP_AUTH_REPLY {
                                match auth_code(&body) {
                                    // 空包当成通过：部分节点不回正文，认死理会陷入无限重连
                                    Some(0) | None => {
                                        self.reconnect_attempt.store(0, Ordering::Relaxed);
                                    }
                                    Some(code) => {
                                        heartbeat.abort();
                                        return Err(format!("{AUTH_FAILED}: code={code}"));
                                    }
                                }
                                continue;
                            }
                            if op != OP_MESSAGE {
                                continue;
                            }
                            // 收到业务报文同样说明管道可用：token 过期只影响新连接，不影响在途的
                            self.reconnect_attempt.store(0, Ordering::Relaxed);
                            let Some(body) = body else { continue };
                            let commands = list_commands(&body);
                            if state.authenticated && commands.iter().any(|command| command == LOGIN_NOTICE) {
                                heartbeat.abort();
                                return Err(LOGIN_NOTICE.to_string());
                            }
                            let items = extract_danmaku(&body);
                            if items.is_empty() {
                                if !commands.is_empty() {
                                    log_line(&format!(
                                        "[danmaku] 房间 {} 丢弃非弹幕指令: {}",
                                        self.room_id,
                                        commands.join(",")
                                    ));
                                }
                                continue;
                            }
                            found += items.len();
                            pending.extend(items);
                            if pending.len() > MAX_PENDING {
                                let drop = pending.len() - MAX_PENDING;
                                pending.drain(..drop);
                            }
                        }
                        if found > 0 && flush_timer.is_none() {
                            flush_timer = Some(tokio::time::Instant::now() + BATCH_INTERVAL);
                        }
                    }
                    Ok(Some(Ok(Message::Ping(payload)))) => {
                        let _ = payload;
                    }
                    Ok(Some(Ok(Message::Close(_)))) | Ok(None) => {
                        heartbeat.abort();
                        return Ok(());
                    }
                    Ok(Some(Ok(_))) => {}
                    Ok(Some(Err(err))) => {
                        heartbeat.abort();
                        return Err(format!("弹幕连接错误: {err}"));
                    }
                    // 读超时：交给循环顶部继续等（服务端静默不等于断开）
                    Err(_) => {}
                },
            }
        }
    }
}

/// 鉴权回包的 `code`：`None` = 空包或没有该字段。
fn auth_code(body: &Option<serde_json::Value>) -> Option<i64> {
    body.as_ref()
        .and_then(|body| body.get("code"))
        .and_then(|code| code.as_i64())
}

fn flush_batch(
    sender: &broadcast::Sender<DanmakuBatch>,
    room_id: u64,
    pending: &mut Vec<LiveDanmaku>,
) {
    if pending.is_empty() {
        return;
    }
    let items: Vec<LiveDanmaku> = std::mem::take(pending);
    let _ = sender.send(DanmakuBatch { room_id, items });
}

/// 从归一化 Cookie 中读取某个键值；找不到返回空串。
fn read_cookie_value(cookie: &str, name: &str) -> String {
    for part in cookie.split(';') {
        let piece = part.trim();
        if let Some(index) = piece.find('=')
            && index > 0
            && piece[..index].trim() == name
        {
            return piece[index + 1..].trim().to_string();
        }
    }
    String::new()
}

/// 追加缺失的 Cookie 键（例如登录 Cookie 未带 buvid3 时补齐）。
fn append_cookie_value(cookie: &str, name: &str, value: &str) -> String {
    if cookie.is_empty() {
        format!("{name}={value}")
    } else {
        format!("{cookie}; {name}={value}")
    }
}

fn parse_nav_mid(value: &Value) -> Option<u64> {
    if let Some(mid) = value.as_u64() {
        return (mid > 0).then_some(mid);
    }
    if let Some(mid) = value.as_f64() {
        return (mid.is_finite() && mid > 0.0 && mid.fract() == 0.0).then_some(mid as u64);
    }
    value
        .as_str()
        .and_then(|text| text.trim().parse::<u64>().ok())
        .filter(|mid| *mid > 0)
}

/// 握手：房间号 → 真实房间号 → WBI 口令 → 弹幕服务器与 token。
///
/// Cookie 认证只读路径：nav 带 Cookie 同时判断登录态并取 WBI 口令；仅当 nav 确认已登录
/// （isLogin=true + 有效 mid）时才向 getDanmuInfo 带 Cookie 并以 uid=mid 握手，否则完全
/// 保持匿名链路（uid=0、请求不带 Cookie）。登录态取密钥失败只回落本次握手匿名。
async fn handshake(
    http: &reqwest::Client,
    room_id: u64,
    live: &BilibiliLive,
    auth_disabled: bool,
) -> Result<SessionState, String> {
    let cookie = live.get_cookie();
    let room_info_url = format!("{ROOM_INFO_URL}?room_id={room_id}");
    let (room_info, fallback_buvid) =
        tokio::join!(fetch_json(http, &room_info_url), resolve_buvid(http));
    let room_info = room_info?;
    let real_room_id = room_info
        .get("data")
        .and_then(|data| data.get("room_id"))
        .and_then(|value| value.as_u64())
        .ok_or_else(|| {
            format!(
                "未取到 B 站房间号（room_id={room_id}, code={}）",
                room_info
                    .get("code")
                    .map(|c| c.to_string())
                    .unwrap_or_default()
            )
        })?;

    let nav_cookie = (!cookie.is_empty()).then_some(cookie.as_str());
    let nav = fetch_json_with_cookie(http, WBI_NAV_URL, nav_cookie).await?;
    let wbi = nav.get("data").and_then(|data| data.get("wbi_img"));
    let img_url = wbi
        .and_then(|img| img.get("img_url"))
        .and_then(|url| url.as_str())
        .ok_or_else(|| "未取到 WBI 签名口令".to_string())?;
    let sub_url = wbi
        .and_then(|img| img.get("sub_url"))
        .and_then(|url| url.as_str())
        .ok_or_else(|| "未取到 WBI 签名口令".to_string())?;

    let nav_mid = nav
        .get("data")
        .and_then(|data| data.get("mid"))
        .and_then(parse_nav_mid);
    let nav_logged_in = nav.get("code").and_then(Value::as_i64) == Some(0)
        && nav
            .get("data")
            .and_then(|data| data.get("isLogin"))
            .and_then(Value::as_bool)
            == Some(true)
        && nav_mid.is_some();
    let mut authenticated = !auth_disabled && !cookie.is_empty() && nav_logged_in;

    let cookie_buvid = if cookie.is_empty() {
        String::new()
    } else {
        read_cookie_value(&cookie, "buvid3")
    };
    let mut buvid = if authenticated && !cookie_buvid.is_empty() {
        cookie_buvid.clone()
    } else {
        fallback_buvid.clone()
    };
    let danmu_cookie = if authenticated {
        Some(if cookie_buvid.is_empty() {
            append_cookie_value(&cookie, "buvid3", &buvid)
        } else {
            cookie.clone()
        })
    } else {
        None
    };

    let wts = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|elapsed| elapsed.as_secs())
        .unwrap_or(0);
    let query = build_wbi_query(
        &[("id", real_room_id.to_string()), ("type", "0".to_string())],
        &build_wbi_key(img_url, sub_url),
        wts,
    );
    let danmu_url = format!("{DANMU_INFO_URL}?{query}");
    let mut danmu_info = fetch_json_with_cookie(http, &danmu_url, danmu_cookie.as_deref()).await?;
    if authenticated && danmu_info.get("code").and_then(Value::as_i64) != Some(0) {
        log_line(&format!(
            "[danmaku] 房间 {room_id} 登录态 getDanmuInfo 失败（code={}），回落匿名",
            danmu_info
                .get("code")
                .map(|c| c.to_string())
                .unwrap_or_else(|| "unknown".to_string())
        ));
        authenticated = false;
        buvid = fallback_buvid;
        danmu_info = fetch_json_with_cookie(http, &danmu_url, None).await?;
    }
    let code = danmu_info.get("code").and_then(|code| code.as_i64());
    if code != Some(0) {
        return Err(format!(
            "getDanmuInfo 失败：code={} {}",
            code.map(|c| c.to_string()).unwrap_or_default(),
            danmu_info
                .get("message")
                .and_then(|m| m.as_str())
                .unwrap_or_default()
        ));
    }
    let data = danmu_info.get("data");
    let token = data
        .and_then(|data| data.get("token"))
        .and_then(|token| token.as_str())
        .ok_or_else(|| "弹幕服务器列表为空".to_string())?
        .to_string();
    let hosts: Vec<(String, u16)> = data
        .and_then(|data| data.get("host_list"))
        .and_then(|list| list.as_array())
        .map(|list| {
            list.iter()
                .filter_map(|item| {
                    let host = item.get("host")?.as_str()?.to_string();
                    let port = item.get("wss_port")?.as_u64()? as u16;
                    Some((host, port))
                })
                .collect()
        })
        .unwrap_or_default();
    if hosts.is_empty() {
        return Err("弹幕服务器列表为空".to_string());
    }
    Ok(SessionState {
        real_room_id,
        token,
        hosts,
        uid: if authenticated {
            nav_mid.unwrap_or(0)
        } else {
            0
        },
        authenticated,
        auth_disabled,
        buvid,
    })
}

async fn fetch_json(http: &reqwest::Client, url: &str) -> Result<serde_json::Value, String> {
    fetch_json_with_cookie(http, url, None).await
}

async fn fetch_json_with_cookie(
    http: &reqwest::Client,
    url: &str,
    cookie: Option<&str>,
) -> Result<serde_json::Value, String> {
    let mut request = http
        .get(url)
        .timeout(API_TIMEOUT)
        .header(reqwest::header::USER_AGENT, USER_AGENT)
        .header(reqwest::header::REFERER, REFERER);
    if let Some(cookie) = cookie.filter(|value| !value.is_empty()) {
        request = request.header(reqwest::header::COOKIE, cookie);
    }
    let response = request
        .send()
        .await
        .map_err(|err| format!("B 站接口请求失败: {err}"))?;
    if !response.status().is_success() {
        return Err(format!(
            "B 站接口 HTTP {}: {url}",
            response.status().as_u16()
        ));
    }
    response
        .json()
        .await
        .map_err(|err| format!("B 站接口回包不是 JSON: {err}"))
}

/// 设备标识：留空会被服务端降级到稀疏通道（实测少一半以上），宁可用假值也不能空着。
async fn resolve_buvid(http: &reqwest::Client) -> String {
    if let Ok(value) = fetch_json(http, BUVID_SPI_URL).await
        && let Some(buvid) = value
            .get("data")
            .and_then(|data| data.get("b_3"))
            .and_then(|b| b.as_str())
            .filter(|b| !b.is_empty())
    {
        return buvid.to_string();
    }
    // 指纹接口不可用时的兜底：格式对齐 buvid3（大写 UUID）
    let random: [u8; 16] = rand::random();
    random.iter().map(|byte| format!("{byte:02X}")).collect()
}

/// 转发回调：把批次推给某个窗口。
type Deliver = dyn Fn(DanmakuBatch) + Send + Sync;

/// 一个房间的会话 + 各窗口的转发任务。
struct RoomEntry {
    /// `None` = 握手还没回来，这条只是占位：让握手期间的 `stop` 能记下「人已经走了」
    session: Option<Arc<DanmakuSession>>,
    /// 握手期间登记的订阅者（拿到会话后立刻转成泵）
    waiting: HashMap<String, Arc<Deliver>>,
    /// 订阅窗口 label → 转发任务；最后一个走掉才关连接。
    /// 同一个 label 只登记一次：浮窗「关掉再开同一场」复用了 label，重复登记就是双份弹幕。
    pumps: HashMap<String, JoinHandle<()>>,
}

impl RoomEntry {
    fn placeholder() -> Self {
        Self {
            session: None,
            waiting: HashMap::new(),
            pumps: HashMap::new(),
        }
    }

    fn is_empty(&self) -> bool {
        self.waiting.is_empty() && self.pumps.is_empty()
    }

    /// 登记订阅并起泵。同 label 已登记则不动——这是「重复 start」的唯一收口。
    fn attach(&mut self, subscriber: &str, deliver: Arc<Deliver>, session: &Arc<DanmakuSession>) {
        if self.pumps.contains_key(subscriber) {
            return;
        }
        let mut receiver = session.subscribe();
        let pump = tokio::spawn(async move {
            loop {
                match receiver.recv().await {
                    Ok(batch) => deliver(batch),
                    // 追不上进度只丢批次，不断订阅
                    Err(broadcast::error::RecvError::Lagged(_)) => continue,
                    // 会话关闭 → 发送端 drop
                    Err(broadcast::error::RecvError::Closed) => return,
                }
            }
        });
        self.pumps.insert(subscriber.to_string(), pump);
    }

    /// 握手完成后把等待中的订阅者转成泵。
    fn attach_waiting(&mut self, session: &Arc<DanmakuSession>) {
        let waiting: Vec<(String, Arc<Deliver>)> = self.waiting.drain().collect();
        for (label, deliver) in waiting {
            self.attach(&label, deliver, session);
        }
    }
}

/// 供桥层持有：`roomId → 会话 + 订阅者`。
///
/// 锁只用 `std::sync::Mutex`：临界区里没有 await（握手在锁外），所以 `stop` / `stop_window`
/// 能直接给同步调用点用（窗口 `Destroyed`、进程退出）。
#[derive(Default)]
pub struct DanmakuSessions {
    rooms: std::sync::Mutex<HashMap<u64, RoomEntry>>,
    /// 每房间一把起会话的锁：握手要几秒，期间同房间的第二次 start 必须排队而不是并建一条连接。
    /// 只增不减：每条只是一个待用 Arc，量级等于「看过多少个房间」，不做回收（删掉会让并发 start 各自新建一把锁）。
    starting: std::sync::Mutex<HashMap<u64, Arc<tokio::sync::Mutex<()>>>>,
}

impl DanmakuSessions {
    pub fn new() -> Self {
        Self::default()
    }

    fn lock_rooms(&self) -> std::sync::MutexGuard<'_, HashMap<u64, RoomEntry>> {
        self.rooms
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    fn lock_starting(
        &self,
    ) -> std::sync::MutexGuard<'_, HashMap<u64, Arc<tokio::sync::Mutex<()>>>> {
        self.starting
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    /// 起会话并登记订阅（同房间复用连接，同窗口重复调用只登记一次）。
    ///
    /// `Ok(())` = 会话可用；`Err` = 握手失败，渲染层据此提示一次。
    pub async fn start<F>(
        &self,
        room_id: u64,
        subscriber: &str,
        http: reqwest::Client,
        live: BilibiliLive,
        deliver: F,
    ) -> Result<(), String>
    where
        F: Fn(DanmakuBatch) + Send + Sync + 'static,
    {
        let start_lock = {
            let mut guard = self.lock_starting();
            guard
                .entry(room_id)
                .or_insert_with(|| Arc::new(tokio::sync::Mutex::new(())))
                .clone()
        };
        let _serial = start_lock.lock().await;

        let deliver: Arc<Deliver> = Arc::new(deliver);
        let reuse = {
            let mut guard = self.lock_rooms();
            // 会话已终态（鉴权失败 / 对端关闭）时旧 pump 早已退出，再挂上去新窗口
            // 就永远收不到弹幕。整条记录作废，让它落到下面重新握手。
            let dead = guard
                .get(&room_id)
                .and_then(|entry| entry.session.as_ref())
                .is_some_and(|session| session.is_closed());
            if dead && let Some(stale) = guard.remove(&room_id) {
                for (_, pump) in stale.pumps {
                    pump.abort();
                }
                log_line(&format!(
                    "[danmaku] 房间 {room_id} 丢弃已终结的会话，重新握手"
                ));
            }
            match guard.get_mut(&room_id) {
                Some(entry) => match entry.session.clone() {
                    Some(session) => {
                        entry.attach(subscriber, deliver.clone(), &session);
                        true
                    }
                    None => {
                        // 只可能是本函数上一轮的占位（start 已按房间串行），登记等人回来
                        entry
                            .waiting
                            .insert(subscriber.to_string(), deliver.clone());
                        true
                    }
                },
                None => false,
            }
        };
        if reuse {
            return Ok(());
        }
        // 先落占位再握手：这中间窗口关掉时，stop 能把它连同订阅一起删掉
        let mut entry = RoomEntry::placeholder();
        entry.waiting.insert(subscriber.to_string(), deliver);
        self.lock_rooms().insert(room_id, entry);

        match DanmakuSession::start(room_id, http, live).await {
            Ok(session) => {
                let orphan = {
                    let mut guard = self.lock_rooms();
                    match guard.get_mut(&room_id) {
                        Some(entry) => {
                            entry.session = Some(session.clone());
                            entry.attach_waiting(&session);
                            // 占位还在但一个人都没剩（握手期间退了订又没删掉）：等于没人要
                            if entry.is_empty() {
                                guard.remove(&room_id);
                                true
                            } else {
                                false
                            }
                        }
                        // 握手期间订阅者走光，占位已被 stop 收走：连上也没人收
                        None => true,
                    }
                };
                if orphan {
                    session.close();
                    log_line(&format!(
                        "[danmaku] 房间 {room_id} 握手期间订阅者已离开，丢弃连接"
                    ));
                }
                Ok(())
            }
            Err(err) => {
                // 占位必须删：留着会让下次 start 以为已有会话而直接返回 Ok
                self.lock_rooms().remove(&room_id);
                Err(err)
            }
        }
    }

    /// 退订某窗口；最后一个订阅者离开时关连接。
    pub fn stop(&self, room_id: u64, subscriber: &str) {
        let removed = {
            let mut guard = self.lock_rooms();
            let Some(entry) = guard.get_mut(&room_id) else {
                return;
            };
            entry.waiting.remove(subscriber);
            if let Some(pump) = entry.pumps.remove(subscriber) {
                pump.abort();
            }
            if !entry.is_empty() {
                return;
            }
            guard.remove(&room_id)
        };
        if let Some(entry) = removed {
            match entry.session {
                Some(session) => {
                    session.close();
                    log_line(&format!("[danmaku] 房间 {room_id} 会话已停止"));
                }
                // 占位被删即可：start 拿到会话后会看到空位自行丢弃
                None => log_line(&format!("[danmaku] 房间 {room_id} 取消握手中的会话")),
            }
        }
    }

    /// 窗口销毁兜底：该窗口的所有订阅一并退掉（播放窗关闭不触发渲染层退订）。
    pub fn stop_window(&self, subscriber: &str) {
        let rooms: Vec<u64> = {
            let guard = self.lock_rooms();
            guard
                .iter()
                .filter(|(_, entry)| {
                    entry.pumps.contains_key(subscriber) || entry.waiting.contains_key(subscriber)
                })
                .map(|(room, _)| *room)
                .collect()
        };
        for room in rooms {
            self.stop(room, subscriber);
        }
    }

    pub fn cleanup(&self) {
        let drained: Vec<RoomEntry> = {
            let mut guard = self.lock_rooms();
            guard.drain().map(|(_, entry)| entry).collect()
        };
        for entry in drained {
            if let Some(session) = entry.session {
                session.close();
            }
            for (_, pump) in entry.pumps {
                pump.abort();
            }
        }
    }

    pub fn active_rooms(&self) -> Vec<u64> {
        self.lock_rooms().keys().copied().collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn md5_matches_reference_vectors() {
        assert_eq!(md5_hex(""), "d41d8cd98f00b204e9800998ecf8427e");
        assert_eq!(md5_hex("abc"), "900150983cd24fb0d6963f7d28e17f72");
        assert_eq!(
            md5_hex("The quick brown fox jumps over the lazy dog"),
            "9e107d9d372bb6826bd81d3542a419d6"
        );
    }

    #[test]
    fn packet_round_trip() {
        let packet = pack_packet("{\"a\":1}", OP_MESSAGE);
        assert_eq!(packet.len(), PACKET_HEADER_SIZE + 7);
        let parsed = unpack_packets(&packet);
        assert_eq!(parsed.len(), 1);
        assert_eq!(parsed[0].0, OP_MESSAGE);
        assert_eq!(parsed[0].1.as_ref().unwrap()["a"], 1);
    }

    #[test]
    fn multiple_packets_in_one_frame() {
        let mut buffer = pack_packet("{\"a\":1}", OP_MESSAGE);
        buffer.extend_from_slice(&pack_packet(HEARTBEAT_BODY, OP_HEARTBEAT));
        let parsed = unpack_packets(&buffer);
        assert_eq!(parsed.len(), 2);
        assert_eq!(parsed[1].0, OP_HEARTBEAT);
        // 心跳包正文不解析成 JSON
        assert!(parsed[1].1.is_none());
    }

    #[test]
    fn auth_reply_body_is_parsed() {
        let parsed = unpack_packets(&pack_packet("{\"code\":0}", OP_AUTH_REPLY));
        assert_eq!(parsed.len(), 1);
        assert_eq!(parsed[0].0, OP_AUTH_REPLY);
        assert_eq!(auth_code(&parsed[0].1), Some(0));
        // 空正文当成通过：不能因为「没解析出 code」就判鉴权失败
        assert_eq!(auth_code(&None), None);
    }

    /// 同一窗口重复 start 只能有一条转发任务：浮窗「关掉再开同一场」label 不变，
    /// 多建一条泵就是把每条弹幕推两遍（P0：弹幕成倍重复）。
    #[tokio::test]
    async fn same_subscriber_gets_one_pump() {
        fn test_session(room_id: u64) -> Arc<DanmakuSession> {
            let (batches, _) = broadcast::channel(8);
            let (closed, _) = watch::channel(false);
            Arc::new(DanmakuSession {
                room_id,
                batches,
                closed,
                reconnect_attempt: AtomicU64::new(0),
                auth_failed: AtomicU32::new(0),
            })
        }

        let session = test_session(7);
        let hits = Arc::new(AtomicU64::new(0));
        let mut entry = RoomEntry::placeholder();
        entry.session = Some(session.clone());
        for _ in 0..3 {
            let hits = hits.clone();
            entry.attach(
                "live:9",
                Arc::new(move |_| {
                    hits.fetch_add(1, Ordering::Relaxed);
                }),
                &session,
            );
        }
        assert_eq!(entry.pumps.len(), 1, "重复 attach 不应多建转发任务");

        let _ = session.batches.send(DanmakuBatch {
            room_id: 7,
            items: Vec::new(),
        });
        tokio::time::sleep(Duration::from_millis(50)).await;
        assert_eq!(hits.load(Ordering::Relaxed), 1, "一批只推一次");
    }

    #[test]
    fn broken_length_stops_parsing() {
        let mut buffer = pack_packet("{\"a\":1}", OP_MESSAGE);
        // 把总长改大，模拟半包：应当什么都不产出而不是切出垃圾
        buffer[0..4].copy_from_slice(&9999u32.to_be_bytes());
        assert!(unpack_packets(&buffer).is_empty());
    }

    #[test]
    fn extracts_danmaku_and_skips_other_commands() {
        let payload = serde_json::json!([
            { "cmd": "DANMU_MSG:4:0:2:2:2:0", "info": [[], "你好", [123, "观众甲"]] },
            { "cmd": "INTERACT_WORD", "info": [] },
            { "cmd": "DANMU_MSG", "info": [[], "", [1, "空文本"]] },
            { "cmd": "SEND_GIFT", "info": [] },
        ]);
        let items = extract_danmaku(&payload);
        assert_eq!(items.len(), 1);
        assert_eq!(items[0].text, "你好");
        assert_eq!(items[0].username, "观众甲");
        assert_eq!(items[0].user_id, Some(123));
        assert!(items[0].emots.is_none());

        let anonymous = extract_danmaku(&serde_json::json!([
            { "cmd": "DANMU_MSG", "info": [[], "匿名", [0, "观众乙"]] },
        ]));
        assert_eq!(anonymous[0].user_id, None);
    }

    #[test]
    fn auth_body_carries_login_uid_and_buvid() {
        let parsed: serde_json::Value =
            serde_json::from_str(&build_auth_body(63727, "token", "BUVID", 123456)).unwrap();
        assert_eq!(parsed["uid"], 123456);
        assert_eq!(parsed["buvid"], "BUVID");
        let anonymous: serde_json::Value =
            serde_json::from_str(&build_auth_body(63727, "token", "BUVID", 0)).unwrap();
        assert_eq!(anonymous["uid"], 0);
    }

    #[test]
    fn extracts_emotes_from_extra_and_bulge() {
        // info[0] 下标 13 = 粉丝装扮表情，下标 15 = extra.emots；中间用 null 占位
        let mut meta = vec![serde_json::Value::Null; 16];
        meta[13] = serde_json::json!({
            "url": "http://i0.hdslb.com/e1.png",
            "emoticon_unique": "[展示]",
        });
        meta[15] = serde_json::json!({
            "extra": "{\"emots\":{\"[笑]\":{\"url\":\"http://i0.hdslb.com/e2.png\",\"width\":20,\"height\":20}}}",
        });
        let payload = serde_json::json!([{
            "cmd": "DANMU_MSG",
            "info": [meta, "文字[笑]", [1, "观众"]],
        }]);
        let items = extract_danmaku(&payload);
        assert_eq!(items.len(), 1);
        let emots = items[0].emots.as_ref().unwrap();
        assert!(emots.contains_key("[笑]"));
        assert!(emots.contains_key("[展示]"));
        // http 统一升级成 https（file:// 下混合内容会被拦）
        assert!(emots["[笑]"].url.starts_with("https://"));
    }

    #[test]
    fn wbi_key_uses_mixin_table() {
        // 只验证「取文件名 + 按表重排」这条链路自洽
        let key = build_wbi_key(
            "https://i0.hdslb.com/bfs/wbi/7cd084941338484aae1ad9425b84077c.png",
            "https://i0.hdslb.com/bfs/wbi/4932caff0ff746eab6f01bf08b70ac45.png",
        );
        assert_eq!(key.len(), 32);
        assert!(key.chars().all(|ch| ch.is_ascii_hexdigit()));
    }

    #[test]
    fn wbi_query_is_sorted_and_signed() {
        let query = build_wbi_query(
            &[("id", "63727".to_string()), ("type", "0".to_string())],
            "0123456789abcdef0123456789abcdef",
            1700000000,
        );
        assert!(query.starts_with("id=63727&type=0&wts=1700000000&w_rid="));
        assert_eq!(
            query.len(),
            "id=63727&type=0&wts=1700000000&w_rid=".len() + 32
        );
    }
}
