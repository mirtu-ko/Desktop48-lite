//! 口袋资产包（聊天气泡皮肤、进场特效、全屏礼物特效）共用最小 ZIP 读取器。
//!
//! 对照 Electron `main/pocket48/pocket-zip.ts`：只支持 stored(0) 与 deflate(8)，
//! 逐条校验解压长度与 CRC32，忽略 `__MACOSX/`、`._*`、点开头杂项；
//! 不信任 zip 头里的长度字段，任何越界 / 不符直接报错，由调用方兜底为「资产不可用」。

use std::io::Read;
use std::time::Duration;

use flate2::read::DeflateDecoder;
use reqwest::header::{ACCEPT, USER_AGENT};

/// 单条解压后的上限、全部条目解压后的总量上限、中央目录条目数上限。
pub struct ZipLimits {
    pub max_entry_bytes: usize,
    pub max_total_bytes: usize,
    pub max_entries: usize,
}

impl Default for ZipLimits {
    fn default() -> Self {
        Self {
            max_entry_bytes: 8 * 1024 * 1024,
            max_total_bytes: 16 * 1024 * 1024,
            max_entries: 512,
        }
    }
}

#[derive(Debug, Clone)]
pub struct PocketZipEntry {
    pub name: String,
    pub data: Vec<u8>,
}

const EOCD_SIGNATURE: u32 = 0x0605_4B50;
const CENTRAL_DIR_SIGNATURE: u32 = 0x0201_4B50;
const LOCAL_HEADER_SIGNATURE: u32 = 0x0403_4B50;
const EOCD_MAX_SCAN: usize = 22 + 0xFFFF;

fn u16le(data: &[u8], offset: usize) -> Result<u16, String> {
    let bytes = data
        .get(offset..offset + 2)
        .ok_or_else(|| "zip 字段越界".to_string())?;
    Ok(u16::from_le_bytes([bytes[0], bytes[1]]))
}

fn u32le(data: &[u8], offset: usize) -> Result<u32, String> {
    let bytes = data
        .get(offset..offset + 4)
        .ok_or_else(|| "zip 字段越界".to_string())?;
    Ok(u32::from_le_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]))
}

fn is_junk_entry(name: &str) -> bool {
    let base = name.rsplit('/').next().unwrap_or(name);
    name.starts_with("__MACOSX/")
        || name.contains("/__MACOSX/")
        || base.starts_with('.')
        || name.split('/').any(|part| part.starts_with("._"))
}

