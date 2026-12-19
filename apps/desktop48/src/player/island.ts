/**
 * WebView 播放器孤岛：唯一一份参数化 HTML 模板。
 *
 * - live：内联 mpegts.js 播放本机 HTTP-FLV（避免 WKWebView worker 问题，enableWorker:false）；
 * - vod：内联 hls.js，回退原生 HLS / 原生 <video>（MP4）。
 *
 * 播放器库随应用打包，不依赖运行时 CDN；画面内状态层、自定义控制条、键盘/音量/旋转
 * 与消息上报共用同一套脚本。上报协议见 `./protocol`。
 */
import { HLS_RUNTIME_JS, MPEGTS_RUNTIME_JS } from "./vendor";

/**
 * 内联 HTML 的稳定来源：只用于 localStorage 等按 origin 隔离的状态，
 * 不会相对它发起请求。不再借用 Tauri 的 `http://tauri.localhost`。
 *
 * VOD 页面只请求 HTTPS 媒体源，保留 HTTPS 安全上下文；直播页面要拉本机
 * HTTP-FLV（http://127.0.0.1），必须使用 HTTP 页面来源，否则 WKWebView 会按
 * 混合内容拦截请求（表现为 mpegts.js NetworkError）。
 */
export const PLAYER_BASE_URL = "https://desktop48.invalid/";
export const PLAYER_LIVE_BASE_URL = "http://desktop48.invalid/";

/** 直播用 HTTP 页面来源以访问本机 HTTP-FLV；VOD 保持 HTTPS。 */
export function playerBaseUrl(mode: PlayerIslandMode): string {
  return mode === "live" ? PLAYER_LIVE_BASE_URL : PLAYER_BASE_URL;
}

export type PlayerIslandMode = "live" | "vod";

/** 直播浮窗控制条所需的开播状态与聊天室能力。 */
export interface LivePlayerIslandOptions {
  chatroom?: boolean;
  startTimeMs?: number;
  onlineNum?: number;
  danmakuPlacement?: "video" | "left";
}

export interface PlayerIslandOptions {
  mode: PlayerIslandMode;
  url: string;
  title: string;
  coverUrl?: string;
  liveType?: number;
  carouselUrls?: string[];
  carouselIntervalMs?: number;
  startMuted?: boolean;
  /** 仅直播模式使用：MiniControls 的 LIVE 状态段与弹幕/榜单开关。 */
  live?: LivePlayerIslandOptions;
}

