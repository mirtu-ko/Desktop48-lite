// Umami 匿名上报（对照旧 Tauri 版 `renderer/src/utils/umami.ts`）。
//
// 旧版由页面里的 Umami 脚本提供 `window.umami.track`；NSH 没有 DOM/脚本注入，
// 这里直接按同一口径向 `https://log.v2ing.com/api/send` 发送同样的 payload：
// - 固定 `hostname: "Desktop48.native"`，与原版共用同一 website，看板按主机名区分版本；
// - 计费口径：pageview、自定义事件、每条事件属性各算 1 条配额，因此不带数字 ID（撑爆维度）
//   与恒定属性，高频事件只带低基数枚举 / 分桶；
// - 带 starName（房主名 / 成员名）的事件只有这几类：player:error 与 live:stall 是低频排障；
//   danmaku:send 是「谁家弹幕有人发」的唯一维度（只出现在个人直播，公演没有可写通道）；
//   member:detail_open 看「谁被点开」；image:view 看「谁家的图被看」；fanpai:* 看付费提问断在哪一步。
//   rooms:enter 每日按房间去重，保留 starName 作为唯一业务维度。
// 两个反直觉处：danmaku:room 的 attempt 只在命中 / 中断时报（跑满恒等于上限）；发言墙走 room:send_blocked。
// 开发构建（nsh run / nsh test）不上报，和旧版 `import.meta.env.DEV` 只打日志一致。

import { appInfo, locale, windowSize } from "nsh";

export const UMAMI_ENDPOINT = "https://log.v2ing.com/api/send";
export const UMAMI_WEBSITE_ID = "fb9582f4-983a-46ef-87a8-8e7393766bb5";
/** 页面走 file://，旧版把主机名固定成应用标识；与原版共用同一 website，Native 固定为 Desktop48.native。 */
export const REPORT_HOSTNAME = "Desktop48.native";

export interface UmamiPendingPayload {
  name?: string;
  data?: Record<string, string | number>;
  url: string;
  referrer: string;
}

export interface UmamiMeta {
  language: string;
  title: string;
  screen: string;
}

/** URL 里只保留低基数、可读的枚举值；liveId / member 等 ID 会撑爆 Pages 维度。 */
const PAGE_QUERY_ALLOWLIST = ["kind"];

export function sanitizePagePath(rawPath: string): string {
  const [pathname, search = ""] = (rawPath || "/").split("?");
  if (!search) return pathname || "/";
  const params = new URLSearchParams(search);
  for (const key of [...params.keys()]) {
    if (!PAGE_QUERY_ALLOWLIST.includes(key)) params.delete(key);
  }
  const kept = params.toString();
  const base = pathname || "/";
  return kept ? `${base}?${kept}` : base;
}

/** 一条待发送的上报（与旧版 PendingPayload 同形）。 */
let currentHashPath = "/lives";

export function currentAnalyticsPath(): string {
  return currentHashPath;
}

/** 数量类属性只上报分桶：原始条数会随单次操作波动，分桶足够回答规模分布。 */
export function countBucket(count: number): string {
  // 0 单独成桶：批量保存可能一张都没成功，归到 '1' 会把空操作算成有结果
  if (!Number.isFinite(count) || count <= 0) return "0";
  if (count <= 1) return "1";
  if (count <= 5) return "2-5";
  if (count <= 20) return "6-20";
  return "20+";
}

/** 观看时长只上报分桶：事件没有时长概念，分桶足够回答「点开就走」的比例。 */
export function durationBucket(seconds: number): string {
  if (seconds < 60) return "<1m";
  if (seconds < 300) return "1-5m";
  if (seconds < 900) return "5-15m";
  return "15m+";
}

/** 播放会话从未出画时的时长分桶：与「出画后不足 1 分钟」区分开。 */
export const DURATION_BUCKET_FAILED = "failed";

/**
 * 生成 `/api/send` 请求体。与 Umami 官方脚本 `track` 的默认参数同口径：
 * `type: "event"`，payload 带 website / screen / language / title / hostname / url / referrer，
 * 以及自定义事件的 name / data。
 */
