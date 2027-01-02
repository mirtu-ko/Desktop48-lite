/**
 * WebView 播放器孤岛：唯一一份参数化 HTML 模板。
 *
 * - live：内联 mpegts.js 播放本机 HTTP-FLV（避免 WKWebView worker 问题，enableWorker:false）；
 * - vod：内联 hls.js，回退原生 HLS / 原生 <video>（MP4）。
 *
 * 播放器库随应用打包，不依赖运行时 CDN；画面内状态层、自定义控制条、键盘/音量/旋转
 * 与消息上报共用同一套脚本。上报协议见 `./protocol`。
 */
import type { PlaybackDanmakuEntry } from "../features/live/playback-danmaku";

/**
 * 内联 HTML 的稳定来源：只用于 localStorage 等按 origin 隔离的状态。
 * 页面统一使用 HTTP 来源，以加载 127.0.0.1 上的播放器运行时并拉本机 HTTP-FLV；
 * HTTP 页面请求 HTTPS 媒体源不属于混合内容，回放同样可用。
 */
export const PLAYER_BASE_URL = "http://desktop48.invalid/";
export const PLAYER_LIVE_BASE_URL = "http://desktop48.invalid/";
const DEFAULT_PLAYER_RUNTIME_BASE_URL = "http://127.0.0.1:1/player";

/** 直播用 HTTP 页面来源以访问本机 HTTP-FLV；VOD 保持 HTTPS。 */
export function playerBaseUrl(mode: PlayerIslandMode): string {
  void mode;
  return PLAYER_LIVE_BASE_URL;
}

export type PlayerIslandMode = "live" | "vod";

/** 直播浮窗控制条所需的开播状态与聊天室能力。 */
export interface LivePlayerQualityOption {
  qn: number;
  label: string;
}

export interface LivePlayerIslandOptions {
  chatroom?: boolean;
  /** 是否有弹幕源（口袋聊天室或 B 站房间）：控制气泡层开关按钮，不表示可发送。 */
  danmaku?: boolean;
  startTimeMs?: number;
  onlineNum?: number;
  danmakuPlacement?: "video" | "left";
  danmakuShowBadges?: boolean;
  danmakuShowSkins?: boolean;
  streamSourceLabel?: string;
  streamSourceKind?: "pocket" | "bilibili";
  qualityLabel?: string;
  qualityOptions?: LivePlayerQualityOption[];
  qualityPreferredQn?: number | null;
  qualityMaxQn?: number | null;
}

/** 回放弹幕孤岛选项：条目由主进程下载、宿主解析后注入。 */
export interface PlaybackDanmakuIslandOptions {
  available: boolean;
  entries?: PlaybackDanmakuEntry[];
  loaded?: boolean;
  failed?: boolean;
  online?: number;
  startTimeMs?: number;
}

export interface PlayerIslandOptions {
  mode: PlayerIslandMode;
  url: string;
  title: string;
  /** 本地播放器运行时基址（由 Rust 媒体服务提供）。 */
  runtimeBaseUrl?: string;
  coverUrl?: string;
  liveType?: number;
  carouselUrls?: string[];
  carouselIntervalMs?: number;
  startMuted?: boolean;
  /** 浮窗宿主任务按钮：画进 WebView 内，与旋转控件同一行。 */
  floatTask?: "record" | "download";
  /** 仅直播模式使用：MiniControls 的 LIVE 状态段与弹幕/榜单开关。 */
  live?: LivePlayerIslandOptions;
  /** 仅回放模式使用：回放弹幕叠加层与“全部弹幕”面板。 */
  playbackDanmaku?: PlaybackDanmakuIslandOptions;
}

/** 直播 `<video>` 与电台视觉舞台共用的容器；电台保留隐藏媒体元素以承载音频/FLV 流。 */
function buildVodDanmakuHtml(): string {
  return '<div class="vod-danmaku" id="vodDanmaku">'
    + '<div class="vod-box" id="vodBox">'
    + '<div class="vod-top-bar" id="vodTopBar" hidden>'
    + '<button class="vod-top-btn" id="vodExpandBtn" type="button" title="展开全部弹幕">展开全部</button>'
    + '<button class="vod-top-btn vod-top-btn--icon" id="vodSearchOpenBtn" type="button" aria-label="搜索弹幕" title="搜索弹幕"><svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="11" cy="11" r="7"></circle><path d="m20 20-3.5-3.5"></path></svg></button>'
    + '</div>'
    + '<button class="vod-empty-expand" id="vodEmptyExpand" type="button" title="展开全部弹幕并搜索" hidden><svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="11" cy="11" r="7"></circle><path d="m20 20-3.5-3.5"></path></svg><span id="vodEmptyExpandText">全部弹幕 (0)</span></button>'
    + '<div class="vod-bubbles" id="vodBubbles"><div class="vod-bubbles-list" id="vodBubblesList"></div></div>'
    + '<button class="vod-return-pill" id="vodReturnPill" type="button" hidden>↓ 回到底部</button>'
    + '</div>'
    + '<div class="vod-all" id="vodAll" hidden>'
    + '<div class="vod-all-head">'
    + '<div class="vod-all-title"><span>全部弹幕</span><span class="vod-all-count" id="vodAllCount">0 条</span><button class="vod-all-close" id="vodAllClose" type="button" aria-label="收起面板" title="收起面板（Esc）">×</button></div>'
    + '<div class="vod-all-meta" id="vodAllMeta"></div>'
    + '<label class="vod-all-search"><svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="11" cy="11" r="7"></circle><path d="m20 20-3.5-3.5"></path></svg><input id="vodSearch" type="text" placeholder="搜索内容或用户名，点击结果可跳转"><button class="vod-search-clear" id="vodSearchClear" type="button" aria-label="清空搜索" hidden>×</button></label>'
    + '</div>'
    + '<div class="vod-all-body" id="vodAllBody"></div>'
    + '</div></div>';
}

function buildLiveDanmakuAndEffectsHtml(live: LivePlayerIslandOptions | null): string {
  const hasDanmaku = Boolean(live && (live.chatroom === true || live.danmaku === true));
  const streamHtml = hasDanmaku
    ? '<div class="live-danmaku" id="liveDanmaku">'
      + '<div class="live-danmaku__box" id="liveDmBox">'
      + '<div class="live-danmaku__top-bar" id="liveDmTopBar" hidden>'
      + '<button class="live-danmaku__top-btn" id="liveDmExpandBtn" type="button" title="展开全部弹幕">展开全部</button>'
      + '<button class="live-danmaku__top-btn live-danmaku__top-btn--icon" id="liveDmSearchOpenBtn" type="button" aria-label="搜索弹幕" title="搜索弹幕"><svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="11" cy="11" r="7"></circle><path d="m20 20-3.5-3.5"></path></svg></button>'
      + '</div>'
      + '<div class="live-danmaku__scroller" id="liveDmScroller"><div class="live-danmaku__list" id="liveDmList"></div></div>'
      + '<button class="live-danmaku__return-pill" id="liveDmReturnPill" type="button" hidden>↓ 回到底部</button>'
      + '<div class="live-danmaku__expanded" id="liveDmExpanded" hidden>'
      + '<div class="live-danmaku__head">'
      + '<div class="live-danmaku__title-row"><span class="live-danmaku__title">互动弹幕</span><span class="live-danmaku__count" id="liveDmAllCount">0 条</span><button class="live-danmaku__close" id="liveDmCloseBtn" type="button" aria-label="收起面板" title="收起面板（Esc）">×</button></div>'
      + '<label class="live-danmaku__search"><svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="11" cy="11" r="7"></circle><path d="m20 20-3.5-3.5"></path></svg><input id="liveDmSearch" type="text" placeholder="搜索本场弹幕内容或用户名 · 右键复制"><button class="live-danmaku__search-clear" id="liveDmSearchClear" type="button" aria-label="清空搜索" hidden>×</button></label>'
      + '</div>'
      + '<div class="live-danmaku__expanded-wrap"><div class="live-danmaku__expanded-body" id="liveDmAllBody"></div><button class="live-danmaku__return-pill live-danmaku__return-pill--expanded" id="liveDmAllReturnPill" type="button" hidden>↓ 回到底部</button></div>'
      + '</div>'
      + '</div></div>'
    : "";
  const effectsHtml = '<div class="entry-effect" id="entryEffect" aria-hidden="true"><div class="entry-effect__banner" id="entryEffectBanner"><div class="entry-effect__bg"><canvas id="entryEffectCanvas" class="entry-effect__canvas is-hidden"></canvas></div><div class="entry-effect__content" id="entryEffectContent"></div></div></div>'
    + '<div class="gift-effect" id="giftEffect" aria-hidden="true"><canvas id="giftEffectCanvas" class="gift-effect__canvas"></canvas></div>';
  return streamHtml + effectsHtml;
}

function buildFloatTaskHtml(task: "record" | "download"): string {
  const label = task === "download" ? "下载" : "录制";
  const icon = task === "download"
    ? '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3v12M7 10l5 5 5-5M4 20h16"></path></svg>'
    : '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 5h11a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2zM23 7l-7 5 7 5V7z"></path></svg>';
  return '<button class="float-task" id="floatTask" type="button" data-tone="' + task + '" aria-label="' + label + '" title="' + label + '">' + icon + '</button>';
}

function buildPlayerStageHtml(
  vod: boolean,
  coverUrl: string,
  liveType: number,
  carouselUrls: string[] = [],
  carouselIntervalMs = 5000,
  startMuted = true,
  live: LivePlayerIslandOptions | null = null,
  playbackDanmaku: PlaybackDanmakuIslandOptions | null = null,
  floatTask?: "record" | "download",
): string {
  const radio = liveType === 2;
  const muted = startMuted ? "muted " : "";
  const attrs = vod ? `playsinline ${muted}autoplay preload="metadata"` : `playsinline ${muted}autoplay`;
  const vodDanmaku = vod && playbackDanmaku?.available ? buildVodDanmakuHtml() : "";
  const liveOverlays = !vod ? buildLiveDanmakuAndEffectsHtml(live) : "";
  const floatTaskHtml = floatTask ? buildFloatTaskHtml(floatTask) : "";
  if (!radio) {
    return '<div class="stage"><video id="v" class="media" ' + attrs + '></video>' + vodDanmaku + liveOverlays + PLAYER_OVERLAY_HTML + PLAYER_ROTATION_HTML + floatTaskHtml + buildPlayerControlsHtml(vod, live, playbackDanmaku?.available === true) + PLAYER_HINT_HTML + '</div>';
  }
  const images = resolveLiveCarouselImages(liveType, coverUrl, carouselUrls);
  const interval = normalizeCarouselIntervalMs(carouselIntervalMs);
  const slides = images
    .map((image, index) => '<img class="radio-cover radio-slide' + (index === 0 ? " is-active" : "") + '" src="' + escapeLiveHtml(image) + '" alt="" draggable="false" onerror="this.style.display=\'none\'">')
    .join("");
  const visual = images.length > 0
    ? '<div class="radio-slides" data-interval="' + interval + '">' + slides + '</div>'
    : '<div class="radio-cover radio-fallback"><span>电台直播</span></div>';
  return '<div class="stage radio">' + visual + '<video id="v" class="media" ' + attrs + '></video>' + vodDanmaku + liveOverlays + PLAYER_OVERLAY_HTML + PLAYER_ROTATION_HTML + floatTaskHtml + buildPlayerControlsHtml(vod, live, playbackDanmaku?.available === true) + PLAYER_HINT_HTML + '</div>';
}

/** 直播/回放 WebView 共用的画面内状态层样式：加载态不挡控件，失败/阻止/结束态给出明确操作。 */
const PLAYER_OVERLAY_CSS = [
  '.stage{position:relative;flex:1;min-height:0;background:#000;display:flex;overflow:hidden}',
  '.stage .media{width:100%;height:100%;object-fit:contain;background:#000;display:block}',
  '.stage.radio{background:#17142b}',
  '.stage.radio .media{position:absolute;width:1px;height:1px;opacity:0;pointer-events:none}',
  '.radio-slides{position:absolute;inset:0;overflow:hidden}',
  '.radio-cover{position:absolute;inset:0;width:100%;height:100%;object-fit:cover;display:block}',
  '.radio-slide{opacity:0;transition:opacity .7s ease}',
  '.radio-slide.is-active{opacity:1}',
  '.radio-fallback{display:flex;align-items:center;justify-content:center;background:radial-gradient(circle at 30% 25%,#30265f,#17142b 72%);color:#b9aeea;font-size:13px;font-weight:600;letter-spacing:.12em}',
  '.stage.radio::after{content:"";position:absolute;inset:0;pointer-events:none;background:linear-gradient(180deg,rgba(23,20,43,0.18),rgba(23,20,43,0.04) 42%,rgba(12,9,24,0.62))}',
  '.stage:fullscreen{width:100vw;height:100vh;background:#000}',
  '.overlay{position:absolute;inset:0;z-index:4;display:none;align-items:center;justify-content:center;padding:14px;box-sizing:border-box;background:rgba(12,9,24,.64);text-align:center}',
  '.overlay.show{display:flex}.overlay.passive{pointer-events:none;background:rgba(12,9,24,.34)}',
  '.overlay-card{max-width:260px;display:flex;flex-direction:column;align-items:center;gap:7px;color:#f3f1fa}',
  '.overlay-card b{font-size:12px;font-weight:600}.overlay-card span{font-size:10.5px;line-height:15px;color:#c8c1df;word-break:break-word}',
  '.overlay-card button{border:0;border-radius:9px;background:#7467c7;color:#fff;font-size:11px;font-weight:600;padding:6px 12px;cursor:pointer}',
  '.overlay-card button[hidden]{display:none}',
  '.spinner{width:18px;height:18px;border:2px solid rgba(185,174,234,.3);border-top-color:#b9aeea;border-radius:50%;animation:spin .9s linear infinite}',
  '.spinner[hidden]{display:none}',
  '@keyframes spin{to{transform:rotate(360deg)}}',
].join("");

/** 共用音量记忆与键盘控制：M 静音、空格播放/暂停、F 全屏、方向键调节。 */
const PLAYER_SHARED_JS = [
  'var volumeKey="desktop48-player-volume";',
  'function restoreVolume(){try{var raw=localStorage.getItem(volumeKey);if(raw===null)return;var parsed=JSON.parse(raw);if(typeof parsed==="number"){if(isFinite(parsed)&&parsed>=0&&parsed<=1)v.volume=parsed;return}if(parsed&&typeof parsed==="object"){var vol=Number(parsed.volume);if(isFinite(vol)&&vol>=0&&vol<=1)v.volume=vol;if(parsed.muted===true)v.muted=true}}catch(e){var legacy=parseFloat(raw);if(isFinite(legacy)&&legacy>=0&&legacy<=1)v.volume=legacy}}',
  'function saveVolume(){try{localStorage.setItem(volumeKey,JSON.stringify({volume:Math.round(v.volume*100)/100,muted:!!v.muted}))}catch(e){}}',
  'v.addEventListener("volumechange",saveVolume);restoreVolume();',
  'var windowFullscreen=false;function isFullscreenActive(){return windowFullscreen||!!(document.fullscreenElement||document.webkitFullscreenElement)}function toggleFullscreen(){post("fullscreen-request",{})}window.__setWindowFullscreen=function(active){windowFullscreen=!!active;syncControls()};',
  'document.addEventListener("fullscreenchange",function(){post("fullscreen",{active:isFullscreenActive()})});',
  'document.addEventListener("webkitfullscreenchange",function(){post("fullscreen",{active:isFullscreenActive()})});',
  'document.addEventListener("keydown",function(e){var tag=(e.target&&e.target.tagName)||"";if(/INPUT|TEXTAREA|SELECT/.test(tag))return;if(e.ctrlKey||e.metaKey||e.altKey)return;var k=(e.key||"").toLowerCase();if(k==="m"){toggleMuteControl();e.preventDefault()}else if(k===" "){if(tag==="BUTTON")return;if(v.paused){if(!(v.ended&&!vodMode)){var p=v.play();if(p&&p.catch)p.catch(function(){})}}else{v.pause()}notifyHint(v.paused?"暂停":"播放");e.preventDefault()}else if(k==="f"){var fs=isFullscreenActive();notifyHint(fs?"退出全屏":"全屏");toggleFullscreen();e.preventDefault()}else if(k==="r"){rotateBy(e.shiftKey?-90:90);e.preventDefault()}else if(k==="0"){resetRotation();e.preventDefault()}else if(k==="arrowleft"&&isFinite(v.duration)&&v.duration>0){v.currentTime=Math.max(0,v.currentTime-5);notifyHint("快退 5s");e.preventDefault()}else if(k==="arrowright"&&isFinite(v.duration)&&v.duration>0){v.currentTime=Math.min(v.duration,v.currentTime+5);notifyHint("快进 5s");e.preventDefault()}else if(k==="arrowup"){adjustVolumeBy(0.05);e.preventDefault()}else if(k==="arrowdown"){adjustVolumeBy(-0.05);e.preventDefault()}});',
].join("");

/** 浮窗任务按钮（下载/录制）：与旋转控件同一行，点击通过消息交给宿主执行。 */
const PLAYER_FLOAT_TASK_JS = [
  'var floatTaskBtn=document.getElementById("floatTask");',
  'if(floatTaskBtn){var floatTaskDisabled=false;floatTaskBtn.addEventListener("click",function(){if(floatTaskDisabled)return;post("float-task",{task:floatTaskBtn.getAttribute("data-tone")==="record"?"record":"download"})});}',
  'window.__setFloatTask=function(active,disabled,visible,label){if(!floatTaskBtn)return;floatTaskDisabled=!!disabled;floatTaskBtn.disabled=floatTaskDisabled;floatTaskBtn.classList.toggle("is-active",!!active);floatTaskBtn.hidden=visible===false;floatTaskBtn.setAttribute("aria-label",label||(floatTaskBtn.getAttribute("data-tone")==="record"?"录制":"下载"));floatTaskBtn.title=floatTaskBtn.getAttribute("aria-label")};',
].join("");

/** 共用画面内状态层控制脚本，要求页面已包含 #overlay / #ov-title / #ov-detail / #ov-action / #spin。 */
const PLAYER_OVERLAY_JS = [
  'var ov=document.getElementById("overlay"),ovTitle=document.getElementById("ov-title"),ovDetail=document.getElementById("ov-detail"),ovAction=document.getElementById("ov-action"),spin=document.getElementById("spin");',
  'function showOverlay(title,detail,loading,actionLabel,onAction,passive){ovTitle.textContent=title;ovDetail.textContent=detail||"";spin.hidden=!loading;ov.classList.add("show");ov.classList.toggle("passive",!!passive);if(actionLabel){ovAction.hidden=false;ovAction.textContent=actionLabel;ovAction.onclick=function(){ov.classList.remove("show");if(onAction)onAction()}}else{ovAction.hidden=true;ovAction.onclick=null}}',
  'function hideOverlay(){ov.classList.remove("show")}',
].join("");

const PLAYER_OVERLAY_HTML = '<div id="overlay" class="overlay"><div class="overlay-card"><div id="spin" class="spinner"></div><b id="ov-title"></b><span id="ov-detail"></span><button id="ov-action" type="button" hidden></button></div></div>';