/** 直播 `<video>` 与电台视觉舞台共用的容器；电台保留隐藏媒体元素以承载音频/FLV 流。 */
function buildPlayerStageHtml(
  vod: boolean,
  coverUrl: string,
  liveType: number,
  carouselUrls: string[] = [],
  carouselIntervalMs = 5000,
  startMuted = true,
  live: LivePlayerIslandOptions | null = null,
): string {
  const radio = liveType === 2;
  const muted = startMuted ? "muted " : "";
  const attrs = vod ? `playsinline ${muted}autoplay preload="metadata"` : `playsinline ${muted}autoplay`;
  if (!radio) {
    return '<div class="stage"><video id="v" class="media" ' + attrs + '></video>' + PLAYER_OVERLAY_HTML + PLAYER_ROTATION_HTML + buildPlayerControlsHtml(vod, live) + PLAYER_HINT_HTML + '</div>';
  }
  const images = resolveLiveCarouselImages(liveType, coverUrl, carouselUrls);
  const interval = normalizeCarouselIntervalMs(carouselIntervalMs);
  const slides = images
    .map((image, index) => '<img class="radio-cover radio-slide' + (index === 0 ? " is-active" : "") + '" src="' + escapeLiveHtml(image) + '" alt="" draggable="false" onerror="this.style.display=\'none\'">')
    .join("");
  const visual = images.length > 0
    ? '<div class="radio-slides" data-interval="' + interval + '">' + slides + '</div>'
    : '<div class="radio-cover radio-fallback"><span>电台直播</span></div>';
  return '<div class="stage radio">' + visual + '<video id="v" class="media" ' + attrs + '></video>' + PLAYER_OVERLAY_HTML + PLAYER_ROTATION_HTML + buildPlayerControlsHtml(vod, live) + PLAYER_HINT_HTML + '</div>';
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

/** 共用画面内状态层控制脚本，要求页面已包含 #overlay / #ov-title / #ov-detail / #ov-action / #spin。 */
const PLAYER_OVERLAY_JS = [
  'var ov=document.getElementById("overlay"),ovTitle=document.getElementById("ov-title"),ovDetail=document.getElementById("ov-detail"),ovAction=document.getElementById("ov-action"),spin=document.getElementById("spin");',
  'function showOverlay(title,detail,loading,actionLabel,onAction,passive){ovTitle.textContent=title;ovDetail.textContent=detail||"";spin.hidden=!loading;ov.classList.add("show");ov.classList.toggle("passive",!!passive);if(actionLabel){ovAction.hidden=false;ovAction.textContent=actionLabel;ovAction.onclick=function(){ov.classList.remove("show");if(onAction)onAction()}}else{ovAction.hidden=true;ovAction.onclick=null}}',
  'function hideOverlay(){ov.classList.remove("show")}',
].join("");

const PLAYER_OVERLAY_HTML = '<div id="overlay" class="overlay"><div class="overlay-card"><div id="spin" class="spinner"></div><b id="ov-title"></b><span id="ov-detail"></span><button id="ov-action" type="button" hidden></button></div></div>';

/** 共用画面底部控制条：播放/暂停、时间、进度（回放）、静音、音量滑杆、全屏。 */
const PLAYER_CONTROLS_CSS = [
  '.stage{--fp-step:calc((100vw - 320px)/580);--fp-btn:clamp(28px,calc(28px + 12 * var(--fp-step)),44.8px);--fp-icon:clamp(14px,calc(14px + 6 * var(--fp-step)),22.4px);--fp-font:clamp(11px,calc(11px + 2.5 * var(--fp-step)),14.5px);--fp-inset:clamp(7px,calc(7px + 5 * var(--fp-step)),14px);--ctrl-btn:clamp(25px,calc(25px + 9 * var(--fp-step)),34px);--ctrl-pad:clamp(2.5px,calc(2.5px + 2.5 * var(--fp-step)),5px);--ctrl-icon:clamp(14px,calc(14px + 6 * var(--fp-step)),20px);--ctrl-font:clamp(10px,calc(10px + 2.5 * var(--fp-step)),12.5px);--ctrl-gap:clamp(8px,calc(8px + 4 * var(--fp-step)),12px);--ctrl-inset:clamp(12px,calc(12px + 6 * var(--fp-step)),18px);--ctrl-track:clamp(5px,calc(5px + var(--fp-step)),6px);--ctrl-thumb:clamp(12px,calc(12px + 2 * var(--fp-step)),14px)}',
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
  '@keyframes live-pulse{0%,100%{opacity:1;transform:scale(1)}50%{opacity:.45;transform:scale(.82)}}',
  '@media (prefers-reduced-motion:reduce){.controls,.shortcut-hint,.controls button,.controls .seek::-webkit-slider-thumb,.controls .vol::-webkit-slider-thumb{transition:none}.controls .live-dot{animation:none}}',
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
  const floating = live.danmakuPlacement === "left";
  const buttons = chat
    ? '<button class="ctrl-btn live-lead-btn danmaku-send-toggle" id="danmakuSendBtn" type="button" aria-label="发送弹幕" aria-pressed="false" title="发送弹幕"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M22 2 11 13"></path><path d="M22 2 15 22l-4-9-9-4 20-7z"></path></svg></button>'
      + '<button class="ctrl-btn live-lead-btn danmaku-toggle is-on" id="danmakuToggleBtn" type="button" aria-label="隐藏弹幕" aria-pressed="true" title="隐藏弹幕（不断开互动消息）"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M21 11.5a8.4 8.4 0 0 1-.9 3.8 8.5 8.5 0 0 1-7.6 4.7 8.4 8.4 0 0 1-3.8-.9L3 21l1.9-5.7a8.4 8.4 0 0 1-.9-3.8 8.5 8.5 0 0 1 4.7-7.6 8.4 8.4 0 0 1 3.8-.9h.5a8.48 8.48 0 0 1 8 8v.5z"></path></svg></button>'
      + '<button class="ctrl-btn live-lead-btn danmaku-float-toggle' + (floating ? ' is-on' : '') + '" id="danmakuFloatBtn" type="button" aria-label="' + (floating ? '弹幕移回画面内' : '弹幕移到左侧黑边') + '" aria-pressed="' + (floating ? 'true' : 'false') + '" title="' + (floating ? '弹幕移回画面内' : '弹幕移到左侧黑边') + '" data-floating="' + (floating ? '1' : '0') + '" hidden><svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="4" width="18" height="16" rx="2"></rect><path d="M9 4v16"></path></svg></button>'
      + '<button class="ctrl-btn live-lead-btn rank-toggle is-on" id="rankToggleBtn" type="button" aria-label="隐藏互动榜" aria-expanded="true" title="隐藏互动榜"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8 21h8M12 17v4M7 4h10v5a5 5 0 0 1-10 0V4ZM7 6H4v2a3 3 0 0 0 3 3M17 6h3v2a3 3 0 0 1-3 3"></path></svg></button>'
    : "";
  return '<span class="live-leading" id="liveLeading">' + buttons
    + '<span class="live-status" id="liveStatus" data-start-ms="' + startMs + '" data-online="' + online + '">'
    + '<span class="live-dot" aria-hidden="true"></span><span class="live-label">LIVE</span>'
    + '<span class="live-elapsed" id="liveElapsed"' + (startMs > 0 ? '' : ' hidden') + '></span>'
    + '<span class="live-online" id="liveOnline"' + (online > 0 ? '' : ' hidden') + '>' + (online > 0 ? '在线 ' + online : '') + '</span>'
    + '</span></span>';
}

function buildPlayerControlsHtml(vod: boolean, live: LivePlayerIslandOptions | null): string {
  const leading = vod || live === null ? "" : buildLiveLeadingHtml(live);
  // 原版 MiniControls 只在有进度条的录播里渲染时间；直播的 LIVE 已在左侧状态段展示一次。
  const time = vod ? '<span class="time" id="timeLabel">0:00</span>' : "";
  return '<div class="controls player-capsule" id="controls">' + leading + '<button class="ctrl-btn" id="ctrlPlay" type="button" aria-label="播放" title="播放（空格）"><svg viewBox="0 0 24 24" aria-hidden="true"><path id="ctrlPlayIcon" d="M5 3l14 9-14 9V3z"></path></svg></button><div class="seek-wrap" id="seekWrap" hidden><input class="seek" id="seekBar" type="range" min="0" max="1000" value="0" aria-label="播放进度" hidden><span class="seek-tip" id="seekTip" hidden></span></div>' + time + '<div class="rate-wrap" id="rateWrap" hidden><button class="rate-btn" id="ctrlRate" type="button" aria-expanded="false" aria-label="播放倍速 1x" title="播放倍速 1x · 点击切换" hidden>1x</button><div class="rate-menu" id="rateMenu" role="menu" hidden><button class="rate-option" type="button" role="menuitemradio" aria-checked="false" data-rate="2">2x</button><button class="rate-option" type="button" role="menuitemradio" aria-checked="false" data-rate="1.5">1.5x</button><button class="rate-option" type="button" role="menuitemradio" aria-checked="false" data-rate="1.25">1.25x</button><button class="rate-option" type="button" role="menuitemradio" aria-checked="false" data-rate="1">1x</button><button class="rate-option" type="button" role="menuitemradio" aria-checked="false" data-rate="0.75">0.75x</button></div></div><div class="volume-wrap" id="volumeWrap"><button class="ctrl-btn" id="ctrlMute" type="button" aria-expanded="false" aria-label="静音" title="静音（M）"><svg viewBox="0 0 24 24" aria-hidden="true"><path id="ctrlMuteIcon" d="M11 5 6 9H4v6h2l5 4zM14.5 8.5a5 5 0 0 1 0 7M17 5.5a9 9 0 0 1 0 13"></path></svg></button><div class="volume-pop" id="volumePop" hidden><div class="volume-track"><input class="vol" id="volumeBar" type="range" min="0" max="100" value="100" aria-label="音量"></div></div></div><button class="ctrl-btn" id="ctrlFs" type="button" aria-label="全屏" title="全屏（F）"><svg viewBox="0 0 24 24" aria-hidden="true"><path id="ctrlFsIcon" d="M8 3H5a2 2 0 0 0-2 2v3M16 3h3a2 2 0 0 1 2 2v3M21 16v3a2 2 0 0 1-2 2h-3M3 16v3a2 2 0 0 0 2 2h3"></path></svg></button></div></div>';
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
    'function dmPost(action,active){post("live-action",{action:action,active:!!active})}',
    'function dmSetCompose(open){open=!!open;if(dmCompose===open)return;dmCompose=open;if(dmCompose&&!dmVisible){dmVisible=true;dmSyncDmButton();dmPost("danmaku",true)}dmSyncSendButton();dmPost("compose",dmCompose)}',
    'function dmSetVisible(on){on=!!on;if(dmVisible===on)return;dmVisible=on;dmSyncDmButton();if(!on&&dmCompose)dmSetCompose(false);dmPost("danmaku",dmVisible)}',
    'function dmSetFloat(){var can=dmCanFloat();if(!can)return;dmFloatPref=!dmFloatPref;dmSyncFloatButton();dmPost("float",dmFloatPref)}',
    'function dmSetRank(){dmRankVisible=!dmRankVisible;dmSyncRankButton();dmPost("rank",dmRankVisible)}',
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
  ].join("");
}