export function buildUmamiBody(
  payload: UmamiPendingPayload,
  meta: UmamiMeta,
): {
  type: "event";
  payload: Record<string, string | number | Record<string, string | number>>;
} {
  const bodyPayload: Record<string, string | number | Record<string, string | number>> = {
    website: UMAMI_WEBSITE_ID,
    screen: meta.screen,
    language: meta.language,
    title: meta.title,
    hostname: REPORT_HOSTNAME,
    url: payload.url,
    referrer: payload.referrer,
  };
  if (payload.name) bodyPayload.name = payload.name;
  if (payload.data) bodyPayload.data = payload.data;
  return { type: "event", payload: bodyPayload };
}

function developmentBuild(): boolean {
  try {
    return appInfo().development;
  } catch {
    return true;
  }
}

function analyticsMeta(): UmamiMeta {
  let screen = "";
  try {
    const size = windowSize();
    screen = `${size.width}x${size.height}`;
  } catch {
    screen = "";
  }
  let language = "zh-CN";
  try {
    language = locale() || "zh-CN";
  } catch {
    // 保持默认
  }
  let title = "Desktop48 Native";
  try {
    title = appInfo().name || title;
  } catch {
    // 保持默认
  }
  return { language, title, screen };
}

let umamiCache = "";
let umamiDisabled = false;

async function sendPayload(payload: UmamiPendingPayload): Promise<void> {
  if (umamiDisabled) return;
  const body = JSON.stringify(buildUmamiBody(payload, analyticsMeta()));
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    "x-umami-website-id": UMAMI_WEBSITE_ID,
    "x-umami-hostname": REPORT_HOSTNAME,
  };
  if (umamiCache !== "") headers["x-umami-cache"] = umamiCache;
  try {
    const response = await fetch(UMAMI_ENDPOINT, {
      method: "POST",
      headers,
      body,
      credentials: "omit",
      keepalive: true,
    });
    if (!response.ok) return;
    const data = await response.json() as { cache?: unknown; disabled?: unknown } | null;
    if (data && typeof data === "object") {
      if (typeof data.cache === "string" && data.cache !== "") umamiCache = data.cache;
      if (data.disabled === true) umamiDisabled = true;
    }
  } catch {
    // 统计失败静默：匿名统计永远不能影响主流程
  }
}

function dispatch(payload: UmamiPendingPayload): void {
  if (developmentBuild() || umamiDisabled) return;
  void sendPayload(payload);
}

/**
 * 上报一次页面访问。path / referrer 不含 '#'，无上一页时 referrer 留空。
 * `updateCurrent = false` 供独立播放窗页面上报，不改主窗口当前路径。
 */
export function trackPage(path: string, referrer?: string, updateCurrent = true): void {
  if (!path) return;
  const clean = sanitizePagePath(path);
  if (updateCurrent) currentHashPath = clean;
  dispatch({
    url: `/#${clean}`,
    referrer: referrer ? `/#${sanitizePagePath(referrer)}` : "",
  });
}

/** 上报一条自定义事件。空串 / undefined 属性剔除，剔空后不带 data 字段。 */
export function trackEvent(
  name: string,
  data?: Record<string, string | number>,
  pagePath?: string,
): void {
  if (!name) return;
  const payloadData: Record<string, string | number> = {};
  for (const [key, value] of Object.entries(data ?? {})) {
    if (value !== "" && value !== undefined) payloadData[key] = value;
  }
  const path = pagePath ? sanitizePagePath(pagePath) : currentHashPath;
  dispatch({
    name,
    ...(Object.keys(payloadData).length > 0 ? { data: payloadData } : {}),
    url: `/#${path}`,
    referrer: "",
  });
}

/** 供测试：重置缓存与禁用态（不参与生产逻辑）。 */
export function resetAnalyticsStateForTest(): void {
  currentHashPath = "/lives";
  umamiCache = "";
  umamiDisabled = false;
}