/** 共用画面底部控制条：播放/暂停、时间、进度（回放）、静音、音量滑杆、全屏。 */
const PLAYER_CONTROLS_CSS = [
  '.stage{--fp-step:calc((100vw - 320px)/880);--fp-btn:clamp(28px,calc(28px + 12 * var(--fp-step)),43.6px);--fp-icon:clamp(14px,calc(14px + 6 * var(--fp-step)),21.8px);--fp-font:clamp(11px,calc(11px + 2.5 * var(--fp-step)),14.25px);--fp-inset:clamp(7px,calc(7px + 5 * var(--fp-step)),13.5px);--ctrl-btn:clamp(25px,calc(25px + 9 * var(--fp-step)),34px);--ctrl-pad:clamp(2.5px,calc(2.5px + 2.5 * var(--fp-step)),5px);--ctrl-icon:clamp(14px,calc(14px + 6 * var(--fp-step)),20px);--ctrl-font:clamp(10px,calc(10px + 2.5 * var(--fp-step)),12.5px);--ctrl-gap:clamp(8px,calc(8px + 4 * var(--fp-step)),12px);--ctrl-inset:clamp(12px,calc(12px + 6 * var(--fp-step)),18px);--ctrl-track:clamp(5px,calc(5px + var(--fp-step)),6px);--ctrl-thumb:clamp(12px,calc(12px + 2 * var(--fp-step)),14px)}',
  '.controls{position:absolute;left:50%;bottom:var(--ctrl-gap);z-index:20;display:flex;align-items:center;min-width:0;max-width:calc(100% - 2 * var(--ctrl-inset));padding:var(--ctrl-pad) clamp(7px,calc(7px + 5 * var(--fp-step)),12px);border-radius:999px;background:rgba(18,16,28,0.82);box-shadow:inset 0 0 0 1px rgba(255,255,255,0.16);color:#fff;transform:translateX(-50%);transition:opacity .22s ease,transform .22s ease}',
  '.controls.is-vod{width:min(calc(100% - 2 * var(--ctrl-inset)),540px)}',
  '.controls.is-hidden{opacity:0;pointer-events:none;transform:translate(-50%,6px)}',
  '.stage.is-cursor-hidden{cursor:none}',
  '.controls button:focus-visible,.controls input:focus-visible{outline:2px solid rgba(185,174,234,.95);outline-offset:2px}',
  '.controls *{box-sizing:border-box}',
  '.controls [hidden]{display:none!important}',
  '.controls button{display:inline-flex;align-items:center;justify-content:center;flex-shrink:0;width:var(--ctrl-btn);height:var(--ctrl-btn);padding:0;border:0;border-radius:50%;font-family:inherit;font-size:var(--ctrl-icon);font-variant-numeric:tabular-nums;color:#fff;background:transparent;cursor:pointer;transition:background .2s ease,color .2s ease,transform .1s ease}',
  '.controls button:hover{background:rgba(255,255,255,0.14)}',
  '.controls button:active{transform:scale(.92)}',
  '.controls button:disabled{opacity:.4;cursor:default;transform:none}',
  '.controls svg{display:block;width:1em;height:1em;fill:none;stroke:currentColor;stroke-width:2;stroke-linecap:round;stroke-linejoin:round}',
  '.controls .time{flex:0 1 auto;min-width:0;margin-right:clamp(2px,calc(2px + 2 * var(--fp-step)),4px);font-size:var(--ctrl-font);font-variant-numeric:tabular-nums;color:rgba(255,255,255,0.85);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
  '.controls .seek-wrap{position:relative;flex:1 1 120px;min-width:0;display:flex;align-items:center;margin:0 clamp(4px,calc(4px + 2 * var(--fp-step)),6px)}',
  '.controls .seek{width:100%;min-width:0;height:auto;margin:0;cursor:pointer;-webkit-appearance:none;appearance:none;background:transparent}',
  '.controls .seek::-webkit-slider-runnable-track{height:var(--ctrl-track);border-radius:999px;background:linear-gradient(to right,#ec4899,#7467c7 var(--fill,0%),rgba(255,255,255,0.22) var(--fill,0%))}',
  '.controls .seek::-webkit-slider-thumb{-webkit-appearance:none;box-sizing:border-box;width:var(--ctrl-thumb);height:var(--ctrl-thumb);margin-top:calc((var(--ctrl-track) - var(--ctrl-thumb))/2);border-radius:50%;background:#fff;border:clamp(2px,calc(2px + .5 * var(--fp-step)),2.5px) solid #ec4899;box-shadow:0 0 8px rgba(236,72,153,0.45);transition:transform .14s ease}',
  '.controls .seek:hover::-webkit-slider-thumb,.controls .seek:active::-webkit-slider-thumb{transform:scale(1.15)}',
  '.controls .seek-tip{position:absolute;left:var(--tip-x,50%);bottom:calc(100% + 10px);transform:translateX(-50%);padding:2px 8px;border-radius:999px;background:rgba(18,16,28,0.82);box-shadow:inset 0 0 0 1px rgba(255,255,255,0.16);font-size:var(--ctrl-font);font-variant-numeric:tabular-nums;color:#fff;white-space:nowrap;pointer-events:none;z-index:32}',
  '.controls .rate-wrap,.controls .volume-wrap{position:relative;flex-shrink:0}',
  '.controls .rate-btn{width:auto;min-width:var(--ctrl-btn);padding:0 clamp(5px,calc(5px + 2 * var(--fp-step)),7px);border-radius:999px;font-size:var(--ctrl-font);font-weight:600}',
  '.controls .rate-btn.is-open,.controls .volume-wrap .ctrl-btn.is-open{background:rgba(255,255,255,0.14)}',
  '.controls .rate-btn.is-active{color:#ec4899}',
  '.controls .rate-menu{position:absolute;left:50%;bottom:calc(100% + 2px);transform:translateX(-50%);display:flex;flex-direction:column;gap:2px;padding:clamp(4px,calc(4px + var(--fp-step)),5px);border-radius:clamp(10px,calc(10px + 2 * var(--fp-step)),12px);background:rgba(18,16,28,0.82);box-shadow:inset 0 0 0 1px rgba(255,255,255,0.16);z-index:30}',
  '.controls .rate-option{width:auto;height:auto;padding:clamp(3px,calc(3px + var(--fp-step)),4px) clamp(9px,calc(9px + 2 * var(--fp-step)),11px);border-radius:6px;font-size:var(--ctrl-font);font-variant-numeric:tabular-nums;color:rgba(255,255,255,0.86);background:transparent;line-height:1.2;white-space:nowrap}',
  '.controls .rate-option:hover{color:#fff;background:rgba(255,255,255,0.14)}',
  '.controls .rate-option.is-current{font-weight:600;color:#ec4899;background:rgba(255,255,255,0.1)}',
  '.controls .volume-pop{position:absolute;left:50%;bottom:calc(100% + 2px);transform:translateX(-50%);display:flex;justify-content:center;padding:clamp(4px,calc(4px + var(--fp-step)),5px);border-radius:clamp(8px,calc(8px + 2 * var(--fp-step)),10px);background:rgba(18,16,28,0.82);box-shadow:inset 0 0 0 1px rgba(255,255,255,0.16);z-index:30}',
  '.controls .volume-track{display:flex;align-items:center;justify-content:center;width:clamp(16px,calc(16px + 4 * var(--fp-step)),20px);height:clamp(84px,calc(84px + 20 * var(--fp-step)),104px);cursor:pointer}',
  '.controls .vol{width:100%;height:100%;margin:0;writing-mode:vertical-lr;direction:rtl;-webkit-appearance:none;appearance:none;background:transparent;cursor:pointer}',
  '.controls .vol::-webkit-slider-runnable-track{width:var(--ctrl-track);height:100%;border-radius:999px;background:linear-gradient(to top,#ec4899,#7467c7 var(--fill,0%),rgba(255,255,255,0.22) var(--fill,0%))}',
  '.controls .vol::-webkit-slider-thumb{-webkit-appearance:none;box-sizing:border-box;width:var(--ctrl-thumb);height:var(--ctrl-thumb);margin-left:calc((var(--ctrl-track) - var(--ctrl-thumb))/2);border-radius:50%;background:#fff;border:clamp(2px,calc(2px + .5 * var(--fp-step)),2.5px) solid #ec4899;box-shadow:0 0 8px rgba(236,72,153,0.45);transition:transform .14s ease}',
  '.controls .vol:hover::-webkit-slider-thumb,.controls .vol:active::-webkit-slider-thumb{transform:scale(1.15)}',
  '.rotation-controls{position:absolute;top:var(--fp-inset);right:calc(var(--fp-inset) + 38px);z-index:23;display:flex;align-items:center;overflow:hidden;border-radius:999px;background:rgba(18,16,28,0.82);box-shadow:inset 0 0 0 1px rgba(255,255,255,0.16)}',
  '.rotation-controls[hidden]{display:none}',
  '.rotation-controls .rotate-btn{display:inline-flex;align-items:center;justify-content:center;width:var(--fp-btn);height:var(--fp-btn);padding:0;border:0;border-radius:0;background:transparent;color:#fff;font-family:inherit;font-size:var(--fp-icon);font-variant-numeric:tabular-nums;cursor:pointer;transition:background .18s ease,color .18s ease,transform .1s ease}',
  '.rotation-controls .rotate-btn + .rotate-btn{border-left:1px solid rgba(255,255,255,0.14)}',
  '.rotation-controls .rotate-btn:hover{background:rgba(255,255,255,0.14)}',
  '.rotation-controls .rotate-btn:active{transform:scale(.92)}',
  '.rotation-controls .rotate-btn svg{display:block;width:1em;height:1em;fill:none;stroke:currentColor;stroke-width:2;stroke-linecap:round;stroke-linejoin:round}',
  '.rotation-controls .rotate-angle{min-width:calc(var(--fp-btn) + 4px);font-size:var(--fp-font);font-weight:500}',
  '.rotation-controls .rotate-angle.is-zero{color:rgba(255,255,255,0.35);cursor:default}',
  '.rotation-controls .rotate-angle.is-zero:hover{background:transparent}',
  '.rotation-controls .rotate-angle.is-zero:active{transform:none}',
  '.float-task{position:absolute;top:calc(var(--fp-inset) + max(0px, (var(--fp-btn) - 32px) / 2));right:var(--fp-inset);z-index:23;display:inline-flex;align-items:center;justify-content:center;width:32px;height:32px;padding:0;border:1px solid rgba(255,255,255,0.16);border-radius:999px;background:rgba(15,17,26,0.68);color:#7dd8a4;cursor:pointer;transition:background .18s ease,color .18s ease,transform .1s ease,opacity .18s ease}',
  '.float-task[data-tone="record"]{color:#ff8fa3}',
  '.float-task:hover{background-image:linear-gradient(rgba(255,255,255,0.12),rgba(255,255,255,0.12));transform:scale(1.05)}',
  '.float-task[data-tone="download"]:hover{color:#34c07c}',
  '.float-task[data-tone="record"]:hover{color:#ff5c7a}',
  '.float-task:active{transform:scale(.95)}',
  '.float-task:disabled{opacity:.55;cursor:default;transform:none}',
  '.float-task[hidden]{display:none!important}',
  '.float-task.is-active{color:#fff}',
  '.float-task.is-active[data-tone="download"]{background:#34c07c}',
  '.float-task.is-active[data-tone="record"]{background:#ff5c7a}',
  '.float-task svg{display:block;width:16px;height:16px;fill:none;stroke:currentColor;stroke-width:2;stroke-linecap:round;stroke-linejoin:round}',
  '.shortcut-hint{position:absolute;left:50%;bottom:clamp(48px,calc(48px + 18 * var(--fp-step)),66px);z-index:31;max-width:calc(100% - 20px);transform:translate(-50%,4px);padding:clamp(3px,calc(3px + var(--fp-step)),4px) clamp(9px,calc(9px + 3 * var(--fp-step)),12px);border-radius:6px;background:rgba(18,16,28,0.82);box-shadow:inset 0 0 0 1px rgba(255,255,255,0.16);color:#fff;font-size:var(--ctrl-font);font-variant-numeric:tabular-nums;line-height:1.4;opacity:0;pointer-events:none;transition:opacity .18s ease,transform .18s ease;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
  '.shortcut-hint.show{opacity:1;transform:translate(-50%,0)}',
  '.controls .live-leading{display:inline-flex;align-items:center;min-width:0;flex:0 1 auto;gap:clamp(3px,calc(3px + 2 * var(--fp-step)),5px);margin-right:clamp(2px,calc(2px + var(--fp-step)),4px)}',
  '.controls .live-lead-btn{width:clamp(23px,calc(23px + 7 * var(--fp-step)),30px);height:clamp(23px,calc(23px + 7 * var(--fp-step)),30px);font-size:clamp(13px,calc(13px + 4 * var(--fp-step)),17px)}',
  '.controls .live-lead-btn.is-on{color:#ec4899}',
  '.controls .danmaku-send-toggle.is-on{background:#e11d48;color:#fff}',
  '.controls .danmaku-send-toggle.is-on:hover{background:#f43f5e}',
  '.controls .rank-toggle.is-on{color:#f7ba2a}',
  '.controls .danmaku-float-toggle.is-on{color:#ec4899}',
  '.controls .live-status{display:inline-flex;align-items:center;min-width:0;flex:0 1 auto;gap:clamp(4px,calc(4px + 2 * var(--fp-step)),6px);padding:clamp(2px,calc(2px + 2 * var(--fp-step)),4px) clamp(7px,calc(7px + 4 * var(--fp-step)),10px);border-radius:999px;background:rgba(255,255,255,0.10);color:rgba(255,255,255,0.9);font-size:clamp(10px,calc(10px + 1.5 * var(--fp-step)),11.5px);line-height:1.3;white-space:nowrap;overflow:hidden}',
  '.controls .live-dot{width:clamp(7px,calc(7px + 2 * var(--fp-step)),9px);height:clamp(7px,calc(7px + 2 * var(--fp-step)),9px);flex:0 0 auto;border-radius:50%;background:#f43f5e;animation:live-pulse 1.6s ease-in-out infinite}',
  '.controls .live-label{font-weight:700;flex:0 0 auto;letter-spacing:.02em}',
  '.controls .live-elapsed{font-variant-numeric:tabular-nums;flex:0 0 auto;opacity:.9}',
  '.controls .live-online{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;opacity:.82}',
  '.controls .live-source{flex:0 0 auto;padding:1px 5px;border-radius:4px;background:rgba(255,255,255,0.12);font-size:clamp(9px,calc(9px + 1 * var(--fp-step)),10.5px);opacity:.9;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
  '.controls .live-source.is-bilibili{color:#ff9ccf;background:rgba(251,114,153,0.16)}',
  '.controls .live-danmaku-hint{flex:0 1 auto;min-width:0;padding-left:2px;font-size:clamp(9px,calc(9px + 1 * var(--fp-step)),10.5px);opacity:.7;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
  '.controls .mini-quality{position:relative;flex-shrink:0}',
  '.controls .mini-quality-btn{width:auto;min-width:0;padding:0 clamp(5px,calc(5px + 2 * var(--fp-step)),7px);border-radius:999px;font-size:clamp(10px,calc(10px + 1.5 * var(--fp-step)),11.5px);font-weight:600;color:rgba(255,255,255,0.86);gap:2px}',
  '.controls .mini-quality-btn.is-open,.controls .mini-quality-btn:hover{background:rgba(255,255,255,0.14)}',
  '.controls .mini-quality-btn.is-active{color:#f472b6}',
  '.controls .mini-quality-btn:disabled{opacity:.5;cursor:default}',
  '.controls .mini-quality-chevron{width:10px;height:10px;transition:transform .15s ease}',
  '.controls .mini-quality-btn.is-open .mini-quality-chevron{transform:rotate(180deg)}',
  '.controls .mini-quality-panel{position:absolute;left:50%;bottom:calc(100% + 4px);transform:translateX(-50%);display:flex;flex-direction:column;gap:2px;max-height:220px;overflow-y:auto;padding:4px 5px;border-radius:10px;background:rgba(18,16,28,0.90);box-shadow:inset 0 0 0 1px rgba(255,255,255,0.16);z-index:35}',
  '.controls .mini-quality-panel[hidden]{display:none!important}',
  '.controls .mini-quality-option{width:auto;height:auto;padding:3px 10px;border-radius:6px;background:transparent;color:rgba(255,255,255,0.86);font-size:clamp(10px,calc(10px + 1.5 * var(--fp-step)),11.5px);white-space:nowrap}',
  '.controls .mini-quality-option:hover{background:rgba(255,255,255,0.14);color:#fff}',
  '.controls .mini-quality-option.is-current{font-weight:600;color:#f472b6;background:rgba(255,255,255,0.10)}',
  '.controls .mini-quality-option:disabled{opacity:.32;cursor:not-allowed}',
  '@keyframes live-pulse{0%,100%{opacity:1;transform:scale(1)}50%{opacity:.45;transform:scale(.82)}}',
  '@media (prefers-reduced-motion:reduce){.controls,.shortcut-hint,.controls button,.controls .seek::-webkit-slider-thumb,.controls .vol::-webkit-slider-thumb{transition:none}.controls .live-dot{animation:none}}',
].join("");