function buildPlayerControlsJs(vod: boolean): string {
  return [
    'var controls=document.getElementById("controls"),playBtn=document.getElementById("ctrlPlay"),playIcon=document.getElementById("ctrlPlayIcon"),timeLabel=document.getElementById("timeLabel"),seekWrap=document.getElementById("seekWrap"),seekBar=document.getElementById("seekBar"),seekTip=document.getElementById("seekTip"),rateWrap=document.getElementById("rateWrap"),rateBtn=document.getElementById("ctrlRate"),rateMenu=document.getElementById("rateMenu"),volumeWrap=document.getElementById("volumeWrap"),muteBtn=document.getElementById("ctrlMute"),muteIcon=document.getElementById("ctrlMuteIcon"),volumePop=document.getElementById("volumePop"),volumeBar=document.getElementById("volumeBar"),fsBtn=document.getElementById("ctrlFs"),fsIcon=document.getElementById("ctrlFsIcon"),rotWrap=document.getElementById("rotationControls"),rotateLeftBtn=document.getElementById("rotateLeft"),rotateRightBtn=document.getElementById("rotateRight"),rotateAngleBtn=document.getElementById("rotateAngle");',
    'var vodMode=' + (vod ? 'true' : 'false') + ';var seekHeld=false,seekPreviewTime=0;var rateOptions=[0.75,1,1.25,1.5,2];var rateIndex=1;var rateCloseTimer=null,volumeCloseTimer=null;var lastAudibleVolume=v.volume>0?v.volume:1,volumeBeforeMute=v.volume>0?v.volume:1,lastMutedState=!!v.muted;var compactMode=window.innerWidth<420;try{var storedRate=Number(localStorage.getItem("desktop48:playback:rate"));var storedRateIndex=rateOptions.indexOf(storedRate);if(vodMode&&storedRateIndex>=0)rateIndex=storedRateIndex}catch(e){}',
    'var ICON_PLAY="M5 3l14 9-14 9V3z",ICON_PAUSE="M6 4h4v16H6zM14 4h4v16h-4z",ICON_VOL_ON="M11 5 6 9H4v6h2l5 4zM14.5 8.5a5 5 0 0 1 0 7M17 5.5a9 9 0 0 1 0 13",ICON_VOL_OFF="M11 5 6 9H4v6h2l5 4zM20 9.5 15 14.5M15 9.5l5 5",ICON_FS="M8 3H5a2 2 0 0 0-2 2v3M16 3h3a2 2 0 0 1 2 2v3M21 16v3a2 2 0 0 1-2 2h-3M3 16v3a2 2 0 0 0 2 2h3",ICON_FS_EXIT="M8 3v3a2 2 0 0 1-2 2H3M21 8h-3a2 2 0 0 1-2-2V3M3 16h3a2 2 0 0 1 2 2v3M16 21v-3a2 2 0 0 1 2-2h3";',
    'var hintEl=document.getElementById("shortcutHint"),hintTimer=null,hideTimer=null,rotation=0,isRadioStage=!!document.querySelector(".stage.radio");',
    'if(isRadioStage&&rotWrap)rotWrap.hidden=true;',
    'function closePopups(){if(rateMenu){rateMenu.hidden=true;if(rateBtn){rateBtn.classList.remove("is-open");rateBtn.setAttribute("aria-expanded","false")}}if(volumePop){volumePop.hidden=true;if(muteBtn){muteBtn.classList.remove("is-open");muteBtn.setAttribute("aria-expanded","false")}}}',
    'function notifyHint(text){if(hintEl){hintEl.textContent=text;hintEl.classList.add("show");clearTimeout(hintTimer);hintTimer=setTimeout(function(){hintEl.classList.remove("show")},1000)}revealControls()}',
    'function revealControls(){var wasHidden=controls.classList.contains("is-hidden");controls.classList.remove("is-hidden");controls.removeAttribute("inert");clearTimeout(hideTimer);hideTimer=null;if(stageEl)stageEl.classList.remove("is-cursor-hidden");if(wasHidden)post("live-action",{action:"controls",active:true});if(!ended&&!v.paused){hideTimer=setTimeout(function(){if(!v.paused&&!ended&&!controls.matches(":hover")&&!controls.contains(document.activeElement)){closePopups();controls.classList.add("is-hidden");controls.setAttribute("inert","");if(stageEl)stageEl.classList.add("is-cursor-hidden");post("live-action",{action:"controls",active:false})}},2400)}}',
    'function holdControls(){var wasHidden=controls.classList.contains("is-hidden");clearTimeout(hideTimer);hideTimer=null;controls.classList.remove("is-hidden");controls.removeAttribute("inert");if(stageEl)stageEl.classList.remove("is-cursor-hidden");if(wasHidden)post("live-action",{action:"controls",active:true})}',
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
    'function commitSeek(){if(!seekHeld)return;seekHeld=false;if(isFinite(v.duration)&&v.duration>0){var target=Math.max(0,Math.min(v.duration,seekPreviewTime));try{v.currentTime=target}catch(e){}}if(seekTip)seekTip.hidden=true;syncProgress()}',
    'seekBar.addEventListener("pointerdown",function(e){e.stopPropagation()});',
    'seekBar.addEventListener("input",function(){if(!(isFinite(v.duration)&&v.duration>0))return;seekHeld=true;var ratio=Math.max(0,Math.min(1,parseFloat(seekBar.value)/1000));seekPreviewTime=v.duration*ratio;if(seekWrap&&seekTip){seekTip.textContent=clockText(seekPreviewTime);seekTip.style.left=(ratio*100)+"%";seekTip.hidden=false}syncProgress()});',
    'seekBar.addEventListener("change",function(){commitSeek()});',
    'seekBar.addEventListener("pointercancel",function(){commitSeek()});',
    'seekBar.addEventListener("blur",function(){commitSeek()});',
    'if(seekWrap){seekWrap.addEventListener("mousemove",function(e){if(!vodMode||!(v.duration>0)||!seekTip)return;var rect=seekWrap.getBoundingClientRect();if(!rect.width)return;var ratio=Math.max(0,Math.min(1,(e.clientX-rect.left)/rect.width));seekTip.textContent=clockText(v.duration*ratio);seekTip.style.left=(ratio*100)+"%";seekTip.hidden=false});seekWrap.addEventListener("mouseleave",function(){if(seekTip)seekTip.hidden=true})}',
    'seekBar.hidden=!vodMode;if(seekWrap)seekWrap.hidden=!vodMode;if(rateWrap)rateWrap.hidden=!vodMode;rateBtn.hidden=!vodMode;controls.classList.toggle("is-vod",vodMode);applyRate();',
    'v.addEventListener("play",function(){syncControls();revealControls()});v.addEventListener("pause",function(){syncControls();holdControls()});v.addEventListener("playing",syncControls);v.addEventListener("ended",function(){syncControls();holdControls()});v.addEventListener("volumechange",syncControls);v.addEventListener("timeupdate",syncProgress);',
    'v.addEventListener("loadedmetadata",function(){seekBar.hidden=!vodMode;if(seekWrap)seekWrap.hidden=!vodMode;if(rateWrap)rateWrap.hidden=!vodMode;rateBtn.hidden=!vodMode;applyRate();syncControls()});',
    'v.addEventListener("click",function(){revealControls()});',
    'v.addEventListener("dblclick",function(e){e.preventDefault();var fs=isFullscreenActive();notifyHint(fs?"退出全屏":"全屏");toggleFullscreen()});',
    'controls.addEventListener("mouseenter",holdControls);controls.addEventListener("focusin",holdControls);controls.addEventListener("mouseleave",function(){if(!v.paused&&!ended)revealControls()});controls.addEventListener("focusout",function(e){if(!e.relatedTarget||!controls.contains(e.relatedTarget)){if(!v.paused&&!ended)revealControls()}});',
    'var stageEl=document.querySelector(".stage");if(stageEl)stageEl.addEventListener("mousemove",function(){revealControls()});',
    'window.addEventListener("resize",function(){compactMode=window.innerWidth<420;syncProgress();applyRotation()});document.addEventListener("fullscreenchange",function(){setTimeout(function(){applyRotation();syncControls()},50)});document.addEventListener("webkitfullscreenchange",function(){setTimeout(function(){applyRotation();syncControls()},50)});',
    'syncRotationUi();syncControls();revealControls();',
  ].join("");
}