/// 读取 zip 中全部有效文件条目。
pub fn read_entries(zip: &[u8], limits: &ZipLimits) -> Result<Vec<PocketZipEntry>, String> {
    if zip.len() < 22 {
        return Err("zip 缺少目录结尾".to_string());
    }
    let min_pos = zip.len().saturating_sub(EOCD_MAX_SCAN);
    let mut eocd = None;
    for index in (min_pos..=zip.len() - 22).rev() {
        if u32le(zip, index)? == EOCD_SIGNATURE {
            eocd = Some(index);
            break;
        }
    }
    let eocd = eocd.ok_or_else(|| "zip 缺少目录结尾".to_string())?;
    let entry_count = u16le(zip, eocd + 10)? as usize;
    let central_size = u32le(zip, eocd + 12)? as usize;
    let central_offset = u32le(zip, eocd + 16)? as usize;
    if entry_count == 0
        || entry_count > limits.max_entries
        || central_offset
            .checked_add(central_size)
            .is_none_or(|end| end > zip.len())
    {
        return Err("zip 中央目录异常".to_string());
    }

    let mut entries = Vec::new();
    let mut total = 0usize;
    let mut cursor = central_offset;
    for _ in 0..entry_count {
        if cursor + 46 > zip.len() || u32le(zip, cursor)? != CENTRAL_DIR_SIGNATURE {
            return Err("zip 中央目录条目损坏".to_string());
        }
        let method = u16le(zip, cursor + 10)?;
        let expected_crc = u32le(zip, cursor + 16)?;
        let compressed_size = u32le(zip, cursor + 20)? as usize;
        let uncompressed_size = u32le(zip, cursor + 24)? as usize;
        let name_len = u16le(zip, cursor + 28)? as usize;
        let extra_len = u16le(zip, cursor + 30)? as usize;
        let comment_len = u16le(zip, cursor + 32)? as usize;
        let local_offset = u32le(zip, cursor + 42)? as usize;
        if cursor + 46 + name_len > zip.len() {
            return Err("zip 文件名越界".to_string());
        }
        let name = String::from_utf8_lossy(&zip[cursor + 46..cursor + 46 + name_len]).to_string();
        cursor = cursor
            .checked_add(46 + name_len + extra_len + comment_len)
            .ok_or_else(|| "zip 中央目录越界".to_string())?;

        if name.ends_with('/') || is_junk_entry(&name) {
            continue;
        }
        if uncompressed_size > limits.max_entry_bytes
            || total
                .checked_add(uncompressed_size)
                .is_none_or(|sum| sum > limits.max_total_bytes)
        {
            return Err("zip 内容超过大小上限".to_string());
        }
        if local_offset
            .checked_add(30)
            .is_none_or(|end| end > zip.len())
            || u32le(zip, local_offset)? != LOCAL_HEADER_SIGNATURE
        {
            return Err("zip 本地条目头损坏".to_string());
        }
        let local_name_len = u16le(zip, local_offset + 26)? as usize;
        let local_extra_len = u16le(zip, local_offset + 28)? as usize;
        let data_start = local_offset
            .checked_add(30 + local_name_len + local_extra_len)
            .ok_or_else(|| "zip 本地条目头越界".to_string())?;
        let data_end = data_start
            .checked_add(compressed_size)
            .ok_or_else(|| "zip 条目数据越界".to_string())?;
        if data_end > zip.len() {
            return Err("zip 条目数据越界".to_string());
        }

        let raw = &zip[data_start..data_end];
        let data = match method {
            0 => raw.to_vec(),
            8 => {
                let decoder = DeflateDecoder::new(raw);
                let mut limited = decoder.take(limits.max_entry_bytes as u64 + 1);
                let mut output = Vec::new();
                limited
                    .read_to_end(&mut output)
                    .map_err(|err| format!("zip 解压失败: {err}"))?;
                output
            }
            _ => continue,
        };
        if data.len() != uncompressed_size || crc32fast::hash(&data) != expected_crc {
            return Err("zip 条目校验失败".to_string());
        }
        total += data.len();
        if total > limits.max_total_bytes {
            return Err("zip 内容超过大小上限".to_string());
        }
        entries.push(PocketZipEntry { name, data });
    }
    Ok(entries)
}

/// 下载资产 zip：仅放行通用 HTTP 白名单，复用出口令牌桶并限制体积与整次耗时。
pub async fn fetch_zip(
    client: &reqwest::Client,
    gate: &crate::net::NetGate,
    url: &str,
    max_bytes: usize,
    timeout: Duration,
    label: &str,
) -> Result<Vec<u8>, String> {
    if !crate::net::is_allowed_http_url(url) {
        return Err(format!("{label}地址不在白名单中（{url}）"));
    }
    let host = reqwest::Url::parse(url)
        .ok()
        .and_then(|parsed| parsed.host_str().map(str::to_ascii_lowercase))
        .ok_or_else(|| format!("{label}地址解析失败（{url}）"))?;
    let _permit = gate.acquire(&host).await?;

    let attempt = async {
        let response = client
            .get(url)
            .header(USER_AGENT, crate::identity::site_user_agent())
            .header(ACCEPT, "application/zip,application/octet-stream,*/*;q=0.8")
            .send()
            .await
            .map_err(|err| format!("{label}下载失败: {err}"))?;
        if !response.url().as_str().is_empty()
            && !crate::net::is_allowed_http_url(response.url().as_str())
        {
            return Err(format!("{label}重定向到非白名单域名"));
        }
        if !response.status().is_success() {
            return Err(format!(
                "{label}下载失败（HTTP {}）",
                response.status().as_u16()
            ));
        }
        if let Some(length) = response.content_length()
            && length > max_bytes as u64
        {
            return Err(format!("{label}包超过大小上限"));
        }
        let mut data = Vec::new();
        let mut response = response;
        while let Some(chunk) = response
            .chunk()
            .await
            .map_err(|err| format!("{label}读取失败: {err}"))?
        {
            data.extend_from_slice(&chunk);
            if data.len() > max_bytes {
                return Err(format!("{label}包超过大小上限"));
            }
        }
        Ok::<Vec<u8>, String>(data)
    };

    tokio::time::timeout(timeout, attempt)
        .await
        .map_err(|_| format!("{label}下载超时（{}ms）", timeout.as_millis()))?
}