/** 回放常驻弹幕流与「全部弹幕」面板 + 直播常驻弹幕流 / 勋章 / 气泡皮肤 / PAG 进场与全屏礼物特效层。 */
const VOD_DANMAKU_CSS = [
  '.vod-danmaku{position:absolute;top:10px;bottom:46px;left:14px;right:auto;width:min(90%,37em);z-index:10;display:flex;flex-direction:column;justify-content:flex-end;align-items:flex-start;pointer-events:none;transition:bottom .22s ease}',
  '.vod-danmaku.is-floating{left:10px;right:10px;width:auto}',
  '.vod-danmaku.is-all .vod-box{display:none}',
  '.vod-box{position:relative;display:flex;flex-direction:column;justify-content:flex-end;width:min(100%,34em);max-width:100%;max-height:min(46%,calc(100% - 36px));min-height:0}',
  '.vod-box:hover .vod-top-bar,.vod-box.is-history .vod-top-bar{opacity:1;pointer-events:auto;transform:translateY(0)}',
  '.vod-top-bar,.live-danmaku__top-bar{position:absolute;left:0;bottom:calc(100% + 4px);z-index:3;display:inline-flex;align-items:center;gap:2px;padding:2px;border-radius:999px;background:rgba(18,16,28,0.82);box-shadow:inset 0 0 0 1px rgba(255,255,255,0.16);opacity:0;pointer-events:none;transform:translateY(3px);transition:opacity .15s ease,transform .15s ease}',
  '.vod-top-bar[hidden],.live-danmaku__top-bar[hidden],.vod-empty-expand[hidden],.vod-return-pill[hidden],.live-danmaku__return-pill[hidden],.vod-search-clear[hidden],.live-danmaku__search-clear[hidden],.live-danmaku__expanded[hidden],.live-danmaku[hidden]{display:none!important}',
  '.vod-top-bar::after,.live-danmaku__top-bar::after{content:"";position:absolute;left:0;right:0;top:100%;height:6px}',
  '.vod-top-btn,.live-danmaku__top-btn{border:0;border-radius:999px;padding:3px 9px;background:transparent;color:rgba(255,255,255,0.88);font:inherit;font-size:11px;font-weight:500;cursor:pointer;display:inline-flex;align-items:center;justify-content:center}',
  '.vod-top-btn:hover,.live-danmaku__top-btn:hover{background:rgba(255,255,255,0.14);color:#fff}',
  '.vod-top-btn--icon,.live-danmaku__top-btn--icon{padding:4px 6px}',
  '.vod-top-btn svg,.live-danmaku__top-btn svg,.vod-empty-expand svg,.live-danmaku__search svg{width:12px;height:12px;fill:none;stroke:currentColor;stroke-width:2;stroke-linecap:round;stroke-linejoin:round}',
  '.vod-empty-expand{align-self:flex-start;display:inline-flex;align-items:center;gap:5px;border:0;border-radius:999px;padding:4px 10px;background:rgba(18,16,28,0.78);box-shadow:inset 0 0 0 1px rgba(255,255,255,0.16);color:rgba(255,255,255,0.86);font:inherit;font-size:11px;cursor:pointer;pointer-events:auto}',
  '.vod-empty-expand:hover{background:rgba(28,24,44,0.9);color:#fff}',
  '.vod-bubbles,.live-danmaku__scroller{min-height:0;max-height:100%;width:100%;overflow-y:auto;overflow-x:hidden;scrollbar-width:none;pointer-events:auto}',
  '.vod-bubbles::-webkit-scrollbar,.live-danmaku__scroller::-webkit-scrollbar{display:none}',
  '.vod-bubbles.is-empty,.live-danmaku__scroller.is-empty{pointer-events:none}',
  '.vod-bubbles.has-top-fade,.live-danmaku__scroller.has-top-fade{-webkit-mask-image:linear-gradient(180deg,transparent 0,#000 18px);mask-image:linear-gradient(180deg,transparent 0,#000 18px)}',
  '.vod-bubbles-list,.live-danmaku__list{display:flex;flex-direction:column;align-items:flex-start;gap:4px;width:100%}',
  '.vod-row,.live-danmaku__row{display:flex;align-items:center;gap:5px;max-width:100%}',
  '.vod-bubble,.danmaku-bubble{max-width:min(100%,28em);padding:4px .65em;border-radius:1.25em;background:rgba(15,17,26,0.72);box-shadow:inset 0 0 0 1px rgba(255,255,255,0.15);color:rgba(255,255,255,0.9);font-size:1em;line-height:1.38;word-break:break-word;overflow-wrap:break-word;box-sizing:border-box}',
  '.vod-danmaku.is-floating .vod-bubble,.live-danmaku.is-plain .danmaku-bubble{background:transparent!important;box-shadow:none!important;padding:2px 0!important;border-radius:0!important;border-image:none!important;text-shadow:0 1px 2px rgba(0,0,0,0.85)}',
  '.danmaku-bubble.is-self{background:rgba(116,103,199,0.34);box-shadow:inset 0 0 0 1px rgba(185,174,234,0.48)}',
  '.danmaku-bubble.is-entry{background:linear-gradient(90deg,rgba(116,103,199,0.32),rgba(236,72,153,0.18));box-shadow:inset 0 0 0 1px rgba(255,255,255,0.18)}',
  '.danmaku-bubble.has-skin{background-color:transparent;box-shadow:none;border-radius:0;color:var(--dm-skin-text,#fff)}',
  '.danmaku-bubble.has-skin .danmaku-author{color:var(--dm-skin-nick,#fff)}',
  '.vod-bubble-author,.danmaku-author{color:#a89ef0;font-weight:600;margin-right:.25em}',
  '.danmaku-author--gift{color:#ffd479}',
  '.danmaku-author--system{color:rgba(255,255,255,0.65)}',
  '.danmaku-author--ranked{color:#ffd479}',
  '.vod-bubble-text,.danmaku-text{min-width:0;overflow-wrap:break-word;word-break:break-word}',
  '.danmaku-emote{display:inline-block;height:1.35em;width:auto;vertical-align:-0.26em;margin:0 1px}',
  '.vod-row-actions,.danmaku-bubble__actions{display:inline-flex;align-items:center;gap:3px;flex-shrink:0;opacity:0;pointer-events:none;transition:opacity .14s ease}',
  '.vod-row:hover .vod-row-actions,.live-danmaku__row:hover .danmaku-bubble__actions{opacity:1;pointer-events:auto}',
  '.vod-row-action,.danmaku-bubble__action{border:0;border-radius:999px;padding:2px 7px;background:rgba(18,16,28,0.84);box-shadow:inset 0 0 0 1px rgba(255,255,255,0.18);color:rgba(255,255,255,0.86);font:inherit;font-size:10px;line-height:1.35;cursor:pointer;white-space:nowrap}',
  '.vod-row-action:hover,.danmaku-bubble__action:hover{background:rgba(255,255,255,0.18);color:#fff}',
  '.danmaku-bubble__action--plus{color:#f9a8d4}',
  '.vod-row-copied,.danmaku-bubble__copied{flex-shrink:0;padding:2px 7px;border-radius:999px;background:rgba(16,185,129,0.24);color:#a7f3d0;font-size:10px;line-height:1.35;white-space:nowrap}',
  '.vod-return-pill,.live-danmaku__return-pill{align-self:flex-start;margin-top:5px;border:0;border-radius:999px;padding:3px 10px;background:rgba(18,16,28,0.88);box-shadow:inset 0 0 0 1px rgba(255,255,255,0.2);color:rgba(255,255,255,0.9);font:inherit;font-size:11px;font-weight:500;cursor:pointer;pointer-events:auto}',
  '.vod-return-pill.has-unread,.live-danmaku__return-pill.has-unread{background:linear-gradient(135deg,#ec4899,#7467c7);box-shadow:0 3px 10px rgba(116,103,199,0.4);color:#fff}',
  '.vod-all,.live-danmaku__expanded{position:relative;z-index:3;width:min(100%,520px);max-height:100%;display:flex;flex-direction:column;overflow:hidden;border-radius:12px;background:rgba(15,17,26,0.88);box-shadow:inset 0 0 0 1px rgba(255,255,255,0.16);color:#fff;pointer-events:auto}',
  '.vod-all{position:absolute;left:0;bottom:0}',
  '.vod-all[hidden]{display:none}',
  '.vod-all-head,.live-danmaku__head{display:flex;flex-direction:column;gap:5px;padding:8px 10px;border-bottom:1px solid rgba(255,255,255,0.12)}',
  '.vod-all-title,.live-danmaku__title-row{display:flex;align-items:center;gap:6px;font-size:12px;font-weight:600}',
  '.vod-all-count,.live-danmaku__count{font-size:11px;font-weight:400;color:rgba(255,255,255,0.72)}',
  '.vod-all-close,.live-danmaku__close{margin-left:auto;width:20px;height:20px;border:0;border-radius:50%;background:rgba(255,255,255,0.08);color:rgba(255,255,255,0.8);font-size:13px;line-height:1;cursor:pointer;display:inline-flex;align-items:center;justify-content:center}',
  '.vod-all-close:hover,.live-danmaku__close:hover{background:rgba(255,255,255,0.18);color:#fff}',
  '.vod-all-meta{font-size:10px;color:rgba(255,255,255,0.56);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
  '.vod-all-search,.live-danmaku__search{display:flex;align-items:center;gap:5px;height:26px;padding:0 8px;border-radius:999px;background:rgba(255,255,255,0.10)}',
  '.vod-all-search svg{width:12px;height:12px;flex:none;fill:none;stroke:rgba(255,255,255,0.68);stroke-width:2;stroke-linecap:round;stroke-linejoin:round}',
  '.vod-all-search input,.live-danmaku__search input{flex:1;min-width:0;height:100%;border:0;outline:none;background:transparent;color:#fff;font:inherit;font-size:11px}',
  '.vod-all-search input::placeholder,.live-danmaku__search input::placeholder{color:rgba(255,255,255,0.46)}',
  '.vod-search-clear,.live-danmaku__search-clear{border:0;background:transparent;color:rgba(255,255,255,0.65);font-size:13px;cursor:pointer;padding:0 2px;line-height:1}',
  '.vod-all-body,.live-danmaku__expanded-body{min-height:0;overflow-y:auto;padding:4px 6px 8px;scrollbar-width:thin}',
  '.live-danmaku__expanded-wrap{position:relative;display:flex;flex-direction:column;min-height:0;flex:1}',
  '.live-danmaku__return-pill--expanded{position:absolute;right:10px;bottom:8px;margin-top:0}',
  '.vod-all-spacer,.live-danmaku__spacer{width:100%;flex:none;pointer-events:none}',
  '.vod-all-row,.live-danmaku__expanded-row{display:flex;align-items:flex-start;gap:6px;padding:4px 6px;border-radius:6px;font-size:12px;line-height:17px;cursor:pointer}',
  '.live-danmaku__expanded-row{cursor:default}',
  '.vod-all-row:hover,.live-danmaku__expanded-row:hover{background:rgba(255,255,255,0.10)}',
  '.vod-all-row.is-current-flash{animation:vod-current-flash 1.2s ease-out}',
  '@keyframes vod-current-flash{0%{background:rgba(236,72,153,0.40)}100%{background:rgba(255,255,255,0)}}',
  '@media (prefers-reduced-motion:reduce){.vod-all-row.is-current-flash{animation:none;background:rgba(236,72,153,0.20)}}',
  '.vod-all-author{flex-shrink:0;max-width:8em;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:#c7b9ff}',
  '.vod-all-text,.live-danmaku__expanded-main{flex:1;min-width:0;overflow-wrap:break-word;word-break:break-word;color:rgba(255,255,255,0.86)}',
  '.vod-all-time,.live-danmaku__expanded-time{flex-shrink:0;padding-top:1px;font-size:10px;font-variant-numeric:tabular-nums;color:rgba(255,255,255,0.5)}',
  '.live-danmaku__expanded-trail{display:inline-flex;align-items:center;gap:5px;flex-shrink:0}',
  '.live-danmaku__expanded-plus{border:0;border-radius:999px;padding:1px 6px;background:rgba(236,72,153,0.22);color:#f9a8d4;font:inherit;font-size:10px;cursor:pointer;opacity:0;transition:opacity .12s ease}',
  '.live-danmaku__expanded-row:hover .live-danmaku__expanded-plus{opacity:1}',
  '.vod-all-divider{display:flex;align-items:center;gap:8px;margin:4px 6px;font-size:10px;color:#f472b6}',
  '.vod-all-divider::before,.vod-all-divider::after{content:"";flex:1;height:1px;background:rgba(244,114,182,0.36)}',
  '.vod-all-hint,.live-danmaku__hint{padding:14px 8px;text-align:center;font-size:11px;color:rgba(255,255,255,0.55)}',
  '.controls .danmaku-mode-btn.is-active{color:#ec4899;background:rgba(255,255,255,0.14)}',
  /* LiveDanmakuStream 容器与内联等级牌/粉丝牌/名牌/进场横幅 */
  '.live-danmaku{position:absolute;top:10px;left:10px;bottom:56px;z-index:10;width:min(90%,37em);display:flex;flex-direction:column;justify-content:flex-end;align-items:flex-start;pointer-events:none;transition:bottom .22s ease}',
  '.live-danmaku.is-compact .danmaku-bubble{padding:3px .58em;border-radius:1em}',
  '.live-danmaku__box{position:relative;display:flex;flex-direction:column;justify-content:flex-end;width:min(100%,34em);max-width:100%;max-height:min(45%,calc(100% - 36px));min-height:0}',
  '.live-danmaku__box.is-expanded{max-height:min(88%,calc(100% - 12px));width:min(100%,520px)}',
  '.live-danmaku__box:hover .live-danmaku__top-bar,.live-danmaku__box.is-history .live-danmaku__top-bar{opacity:1;pointer-events:auto;transform:translateY(0)}',
  '.danmaku-prefix{display:inline-flex;align-items:center;gap:.22em;margin-right:.32em;vertical-align:middle;transform:translateY(-0.06em)}',
  '.dm-level{flex:none;display:inline-flex;align-items:center;justify-content:center;gap:.18em;box-sizing:border-box;min-width:1.9em;height:1.56em;padding:0 .42em 0 .28em;border-radius:999px;background:linear-gradient(135deg,#5ca9ff 0%,#3f78e0 100%);box-shadow:0 1px 2px rgba(0,0,0,0.28),inset 0 1px 0 rgba(255,255,255,0.28);color:#fff;font-size:.68em;font-weight:700;font-variant-numeric:tabular-nums;line-height:1;text-shadow:0 1px 1px rgba(0,0,0,0.25)}',
  '.dm-level.is-tier-purple{background:linear-gradient(135deg,#9d7dff 0%,#6f4ad8 100%)}',
  '.dm-level.is-tier-gold{background:linear-gradient(135deg,#f6be52 0%,#d9821f 100%)}',
  '.dm-level svg{width:.85em;height:.85em;opacity:.92;flex:none}',
  '.sender-badges{flex:none;display:inline-flex;align-items:center;gap:.2em;max-width:100%;white-space:nowrap}',
  '.sender-rank{flex:none;display:inline-flex;align-items:center;box-sizing:border-box;height:1.7em;padding:0 .5em;border-radius:.85em;background:rgba(255,212,121,0.16);box-shadow:inset 0 0 0 1px rgba(255,212,121,0.45);color:#ffd479;font-size:.62em;font-weight:700;font-variant-numeric:tabular-nums;line-height:1}',
  '.sender-fan{position:relative;flex:none;display:inline-flex;align-items:center;box-sizing:border-box;width:4.7em;height:1.2em;padding:0 .04em 0 1.1em;border-radius:.6em;background-color:#7a6ae4;line-height:1;overflow:hidden;text-shadow:0 1px 1px rgba(0,0,0,0.25)}',
  '.sender-fan__bg,.sender-nameplate__bg{position:absolute;inset:0;width:100%;height:100%;object-fit:fill;pointer-events:none}',
  '.sender-fan__text{position:relative;z-index:1;flex:1;min-width:0;overflow:hidden;font-size:.7em;font-weight:600;text-align:center;text-overflow:ellipsis;white-space:nowrap}',
  '.sender-fan__level{position:relative;z-index:1;flex:none;width:1.94em;font-size:.62em;font-weight:700;font-variant-numeric:tabular-nums;text-align:center;text-shadow:none}',
  '.sender-nameplate{flex:none;display:inline-flex;align-items:center;min-width:0;max-width:7.5em}',
  '.sender-nameplate__img{display:block;width:auto;height:1.1em}',
  '.sender-nameplate.is-level{position:relative;box-sizing:border-box;gap:.15em;height:1.25em;padding:0 .42em;border-radius:.625em;background-color:#7a6ae4;overflow:hidden;text-shadow:0 1px 1px rgba(0,0,0,0.25)}',
  '.sender-nameplate__icon{position:relative;z-index:1;flex:none;display:block;width:auto;height:.72em}',
  '.sender-nameplate__text{position:relative;z-index:1;min-width:0;overflow:hidden;font-size:.68em;font-weight:600;line-height:1;text-overflow:ellipsis;white-space:nowrap}',
  '.sender-nameplate__level{position:relative;z-index:1;flex:none;font-size:.6em;font-weight:700;font-variant-numeric:tabular-nums;line-height:1;opacity:.92}',
  '.sender-badge-img{flex:none;display:block;width:auto;height:1.08em}',
  '.sender-badge-img--special{height:1.1em}',
  '.entry-content{display:inline;line-height:inherit}',
  '.entry-content__level,.entry-content__badges{margin-right:.35em;vertical-align:middle;transform:translateY(-0.06em)}',
  '.entry-content__avatar{position:relative;display:inline-block;width:1.25em;height:1.25em;margin-right:.35em;vertical-align:middle;transform:translateY(-0.06em)}',
  '.entry-content__avatar-img{display:block;width:100%;height:100%;border-radius:50%;object-fit:cover}',
  '.entry-content__avatar-frame{position:absolute;inset:-16%;width:132%;height:132%;object-fit:contain;pointer-events:none}',
  '.entry-content__nick{margin-right:.35em;font-weight:700}',
  '.entry-content__nick.is-ranked{color:#ffd479}',
  '.entry-content__desc{opacity:.94}',
  '.entry-content.is-single-line{display:inline-flex;align-items:center;gap:5px;max-width:100%;white-space:nowrap;overflow:hidden}',
  '.entry-content.is-single-line .entry-content__level,.entry-content.is-single-line .entry-content__badges,.entry-content.is-single-line .entry-content__avatar,.entry-content.is-single-line .entry-content__nick{margin-right:0;transform:none}',
  '.entry-content.is-single-line .entry-content__avatar{display:block;width:1.45em;height:1.45em;flex:none}',
  '.entry-content.is-single-line .entry-content__nick{min-width:0;overflow:hidden;text-overflow:ellipsis}',
  '.entry-content.is-single-line .entry-content__desc{flex:none}',
  /* PAG 进场横幅层 (z-index 12) 与全屏礼物特效层 (z-index 15) */
  '.entry-effect{position:absolute;top:25%;right:var(--fp-inset,16px);z-index:12;max-width:min(480px,calc(100% - 2 * var(--fp-inset,16px)));pointer-events:none;visibility:hidden;opacity:0;transform:translateX(calc(100% + var(--fp-inset,16px)));transition:opacity .24s ease,transform .36s cubic-bezier(0.22,1,0.36,1),visibility .24s ease}',
  '.entry-effect.is-playing{visibility:visible;opacity:1;transform:translateX(0)}',
  '.entry-effect__banner{position:relative;display:inline-flex;align-items:center;box-sizing:border-box;min-height:38px;max-width:100%;padding:5px 14px 5px 12px;border-radius:19px;overflow:hidden;background:linear-gradient(90deg,rgba(32,26,48,0.72),rgba(32,26,48,0.36));box-shadow:0 4px 14px rgba(0,0,0,0.28)}',
  '.entry-effect.has-pag .entry-effect__banner{border-radius:0;overflow:visible;background:transparent;box-shadow:none}',
  '.entry-effect__bg{position:absolute;top:0;left:0;width:280px;height:100%;display:flex;align-items:center;justify-content:flex-start;overflow:hidden;pointer-events:none}',
  '.entry-effect.has-pag .entry-effect__bg{overflow:visible}',
  '.entry-effect__canvas{display:block;flex:none;max-width:100%;max-height:100%}',
  '.entry-effect__canvas.is-hidden{opacity:0}',
  '.entry-effect__content{position:relative;z-index:1;font-size:13px;line-height:1.25;color:#fff;text-shadow:0 1px 2px rgba(0,0,0,0.65);max-width:100%;overflow:hidden}',
  '.gift-effect{position:absolute;top:8%;right:0;bottom:0;left:0;z-index:15;display:flex;align-items:center;justify-content:center;overflow:hidden;pointer-events:none;visibility:hidden}',
  '.gift-effect.is-playing{visibility:visible}',
  '.gift-effect__canvas{display:block;flex:none}',
  '.gift-effect__canvas.is-edge-fade-x{-webkit-mask-image:linear-gradient(to right,transparent,#000 8%,#000 92%,transparent);mask-image:linear-gradient(to right,transparent,#000 8%,#000 92%,transparent)}',
].join("");

const PLAYER_ROTATION_HTML = '<div class="rotation-controls" id="rotationControls" role="group" aria-label="画面旋转"><button class="rotate-btn" id="rotateLeft" type="button" aria-label="逆时针旋转 90 度" title="逆时针旋转 90°（Shift + R）"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8.4 6a7 7 0 1 0 7.2 0M13.9 5 16.35 4.7 14.85 7.3z"></path></svg></button><button class="rotate-btn rotate-angle is-zero" id="rotateAngle" type="button" aria-label="当前未旋转" aria-disabled="true" title="当前未旋转">0°</button><button class="rotate-btn" id="rotateRight" type="button" aria-label="顺时针旋转 90 度" title="顺时针旋转 90°（R）"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M15.6 6a7 7 0 1 1-7.2 0M10.1 5 7.65 4.7 9.15 7.3z"></path></svg></button></div>';
/** 直播 leading 控件：发送/弹幕/摆放/榜单开关 + LIVE 已播与在线数。 */
function buildLiveLeadingHtml(live: LivePlayerIslandOptions): string {
  const startMs = typeof live.startTimeMs === "number" && Number.isFinite(live.startTimeMs)
    ? Math.max(0, Math.floor(live.startTimeMs))
    : 0;
  const online = typeof live.onlineNum === "number" && Number.isFinite(live.onlineNum)
    ? Math.max(0, Math.floor(live.onlineNum))
    : 0;
  const chat = live.chatroom === true;
  const hasDanmaku = chat || live.danmaku === true;
  const floating = live.danmakuPlacement === "left";
  const send = chat
    ? '<button class="ctrl-btn live-lead-btn danmaku-send-toggle" id="danmakuSendBtn" type="button" aria-label="发送弹幕" aria-pressed="false" title="发送弹幕"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M22 2 11 13"></path><path d="M22 2 15 22l-4-9-9-4 20-7z"></path></svg></button>'
    : "";
  const danmaku = hasDanmaku
    ? '<button class="ctrl-btn live-lead-btn danmaku-toggle is-on" id="danmakuToggleBtn" type="button" aria-label="隐藏弹幕" aria-pressed="true" title="隐藏弹幕（不断开互动消息）"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M21 11.5a8.4 8.4 0 0 1-.9 3.8 8.5 8.5 0 0 1-7.6 4.7 8.4 8.4 0 0 1-3.8-.9L3 21l1.9-5.7a8.4 8.4 0 0 1-.9-3.8 8.5 8.5 0 0 1 4.7-7.6 8.4 8.4 0 0 1 3.8-.9h.5a8.48 8.48 0 0 1 8 8v.5z"></path></svg></button>'
      + '<button class="ctrl-btn live-lead-btn danmaku-float-toggle' + (floating ? ' is-on' : '') + '" id="danmakuFloatBtn" type="button" aria-label="' + (floating ? '弹幕移回画面内' : '弹幕移到左侧黑边') + '" aria-pressed="' + (floating ? 'true' : 'false') + '" title="' + (floating ? '弹幕移回画面内' : '弹幕移到左侧黑边') + '" data-floating="' + (floating ? '1' : '0') + '" hidden><svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="4" width="18" height="16" rx="2"></rect><path d="M9 4v16"></path></svg></button>'
    : "";
  const rank = chat
    ? '<button class="ctrl-btn live-lead-btn rank-toggle is-on" id="rankToggleBtn" type="button" aria-label="隐藏互动榜" aria-expanded="true" title="隐藏互动榜"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8 21h8M12 17v4M7 4h10v5a5 5 0 0 1-10 0V4ZM7 6H4v2a3 3 0 0 0 3 3M17 6h3v2a3 3 0 0 1-3 3"></path></svg></button>'
    : "";
  const sourceLabel = (live.streamSourceLabel || "").trim();
  const source = sourceLabel === ""
    ? ""
    : '<span class="live-source' + (live.streamSourceKind === "bilibili" ? ' is-bilibili' : '') + '" id="liveSource" title="'
      + (live.streamSourceKind === "bilibili" ? '当前使用 B 站官方直播间直播流' : '当前使用 48 官方直播流') + '">'
      + escapeLiveHtml(sourceLabel) + '</span>';
  return '<span class="live-leading" id="liveLeading">' + send + danmaku + rank
    + '<span class="live-status" id="liveStatus" data-start-ms="' + startMs + '" data-online="' + online + '">'
    + '<span class="live-dot" aria-hidden="true"></span><span class="live-label">LIVE</span>'
    + '<span class="live-elapsed" id="liveElapsed"' + (startMs > 0 ? '' : ' hidden') + '></span>'
    + '<span class="live-online" id="liveOnline"' + (online > 0 ? '' : ' hidden') + '>' + (online > 0 ? '在线 ' + online : '') + '</span>'
    + source
    + '<span class="live-danmaku-hint" id="liveDanmakuHint" hidden></span>'
    + '</span></span>';
}

function buildLiveQualityHtml(live: LivePlayerIslandOptions | null): string {
  if (!live) return "";
  const label = (live.qualityLabel || "").trim();
  const options = Array.isArray(live.qualityOptions) ? live.qualityOptions : [];
  if (label === "" || options.length === 0) return "";
  const preferred = live.qualityPreferredQn ?? null;
  const maxQn = live.qualityMaxQn ?? null;
  const optionHtml = '<button type="button" class="mini-quality-option' + (preferred === null ? ' is-current' : '') + '" role="menuitemradio" aria-checked="' + (preferred === null ? 'true' : 'false') + '" data-qn="">自动</button>'
    + options.map((item) => {
      const unavailable = maxQn !== null && item.qn > maxQn;
      return '<button type="button" class="mini-quality-option' + (preferred === item.qn ? ' is-current' : '') + '" role="menuitemradio" aria-checked="' + (preferred === item.qn ? 'true' : 'false') + '" data-qn="' + item.qn + '"' + (unavailable ? ' disabled title="当前未登录或账号无权限使用该画质"' : '') + '>' + escapeLiveHtml(item.label) + '</button>';
    }).join("");
  return '<div class="mini-quality" id="liveQuality">'
    + '<button type="button" class="ctrl-btn mini-quality-btn' + (preferred !== null ? ' is-active' : '') + '" id="qualityBtn" aria-label="切换 B 站画质，当前 ' + escapeLiveHtml(label) + '" title="当前实际画质：' + escapeLiveHtml(label) + ' · 点击切换" aria-expanded="false">'
    + '<span>' + escapeLiveHtml(label) + '</span>'
    + '<svg class="mini-quality-chevron" viewBox="0 0 24 24" aria-hidden="true"><path d="m6 9 6 6 6-6"></path></svg>'
    + '</button>'
    + '<div class="mini-quality-panel" id="qualityPanel" role="menu" hidden>' + optionHtml + '</div>'
    + '</div>';
}

function buildVodLeadingHtml(available: boolean): string {
  if (!available) return "";
  return '<span class="live-leading" id="danmakuLeading">'
    + '<button class="ctrl-btn danmaku-mode-btn" id="danmakuModeBtn" type="button" aria-label="切换为全部弹幕" aria-pressed="false" title="切换为全部弹幕"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M21 11.5a8.4 8.4 0 0 1-.9 3.8 8.5 8.5 0 0 1-7.6 4.7 8.4 8.4 0 0 1-3.8-.9L3 21l1.9-5.7a8.4 8.4 0 0 1-.9-3.8 8.5 8.5 0 0 1 4.7-7.6 8.4 8.4 0 0 1 3.8-.9h.5a8.48 8.48 0 0 1 8 8v.5z"></path></svg></button>'
    + '<button class="ctrl-btn danmaku-float-toggle" id="vodDanmakuFloatBtn" type="button" aria-label="弹幕移到左侧黑边" aria-pressed="false" title="弹幕移到左侧黑边" hidden><svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="4" width="18" height="16" rx="2"></rect><path d="M9 4v16"></path></svg></button>'
    + '</span>';
}

function buildPlayerControlsHtml(vod: boolean, live: LivePlayerIslandOptions | null, vodDanmakuAvailable = false): string {
  const leading = vod ? buildVodLeadingHtml(vodDanmakuAvailable) : live === null ? "" : buildLiveLeadingHtml(live);
  const quality = vod ? "" : buildLiveQualityHtml(live);
  // 原版 MiniControls 只在有进度条的录播里渲染时间；直播的 LIVE 已在左侧状态段展示一次。
  const time = vod ? '<span class="time" id="timeLabel">0:00</span>' : "";
  return '<div class="controls player-capsule" id="controls">' + leading + quality + '<button class="ctrl-btn" id="ctrlPlay" type="button" aria-label="播放" title="播放（空格）"><svg viewBox="0 0 24 24" aria-hidden="true"><path id="ctrlPlayIcon" d="M5 3l14 9-14 9V3z"></path></svg></button><div class="seek-wrap" id="seekWrap" hidden><input class="seek" id="seekBar" type="range" min="0" max="1000" value="0" aria-label="播放进度" hidden><span class="seek-tip" id="seekTip" hidden></span></div>' + time + '<div class="rate-wrap" id="rateWrap" hidden><button class="rate-btn" id="ctrlRate" type="button" aria-expanded="false" aria-label="播放倍速 1x" title="播放倍速 1x · 点击切换" hidden>1x</button><div class="rate-menu" id="rateMenu" role="menu" hidden><button class="rate-option" type="button" role="menuitemradio" aria-checked="false" data-rate="2">2x</button><button class="rate-option" type="button" role="menuitemradio" aria-checked="false" data-rate="1.5">1.5x</button><button class="rate-option" type="button" role="menuitemradio" aria-checked="false" data-rate="1.25">1.25x</button><button class="rate-option" type="button" role="menuitemradio" aria-checked="false" data-rate="1">1x</button><button class="rate-option" type="button" role="menuitemradio" aria-checked="false" data-rate="0.75">0.75x</button></div></div><div class="volume-wrap" id="volumeWrap"><button class="ctrl-btn" id="ctrlMute" type="button" aria-expanded="false" aria-label="静音" title="静音（M）"><svg viewBox="0 0 24 24" aria-hidden="true"><path id="ctrlMuteIcon" d="M11 5 6 9H4v6h2l5 4zM14.5 8.5a5 5 0 0 1 0 7M17 5.5a9 9 0 0 1 0 13"></path></svg></button><div class="volume-pop" id="volumePop" hidden><div class="volume-track"><input class="vol" id="volumeBar" type="range" min="0" max="100" value="100" aria-label="音量"></div></div></div><button class="ctrl-btn" id="ctrlFs" type="button" aria-label="全屏" title="全屏（F）"><svg viewBox="0 0 24 24" aria-hidden="true"><path id="ctrlFsIcon" d="M8 3H5a2 2 0 0 0-2 2v3M16 3h3a2 2 0 0 1 2 2v3M21 16v3a2 2 0 0 1-2 2h-3M3 16v3a2 2 0 0 0 2 2h3"></path></svg></button></div></div>';
}
const PLAYER_HINT_HTML = '<div id="shortcutHint" class="shortcut-hint" role="status" aria-live="polite"></div>';