const LIVE_DESTROY_JS = 'function destroy(){if(!player)return;destroying=true;suppressPauseUntil=Date.now()+500;try{player.pause();player.unload();player.detachMediaElement();player.destroy()}catch(e){}player=null;destroying=false}';

const VOD_CONNECT_JS = [
  'function isHls(){try{return new URL(url).pathname.toLowerCase().endsWith(".m3u8")}catch(e){return url.split(/[?#]/,1)[0].toLowerCase().endsWith(".m3u8")}}',
  'function destroy(){destroying=true;suppressPauseUntil=Date.now()+500;suppressErrorsUntil=Date.now()+500;if(hls){try{hls.destroy()}catch(e){}hls=null}try{v.pause();v.removeAttribute("src");v.load()}catch(e){}destroying=false}',
  'function startPlayback(){var p=v.play();if(p&&p.catch)p.catch(function(e){if(e&&e.name==="NotAllowedError"){userPaused=false;phase("请点击按钮播放");post("blocked",{});showOverlay("自动播放被阻止","点击下方按钮播放真实回放",false,"点击播放",function(){var r=v.play();if(r&&r.catch)r.catch(function(err){schedule(err&&err.message||err)})},false)}else{schedule(e&&e.message||e)}})}',
  'function connect(){if(ended)return;lastProgressAt=Date.now();if(isHls()){if(window.Hls&&window.Hls.isSupported()){engineLabel="hls.js 1.7.4";phase("hls.js 加载中");post("engine",{engine:engineLabel});showOverlay("正在加载真实回放","hls.js 加载列表中",true,null,null,true);try{hls=new window.Hls({maxBufferLength:18});hls.on(window.Hls.Events.ERROR,function(_e,d){if(d.fatal)schedule((d.type||"hls")+": "+(d.details||"fatal"))});hls.on(window.Hls.Events.MANIFEST_PARSED,startPlayback);hls.loadSource(url);hls.attachMedia(v)}catch(e){schedule(e&&e.message||e)}return}if(v.canPlayType("application/vnd.apple.mpegurl")){engineLabel="native HLS";phase("native HLS 加载中");post("engine",{engine:engineLabel});showOverlay("正在加载真实回放","native HLS 加载中",true,null,null,true);v.src=url;v.load();startPlayback();return}failNow("当前 WebView 不支持 HLS 回放");return}engineLabel="native video";phase("原生 video 加载中");post("engine",{engine:engineLabel});showOverlay("正在加载真实回放","native video 加载中",true,null,null,true);try{v.src=url;v.load();startPlayback()}catch(e){schedule(e&&e.message||e)}}',
].join("");