#[cfg(test)]
fn zip_with_method(files: &[(&str, &[u8])], method: u16) -> Vec<u8> {
    use std::io::Write as _;

    let mut local = Vec::new();
    let mut central = Vec::new();
    let mut offset = 0u32;
    for (name, data) in files {
        let name_bytes = name.as_bytes();
        let crc = crc32fast::hash(data);
        let body = if method == 8 {
            let mut encoder =
                flate2::write::DeflateEncoder::new(Vec::new(), flate2::Compression::default());
            encoder.write_all(data).unwrap();
            encoder.finish().unwrap()
        } else {
            data.to_vec()
        };
        let mut header = Vec::with_capacity(30);
        header.extend_from_slice(&0x0403_4B50u32.to_le_bytes());
        header.extend_from_slice(&20u16.to_le_bytes());
        header.extend_from_slice(&0u16.to_le_bytes()); // flags
        header.extend_from_slice(&method.to_le_bytes());
        header.extend_from_slice(&0u16.to_le_bytes());
        header.extend_from_slice(&0u16.to_le_bytes());
        header.extend_from_slice(&crc.to_le_bytes());
        header.extend_from_slice(&(body.len() as u32).to_le_bytes());
        header.extend_from_slice(&(data.len() as u32).to_le_bytes());
        header.extend_from_slice(&(name_bytes.len() as u16).to_le_bytes());
        header.extend_from_slice(&0u16.to_le_bytes());
        local.extend_from_slice(&header);
        local.extend_from_slice(name_bytes);
        local.extend_from_slice(&body);

        let mut entry = Vec::with_capacity(46);
        entry.extend_from_slice(&0x0201_4B50u32.to_le_bytes());
        entry.extend_from_slice(&20u16.to_le_bytes());
        entry.extend_from_slice(&20u16.to_le_bytes());
        entry.extend_from_slice(&0u16.to_le_bytes());
        entry.extend_from_slice(&method.to_le_bytes());
        entry.extend_from_slice(&0u16.to_le_bytes());
        entry.extend_from_slice(&0u16.to_le_bytes());
        entry.extend_from_slice(&crc.to_le_bytes());
        entry.extend_from_slice(&(body.len() as u32).to_le_bytes());
        entry.extend_from_slice(&(data.len() as u32).to_le_bytes());
        entry.extend_from_slice(&(name_bytes.len() as u16).to_le_bytes());
        entry.extend_from_slice(&0u16.to_le_bytes());
        entry.extend_from_slice(&0u16.to_le_bytes());
        entry.extend_from_slice(&0u16.to_le_bytes());
        entry.extend_from_slice(&0u16.to_le_bytes());
        entry.extend_from_slice(&0u32.to_le_bytes());
        entry.extend_from_slice(&offset.to_le_bytes());
        central.extend_from_slice(&entry);
        central.extend_from_slice(name_bytes);
        offset += (header.len() + name_bytes.len() + body.len()) as u32;
    }
    let central_offset = local.len() as u32;
    let central_size = central.len() as u32;
    let mut eocd = Vec::with_capacity(22);
    eocd.extend_from_slice(&0x0605_4B50u32.to_le_bytes());
    eocd.extend_from_slice(&0u16.to_le_bytes());
    eocd.extend_from_slice(&0u16.to_le_bytes());
    eocd.extend_from_slice(&(files.len() as u16).to_le_bytes());
    eocd.extend_from_slice(&(files.len() as u16).to_le_bytes());
    eocd.extend_from_slice(&central_size.to_le_bytes());
    eocd.extend_from_slice(&central_offset.to_le_bytes());
    eocd.extend_from_slice(&0u16.to_le_bytes());
    local.extend_from_slice(&central);
    local.extend_from_slice(&eocd);
    local
}

#[cfg(test)]
pub(crate) fn stored_zip(files: &[(&str, &[u8])]) -> Vec<u8> {
    zip_with_method(files, 0)
}

#[cfg(test)]
pub(crate) fn deflated_zip(files: &[(&str, &[u8])]) -> Vec<u8> {
    zip_with_method(files, 8)
}