/** 电台多图轮播：保持当前画面可见时切换（标签页隐藏时暂停推进）。 */
const PLAYER_CAROUSEL_JS = [
  'var radioSlides=document.querySelectorAll(".radio-slide");',
  'if(radioSlides.length>1){var slideHost=document.querySelector(".radio-slides");var slideEvery=parseInt((slideHost&&slideHost.getAttribute("data-interval"))||"5000",10);if(!isFinite(slideEvery)||slideEvery<=0)slideEvery=5000;var slideIndex=0;setInterval(function(){if(document.hidden)return;radioSlides[slideIndex].classList.remove("is-active");slideIndex=(slideIndex+1)%radioSlides.length;radioSlides[slideIndex].classList.add("is-active")},slideEvery)}',
].join("");

/** 原版电台轮播规则：仅电台取图集，缺省回退封面单图，非电台不显示封面。 */
export function resolveLiveCarouselImages(liveType: number, coverUrl: string, carouselUrls: unknown): string[] {
  if (liveType !== 2) return [];
  const images = Array.isArray(carouselUrls)
    ? carouselUrls
      .filter((value): value is string => typeof value === "string")
      .map((value) => value.trim())
      .filter((value) => value !== "")
    : [];
  if (images.length > 0) return images;
  const cover = typeof coverUrl === "string" ? coverUrl.trim() : "";
  return cover !== "" ? [cover] : [];
}

/** 上游 carouselTime 转毫秒节奏；缺失/非法/非正数回退 5000ms。 */
export function normalizeCarouselIntervalMs(value: unknown, fallback = 5000): number {
  const parsed = typeof value === "number" ? value : typeof value === "string" ? Number(value.trim()) : Number.NaN;
  if (Number.isFinite(parsed) && parsed > 0) return Math.round(parsed);
  const safeFallback = typeof fallback === "number" && Number.isFinite(fallback) && fallback > 0 ? fallback : 5000;
  return Math.round(safeFallback);
}

function escapeLiveHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/** 直播 leading 交互：发送/显示弹幕/左侧摆放/互动榜开关与 LIVE 计时。 */
function buildLiveControlsJs(): string {
  return [
    'var liveStatusEl=document.getElementById("liveStatus"),liveElapsed=document.getElementById("liveElapsed"),liveOnline=document.getElementById("liveOnline"),dmSendBtn=document.getElementById("danmakuSendBtn"),dmToggleBtn=document.getElementById("danmakuToggleBtn"),dmFloatBtn=document.getElementById("danmakuFloatBtn"),dmRankBtn=document.getElementById("rankToggleBtn");',
    'var dmVisible=true,dmCompose=false,dmFloatPref=false,dmRankVisible=true,liveStartMs=0,dmOnline=0;',
    'if(dmFloatBtn)dmFloatPref=dmFloatBtn.getAttribute("data-floating")==="1";',
    'if(liveStatusEl){var sm=parseInt(liveStatusEl.getAttribute("data-start-ms")||"0",10);liveStartMs=isFinite(sm)&&sm>0?sm:0;var om=parseInt(liveStatusEl.getAttribute("data-online")||"0",10);dmOnline=isFinite(om)&&om>0?om:0}',
    'function dmSyncDmButton(){if(!dmToggleBtn)return;dmToggleBtn.classList.toggle("is-on",dmVisible);dmToggleBtn.setAttribute("aria-pressed",dmVisible?"true":"false");dmToggleBtn.setAttribute("aria-label",dmVisible?"隐藏弹幕":"显示弹幕");dmToggleBtn.title=dmVisible?"隐藏弹幕（不断开互动消息）":"显示弹幕"}',
    'function dmSyncRankButton(){if(!dmRankBtn)return;dmRankBtn.classList.toggle("is-on",dmRankVisible);dmRankBtn.setAttribute("aria-expanded",dmRankVisible?"true":"false");dmRankBtn.setAttribute("aria-label",dmRankVisible?"隐藏互动榜":"显示互动榜");dmRankBtn.title=dmRankVisible?"隐藏互动榜":"显示互动榜"}',
    'function dmSyncSendButton(){if(!dmSendBtn)return;dmSendBtn.classList.toggle("is-on",dmCompose);dmSendBtn.setAttribute("aria-pressed",dmCompose?"true":"false");dmSendBtn.setAttribute("aria-label",dmCompose?"收起弹幕输入":"发送弹幕");dmSendBtn.title=dmCompose?"收起弹幕输入":"发送弹幕"}',
    'function dmCanFloat(){if(!(v.videoWidth>0&&v.videoHeight>0))return false;var a=v.videoWidth/v.videoHeight;var fw=Math.min(window.innerWidth,window.innerHeight*a);return (window.innerWidth-fw)/2>=60}',
    'function dmSyncFloatButton(){if(!dmFloatBtn)return;var can=dmCanFloat();dmFloatBtn.hidden=!can;dmFloatBtn.classList.toggle("is-on",dmFloatPref&&can);dmFloatBtn.setAttribute("aria-pressed",(dmFloatPref&&can)?"true":"false");var label=dmFloatPref?"弹幕移回画面内":"弹幕移到左侧黑边";dmFloatBtn.setAttribute("aria-label",label);dmFloatBtn.title=label}',
    'function dmPost(action,active){post("live-action",{action:action,active:!!active});if(typeof syncLiveDmLayout==="function")syncLiveDmLayout()}',
    'function dmSetCompose(open){open=!!open;if(dmCompose===open)return;dmCompose=open;if(dmCompose&&!dmVisible){dmVisible=true;dmSyncDmButton();dmPost("danmaku",true)}dmSyncSendButton();dmPost("compose",dmCompose)}',
    'function dmSetVisible(on){on=!!on;if(dmVisible===on)return;dmVisible=on;dmSyncDmButton();if(!on&&dmCompose)dmSetCompose(false);dmPost("danmaku",dmVisible)}',
    'function dmSetFloat(){var can=dmCanFloat();if(!can)return;dmFloatPref=!dmFloatPref;dmSyncFloatButton();dmPost("float",dmFloatPref)}',
    'function dmSetRank(){dmRankVisible=!dmRankVisible;dmSyncRankButton();dmPost("rank",dmRankVisible)}',
    'window.__setLiveComposeOpen=function(open){open=!!open;if(dmCompose===open)return;dmCompose=open;dmSyncSendButton();if(typeof syncLiveDmLayout==="function")syncLiveDmLayout()};',
    'if(dmSendBtn)dmSendBtn.addEventListener("click",function(e){e.stopPropagation();dmSetCompose(!dmCompose)});',
    'if(dmToggleBtn)dmToggleBtn.addEventListener("click",function(e){e.stopPropagation();dmSetVisible(!dmVisible)});',
    'if(dmFloatBtn)dmFloatBtn.addEventListener("click",function(e){e.stopPropagation();dmSetFloat()});',
    'if(dmRankBtn)dmRankBtn.addEventListener("click",function(e){e.stopPropagation();dmSetRank()});',
    'if(v)v.addEventListener("pointerdown",function(){if(dmCompose)dmSetCompose(false)});',
    'v.addEventListener("loadedmetadata",dmSyncFloatButton);window.addEventListener("resize",dmSyncFloatButton);',
    'function dmSyncLiveStatus(){if(!liveElapsed)return;if(liveStartMs<=0){liveElapsed.hidden=true;return}liveElapsed.hidden=false;liveElapsed.textContent=clockText(Math.max(0,Math.floor((Date.now()-liveStartMs)/1000)))}',
    'function dmSyncLiveOnline(){if(!liveOnline)return;if(dmOnline<=0){liveOnline.hidden=true;liveOnline.textContent="";return}liveOnline.hidden=false;liveOnline.textContent="在线 "+dmOnline}',
    'if(liveStartMs>0){dmSyncLiveStatus();setInterval(dmSyncLiveStatus,1000)}dmSyncLiveOnline();',
    'window.__setLiveOnline=function(value){var n=Number(value);if(!isFinite(n)||n<0)return;dmOnline=Math.floor(n);dmSyncLiveOnline()};',
    'dmSyncDmButton();dmSyncRankButton();dmSyncSendButton();dmSyncFloatButton();',
    'var dmQuality=document.getElementById("liveQuality"),dmQualityBtn=document.getElementById("qualityBtn"),dmQualityPanel=document.getElementById("qualityPanel");',
    'var dmHint=document.getElementById("liveDanmakuHint");',
    'function dmCloseQuality(){if(dmQualityPanel)dmQualityPanel.hidden=true;if(dmQualityBtn){dmQualityBtn.classList.remove("is-open");dmQualityBtn.setAttribute("aria-expanded","false")}}',
    'if(dmQualityBtn&&dmQualityPanel){dmQualityBtn.addEventListener("click",function(e){e.stopPropagation();if(dmQualityBtn.disabled)return;var open=dmQualityPanel.hidden;dmQualityPanel.hidden=!open;dmQualityBtn.classList.toggle("is-open",open);dmQualityBtn.setAttribute("aria-expanded",open?"true":"false")});dmQualityPanel.addEventListener("click",function(e){e.stopPropagation();var btn=e.target&&e.target.closest?e.target.closest("[data-qn]"):null;if(!btn||btn.disabled)return;var raw=btn.getAttribute("data-qn");post("live-quality",{qn:raw===""?null:Number(raw)});dmCloseQuality()});document.addEventListener("pointerdown",function(e){if(!dmQualityPanel||dmQualityPanel.hidden)return;if(e.target&&e.target.closest&&e.target.closest("#liveQuality"))return;dmCloseQuality()})}',
    'window.__setDanmakuHint=function(text,show){if(!dmHint)return;dmHint.textContent=show?String(text||""):"";dmHint.hidden=!show};',
  ].join("");
}

function scriptJson(value: unknown): string {
  return JSON.stringify(value).replace(/</g, "\\u003c").replace(/\u2028/g, "\\u2028").replace(/\u2029/g, "\\u2029");
}