const LIVE_CONNECT_JS = 'function connect(){if(ended)return;if(!window.mpegts||!window.mpegts.isSupported()){failNow("mpegts.js 未加载或 MSE 不可用");return}phase("连接真实 RTMP 流…");showOverlay("正在连接真实直播","加载本地 HTTP-FLV 代理",true,null,null,true);lastProgressAt=Date.now();try{player=window.mpegts.createPlayer({type:"flv",isLive:true,url:url,cors:true},{enableWorker:false,enableStashBuffer:false,autoCleanupSourceBuffer:true,lazyLoad:false});player.on(window.mpegts.Events.ERROR,function(type,detail,info){schedule(type+": "+detail+(info?" "+info:""))});player.attachMediaElement(v);player.load();var p=player.play();if(p&&p.catch)p.catch(function(e){if(e&&e.name==="NotAllowedError"){userPaused=false;phase("请点击按钮播放");post("blocked",{});showOverlay("自动播放被阻止","点击下方按钮播放真实直播",false,"点击播放",function(){var r=v.play();if(r&&r.catch)r.catch(function(err){schedule(err&&err.message||err)})},false)}else{schedule(e&&e.message||e)}})}catch(e){schedule(e&&e.message||e)}}';

/** 失败/重试文案按模式不同，其余重试节流逻辑一致。 */
function buildRetryJs(vod: boolean): string {
  const failAction = vod ? "重试" : "重新加载";
  const retryGuard = vod ? "" : "if(ended)return;";
  const retryReset = vod ? "ended=false;failed=false;userPaused=false;retry=0;" : "retry=0;failed=false;userPaused=false;";
  const exhausted = vod ? "；已重试 3 次仍失败" : "；自动重连 3 次仍失败";
  const interrupted = vod ? "播放中断" : "连接中断";
  const attemptUnit = vod ? "次重试…" : "次重连…";
  return [
    `function failNow(message){failed=true;phase("播放失败");post("error",{message:String(message)});showOverlay("播放失败",String(message),false,"${failAction}",retryNow,false)}`,
    `function retryNow(){${retryGuard}${retryReset}clearTimeout(retryTimer);retryTimer=null;destroy();lastProgressAt=Date.now();connect()}`,
    `function schedule(message){if(ended)return;if(retryTimer!==null)return;if(retry>=3){failNow(String(message)+"${exhausted}");return}retry++;phase("${interrupted}，正在第 "+retry+" ${attemptUnit}");post("reconnecting",{attempt:retry,message:String(message)});showOverlay("${interrupted}","正在第 "+retry+" ${attemptUnit}",true,null,null,true);destroy();retryTimer=setTimeout(function(){retryTimer=null;connect()},retry*1000)}`,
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

function buildRuntimeScript(vod: boolean, source: string): string {
  return [
    "(function(){",
    `var url=${source};var v=document.getElementById("v");var st=null;var hls=null;var player=null;var retry=0;var retryTimer=null;var ended=false;var failed=false;var userPaused=false;var destroying=false;var suppressPauseUntil=0;var suppressErrorsUntil=0;var lastProgressAt=Date.now();var lastTime=0;var engineLabel="";`,
    'function post(kind,payload){try{window.nsh.postMessage(JSON.stringify(Object.assign({kind:kind},payload||{})))}catch(e){}}',
    'function phase(text){if(st)st.textContent=text}',
    PLAYER_OVERLAY_JS,
    PLAYER_SHARED_JS,
    buildPlayerControlsJs(vod),
    vod ? "" : buildLiveControlsJs(),
    PLAYER_CAROUSEL_JS,
    'var lastAspect=0;function postAspect(){if(!v.videoWidth||!v.videoHeight)return;var aspect=(rotation%180===0)?v.videoWidth/v.videoHeight:v.videoHeight/v.videoWidth;if(Math.abs(aspect-lastAspect)<0.005)return;lastAspect=aspect;post("meta",{aspect:aspect})}',
    vod ? VOD_CONNECT_JS : LIVE_DESTROY_JS + "\n" + LIVE_CONNECT_JS,
    buildRetryJs(vod),
    buildMediaListenersJs(vod),
    'window.addEventListener("online",function(){if(!ended&&failed)retryNow()});',
    buildVisibilityJs(vod),
    buildWatchdogJs(vod),
    vod ? 'if(document.readyState==="loading")document.addEventListener("DOMContentLoaded",connect);else connect();' : "connect();",
    "})();",
  ].filter((line) => line !== "").join("\n");
}

/** 按模式生成完整的播放器页面 HTML；所有资源内联，页面不请求外部脚本。 */
export function buildPlayerHtml(options: PlayerIslandOptions): string {
  const vod = options.mode === "vod";
  const label = vod ? "真实回放" : "真实直播";
  const safeTitle = escapeLiveHtml(options.title || label);
  const source = JSON.stringify(options.url).replace(/</g, "\\u003c");
  const runtime = vod ? HLS_RUNTIME_JS : MPEGTS_RUNTIME_JS;
  const runtimeBanner = vod ? "hls.js 1.7.4 · bundled" : "mpegts.js 1.8.2 · bundled";
  return [
    '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width,initial-scale=1">',
    '<title>' + safeTitle + ' · ' + label + '</title>',
    '<style>html,body{margin:0;height:100%;overflow:hidden;overscroll-behavior:none;background:#17142b;color:#f3f1fa;font-family:-apple-system,"PingFang SC",sans-serif}',
    'body{display:flex;flex-direction:column;overflow:hidden}.stage{flex:1;min-height:0;overflow:hidden}',
    PLAYER_OVERLAY_CSS,
    PLAYER_CONTROLS_CSS,
    '</style></head><body>',
    buildPlayerStageHtml(vod, options.coverUrl ?? "", options.liveType ?? 1, options.carouselUrls ?? [], options.carouselIntervalMs ?? 5000, options.startMuted ?? true, vod ? null : (options.live ?? {})),
    '<script>/* ' + runtimeBanner + ' */\n' + runtime + '\n</script>',
    '<script>' + buildRuntimeScript(vod, source) + '</script></body></html>',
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
  });
}