/** 回放弹幕脚本：200/500 条常驻滚动流 + 10s 自动回底 + 悬停复制/时间跳转 + “全部弹幕”面板（进度分隔线 / 搜索 / 点击跳转 / 左黑边摆放）。 */
function buildVodDanmakuJs(initial: PlaybackDanmakuIslandOptions): string {
  const state = {
    available: initial.available === true,
    entries: Array.isArray(initial.entries) ? initial.entries : [],
    loaded: initial.loaded === true,
    failed: initial.failed === true,
    online: typeof initial.online === "number" && Number.isFinite(initial.online) ? Math.max(0, Math.floor(initial.online)) : 0,
    startTimeMs: typeof initial.startTimeMs === "number" && Number.isFinite(initial.startTimeMs) ? Math.max(0, Math.floor(initial.startTimeMs)) : 0,
  };
  return [
    'var vodDanmakuState=' + scriptJson(state) + ';',
    'var vodDanmakuEl=document.getElementById("vodDanmaku"),vodBoxEl=document.getElementById("vodBox"),vodTopBarEl=document.getElementById("vodTopBar"),vodExpandBtn=document.getElementById("vodExpandBtn"),vodSearchOpenBtn=document.getElementById("vodSearchOpenBtn"),vodEmptyExpandBtn=document.getElementById("vodEmptyExpand"),vodEmptyExpandText=document.getElementById("vodEmptyExpandText"),vodBubblesEl=document.getElementById("vodBubbles"),vodBubblesListEl=document.getElementById("vodBubblesList")||vodBubblesEl,vodReturnPill=document.getElementById("vodReturnPill"),vodAllEl=document.getElementById("vodAll"),vodAllCloseBtn=document.getElementById("vodAllClose"),vodAllBody=document.getElementById("vodAllBody"),vodAllCount=document.getElementById("vodAllCount"),vodAllMeta=document.getElementById("vodAllMeta"),vodSearchEl=document.getElementById("vodSearch"),vodSearchClearBtn=document.getElementById("vodSearchClear"),vodModeBtn=document.getElementById("danmakuModeBtn"),vodFloatBtn=document.getElementById("vodDanmakuFloatBtn");',
    'var vodDanmakuMode="live",vodFloating=false,vodEntries=[],vodSearchTerm="",vodPrevKeyword="",vodBubbleKey="";',
    'var VOD_WIN_BEFORE=100,VOD_WIN_AFTER=300,VOD_WIN_SEARCH_FORWARD=400,VOD_WIN_CHUNK=300,VOD_WIN_THRESHOLD=1200,VOD_FLASH_MS=1200,VOD_MAX_ITEMS=200,VOD_HARD_MAX=500,VOD_AUTO_RETURN_MS=10000;',
    'var vodWinStart=0,vodWinEnd=0,vodExpanding=false,vodFlashTimer=null,vodFlashRow=null;',
    'var vodStreamItems=[],vodCursor=0,vodNextId=1,vodLastTime=-1,vodAtBottom=true,vodUnread=0,vodAutoTimer=null,vodProgScroll=false,vodCopiedKey="",vodCopiedTimer=null;',
    'function vodCopyText(text,key){if(!text)return;var done=function(){vodCopiedKey=key;if(vodCopiedTimer)clearTimeout(vodCopiedTimer);vodBubbleKey="";renderVodStreamDom();if(vodDanmakuMode==="all")vodRenderAll();vodCopiedTimer=setTimeout(function(){vodCopiedKey="";vodBubbleKey="";renderVodStreamDom();if(vodDanmakuMode==="all")vodRenderAll()},1200)};if(navigator.clipboard&&navigator.clipboard.writeText){navigator.clipboard.writeText(text).then(done).catch(function(){})}else{try{var ta=document.createElement("textarea");ta.value=text;ta.style.position="fixed";ta.style.opacity="0";document.body.appendChild(ta);ta.select();document.execCommand("copy");ta.remove();done()}catch(e){}}}',
    'function vodPad(n){return n<10?"0"+n:String(n)}',
    'function vodDate(ms){if(!(ms>0))return "";var d=new Date(ms);if(isNaN(d.getTime()))return "";return d.getFullYear()+"-"+vodPad(d.getMonth()+1)+"-"+vodPad(d.getDate())+" "+vodPad(d.getHours())+":"+vodPad(d.getMinutes())}',
    'function normalizeVodEntries(raw){var out=[];if(!Array.isArray(raw))return out;for(var i=0;i<raw.length;i++){var item=raw[i];if(!item||typeof item!=="object")continue;var sec=Number(item.seconds);if(!isFinite(sec)||sec<0)continue;var content=String(item.content==null?"":item.content);if(!content)continue;out.push({seconds:sec,content:content,username:String(item.username==null?"":item.username)})}out.sort(function(a,b){return a.seconds-b.seconds});return out}',
    'function vodDisplayEntries(){var kw=vodSearchTerm.trim().toLowerCase();if(!kw)return vodEntries;var out=[];for(var i=0;i<vodEntries.length;i++){var e=vodEntries[i];if(e.content.toLowerCase().indexOf(kw)>=0||e.username.toLowerCase().indexOf(kw)>=0)out.push(e)}return out}',
    'function syncVodMeta(){if(!vodAllMeta)return;var parts=["观看人数："+Math.max(0,Math.floor(Number(vodDanmakuState.online)||0))];var date=vodDate(Number(vodDanmakuState.startTimeMs)||0);if(date)parts.push(date);vodAllMeta.textContent=parts.join(" · ")}',
    'function vodFindAfter(time){var lo=0,hi=vodEntries.length;while(lo<hi){var mid=(lo+hi)>>1;if(vodEntries[mid].seconds<=time)lo=mid+1;else hi=mid}return lo}',
    'function vodArmReturn(){if(vodAutoTimer){clearTimeout(vodAutoTimer);vodAutoTimer=null}if(vodAtBottom)return;vodAutoTimer=setTimeout(function(){vodAutoTimer=null;vodScrollBottom()},VOD_AUTO_RETURN_MS)}',
    'function vodSyncReturnPill(){if(vodBoxEl)vodBoxEl.classList.toggle("is-history",!vodAtBottom);if(vodBubblesEl){vodBubblesEl.classList.toggle("has-top-fade",vodBubblesEl.scrollTop>4);vodBubblesEl.classList.toggle("is-empty",vodStreamItems.length===0)}if(vodTopBarEl)vodTopBarEl.hidden=vodStreamItems.length===0||vodEntries.length===0;if(vodEmptyExpandBtn){var showEmpty=vodDanmakuMode==="live"&&vodStreamItems.length===0&&vodEntries.length>0&&controls&&!controls.classList.contains("is-hidden");vodEmptyExpandBtn.hidden=!showEmpty;if(vodEmptyExpandText)vodEmptyExpandText.textContent="全部弹幕 ("+vodEntries.length+")"}if(!vodReturnPill)return;if(vodAtBottom||vodStreamItems.length===0){vodReturnPill.hidden=true;return}vodReturnPill.hidden=false;vodReturnPill.classList.toggle("has-unread",vodUnread>0);vodReturnPill.textContent=vodUnread>0?("↓ "+(vodUnread>99?"99+":vodUnread)+" 条新弹幕"):"↓ 回到底部"}',
    'function vodScrollBottom(){vodAtBottom=true;vodUnread=0;if(vodAutoTimer){clearTimeout(vodAutoTimer);vodAutoTimer=null}if(vodStreamItems.length>VOD_MAX_ITEMS){vodStreamItems=vodStreamItems.slice(-VOD_MAX_ITEMS);vodBubbleKey="";renderVodStreamDom()}if(vodBubblesEl){vodProgScroll=true;vodBubblesEl.scrollTop=vodBubblesEl.scrollHeight;setTimeout(function(){vodProgScroll=false},60)}vodSyncReturnPill()}',
    'function renderVodStreamDom(){if(!vodBubblesListEl)return;var key=vodStreamItems.map(function(x){return x.id}).join(",")+"|"+vodCopiedKey;if(key===vodBubbleKey){vodSyncReturnPill();return}vodBubbleKey=key;var frag=document.createDocumentFragment();for(var j=0;j<vodStreamItems.length;j++){(function(entry){var wrap=document.createElement("div");wrap.className="vod-row";var row=document.createElement("div");row.className="vod-bubble";row.title="右键复制弹幕";row.addEventListener("contextmenu",function(ev){ev.preventDefault();vodCopyText(entry.content,"b-"+entry.id)});if(entry.username){var name=document.createElement("span");name.className="vod-bubble-author";name.textContent=entry.username+"：";row.appendChild(name)}var text=document.createElement("span");text.className="vod-bubble-text";text.textContent=entry.content;row.appendChild(text);wrap.appendChild(row);if(vodCopiedKey==="b-"+entry.id){var cp=document.createElement("span");cp.className="vod-row-copied";cp.textContent="已复制";wrap.appendChild(cp)}else{var acts=document.createElement("div");acts.className="vod-row-actions";var cbtn=document.createElement("button");cbtn.type="button";cbtn.className="vod-row-action";cbtn.textContent="复制";cbtn.addEventListener("click",function(ev){ev.stopPropagation();vodCopyText(entry.content,"b-"+entry.id)});var tbtn=document.createElement("button");tbtn.type="button";tbtn.className="vod-row-action";tbtn.textContent=clockText(entry.seconds);tbtn.title="跳转到 "+clockText(entry.seconds);tbtn.addEventListener("click",function(ev){ev.stopPropagation();seekVodDanmaku(entry.seconds)});acts.appendChild(cbtn);acts.appendChild(tbtn);wrap.appendChild(acts)}frag.appendChild(wrap)})(vodStreamItems[j])}vodBubblesListEl.replaceChildren(frag);if(vodAtBottom&&vodBubblesEl){vodProgScroll=true;vodBubblesEl.scrollTop=vodBubblesEl.scrollHeight;setTimeout(function(){vodProgScroll=false},60)}vodSyncReturnPill()}',
    'function renderVodBubbles(time,forceSeek){if(!vodBubblesEl)return;if(!vodEntries.length){vodStreamItems=[];vodCursor=0;vodLastTime=time;renderVodStreamDom();return}var jumped=forceSeek===true||vodLastTime<0||time<vodLastTime-0.6||time>vodLastTime+8;vodLastTime=time;if(jumped){var endIdx=vodFindAfter(time);vodCursor=endIdx;var startIdx=Math.max(0,endIdx-VOD_MAX_ITEMS);vodStreamItems=[];for(var k=startIdx;k<endIdx;k++){vodStreamItems.push({id:vodNextId++,seconds:vodEntries[k].seconds,username:vodEntries[k].username,content:vodEntries[k].content})}vodAtBottom=true;vodUnread=0;if(vodDanmakuMode==="live")renderVodStreamDom();return}if(vodCursor<vodEntries.length&&vodEntries[vodCursor].seconds<=time){var nextEnd=vodFindAfter(time);if(nextEnd>vodCursor){var added=nextEnd-vodCursor;var limit=vodAtBottom?VOD_MAX_ITEMS:VOD_HARD_MAX;for(var m=Math.max(vodCursor,nextEnd-limit);m<nextEnd;m++){vodStreamItems.push({id:vodNextId++,seconds:vodEntries[m].seconds,username:vodEntries[m].username,content:vodEntries[m].content})}vodCursor=nextEnd;if(vodStreamItems.length>limit)vodStreamItems=vodStreamItems.slice(-limit);if(!vodAtBottom)vodUnread+=added}}else if(vodAtBottom&&vodStreamItems.length>VOD_MAX_ITEMS){vodStreamItems=vodStreamItems.slice(-VOD_MAX_ITEMS)}if(vodDanmakuMode==="live")renderVodStreamDom()}',
    'function vodEstimateHeight(item){var chars=String(item.content||"").length+Math.min(String(item.username||"").length,10);var lines=chars<=20?1:Math.min(8,1+Math.ceil((chars-20)/20));return lines*18+10}',
    'function vodSumHeight(entries,from,to){var total=0;from=Math.max(0,from||0);to=Math.min(entries.length,to);for(var i=from;i<to;i++)total+=vodEstimateHeight(entries[i]);return total}',
    'function vodFirstGeIndex(entries,now){var lo=0,hi=entries.length;while(lo<hi){var mid=(lo+hi)>>1;if(entries[mid].seconds<now)lo=mid+1;else hi=mid}return lo}',
    'function vodAnchorIndex(entries,atTime){if(!entries.length)return 0;var now=(atTime===undefined||atTime===null)?(Number(v.currentTime)||0):Number(atTime);if(!isFinite(now))now=0;var lo=vodFirstGeIndex(entries,now);return Math.min(entries.length-1,Math.max(0,lo-1))}',
    'function vodProgressDividerIndex(entries,atTime){if(vodSearchTerm.trim()||!entries.length)return -1;var now=(atTime===undefined||atTime===null)?(Number(v.currentTime)||0):Number(atTime);var firstAfter=vodFirstGeIndex(entries,isFinite(now)?now:0);return (firstAfter>0&&firstAfter<entries.length)?(firstAfter-1):-1}',
    'function vodResetWindow(atTime){var entries=vodDisplayEntries();if(!entries.length){vodWinStart=0;vodWinEnd=0;return}if(vodSearchTerm.trim()){vodWinStart=0;vodWinEnd=Math.min(entries.length,VOD_WIN_SEARCH_FORWARD);return}var anchor=vodAnchorIndex(entries,atTime);vodWinStart=Math.max(0,anchor-VOD_WIN_BEFORE);vodWinEnd=Math.min(entries.length,anchor+VOD_WIN_AFTER)}',
    'function clearVodFlash(){if(vodFlashTimer){clearTimeout(vodFlashTimer);vodFlashTimer=null}if(vodFlashRow)vodFlashRow.classList.remove("is-current-flash");vodFlashRow=null}',
    'function flashVodRow(row){clearVodFlash();row.classList.remove("is-current-flash");void row.offsetHeight;row.classList.add("is-current-flash");vodFlashRow=row;vodFlashTimer=setTimeout(clearVodFlash,VOD_FLASH_MS)}',
    'function vodScrollToCurrent(atTime){if(vodDanmakuMode!=="all"||vodSearchTerm.trim()||!vodAllBody)return;var entries=vodDisplayEntries();if(!entries.length)return;var index=vodAnchorIndex(entries,atTime);var row=vodAllBody.querySelector("[data-danmaku-index=\\""+index+"\\"]");if(!row)return;var rowTop=row.getBoundingClientRect().top-vodAllBody.getBoundingClientRect().top+vodAllBody.scrollTop;vodAllBody.scrollTop=Math.max(0,rowTop-(vodAllBody.clientHeight-row.offsetHeight)/2);flashVodRow(row)}',
    'function vodRenderAll(){if(!vodAllBody)return;if(vodDanmakuMode!=="all")return;var entries=vodDisplayEntries();if(vodSearchClearBtn)vodSearchClearBtn.hidden=!vodSearchTerm;if(vodWinStart<0)vodWinStart=0;if(vodWinEnd>entries.length)vodWinEnd=entries.length;if(vodWinEnd<vodWinStart)vodWinStart=vodWinEnd;if(vodAllCount)vodAllCount.textContent=entries.length+" 条";var dividerIdx=vodProgressDividerIndex(entries,v.currentTime||0);var frag=document.createDocumentFragment();var topH=vodSumHeight(entries,0,vodWinStart);if(topH>0){var top=document.createElement("div");top.className="vod-all-spacer";top.style.height=topH+"px";frag.appendChild(top)}for(var i=vodWinStart;i<vodWinEnd;i++){(function(idx,entry){var row=document.createElement("div");row.className="vod-all-row";row.setAttribute("data-danmaku-index",String(idx));row.title="点击跳转到该时刻 · 右键复制弹幕";row.addEventListener("contextmenu",function(ev){ev.preventDefault();vodCopyText(entry.content,"a-"+idx)});if(entry.username){var name=document.createElement("span");name.className="vod-all-author";name.textContent=entry.username;row.appendChild(name)}var text=document.createElement("span");text.className="vod-all-text";text.textContent=entry.content;row.appendChild(text);var time=document.createElement("span");time.className="vod-all-time";time.textContent=vodCopiedKey==="a-"+idx?"已复制":clockText(entry.seconds);row.appendChild(time);frag.appendChild(row);if(idx===dividerIdx){var div=document.createElement("div");div.className="vod-all-divider";div.innerHTML="<span>当前播放进度</span>";frag.appendChild(div)}})(i,entries[i])}var bottomH=vodSumHeight(entries,vodWinEnd,entries.length);if(bottomH>0){var bottom=document.createElement("div");bottom.className="vod-all-spacer";bottom.style.height=bottomH+"px";frag.appendChild(bottom)}if(entries.length===0){var hint=document.createElement("div");hint.className="vod-all-hint";if(vodDanmakuState.failed)hint.textContent="弹幕加载失败";else if(!vodDanmakuState.loaded)hint.textContent="弹幕加载中…";else if(vodSearchTerm.trim())hint.textContent="没有匹配的弹幕";else hint.textContent="暂无弹幕";frag.appendChild(hint)}vodAllBody.replaceChildren(frag)}',
    'function vodOnAllScroll(){if(!vodAllBody||vodExpanding||vodDanmakuMode!=="all")return;var entries=vodDisplayEntries();if(!entries.length)return;var topH=vodSumHeight(entries,0,vodWinStart),bottomH=vodSumHeight(entries,vodWinEnd,entries.length);var gapAbove=vodAllBody.scrollTop-topH;var gapBelow=(vodAllBody.scrollHeight-bottomH)-(vodAllBody.scrollTop+vodAllBody.clientHeight);if(gapAbove<-vodAllBody.clientHeight||gapBelow<-vodAllBody.clientHeight){vodExpanding=true;try{var target=entries.length-1,intra=-1,offset=0;for(var i=0;i<entries.length;i++){var h=vodEstimateHeight(entries[i]);if(offset+h>vodAllBody.scrollTop){target=i;intra=vodAllBody.scrollTop-offset;break}offset+=h}vodWinStart=Math.max(0,target-VOD_WIN_BEFORE);vodWinEnd=Math.min(entries.length,target+VOD_WIN_AFTER);vodRenderAll();var row=vodAllBody.querySelector("[data-danmaku-index=\\""+target+"\\"]");if(row){if(intra>=0)vodAllBody.scrollTop=row.getBoundingClientRect().top-vodAllBody.getBoundingClientRect().top+vodAllBody.scrollTop-intra;else vodAllBody.scrollTop=vodAllBody.scrollHeight}}finally{vodExpanding=false}return}var expandUp=vodWinStart>0&&gapAbove<VOD_WIN_THRESHOLD;var expandDown=vodWinEnd<entries.length&&gapBelow<VOD_WIN_THRESHOLD;if(!expandUp&&!expandDown)return;vodExpanding=true;try{var oldStart=vodWinStart;var oldFirst=expandUp?vodAllBody.querySelector("[data-danmaku-index=\\""+oldStart+"\\"]"):null;var oldDelta=oldFirst?oldFirst.getBoundingClientRect().top-vodAllBody.getBoundingClientRect().top:0;if(expandUp)vodWinStart=Math.max(0,oldStart-VOD_WIN_CHUNK);if(expandDown)vodWinEnd=Math.min(entries.length,vodWinEnd+VOD_WIN_CHUNK);vodRenderAll();if(expandUp&&oldFirst){var newFirst=vodAllBody.querySelector("[data-danmaku-index=\\""+oldStart+"\\"]");if(newFirst){var newDelta=newFirst.getBoundingClientRect().top-vodAllBody.getBoundingClientRect().top;vodAllBody.scrollTop+=newDelta-oldDelta}}}finally{vodExpanding=false}}',
    'function followVodDanmakuAfterSeek(time){renderVodBubbles(time,true);if(vodDanmakuMode!=="all"||vodSearchTerm.trim())return;var entries=vodDisplayEntries();if(!entries.length)return;var anchor=vodAnchorIndex(entries,time);if(anchor<vodWinStart||anchor>=vodWinEnd)vodResetWindow(time);vodRenderAll();setTimeout(function(){vodScrollToCurrent(time)},0)}',
    'function syncVodFloatBtn(){var can=vodCanFloat();if(vodFloatBtn){vodFloatBtn.hidden=!can;vodFloatBtn.classList.toggle("is-on",vodFloating&&can);vodFloatBtn.setAttribute("aria-pressed",(vodFloating&&can)?"true":"false");var label=vodFloating?"弹幕移回画面内":"弹幕移到左侧黑边";vodFloatBtn.setAttribute("aria-label",label);vodFloatBtn.title=label}if(vodDanmakuEl)vodDanmakuEl.classList.toggle("is-floating",vodFloating&&can)}',
    'function vodCanFloat(){if(!(v.videoWidth>0&&v.videoHeight>0))return false;var a=v.videoWidth/v.videoHeight;var fw=Math.min(window.innerWidth,window.innerHeight*a);return (window.innerWidth-fw)/2>=60}',
    'function syncVodFont(){if(!vodDanmakuEl||!stageEl)return;var size=Math.min(14,Math.max(10,Math.round(Math.min(stageEl.clientWidth||640,stageEl.clientHeight||360)*0.033)));vodDanmakuEl.style.fontSize=size+"px"}',
    'function openVodAll(focusSearch){if(!vodAllEl)return;vodDanmakuMode="all";post("danmaku-mode",{});vodAllEl.hidden=false;if(vodDanmakuEl)vodDanmakuEl.classList.add("is-all");if(vodModeBtn){vodModeBtn.classList.add("is-active");vodModeBtn.setAttribute("aria-label","切换为实时弹幕");vodModeBtn.title="切换为实时弹幕";vodModeBtn.setAttribute("aria-pressed","true")}syncVodFloatBtn();vodResetWindow(v.currentTime||0);vodRenderAll();vodScrollToCurrent(v.currentTime||0);vodPrevKeyword=vodSearchTerm.trim();if(focusSearch&&vodSearchEl)setTimeout(function(){vodSearchEl.focus()},0)}',
    'function closeVodAll(){if(!vodAllEl)return;vodDanmakuMode="live";vodAllEl.hidden=true;if(vodDanmakuEl)vodDanmakuEl.classList.remove("is-all");if(vodModeBtn){vodModeBtn.classList.remove("is-active");vodModeBtn.setAttribute("aria-label","切换为全部弹幕");vodModeBtn.title="切换为全部弹幕";vodModeBtn.setAttribute("aria-pressed","false")}clearVodFlash();vodWinStart=0;vodWinEnd=0;syncVodFloatBtn();vodBubbleKey="";renderVodStreamDom()}',
    'function toggleVodMode(){if(vodDanmakuMode==="all")closeVodAll();else openVodAll(false)}',
    'function seekVodDanmaku(seconds){try{if(isFinite(v.duration)&&v.duration>0)v.currentTime=Math.max(0,Math.min(v.duration,seconds));else v.currentTime=Math.max(0,seconds)}catch(e){}vodBubbleKey="";renderVodBubbles(seconds,true);if(vodDanmakuMode==="all"){vodRenderAll();setTimeout(function(){vodScrollToCurrent(seconds)},0)}}',
    'function syncVodDanmaku(time){renderVodBubbles(Number(time)||0,false)}',
    'window.__setPlaybackDanmaku=function(payload){if(!payload||typeof payload!=="object")return;if(typeof payload.online==="number"&&isFinite(payload.online)&&payload.online>=0)vodDanmakuState.online=Math.floor(payload.online);if(typeof payload.startTimeMs==="number"&&isFinite(payload.startTimeMs))vodDanmakuState.startTimeMs=Math.max(0,Math.floor(payload.startTimeMs));if(typeof payload.loaded==="boolean")vodDanmakuState.loaded=payload.loaded;if(typeof payload.failed==="boolean")vodDanmakuState.failed=payload.failed;if(Array.isArray(payload.entries)){vodEntries=normalizeVodEntries(payload.entries);vodBubbleKey="";vodLastTime=-1}syncVodMeta();if(vodDanmakuMode==="all"){vodResetWindow(v.currentTime||0);vodRenderAll();vodScrollToCurrent(v.currentTime||0)}renderVodBubbles(v.currentTime||0,true)};',
    'if(vodBubblesEl){vodBubblesEl.addEventListener("scroll",function(){if(vodProgScroll)return;var dist=vodBubblesEl.scrollHeight-vodBubblesEl.scrollTop-vodBubblesEl.clientHeight;if(dist<=14){vodAtBottom=true;vodUnread=0;if(vodAutoTimer){clearTimeout(vodAutoTimer);vodAutoTimer=null}}else{vodAtBottom=false;vodArmReturn()}vodSyncReturnPill()},{passive:true});vodBubblesEl.addEventListener("wheel",function(){if(!vodAtBottom)vodArmReturn()},{passive:true})}',
    'if(vodReturnPill)vodReturnPill.addEventListener("click",function(e){e.stopPropagation();vodScrollBottom()});',
    'if(vodExpandBtn)vodExpandBtn.addEventListener("click",function(e){e.stopPropagation();openVodAll(false)});',
    'if(vodSearchOpenBtn)vodSearchOpenBtn.addEventListener("click",function(e){e.stopPropagation();openVodAll(true)});',
    'if(vodEmptyExpandBtn)vodEmptyExpandBtn.addEventListener("click",function(e){e.stopPropagation();openVodAll(false)});',
    'if(vodAllCloseBtn)vodAllCloseBtn.addEventListener("click",function(e){e.stopPropagation();closeVodAll()});',
    'if(vodSearchClearBtn)vodSearchClearBtn.addEventListener("click",function(e){e.preventDefault();e.stopPropagation();if(!vodSearchEl)return;vodSearchEl.value="";vodSearchTerm="";vodResetWindow(v.currentTime||0);clearVodFlash();vodRenderAll();vodScrollToCurrent(v.currentTime||0)});',
    'if(vodModeBtn)vodModeBtn.addEventListener("click",function(e){e.stopPropagation();toggleVodMode()});',
    'if(vodFloatBtn)vodFloatBtn.addEventListener("click",function(e){e.stopPropagation();if(!vodCanFloat())return;vodFloating=!vodFloating;syncVodFloatBtn();post("danmaku-placement",{placement:vodFloating?"left":"video"})});',
    'if(vodSearchEl){vodSearchEl.addEventListener("input",function(){var next=String(vodSearchEl.value||"");var was=vodSearchTerm.trim();vodSearchTerm=next;if(vodDanmakuMode!=="all")return;var now=next.trim();vodResetWindow(v.currentTime||0);clearVodFlash();vodRenderAll();if(now)vodAllBody.scrollTop=0;else if(was)vodScrollToCurrent(v.currentTime||0);vodPrevKeyword=now});vodSearchEl.addEventListener("click",function(e){e.stopPropagation()});vodSearchEl.addEventListener("pointerdown",function(e){e.stopPropagation()})}',
    'if(vodAllBody){vodAllBody.addEventListener("scroll",vodOnAllScroll,{passive:true});vodAllBody.addEventListener("click",function(e){var row=e.target&&e.target.closest?e.target.closest("[data-danmaku-index]"):null;if(!row)return;e.stopPropagation();var arr=vodDisplayEntries();var entry=arr[Number(row.getAttribute("data-danmaku-index"))];if(entry)seekVodDanmaku(entry.seconds)})}',
    'if(vodAllEl)vodAllEl.addEventListener("pointerdown",function(e){e.stopPropagation()});',
    'if(vodBoxEl)vodBoxEl.addEventListener("dblclick",function(e){e.stopPropagation()});',
    'if(stageEl)stageEl.addEventListener("pointerdown",function(e){if(vodDanmakuMode!=="all")return;var target=e.target;if(target&&target.closest&&(target.closest(".vod-all")||target.closest(".controls")||target.closest(".rotation-controls")||target.closest(".float-task")||target.closest(".overlay")))return;closeVodAll()});',
    'window.addEventListener("keydown",function(e){if(e.key==="Escape"&&!e.isComposing&&vodDanmakuMode==="all")closeVodAll()});',
    'window.addEventListener("resize",function(){syncVodFloatBtn();syncVodFont()});v.addEventListener("loadedmetadata",syncVodFloatBtn);',
    'vodEntries=normalizeVodEntries(vodDanmakuState.entries);syncVodMeta();syncVodFont();syncVodFloatBtn();vodRenderAll();renderVodBubbles(0,true);',
  ].join("\n");
}

/** 直播常驻弹幕流（勋章/粉丝牌/名牌/九宫格气泡皮肤/10s 自动回底/3000 条检索面板）与 libpag WebGL 进场/全屏礼物特效。 */
function buildLiveDanmakuAndEffectsJs(
  runtimeBaseUrl: string,
  live: LivePlayerIslandOptions | null,
): string {
  const initCfg = {
    showBadges: live?.danmakuShowBadges !== false,
    showSkins: live?.danmakuShowSkins !== false,
    canCompose: live?.chatroom === true,
  };
  return [
    'var liveRuntimeBase=' + scriptJson(runtimeBaseUrl) + ',liveDmCfg=' + scriptJson(initCfg) + ';',
    'var liveDmEl=document.getElementById("liveDanmaku"),liveDmBox=document.getElementById("liveDmBox"),liveDmTopBar=document.getElementById("liveDmTopBar"),liveDmExpandBtn=document.getElementById("liveDmExpandBtn"),liveDmSearchOpenBtn=document.getElementById("liveDmSearchOpenBtn"),liveDmScroller=document.getElementById("liveDmScroller"),liveDmList=document.getElementById("liveDmList"),liveDmReturnPill=document.getElementById("liveDmReturnPill"),liveDmExpandedEl=document.getElementById("liveDmExpanded"),liveDmAllCount=document.getElementById("liveDmAllCount"),liveDmCloseBtn=document.getElementById("liveDmCloseBtn"),liveDmSearchEl=document.getElementById("liveDmSearch"),liveDmSearchClear=document.getElementById("liveDmSearchClear"),liveDmAllBody=document.getElementById("liveDmAllBody"),liveDmAllReturnPill=document.getElementById("liveDmAllReturnPill");',
    'var LIVE_DM_MAX=200,LIVE_DM_HARD=500,LIVE_DM_HIST=3000,LIVE_DM_AUTO_MS=10000,LIVE_WIN_SPAN=400,LIVE_WIN_CHUNK=300,LIVE_WIN_THRESH=1200;',
    'var liveItems=[],liveHistory=[],liveSkinStyles={},liveFailedUrls=new Set(),liveAtBottom=true,liveUnread=0,liveAutoTimer=null,livePointerHeld=false,liveProgScroll=false,liveExpanded=false,liveKeyword="",liveWinStart=0,liveWinEnd=0,liveExpAtBottom=true,liveExpUnread=0,liveExpExpanding=false,liveCopiedKey="",liveCopiedTimer=null;',
    'function liveMarkFailed(u){if(!u)return;if(!liveFailedUrls.has(u)){if(liveFailedUrls.size>=256){var first=liveFailedUrls.values().next().value;if(first)liveFailedUrls.delete(first)}liveFailedUrls.add(u)}}',
    'function syncLiveDmLayout(){if(!liveDmEl||!stageEl)return;liveDmEl.hidden=!dmVisible;var sw=stageEl.clientWidth||window.innerWidth||640,sh=stageEl.clientHeight||window.innerHeight||360,compact=sw<420;liveDmEl.classList.toggle("is-compact",compact);var inset=Math.max(7,Math.min(12,7+5*Math.max(0,Math.min(1,(sw-320)/580))));var ctrlShown=!controls||!controls.classList.contains("is-hidden");var ctrlH=controls?(controls.offsetHeight||36):36;var bottom=dmCompose?(ctrlH+inset+46):(ctrlShown?(ctrlH+inset+6):inset);var vw=v.videoWidth||0,vh=v.videoHeight||0;if(rotation%180!==0){var tmp=vw;vw=vh;vh=tmp}var aspect=(vw>0&&vh>0)?(vw/vh):0;var videoLeft=0,fitW=sw,fitH=sh;if(aspect>0){fitW=Math.min(sw,sh*aspect);fitH=Math.min(sh,fitW/aspect);videoLeft=Math.max(0,(sw-fitW)/2)}var canFloat=videoLeft>=60;var floating=!!(dmFloatPref&&canFloat);liveDmEl.classList.toggle("is-plain",floating&&!liveExpanded);var minF=compact?10:(isFullscreenActive()?12:12),maxF=compact?14:(isFullscreenActive()?18:14);var fsize=Math.min(maxF,Math.max(minF,Math.round(Math.min(fitW,fitH)*0.033)));liveDmEl.style.fontSize=fsize+"px";liveDmEl.style.bottom=Math.round(bottom)+"px";liveDmEl.style.top=Math.round(inset)+"px";if(floating){liveDmEl.style.left=Math.round(inset)+"px";liveDmEl.style.width=Math.max(120,Math.round(sw-2*inset))+"px"}else{liveDmEl.style.left=Math.round(videoLeft+inset)+"px";liveDmEl.style.width=Math.max(120,Math.round(fitW-2*inset))+"px"}}',
    'function liveMakeLevel(level){if(!(level>0))return null;var sp=document.createElement("span");sp.className="dm-level "+(level>=20?"is-tier-gold":(level>=10?"is-tier-purple":"is-tier-blue"));sp.title="Lv"+level;sp.innerHTML=\'<svg viewBox="0 0 12 12" aria-hidden="true"><path d="M6 0.8L7.6 4.4L11.2 6L7.6 7.6L6 11.2L4.4 7.6L0.8 6L4.4 4.4Z" fill="currentColor"></path></svg>\';var tx=document.createElement("span");tx.textContent=String(level);sp.appendChild(tx);return sp}',
    'function liveMakeBadges(plan){if(!liveDmCfg.showBadges||!plan)return null;var wrap=document.createElement("span");wrap.className="sender-badges";var count=0;if(plan.rankLabel){var rk=document.createElement("span");rk.className="sender-rank";rk.textContent=plan.rankLabel;wrap.appendChild(rk);count++}if(plan.fanBadge){var fb=plan.fanBadge,fan=document.createElement("span");fan.className="sender-fan";var fImg=fb.img&&!liveFailedUrls.has(fb.img)?fb.img:"";fan.style.backgroundColor=fImg?"transparent":(fb.levelColor||"#7A6AE4");if(fImg){var bg=document.createElement("img");bg.className="sender-fan__bg";bg.src=fImg;bg.referrerPolicy="no-referrer";bg.onerror=function(){liveMarkFailed(fImg);bg.remove();fan.style.backgroundColor=fb.levelColor||"#7A6AE4"};fan.appendChild(bg)}var ft=document.createElement("span");ft.className="sender-fan__text";ft.style.color=fb.textColor||"#ffffff";ft.textContent=fb.text||"";fan.appendChild(ft);if(fb.level>0){var fl=document.createElement("span");fl.className="sender-fan__level";fl.style.color=fImg?(fb.levelColor||"#7A6AE4"):"#ffffff";fl.textContent=String(fb.level);fan.appendChild(fl)}wrap.appendChild(fan);count++}if(plan.nameplate){var np=plan.nameplate,npImg=np.img&&!liveFailedUrls.has(np.img)?np.img:"";if(np.categoryId===2){var npe=document.createElement("span");npe.className="sender-nameplate is-level";npe.style.backgroundColor=npImg?"transparent":(np.levelColor||"#7A6AE4");if(npImg){var nbg=document.createElement("img");nbg.className="sender-nameplate__bg";nbg.src=npImg;nbg.referrerPolicy="no-referrer";nbg.onerror=function(){liveMarkFailed(npImg);nbg.remove();npe.style.backgroundColor=np.levelColor||"#7A6AE4"};npe.appendChild(nbg)}if(np.levelImg&&!liveFailedUrls.has(np.levelImg)){var nic=document.createElement("img");nic.className="sender-nameplate__icon";nic.src=np.levelImg;nic.referrerPolicy="no-referrer";nic.onerror=function(){liveMarkFailed(np.levelImg);nic.remove()};npe.appendChild(nic)}var ntx=document.createElement("span");ntx.className="sender-nameplate__text";ntx.style.color=np.textColor||"#ffffff";ntx.textContent=np.text||"";npe.appendChild(ntx);if(np.level>0){var nlv=document.createElement("span");nlv.className="sender-nameplate__level";nlv.style.color=np.textColor||"#ffffff";nlv.textContent=String(np.level);npe.appendChild(nlv)}wrap.appendChild(npe);count++}else if(npImg){var npi=document.createElement("span");npi.className="sender-nameplate";var ni=document.createElement("img");ni.className="sender-nameplate__img";ni.src=npImg;ni.referrerPolicy="no-referrer";ni.onerror=function(){liveMarkFailed(npImg);npi.remove()};npi.appendChild(ni);wrap.appendChild(npi);count++}}if(Array.isArray(plan.imageBadges)){for(var bi=0;bi<plan.imageBadges.length;bi++){(function(b){if(!b||!b.url||liveFailedUrls.has(b.url))return;var im=document.createElement("img");im.className="sender-badge-img sender-badge-img--"+(b.kind==="special"?"special":"generic");im.src=b.url;im.referrerPolicy="no-referrer";im.onerror=function(){liveMarkFailed(b.url);im.remove()};wrap.appendChild(im);count++})(plan.imageBadges[bi])}}return count>0?wrap:null}',
    'function liveMakeEntryContent(item,singleLine){var root=document.createElement("span");root.className="entry-content"+(singleLine?" is-single-line":"");var lv=liveMakeLevel(item.level||0);if(lv){lv.classList.add("entry-content__level");root.appendChild(lv)}if(!singleLine){var bd=liveMakeBadges(item.badgePlan);if(bd){bd.classList.add("entry-content__badges");root.appendChild(bd)}}if(item.avatar&&!liveFailedUrls.has(item.avatar)){var avWrap=document.createElement("span");avWrap.className="entry-content__avatar";var av=document.createElement("img");av.className="entry-content__avatar-img";av.src=item.avatar;av.referrerPolicy="no-referrer";av.onerror=function(){liveMarkFailed(item.avatar);avWrap.remove()};avWrap.appendChild(av);if(item.avatarFrame&&!liveFailedUrls.has(item.avatarFrame)){var fr=document.createElement("img");fr.className="entry-content__avatar-frame";fr.src=item.avatarFrame;fr.referrerPolicy="no-referrer";fr.onerror=function(){liveMarkFailed(item.avatarFrame);fr.remove()};avWrap.appendChild(fr)}root.appendChild(avWrap)}if(item.username){var nk=document.createElement("span");nk.className="entry-content__nick"+(item.ranked&&!(item.entry&&item.entry.nameColor)?" is-ranked":"");if(item.entry&&item.entry.nameColor)nk.style.color=item.entry.nameColor;nk.textContent=item.username;root.appendChild(nk)}var dc=document.createElement("span");dc.className="entry-content__desc";if(item.entry&&item.entry.describeColor)dc.style.color=item.entry.describeColor;dc.textContent=item.content||"";root.appendChild(dc);return root}',
    'function liveCopyText(text,key){if(!text)return;var done=function(){liveCopiedKey=key;if(liveCopiedTimer)clearTimeout(liveCopiedTimer);liveRenderStream();if(liveExpanded)liveRenderExpanded();liveCopiedTimer=setTimeout(function(){liveCopiedKey="";liveRenderStream();if(liveExpanded)liveRenderExpanded()},1200)};if(navigator.clipboard&&navigator.clipboard.writeText){navigator.clipboard.writeText(text).then(done).catch(function(){})}else{try{var ta=document.createElement("textarea");ta.value=text;ta.style.position="fixed";ta.style.opacity="0";document.body.appendChild(ta);ta.select();document.execCommand("copy");ta.remove();done()}catch(e){}}}',
    'function livePrefill(text){if(!liveDmCfg.canCompose||!text)return;post("danmaku-prefill",{text:text});if(typeof dmSetCompose==="function")dmSetCompose(true)}',
    'function liveApplySkin(bubble,skinKey){if(!liveDmCfg.showSkins||!skinKey||liveDmEl.classList.contains("is-plain"))return;var st=liveSkinStyles[skinKey];if(!st)return;bubble.classList.add("has-skin");for(var k in st){if(Object.prototype.hasOwnProperty.call(st,k)){if(k.indexOf("--")===0)bubble.style.setProperty(k,st[k]);else bubble.style[k]=st[k]}}}',
    'function liveArmAutoReturn(){if(liveAutoTimer){clearTimeout(liveAutoTimer);liveAutoTimer=null}if(liveAtBottom||livePointerHeld||liveExpanded)return;liveAutoTimer=setTimeout(function(){liveAutoTimer=null;if(!liveAtBottom&&!livePointerHeld&&!liveExpanded)liveScrollBottom()},LIVE_DM_AUTO_MS)}',
    'function liveSyncChrome(){if(!liveDmBox)return;liveDmBox.classList.toggle("is-expanded",liveExpanded);liveDmBox.classList.toggle("is-history",!liveAtBottom&&!liveExpanded);if(liveDmScroller){liveDmScroller.hidden=liveExpanded;liveDmScroller.classList.toggle("has-top-fade",liveDmScroller.scrollTop>4);liveDmScroller.classList.toggle("is-empty",liveItems.length===0)}if(liveDmExpandedEl)liveDmExpandedEl.hidden=!liveExpanded;if(liveDmTopBar){liveDmTopBar.hidden=liveExpanded||liveItems.length===0;if(liveDmExpandBtn){var hasMore=liveItems.length>=LIVE_DM_MAX&&liveHistory.length>liveItems.length;liveDmExpandBtn.textContent=(hasMore&&!liveAtBottom)?"↑ 更早弹幕 · 展开全部":"展开全部"}}if(liveDmReturnPill){if(liveExpanded||liveAtBottom||liveItems.length===0)liveDmReturnPill.hidden=true;else{liveDmReturnPill.hidden=false;liveDmReturnPill.classList.toggle("has-unread",liveUnread>0);liveDmReturnPill.textContent=liveUnread>0?("↓ "+(liveUnread>99?"99+":liveUnread)+" 条新弹幕"):"↓ 回到底部"}}}',
    'function liveScrollBottom(){liveAtBottom=true;liveUnread=0;if(liveAutoTimer){clearTimeout(liveAutoTimer);liveAutoTimer=null}if(liveItems.length>LIVE_DM_MAX){liveItems=liveItems.slice(-LIVE_DM_MAX);liveRenderStream()}if(liveDmScroller){liveProgScroll=true;liveDmScroller.scrollTop=liveDmScroller.scrollHeight;setTimeout(function(){liveProgScroll=false},60)}liveSyncChrome()}',
    'function liveRenderStream(){if(!liveDmList)return;var frag=document.createDocumentFragment();for(var i=0;i<liveItems.length;i++){(function(item){var row=document.createElement("div");row.className="live-danmaku__row";var bubble=document.createElement("div");bubble.className="danmaku-bubble"+(item.isSelf?" is-self":"")+(item.entry?" is-entry":"");bubble.title="右键复制弹幕";bubble.addEventListener("contextmenu",function(ev){ev.preventDefault();liveCopyText(item.content,"i-"+item.id)});if(item.entry){bubble.appendChild(liveMakeEntryContent(item,false))}else{liveApplySkin(bubble,item.skinKey);var lv=liveMakeLevel(item.level||0),bd=liveMakeBadges(item.badgePlan);if(lv||bd){var pf=document.createElement("span");pf.className="danmaku-prefix";if(lv)pf.appendChild(lv);if(bd)pf.appendChild(bd);bubble.appendChild(pf)}if(item.username){var au=document.createElement("span");au.className="danmaku-author"+(item.tone?" danmaku-author--"+item.tone:"")+(item.ranked?" danmaku-author--ranked":"");au.textContent=item.username+(item.tone?"":"：");bubble.appendChild(au)}var tx=document.createElement("span");tx.className="danmaku-text";var segs=Array.isArray(item.segments)&&item.segments.length?item.segments:[{type:"text",text:item.content||""}];for(var s=0;s<segs.length;s++){var seg=segs[s];if(seg.type==="emote"&&seg.url&&!liveFailedUrls.has(seg.url)){(function(u,txt){var em=document.createElement("img");em.className="danmaku-emote";em.src=u;em.alt=txt||"";em.referrerPolicy="no-referrer";em.onerror=function(){liveMarkFailed(u);em.replaceWith(document.createTextNode(txt||""))};tx.appendChild(em)})(seg.url,seg.text)}else{tx.appendChild(document.createTextNode(seg.text||""))}}bubble.appendChild(tx)}row.appendChild(bubble);if(liveCopiedKey==="i-"+item.id){var cp=document.createElement("span");cp.className="danmaku-bubble__copied";cp.textContent="已复制";row.appendChild(cp)}else{var acts=document.createElement("div");acts.className="danmaku-bubble__actions";var cbtn=document.createElement("button");cbtn.type="button";cbtn.className="danmaku-bubble__action";cbtn.textContent="复制";cbtn.addEventListener("click",function(ev){ev.stopPropagation();liveCopyText(item.content,"i-"+item.id)});acts.appendChild(cbtn);if(liveDmCfg.canCompose&&!item.tone&&!item.isSelf&&!item.entry){var pbtn=document.createElement("button");pbtn.type="button";pbtn.className="danmaku-bubble__action danmaku-bubble__action--plus";pbtn.textContent="+1";pbtn.title="填入输入框跟发";pbtn.addEventListener("click",function(ev){ev.stopPropagation();livePrefill(item.content)});acts.appendChild(pbtn)}row.appendChild(acts)}frag.appendChild(row)})(liveItems[i])}liveDmList.replaceChildren(frag);if(liveAtBottom&&liveDmScroller){liveProgScroll=true;liveDmScroller.scrollTop=liveDmScroller.scrollHeight;setTimeout(function(){liveProgScroll=false},60)}liveSyncChrome()}',
    'function liveDisplayHistory(){var kw=liveKeyword.trim().toLowerCase();if(!kw)return liveHistory;var out=[];for(var i=0;i<liveHistory.length;i++){var e=liveHistory[i];if((e.content||"").toLowerCase().indexOf(kw)>=0||(e.username||"").toLowerCase().indexOf(kw)>=0)out.push(e)}return out}',
    'function liveEstH(item){var c=String(item.content||"").length+Math.min(String(item.username||"").length,10);var l=c<=20?1:Math.min(8,1+Math.ceil((c-20)/20));return l*18+10}',
    'function liveSumH(arr,from,to){var t=0;from=Math.max(0,from);to=Math.min(arr.length,to);for(var i=from;i<to;i++)t+=liveEstH(arr[i]);return t}',
    'function liveWallClock(ms){if(!(ms>0))return "";var d=new Date(ms);return String(d.getHours()).padStart(2,"0")+":"+String(d.getMinutes()).padStart(2,"0")}',
    'function liveRenderExpanded(){if(!liveExpanded||!liveDmAllBody)return;var entries=liveDisplayHistory();if(liveDmSearchClear)liveDmSearchClear.hidden=!liveKeyword;if(liveWinStart<0)liveWinStart=0;if(liveWinEnd>entries.length)liveWinEnd=entries.length;if(liveWinEnd<liveWinStart)liveWinStart=liveWinEnd;if(liveDmAllCount)liveDmAllCount.textContent=entries.length+" 条";var frag=document.createDocumentFragment();var topH=liveSumH(entries,0,liveWinStart);if(topH>0){var ts=document.createElement("div");ts.className="live-danmaku__spacer";ts.style.height=topH+"px";frag.appendChild(ts)}for(var i=liveWinStart;i<liveWinEnd;i++){(function(idx,item){var row=document.createElement("div");row.className="live-danmaku__expanded-row";row.setAttribute("data-danmaku-index",String(idx));row.title="右键复制弹幕";row.addEventListener("contextmenu",function(ev){ev.preventDefault();liveCopyText(item.content,"h-"+(item.id||idx))});var main=document.createElement("div");main.className="live-danmaku__expanded-main";if(item.entry){main.appendChild(liveMakeEntryContent(item,false))}else{var lv=liveMakeLevel(item.level||0),bd=liveMakeBadges(item.badgePlan);if(lv||bd){var pf=document.createElement("span");pf.className="danmaku-prefix";if(lv)pf.appendChild(lv);if(bd)pf.appendChild(bd);main.appendChild(pf)}if(item.username){var au=document.createElement("span");au.className="danmaku-author"+(item.tone?" danmaku-author--"+item.tone:"")+(item.ranked?" danmaku-author--ranked":"");au.textContent=item.username+(item.tone?"":"：");main.appendChild(au)}var tx=document.createElement("span");tx.className="danmaku-text";tx.textContent=item.content||"";main.appendChild(tx)}row.appendChild(main);var trail=document.createElement("div");trail.className="live-danmaku__expanded-trail";if(liveCopiedKey==="h-"+(item.id||idx)){var cp=document.createElement("span");cp.className="danmaku-bubble__copied";cp.textContent="已复制";trail.appendChild(cp)}else{if(liveDmCfg.canCompose&&!item.tone&&!item.isSelf&&!item.entry){var pb=document.createElement("button");pb.type="button";pb.className="live-danmaku__expanded-plus";pb.textContent="+1";pb.addEventListener("click",function(ev){ev.stopPropagation();livePrefill(item.content)});trail.appendChild(pb)}if(item.receivedAt){var tm=document.createElement("span");tm.className="live-danmaku__expanded-time";tm.textContent=liveWallClock(item.receivedAt);trail.appendChild(tm)}}row.appendChild(trail);frag.appendChild(row)})(i,entries[i])}var botH=liveSumH(entries,liveWinEnd,entries.length);if(botH>0){var bs=document.createElement("div");bs.className="live-danmaku__spacer";bs.style.height=botH+"px";frag.appendChild(bs)}if(entries.length===0){var hn=document.createElement("div");hn.className="live-danmaku__hint";hn.textContent=liveKeyword.trim()?"没有匹配的弹幕":"暂无弹幕";frag.appendChild(hn)}liveDmAllBody.replaceChildren(frag);if(liveDmAllReturnPill){if(liveKeyword.trim()||liveExpAtBottom||entries.length===0)liveDmAllReturnPill.hidden=true;else{liveDmAllReturnPill.hidden=false;liveDmAllReturnPill.classList.toggle("has-unread",liveExpUnread>0);liveDmAllReturnPill.textContent=liveExpUnread>0?("↓ "+(liveExpUnread>99?"99+":liveExpUnread)+" 条新弹幕"):"↓ 回到底部"}}}',
    'function liveOpenExpanded(focusSearch){if(!liveDmExpandedEl)return;liveExpanded=true;post("danmaku-mode",{});if(liveAutoTimer){clearTimeout(liveAutoTimer);liveAutoTimer=null}var entries=liveDisplayHistory();if(liveKeyword.trim()){liveWinStart=0;liveWinEnd=Math.min(entries.length,LIVE_WIN_SPAN)}else{liveWinEnd=entries.length;liveWinStart=Math.max(0,entries.length-LIVE_WIN_SPAN);liveExpAtBottom=true;liveExpUnread=0}syncLiveDmLayout();liveSyncChrome();liveRenderExpanded();if(!liveKeyword.trim()&&liveDmAllBody)liveDmAllBody.scrollTop=liveDmAllBody.scrollHeight;if(focusSearch&&liveDmSearchEl)setTimeout(function(){liveDmSearchEl.focus()},0)}',
    'function liveCloseExpanded(){if(!liveExpanded)return;liveExpanded=false;syncLiveDmLayout();liveScrollBottom()}',
    'if(liveDmScroller){liveDmScroller.addEventListener("scroll",function(){if(liveProgScroll||liveExpanded)return;var dist=liveDmScroller.scrollHeight-liveDmScroller.scrollTop-liveDmScroller.clientHeight;if(dist<=14){liveAtBottom=true;liveUnread=0;if(liveAutoTimer){clearTimeout(liveAutoTimer);liveAutoTimer=null}}else{liveAtBottom=false;liveArmAutoReturn()}liveSyncChrome()},{passive:true});liveDmScroller.addEventListener("wheel",function(){if(!liveAtBottom)liveArmAutoReturn()},{passive:true});liveDmScroller.addEventListener("pointerdown",function(){livePointerHeld=true;if(liveAutoTimer){clearTimeout(liveAutoTimer);liveAutoTimer=null}})}',
    'window.addEventListener("pointerup",function(){if(!livePointerHeld)return;livePointerHeld=false;if(!liveAtBottom)liveArmAutoReturn()});',
    'if(liveDmReturnPill)liveDmReturnPill.addEventListener("click",function(e){e.stopPropagation();liveScrollBottom()});',
    'if(liveDmExpandBtn)liveDmExpandBtn.addEventListener("click",function(e){e.stopPropagation();liveOpenExpanded(false)});',
    'if(liveDmSearchOpenBtn)liveDmSearchOpenBtn.addEventListener("click",function(e){e.stopPropagation();liveOpenExpanded(true)});',
    'if(liveDmCloseBtn)liveDmCloseBtn.addEventListener("click",function(e){e.stopPropagation();liveCloseExpanded()});',
    'if(liveDmAllReturnPill)liveDmAllReturnPill.addEventListener("click",function(e){e.stopPropagation();var arr=liveDisplayHistory();liveWinEnd=arr.length;liveWinStart=Math.max(0,arr.length-LIVE_WIN_SPAN);liveExpAtBottom=true;liveExpUnread=0;liveRenderExpanded();if(liveDmAllBody)liveDmAllBody.scrollTop=liveDmAllBody.scrollHeight});',
    'if(liveDmSearchEl){liveDmSearchEl.addEventListener("input",function(){liveKeyword=String(liveDmSearchEl.value||"");var arr=liveDisplayHistory();if(liveKeyword.trim()){liveWinStart=0;liveWinEnd=Math.min(arr.length,LIVE_WIN_SPAN);liveRenderExpanded();if(liveDmAllBody)liveDmAllBody.scrollTop=0}else{liveWinEnd=arr.length;liveWinStart=Math.max(0,arr.length-LIVE_WIN_SPAN);liveExpAtBottom=true;liveExpUnread=0;liveRenderExpanded();if(liveDmAllBody)liveDmAllBody.scrollTop=liveDmAllBody.scrollHeight}});liveDmSearchEl.addEventListener("pointerdown",function(e){e.stopPropagation()});liveDmSearchEl.addEventListener("click",function(e){e.stopPropagation()})}',
    'if(liveDmSearchClear)liveDmSearchClear.addEventListener("click",function(e){e.preventDefault();e.stopPropagation();if(!liveDmSearchEl)return;liveDmSearchEl.value="";liveKeyword="";var arr=liveDisplayHistory();liveWinEnd=arr.length;liveWinStart=Math.max(0,arr.length-LIVE_WIN_SPAN);liveExpAtBottom=true;liveExpUnread=0;liveRenderExpanded();if(liveDmAllBody)liveDmAllBody.scrollTop=liveDmAllBody.scrollHeight});',
    'if(liveDmAllBody){liveDmAllBody.addEventListener("scroll",function(){if(!liveExpanded||liveExpExpanding)return;var arr=liveDisplayHistory();if(!liveKeyword.trim()){var dist=liveDmAllBody.scrollHeight-liveDmAllBody.scrollTop-liveDmAllBody.clientHeight;if(dist<=14&&liveWinEnd>=arr.length){liveExpAtBottom=true;liveExpUnread=0;if(liveDmAllReturnPill)liveDmAllReturnPill.hidden=true}else{liveExpAtBottom=false}}if(!arr.length)return;var topH=liveSumH(arr,0,liveWinStart),botH=liveSumH(arr,liveWinEnd,arr.length);var gapUp=liveDmAllBody.scrollTop-topH,gapDn=(liveDmAllBody.scrollHeight-botH)-(liveDmAllBody.scrollTop+liveDmAllBody.clientHeight);var up=liveWinStart>0&&gapUp<LIVE_WIN_THRESH,dn=liveWinEnd<arr.length&&gapDn<LIVE_WIN_THRESH;if(!up&&!dn)return;liveExpExpanding=true;try{var oldS=liveWinStart,oldRow=up?liveDmAllBody.querySelector("[data-danmaku-index=\\""+oldS+"\\"]"):null,oldD=oldRow?oldRow.getBoundingClientRect().top-liveDmAllBody.getBoundingClientRect().top:0;if(up)liveWinStart=Math.max(0,oldS-LIVE_WIN_CHUNK);if(dn)liveWinEnd=Math.min(arr.length,liveWinEnd+LIVE_WIN_CHUNK);liveRenderExpanded();if(up&&oldRow){var newRow=liveDmAllBody.querySelector("[data-danmaku-index=\\""+oldS+"\\"]");if(newRow)liveDmAllBody.scrollTop+=(newRow.getBoundingClientRect().top-liveDmAllBody.getBoundingClientRect().top)-oldD}}finally{liveExpExpanding=false}},{passive:true})}',
    'if(liveDmBox)liveDmBox.addEventListener("dblclick",function(e){e.stopPropagation()});',
    'if(liveDmExpandedEl)liveDmExpandedEl.addEventListener("pointerdown",function(e){e.stopPropagation()});',
    'if(stageEl)stageEl.addEventListener("pointerdown",function(e){if(!liveExpanded)return;var t=e.target;if(t&&t.closest&&(t.closest("#liveDmExpanded")||t.closest(".controls")||t.closest(".rotation-controls")||t.closest(".float-task")||t.closest(".overlay")))return;liveCloseExpanded()});',
    'window.addEventListener("keydown",function(e){if(e.key==="Escape"&&!e.isComposing&&liveExpanded)liveCloseExpanded()});',
    'window.addEventListener("resize",syncLiveDmLayout);v.addEventListener("loadedmetadata",syncLiveDmLayout);',
    'window.__pushLiveDanmaku=function(batch){if(!Array.isArray(batch)||!batch.length)return;var hasSelf=false;for(var i=0;i<batch.length;i++){if(batch[i]&&batch[i].isSelf)hasSelf=true;liveItems.push(batch[i]);liveHistory.push(batch[i])}var limit=(liveAtBottom&&!liveExpanded)?LIVE_DM_MAX:LIVE_DM_HARD;if(liveItems.length>limit)liveItems=liveItems.slice(-limit);var dropped=0;if(liveHistory.length>LIVE_DM_HIST){dropped=liveHistory.length-LIVE_DM_HIST;liveHistory=liveHistory.slice(-LIVE_DM_HIST)}if(hasSelf){liveAtBottom=true;liveUnread=0}else if(!liveAtBottom){liveUnread+=batch.length}liveRenderStream();if(liveExpanded){if(liveKeyword.trim()){liveRenderExpanded()}else if(hasSelf||liveExpAtBottom){liveWinEnd=liveHistory.length;liveWinStart=Math.max(0,liveHistory.length-LIVE_WIN_SPAN);liveExpAtBottom=true;liveExpUnread=0;liveRenderExpanded();if(liveDmAllBody)liveDmAllBody.scrollTop=liveDmAllBody.scrollHeight}else{if(dropped>0){liveWinStart=Math.max(0,liveWinStart-dropped);liveWinEnd=Math.max(liveWinStart,liveWinEnd-dropped)}liveExpUnread+=batch.length;liveRenderExpanded()}}};',
    'window.__resetLiveDanmaku=function(){liveItems=[];liveHistory=[];liveAtBottom=true;liveUnread=0;liveExpAtBottom=true;liveExpUnread=0;if(liveAutoTimer){clearTimeout(liveAutoTimer);liveAutoTimer=null}liveRenderStream();if(liveExpanded)liveRenderExpanded()};',
    'window.__setLiveDanmakuConfig=function(cfg){if(!cfg||typeof cfg!=="object")return;if(typeof cfg.showBadges==="boolean")liveDmCfg.showBadges=cfg.showBadges;if(typeof cfg.showSkins==="boolean")liveDmCfg.showSkins=cfg.showSkins;if(typeof cfg.canCompose==="boolean")liveDmCfg.canCompose=cfg.canCompose;liveRenderStream();if(liveExpanded)liveRenderExpanded()};',
    'window.__setLiveBubbleSkins=function(styles){if(!styles||typeof styles!=="object")return;liveSkinStyles=styles;liveRenderStream()};',
    'syncLiveDmLayout();liveSyncChrome();',
    /* libpag WebGL 动画层（按需加载 libpag-4.5.106.min.js + libpag-4.5.106.wasm） */
    'var pagSdkPromise=null,giftPagHandle=null,entryPagHandle=null,giftPagGen=0,entryPagGen=0;',
    'var giftEffectEl=document.getElementById("giftEffect"),giftCanvasEl=document.getElementById("giftEffectCanvas"),entryEffectEl=document.getElementById("entryEffect"),entryBannerEl=document.getElementById("entryEffectBanner"),entryCanvasEl=document.getElementById("entryEffectCanvas"),entryContentEl=document.getElementById("entryEffectContent");',
    'function ensurePagSdk(){if(pagSdkPromise)return pagSdkPromise;pagSdkPromise=new Promise(function(resolve,reject){function init(){if(!window.libpag||typeof window.libpag.PAGInit!=="function"){reject(new Error("libpag unavailable"));return}window.libpag.PAGInit({locateFile:function(){return liveRuntimeBase+"/libpag-4.5.106.wasm"}}).then(resolve,reject)}if(window.libpag&&typeof window.libpag.PAGInit==="function"){init();return}var sc=document.createElement("script");sc.src=liveRuntimeBase+"/libpag-4.5.106.min.js";sc.onload=init;sc.onerror=function(){reject(new Error("libpag script load failed"))};document.head.appendChild(sc)}).catch(function(err){pagSdkPromise=null;throw err});return pagSdkPromise}',
    'function fitPagCanvas(canvas,w,h){var p=canvas.parentElement,bw=p?p.clientWidth:0,bh=p?p.clientHeight:0,cw=w,ch=h;if(bw>0&&bh>0&&w>0&&h>0){var s=Math.min(bw/w,bh/h);cw=Math.max(1,Math.floor(w*s));ch=Math.max(1,Math.floor(h*s))}canvas.style.width=cw+"px";canvas.style.height=ch+"px";return {cw:cw,ch:ch,bw:bw}}',
    'function loadPagOnCanvas(pagUrl,canvas){return Promise.all([ensurePagSdk(),fetch(pagUrl).then(function(r){if(!r.ok)throw new Error("pag http "+r.status);return r.arrayBuffer()})]).then(function(pair){var pag=pair[0],buf=pair[1];if(!buf||!buf.byteLength)return null;return pag.PAGFile.load(buf).then(function(file){var fitted=fitPagCanvas(canvas,file.width(),file.height());return pag.PAGView.init(file,canvas).then(function(view){if(!view){try{file.destroy()}catch(e){}return null}var durUs=typeof file.duration==="function"?file.duration():0;var durMs=isFinite(durUs)&&durUs>0?Math.round(durUs/1000):0;var dead=false;return {view:view,durationMs:durMs,cw:fitted.cw,bw:fitted.bw,destroy:function(){if(dead)return;dead=true;try{view.destroy()}catch(e){}try{file.destroy()}catch(e){}}}},function(err){try{file.destroy()}catch(e){}throw err})})})}',
    'window.__clearGiftPag=function(){giftPagGen++;if(giftEffectEl)giftEffectEl.classList.remove("is-playing");if(giftCanvasEl)giftCanvasEl.classList.remove("is-edge-fade-x");if(giftPagHandle){var h=giftPagHandle;giftPagHandle=null;h.destroy()}};',
    'window.__playGiftPag=function(pagUrl){window.__clearGiftPag();if(!giftCanvasEl||!giftEffectEl||!pagUrl)return Promise.resolve(false);var gen=giftPagGen;return loadPagOnCanvas(pagUrl,giftCanvasEl).then(function(h){if(gen!==giftPagGen){if(h)h.destroy();return false}if(!h)return false;giftPagHandle=h;giftCanvasEl.classList.toggle("is-edge-fade-x",h.bw>0&&h.cw>0&&(h.bw-h.cw)>2);h.view.setRepeatCount(1);giftEffectEl.classList.add("is-playing");return h.view.play().then(function(){return gen===giftPagGen},function(){if(gen===giftPagGen)window.__clearGiftPag();return false})}).catch(function(){if(gen===giftPagGen)window.__clearGiftPag();return false})};',
    'window.__fadeOutEntryBanner=function(){if(entryEffectEl)entryEffectEl.classList.remove("is-playing")};',
    'window.__clearEntryBanner=function(){entryPagGen++;if(entryEffectEl){entryEffectEl.classList.remove("is-playing");entryEffectEl.classList.remove("has-pag")}if(entryBannerEl)entryBannerEl.style.width="";if(entryCanvasEl)entryCanvasEl.classList.add("is-hidden");if(entryContentEl)entryContentEl.replaceChildren();if(entryPagHandle){var h=entryPagHandle;entryPagHandle=null;h.destroy()}};',
    'window.__playEntryBanner=function(payload){window.__clearEntryBanner();if(!entryEffectEl||!entryContentEl||!payload)return Promise.resolve(0);var gen=entryPagGen;entryContentEl.appendChild(liveMakeEntryContent(payload,true));if(!payload.pagUrl||!entryCanvasEl){entryEffectEl.classList.add("is-playing");return Promise.resolve(0)}return loadPagOnCanvas(payload.pagUrl,entryCanvasEl).then(function(h){if(gen!==entryPagGen){if(h)h.destroy();return 0}if(!h){entryEffectEl.classList.add("is-playing");return 0}entryPagHandle=h;entryCanvasEl.classList.remove("is-hidden");entryEffectEl.classList.add("has-pag");if(entryBannerEl&&h.cw>0)entryBannerEl.style.width=h.cw+"px";h.view.setRepeatCount(0);entryEffectEl.classList.add("is-playing");return h.view.play().then(function(){return gen===entryPagGen?(h.durationMs||0):0},function(){if(gen!==entryPagGen)return 0;if(entryPagHandle){entryPagHandle.destroy();entryPagHandle=null}entryCanvasEl.classList.add("is-hidden");entryEffectEl.classList.remove("has-pag");if(entryBannerEl)entryBannerEl.style.width="";return 0})}).catch(function(){if(gen===entryPagGen)entryEffectEl.classList.add("is-playing");return 0})};',
  ].join("\n");
}

function buildPlayerControlsJs(vod: boolean): string {
  return [
    'var controls=document.getElementById("controls"),playBtn=document.getElementById("ctrlPlay"),playIcon=document.getElementById("ctrlPlayIcon"),timeLabel=document.getElementById("timeLabel"),seekWrap=document.getElementById("seekWrap"),seekBar=document.getElementById("seekBar"),seekTip=document.getElementById("seekTip"),rateWrap=document.getElementById("rateWrap"),rateBtn=document.getElementById("ctrlRate"),rateMenu=document.getElementById("rateMenu"),volumeWrap=document.getElementById("volumeWrap"),muteBtn=document.getElementById("ctrlMute"),muteIcon=document.getElementById("ctrlMuteIcon"),volumePop=document.getElementById("volumePop"),volumeBar=document.getElementById("volumeBar"),fsBtn=document.getElementById("ctrlFs"),fsIcon=document.getElementById("ctrlFsIcon"),rotWrap=document.getElementById("rotationControls"),rotateLeftBtn=document.getElementById("rotateLeft"),rotateRightBtn=document.getElementById("rotateRight"),rotateAngleBtn=document.getElementById("rotateAngle");',
    'var vodMode=' + (vod ? 'true' : 'false') + ';var seekHeld=false,seekPreviewTime=0;var rateOptions=[0.75,1,1.25,1.5,2];var rateIndex=1;var rateCloseTimer=null,volumeCloseTimer=null;var lastAudibleVolume=v.volume>0?v.volume:1,volumeBeforeMute=v.volume>0?v.volume:1,lastMutedState=!!v.muted;var compactMode=window.innerWidth<420;try{var storedRate=Number(localStorage.getItem("desktop48:playback:rate"));var storedRateIndex=rateOptions.indexOf(storedRate);if(vodMode&&storedRateIndex>=0)rateIndex=storedRateIndex}catch(e){}',
    'var ICON_PLAY="M5 3l14 9-14 9V3z",ICON_PAUSE="M6 4h4v16H6zM14 4h4v16h-4z",ICON_VOL_ON="M11 5 6 9H4v6h2l5 4zM14.5 8.5a5 5 0 0 1 0 7M17 5.5a9 9 0 0 1 0 13",ICON_VOL_OFF="M11 5 6 9H4v6h2l5 4zM20 9.5 15 14.5M15 9.5l5 5",ICON_FS="M8 3H5a2 2 0 0 0-2 2v3M16 3h3a2 2 0 0 1 2 2v3M21 16v3a2 2 0 0 1-2 2h-3M3 16v3a2 2 0 0 0 2 2h3",ICON_FS_EXIT="M8 3v3a2 2 0 0 1-2 2H3M21 8h-3a2 2 0 0 1-2-2V3M3 16h3a2 2 0 0 1 2 2v3M16 21v-3a2 2 0 0 1 2-2h3";',
    'var hintEl=document.getElementById("shortcutHint"),hintTimer=null,hideTimer=null,rotation=0,isRadioStage=!!document.querySelector(".stage.radio");',
    'if(isRadioStage&&rotWrap)rotWrap.hidden=true;',
    'function closePopups(){if(rateMenu){rateMenu.hidden=true;if(rateBtn){rateBtn.classList.remove("is-open");rateBtn.setAttribute("aria-expanded","false")}}if(volumePop){volumePop.hidden=true;if(muteBtn){muteBtn.classList.remove("is-open");muteBtn.setAttribute("aria-expanded","false")}}var qp=document.getElementById("qualityPanel"),qb=document.getElementById("qualityBtn");if(qp)qp.hidden=true;if(qb){qb.classList.remove("is-open");qb.setAttribute("aria-expanded","false")}}',
    'function notifyHint(text){if(hintEl){hintEl.textContent=text;hintEl.classList.add("show");clearTimeout(hintTimer);hintTimer=setTimeout(function(){hintEl.classList.remove("show")},1000)}revealControls()}',
    'function revealControls(){var wasHidden=controls.classList.contains("is-hidden");controls.classList.remove("is-hidden");controls.removeAttribute("inert");clearTimeout(hideTimer);hideTimer=null;if(stageEl)stageEl.classList.remove("is-cursor-hidden");if(wasHidden){post("live-action",{action:"controls",active:true});if(typeof syncLiveDmLayout==="function")syncLiveDmLayout();if(typeof vodSyncReturnPill==="function")vodSyncReturnPill()}if(!ended&&!v.paused){hideTimer=setTimeout(function(){if(!v.paused&&!ended&&!controls.matches(":hover")&&!controls.contains(document.activeElement)){closePopups();controls.classList.add("is-hidden");controls.setAttribute("inert","");if(stageEl)stageEl.classList.add("is-cursor-hidden");post("live-action",{action:"controls",active:false});if(typeof syncLiveDmLayout==="function")syncLiveDmLayout();if(typeof vodSyncReturnPill==="function")vodSyncReturnPill()}},2400)}}',
    'function holdControls(){var wasHidden=controls.classList.contains("is-hidden");clearTimeout(hideTimer);hideTimer=null;controls.classList.remove("is-hidden");controls.removeAttribute("inert");if(stageEl)stageEl.classList.remove("is-cursor-hidden");if(wasHidden){post("live-action",{action:"controls",active:true});if(typeof syncLiveDmLayout==="function")syncLiveDmLayout();if(typeof vodSyncReturnPill==="function")vodSyncReturnPill()}}',
    'function volumeHint(){return (v.muted||v.volume<=0)?"静音":"音量 "+Math.round(v.volume*100)+"%"}',
    'function toggleMuteControl(){if(v.muted&&v.volume<=0){v.volume=volumeBeforeMute>0?volumeBeforeMute:(lastAudibleVolume>0?lastAudibleVolume:1)}v.muted=!v.muted;saveVolume();syncControls();notifyHint(volumeHint())}',
    'function adjustVolumeBy(delta){if(v.muted&&delta>0){v.muted=false;var base=volumeBeforeMute>0?volumeBeforeMute:(lastAudibleVolume>0?lastAudibleVolume:1);var next=Math.max(0,Math.min(1,Math.round((base+delta)*1000)/1000));v.volume=next;if(next>0)lastAudibleVolume=next;saveVolume();syncControls();notifyHint(volumeHint());return}var next=Math.max(0,Math.min(1,Math.round((v.volume+delta)*1000)/1000));v.volume=next;if(next>0)lastAudibleVolume=next;saveVolume();syncControls();notifyHint(volumeHint())}',
    'function applyRotation(){if(isRadioStage)return;if(rotation%180===0){v.style.position="";v.style.left="";v.style.top="";v.style.width="";v.style.height="";v.style.transform=rotation?"rotate("+rotation+"deg)":""}else{var st=document.querySelector(".stage");if(!st)return;var w=st.clientWidth,h=st.clientHeight;v.style.position="absolute";v.style.left="50%";v.style.top="50%";v.style.width=h+"px";v.style.height=w+"px";v.style.transform="translate(-50%,-50%) rotate("+rotation+"deg)"}syncRotationUi();postAspect()}',
    'function syncRotationUi(){if(!rotateAngleBtn)return;rotateAngleBtn.textContent=rotation+"°";rotateAngleBtn.classList.toggle("is-zero",rotation===0);rotateAngleBtn.setAttribute("aria-disabled",rotation===0?"true":"false");rotateAngleBtn.title=rotation===0?"当前未旋转":"重置为 0°（当前 "+rotation+"° · 快捷键 0）";rotateAngleBtn.setAttribute("aria-label",rotation===0?"当前未旋转":"当前旋转 "+rotation+" 度，点击重置")}',
    'if(rotateLeftBtn)rotateLeftBtn.addEventListener("click",function(){rotateBy(-90)});if(rotateRightBtn)rotateRightBtn.addEventListener("click",function(){rotateBy(90)});if(rotateAngleBtn)rotateAngleBtn.addEventListener("click",function(){if(rotation!==0)resetRotation()});',
    'function rotateBy(delta){if(isRadioStage){notifyHint("电台直播不支持画面旋转");return}rotation=((rotation+delta)%360+360)%360;applyRotation();notifyHint(rotation===0?"画面方向已恢复":"画面已旋转 "+rotation+"°")}',
    'function resetRotation(){if(isRadioStage){notifyHint("电台直播不支持画面旋转");return}if(rotation===0){notifyHint("画面方向已恢复");return}rotation=0;applyRotation();notifyHint("画面方向已恢复")}',
    'function clockText(sec){if(!isFinite(sec)||sec<0)return "00:00";var s=Math.floor(sec),h=Math.floor(s/3600),m=Math.floor((s%3600)/60),r=s%60;return (h>0?h+":"+String(m).padStart(2,"0"):String(m))+":"+String(r).padStart(2,"0")}',
    'function syncProgress(){var fill=0;if(vodMode&&isFinite(v.duration)&&v.duration>0){var shown=seekHeld?seekPreviewTime:(v.currentTime||0);shown=Math.max(0,Math.min(v.duration,shown));timeLabel.textContent=compactMode?clockText(shown):(clockText(shown)+" / "+clockText(v.duration));if(!seekHeld)seekBar.value=String(Math.round((v.currentTime||0)/v.duration*1000));fill=shown/v.duration*100;seekBar.setAttribute("aria-label","播放进度 "+clockText(shown)+" / "+clockText(v.duration))}else if(timeLabel){timeLabel.textContent="回放"}seekBar.style.setProperty("--fill",Math.max(0,Math.min(100,fill))+"%")}',
    'function saveRate(rate){try{localStorage.setItem("desktop48:playback:rate",String(rate))}catch(e){}}',
    'function applyRate(){var rate=rateOptions[rateIndex]||1;try{v.playbackRate=rate}catch(e){}if(rateBtn){rateBtn.textContent=rate+"x";rateBtn.setAttribute("aria-label","播放倍速 "+rate+"x");rateBtn.title="播放倍速 "+rate+"x · 点击切换";rateBtn.classList.toggle("is-active",rate!==1)}if(rateMenu){var opts=rateMenu.querySelectorAll(".rate-option");for(var i=0;i<opts.length;i++){var r=parseFloat(opts[i].getAttribute("data-rate"));if(r===rate){opts[i].classList.add("is-current");opts[i].setAttribute("aria-checked","true")}else{opts[i].classList.remove("is-current");opts[i].setAttribute("aria-checked","false")}}}}',
    'function syncControls(){if(!v.muted&&v.volume>0)lastAudibleVolume=v.volume;if(!lastMutedState&&v.muted)volumeBeforeMute=Math.max(v.volume,lastAudibleVolume);lastMutedState=!!v.muted;if(playIcon)playIcon.setAttribute("d",ended?ICON_PLAY:(v.paused?ICON_PLAY:ICON_PAUSE));playBtn.setAttribute("aria-label",ended?"播放已结束":(v.paused?"播放":"暂停"));playBtn.title=ended?"播放已结束":(v.paused?"播放（空格）":"暂停（空格）");playBtn.disabled=!!ended;var silenced=v.muted||v.volume<=0;if(muteIcon)muteIcon.setAttribute("d",silenced?ICON_VOL_OFF:ICON_VOL_ON);muteBtn.setAttribute("aria-label",silenced?"取消静音":"静音");muteBtn.title=silenced?"取消静音（M）":"静音（M · 当前音量 "+Math.round(v.volume*100)+"%）";if(document.activeElement!==volumeBar)volumeBar.value=String(Math.round((silenced?0:v.volume)*100));volumeBar.style.setProperty("--fill",(silenced?0:Math.round(v.volume*100))+"%");volumeBar.setAttribute("aria-label","音量 "+(silenced?0:Math.round(v.volume*100))+"%");var fs=isFullscreenActive();if(fsIcon)fsIcon.setAttribute("d",fs?ICON_FS_EXIT:ICON_FS);fsBtn.setAttribute("aria-label",fs?"退出全屏":"全屏");fsBtn.title=fs?"退出全屏（F）":"全屏（F）";if(!seekHeld)seekBar.value=String(vodMode&&isFinite(v.duration)&&v.duration>0?Math.round((v.currentTime||0)/v.duration*1000):0);syncProgress()}',
    'function controlPlay(){if(ended)return;if(v.ended&&!vodMode)return;if(v.ended){v.currentTime=0;hideOverlay()}var p=v.play();if(p&&p.catch)p.catch(function(e){if(e&&e.name!=="NotAllowedError")schedule((e&&e.message)||"播放失败")})}',
    'playBtn.addEventListener("click",function(){if(ended||(v.ended&&!vodMode))return;if(v.paused)controlPlay();else v.pause()});',
    'muteBtn.addEventListener("click",function(){toggleMuteControl()});',
    'rateBtn.addEventListener("click",function(){if(!vodMode)return;rateIndex=(rateIndex+1)%rateOptions.length;applyRate();saveRate(rateOptions[rateIndex]);notifyHint("倍速 "+rateOptions[rateIndex]+"x")});',
    'volumeBar.addEventListener("input",function(){var val=parseFloat(volumeBar.value);if(!isFinite(val))return;var next=Math.max(0,Math.min(1,val/100));v.volume=next;if(next>0){v.muted=false;lastAudibleVolume=next}saveVolume();syncControls();notifyHint(volumeHint())});',
    'if(volumeWrap){volumeWrap.addEventListener("wheel",function(e){if(e.deltaY===0)return;e.preventDefault();var base=(v.muted||v.volume<=0)?0:v.volume;var next=Math.max(0,Math.min(1,Math.round((base+(e.deltaY<0?0.05:-0.05))*100)/100));if(next===base)return;v.volume=next;if(next>0){v.muted=false;lastAudibleVolume=next}saveVolume();syncControls();notifyHint(volumeHint())},{passive:false})}',
    'function openRate(){clearTimeout(rateCloseTimer);clearTimeout(volumeCloseTimer);if(volumePop){volumePop.hidden=true;if(muteBtn){muteBtn.classList.remove("is-open");muteBtn.setAttribute("aria-expanded","false")}}if(!vodMode||!rateMenu)return;rateMenu.hidden=false;if(rateBtn){rateBtn.classList.add("is-open");rateBtn.setAttribute("aria-expanded","true")}}',
    'function scheduleCloseRate(){clearTimeout(rateCloseTimer);rateCloseTimer=setTimeout(function(){if(rateMenu)rateMenu.hidden=true;if(rateBtn){rateBtn.classList.remove("is-open");rateBtn.setAttribute("aria-expanded","false")}},220)}',
    'function openVolume(){clearTimeout(volumeCloseTimer);clearTimeout(rateCloseTimer);if(rateMenu){rateMenu.hidden=true;if(rateBtn){rateBtn.classList.remove("is-open");rateBtn.setAttribute("aria-expanded","false")}}if(!volumePop)return;volumePop.hidden=false;if(muteBtn){muteBtn.classList.add("is-open");muteBtn.setAttribute("aria-expanded","true")}}',
    'function scheduleCloseVolume(){clearTimeout(volumeCloseTimer);volumeCloseTimer=setTimeout(function(){if(volumePop)volumePop.hidden=true;if(muteBtn){muteBtn.classList.remove("is-open");muteBtn.setAttribute("aria-expanded","false")}},220)}',
    'if(rateMenu)rateMenu.addEventListener("dblclick",function(e){e.stopPropagation()});if(volumePop)volumePop.addEventListener("dblclick",function(e){e.stopPropagation()});if(volumeBar)volumeBar.addEventListener("pointerdown",function(e){e.stopPropagation()});',
    'if(rateWrap){rateWrap.addEventListener("mouseenter",openRate);rateWrap.addEventListener("mouseleave",scheduleCloseRate)}if(rateMenu){var rateOpts=rateMenu.querySelectorAll(".rate-option");for(var ri=0;ri<rateOpts.length;ri++){(function(btn){btn.addEventListener("click",function(){var chosen=parseFloat(btn.getAttribute("data-rate"));if(!isFinite(chosen))return;var idx=rateOptions.indexOf(chosen);if(idx>=0)rateIndex=idx;applyRate();saveRate(rateOptions[rateIndex]);closePopups();notifyHint("倍速 "+rateOptions[rateIndex]+"x")})})(rateOpts[ri])}}',
    'if(volumeWrap){volumeWrap.addEventListener("mouseenter",openVolume);volumeWrap.addEventListener("mouseleave",scheduleCloseVolume)}',
    'fsBtn.addEventListener("click",function(){toggleFullscreen()});',
    'function commitSeek(){if(!seekHeld)return;seekHeld=false;if(isFinite(v.duration)&&v.duration>0){var target=Math.max(0,Math.min(v.duration,seekPreviewTime));try{v.currentTime=target;if(typeof followVodDanmakuAfterSeek==="function")followVodDanmakuAfterSeek(target)}catch(e){}}if(seekTip)seekTip.hidden=true;syncProgress()}',
    'seekBar.addEventListener("pointerdown",function(e){e.stopPropagation()});',
    'seekBar.addEventListener("input",function(){if(!(isFinite(v.duration)&&v.duration>0))return;seekHeld=true;var ratio=Math.max(0,Math.min(1,parseFloat(seekBar.value)/1000));seekPreviewTime=v.duration*ratio;if(seekWrap&&seekTip){seekTip.textContent=clockText(seekPreviewTime);seekTip.style.left=(ratio*100)+"%";seekTip.hidden=false}syncProgress()});',
    'seekBar.addEventListener("change",function(){commitSeek()});',
    'seekBar.addEventListener("pointercancel",function(){commitSeek()});',
    'seekBar.addEventListener("blur",function(){commitSeek()});',
    'if(seekWrap){seekWrap.addEventListener("mousemove",function(e){if(!vodMode||!(v.duration>0)||!seekTip)return;var rect=seekWrap.getBoundingClientRect();if(!rect.width)return;var ratio=Math.max(0,Math.min(1,(e.clientX-rect.left)/rect.width));seekTip.textContent=clockText(v.duration*ratio);seekTip.style.left=(ratio*100)+"%";seekTip.hidden=false});seekWrap.addEventListener("mouseleave",function(){if(seekTip)seekTip.hidden=true})}',
    'seekBar.hidden=!vodMode;if(seekWrap)seekWrap.hidden=!vodMode;if(rateWrap)rateWrap.hidden=!vodMode;rateBtn.hidden=!vodMode;controls.classList.toggle("is-vod",vodMode);applyRate();',
    'v.addEventListener("play",function(){syncControls();revealControls()});v.addEventListener("pause",function(){syncControls();holdControls()});v.addEventListener("playing",syncControls);v.addEventListener("ended",function(){syncControls();holdControls()});v.addEventListener("volumechange",syncControls);v.addEventListener("timeupdate",function(){syncProgress();if(typeof syncVodDanmaku==="function")syncVodDanmaku(v.currentTime||0)});',
    'v.addEventListener("loadedmetadata",function(){seekBar.hidden=!vodMode;if(seekWrap)seekWrap.hidden=!vodMode;if(rateWrap)rateWrap.hidden=!vodMode;rateBtn.hidden=!vodMode;applyRate();syncControls()});',
    'v.addEventListener("click",function(){revealControls()});',
    'v.addEventListener("dblclick",function(e){e.preventDefault();var fs=isFullscreenActive();notifyHint(fs?"退出全屏":"全屏");toggleFullscreen()});',
    'controls.addEventListener("mouseenter",holdControls);controls.addEventListener("focusin",holdControls);controls.addEventListener("mouseleave",function(){if(!v.paused&&!ended)revealControls()});controls.addEventListener("focusout",function(e){if(!e.relatedTarget||!controls.contains(e.relatedTarget)){if(!v.paused&&!ended)revealControls()}});',
    'var stageEl=document.querySelector(".stage");if(stageEl)stageEl.addEventListener("mousemove",function(){revealControls()});',
    'window.addEventListener("resize",function(){compactMode=window.innerWidth<420;syncProgress();applyRotation()});document.addEventListener("fullscreenchange",function(){setTimeout(function(){applyRotation();syncControls()},50)});document.addEventListener("webkitfullscreenchange",function(){setTimeout(function(){applyRotation();syncControls()},50)});',
    'syncRotationUi();syncControls();revealControls();',
  ].join("");
}

const LIVE_HLS_DESTROY_JS = 'function destroy(){destroying=true;suppressPauseUntil=Date.now()+500;suppressErrorsUntil=Date.now()+500;if(hls){try{hls.destroy()}catch(e){}hls=null}try{v.pause();v.removeAttribute("src");v.load()}catch(e){}destroying=false}';

const LIVE_DESTROY_JS = 'function destroy(){if(!player)return;destroying=true;suppressPauseUntil=Date.now()+500;try{player.pause();player.unload();player.detachMediaElement();player.destroy()}catch(e){}player=null;destroying=false}';

const VOD_CONNECT_JS = [
  'function isHls(){try{return new URL(url).pathname.toLowerCase().endsWith(".m3u8")}catch(e){return url.split(/[?#]/,1)[0].toLowerCase().endsWith(".m3u8")}}',
  'function destroy(){destroying=true;suppressPauseUntil=Date.now()+500;suppressErrorsUntil=Date.now()+500;if(hls){try{hls.destroy()}catch(e){}hls=null}try{v.pause();v.removeAttribute("src");v.load()}catch(e){}destroying=false}',
  'function startPlayback(){var p=v.play();if(p&&p.catch)p.catch(function(e){if(e&&e.name==="NotAllowedError"){userPaused=false;phase("请点击按钮播放");post("blocked",{});showOverlay("自动播放被阻止","点击下方按钮播放真实回放",false,"点击播放",function(){var r=v.play();if(r&&r.catch)r.catch(function(err){schedule(err&&err.message||err)})},false)}else{schedule(e&&e.message||e)}})}',
  'function connect(){if(ended)return;lastProgressAt=Date.now();if(isHls()){if(window.Hls&&window.Hls.isSupported()){engineLabel="hls.js 1.7.4";phase("hls.js 加载中");post("engine",{engine:engineLabel});showOverlay("正在加载真实回放","hls.js 加载列表中",true,null,null,true);try{hls=new window.Hls({maxBufferLength:18});hls.on(window.Hls.Events.ERROR,function(_e,d){if(d.fatal)schedule((d.type||"hls")+": "+(d.details||"fatal"))});hls.on(window.Hls.Events.MANIFEST_PARSED,startPlayback);hls.loadSource(url);hls.attachMedia(v)}catch(e){schedule(e&&e.message||e)}return}if(v.canPlayType("application/vnd.apple.mpegurl")){engineLabel="native HLS";phase("native HLS 加载中");post("engine",{engine:engineLabel});showOverlay("正在加载真实回放","native HLS 加载中",true,null,null,true);v.src=url;v.load();startPlayback();return}failNow("当前 WebView 不支持 HLS 回放");return}engineLabel="native video";phase("原生 video 加载中");post("engine",{engine:engineLabel});showOverlay("正在加载真实回放","native video 加载中",true,null,null,true);try{v.src=url;v.load();startPlayback()}catch(e){schedule(e&&e.message||e)}}',
].join("");

const LIVE_CONNECT_JS = 'function connect(){if(ended)return;if(!window.mpegts||!window.mpegts.isSupported()){failNow("mpegts.js 未加载或 MSE 不可用");return}phase("连接真实 RTMP 流…");showOverlay("正在连接真实直播","加载本地 HTTP-FLV 代理",true,null,null,true);lastProgressAt=Date.now();try{player=window.mpegts.createPlayer({type:"flv",isLive:true,url:url,cors:true},{enableWorker:false,enableStashBuffer:false,autoCleanupSourceBuffer:true,lazyLoad:false});player.on(window.mpegts.Events.ERROR,function(type,detail,info){schedule(type+": "+detail+(info?" "+info:""))});player.attachMediaElement(v);player.load();var p=player.play();if(p&&p.catch)p.catch(function(e){if(e&&e.name==="NotAllowedError"){userPaused=false;phase("请点击按钮播放");post("blocked",{});showOverlay("自动播放被阻止","点击下方按钮播放真实直播",false,"点击播放",function(){var r=v.play();if(r&&r.catch)r.catch(function(err){schedule(err&&err.message||err)})},false)}else{schedule(e&&e.message||e)}})}catch(e){schedule(e&&e.message||e)}}';
const LIVE_HLS_CONNECT_JS = [
  'function startLivePlayback(){var p=v.play();if(p&&p.catch)p.catch(function(e){if(e&&e.name==="NotAllowedError"){userPaused=false;phase("请点击按钮播放");post("blocked",{});showOverlay("自动播放被阻止","点击下方按钮播放真实直播",false,"点击播放",function(){var r=v.play();if(r&&r.catch)r.catch(function(err){schedule(err&&err.message||err)})},false)}else{schedule(e&&e.message||e)}})}',
  'function connect(){if(ended)return;lastProgressAt=Date.now();phase("连接 B 站 HLS 直播…");showOverlay("正在连接真实直播","加载本地 HLS 代理",true,null,null,true);if(window.Hls&&window.Hls.isSupported()){engineLabel="hls.js 1.7.4";phase("hls.js 加载中");post("engine",{engine:engineLabel});try{hls=new window.Hls({maxBufferLength:18,liveSyncDurationCount:3});hls.on(window.Hls.Events.ERROR,function(_e,d){if(d.fatal)schedule((d.type||"hls")+": "+(d.details||"fatal"))});hls.on(window.Hls.Events.MANIFEST_PARSED,startLivePlayback);hls.loadSource(url);hls.attachMedia(v)}catch(e){schedule(e&&e.message||e)}return}if(v.canPlayType("application/vnd.apple.mpegurl")){engineLabel="native HLS";phase("native HLS 加载中");post("engine",{engine:engineLabel});v.src=url;v.load();startLivePlayback();return}failNow("当前 WebView 不支持 HLS 直播");}',
].join("");

/** 失败/重试文案按模式不同，其余重试节流逻辑一致。 */
function buildRetryJs(vod: boolean): string {
  const failAction = vod ? "重试" : "重新加载";
  const retryGuard = vod ? "" : "if(ended)return;";
  const retryReset = vod ? "ended=false;failed=false;userPaused=false;retry=0;" : "retry=0;failed=false;userPaused=false;";
  const exhausted = vod ? "；已重试 3 次仍失败" : "；自动重连 3 次仍失败";
  const interrupted = vod ? "播放中断" : "连接中断";
  const attemptUnit = vod ? "次重试…" : "次重连…";
  // 直播重试耗尽先交回宿主核对直播状态（确认下播才进结束卡，仍在播则展示加载失败卡），
  // 不再由孤岛直接判定下播。VOD 失败仍展示失败卡并由用户重载。
  const exhaustedAction = vod
    ? `failNow(String(message)+"${exhausted}")`
    : 'ended=true;failed=true;phase("加载失败");post("exhausted",{message:String(message)});showOverlay("直播暂时无法加载","",false,null,null,true);destroy()';
  return [
    `function failNow(message){failed=true;phase("播放失败");post("error",{message:String(message)});showOverlay("播放失败",String(message),false,"${failAction}",retryNow,false)}`,
    `function retryNow(){${retryGuard}${retryReset}clearTimeout(retryTimer);retryTimer=null;destroy();lastProgressAt=Date.now();connect()}`,
    `function schedule(message){if(ended)return;if(retryTimer!==null)return;if(retry>=3){${exhaustedAction};return}retry++;phase("${interrupted}，正在第 "+retry+" ${attemptUnit}");post("reconnecting",{attempt:retry,message:String(message)});showOverlay("${interrupted}","正在第 "+retry+" ${attemptUnit}",true,null,null,true);destroy();retryTimer=setTimeout(function(){retryTimer=null;connect()},retry*1000)}`,
  ].join("");
}

function buildMediaListenersJs(vod: boolean): string {
  return [
    vod
      ? 'v.addEventListener("loadedmetadata",function(){postAspect();phase("就绪");post("ready",{duration:isFinite(v.duration)?v.duration:0})});'
      : 'v.addEventListener("loadedmetadata",function(){postAspect();phase("已就绪");post("ready",{})});',
    'v.addEventListener("loadeddata",postAspect);v.addEventListener("resize",postAspect);',
    vod
      ? 'v.addEventListener("playing",function(){retry=0;failed=false;userPaused=false;lastProgressAt=Date.now();hideOverlay();postAspect();phase("正在播放真实回放"+(engineLabel?" · "+engineLabel:""));post("playing",{currentTime:v.currentTime||0})});'
      : 'v.addEventListener("playing",function(){retry=0;failed=false;userPaused=false;lastProgressAt=Date.now();hideOverlay();postAspect();phase("正在播放真实直播");post("playing",{})});',
    'v.addEventListener("waiting",function(){if(!ended&&!destroying&&!userPaused){phase("缓冲中…");post("buffering",{});showOverlay("缓冲中…","",true,null,null,true)}});',
    'v.addEventListener("play",function(){userPaused=false});',
    'v.addEventListener("pause",function(){if(v.ended||destroying||Date.now()<suppressPauseUntil)return;userPaused=true;hideOverlay();phase("已暂停");post("paused",{})});',
    vod
      ? 'v.addEventListener("ended",function(){ended=true;hideOverlay();showOverlay("回放结束","",false,"重新播放",retryNow,false);phase("回放结束");post("ended",{})});'
      : 'v.addEventListener("ended",function(){ended=true;hideOverlay();showOverlay("直播已结束","",false,null,null,true);phase("直播已结束");post("ended",{})});',
    vod
      ? 'v.addEventListener("error",function(){if(!hls&&!destroying&&!ended&&Date.now()>=suppressErrorsUntil){var e=v.error;schedule(e?("media error "+e.code+" "+(e.message||"")):"media error")}});'
      : 'v.addEventListener("error",function(){var e=v.error;if(!ended&&!destroying)schedule(e?("media error "+e.code):"media error")});',
  ].join("\n");
}

function buildWatchdogJs(vod: boolean): string {
  const stallMessage = vod ? "长时间无画面推进，重建回放播放器" : "长时间无画面推进，重建播放器";
  const tickGuard = vod ? "" : "!v.paused&&!v.ended&&";
  const intervalMs = vod ? 750 : 1000;
  return `setInterval(function(){var now=Date.now();if(!document.hidden&&document.visibilityState==="visible"&&!ended&&!failed&&!v.paused&&retryTimer===null){if(Math.abs((v.currentTime||0)-lastTime)>0.01){lastTime=v.currentTime||0;lastProgressAt=now}else if(now-lastProgressAt>15000){lastProgressAt=now;schedule("${stallMessage}");return}}if(${tickGuard}isFinite(v.duration)&&v.duration>0)post("tick",{currentTime:v.currentTime||0,duration:v.duration})},${intervalMs});`;
}

function buildVisibilityJs(vod: boolean): string {
  const resume = vod ? "startPlayback()" : "var p=v.play();if(p&&p.catch)p.catch(function(){})";
  return `document.addEventListener("visibilitychange",function(){lastProgressAt=Date.now();if(document.visibilityState!=="visible"||ended)return;if(failed){retryNow();return}if(!userPaused){${resume}}});`;
}

function buildRuntimeScript(
  vod: boolean,
  source: string,
  playbackDanmaku: PlaybackDanmakuIslandOptions | null = null,
  liveHls = false,
  runtimeBaseUrl = DEFAULT_PLAYER_RUNTIME_BASE_URL,
  live: LivePlayerIslandOptions | null = null,
): string {
  return [
    "(function(){",
    `var url=${source};var v=document.getElementById("v");var st=null;var hls=null;var player=null;var retry=0;var retryTimer=null;var ended=false;var failed=false;var userPaused=false;var destroying=false;var suppressPauseUntil=0;var suppressErrorsUntil=0;var lastProgressAt=Date.now();var lastTime=0;var engineLabel="";`,
    'function post(kind,payload){try{window.nsh.postMessage(JSON.stringify(Object.assign({kind:kind},payload||{})))}catch(e){}}',
    'function phase(text){if(st)st.textContent=text}',
    PLAYER_OVERLAY_JS,
    PLAYER_SHARED_JS,
    PLAYER_FLOAT_TASK_JS,
    buildPlayerControlsJs(vod),
    vod && playbackDanmaku?.available ? buildVodDanmakuJs(playbackDanmaku) : "",
    vod ? "" : buildLiveControlsJs(),
    vod ? "" : buildLiveDanmakuAndEffectsJs(runtimeBaseUrl, live),
    PLAYER_CAROUSEL_JS,
    'var lastAspect=0;function postAspect(){if(!v.videoWidth||!v.videoHeight)return;var aspect=(rotation%180===0)?v.videoWidth/v.videoHeight:v.videoHeight/v.videoWidth;if(Math.abs(aspect-lastAspect)<0.005)return;lastAspect=aspect;post("meta",{aspect:aspect})}',
    vod ? VOD_CONNECT_JS : liveHls ? LIVE_HLS_DESTROY_JS + "\n" + LIVE_HLS_CONNECT_JS : LIVE_DESTROY_JS + "\n" + LIVE_CONNECT_JS,
    buildRetryJs(vod),
    buildMediaListenersJs(vod),
    'window.addEventListener("online",function(){if(!ended&&failed)retryNow()});',
    buildVisibilityJs(vod),
    buildWatchdogJs(vod),
    vod ? 'if(document.readyState==="loading")document.addEventListener("DOMContentLoaded",connect);else connect();' : "connect();",
    "})();",
  ].filter((line) => line !== "").join("\n");
}

function isHlsPlaybackUrl(url: string): boolean {
  return url.split(/[?#]/, 1)[0].toLowerCase().endsWith(".m3u8");
}

/** 按模式生成播放器页面 HTML；播放器运行时由本机媒体服务按不可变文件名缓存提供。 */
export function buildPlayerHtml(options: PlayerIslandOptions): string {
  const vod = options.mode === "vod";
  const label = vod ? "真实回放" : "真实直播";
  const safeTitle = escapeLiveHtml(options.title || label);
  const source = JSON.stringify(options.url).replace(/</g, "\\u003c");
  const playbackDanmaku = vod ? (options.playbackDanmaku ?? null) : null;
  const liveHls = !vod && isHlsPlaybackUrl(options.url);
  const runtimeFile = vod ? (isHlsPlaybackUrl(options.url) ? "hls-1.7.4.js" : "") : (liveHls ? "hls-1.7.4.js" : "mpegts-1.8.2.js");
  const runtimeBanner = runtimeFile === "" ? "native video" : ((vod || liveHls) ? "hls.js 1.7.4 · bundled" : "mpegts.js 1.8.2 · bundled");
  const runtimeBaseUrl = (options.runtimeBaseUrl || DEFAULT_PLAYER_RUNTIME_BASE_URL).replace(/\/+$/, "");
  const runtimeUrl = `${runtimeBaseUrl}/${runtimeFile}`;
  return [
    '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width,initial-scale=1">',
    '<title>' + safeTitle + ' · ' + label + '</title>',
    '<style>html,body{margin:0;height:100%;overflow:hidden;overscroll-behavior:none;background:#17142b;color:#f3f1fa;font-family:-apple-system,"PingFang SC",sans-serif}',
    'body{display:flex;flex-direction:column;overflow:hidden}.stage{flex:1;min-height:0;overflow:hidden}',
    PLAYER_OVERLAY_CSS,
    PLAYER_CONTROLS_CSS,
    VOD_DANMAKU_CSS,
    '</style></head><body>',
    buildPlayerStageHtml(vod, options.coverUrl ?? "", options.liveType ?? 1, options.carouselUrls ?? [], options.carouselIntervalMs ?? 5000, options.startMuted ?? true, vod ? null : (options.live ?? {}), playbackDanmaku, options.floatTask),
    runtimeFile === "" ? "" : '<script src="' + escapeLiveHtml(runtimeUrl) + '"></script>',
    '<script>/* ' + runtimeBanner + ' */</script>',
    '<script>' + buildRuntimeScript(vod, source, playbackDanmaku, liveHls, runtimeBaseUrl, vod ? null : (options.live ?? {})) + '</script></body></html>',
  ].join("");
}

/** 直播浮窗：本机 HTTP-FLV 会话地址 + mpegts.js。 */
export function buildLivePlayerHtml(
  localFlvUrl: string,
  title: string,
  coverUrl = "",
  liveType = 1,
  carouselUrls: string[] = [],
  carouselIntervalMs = 5000,
  startMuted = true,
  live: LivePlayerIslandOptions = {},
  runtimeBaseUrl: string = DEFAULT_PLAYER_RUNTIME_BASE_URL,
  floatTask?: "record" | "download",
): string {
  return buildPlayerHtml({
    mode: "live",
    live,
    url: localFlvUrl,
    title: title || "真实直播",
    coverUrl,
    liveType,
    carouselUrls,
    carouselIntervalMs,
    startMuted,
    runtimeBaseUrl,
    floatTask,
  });
}

/** 直播回放浮窗：HLS（hls.js / 原生）或原生 video（MP4）。 */
export function buildVodPlayerHtml(
  url: string,
  title: string,
  coverUrl = "",
  liveType = 1,
  carouselUrls: string[] = [],
  carouselIntervalMs = 5000,
  startMuted = true,
  playbackDanmaku?: PlaybackDanmakuIslandOptions,
  runtimeBaseUrl: string = DEFAULT_PLAYER_RUNTIME_BASE_URL,
  floatTask?: "record" | "download",
): string {
  return buildPlayerHtml({
    mode: "vod",
    url,
    title: title || "真实回放",
    coverUrl,
    liveType,
    carouselUrls,
    carouselIntervalMs,
    startMuted,
    playbackDanmaku,
    runtimeBaseUrl,
    floatTask,
  });
}
