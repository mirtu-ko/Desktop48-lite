import { Clipboard, Image, Notifications, Scroll, Text, View, WebView, effect, fpsEnabled, openUrl, platform, setFpsEnabled, signal, windowSize, type ScrollEvent, type ScrollRef } from "nsh";
import { AlertDialog, Dialog, Input } from "nsh/base";
import { openPath, revealPath } from "nsh/desktop";
import type {
  AccountEntry,
  BilibiliCookieStatus,
  BilibiliCookieValidation,
  BilibiliLoginQr,
  DevChatroomSession,
  DiagnoseItem,
  LinkedAccount,
  LinkedAccountList,
  RoomAlertMember,
  SpeakPermission,
  VerifyResult,
} from "desktop48-native";
import { dockReserve } from "../../shared/lib/layout-view";
import { registerPageRefresh, registerPageScroller, reportPageScroll, unregisterPageRefresh, unregisterPageScroller } from "../../shared/lib/page-control";
import { DANMAKU_DISPLAY_OPTIONS, ROOM_MESSAGE_DISPLAY_OPTIONS, type AppStore, type DanmakuDisplayKey, type RoomMessageDisplayKey } from "../../app/store";
import { Button } from "../../shared/ui/button";
import { UI_ICONS } from "../../shared/ui/icons";
import { memberTeamAccent, readableInk } from "../members/member-view";
import { friendLinks, linkHost, referenceProjects } from "./setting-links";
import { MODAL_BACKDROP, MOTION_SURFACE, SPIN_LOOP } from "../../shared/ui/chrome";
import { showToast } from "../../shared/ui/toast";
import { invalidateBilibiliAccess } from "../live/bilibili-access";
import { countBucket, trackEvent } from "../../shared/lib/umami";

const BASE_NAV_GROUPS = [
  { id: "account", label: "账号" },
  { id: "media", label: "播放与文件" },
  { id: "content", label: "内容与可见性" },
  { id: "app", label: "应用" },
  { id: "about", label: "关于" },
] as const;

type GroupId = (typeof BASE_NAV_GROUPS)[number]["id"] | "dev";

const DEV_CHATROOM_PRESETS = [
  {
    key: "closeLive",
    label: "CLOSELIVE · 下播",
    raw: { type: "custom", custom: { messageType: "CLOSELIVE" } },
  },
  {
    key: "announce",
    label: "LIVE_ANNOUNCE · 公告",
    raw: { type: "custom", custom: { messageType: "LIVE_ANNOUNCE", text: "开发测试公告" } },
  },
  {
    key: "disableSpeak",
    label: "禁言（本人）",
    raw: { type: "custom", custom: { messageType: "DISABLE_SPEAK", opType: 1, operatorType: 1 } },
  },
  {
    key: "block",
    label: "拉黑（本人，关窗）",
    raw: { type: "custom", custom: { messageType: "DISABLE_SPEAK", opType: 2, operatorType: 1 } },
  },
  {
    key: "barrageNormal",
    label: "BARRAGE_NORMAL · 带进场描述",
    raw: {
      type: "text",
      msgType: 0,
      attach: "开发测试弹幕",
      text: "开发测试弹幕",
      custom: {
        messageType: "BARRAGE_NORMAL",
        text: "开发测试弹幕",
        liveIntoPromptDescribe: "来了",
        user: { userId: "1", nickName: "开发测试用户", level: 15 },
      },
    },
  },
  {
    key: "barrageMember",
    label: "BARRAGE_MEMBER · 成员弹幕",
    raw: {
      type: "text",
      msgType: 0,
      attach: "成员测试弹幕",
      text: "成员测试弹幕",
      custom: {
        messageType: "BARRAGE_MEMBER",
        text: "成员测试弹幕",
        user: { userId: "1", nickName: "开发测试用户", roleId: 3 },
      },
    },
  },
  {
    key: "eventEntryEffectVip",
    label: "EVENT_VIP_ENTER · 进场特效（VIP）",
    raw: {
      type: "custom",
      custom: {
        messageType: "EVENT_VIP_ENTER",
        liveIntoPromptId: "670674533628006400",
        liveIntoPromptIosUrl: "/backstage/2026/0819/m78x24cgt69f48bih1lqbg1.zip",
        liveIntoPromptAndroidUrl: "https://source.48.cn/bubble/20191128/vip_20211125_01.zip",
        liveIntoPromptDescribe: "进入了房间",
        liveIntoPromptNameTextColor: "#ffffff",
        liveIntoPromptDescribeTextColor: "#ffffff",
        specialBadge: ["/backstage/2026/0810/bqe95vkspp5qr9qbncr5334.png"],
        user: {
          userId: "1",
          nickName: "开发测试用户",
          avatar: "/avatar/2026/1216/108987315xig9mydftket76by4f9c6nxn.jpg",
          pfUrl: "/backstage/2026/1217/91plnzo6o88xenkyl66bzi0.png",
          level: 16,
          vip: true,
          badge: ["/mediasource/badge/small/shz_1_s.png"],
        },
      },
    },
  },
  {
    key: "eventEntryEffectGold",
    label: "EVENT_NOHEAD_ENTER · 进场特效（金色）",
    raw: {
      type: "custom",
      custom: {
        messageType: "EVENT_NOHEAD_ENTER",
        liveIntoPromptId: "1308429631977492480",
        liveIntoPromptIosUrl: "/backstage/2026/0923/5zx8dvk46953q90p6nb97ca.zip",
        liveIntoPromptAndroidUrl: "/backstage/2026/0923/p1yoenvi24cbuz3eq2nbi3y.zip",
        liveIntoPromptDescribe: "来了",
        liveIntoPromptNameTextColor: "#FFE3AC",
        liveIntoPromptDescribeTextColor: "#FFE3AC",
        specialBadge: ["/backstage/2026/0810/bqe95vkspp5qr9qbncr5334.png"],
        user: {
          userId: "1",
          nickName: "开发测试用户",
          avatar: "/avatar/2026/1216/108987315xig9mydftket76by4f9c6nxn.jpg",
          pfUrl: "/backstage/2026/1217/91plnzo6o88xenkyl66bzi0.png",
          level: 20,
          vip: true,
          badge: ["/mediasource/badge/small/shz_1_s.png"],
        },
      },
    },
  },
  {
    key: "giftFullscreen",
    label: "PRESENT_FULLSCREEN_TWO · 全屏礼物特效",
    raw: {
      type: "custom",
      custom: {
        messageType: "PRESENT_FULLSCREEN_TWO",
        giftInfo: {
          giftId: 1161700584686686200,
          giftName: "心锁",
          picPath: "/backstage/2025/0811/s40wvtlo0e434qjx0dr7dar.png",
          giftNum: 1,
          special: true,
          click: false,
          resourceType: 3,
          playTime: 5,
          money: 480,
          zipPath: "/backstage/2025/0811/27ykzx93spf65vvmwf30iqe.zip",
          zipMd5: "8fa3043911eaedcae0b36154f5eaa7d9",
        },
        specialBadge: ["/backstage/2026/0810/plpuit9w411wqqe727x04gb.png"],
        user: {
          userId: "1",
          nickName: "开发测试用户",
          level: 15,
          vip: true,
          badge: ["/mediasource/badge/small/shz_1_s.png"],
        },
      },
    },
  },
  {
    key: "restream",
    label: "INFORM_PULL_STREAM · 换流",
    raw: { type: "custom", custom: { messageType: "INFORM_PULL_STREAM" } },
  },
  {
    key: "custom",
    label: "自定义 JSON",
    raw: null,
  },
] as const;

const CARD_STYLE = {
  paddingLeft: 20,
  paddingRight: 20,
  paddingTop: 18,
  paddingBottom: 18,
  backgroundColor: "rgba(255,255,255,0.88)",
  borderWidth: 1,
  borderColor: "rgba(255,255,255,0.85)",
  boxShadow: [
    { x: 0, y: 1, blur: 3, spread: 0, color: "rgba(55,42,108,0.05)" },
    { x: 0, y: 6, blur: 16, spread: -4, color: "rgba(55,42,108,0.07)" },
  ],
};

const BRAND = "#7467c7";
const BRAND_DEEP = "#564aa6";
const INK = "#1f1b2e";
const MUTED = "#68617c";
const FAINT = "#8e87a3";
const LINE = "#ece9f5";
const SOFT_BG = "#f8f6fd";
const DANGER = "#be123c";
const DANGER_BG = "#fff1f2";
const DANGER_LINE = "#fecdd3";
const OK = "#15803d";
const OK_BG = "#eef7e8";
const WARN = "#b45309";
const WARN_BG = "#fff8e6";
const WARN_LINE = "#fde7b0";

const PILL_PRIMARY = { paddingLeft: 16, paddingRight: 16, paddingTop: 8, paddingBottom: 8, borderRadius: 999, backgroundColor: BRAND };
const PILL_SOFT = { paddingLeft: 16, paddingRight: 16, paddingTop: 8, paddingBottom: 8, borderRadius: 999, backgroundColor: "#ece9f6" };
const PILL_DANGER_PLAIN = { paddingLeft: 12, paddingRight: 12, paddingTop: 8, paddingBottom: 8, borderRadius: 999, backgroundColor: "transparent" };
const PILL_DISABLED = { paddingLeft: 16, paddingRight: 16, paddingTop: 8, paddingBottom: 8, borderRadius: 999, backgroundColor: "#f3f1fa" };

const AREA_OPTIONS = [
  { value: "86", title: "+86 中国大陆" },
  { value: "852", title: "+852 中国香港" },
  { value: "853", title: "+853 中国澳门" },
  { value: "886", title: "+886 中国台湾" },
  { value: "65", title: "+65 新加坡" },
  { value: "81", title: "+81 日本" },
  { value: "82", title: "+82 韩国" },
  { value: "1", title: "+1 美国/加拿大" },
  { value: "44", title: "+44 英国" },
  { value: "61", title: "+61 澳大利亚" },
] as const;

const MESSAGE_FONT_TIERS = [
  { value: "compact", label: "紧凑" },
  { value: "normal", label: "标准" },
  { value: "large", label: "大" },
] as const;

const FLOAT_TOP_MOST_OPTIONS = [
  { value: "always", label: "始终置顶" },
  { value: "playing", label: "仅播放时" },
  { value: "never", label: "从不置顶" },
] as const;

const SHOW_LIVE_SOURCE_OPTIONS = [
  { value: "pocket", label: "48 官方" },
  { value: "bilibili", label: "B 站优先" },
] as const;

const SPEAK_LABELS: Record<string, string> = {
  realname: "未实名",
  muted: "已禁言",
  profile: "待完善",
  teen: "青少年模式",
};

const AVATAR_GRADIENT = "linear-gradient(135deg, #ec4899, #7467c7)";

function errorText(caught: unknown): string {
  if (caught instanceof Error) return caught.message.trim();
  return String(caught ?? "").replace(/^Error:\s*/, "").trim();
}

function pocketAuthErrorMessage(caught: unknown): string {
  let message = errorText(caught);
  message = message.replace(/^Error invoking remote method '[^']*':\s*Error:\s*/, "").replace(/^Error:\s*/, "").trim();
  if (!message) return "操作失败，请稍后重试";
  if (message.includes("今日已领取") || message.includes("今日已签到")) return "今日已领取，明天再来";
  return message;
}

function sourceUrl(path: string): string {
  const raw = (path || "").trim();
  if (!raw) return "";
  if (/^https?:\/\//i.test(raw)) return raw;
  if (raw.startsWith("//")) return `https:${raw}`;
  return `https://source.48.cn/${raw.replace(/^\/+/, "")}`;
}

function formatCount(value: number | string | null | undefined): string {
  if (value === null || value === undefined) return "—";
  const text = String(value).trim();
  if (!text) return "—";
  const number = typeof value === "number" ? value : Number(text);
  if (Number.isFinite(number)) return number.toLocaleString("zh-CN");
  return text;
}

function isMobileValidForArea(mobile: string, area: string): boolean {
  const digits = mobile.trim();
  if (area === "86") return /^\d{11}$/.test(digits);
  return /^\d{4,15}$/.test(digits);
}

function mobileErrorForArea(area: string): string {
  return area === "86" ? "请输入 11 位手机号" : "请输入有效手机号";
}

function speakState(speak: SpeakPermission | null | undefined): { label: string; desc: string; tone: "ok" | "bad" | "muted" } {
  if (!speak) return { label: "—", desc: "校验后显示发言状态", tone: "muted" };
  if (!speak.allowed) {
    const label = SPEAK_LABELS[speak.reason] || (speak.reason === "unknown" ? "不可用" : speak.reason);
    if (speak.reason === "realname") {
      return { label, desc: "此应用暂不拦房间消息 / 弹幕，但口袋48 App需实名才能发！", tone: "muted" };
    }
    return { label, desc: speak.message || "当前不可发言", tone: "bad" };
  }
  if (speak.commentStatus === -1) {
    return { label: "未知", desc: "服务端未返回发言状态，提交时以服务端返回为准", tone: "muted" };
  }
  return { label: "正常", desc: "房间消息 / 直播弹幕", tone: "ok" };
}

function diagnoseVerdict(item: DiagnoseItem): { label: string; fg: string; bg: string } {
  if (item.status === null || item.status === undefined) return { label: "不可达", fg: DANGER, bg: DANGER_BG };
  if (item.status < 400) return { label: "正常", fg: OK, bg: OK_BG };
  if (item.status === 403) return { label: "拒绝访问", fg: DANGER, bg: DANGER_BG };
  if (item.status < 500) return { label: `HTTP ${item.status}`, fg: WARN, bg: WARN_BG };
  return { label: `HTTP ${item.status}`, fg: DANGER, bg: DANGER_BG };
}

function diagnoseNote(item: DiagnoseItem): string {
  if (item.status === null || item.status === undefined) return item.error || "连接失败";
  if (item.status === 403) return "服务端可达但拒绝访问：可对比各身份行区分地区策略与客户端身份限制";
  if (item.status < 400) return "";
  if (item.status < 500) return "服务端可达（该状态码是探测路径的响应，不影响业务接口）";
  return "服务端异常，非本机网络问题";
}

function diagnoseStatusText(item: DiagnoseItem): string {
  return item.status === null || item.status === undefined ? "无响应" : `HTTP ${item.status}`;
}

function buildDiagnoseReport(items: DiagnoseItem[], time: string): string {
  const lines = items.map((item) => {
    const verdict = diagnoseVerdict(item).label;
    const note = diagnoseNote(item);
    const extra = [
      note ? ` ${note}` : "",
      item.error ? ` ${item.error}` : "",
      item.detail ? ` ${item.detail}` : "",
    ].join("");
    return `${item.label}（${item.url}）: ${diagnoseStatusText(item)} · ${item.ms}ms · ${verdict}${extra}`;
  });
  return [`应用版本: v0.3.0`, `诊断时间: ${time}`, ...lines].join("\n");
}

function GroupHeader(props: { title: string }) {
  return (
    <View class="flex-row items-center gap-2" style={{ marginLeft: 4, marginBottom: -6 }}>
      <View style={{ width: 3, height: 12, borderRadius: 999, backgroundImage: "linear-gradient(135deg, #8a7ed6, #7467c7)" }} />
      <Text style={{ fontSize: 12, fontWeight: 600, color: MUTED }}>{props.title}</Text>
    </View>
  );
}

type IconSource = (typeof UI_ICONS)[keyof typeof UI_ICONS];

function IconTile(props: { icon: IconSource; color: string; size?: number; onPress?: () => void; label?: string; testID?: string }) {
  const size = props.size ?? 44;
  const iconSize = Math.round(size * 0.48);
  if (props.onPress) {
    return (
      <Button testID={props.testID} accessibilityLabel={props.label} onPress={props.onPress} class="items-center justify-center rounded-full" style={{ width: size, height: size, backgroundColor: props.color, flexShrink: 0 }}>
        <Image src={props.icon} style={{ width: iconSize, height: iconSize, tintColor: "#ffffff" }} />
      </Button>
    );
  }
  return (
    <View class="items-center justify-center rounded-xl" style={{ width: size, height: size, backgroundColor: props.color, flexShrink: 0 }}>
      <Image src={props.icon} style={{ width: iconSize, height: iconSize, tintColor: "#ffffff" }} />
    </View>
  );
}

function RadioPill(props: { testID?: string; accessibilityLabel?: string; label: string; selected: boolean; disabled?: boolean; onPress: () => void }) {
  return (
    <Button
      testID={props.testID}
      accessibilityLabel={props.accessibilityLabel}
      disabled={props.disabled}
      onPress={props.onPress}
      class={`flex-row items-center gap-2 rounded-full ${MOTION_SURFACE}`}
      style={{
        paddingLeft: 12,
        paddingRight: 14,
        paddingTop: 7,
        paddingBottom: 7,
        borderWidth: 1,
        borderColor: props.selected ? BRAND : "#e3dff0",
        backgroundColor: props.selected ? "rgba(116,103,199,0.10)" : "#f6f4fc",
        opacity: props.disabled ? 0.55 : 1,
      }}
    >
      <View class="items-center justify-center rounded-full" style={{ width: 16, height: 16, borderWidth: 1.5, borderColor: props.selected ? BRAND : "#c3bdd6" }}>
        <If when={props.selected}>
          <View style={{ width: 8, height: 8, borderRadius: 999, backgroundColor: BRAND }} />
        </If>
      </View>
      <Text style={{ fontSize: 12.5, fontWeight: props.selected ? 600 : 500, color: props.selected ? BRAND_DEEP : "#564f66" }}>{props.label}</Text>
    </Button>
  );
}

  function Spinner(props: { size?: number }) {
  const size = props.size ?? 26;
  return <View class={SPIN_LOOP} style={{ width: size, height: size, borderRadius: 999, borderWidth: 3, borderColor: "#e7e2f5", borderTopColor: BRAND }} />;
}

function ToggleSwitch(props: {
  testID?: string;
  accessibilityLabel?: string;
  checked: boolean;
  disabled?: boolean;
  onPress: () => void;
}) {
  return (
    <Button
      testID={props.testID}
      accessibilityLabel={props.accessibilityLabel}
      disabled={props.disabled}
      onPress={props.onPress}
      class={`flex-row items-center rounded-full ${MOTION_SURFACE}`}
      style={{
        width: 40,
        height: 22,
        padding: 2,
        borderRadius: 999,
        backgroundColor: props.checked ? BRAND : "#d6d1e6",
        justifyContent: props.checked ? "flex-end" : "flex-start",
        opacity: props.disabled ? 0.45 : 1,
        flexShrink: 0,
      }}
    >
      <View
        style={{
          width: 18,
          height: 18,
          borderRadius: 999,
          backgroundColor: "#ffffff",
          boxShadow: [{ x: 0, y: 1, blur: 2, spread: 0, color: "rgba(31,27,46,0.22)" }],
        }}
      />
    </Button>
  );
}

const OVERLAY_DIALOG_STYLE = {
  flex: 1,
  width: "100%",
  height: "100%",
  alignItems: "center",
  justifyContent: "center",
  padding: 0,
  backgroundColor: "transparent",
} as const;
const MODAL_PANEL_STYLE = {
  padding: 20,
  borderRadius: 18,
  backgroundColor: "#ffffff",
  borderWidth: 1,
  borderColor: "#e8e4f3",
  boxShadow: [
    { x: 0, y: 10, blur: 30, spread: 0, color: "rgba(31,27,46,0.18)" },
  ],
};

export function SettingsPage(props: {
  store: AppStore;
  onOpenAccount: () => void;
  onOpenMembers: () => void;
}) {
  const snapshot = () => props.store.snapshot();
  const account = () => props.store.account();

  function showOk(message: string) {
    showToast(message, "success");
  }
  function showWarn(message: string) {
    showToast(message, "warning");
  }
  function showError(message: string) {
    showToast(message, "error");
  }

  const valueOf = (key: string): string =>
    snapshot().settings.find((entry) => entry.key === key)?.value || "";

  function saveConfigChoice(key: string, value: string, label: string): boolean {
    const previous = key === "messageFontSize" ? (valueOf(key) || "normal") : valueOf(key);
    const result = props.store.setConfig(key, value);
    if (key === "floatTopmost" || (key === "messageFontSize" && previous !== value)) {
      trackEvent("setting:change", { key, value, result: result.ok ? "ok" : "fail" });
    }
    if (!result.ok) {
      showError(`写入数据目录失败：${result.error}`);
      return false;
    }
    showOk(`已保存 ${key} = ${value}（${label}）`);
    return true;
  }

  const isDebug = () => props.store.dev.isDebug();
  const navGroups = (): ReadonlyArray<{ id: GroupId; label: string }> =>
    isDebug() ? [...BASE_NAV_GROUPS, { id: "dev", label: "开发" }] : BASE_NAV_GROUPS;

  function toggleDanmakuDisplay(key: DanmakuDisplayKey, label: string) {
    const current = props.store.danmakuDisplay()[key];
    const nextValue = current ? "off" : "on";
    const result = props.store.setConfig(key, nextValue);
    trackEvent("setting:change", { key, value: nextValue, result: result.ok ? "ok" : "fail" });
    if (!result.ok) {
      showError(`保存弹幕显示设置失败：${result.error}`);
      return;
    }
    showOk(`${label}已${nextValue === "on" ? "开启" : "关闭"}`);
  }

  function toggleRoomMessageDisplay(key: RoomMessageDisplayKey, label: string) {
    const current = props.store.roomMessageDisplay()[key];
    const nextValue = current ? "off" : "on";
    const result = props.store.setConfig(key, nextValue);
    trackEvent("setting:change", { key, value: nextValue, result: result.ok ? "ok" : "fail" });
    if (!result.ok) {
      showError(`保存房间消息设置失败：${result.error}`);
      return;
    }
    showOk(`${label}已${nextValue === "on" ? "开启" : "关闭"}`);
  }

  // ===== 滚动联动导航（原版 Setting.vue 的 nav 同步口径）=====
  const activeGroup = signal<GroupId>("account");
  const groupTops = new Map<GroupId, number>();
  let scrollRef: ScrollRef | undefined;
  let navTargetId: GroupId | null = null;
  let navTargetTop = 0;
  let navLockUntil = 0;

  function recordGroupTop(id: GroupId) {
    return (event: { bounds: { origin: { x: number; y: number } } }) => {
      groupTops.set(id, event.bounds.origin.y);
    };
  }

  function handleSettingScroll(event: ScrollEvent) {
    reportPageScroll("settings", event);
    const offset = event.offset.y;
    if (navTargetId !== null) {
      const arrived = Math.abs(offset - navTargetTop) < 4;
      if (arrived || Date.now() > navLockUntil) navTargetId = null;
      else return;
    }
    const groups = navGroups();
    let current: GroupId = groups[0].id;
    for (const group of groups) {
      const top = groupTops.get(group.id);
      if (top === undefined) continue;
      if (top - 40 > offset) break;
      current = group.id;
    }
    const { contentSize, size } = event;
    if (contentSize.height - size.height > 40 && offset + size.height >= contentSize.height - 4) {
      current = groups[groups.length - 1].id;
    }
    if (current !== activeGroup()) activeGroup.set(current);
  }

  function scrollToGroup(id: GroupId) {
    const top = groupTops.get(id);
    navTargetTop = Math.max(0, (top ?? 0) - 12);
    navTargetId = id;
    navLockUntil = Date.now() + 1200;
    activeGroup.set(id);
    scrollRef?.scrollTo({ y: navTargetTop, animated: true });
  }

  // ===== 账号 =====
  const accounts = signal<AccountEntry[]>([]);
  const followActionBusy = signal(false);
  const checkingIn = signal(false);
  const followSyncing = () => followActionBusy() || props.store.follows.syncing();

  const accountsOpen = signal(false);
  const accountsLoading = signal(false);
  const accountsError = signal("");
  const switchingAccountId = signal("");
  const removingAccountId = signal("");
  const switchingToGuest = signal(false);
  const linked = signal<LinkedAccountList | null>(null);
  const linkedLoading = signal(false);
  const linkedError = signal("");
  const switchingLinkedId = signal("");
  const accountBusy = () =>
    switchingAccountId() !== "" || removingAccountId() !== "" || switchingToGuest() || switchingLinkedId() !== "" || accountsLoading();

  const verifyOpen = signal(false);
  const verifying = signal(false);
  const verifyResult = signal<VerifyResult | null>(null);
  const verifyError = signal("");
  const verifyFailed = () => !verifying() && (verifyError() !== "" || (verifyResult() !== null && !verifyResult()!.valid));
  const verifyFailedMessage = () => verifyError() || verifyResult()?.message || "登录已失效，请重新登录";

  const loginOpen = signal(false);
  const loginTab = signal<"sms" | "password" | "sigua" | "token">("sms");
  const siguaOpen = signal(false);
  const siguaLoading = signal(false);
  const SIGUA_OAUTH_URL = "https://user.48.cn/Oauth2/authorize?client_id=2020060301358&response_type=code";
  const SIGUA_BRIDGE_SCRIPT = `(() => {
    if (location.hostname !== "user.48.cn" && location.hostname !== "h5.48.cn") return;
    window._dsbridge = { call(method, argsJson) {
      if (method === "snhSiguaLoginParams") {
        try { window.nsh.postMessage(JSON.stringify({ method: String(method), args: String(argsJson == null ? "{}" : argsJson) })); } catch (error) {}
      }
      return JSON.stringify({ data: null });
    } };
  })();`;
  const passwordTabVisible = signal(false);
  const smsArea = signal("86");
  const areaMenuOpen = signal(false);
  const areaLocked = signal(false);
  const smsMobile = signal("");
  const smsCode = signal("");
  const smsCaptcha = signal<{ question: string; options: string[] } | null>(null);
  const smsCaptchaAnswer = signal("");
  const smsSending = signal(false);
  const countdown = signal(0);
  let smsSentAt = 0;
  let countdownTimer: ReturnType<typeof setInterval> | null = null;
  const loggingIn = signal(false);
  const loginError = signal("");
  const loginWarning = signal("");
  const loginNotice = signal("");
  const passwordMobile = signal("");
  const passwordValue = signal("");
  const tokenValue = signal("");
  const tokenMobile = signal("");
  let passwordClickCount = 0;
  let passwordClickFirstAt = 0;

  function clearLoginFeedback() {
    loginError.set("");
    loginWarning.set("");
    loginNotice.set("");
  }

  function stopCountdown() {
    if (countdownTimer !== null) {
      clearInterval(countdownTimer);
      countdownTimer = null;
    }
  }

  function startCountdown(seconds: number) {
    stopCountdown();
    countdown.set(Math.max(0, seconds));
    if (seconds <= 0) return;
    countdownTimer = setInterval(() => {
      const next = countdown() - 1;
      if (next <= 0) {
        countdown.set(0);
        stopCountdown();
      } else {
        countdown.set(next);
      }
    }, 1000);
  }

  effect(() => () => {
    stopCountdown();
  });

  function refreshAccountsList() {
    try {
      accounts.set(props.store.accounts.list());
    } catch {
      // 读取失败时保留旧列表
    }
  }

  refreshAccountsList();

  async function handleSyncFollow() {
    if (followSyncing()) return;
    followActionBusy.set(true);
    try {
      const ok = await props.store.follows.refreshPocket();
      if (ok) showOk(`口袋关注已拉取（${props.store.follows.pocketIds().size} 人）`);
      else showError(props.store.follows.pocketError() || "拉取关注失败，请稍后重试");
    } finally {
      followActionBusy.set(false);
    }
  }

  async function handleCheckIn() {
    if (checkingIn()) return;
    checkingIn.set(true);
    try {
      const result = await props.store.auth.checkIn();
      trackEvent("pocket:checkin", { result: "ok" });
      const rewards = [`成长值 +${result.addExp}`, `鸡翅 +${result.addSupport}`];
      if (result.addMoney > 0) rewards.push(`鸡腿 +${result.addMoney}`);
      let message = `签到成功：${rewards.join("，")}`;
      if (result.days > 0) message += `，累计签到 ${result.days} 天`;
      showOk(message);
    } catch (caught) {
      trackEvent("pocket:checkin", { result: "fail" });
      const message = pocketAuthErrorMessage(caught);
      if (message.includes("今日已领取") || message.includes("已签到")) showWarn(message);
      else showError(message);
    } finally {
      checkingIn.set(false);
    }
  }

  async function handleLogout() {
    try {
      const result = await AlertDialog.show({
        title: "退出登录",
        description: "退出后直播互动消息将不可用；仅退出当前账号，其它已保存账号不受影响。确定退出？",
        actions: [
          { id: "cancel", label: "取消", role: "cancel" },
          { id: "logout", label: "退出", role: "destructive" },
        ],
      });
      if (result.action !== "logout") return;
      const next = props.store.auth.logoutAccount();
      if (next.loggedIn) {
        trackEvent("pocket:logout", { result: "fail" });
        showError("退出登录失败，请稍后重试");
        return;
      }
      trackEvent("pocket:logout", { result: "ok" });
      showOk("已退出登录");
      refreshAccountsList();
      linked.set(null);
    } catch {
      // 用户取消或弹窗失败
    }
  }

  function reloadAccounts() {
    accountsError.set("");
    accountsLoading.set(true);
    try {
      accounts.set(props.store.accounts.list());
    } catch (caught) {
      accountsError.set(pocketAuthErrorMessage(caught));
    } finally {
      accountsLoading.set(false);
    }
  }

  async function loadLinked() {
    if (!account().loggedIn) {
      linked.set(null);
      linkedError.set("");
      return;
    }
    linkedError.set("");
    linkedLoading.set(true);
    try {
      linked.set(await props.store.accounts.linked());
    } catch (caught) {
      linked.set(null);
      linkedError.set(pocketAuthErrorMessage(caught));
    } finally {
      linkedLoading.set(false);
    }
  }

  function openAccountsDialog() {
    accountsOpen.set(true);
    reloadAccounts();
    linked.set(null);
    void loadLinked();
  }

  function closeAccountsDialog() {
    if (accountBusy()) return;
    accountsOpen.set(false);
  }

  async function switchAccount(entry: AccountEntry) {
    if (accountBusy()) return;
    switchingAccountId.set(entry.id);
    try {
      const next = props.store.accounts.switchAccount(entry.id);
      showOk(`已切换到 ${next.nickname || "口袋账号"}`);
      refreshAccountsList();
      await loadLinked();
    } catch (caught) {
      showError(pocketAuthErrorMessage(caught));
    } finally {
      switchingAccountId.set("");
    }
  }

  async function enterGuest() {
    if (accountBusy()) return;
    switchingToGuest.set(true);
    try {
      props.store.accounts.switchToGuest();
      showOk("已切换到游客模式");
      linked.set(null);
      refreshAccountsList();
    } catch (caught) {
      showError(pocketAuthErrorMessage(caught));
    } finally {
      switchingToGuest.set(false);
    }
  }

  async function removeAccount(entry: AccountEntry) {
    if (accountBusy()) return;
    if (entry.active) {
      await handleLogout();
      reloadAccounts();
      return;
    }
    removingAccountId.set(entry.id);
    try {
      props.store.accounts.remove(entry.id);
      showOk(`已移除 ${entry.nickname || entry.userId}`);
      reloadAccounts();
    } catch (caught) {
      showError(pocketAuthErrorMessage(caught));
    } finally {
      removingAccountId.set("");
    }
  }

  async function switchLinkedAccount(entry: LinkedAccount) {
    if (accountBusy()) return;
    switchingLinkedId.set(entry.userId);
    try {
      const next = await props.store.accounts.switchLinked(entry.userId);
      showOk(`已切换到 ${next.nickname || entry.nickname || "口袋账号"}`);
      refreshAccountsList();
      await loadLinked();
    } catch (caught) {
      showError(pocketAuthErrorMessage(caught));
    } finally {
      switchingLinkedId.set("");
    }
  }

  // ===== 登录 / 校验 =====
  function resetLoginForm() {
    clearLoginFeedback();
    loginTab.set("sms");
    smsCode.set("");
    smsCaptcha.set(null);
    smsCaptchaAnswer.set("");
    passwordValue.set("");
    tokenValue.set("");
    tokenMobile.set("");
    passwordClickCount = 0;
    passwordClickFirstAt = 0;
    areaMenuOpen.set(false);
  }

  function openLoginDialog() {
    resetLoginForm();
    if (!smsSentAt || Date.now() - smsSentAt >= 60_000) {
      areaLocked.set(false);
    }
    loginOpen.set(true);
  }

  function closeLoginDialog() {
    if (loggingIn()) return;
    loginOpen.set(false);
    areaMenuOpen.set(false);
  }

  function handlePasswordTabTap() {
    const now = Date.now();
    if (now - passwordClickFirstAt > 2500) {
      passwordClickFirstAt = now;
      passwordClickCount = 0;
    }
    passwordClickCount += 1;
    if (passwordClickCount >= 5) {
      passwordClickCount = 0;
      passwordTabVisible.set(true);
      loginWarning.set("");
      loginError.set("");
      loginNotice.set("已显示密码登录");
    }
  }

  function switchLoginTab(tab: "sms" | "password" | "sigua" | "token") {
    loginTab.set(tab);
    clearLoginFeedback();
  }

  function extractSiguaCode(method: string, raw: string): string {
    if (method !== "snhSiguaLoginParams") return "";
    try {
      const parsed = JSON.parse(raw) as { data?: { code?: unknown }; code?: unknown };
      const code = parsed?.data?.code ?? parsed?.code;
      return typeof code === "string" ? code.trim() : "";
    } catch {
      return "";
    }
  }

  async function submitSiguaCode(method: string, raw: string) {
    if (siguaLoading()) return;
    const code = extractSiguaCode(method, raw);
    if (!code) return;
    siguaLoading.set(true);
    siguaOpen.set(false);
    loggingIn.set(true);
    clearLoginFeedback();
    try {
      const next = await props.store.auth.loginWithSiguaCode(code);
      trackEvent("pocket:login", { method: "sigua", profile: "pocket48", result: "ok" });
      afterLogin(next);
    } catch (caught) {
      trackEvent("pocket:login", { method: "sigua", profile: "pocket48", result: "fail" });
      loginError.set(pocketAuthErrorMessage(caught));
    } finally {
      loggingIn.set(false);
      siguaLoading.set(false);
    }
  }

  function selectArea(value: string) {
    if (areaLocked() || loggingIn()) return;
    smsArea.set(value);
    areaMenuOpen.set(false);
    smsCaptcha.set(null);
    smsCaptchaAnswer.set("");
  }

  function smsSendable(): boolean {
    if (!isMobileValidForArea(smsMobile(), smsArea())) return false;
    const captcha = smsCaptcha();
    if (captcha !== null && smsCaptchaAnswer().trim() === "") return false;
    return !smsSending() && !loggingIn() && countdown() === 0;
  }

  async function sendSmsCode() {
    if (smsSending() || loggingIn() || countdown() > 0) return;
    const mobile = smsMobile().trim();
    if (!isMobileValidForArea(mobile, smsArea())) {
      loginNotice.set("");
      loginWarning.set("");
      loginError.set(mobileErrorForArea(smsArea()));
      return;
    }
    const captcha = smsCaptcha();
    if (captcha !== null && smsCaptchaAnswer().trim() === "") {
      loginError.set("");
      loginNotice.set("");
      loginWarning.set("请先完成下方验证");
      return;
    }
    smsSending.set(true);
    loginError.set("");
    loginNotice.set("");
    loginWarning.set("");
    try {
      const result = await props.store.auth.sendLoginSms(mobile, smsArea(), captcha ? smsCaptchaAnswer().trim() : null);
      if (result.needCaptcha) {
        loginWarning.set("需要先完成下方验证");
        if (result.options.length > 0) {
          smsCaptcha.set({ question: result.question, options: result.options });
          smsCaptchaAnswer.set("");
        } else {
          loginWarning.set("");
          loginError.set("验证题目未取到，请稍后重试");
        }
      } else {
        smsCaptcha.set(null);
        smsCaptchaAnswer.set("");
        smsSentAt = Date.now();
        areaLocked.set(true);
        startCountdown(60);
        loginWarning.set("");
        loginNotice.set("验证码已发送，请留意短信");
      }
    } catch (caught) {
      loginNotice.set("");
      loginWarning.set("");
      loginError.set(pocketAuthErrorMessage(caught));
    } finally {
      smsSending.set(false);
    }
  }

  function afterLogin(next: { nickname: string }) {
    if (countdown() > 0) {
      // 登录成功后下一次仍可重新发送验证码
      stopCountdown();
      countdown.set(0);
    }
    smsSentAt = 0;
    areaLocked.set(false);
    loginOpen.set(false);
    passwordTabVisible.set(false);
    showOk(next.nickname ? `欢迎，${next.nickname}` : "口袋48账号登录成功");
    refreshAccountsList();
    linked.set(null);
  }

  async function submitSmsLogin() {
    if (loggingIn()) return;
    const mobile = smsMobile().trim();
    const code = smsCode().trim();
    if (!isMobileValidForArea(mobile, smsArea())) {
      loginError.set(mobileErrorForArea(smsArea()));
      return;
    }
    if (!code) {
      loginError.set("请输入验证码");
      return;
    }
    loggingIn.set(true);
    clearLoginFeedback();
    try {
      const next = await props.store.auth.loginWithSms(mobile, code, smsArea());
      trackEvent("pocket:login", { method: "sms", profile: "pocket48", result: "ok" });
      afterLogin(next);
    } catch (caught) {
      trackEvent("pocket:login", { method: "sms", profile: "pocket48", result: "fail" });
      loginError.set(pocketAuthErrorMessage(caught));
    } finally {
      loggingIn.set(false);
    }
  }

  async function submitPasswordLogin() {
    if (loggingIn()) return;
    const mobile = passwordMobile().trim();
    const password = passwordValue();
    if (!/^\d{11}$/.test(mobile)) {
      loginError.set("请输入 11 位手机号");
      return;
    }
    if (!password.trim()) {
      loginError.set("请输入密码");
      return;
    }
    loggingIn.set(true);
    clearLoginFeedback();
    try {
      const next = await props.store.auth.loginWithPassword(mobile, password);
      trackEvent("pocket:login", { method: "password", profile: "pocket48", result: "ok" });
      afterLogin(next);
    } catch (caught) {
      trackEvent("pocket:login", { method: "password", profile: "pocket48", result: "fail" });
      loginError.set(pocketAuthErrorMessage(caught));
    } finally {
      loggingIn.set(false);
    }
  }

  async function submitTokenLogin() {
    if (loggingIn()) return;
    const token = tokenValue().trim();
    if (!token) {
      loginError.set("请输入 token");
      return;
    }
    loggingIn.set(true);
    clearLoginFeedback();
    try {
      const next = await props.store.auth.loginWithToken(token, tokenMobile().trim() || null);
      trackEvent("pocket:login", { method: "token", profile: "pocket48", result: "ok" });
      afterLogin(next);
    } catch (caught) {
      trackEvent("pocket:login", { method: "token", profile: "pocket48", result: "fail" });
      loginError.set(pocketAuthErrorMessage(caught));
    } finally {
      loggingIn.set(false);
    }
  }

  async function verifyLogin() {
    if (!account().loggedIn) {
      openLoginDialog();
      return;
    }
    verifyOpen.set(true);
    verifying.set(true);
    verifyResult.set(null);
    verifyError.set("");
    try {
      const result = await props.store.auth.verifyLogin();
      verifyResult.set(result);
      if (!result.valid) refreshAccountsList();
    } catch (caught) {
      verifyError.set(pocketAuthErrorMessage(caught));
    } finally {
      verifying.set(false);
    }
  }

  function reloginFromVerify() {
    verifyOpen.set(false);
    openLoginDialog();
  }

  function savedDays(): number {
    const savedAt = account().savedAtMs;
    if (!savedAt || savedAt <= 0) return 0;
    return Math.max(0, Math.floor((Date.now() - savedAt) / 86_400_000));
  }

  // ===== 播放与文件 =====
  const directoryPath = () => valueOf("downloadDirectory");

  async function pickDirectory() {
    try {
      const selected = await props.store.settings.pickDirectory(directoryPath() || null);
      if (!selected) return;
      const result = props.store.setConfig("downloadDirectory", selected);
      if (!result.ok) {
        trackEvent("setting:change", { key: "downloadDir", result: "fail" });
        showError(`保存下载目录失败：${result.error}`);
        return;
      }
      trackEvent("setting:change", { key: "downloadDir", result: "ok" });
      showOk("下载目录已更新");
    } catch (caught) {
      showError(`选择下载目录失败：${pocketAuthErrorMessage(caught)}`);
    }
  }

  async function openDownloadDirectory() {
    const dir = directoryPath();
    if (!dir) {
      showWarn("请先点击「选择」设置下载目录");
      return;
    }
    try {
      await openPath(dir);
      showOk(`已打开下载目录：${dir}`);
    } catch (caught) {
      showError(`打开下载目录失败：${pocketAuthErrorMessage(caught)}`);
    }
  }

  function pickShowLiveSource(value: string) {
    if (showLiveSource() === value) return;
    const label = value === "bilibili" ? "B 站优先" : "48 官方";
    const result = props.store.setConfig("showLiveSource", value);
    if (!result.ok) {
      trackEvent("setting:change", { key: "showLiveSource", value, result: "fail" });
      showError("保存公演直播源设置失败，请重试");
      return;
    }
    trackEvent("setting:change", { key: "showLiveSource", value, result: "ok" });
    showOk(`公演直播源已设为「${label}」`);
  }

  // ===== B 站 Cookie =====
  const cookieStatus = signal<BilibiliCookieStatus | null>(null);
  const cookieInput = signal("");
  const cookieLoading = signal(true);
  const cookieSaving = signal(false);
  const cookieClearing = signal(false);
  const cookieValidating = signal(false);
  const cookieValidation = signal<BilibiliCookieValidation | null>(null);
  let cookieValidationSeq = 0;
  const biliLoginOpen = signal(false);
  const biliQr = signal<BilibiliLoginQr | null>(null);
  const biliQrLoading = signal(false);
  const biliQrError = signal("");
  const biliQrMessage = signal("");
  const biliQrExpired = signal(false);
  let biliQrSeq = 0;
  let biliQrTimer: number | undefined;

  function stopBiliQrPoll() {
    if (biliQrTimer !== undefined) {
      clearTimeout(biliQrTimer);
      biliQrTimer = undefined;
    }
  }

  async function pollBiliQr(seq: number, key: string) {
    if (seq !== biliQrSeq || !biliLoginOpen()) return;
    try {
      const result = await props.store.bilibili.loginQrPoll(key);
      if (seq !== biliQrSeq || !biliLoginOpen()) return;
      biliQrMessage.set(result.message);
      if (result.state === "expired") {
        biliQrExpired.set(true);
        stopBiliQrPoll();
        return;
      }
      if (result.state === "ok") {
        stopBiliQrPoll();
        biliLoginOpen.set(false);
        invalidateBilibiliAccess();
        showOk("B 站登录成功，Cookie 已保存");
        trackEvent("setting:change", { key: "bilibiliCookie", result: "login-ok" });
        await refreshCookieStatus();
        return;
      }
      biliQrTimer = setTimeout(() => { void pollBiliQr(seq, key); }, 1500);
    } catch (caught) {
      if (seq !== biliQrSeq) return;
      stopBiliQrPoll();
      biliQrError.set(pocketAuthErrorMessage(caught) || "轮询 B 站登录状态失败");
    }
  }

  async function loadBiliQr() {
    stopBiliQrPoll();
    const seq = ++biliQrSeq;
    biliQrLoading.set(true);
    biliQrError.set("");
    biliQrExpired.set(false);
    biliQrMessage.set("正在生成二维码…");
    try {
      const qr = await props.store.bilibili.loginQrCreate();
      if (seq !== biliQrSeq || !biliLoginOpen()) return;
      biliQr.set(qr);
      biliQrMessage.set("请使用 B 站 App 扫码登录");
      biliQrLoading.set(false);
      biliQrTimer = setTimeout(() => { void pollBiliQr(seq, qr.qrcodeKey); }, 1200);
    } catch (caught) {
      if (seq !== biliQrSeq) return;
      trackEvent("setting:change", { key: "bilibiliCookie", result: "login-fail" });
      biliQr.set(null);
      biliQrError.set(pocketAuthErrorMessage(caught) || "生成 B 站登录二维码失败");
      biliQrMessage.set("");
      biliQrLoading.set(false);
    }
  }

  function startBiliLogin() {
    biliLoginOpen.set(true);
    void loadBiliQr();
  }

  function closeBiliLogin() {
    const wasOpen = biliLoginOpen();
    biliQrSeq += 1;
    stopBiliQrPoll();
    biliLoginOpen.set(false);
    biliQrLoading.set(false);
    biliQr.set(null);
    if (wasOpen) trackEvent("setting:change", { key: "bilibiliCookie", result: "canceled" });
  }

  effect(() => () => {
    biliQrSeq += 1;
    stopBiliQrPoll();
  });

  async function validateCookie() {
    const seq = ++cookieValidationSeq;
    cookieValidating.set(true);
    try {
      const result = await props.store.bilibili.validate();
      if (seq !== cookieValidationSeq) return;
      cookieValidation.set(result);
      trackEvent("setting:change", {
        key: "bilibiliCookie",
        result: result.state === "valid" ? "verify-ok" : "verify-fail",
      });
    } catch (caught) {
      if (seq !== cookieValidationSeq) return;
      cookieValidation.set({ state: "error", message: `验证 B 站 Cookie 失败：${pocketAuthErrorMessage(caught)}` });
    } finally {
      if (seq === cookieValidationSeq) cookieValidating.set(false);
    }
  }

  async function refreshCookieStatus() {
    cookieLoading.set(true);
    try {
      const status = props.store.bilibili.status();
      cookieStatus.set(status);
      if (status.configured) {
        await validateCookie();
      } else {
        cookieValidationSeq += 1;
        cookieValidation.set(null);
        cookieValidating.set(false);
      }
    } catch (caught) {
      cookieStatus.set(null);
      showError(`读取 B 站 Cookie 状态失败：${pocketAuthErrorMessage(caught)}`);
    } finally {
      cookieLoading.set(false);
    }
  }

  function saveCookie() {
    if (cookieSaving()) return;
    const raw = cookieInput().trim();
    if (!raw) {
      showWarn("请先粘贴 B 站 Cookie");
      return;
    }
    cookieSaving.set(true);
    cookieValidationSeq += 1;
    try {
      const status = props.store.bilibili.save(raw);
      invalidateBilibiliAccess();
      cookieStatus.set(status);
      cookieInput.set("");
      cookieValidation.set(null);
      showOk("B 站 Cookie 已保存");
      trackEvent("setting:change", { key: "bilibiliCookie", result: "ok" });
      void validateCookie();
    } catch (caught) {
      trackEvent("setting:change", { key: "bilibiliCookie", result: "fail" });
      showError(`保存 B 站 Cookie 失败：${pocketAuthErrorMessage(caught)}`);
    } finally {
      cookieSaving.set(false);
    }
  }

  function clearCookie() {
    if (cookieClearing()) return;
    cookieClearing.set(true);
    cookieValidationSeq += 1;
    try {
      const status = props.store.bilibili.clear();
      invalidateBilibiliAccess();
      cookieStatus.set(status);
      cookieValidation.set(null);
      cookieValidating.set(false);
      showOk("B 站 Cookie 已清除");
      trackEvent("setting:change", { key: "bilibiliCookie", result: "cleared" });
    } catch (caught) {
      showError(`清除 B 站 Cookie 失败：${pocketAuthErrorMessage(caught)}`);
    } finally {
      cookieClearing.set(false);
    }
  }

  function openBilibiliLogin() {
    void openUrl("https://passport.bilibili.com/login");
    showOk("已打开 B 站登录页；登录后请从浏览器开发者工具复制 live.bilibili.com 请求的 Cookie（需含 SESSDATA）并粘贴保存。");
  }

  function cookieStateText(): string {
    if (cookieLoading() || cookieStatus() === null) return "读取中…";
    const status = cookieStatus()!;
    if (!status.configured) return "未保存";
    return status.encrypted ? "已保存（系统安全存储加密）" : "已保存（系统安全存储不可用，明文保存）";
  }

  function cookieDotColor(): string {
    if (cookieLoading() || cookieStatus() === null) return "#a7a1b5";
    const status = cookieStatus()!;
    if (!status.configured) return "#a7a1b5";
    return status.encrypted ? "#16a34a" : "#d97706";
  }

  function cookieValidationText(): string {
    const validation = cookieValidation();
    if (validation === null) return "";
    if (validation.state === "valid" && validation.userName) return `已验证：${validation.userName}`;
    return validation.message || "";
  }

  function cookieValidationColor(): string {
    const validation = cookieValidation();
    if (validation === null) return MUTED;
    if (validation.state === "valid") return OK;
    if (validation.state === "invalid") return DANGER;
    return WARN;
  }

  // ===== 内容与可见性 =====
  const blockedMembers = () => snapshot().members.filter((member) => member.blocked);
  const roomAlertsMap = () => props.store.unread.alertsMap();
  const alertMemberCount = () => Object.keys(roomAlertsMap()).length;
  const alertsDialogOpen = signal(false);
  const alertsMembers = signal<RoomAlertMember[]>([]);
  const alertsSavingIds = signal<Set<number>>(new Set<number>());
  const ALERT_COLUMNS = [
    { key: "room", label: "大房间" },
    { key: "small", label: "小房间" },
    { key: "live", label: "个人开播" },
  ] as const;
  const alertCollator = new Intl.Collator("zh-CN", { numeric: true });

  let lastAlertsSessionKey = props.store.accountSessionKey();
  effect(() => {
    const nextKey = props.store.accountSessionKey();
    if (nextKey === lastAlertsSessionKey) return;
    lastAlertsSessionKey = nextKey;
    alertsDialogOpen.set(false);
    alertsMembers.set([]);
  });

  function openAlertsDialog() {
    try {
      const raw = props.store.unread.alertMembers();
      const catalog = props.store.membersSnapshot().members;
      const named = raw
        .map((entry) => {
          const found = catalog.find((item) => item.userId === entry.userId);
          return {
            ...entry,
            name: found?.name || found?.stageName || entry.name || `成员 ${entry.userId}`,
          };
        })
        .sort((a, b) => alertCollator.compare(a.name, b.name));
      alertsMembers.set(named);
      alertsDialogOpen.set(true);
    } catch {
      showError("读取消息通知设置失败");
    }
  }

  function isAlertSmallLocked(member: RoomAlertMember): boolean {
    return !member.smallUnlocked && !roomAlertsMap()[member.userId]?.small;
  }

  async function toggleMemberAlert(member: RoomAlertMember, kind: "room" | "small" | "live") {
    const userId = member.userId;
    if (!alertsDialogOpen() || alertsSavingIds().has(userId)) return;
    if (kind === "small" && isAlertSmallLocked(member)) {
      showWarn("请先进入该成员的小房间解锁");
      return;
    }
    const current = roomAlertsMap()[userId] ?? { room: false, live: false };
    const nextEnabled = !Boolean(current[kind]);
    if (nextEnabled) {
      try {
        const perm = await Notifications.permission();
        if (perm === "default") await Notifications.requestPermission();
      } catch {
        // 终端或无签名环境忽略
      }
    }
    const startedSession = props.store.accountSessionKey();
    const nextSaving = new Set(alertsSavingIds());
    nextSaving.add(userId);
    alertsSavingIds.set(nextSaving);
    try {
      await props.store.unread.setAlerts(userId, {
        room: kind === "room" ? nextEnabled : current.room,
        small: kind === "small" ? nextEnabled : current.small,
        live: kind === "live" ? nextEnabled : current.live,
      });
    } catch (caught) {
      if (props.store.accountSessionKey() === startedSession) {
        showError(pocketAuthErrorMessage(caught));
      }
    } finally {
      const done = new Set(alertsSavingIds());
      done.delete(userId);
      alertsSavingIds.set(done);
    }
  }

  // ===== 开发分组（仅开发构建启用） =====
  const devShortcutLabel = platform.os === "macos" ? "⌘⇧T" : "Ctrl+Shift+T";
  const devSessions = signal<DevChatroomSession[]>([]);
  const devSelectedChatroomId = signal("");
  const devPresetKey = signal<string>("closeLive");
  const devRawJson = signal(JSON.stringify(DEV_CHATROOM_PRESETS[0].raw, null, 2));
  const devInjectNotice = signal<{ ok: boolean; message: string } | null>(null);
  const devCaptureState = signal(props.store.dev.getDanmakuCapture());

  function refreshDevSessions() {
    if (!isDebug()) return;
    const list = props.store.dev.listChatrooms();
    devSessions.set(list);
    if (devSelectedChatroomId() && !list.some((item) => item.chatroomId === devSelectedChatroomId())) {
      devSelectedChatroomId.set("");
    }
  }

  function selectDevPreset(key: string) {
    devPresetKey.set(key);
    const preset = DEV_CHATROOM_PRESETS.find((item) => item.key === key);
    if (preset?.raw) devRawJson.set(JSON.stringify(preset.raw, null, 2));
    devInjectNotice.set(null);
  }

  function handleDevCopyToken() {
    const res = props.store.dev.copyPocketToken();
    if (res.ok) showOk("已复制当前口袋48 Token");
    else showWarn(res.reason || "复制调试 Token 失败");
  }

  function handleDevInjectRaw() {
    const res = props.store.dev.injectRaw(devRawJson(), devSelectedChatroomId() || undefined);
    devInjectNotice.set({ ok: res.ok, message: res.message });
    if (res.ok) showOk(res.message);
    else showWarn(res.message);
    refreshDevSessions();
  }

  function handleToggleDevCapture() {
    try {
      const next = props.store.dev.setDanmakuCapture(!devCaptureState().enabled);
      devCaptureState.set(next);
      showOk(next.enabled ? "已开启口袋聊天原始报文抓包" : "已关闭口袋聊天原始报文抓包");
    } catch (caught) {
      showError(`切换报文抓包失败：${errorText(caught)}`);
    }
  }

  async function copyDevCapturePath() {
    const file = devCaptureState().file;
    if (!file) return;
    try {
      await Clipboard.writeText(file);
      showOk("已复制抓包路径");
    } catch {
      showError("复制失败：剪贴板不可用");
    }
  }

  if (isDebug()) {
    refreshDevSessions();
    devCaptureState.set(props.store.dev.getDanmakuCapture());
  }

  function handleUnblock(userId: number, name: string) {
    const result = props.store.setBlocked(userId, false);
    if (!result.ok) {
      trackEvent("member:block", { action: "unblock", from: "setting", result: "fail" });
      showError(`解除屏蔽失败：${result.error}`);
      return;
    }
    trackEvent("member:block", { action: "unblock", from: "setting" });
    showOk(`已解除屏蔽 ${name}`);
  }

  async function handleClearBlocked() {
    const list = blockedMembers();
    if (list.length === 0) return;
    try {
      const result = await AlertDialog.show({
        title: "清空屏蔽名单",
        description: `确定清空全部 ${list.length} 个屏蔽成员？`,
        actions: [
          { id: "cancel", label: "取消", role: "cancel" },
          { id: "clear", label: "清空", role: "destructive" },
        ],
      });
      if (result.action !== "clear") return;
      const count = list.length;
      for (const member of list) {
        const cleared = props.store.setBlocked(member.userId, false);
        if (!cleared.ok) {
          trackEvent("member:block", {
            action: "unblock_all",
            from: "setting",
            count: countBucket(count),
            result: "fail",
          });
          showError(`清空屏蔽名单失败：${cleared.error}`);
          return;
        }
      }
      const didClear = count > 0 && blockedMembers().length === 0;
      trackEvent("member:block", {
        action: "unblock_all",
        from: "setting",
        count: countBucket(count),
        ...(didClear ? {} : { result: "fail" }),
      });
      showOk(`已清空屏蔽名单（${list.length} 人）`);
    } catch {
      // 用户取消
    }
  }

  // ===== 应用：数据目录 / 备份 / 诊断 =====
  const diagnoseOpen = signal(false);
  const diagnosing = signal(false);
  const diagnoseResult = signal<DiagnoseItem[] | null>(null);
  const diagnoseTime = signal("");
  const diagnoseError = signal("");
  const diagnoseCopyNotice = signal("");
  const aboutOpen = signal(false);

  const healthLabel = (): string => {
    switch (snapshot().health) {
      case "fresh":
        return "全新数据目录";
      case "healthy":
        return "数据正常";
      case "recovered":
        return "已从备份恢复";
      case "readonly":
        return "只读保护";
      default:
        return snapshot().health;
    }
  };

  function takeoverSummary(): string {
    const snap = snapshot();
    if (snap.takeoverState === "fresh") return "全新数据目录：尚无数据库，首次写入时创建";
    if (snap.takeoverState === "already") return "已接管：沿用既有数据库，不重复备份";
    if (snap.takeoverState === "backed_up") return `首次接管已备份到 ${snap.backupDir}`;
    return "";
  }

  async function revealDataDir() {
    const path = snapshot().dataDir;
    if (!path) return;
    try {
      await revealPath(path);
      showOk(`已在文件管理器中显示数据目录：${path}`);
    } catch (caught) {
      showError(`显示数据目录失败：${errorText(caught)}`);
    }
  }

  async function restoreFromBackup(name: string) {
    try {
      const choice = await AlertDialog.show({
        title: "用这个还原点恢复？",
        description: `将用 ${name} 覆盖当前 database.json 与 user-flags.json；恢复前会把当前数据另存为 pre-restore 备份，设备 ID 与账号会话不受影响。`,
        actions: [
          { id: "cancel", label: "取消", role: "cancel" },
          { id: "restore", label: "恢复备份", role: "destructive" },
        ],
      });
      if (choice.action !== "restore") return;
      const result = props.store.restoreBackup(name);
      if (!result.ok) {
        showError(`恢复备份失败：${result.error}`);
        return;
      }
      showOk(`已从还原点 ${name} 恢复数据目录`);
    } catch (caught) {
      showError(`恢复备份失败：${errorText(caught)}`);
    }
  }

  async function runDiagnose() {
    if (diagnosing()) return;
    diagnosing.set(true);
    diagnoseError.set("");
    diagnoseCopyNotice.set("");
    try {
      const items = await props.store.diagnose();
      diagnoseResult.set(items);
      diagnoseTime.set(new Date().toLocaleString("zh-CN"));
    } catch (caught) {
      diagnoseError.set(`网络诊断失败：${pocketAuthErrorMessage(caught)}`);
    } finally {
      diagnosing.set(false);
    }
  }

  function openDiagnoseResults() {
    diagnoseOpen.set(true);
    diagnoseCopyNotice.set("");
    if (diagnoseResult() === null && !diagnosing()) void runDiagnose();
  }

  async function copyDiagnoseReport() {
    const items = diagnoseResult();
    if (!items || items.length === 0) return;
    try {
      await Clipboard.writeText(buildDiagnoseReport(items, diagnoseTime() || new Date().toLocaleString("zh-CN")));
      diagnoseCopyNotice.set("诊断结果已复制，可粘贴发给开发者");
    } catch (caught) {
      diagnoseCopyNotice.set(`复制失败：${errorText(caught)}`);
    }
  }

  void refreshCookieStatus();

  effect(() => {
    const scrollerGetter = () => scrollRef;
    const refresher = () => {
      refreshAccountsList();
      void refreshCookieStatus();
    };
    registerPageScroller("settings", scrollerGetter);
    registerPageRefresh("settings", refresher);
    return () => {
      unregisterPageScroller("settings", scrollerGetter);
      unregisterPageRefresh("settings", refresher);
    };
  });

  const narrow = () => windowSize().width <= 1000;
  const floatTopmost = () => valueOf("floatTopmost") || "playing";
  const showLiveSource = () => valueOf("showLiveSource") || "pocket";

  return (
    <View class="flex-1 min-h-0 flex-col">
      <Scroll ref={(node) => { scrollRef = node ?? undefined; }} onScroll={handleSettingScroll} class="flex-1 min-h-0" testID="settings-scroll">
        <View class="flex-row items-start justify-center" style={{ width: "100%", alignSelf: "center", maxWidth: narrow() ? 880 : 1120, paddingLeft: 24, paddingRight: 24, paddingTop: 20, paddingBottom: dockReserve(windowSize().height) + 4, gap: 24 }}>
      <If when={!narrow()}>
        <View class="gap-0.5" style={{ width: 152, alignSelf: "flex-start", position: "sticky", top: 20, padding: 10, borderRadius: 18, backgroundColor: "rgba(255,255,255,0.82)", borderWidth: 1, borderColor: "rgba(255,255,255,0.85)", boxShadow: [{ x: 0, y: 2, blur: 6, spread: 0, color: "rgba(55,42,108,0.06)" }, { x: 0, y: 6, blur: 16, spread: -4, color: "rgba(55,42,108,0.09)" }] }}>
          <Text style={{ paddingLeft: 10, paddingRight: 10, paddingTop: 2, paddingBottom: 8, fontSize: 12, fontWeight: 600, color: MUTED }}>设置</Text>
          {navGroups().map((group) => {
            const active = activeGroup() === group.id;
            return (
              <Button testID={`settings-nav-${group.id}`} accessibilityLabel={`settings-nav-${group.id}`} onPress={() => scrollToGroup(group.id)} class="flex-row items-center" style={{ width: "100%", height: 36, paddingLeft: 8, paddingRight: 10, borderRadius: 10, backgroundColor: active ? "rgba(116,103,199,0.11)" : "transparent", gap: 6 }}>
                <View style={{ width: 3, height: 18, borderRadius: 999, backgroundColor: active ? BRAND : "transparent", backgroundImage: active ? "linear-gradient(180deg, #8a7ed6, #7467c7)" : undefined }} />
                <Text style={{ fontSize: 13, fontWeight: active ? 600 : 400, color: active ? BRAND_DEEP : "#433d57" }}>{group.label}</Text>
              </Button>
            );
          })}
        </View>
      </If>

      <View class="flex-1 min-w-0 flex-col gap-3.5">
          <If when={!snapshot().ok}>
            <View class="rounded-2xl gap-2" style={{ padding: 18, backgroundColor: DANGER_BG, borderWidth: 1, borderColor: DANGER_LINE }}>
              <Text style={{ fontSize: 16, fontWeight: 600, color: "#9f1239" }}>设置后端未就绪</Text>
              <Text style={{ fontSize: 13, lineHeight: 20, color: "#be536d" }}>{snapshot().error || "数据目录未能打开"}</Text>
            </View>
          </If>


          {/* ===== 账号 ===== */}
          <View class="gap-3.5" testID="settings-group-account" onLayout={recordGroupTop("account")}>
            <GroupHeader title="账号" />
            <View class="rounded-2xl" style={CARD_STYLE}>
              <View class="flex-row items-center flex-wrap gap-3.5">
                <If when={account().loggedIn}>
                  <Button testID="settings-verify-account" accessibilityLabel="查看登录状态" onPress={() => { void verifyLogin(); }} class="items-center justify-center rounded-full" style={{ width: 44, height: 44, padding: 0, flexShrink: 0 }}>
                    <If when={account().avatar !== ""}>
                      <Image src={sourceUrl(account().avatar)} style={{ width: 44, height: 44, borderRadius: 999, backgroundColor: "#ece9f6" }} />
                    </If>
                    <If when={account().avatar === ""}>
                      <View class="items-center justify-center rounded-full" style={{ width: 44, height: 44, backgroundImage: AVATAR_GRADIENT }}>
                        <Text style={{ fontSize: 16, fontWeight: 700, color: "#ffffff" }}>48</Text>
                      </View>
                    </If>
                  </Button>
                </If>
                <If when={!account().loggedIn}>
                  <IconTile icon={UI_ICONS.user} color={BRAND} />
                </If>
                <View class="gap-0.5" style={{ flex: 1, minWidth: 0 }}>
                  <Text style={{ fontSize: 14, fontWeight: 600, color: INK }}>{account().loggedIn ? account().nickname || "口袋用户" : "游客模式"}</Text>
                  <Text style={{ fontSize: 12, lineHeight: 17, color: MUTED }}>{account().loggedIn ? (account().mobileMasked ? `账号（${account().mobileMasked}）` : "账号") : "登录后可在直播页实时查看口袋互动消息"}</Text>
                </View>
                <View class="flex-row items-center flex-wrap gap-2" style={{ marginLeft: "auto" }}>
                  <If when={account().loggedIn}>
                    <If when={account().plainFallback}>
                      <View class="rounded-md" style={{ paddingLeft: 7, paddingRight: 7, paddingTop: 2, paddingBottom: 2, backgroundColor: WARN_BG, borderWidth: 1, borderColor: WARN_LINE }}>
                        <Text style={{ fontSize: 10.5, fontWeight: 600, color: WARN }}>明文存储</Text>
                      </View>
                    </If>
                    <Button testID="settings-check-in" accessibilityLabel="签到" disabled={checkingIn()} onPress={() => { void handleCheckIn(); }} class={`rounded-full ${MOTION_SURFACE}`} style={{ ...PILL_SOFT, backgroundColor: checkingIn() ? "#f3f1fa" : "#ece9f6" }}>
                      <Text style={{ fontSize: 13, fontWeight: 600, color: checkingIn() ? "#a7a1b5" : BRAND_DEEP }}>{checkingIn() ? "签到中…" : "签到"}</Text>
                    </Button>
                    <Button testID="settings-switch-account" accessibilityLabel="切换账号" onPress={openAccountsDialog} class={`rounded-full ${MOTION_SURFACE}`} style={PILL_SOFT}>
                      <Text style={{ fontSize: 13, fontWeight: 600, color: BRAND_DEEP }}>切换账号</Text>
                    </Button>
                    <Button testID="settings-logout" accessibilityLabel="退出登录" onPress={() => { void handleLogout(); }} class={`rounded-full ${MOTION_SURFACE}`} style={PILL_DANGER_PLAIN}>
                      <Text style={{ fontSize: 13, fontWeight: 600, color: DANGER }}>退出登录</Text>
                    </Button>
                  </If>
                  <If when={!account().loggedIn}>
                    <If when={accounts().length > 0}>
                      <Button testID="settings-switch-account" accessibilityLabel="切换已有账号" onPress={openAccountsDialog} class={`rounded-full ${MOTION_SURFACE}`} style={PILL_SOFT}>
                        <Text style={{ fontSize: 13, fontWeight: 600, color: BRAND_DEEP }}>切换已有账号</Text>
                      </Button>
                    </If>
                    <Button testID="settings-login" accessibilityLabel="登录" onPress={openLoginDialog} class={`rounded-full ${MOTION_SURFACE}`} style={PILL_PRIMARY}>
                      <Text style={{ fontSize: 13, fontWeight: 600, color: "#ffffff" }}>登录</Text>
                    </Button>
                  </If>
                </View>
              </View>
            </View>
          </View>

          {/* ===== 播放与文件 ===== */}
          <View class="gap-3.5" testID="settings-group-media" onLayout={recordGroupTop("media")}>
            <GroupHeader title="播放与文件" />

            <View class="rounded-2xl" style={CARD_STYLE}>
              <View class="flex-row items-center flex-wrap gap-3.5">
                <IconTile icon={UI_ICONS.folder} color="#b18bd0" />
                <View class="gap-0.5" style={{ width: 180, flexShrink: 0 }}>
                  <Text style={{ fontSize: 14, fontWeight: 600, color: INK }}>默认下载目录</Text>
                  <Text style={{ fontSize: 12, lineHeight: 17, color: MUTED }}>回放与录制文件的保存位置</Text>
                </View>
                <View class="flex-row items-center flex-wrap gap-2" style={{ flex: 1, minWidth: 200 }}>
                  <Button testID="settings-download-directory" accessibilityLabel="默认下载目录" onPress={() => { void pickDirectory(); }} class="flex-1 min-w-0" style={{ padding: 0, minWidth: 180 }}>
                    <View class="flex-1 min-w-0 rounded-full justify-center" style={{ height: 34, paddingLeft: 14, paddingRight: 14, backgroundColor: SOFT_BG, borderWidth: 1, borderColor: "#e3dff0" }}>
                      <Text style={{ fontSize: 12.5, color: directoryPath() ? "#433d57" : "#a7a1b5", numberOfLines: 1 }}>{directoryPath() || "点击输入框选择目录"}</Text>
                    </View>
                  </Button>
                  <Button testID="settings-open-directory" accessibilityLabel="打开目录" disabled={!directoryPath()} onPress={() => { void openDownloadDirectory(); }} class={`rounded-full ${MOTION_SURFACE}`} style={directoryPath() ? PILL_SOFT : PILL_DISABLED}>
                    <Text style={{ fontSize: 12.5, fontWeight: 600, color: directoryPath() ? BRAND_DEEP : "#a7a1b5" }}>打开目录</Text>
                  </Button>
                  <Button testID="settings-pick-directory" accessibilityLabel="选择下载目录" onPress={() => { void pickDirectory(); }} class={`rounded-full ${MOTION_SURFACE}`} style={PILL_PRIMARY}>
                    <Text style={{ fontSize: 12.5, fontWeight: 600, color: "#ffffff" }}>选择</Text>
                  </Button>
                </View>
              </View>
            </View>

            <View class="rounded-2xl" style={CARD_STYLE}>
              <View class="flex-row items-center flex-wrap gap-3.5">
                <IconTile icon={UI_ICONS.videoPlay} color="#55a8c9" />
                <View class="gap-0.5" style={{ flex: 1, minWidth: 0 }}>
                  <Text style={{ fontSize: 14, fontWeight: 600, color: INK }}>公演直播源</Text>
                  <Text style={{ fontSize: 12, lineHeight: 17, color: MUTED }}>优先使用 B 站官方直播间直播流；匹配不到或解析失败时自动回落 48 官方流</Text>
                </View>
                <View class="flex-row items-center flex-wrap gap-2" style={{ flexShrink: 0, marginLeft: "auto" }}>
                  {SHOW_LIVE_SOURCE_OPTIONS.map((option) => (
                    <RadioPill testID={`settings-showLiveSource-${option.value}`} label={option.label} selected={showLiveSource() === option.value} onPress={() => pickShowLiveSource(option.value)} />
                  ))}
                </View>
              </View>
            </View>

            <View class="rounded-2xl gap-2" style={CARD_STYLE}>
              <View class="flex-row items-center flex-wrap gap-3.5">
                <View class="items-center justify-center rounded-xl" style={{ width: 44, height: 44, backgroundColor: "#00a1d6", flexShrink: 0 }}>
                  <Text style={{ fontSize: 11, fontWeight: 700, color: "#ffffff" }}>B站</Text>
                </View>
                <View class="gap-0.5" style={{ flex: 1, minWidth: 0 }}>
                  <Text style={{ fontSize: 14, fontWeight: 600, color: INK }}>B 站登录 Cookie</Text>
                  <Text style={{ fontSize: 12, lineHeight: 17, color: MUTED }}>用于 B 站直播源解析与更高画质；仅保存在本机</Text>
                </View>
                <View class="flex-1 min-w-0 rounded-full overflow-hidden" style={{ height: 34, minWidth: 200, backgroundColor: SOFT_BG, borderWidth: 1, borderColor: "#e3dff0" }}>
                  <Input testID="settings-bilibili-cookie" accessibilityLabel="B 站 Cookie" masked value={cookieInput()} onChange={(event) => cookieInput.set(event.value)} placeholder="粘贴 B 站 Cookie（需包含 SESSDATA）" style={{ flex: 1, height: 32, paddingLeft: 14, paddingRight: 14, fontSize: 12.5, color: INK }} />
                </View>
                <View class="flex-row items-center flex-wrap gap-2" style={{ flexShrink: 0, marginLeft: "auto" }}>
                  <Button testID="settings-bilibili-login" accessibilityLabel="登录 B 站" onPress={startBiliLogin} class={`rounded-full ${MOTION_SURFACE}`} style={PILL_SOFT}>
                    <Text style={{ fontSize: 12.5, fontWeight: 600, color: BRAND_DEEP }}>登录 B 站</Text>
                  </Button>
                  <Button testID="settings-bilibili-clear" accessibilityLabel="清除 B 站 Cookie" disabled={cookieClearing() || cookieLoading() || !(cookieStatus()?.configured ?? false)} onPress={clearCookie} class={`rounded-full ${MOTION_SURFACE}`} style={(cookieStatus()?.configured ?? false) ? { ...PILL_SOFT, backgroundColor: DANGER_BG } : PILL_DISABLED}>
                    <Text style={{ fontSize: 12.5, fontWeight: 600, color: (cookieStatus()?.configured ?? false) ? DANGER : "#a7a1b5" }}>{cookieClearing() ? "清除中…" : "清除"}</Text>
                  </Button>
                  <Button testID="settings-bilibili-save" accessibilityLabel="保存 B 站 Cookie" disabled={cookieSaving()} onPress={saveCookie} class={`rounded-full ${MOTION_SURFACE}`} style={cookieSaving() ? PILL_DISABLED : PILL_PRIMARY}>
                    <Text style={{ fontSize: 12.5, fontWeight: 600, color: cookieSaving() ? "#a7a1b5" : "#ffffff" }}>{cookieSaving() ? "保存中…" : "保存"}</Text>
                  </Button>
                </View>
              </View>
              <View class="flex-row items-center flex-wrap gap-2" style={{ marginTop: 14, paddingTop: 14, borderTopWidth: 1, borderTopColor: LINE, borderStyle: "dashed" }}>
                <View style={{ width: 8, height: 8, borderRadius: 999, backgroundColor: cookieDotColor() }} />
                <Text style={{ fontSize: 12, fontWeight: 500, color: MUTED }}>{cookieStateText()}</Text>
                <If when={cookieValidationText() !== ""}>
                  <Text style={{ fontSize: 12, fontWeight: 600, color: cookieValidationColor() }}>{cookieValidationText()}</Text>
                </If>
                <View style={{ flex: 1 }} />
                <Button testID="settings-bilibili-validate" accessibilityLabel="验证 B 站 Cookie 有效性" disabled={cookieValidating() || cookieLoading() || !(cookieStatus()?.configured ?? false)} onPress={() => { void validateCookie(); }} class="rounded-full" style={{ paddingLeft: 10, paddingRight: 10, paddingTop: 5, paddingBottom: 5, backgroundColor: "transparent" }}>
                  <Text style={{ fontSize: 12, fontWeight: 600, color: (cookieStatus()?.configured ?? false) ? BRAND_DEEP : "#a7a1b5" }}>{cookieValidating() ? "验证中…" : "验证有效性"}</Text>
                </Button>
              </View>
              <Text style={{ fontSize: 11.5, lineHeight: 18, color: FAINT }}>点击「登录 B 站」可用 B 站 App 扫码登录自动保存 Cookie；也可在浏览器登录后复制 live.bilibili.com 请求里的 Cookie（需包含 SESSDATA）粘贴保存。Cookie 仅在本机请求 B 站时携带，不会上传到其它服务。</Text>
            </View>

            <View class="rounded-2xl" style={CARD_STYLE}>
              <View class="flex-row items-center flex-wrap gap-3.5">
                <IconTile icon={UI_ICONS.position} color="#55a8c9" />
                <View class="gap-0.5" style={{ flex: 1, minWidth: 0 }}>
                  <Text style={{ fontSize: 14, fontWeight: 600, color: INK }}>播放窗置顶</Text>
                  <Text style={{ fontSize: 12, lineHeight: 17, color: MUTED }}>播放窗与其他窗口的前后层级；标题栏的图钉可单独调整当前窗</Text>
                </View>
                <View class="flex-row items-center flex-wrap gap-2" style={{ flexShrink: 0, marginLeft: "auto" }}>
                  {FLOAT_TOP_MOST_OPTIONS.map((option) => (
                    <RadioPill testID={`settings-floatTopmost-${option.value}`} label={option.label} selected={floatTopmost() === option.value} onPress={() => saveConfigChoice("floatTopmost", option.value, option.label)} />
                  ))}
                </View>
              </View>
            </View>

          </View>

          {/* ===== 内容与可见性 ===== */}
          <View class="gap-3.5" testID="settings-group-content" onLayout={recordGroupTop("content")}>
            <GroupHeader title="内容与可见性" />

            <View class="rounded-2xl gap-3" style={CARD_STYLE} testID="settings-danmaku-display">
              <View class="flex-row items-center flex-wrap gap-3.5">
                <IconTile icon={UI_ICONS.magic} color="#f43f5e" />
                <View class="gap-0.5" style={{ flex: 1, minWidth: 0 }}>
                  <Text style={{ fontSize: 14, fontWeight: 600, color: INK }}>弹幕显示</Text>
                  <Text style={{ fontSize: 12, lineHeight: 17, color: MUTED }}>单独控制直播弹幕中的装饰与动效展示，修改后对已打开的播放窗实时生效</Text>
                </View>
              </View>
              <View class="flex-row flex-wrap" style={{ gap: 10 }}>
                {DANMAKU_DISPLAY_OPTIONS.map((option) => {
                  const enabled = props.store.danmakuDisplay()[option.key];
                  return (
                    <View
                      class="flex-row items-center justify-between rounded-xl"
                      style={{
                        width: windowSize().width <= 680 ? "100%" : "48.8%",
                        minWidth: 230,
                        flexGrow: 1,
                        paddingLeft: 12,
                        paddingRight: 12,
                        paddingTop: 10,
                        paddingBottom: 10,
                        gap: 12,
                        backgroundColor: SOFT_BG,
                        borderWidth: 1,
                        borderColor: LINE,
                      }}
                    >
                      <View class="gap-0.5" style={{ flex: 1, minWidth: 0 }}>
                        <Text style={{ fontSize: 13, fontWeight: 600, color: INK }}>{option.label}</Text>
                        <Text style={{ fontSize: 11.5, lineHeight: 16, color: MUTED }}>{option.description}</Text>
                      </View>
                      <ToggleSwitch
                        testID={`settings-toggle-${option.key}`}
                        accessibilityLabel={`显示${option.label}`}
                        checked={enabled}
                        onPress={() => toggleDanmakuDisplay(option.key, option.label)}
                      />
                    </View>
                  );
                })}
              </View>
            </View>

            <If when={account().loggedIn}>
              <View class="rounded-2xl" style={CARD_STYLE} testID="settings-room-message-card">
                <View class="flex-row items-center gap-3.5" style={{ marginBottom: 14 }}>
                  <IconTile icon={UI_ICONS.chatLine} color="#e36d4c" />
                  <View class="gap-0.5" style={{ flex: 1, minWidth: 0 }}>
                    <Text style={{ fontSize: 14, fontWeight: 600, color: INK }}>房间消息</Text>
                    <Text style={{ fontSize: 12, lineHeight: 17, color: MUTED }}>房间聊天里消息文字、头像框、气泡皮肤与背景的展示设置，修改后实时生效</Text>
                  </View>
                </View>
                <View class="flex-row flex-wrap" style={{ gap: 10 }}>
                  <View
                    class="flex-row items-center justify-between gap-2 rounded-xl"
                    style={{
                      width: "48.8%",
                      minWidth: 260,
                      paddingLeft: 12,
                      paddingRight: 12,
                      paddingTop: 10,
                      paddingBottom: 10,
                      backgroundColor: SOFT_BG,
                      borderWidth: 1,
                      borderColor: LINE,
                    }}
                  >
                    <View class="gap-0.5" style={{ flex: 1, minWidth: 0 }}>
                      <Text style={{ fontSize: 13, fontWeight: 600, color: INK }}>字号</Text>
                      <Text style={{ fontSize: 11.5, lineHeight: 16, color: MUTED }}>消息文字大小，提供紧凑 / 标准 / 大三档</Text>
                    </View>
                    <View class="flex-row items-center gap-1" style={{ flexShrink: 0 }}>
                      {MESSAGE_FONT_TIERS.map((option) => (
                        <RadioPill testID={`settings-messageFontSize-${option.value}`} label={option.label} selected={(valueOf("messageFontSize") || "normal") === option.value} onPress={() => saveConfigChoice("messageFontSize", option.value, option.label)} />
                      ))}
                    </View>
                  </View>
                  {ROOM_MESSAGE_DISPLAY_OPTIONS.map((option) => {
                    const enabled = props.store.roomMessageDisplay()[option.key];
                    return (
                      <View
                        class="flex-row items-center justify-between gap-3 rounded-xl"
                        style={{
                          width: "48.8%",
                          minWidth: 260,
                          paddingLeft: 12,
                          paddingRight: 12,
                          paddingTop: 10,
                          paddingBottom: 10,
                          backgroundColor: SOFT_BG,
                          borderWidth: 1,
                          borderColor: LINE,
                        }}
                      >
                        <View class="gap-0.5" style={{ flex: 1, minWidth: 0 }}>
                          <Text style={{ fontSize: 13, fontWeight: 600, color: INK }}>{option.label}</Text>
                          <Text style={{ fontSize: 11.5, lineHeight: 16, color: MUTED }}>{option.description}</Text>
                        </View>
                        <ToggleSwitch
                          testID={`settings-toggle-${option.key}`}
                          accessibilityLabel={`显示房间消息${option.label}`}
                          checked={enabled}
                          onPress={() => toggleRoomMessageDisplay(option.key, option.label)}
                        />
                      </View>
                    );
                  })}
                </View>
              </View>

              <View class="rounded-2xl" style={CARD_STYLE} testID="settings-room-alerts-card">
                <View class="flex-row items-center flex-wrap gap-3.5">
                  <IconTile icon={UI_ICONS.bell} color="#06b6d4" />
                  <View class="gap-0.5" style={{ flex: 1, minWidth: 0 }}>
                    <Text style={{ fontSize: 14, fontWeight: 600, color: INK }}>消息通知</Text>
                    <Text style={{ fontSize: 12, lineHeight: 17, color: MUTED }}>{`已为 ${alertMemberCount()} 名成员开启通知`}</Text>
                  </View>
                  <View class="flex-row items-center gap-2" style={{ marginLeft: "auto" }}>
                    <Button testID="settings-open-room-alerts" accessibilityLabel="管理消息通知" onPress={openAlertsDialog} class={`rounded-full ${MOTION_SURFACE}`} style={PILL_PRIMARY}>
                      <Text style={{ fontSize: 12.5, fontWeight: 600, color: "#ffffff" }}>管理</Text>
                    </Button>
                  </View>
                </View>
              </View>
            </If>

            <View class="rounded-2xl" style={CARD_STYLE}>
              <View class="flex-row items-center flex-wrap gap-3.5">
                <IconTile icon={UI_ICONS.hide} color="#8b7fc7" />
                <View class="gap-0.5" style={{ flex: 1, minWidth: 0 }}>
                  <Text style={{ fontSize: 14, fontWeight: 600, color: INK }}>屏蔽成员</Text>
                  <Text style={{ fontSize: 12, lineHeight: 17, color: MUTED }}>{`已屏蔽 ${blockedMembers().length} 名成员，其直播、回放与房间消息将不再展示`}</Text>
                </View>
                <View class="flex-row items-center gap-2" style={{ marginLeft: "auto" }}>
                  <Button testID="settings-clear-blocked" accessibilityLabel="清空屏蔽名单" disabled={blockedMembers().length === 0} onPress={() => { void handleClearBlocked(); }} class={`rounded-full ${MOTION_SURFACE}`} style={blockedMembers().length === 0 ? { ...PILL_DANGER_PLAIN, paddingLeft: 14, paddingRight: 14 } : { ...PILL_DANGER_PLAIN, paddingLeft: 14, paddingRight: 14, backgroundColor: DANGER_BG }}>
                    <Text style={{ fontSize: 12.5, fontWeight: 600, color: blockedMembers().length === 0 ? "#a7a1b5" : DANGER }}>清空</Text>
                  </Button>
                  <Button testID="settings-open-members" accessibilityLabel="屏蔽成员" onPress={props.onOpenMembers} class={`rounded-full ${MOTION_SURFACE}`} style={PILL_PRIMARY}>
                    <Text style={{ fontSize: 12.5, fontWeight: 600, color: "#ffffff" }}>屏蔽成员</Text>
                  </Button>
                </View>
              </View>
              <If when={blockedMembers().length > 0}>
                <View class="flex-row flex-wrap gap-1.5" style={{ marginTop: 14, paddingTop: 14, borderTopWidth: 1, borderTopColor: LINE, borderStyle: "dashed" }}>
                  {blockedMembers().map((member) => {
                    const accent = memberTeamAccent(member);
                    return (
                      <View class="flex-row items-center gap-1.5 rounded-lg" style={{ paddingLeft: 10, paddingRight: 6, paddingTop: 5, paddingBottom: 5, backgroundColor: accent }}>
                        <Text style={{ fontSize: 12, fontWeight: 600, color: readableInk(accent) }}>{member.name}</Text>
                        <Button accessibilityLabel={`settings-unblock-${member.userId}`} onPress={() => handleUnblock(member.userId, member.name)} class="items-center justify-center rounded-full" style={{ width: 18, height: 18, backgroundColor: "rgba(0,0,0,0.18)" }}>
                          <Text style={{ fontSize: 10, lineHeight: 12, color: readableInk(accent) }}>✕</Text>
                        </Button>
                      </View>
                    );
                  })}
                </View>
              </If>
              <If when={blockedMembers().length === 0}>
                <View class="rounded-xl" style={{ marginTop: 14, padding: 14, backgroundColor: SOFT_BG }}>
                  <Text style={{ fontSize: 12, color: MUTED }}>尚未屏蔽任何成员，点击「屏蔽成员」前往成员页操作</Text>
                </View>
              </If>
            </View>
          </View>

          {/* ===== 应用 ===== */}
          <View class="gap-3.5" testID="settings-group-app" onLayout={recordGroupTop("app")}>
            <GroupHeader title="应用" />

            <View class="rounded-2xl" style={CARD_STYLE}>
              <View class="flex-row items-center flex-wrap gap-3.5">
                <IconTile icon={UI_ICONS.refresh} color="#c07ad6" />
                <View class="gap-0.5" style={{ flex: 1, minWidth: 180 }}>
                  <View class="flex-row items-center gap-1.5">
                    <Text style={{ fontSize: 14, fontWeight: 600, color: INK }}>版本</Text>
                    <View class="rounded-full" style={{ marginLeft: 4, paddingLeft: 7, paddingRight: 7, paddingTop: 1, paddingBottom: 1, backgroundColor: "#f0eef7" }}>
                      <Text style={{ fontSize: 11, fontWeight: 500, color: MUTED }}>v0.3.0</Text>
                    </View>
                  </View>
                  <Text style={{ fontSize: 12, lineHeight: 17, color: MUTED }}>点击打开 GitHub Releases 页面，下载最新安装包覆盖安装即可</Text>
                </View>
                <Button testID="settings-open-releases" accessibilityLabel="下载更新" onPress={() => { trackEvent("update:open-releases"); void openUrl("https://github.com/mirtu-ko/Desktop48-lite/releases"); }} class={`rounded-full ${MOTION_SURFACE}`} style={PILL_PRIMARY}>
                  <Text style={{ fontSize: 12.5, fontWeight: 600, color: "#ffffff" }}>下载更新</Text>
                </Button>
              </View>
            </View>

            <View class="rounded-2xl" style={CARD_STYLE}>
              <View class="flex-row items-center flex-wrap gap-3.5">
                <IconTile icon={UI_ICONS.connection} color="#55a8c9" />
                <View class="gap-0.5" style={{ flex: 1, minWidth: 180 }}>
                  <Text style={{ fontSize: 14, fontWeight: 600, color: INK }}>网络诊断</Text>
                  <Text style={{ fontSize: 12, lineHeight: 17, color: MUTED }}>检测核心服务域名与口袋客户端身份的连通情况；接口报错（如 HTTP 403）时可能影响使用</Text>
                </View>
                <View class="flex-row items-center gap-2" style={{ marginLeft: "auto" }}>
                  <If when={diagnoseResult() !== null}>
                    <Button testID="settings-diagnose-view" accessibilityLabel="查看网络诊断结果" disabled={diagnosing()} onPress={openDiagnoseResults} class={`rounded-full ${MOTION_SURFACE}`} style={PILL_SOFT}>
                      <Text style={{ fontSize: 12.5, fontWeight: 600, color: BRAND_DEEP }}>查看结果</Text>
                    </Button>
                  </If>
                  <Button testID="settings-diagnose" accessibilityLabel="开始诊断" disabled={diagnosing()} onPress={() => { diagnoseOpen.set(true); void runDiagnose(); }} class={`rounded-full ${MOTION_SURFACE}`} style={diagnosing() ? PILL_DISABLED : PILL_PRIMARY}>
                    <Text style={{ fontSize: 12.5, fontWeight: 600, color: diagnosing() ? "#a7a1b5" : "#ffffff" }}>{diagnosing() ? "诊断中…" : "开始诊断"}</Text>
                  </Button>
                </View>
              </View>
            </View>

            <View class="rounded-2xl gap-3" style={CARD_STYLE}>
              <View class="flex-row items-center justify-between flex-wrap gap-3">
                <View class="flex-1" style={{ minWidth: 200, gap: 2 }}>
                  <Text style={{ fontSize: 14, fontWeight: 600, color: INK }}>数据目录</Text>
                  <Text style={{ fontSize: 12, lineHeight: 18, color: MUTED }}>{`健康状态：${healthLabel()}`}</Text>
                </View>
                <Button testID="settings-reload" accessibilityLabel="重新读取数据目录" onPress={() => { const next = props.store.reload(); if (next.ok) showOk("已重新读取数据目录"); else showError(next.error || "重新读取数据目录失败"); }} class={`rounded-full ${MOTION_SURFACE}`} style={PILL_PRIMARY}>
                  <Text style={{ fontSize: 12, fontWeight: 600, color: "#ffffff" }}>重新读取</Text>
                </Button>
              </View>
              <Text testID="settings-data-dir" style={{ fontSize: 11.5, lineHeight: 18, color: "#433d57" }}>{snapshot().dataDir || "（无法解析）"}</Text>
              <Text style={{ fontSize: 11, lineHeight: 18, color: FAINT }}>{takeoverSummary()}</Text>
              <If when={snapshot().legacyMigrated}>
                <Text style={{ fontSize: 11, lineHeight: 18, color: FAINT }}>本次已从旧 Electron 数据目录导入数据库与设备 ID。</Text>
              </If>
              <If when={snapshot().healthMessage !== ""}>
                <View class="rounded-xl" style={{ padding: 12, backgroundColor: snapshot().health === "readonly" ? DANGER_BG : WARN_BG, borderWidth: 1, borderColor: snapshot().health === "readonly" ? DANGER_LINE : WARN_LINE }}>
                  <Text style={{ fontSize: 11.5, lineHeight: 18, fontWeight: 600, color: snapshot().health === "readonly" ? DANGER : "#82570f" }}>{snapshot().healthMessage}</Text>
                </View>
              </If>
              <View class="flex-row items-center justify-between flex-wrap gap-3">
                <Text style={{ fontSize: 11, lineHeight: 18, color: FAINT }}>{`成员档案 ${snapshot().memberCount} · 关注 ${snapshot().followedResolved}/${snapshot().followedCount} · 已有配置 ${snapshot().settings.length}`}</Text>
                <Button testID="settings-reveal-data-dir" accessibilityLabel="在文件管理器中显示数据目录" onPress={() => { void revealDataDir(); }} class={`rounded-full ${MOTION_SURFACE}`} style={PILL_SOFT}>
                  <Text style={{ fontSize: 12, fontWeight: 600, color: BRAND_DEEP }}>在文件管理器中显示</Text>
                </Button>
              </View>
            </View>

            <View class="rounded-2xl gap-3" style={CARD_STYLE}>
              <View class="gap-0.5">
                <Text style={{ fontSize: 14, fontWeight: 600, color: INK }}>还原点备份</Text>
                <Text style={{ fontSize: 11.5, lineHeight: 18, color: MUTED }}>位于数据目录 backups/；首次接管与恢复前自动生成，接管备份保留最近 3 份。</Text>
              </View>
              <If when={snapshot().backups.length === 0}>
                <View class="rounded-xl" style={{ padding: 14, backgroundColor: SOFT_BG }}>
                  <Text style={{ fontSize: 12, color: MUTED }}>还没有可用的还原点备份。</Text>
                </View>
              </If>
              {snapshot().backups.map((backup) => (
                <View testID={`settings-backup-${backup.name}`} class="rounded-xl gap-2" style={{ padding: 14, backgroundColor: SOFT_BG, borderWidth: 1, borderColor: LINE }}>
                  <View class="flex-row items-center gap-3">
                    <View class="flex-1 min-w-0 gap-0.5">
                      <Text style={{ fontSize: 12, fontWeight: 600, color: INK, numberOfLines: 1 }}>{backup.name}</Text>
                      <Text style={{ fontSize: 10, color: FAINT, numberOfLines: 1 }}>{backup.path}</Text>
                    </View>
                    <Button testID={`settings-restore-${backup.name}`} accessibilityLabel={`恢复备份 ${backup.name}`} onPress={() => { void restoreFromBackup(backup.name); }} class={`rounded-full ${MOTION_SURFACE}`} style={PILL_SOFT}>
                      <Text style={{ fontSize: 11, fontWeight: 600, color: BRAND_DEEP }}>恢复此备份</Text>
                    </Button>
                  </View>
                </View>
              ))}
              <Text style={{ fontSize: 11, lineHeight: 17, color: FAINT }}>恢复只覆盖 database.json / user-flags.json 及对应 .bak，不改设备 ID 与账号会话；恢复前当前数据自动另存为 pre-restore 备份。</Text>
            </View>
          </View>

          {/* ===== 关于 ===== */}
          <View class="gap-3.5" testID="settings-group-about" onLayout={recordGroupTop("about")}>
            <GroupHeader title="关于" />
            <View class="rounded-2xl gap-3" style={CARD_STYLE}>
              <Button testID="settings-about-toggle" accessibilityLabel="关于本应用" onPress={() => aboutOpen.set(!aboutOpen())} class="flex-row items-center gap-3.5" style={{ padding: 0 }}>
                <IconTile icon={UI_ICONS.document} color={FAINT} />
                <View class="flex-1 gap-0.5">
                  <Text style={{ fontSize: 14, fontWeight: 600, color: INK }}>关于本应用</Text>
                  <Text style={{ fontSize: 12, lineHeight: 17, color: MUTED }}>主站与源码、相关链接、版权声明与致谢</Text>
                </View>
                <Text style={{ fontSize: 12, color: FAINT, transform: [{ rotate: aboutOpen() ? "180deg" : "0deg" }] }}>▾</Text>
              </Button>
              <If when={aboutOpen()}>
                <View class="gap-3.5" style={{ marginTop: 14, paddingTop: 14, borderTopWidth: 1, borderTopColor: LINE, borderStyle: "dashed" }}>
                  <View class="gap-2.5">
                    <View class="flex-row items-center gap-2.5">
                      <Text style={{ fontSize: 12, fontWeight: 500, color: MUTED }}>相关链接</Text>
                      <View class="flex-1" style={{ height: 1, backgroundColor: LINE }} />
                    </View>
                    <View class="flex-row flex-wrap gap-3">
                      {friendLinks.map((link) => (
                        <Button accessibilityLabel={`settings-link-${link.name}`} onPress={() => { void openUrl(link.url); }} class="flex-row items-center gap-2.5 rounded-xl" hoverStyle={{ transform: "translateY(-2px)", borderColor: "rgba(116,103,199,0.45)" }} style={{ width: 200, paddingLeft: 12, paddingRight: 12, paddingTop: 10, paddingBottom: 10, backgroundColor: "#fbfaff", borderWidth: 1, borderColor: LINE }}>
                          <View class="items-center justify-center rounded-lg" style={{ width: 38, height: 38, backgroundColor: link.color }}>
                            <Text style={{ fontSize: 11, fontWeight: 600, color: readableInk(link.color) }}>{link.abbr}</Text>
                          </View>
                          <View class="flex-1 min-w-0 gap-0.5">
                            <Text style={{ fontSize: 13, fontWeight: 600, color: INK }}>{link.name}</Text>
                            <Text style={{ fontSize: 11, color: FAINT, flexShrink: 1, numberOfLines: 1 }}>{linkHost(link.url)}</Text>
                          </View>
                        </Button>
                      ))}
                    </View>
                  </View>

                  <View class="flex-row flex-wrap gap-3">
                    <View class="flex-1 gap-2 rounded-xl" style={{ minWidth: 300, padding: 14, backgroundColor: "rgba(116,103,199,0.04)", borderWidth: 1, borderColor: LINE }}>
                      <View class="flex-row items-center gap-2">
                        <View style={{ width: 3, height: 12, borderRadius: 999, backgroundImage: "linear-gradient(135deg, #8a7ed6, #7467c7)" }} />
                        <Text style={{ fontSize: 13, fontWeight: 600, color: INK }}>版权声明</Text>
                      </View>
                      <Text style={{ fontSize: 12, lineHeight: 21.6, color: MUTED }}>所有数据来源于SNH48 官方网站、口袋48 APP 等互联网公开数据，本应用不拥有任何资源的版权。</Text>
                      <Text style={{ fontSize: 12, lineHeight: 21.6, color: MUTED }}>包括且不限于商标、肖像权、音视频版权，均归 SNH48 Group 及其运营方（上海丝芭文化传媒集团有限公司）和其他相关权利人所有。</Text>
                    </View>
                    <View class="flex-1 gap-2 rounded-xl" style={{ minWidth: 300, padding: 14, backgroundColor: "rgba(116,103,199,0.04)", borderWidth: 1, borderColor: LINE }}>
                      <View class="flex-row items-center gap-2">
                        <View style={{ width: 3, height: 12, borderRadius: 999, backgroundImage: "linear-gradient(135deg, #8a7ed6, #7467c7)" }} />
                        <Text style={{ fontSize: 13, fontWeight: 600, color: INK }}>免责声明</Text>
                      </View>
                      <Text style={{ fontSize: 12, lineHeight: 21.6, color: MUTED }}>本应用不对任何音视频资源的版权合法性承担责任。用户在使用本应用时，应当遵守相关法律法规，不得用于商业用途。</Text>
                      <Text style={{ fontSize: 12, lineHeight: 21.6, color: MUTED }}>任何因使用本应用而产生的版权纠纷或法律责任，均由用户自行承担。本应用不承担任何责任。</Text>
                    </View>
                  </View>

                  <View class="gap-2.5">
                    <View class="flex-row items-center gap-2.5">
                      <Text style={{ fontSize: 12, fontWeight: 500, color: MUTED }}>参考项目致谢</Text>
                      <View class="flex-1" style={{ height: 1, backgroundColor: LINE }} />
                    </View>
                    <View class="flex-row flex-wrap gap-2.5">
                      {referenceProjects.map((project) => (
                        <Button accessibilityLabel={`settings-credit-${project.name}`} onPress={() => { void openUrl(project.url); }} class="gap-0.5 rounded-xl" hoverStyle={{ transform: "translateY(-2px)", borderColor: "rgba(116,103,199,0.45)" }} style={{ width: 190, paddingLeft: 12, paddingRight: 12, paddingTop: 10, paddingBottom: 10, backgroundColor: "#fbfaff", borderWidth: 1, borderColor: LINE }}>
                          <Text style={{ fontSize: 13, fontWeight: 600, color: INK }}>{project.name}</Text>
                          <Text style={{ fontSize: 11, color: FAINT, numberOfLines: 1 }}>{project.role}</Text>
                        </Button>
                      ))}
                    </View>
                  </View>
                </View>
              </If>
            </View>
          </View>

          {/* ===== 开发（仅调试构建） ===== */}
          <If when={isDebug()}>
            <View class="gap-3.5" testID="settings-group-dev" onLayout={recordGroupTop("dev")}>
              <GroupHeader title="开发" />

              <View class="rounded-2xl" style={CARD_STYLE}>
                <View class="flex-row items-center flex-wrap gap-3.5">
                  <IconTile icon={UI_ICONS.tools} color="#b7791f" />
                  <View class="gap-0.5" style={{ flex: 1, minWidth: 180 }}>
                    <Text style={{ fontSize: 14, fontWeight: 600, color: INK }}>复制调试 Token</Text>
                    <Text style={{ fontSize: 12, lineHeight: 17, color: MUTED }}>
                      {account().loggedIn
                        ? `复制当前口袋48账号 Token 到剪贴板（快捷键 ${devShortcutLabel}）`
                        : `登录口袋48账号后可复制 Token（快捷键 ${devShortcutLabel}）`}
                    </Text>
                  </View>
                  <Button
                    testID="settings-dev-copy-token"
                    accessibilityLabel="复制调试 Token"
                    disabled={!account().loggedIn}
                    onPress={handleDevCopyToken}
                    class={`rounded-full ${MOTION_SURFACE}`}
                    style={account().loggedIn ? PILL_SOFT : PILL_DISABLED}
                  >
                    <Text style={{ fontSize: 12.5, fontWeight: 600, color: account().loggedIn ? BRAND_DEEP : "#a7a1b5" }}>复制调试 Token</Text>
                  </Button>
                </View>
              </View>

              <View class="rounded-2xl gap-3" style={CARD_STYLE}>
                <View class="flex-row items-center flex-wrap gap-3.5">
                  <IconTile icon={UI_ICONS.chatLine} color="#2b7fff" />
                  <View class="gap-0.5" style={{ flex: 1, minWidth: 180 }}>
                    <Text style={{ fontSize: 14, fontWeight: 600, color: INK }}>模拟口袋聊天室推送</Text>
                    <Text style={{ fontSize: 12, lineHeight: 17, color: MUTED }}>伪造原始报文，走真实弹幕归一、进场横幅与礼物特效链路；不会向服务端发送</Text>
                  </View>
                  <Button testID="settings-dev-refresh-chatrooms" accessibilityLabel="刷新会话" onPress={refreshDevSessions} class={`rounded-full ${MOTION_SURFACE}`} style={PILL_SOFT}>
                    <Text style={{ fontSize: 12.5, fontWeight: 600, color: BRAND_DEEP }}>刷新会话</Text>
                  </Button>
                </View>

                <View class="gap-2">
                  <Text style={{ fontSize: 11.5, fontWeight: 600, color: MUTED }}>目标会话</Text>
                  <If when={devSessions().length === 0}>
                    <Text style={{ fontSize: 12, color: FAINT }}>当前没有已连接的直播聊天室，请先打开一场口袋直播再点「刷新会话」</Text>
                  </If>
                  <If when={devSessions().length > 0}>
                    <View class="flex-row flex-wrap gap-1.5">
                      {devSessions().map((session) => {
                        const selected = (devSelectedChatroomId() || devSessions()[0]?.chatroomId) === session.chatroomId;
                        return (
                          <RadioPill
                            label={`${session.chatroomId} · live ${session.liveId} · ${session.status}`}
                            selected={selected}
                            onPress={() => devSelectedChatroomId.set(session.chatroomId)}
                          />
                        );
                      })}
                    </View>
                  </If>
                </View>

                <View class="gap-2">
                  <Text style={{ fontSize: 11.5, fontWeight: 600, color: MUTED }}>报文模板</Text>
                  <View class="flex-row flex-wrap gap-1.5">
                    {DEV_CHATROOM_PRESETS.map((preset) => (
                      <RadioPill
                        testID={`settings-dev-preset-${preset.key}`}
                        label={preset.label}
                        selected={devPresetKey() === preset.key}
                        onPress={() => selectDevPreset(preset.key)}
                      />
                    ))}
                  </View>
                </View>

                <View class="rounded-xl overflow-hidden" style={{ minHeight: 128, backgroundColor: SOFT_BG, borderWidth: 1, borderColor: "#e3dff0" }}>
                  <Input
                    testID="settings-dev-raw-json"
                    accessibilityLabel="模拟聊天室报文 JSON"
                    multiline
                    value={devRawJson()}
                    onChange={(event) => devRawJson.set(event.value)}
                    style={{ flex: 1, minHeight: 124, padding: 10, fontSize: 11.5, color: INK }}
                  />
                </View>

                <View class="flex-row items-center flex-wrap gap-2.5">
                  <Button
                    testID="settings-dev-inject-raw"
                    accessibilityLabel="注入报文"
                    disabled={devSessions().length === 0}
                    onPress={handleDevInjectRaw}
                    class={`rounded-full ${MOTION_SURFACE}`}
                    style={devSessions().length > 0 ? PILL_PRIMARY : PILL_DISABLED}
                  >
                    <Text style={{ fontSize: 12.5, fontWeight: 600, color: devSessions().length > 0 ? "#ffffff" : "#a7a1b5" }}>注入报文</Text>
                  </Button>
                  <If when={devInjectNotice() !== null}>
                    <Text style={{ fontSize: 12, color: devInjectNotice()!.ok ? OK : WARN }}>{devInjectNotice()!.message}</Text>
                  </If>
                </View>
              </View>

              <View class="rounded-2xl gap-3" style={CARD_STYLE}>
                <View class="flex-row items-center flex-wrap gap-3.5">
                  <IconTile icon={UI_ICONS.eye} color="#0ea5a4" />
                  <View class="gap-0.5" style={{ flex: 1, minWidth: 180 }}>
                    <Text style={{ fontSize: 14, fontWeight: 600, color: INK }}>开发调试开关</Text>
                    <Text style={{ fontSize: 12, lineHeight: 17, color: MUTED }}>小房间只读预览、13/7 聊天室报文抓包与帧率面板</Text>
                  </View>
                </View>

                <View class="gap-2.5" style={{ paddingTop: 4, borderTopWidth: 1, borderTopColor: LINE, borderStyle: "dashed" }}>
                  <View class="flex-row items-center justify-between gap-3">
                    <View class="gap-0.5" style={{ flex: 1, minWidth: 0 }}>
                      <Text style={{ fontSize: 13, fontWeight: 600, color: INK }}>小房间只读预览</Text>
                      <Text style={{ fontSize: 11.5, lineHeight: 16, color: MUTED }}>门禁未通过时展示 QChat 24/16 历史消息，不解除门禁、不接收实时推送，禁止发言 / 送礼</Text>
                    </View>
                    <View class="flex-row items-center gap-2">
                      {[{ value: "0", label: "关闭" }, { value: "1", label: "开启" }].map((option) => (
                        <RadioPill testID={`settings-smallRoomPreview-${option.value}`} label={option.label} selected={(valueOf("smallRoomQChatPreview") || "0") === option.value} onPress={() => saveConfigChoice("smallRoomQChatPreview", option.value, option.label)} />
                      ))}
                    </View>
                  </View>

                  <View class="flex-row items-center justify-between gap-3" style={{ paddingTop: 8, borderTopWidth: 1, borderTopColor: LINE }}>
                    <View class="gap-0.5" style={{ flex: 1, minWidth: 0 }}>
                      <Text style={{ fontSize: 13, fontWeight: 600, color: INK }}>口袋聊天原始报文抓包</Text>
                      <Text style={{ fontSize: 11.5, lineHeight: 16, color: MUTED }}>收到的每条 13/7 帧追加写入临时目录 ndjson，用于核对特殊弹幕扩展字段</Text>
                      <If when={devCaptureState().file !== ""}>
                        <View class="flex-row items-center gap-2" style={{ marginTop: 4 }}>
                          <Text style={{ fontSize: 11, color: FAINT, flexShrink: 1, numberOfLines: 1 }}>{devCaptureState().file}</Text>
                          <Button testID="settings-dev-copy-capture-path" accessibilityLabel="复制抓包路径" onPress={() => { void copyDevCapturePath(); }} class="rounded-md" style={{ paddingLeft: 8, paddingRight: 8, paddingTop: 3, paddingBottom: 3, backgroundColor: SOFT_BG }}>
                            <Text style={{ fontSize: 11, fontWeight: 600, color: BRAND_DEEP }}>复制路径</Text>
                          </Button>
                        </View>
                      </If>
                    </View>
                    <ToggleSwitch
                      testID="settings-dev-danmaku-capture"
                      accessibilityLabel="口袋聊天原始报文抓包"
                      checked={devCaptureState().enabled}
                      onPress={handleToggleDevCapture}
                    />
                  </View>

                  <View class="flex-row items-center justify-between gap-3" style={{ paddingTop: 8, borderTopWidth: 1, borderTopColor: LINE }}>
                    <View class="gap-0.5" style={{ flex: 1, minWidth: 0 }}>
                      <Text style={{ fontSize: 13, fontWeight: 600, color: INK }}>性能与帧率监控</Text>
                      <Text style={{ fontSize: 11.5, lineHeight: 16, color: MUTED }}>开启 NSH 原生 FPS / 掉帧 / 内存监控面板</Text>
                    </View>
                    <ToggleSwitch
                      testID="settings-dev-fps"
                      accessibilityLabel="性能与帧率监控"
                      checked={fpsEnabled()}
                      onPress={() => setFpsEnabled(!fpsEnabled())}
                    />
                  </View>
                </View>
              </View>
            </View>
          </If>
        </View>
      </View>
      </Scroll>

      {/* ===== 管理消息通知弹窗 ===== */}
      <Dialog
        open={alertsDialogOpen()}
        animation="fade"
        accessibilityLabel="管理消息通知"
        onCancel={() => { if (alertsSavingIds().size === 0) alertsDialogOpen.set(false); }}
        onOpenChange={(event) => { if (!event.open && alertsSavingIds().size === 0) alertsDialogOpen.set(false); }}
        style={OVERLAY_DIALOG_STYLE}
        backdropStyle={MODAL_BACKDROP}
      >
        <View class="rounded-2xl gap-3" style={{ ...MODAL_PANEL_STYLE, width: Math.min(480, windowSize().width - 24), maxHeight: Math.min(540, windowSize().height - 48) }}>
          <View class="flex-row items-center gap-3">
            <IconTile icon={UI_ICONS.bell} color="#06b6d4" />
            <View class="flex-1 gap-0">
              <Text style={{ fontSize: 15, fontWeight: 600, color: INK }}>管理消息通知</Text>
              <Text style={{ fontSize: 11.5, color: FAINT }}>大房间 / 小房间房主发言与个人开播桌面通知</Text>
            </View>
            <Button testID="room-alerts-close" accessibilityLabel="关闭" disabled={alertsSavingIds().size > 0} onPress={() => alertsDialogOpen.set(false)} class="items-center justify-center rounded-full" style={{ width: 28, height: 28, backgroundColor: "#f3f1fa" }}>
              <Text style={{ fontSize: 13, color: MUTED }}>✕</Text>
            </Button>
          </View>

          <If when={alertsMembers().length === 0}>
            <View class="rounded-xl items-center" style={{ padding: 22, backgroundColor: SOFT_BG }}>
              <Text style={{ fontSize: 12.5, color: MUTED }}>暂无通知，去成员房间点击「通知」即可开启</Text>
            </View>
          </If>

          <If when={alertsMembers().length > 0}>
            <View class="rounded-xl overflow-hidden" style={{ borderWidth: 1, borderColor: LINE }}>
              <View class="flex-row items-center" style={{ height: 34, paddingLeft: 12, paddingRight: 8, backgroundColor: SOFT_BG, borderBottomWidth: 1, borderBottomColor: LINE }}>
                <Text style={{ flex: 1.4, fontSize: 12, fontWeight: 600, color: MUTED }}>成员</Text>
                {ALERT_COLUMNS.map((column) => (
                  <Text style={{ flex: 1, fontSize: 12, fontWeight: 600, color: MUTED, textAlign: "center" }}>{column.label}</Text>
                ))}
              </View>
              <Scroll style={{ maxHeight: 360 }}>
                {alertsMembers().map((member, idx) => {
                  const prefs = roomAlertsMap()[member.userId] ?? { room: false, live: false };
                  const busy = alertsSavingIds().has(member.userId);
                  return (
                    <View
                      class="flex-row items-center"
                      style={{
                        height: 42,
                        paddingLeft: 12,
                        paddingRight: 8,
                        borderBottomWidth: idx === alertsMembers().length - 1 ? 0 : 1,
                        borderBottomColor: LINE,
                      }}
                    >
                      <Text style={{ flex: 1.4, fontSize: 13, fontWeight: 500, color: INK, numberOfLines: 1 }}>{member.name}</Text>
                      {ALERT_COLUMNS.map((column) => {
                        const checked = Boolean(prefs[column.key]);
                        const locked = column.key === "small" && isAlertSmallLocked(member);
                        return (
                          <View class="items-center justify-center" style={{ flex: 1 }}>
                            <Button
                              testID={`room-alert-${member.userId}-${column.key}`}
                              accessibilityLabel={`${member.name} · ${column.label}`}
                              disabled={busy}
                              onPress={() => { void toggleMemberAlert(member, column.key); }}
                              class="items-center justify-center rounded-md"
                              style={{
                                width: 20,
                                height: 20,
                                borderWidth: 1.5,
                                borderColor: locked ? "#ddd9ea" : checked ? BRAND : "#c3bdd6",
                                backgroundColor: locked ? "#f5f3fa" : checked ? BRAND : "#ffffff",
                                opacity: busy ? 0.5 : locked ? 0.6 : 1,
                              }}
                            >
                              <If when={checked}>
                                <Image src={UI_ICONS.check} style={{ width: 12, height: 12, tintColor: "#ffffff" }} />
                              </If>
                            </Button>
                          </View>
                        );
                      })}
                    </View>
                  );
                })}
              </Scroll>
            </View>
          </If>
        </View>
      </Dialog>

      {/* ===== 多账号切换弹窗 ===== */}
      <Dialog open={accountsOpen()} animation="fade" accessibilityLabel="切换口袋账号" onCancel={closeAccountsDialog} onOpenChange={(event) => { if (!event.open) closeAccountsDialog(); }} style={OVERLAY_DIALOG_STYLE} backdropStyle={MODAL_BACKDROP}>
        <View class="rounded-2xl gap-3" style={{ ...MODAL_PANEL_STYLE, width: Math.min(460, windowSize().width - 24) }}>
          <View class="flex-row items-center gap-3">
            <IconTile icon={UI_ICONS.switch} color={BRAND} />
            <View class="flex-1 gap-0">
              <Text style={{ fontSize: 15, fontWeight: 600, color: INK }}>切换口袋账号</Text>
              <Text style={{ fontSize: 11.5, color: FAINT }}>{`${accounts().length} 个已保存`}</Text>
            </View>
            <Button testID="accounts-close" accessibilityLabel="关闭" disabled={accountBusy()} onPress={closeAccountsDialog} class="items-center justify-center rounded-full" style={{ width: 28, height: 28, backgroundColor: "#f3f1fa" }}>
              <Text style={{ fontSize: 13, color: MUTED }}>✕</Text>
            </Button>
          </View>

          <If when={accountsLoading()}>
            <View class="items-center gap-2" style={{ paddingTop: 16, paddingBottom: 16 }}>
              <Spinner size={20} />
              <Text style={{ fontSize: 12.5, color: MUTED }}>正在读取账号…</Text>
            </View>
          </If>
          <If when={!accountsLoading() && accountsError() !== ""}>
            <View class="rounded-xl flex-row items-center justify-between gap-3" style={{ padding: 12, backgroundColor: DANGER_BG }}>
              <Text style={{ fontSize: 12, color: DANGER, flex: 1 }}>{accountsError()}</Text>
              <Button onPress={reloadAccounts} class="rounded-full" style={{ paddingLeft: 10, paddingRight: 10, paddingTop: 5, paddingBottom: 5, backgroundColor: "#ffffff" }}>
                <Text style={{ fontSize: 12, fontWeight: 600, color: BRAND_DEEP }}>重试</Text>
              </Button>
            </View>
          </If>
          <If when={!accountsLoading() && accountsError() === ""}>
            <View class="gap-1 rounded-xl" style={{ padding: 4, borderWidth: 1, borderColor: LINE }}>
              <View class="rounded-xl" style={{ padding: 10, backgroundColor: !account().loggedIn ? "rgba(116,103,199,0.07)" : "transparent", borderBottomWidth: 1, borderBottomColor: LINE }}>
                <View class="flex-row items-center gap-2">
                  <IconTile icon={UI_ICONS.user} color="#8e87a3" size={34} />
                  <View class="flex-1 min-w-0 gap-0">
                    <Text style={{ fontSize: 13, fontWeight: 600, color: INK }}>游客模式</Text>
                    <Text style={{ fontSize: 11, color: FAINT }}>不登录账号，仅浏览公开内容</Text>
                  </View>
                  <If when={!account().loggedIn}>
                    <Text style={{ fontSize: 12, fontWeight: 600, color: BRAND }}>当前✓</Text>
                  </If>
                  <If when={account().loggedIn}>
                    <Button testID="settings-switch-guest" accessibilityLabel="切换到游客模式" disabled={accountBusy()} onPress={() => { void enterGuest(); }} class="rounded-lg" style={{ paddingLeft: 8, paddingRight: 8, paddingTop: 6, paddingBottom: 6, backgroundColor: "#f6f4fc" }}>
                      <Text style={{ fontSize: 12, fontWeight: 600, color: accountBusy() ? "#a7a1b5" : BRAND_DEEP }}>{switchingToGuest() ? "正在切换…" : "切换"}</Text>
                    </Button>
                  </If>
                </View>
              </View>

              {accounts().map((entry) => (
                <View class="rounded-xl" style={{ padding: 10, backgroundColor: entry.active ? "rgba(116,103,199,0.07)" : "transparent", borderBottomWidth: 1, borderBottomColor: LINE }}>
                  <View class="flex-row items-center gap-2">
                    <If when={entry.avatar !== ""}>
                      <Image src={sourceUrl(entry.avatar)} style={{ width: 34, height: 34, borderRadius: 999, backgroundColor: "#ece9f6" }} />
                    </If>
                    <If when={entry.avatar === ""}>
                      <View class="items-center justify-center rounded-full" style={{ width: 34, height: 34, backgroundColor: "#ece9f6" }}>
                        <Image src={UI_ICONS.user} style={{ width: 16, height: 16, tintColor: "#8e87a3" }} />
                      </View>
                    </If>
                    <View class="flex-1 min-w-0 gap-0">
                      <Text style={{ fontSize: 13, fontWeight: 600, color: INK, numberOfLines: 1 }}>{entry.nickname || `口袋用户 ${entry.userId}`}</Text>
                      <Text style={{ fontSize: 11, color: FAINT, numberOfLines: 1 }}>{entry.mobileMasked || `UID ${entry.userId}`}</Text>
                    </View>
                    <If when={entry.active}>
                      <Text style={{ fontSize: 12, fontWeight: 600, color: BRAND }}>当前✓</Text>
                    </If>
                    <If when={!entry.active && entry.expired}>
                      <Button testID={`settings-account-relogin-${entry.id}`} accessibilityLabel={`重新登录 ${entry.nickname}`} disabled={accountBusy()} onPress={() => { accountsOpen.set(false); openLoginDialog(); }} class="rounded-lg" style={{ paddingLeft: 8, paddingRight: 8, paddingTop: 6, paddingBottom: 6, backgroundColor: WARN_BG }}>
                        <Text style={{ fontSize: 12, fontWeight: 600, color: WARN }}>重新登录</Text>
                      </Button>
                    </If>
                    <If when={!entry.active && !entry.expired}>
                      <Button testID={`settings-account-switch-${entry.id}`} accessibilityLabel={`切换到 ${entry.nickname || entry.userId}`} disabled={accountBusy()} onPress={() => { void switchAccount(entry); }} class="rounded-lg" style={{ paddingLeft: 8, paddingRight: 8, paddingTop: 6, paddingBottom: 6, backgroundColor: "#f6f4fc" }}>
                        <Text style={{ fontSize: 12, fontWeight: 600, color: accountBusy() ? "#a7a1b5" : BRAND_DEEP }}>{switchingAccountId() === entry.id ? "正在切换…" : "切换"}</Text>
                      </Button>
                    </If>
                    <Button testID={`settings-account-remove-${entry.id}`} accessibilityLabel={entry.active ? `退出 ${entry.nickname || entry.userId}` : `移除 ${entry.nickname || entry.userId}`} disabled={accountBusy()} onPress={() => { void removeAccount(entry); }} class="rounded-lg" style={{ paddingLeft: 6, paddingRight: 6, paddingTop: 6, paddingBottom: 6, backgroundColor: "transparent" }}>
                      <Text style={{ fontSize: 12, color: removingAccountId() === entry.id ? "#a7a1b5" : entry.active ? DANGER : FAINT }}>{removingAccountId() === entry.id ? "处理中…" : entry.active ? "退出" : "移除"}</Text>
                    </Button>
                  </View>

                  <If when={entry.active && account().loggedIn && (linkedLoading() || linkedError() !== "" || (linked()?.accounts.length ?? 0) > 1)}>
                    <View class="gap-1.5" style={{ marginLeft: 16, marginRight: 4, marginTop: 8, paddingLeft: 10, borderLeftWidth: 2, borderLeftColor: "rgba(116,103,199,0.22)" }}>
                      <If when={linkedLoading()}>
                        <Text style={{ fontSize: 11.5, color: MUTED }}>正在读取同账号大/小号…</Text>
                      </If>
                      <If when={!linkedLoading() && linkedError() !== ""}>
                        <View class="flex-row items-center justify-between gap-2">
                          <Text style={{ fontSize: 11.5, color: DANGER, flex: 1 }}>{linkedError()}</Text>
                          <Button onPress={() => { void loadLinked(); }} class="rounded-md" style={{ paddingLeft: 8, paddingRight: 8, paddingTop: 4, paddingBottom: 4, backgroundColor: "#f3f1fa" }}>
                            <Text style={{ fontSize: 11, fontWeight: 600, color: BRAND_DEEP }}>重试</Text>
                          </Button>
                        </View>
                      </If>
                      <If when={!linkedLoading() && linkedError() === "" && linked() !== null && linked()!.accounts.length > 1}>
                        <View class="flex-row flex-wrap gap-1.5">
                          {linked()!.accounts.map((linkedAccount) => {
                            const isCurrent = linkedAccount.userId === linked()!.activeUserId || linkedAccount.userId === account().userId;
                            return (
                              <View class="flex-row items-center gap-1.5 rounded-lg" style={{ padding: 6, backgroundColor: isCurrent ? "rgba(116,103,199,0.07)" : "#ffffff", borderWidth: 1, borderColor: isCurrent ? "rgba(116,103,199,0.28)" : LINE }}>
                                <If when={linkedAccount.avatar !== ""}>
                                  <Image src={sourceUrl(linkedAccount.avatar)} style={{ width: 22, height: 22, borderRadius: 999, backgroundColor: "#ece9f6" }} />
                                </If>
                                <View class="gap-0" style={{ maxWidth: 110 }}>
                                  <Text style={{ fontSize: 12, fontWeight: 600, color: INK, numberOfLines: 1 }}>{linkedAccount.nickname || `用户 ${linkedAccount.userId}`}</Text>
                                  <Text style={{ fontSize: 10, color: FAINT }}>{linkedAccount.isPrimary ? "主号" : "小号"}</Text>
                                </View>
                                <If when={isCurrent}>
                                  <Text style={{ fontSize: 12, fontWeight: 600, color: BRAND }}>✓</Text>
                                </If>
                                <If when={!isCurrent}>
                                  <Button testID={`settings-linked-switch-${linkedAccount.userId}`} accessibilityLabel={`切换到 ${linkedAccount.nickname || linkedAccount.userId}`} disabled={accountBusy()} onPress={() => { void switchLinkedAccount(linkedAccount); }} class="rounded-md" style={{ paddingLeft: 6, paddingRight: 6, paddingTop: 3, paddingBottom: 3, backgroundColor: "#f6f4fc" }}>
                                    <Text style={{ fontSize: 11, fontWeight: 600, color: accountBusy() ? "#a7a1b5" : BRAND_DEEP }}>{switchingLinkedId() === linkedAccount.userId ? "…" : "切换"}</Text>
                                  </Button>
                                </If>
                              </View>
                            );
                          })}
                        </View>
                      </If>
                    </View>
                  </If>
                </View>
              ))}

              <If when={accounts().length === 0}>
                <Text style={{ paddingLeft: 12, paddingRight: 12, paddingTop: 6, paddingBottom: 6, fontSize: 11.5, lineHeight: 19, color: MUTED }}>还没有保存的账号，登录后会出现在这里。</Text>
              </If>
            </View>
          </If>

          <View class="flex-row justify-end gap-2">
            <Button testID="accounts-add" accessibilityLabel="添加账号" disabled={accountBusy()} onPress={() => { accountsOpen.set(false); openLoginDialog(); }} class={`rounded-full ${MOTION_SURFACE}`} style={accountBusy() ? PILL_DISABLED : PILL_PRIMARY}>
              <Text style={{ fontSize: 12.5, fontWeight: 600, color: accountBusy() ? "#a7a1b5" : "#ffffff" }}>添加账号</Text>
            </Button>
          </View>
        </View>
      </Dialog>

      {/* ===== 登录弹窗 ===== */}
      <Dialog open={loginOpen()} animation="fade" accessibilityLabel="登录口袋48账号" onCancel={closeLoginDialog} onOpenChange={(event) => { if (!event.open) closeLoginDialog(); }} style={OVERLAY_DIALOG_STYLE} backdropStyle={MODAL_BACKDROP}>
        <View class="rounded-2xl gap-3" style={{ ...MODAL_PANEL_STYLE, width: Math.min(440, windowSize().width - 24) }}>
          <View class="flex-row items-center gap-3">
            <IconTile icon={UI_ICONS.lock} color={BRAND} onPress={handlePasswordTabTap} label="登录" testID="login-head-lock" />
            <View class="flex-1 gap-0">
              <Text style={{ fontSize: 15, fontWeight: 600, color: INK }}>登录口袋48账号</Text>
              <Text style={{ fontSize: 11.5, color: FAINT }}>密码、短信验证码或 Token 均可</Text>
            </View>
            <Button testID="login-close" accessibilityLabel="关闭登录弹窗" disabled={loggingIn()} onPress={closeLoginDialog} class="items-center justify-center rounded-full" style={{ width: 28, height: 28, backgroundColor: "#f3f1fa" }}>
              <Text style={{ fontSize: 13, color: MUTED }}>✕</Text>
            </Button>
          </View>

          <View class="flex-row gap-1" style={{ borderBottomWidth: 1, borderBottomColor: LINE }}>
            {([
              { id: "sms", label: "短信验证码" },
              ...(passwordTabVisible() ? [{ id: "password", label: "密码登录" }] : []),
              { id: "sigua", label: "丝瓜账号" },
              { id: "token", label: "Token 粘贴" },
            ] as { id: "sms" | "password" | "sigua" | "token"; label: string }[]).map((tab) => {
              const active = loginTab() === tab.id;
              return (
                <Button testID={`login-tab-${tab.id}`} accessibilityLabel={tab.label} onPress={() => switchLoginTab(tab.id)} class="items-center" style={{ flex: 1, paddingTop: 8, paddingBottom: 8, borderBottomWidth: 2, borderBottomColor: active ? BRAND : "transparent", backgroundColor: "transparent" }}>
                  <Text style={{ fontSize: 13, fontWeight: active ? 600 : 500, color: active ? BRAND_DEEP : MUTED }}>{tab.label}</Text>
                </Button>
              );
            })}
          </View>

          <View class="gap-2">
            <If when={loginError() !== ""}>
              <View class="rounded-xl" style={{ padding: 10, backgroundColor: DANGER_BG }}>
                <Text style={{ fontSize: 12, fontWeight: 600, color: DANGER }}>{loginError()}</Text>
              </View>
            </If>
            <If when={loginWarning() !== ""}>
              <View class="rounded-xl" style={{ padding: 10, backgroundColor: WARN_BG }}>
                <Text style={{ fontSize: 12, fontWeight: 600, color: "#82570f" }}>{loginWarning()}</Text>
              </View>
            </If>
            <If when={loginNotice() !== ""}>
              <View class="rounded-xl" style={{ padding: 10, backgroundColor: OK_BG }}>
                <Text style={{ fontSize: 12, fontWeight: 600, color: "#3f6212" }}>{loginNotice()}</Text>
              </View>
            </If>
          </View>

          <If when={loginTab() === "sms"}>
            <View class="gap-3">
              <View class="flex-row items-center gap-2">
                <Button testID="login-area" accessibilityLabel="区号" disabled={areaLocked() || loggingIn()} onPress={() => areaMenuOpen.set(!areaMenuOpen())} class="flex-row items-center justify-center gap-1 rounded-lg" style={{ width: 106, height: 36, backgroundColor: SOFT_BG, borderWidth: 1, borderColor: "#e3dff0" }}>
                  <Text style={{ fontSize: 12.5, fontWeight: 600, color: INK }}>{`+${smsArea()}`}</Text>
                  <Text style={{ fontSize: 9, color: FAINT }}>▾</Text>
                </Button>
                <View class="flex-1 min-w-0 rounded-lg overflow-hidden" style={{ height: 36, backgroundColor: SOFT_BG, borderWidth: 1, borderColor: "#e3dff0" }}>
                  <Input testID="login-mobile" accessibilityLabel="手机号" value={smsMobile()} onChange={(event) => { const digits = event.value.replace(/\D/g, ""); smsMobile.set(digits.slice(0, smsArea() === "86" ? 11 : 15)); }} placeholder={smsArea() === "86" ? "请输入 11 位手机号" : "请输入手机号"} maxLength={smsArea() === "86" ? 11 : 15} style={{ flex: 1, height: 34, paddingLeft: 12, paddingRight: 12, fontSize: 13, color: INK }} />
                </View>
              </View>
              <If when={areaMenuOpen() && !areaLocked()}>
                <View class="flex-row flex-wrap gap-1.5 rounded-xl" style={{ padding: 8, backgroundColor: SOFT_BG, borderWidth: 1, borderColor: LINE }}>
                  {AREA_OPTIONS.map((area) => (
                    <Button testID={`login-area-${area.value}`} accessibilityLabel={area.title} onPress={() => selectArea(area.value)} class="rounded-lg" style={{ paddingLeft: 9, paddingRight: 9, paddingTop: 5, paddingBottom: 5, backgroundColor: smsArea() === area.value ? "rgba(116,103,199,0.14)" : "#ffffff", borderWidth: 1, borderColor: smsArea() === area.value ? BRAND : LINE }}>
                      <Text style={{ fontSize: 11.5, fontWeight: smsArea() === area.value ? 600 : 500, color: smsArea() === area.value ? BRAND_DEEP : "#433d57" }}>{area.title}</Text>
                    </Button>
                  ))}
                </View>
              </If>

              <If when={smsCaptcha() !== null}>
                <View class="gap-2 rounded-xl" style={{ padding: 10, backgroundColor: "rgba(116,103,199,0.05)", borderWidth: 1, borderColor: LINE }}>
                  <View class="flex-row items-center gap-2">
                    <Image src={UI_ICONS.warning} style={{ width: 15, height: 15, tintColor: "#d97706" }} />
                    <Text style={{ fontSize: 12.5, fontWeight: 600, color: INK, flex: 1 }}>{smsCaptcha()!.question}</Text>
                  </View>
                  <View class="flex-row flex-wrap gap-2">
                    {smsCaptcha()!.options.map((option, index) => (
                      <RadioPill testID={`login-captcha-${index}`} label={option} selected={smsCaptchaAnswer() === option} onPress={() => smsCaptchaAnswer.set(option)} />
                    ))}
                  </View>
                </View>
              </If>

              <View class="flex-row items-center gap-2">
                <View class="flex-1 min-w-0 rounded-lg overflow-hidden" style={{ height: 36, backgroundColor: SOFT_BG, borderWidth: 1, borderColor: "#e3dff0" }}>
                  <Input testID="login-code" accessibilityLabel="验证码" value={smsCode()} onChange={(event) => smsCode.set(event.value.replace(/\D/g, "").slice(0, 8))} placeholder="短信验证码" maxLength={8} style={{ flex: 1, height: 34, paddingLeft: 12, paddingRight: 12, fontSize: 13, color: INK }} />
                </View>
                <Button testID="login-send-code" accessibilityLabel="发送验证码" disabled={!smsSendable() || countdown() > 0} onPress={() => { void sendSmsCode(); }} class={`rounded-lg ${MOTION_SURFACE}`} style={{ height: 36, minWidth: 108, paddingLeft: 12, paddingRight: 12, backgroundColor: (!smsSendable() || countdown() > 0) ? "#f3f1fa" : "#ece9f6" }}>
                  <Text style={{ fontSize: 12.5, fontWeight: 600, color: (!smsSendable() || countdown() > 0) ? "#a7a1b5" : BRAND_DEEP }}>{countdown() > 0 ? `${countdown()}s` : smsSending() ? "发送中…" : smsCaptcha() !== null ? "重新发送" : "发送验证码"}</Text>
                </Button>
              </View>

              <Button testID="login-submit-sms" accessibilityLabel="登录" disabled={loggingIn() || !isMobileValidForArea(smsMobile(), smsArea()) || smsCode().trim() === ""} onPress={() => { void submitSmsLogin(); }} class={`items-center justify-center rounded-xl ${MOTION_SURFACE}`} style={{ height: 38, backgroundColor: (loggingIn() || !isMobileValidForArea(smsMobile(), smsArea()) || smsCode().trim() === "") ? "#cfc9e6" : BRAND }}>
                <Text style={{ fontSize: 13.5, fontWeight: 600, color: "#ffffff" }}>{loggingIn() ? "登录中…" : "登录"}</Text>
              </Button>
            </View>
          </If>

          <If when={loginTab() === "password"}>
            <View class="gap-3">
              <View class="rounded-lg overflow-hidden" style={{ height: 36, backgroundColor: SOFT_BG, borderWidth: 1, borderColor: "#e3dff0" }}>
                <Input testID="login-mobile-password" accessibilityLabel="手机号" value={passwordMobile()} onChange={(event) => passwordMobile.set(event.value.replace(/\D/g, "").slice(0, 11))} placeholder="手机号（大陆 11 位）" maxLength={11} style={{ flex: 1, height: 34, paddingLeft: 12, paddingRight: 12, fontSize: 13, color: INK }} />
              </View>
              <View class="rounded-lg overflow-hidden" style={{ height: 36, backgroundColor: SOFT_BG, borderWidth: 1, borderColor: "#e3dff0" }}>
                <Input testID="login-password" accessibilityLabel="密码" masked value={passwordValue()} onChange={(event) => passwordValue.set(event.value)} placeholder="登录密码" style={{ flex: 1, height: 34, paddingLeft: 12, paddingRight: 12, fontSize: 13, color: INK }} />
              </View>
              <Button testID="login-submit-password" accessibilityLabel="登录" disabled={loggingIn()} onPress={() => { void submitPasswordLogin(); }} class={`items-center justify-center rounded-xl ${MOTION_SURFACE}`} style={{ height: 38, backgroundColor: loggingIn() ? "#cfc9e6" : BRAND }}>
                <Text style={{ fontSize: 13.5, fontWeight: 600, color: "#ffffff" }}>{loggingIn() ? "登录中…" : "登录"}</Text>
              </Button>
              <Text style={{ fontSize: 11.5, lineHeight: 17, color: FAINT }}>密码按官方客户端同款 AES 加密后提交，不会保存在本机。</Text>
            </View>
          </If>

          <If when={loginTab() === "sigua"}>
            <View class="gap-3">
              <View class="rounded-xl gap-1" style={{ paddingLeft: 14, paddingRight: 14, paddingTop: 12, paddingBottom: 12, backgroundColor: SOFT_BG, borderWidth: 1, borderColor: LINE }}>
                <Text style={{ fontSize: 14, fontWeight: 600, color: INK }}>使用 SNH48 丝瓜账号登录</Text>
                <Text style={{ fontSize: 12, lineHeight: 19, color: MUTED }}>点击下方按钮打开官方授权页，登录成功后会自动返回。账号密码只在官方页面中输入，本应用不会保存。</Text>
              </View>
              <Button
                testID="login-submit-sigua"
                accessibilityLabel="打开丝瓜登录"
                disabled={loggingIn()}
                onPress={() => { clearLoginFeedback(); siguaOpen.set(true); }}
                class={`items-center justify-center rounded-xl ${MOTION_SURFACE}`}
                style={{ height: 38, backgroundColor: loggingIn() ? "#cfc9e6" : BRAND }}
              >
                <Text style={{ fontSize: 13.5, fontWeight: 600, color: "#ffffff" }}>打开丝瓜登录</Text>
              </Button>
              <Text style={{ fontSize: 11.5, lineHeight: 17, color: FAINT }}>授权 code 一次性使用，仅用于换取口袋 token。</Text>
            </View>
          </If>

          <If when={loginTab() === "token"}>
            <View class="gap-3">
              <View class="rounded-lg overflow-hidden" style={{ minHeight: 96, backgroundColor: SOFT_BG, borderWidth: 1, borderColor: "#e3dff0" }}>
                <Input testID="login-token" accessibilityLabel="Token" multiline value={tokenValue()} onChange={(event) => tokenValue.set(event.value)} placeholder="粘贴口袋48 token（抓包或从其他工具获取）" maxLength={4096} style={{ flex: 1, minHeight: 94, paddingLeft: 12, paddingRight: 12, paddingTop: 8, paddingBottom: 8, fontSize: 12, color: INK }} />
              </View>
              <View class="rounded-lg overflow-hidden" style={{ height: 36, backgroundColor: SOFT_BG, borderWidth: 1, borderColor: "#e3dff0" }}>
                <Input testID="login-token-mobile" accessibilityLabel="手机号（选填）" value={tokenMobile()} onChange={(event) => tokenMobile.set(event.value.replace(/\D/g, "").slice(0, 15))} placeholder="手机号（选填，用于下次登录预填）" maxLength={15} style={{ flex: 1, height: 34, paddingLeft: 12, paddingRight: 12, fontSize: 13, color: INK }} />
              </View>
              <Button testID="login-submit-token" accessibilityLabel="登录" disabled={loggingIn()} onPress={() => { void submitTokenLogin(); }} class={`items-center justify-center rounded-xl ${MOTION_SURFACE}`} style={{ height: 38, backgroundColor: loggingIn() ? "#cfc9e6" : BRAND }}>
                <Text style={{ fontSize: 13.5, fontWeight: 600, color: "#ffffff" }}>{loggingIn() ? "登录中…" : "登录"}</Text>
              </Button>
            </View>
          </If>

          <View class="flex-row gap-1.5" style={{ marginTop: 2, paddingTop: 10, borderTopWidth: 1, borderTopColor: LINE, borderStyle: "dashed" }}>
            <Image src={UI_ICONS.lock} style={{ width: 12, height: 12, tintColor: FAINT, marginTop: 2 }} />
            <Text style={{ flex: 1, fontSize: 11, lineHeight: 16.5, color: FAINT }}>凭证优先保存在本机系统钥匙串，系统安全存储不可用时才以 0600 权限明文保存于数据目录，不会上传。凭证由服务端掌控有效性，失效需重新登录。</Text>
          </View>
        </View>
      </Dialog>

      {/* ===== 登录状态验证弹窗 ===== */}
      <Dialog open={verifyOpen()} animation="fade" accessibilityLabel={verifyFailed() ? "登录状态异常" : "登录状态"} onCancel={() => verifyOpen.set(false)} onOpenChange={(event) => { if (!event.open) verifyOpen.set(false); }} style={OVERLAY_DIALOG_STYLE} backdropStyle={MODAL_BACKDROP}>
        <View class="rounded-2xl gap-3" style={{ ...MODAL_PANEL_STYLE, width: Math.min(480, windowSize().width - 24) }}>
          <View class="flex-row items-center gap-3">
            <IconTile icon={verifyFailed() ? UI_ICONS.warning : UI_ICONS.user} color={verifyFailed() ? "#d97706" : BRAND} />
            <View class="flex-1 gap-0">
              <Text style={{ fontSize: 15, fontWeight: 600, color: INK }}>{verifyFailed() ? "登录状态异常" : "登录状态"}</Text>
              <Text style={{ fontSize: 11.5, color: FAINT }}>口袋48服务端校验</Text>
            </View>
            <Button testID="verify-close" accessibilityLabel="关闭" disabled={verifying()} onPress={() => verifyOpen.set(false)} class="items-center justify-center rounded-full" style={{ width: 28, height: 28, backgroundColor: "#f3f1fa" }}>
              <Text style={{ fontSize: 13, color: MUTED }}>✕</Text>
            </Button>
          </View>

          <If when={verifying()}>
            <View class="items-center gap-3" style={{ paddingTop: 20, paddingBottom: 20 }}>
              <Spinner size={28} />
              <Text style={{ fontSize: 12.5, color: MUTED }}>正在向口袋48服务端校验登录状态…</Text>
            </View>
          </If>

          <If when={!verifying()}>
            <If when={verifyFailed()}>
              <View class="gap-2 rounded-xl" style={{ padding: 14, backgroundColor: WARN_BG, borderWidth: 1, borderColor: WARN_LINE }}>
                <View class="flex-row items-center gap-2">
                  <Image src={UI_ICONS.warning} style={{ width: 18, height: 18, tintColor: "#d97706" }} />
                  <Text style={{ fontSize: 13, fontWeight: 600, color: "#82570f", flex: 1 }}>{verifyFailedMessage()}</Text>
                </View>
                <Text style={{ fontSize: 11.5, lineHeight: 18, color: "#82570f" }}>可立即重新登录；若是网络不通，恢复后重试即可。</Text>
              </View>
            </If>

            <If when={!verifyFailed() && verifyResult() !== null}>
              <View class="gap-3">
                <View class="flex-row items-center gap-3">
                  <If when={account().avatar !== ""}>
                    <Image src={sourceUrl(account().avatar)} style={{ width: 56, height: 56, borderRadius: 999, backgroundColor: "#ece9f6" }} />
                  </If>
                  <If when={account().avatar === ""}>
                    <View class="items-center justify-center rounded-full" style={{ width: 56, height: 56, backgroundImage: AVATAR_GRADIENT }}>
                      <Text style={{ fontSize: 20, fontWeight: 700, color: "#ffffff" }}>48</Text>
                    </View>
                  </If>
                  <View class="flex-1 min-w-0 gap-1">
                    <View class="flex-row items-center gap-2 flex-wrap">
                      <Text style={{ fontSize: 15, fontWeight: 600, color: INK, numberOfLines: 1 }}>{verifyResult()!.nickname || account().nickname || "口袋48用户"}</Text>
                      <If when={verifyResult()!.level !== ""}>
                        <View class="rounded-full" style={{ paddingLeft: 8, paddingRight: 8, paddingTop: 2, paddingBottom: 2, backgroundColor: "#f0eef7" }}>
                          <Text style={{ fontSize: 10.5, fontWeight: 600, color: BRAND_DEEP }}>{`Lv.${verifyResult()!.level}`}</Text>
                        </View>
                      </If>
                    </View>
                    <Text style={{ fontSize: 11.5, color: FAINT, numberOfLines: 1 }}>{`ID ${verifyResult()!.userId || account().userId || "—"}`}</Text>
                  </View>
                </View>

                <If when={verifyResult()!.signature !== ""}>
                  <Text style={{ fontSize: 12, lineHeight: 18, color: MUTED }}>{`「${verifyResult()!.signature}」`}</Text>
                </If>

                <View class="flex-row flex-wrap gap-2">
                  <View class="rounded-xl items-center" style={{ flex: 1, minWidth: 96, paddingTop: 8, paddingBottom: 8, backgroundColor: SOFT_BG, borderWidth: 1, borderColor: LINE }}>
                    <Text style={{ fontSize: 11, color: FAINT }}>鸡腿</Text>
                    <Text style={{ fontSize: 13, fontWeight: 600, color: INK }}>{verifyResult()!.moneyOk ? formatCount(verifyResult()!.moneyTotal) : "—"}</Text>
                  </View>
                  <View class="rounded-xl items-center" style={{ flex: 1, minWidth: 96, paddingTop: 8, paddingBottom: 8, backgroundColor: SOFT_BG, borderWidth: 1, borderColor: LINE }}>
                    <Text style={{ fontSize: 11, color: FAINT }}>鸡翅</Text>
                    <Text style={{ fontSize: 13, fontWeight: 600, color: INK }}>{verifyResult()!.support ? formatCount(verifyResult()!.support) : "—"}</Text>
                  </View>
                  <View class="rounded-xl items-center" style={{ flex: 1, minWidth: 96, paddingTop: 8, paddingBottom: 8, backgroundColor: SOFT_BG, borderWidth: 1, borderColor: LINE }}>
                    <Text style={{ fontSize: 11, color: FAINT }}>粉丝</Text>
                    <Text style={{ fontSize: 13, fontWeight: 600, color: INK }}>{verifyResult()!.fans ? formatCount(verifyResult()!.fans) : "—"}</Text>
                  </View>
                  <View class="rounded-xl items-center" style={{ flex: 1, minWidth: 96, paddingTop: 8, paddingBottom: 8, backgroundColor: SOFT_BG, borderWidth: 1, borderColor: LINE }}>
                    <Text style={{ fontSize: 11, color: FAINT }}>获赞</Text>
                    <Text style={{ fontSize: 13, fontWeight: 600, color: INK }}>{verifyResult()!.likes ? formatCount(verifyResult()!.likes) : "—"}</Text>
                  </View>
                </View>

                <View class="gap-2.5">
                  <View class="flex-row items-center gap-3">
                    <View class="flex-1 gap-0">
                      <Text style={{ fontSize: 12.5, fontWeight: 600, color: INK }}>实名认证</Text>
                      <Text style={{ fontSize: 11, lineHeight: 16, color: FAINT }}>发翻牌需实名认证</Text>
                    </View>
                    <Text style={{ fontSize: 12, fontWeight: 600, color: verifyResult()!.verified ? OK : DANGER }}>{verifyResult()!.verified ? "已实名" : "未实名"}</Text>
                  </View>
                  {(() => {
                    const state = speakState(verifyResult()!.speak);
                    const toneColor = state.tone === "ok" ? OK : state.tone === "bad" ? DANGER : FAINT;
                    return (
                      <View class="flex-row items-center gap-3">
                        <View class="flex-1 gap-0">
                          <Text style={{ fontSize: 12.5, fontWeight: 600, color: INK }}>发言状态</Text>
                          <Text style={{ fontSize: 11, lineHeight: 16, color: FAINT }}>{state.desc}</Text>
                        </View>
                        <Text style={{ fontSize: 12, fontWeight: 600, color: toneColor }}>{state.label}</Text>
                      </View>
                    );
                  })()}
                </View>

                <View class="rounded-xl" style={{ padding: 10, backgroundColor: SOFT_BG }}>
                  <Text style={{ fontSize: 11.5, lineHeight: 18, color: MUTED }}>{`登录凭证：${account().plainFallback ? "明文保存（本机无系统钥匙串）" : "本机安全加密保存"}${savedDays() > 0 ? `，已保存 ${savedDays()} 天` : ""}`}</Text>
                </View>
              </View>
            </If>
          </If>

          <If when={!verifying()}>
            <View class="flex-row items-center justify-between gap-2" style={{ marginTop: 2 }}>
              <View class="flex-row items-center gap-2">
                <If when={!verifyFailed() && verifyResult() !== null}>
                  <Button testID="verify-sync-follow" accessibilityLabel="拉取关注" disabled={followSyncing()} onPress={() => { void handleSyncFollow(); }} class={`rounded-full ${MOTION_SURFACE}`} style={followSyncing() ? PILL_DISABLED : PILL_SOFT}>
                    <Text style={{ fontSize: 12.5, fontWeight: 600, color: followSyncing() ? "#a7a1b5" : BRAND_DEEP }}>{followSyncing() ? "拉取中…" : "拉取关注"}</Text>
                  </Button>
                </If>
              </View>
              <View class="flex-row items-center gap-2">
                <Button testID="verify-close-footer" accessibilityLabel="关闭" onPress={() => verifyOpen.set(false)} class={`rounded-full ${MOTION_SURFACE}`} style={PILL_SOFT}>
                  <Text style={{ fontSize: 12.5, fontWeight: 600, color: BRAND_DEEP }}>关闭</Text>
                </Button>
                <If when={verifyFailed()}>
                  <Button testID="verify-relogin" accessibilityLabel="重新登录" onPress={reloginFromVerify} class={`rounded-full ${MOTION_SURFACE}`} style={PILL_PRIMARY}>
                    <Text style={{ fontSize: 12.5, fontWeight: 600, color: "#ffffff" }}>重新登录</Text>
                  </Button>
                </If>
              </View>
            </View>
          </If>
        </View>
      </Dialog>

      {/* ===== 网络诊断结果弹窗 ===== */}
      <Dialog open={diagnoseOpen()} animation="fade" accessibilityLabel="网络诊断结果" onCancel={() => diagnoseOpen.set(false)} onOpenChange={(event) => { if (!event.open) diagnoseOpen.set(false); }} style={OVERLAY_DIALOG_STYLE} backdropStyle={MODAL_BACKDROP}>
        <View class="rounded-2xl gap-3" style={{ ...MODAL_PANEL_STYLE, width: Math.min(680, windowSize().width - 24) }}>
          <View class="flex-row items-center gap-3">
            <IconTile icon={UI_ICONS.connection} color="#55a8c9" />
            <View class="flex-1 gap-0">
              <Text style={{ fontSize: 15, fontWeight: 600, color: INK }}>网络诊断结果</Text>
              <Text style={{ fontSize: 11.5, color: FAINT }}>{diagnoseResult() !== null ? `${diagnoseResult()!.length} 个目标` : "正在诊断"}</Text>
            </View>
            <Button testID="diagnose-close" accessibilityLabel="关闭" disabled={diagnosing()} onPress={() => diagnoseOpen.set(false)} class="items-center justify-center rounded-full" style={{ width: 28, height: 28, backgroundColor: "#f3f1fa" }}>
              <Text style={{ fontSize: 13, color: MUTED }}>✕</Text>
            </Button>
          </View>

          <If when={diagnoseError() !== ""}>
            <View class="rounded-xl" style={{ padding: 12, backgroundColor: DANGER_BG, borderWidth: 1, borderColor: DANGER_LINE }}>
              <Text style={{ fontSize: 12, fontWeight: 600, color: DANGER }}>{diagnoseError()}</Text>
            </View>
          </If>

          <If when={diagnosing()}>
            <View class="items-center gap-3" style={{ paddingTop: 24, paddingBottom: 24 }}>
              <Spinner size={26} />
              <Text style={{ fontSize: 12.5, color: MUTED }}>正在检测核心服务域名与口袋客户端身份…</Text>
            </View>
          </If>

          <If when={!diagnosing()}>
            <If when={diagnoseResult() === null || diagnoseResult()!.length === 0}>
              <View class="rounded-xl items-center" style={{ padding: 20, backgroundColor: SOFT_BG }}>
                <Text style={{ fontSize: 12.5, color: MUTED }}>诊断未返回结果，请点击「重新诊断」重试</Text>
              </View>
            </If>
            <If when={diagnoseResult() !== null && diagnoseResult()!.length > 0}>
              <View class="gap-2">
                <Text style={{ fontSize: 11.5, lineHeight: 18, color: MUTED }}>结果仅供参考：HTTP 403 表示服务端可达但拒绝访问，需结合各身份行区分地区策略与客户端限制。</Text>
                <View class="flex-row flex-wrap gap-3">
                  {diagnoseResult()!.map((item) => {
                    const verdict = diagnoseVerdict(item);
                    const note = diagnoseNote(item);
                    return (
                      <View class="gap-1 rounded-xl" style={{ flexGrow: 1, flexBasis: 280, padding: 12, backgroundColor: SOFT_BG, borderWidth: 1, borderColor: LINE }}>
                        <View class="flex-row items-center gap-2">
                          <Text style={{ flex: 1, fontSize: 12.5, fontWeight: 600, color: INK, numberOfLines: 1 }}>{item.label}</Text>
                          <View class="rounded-full" style={{ paddingLeft: 8, paddingRight: 8, paddingTop: 2, paddingBottom: 2, backgroundColor: verdict.bg }}>
                            <Text style={{ fontSize: 10.5, fontWeight: 600, color: verdict.fg }}>{verdict.label}</Text>
                          </View>
                        </View>
                        <Text style={{ fontSize: 11, fontWeight: 600, color: "#433d57" }}>{`${diagnoseStatusText(item)} · ${item.ms} ms`}</Text>
                        <If when={note !== ""}>
                          <Text style={{ fontSize: 11, lineHeight: 17, color: MUTED }}>{note}</Text>
                        </If>
                        <If when={item.error}>
                          <Text style={{ fontSize: 10.5, lineHeight: 16, color: DANGER }}>{item.error || ""}</Text>
                        </If>
                        <If when={item.detail}>
                          <Text style={{ fontSize: 10.5, lineHeight: 16, color: FAINT, numberOfLines: 4 }}>{item.detail || ""}</Text>
                        </If>
                      </View>
                    );
                  })}
                </View>
              </View>
            </If>
          </If>

          <View class="flex-row items-center justify-between gap-2" style={{ marginTop: 2, paddingTop: 10, borderTopWidth: 1, borderTopColor: LINE, borderStyle: "dashed" }}>
            <Text style={{ flex: 1, fontSize: 11, fontWeight: 600, color: OK }}>{diagnoseCopyNotice()}</Text>
            <View class="flex-row items-center gap-2">
              <Button testID="diagnose-copy" accessibilityLabel="复制结果" disabled={diagnosing() || diagnoseResult() === null || diagnoseResult()!.length === 0} onPress={() => { void copyDiagnoseReport(); }} class={`rounded-full ${MOTION_SURFACE}`} style={(diagnosing() || diagnoseResult() === null || diagnoseResult()!.length === 0) ? PILL_DISABLED : PILL_SOFT}>
                <Text style={{ fontSize: 12.5, fontWeight: 600, color: (diagnosing() || diagnoseResult() === null || diagnoseResult()!.length === 0) ? "#a7a1b5" : BRAND_DEEP }}>复制结果</Text>
              </Button>
              <Button testID="diagnose-rerun" accessibilityLabel="重新诊断" disabled={diagnosing()} onPress={() => { void runDiagnose(); }} class={`rounded-full ${MOTION_SURFACE}`} style={diagnosing() ? PILL_DISABLED : PILL_SOFT}>
                <Text style={{ fontSize: 12.5, fontWeight: 600, color: diagnosing() ? "#a7a1b5" : BRAND_DEEP }}>重新诊断</Text>
              </Button>
              <Button testID="diagnose-close-footer" accessibilityLabel="关闭" onPress={() => diagnoseOpen.set(false)} class={`rounded-full ${MOTION_SURFACE}`} style={PILL_PRIMARY}>
                <Text style={{ fontSize: 12.5, fontWeight: 600, color: "#ffffff" }}>关闭</Text>
              </Button>
            </View>
          </View>
        </View>
      </Dialog>

      {/* ===== B 站扫码登录弹窗 ===== */}
      <Dialog open={biliLoginOpen()} animation="fade" accessibilityLabel="登录 B 站" onCancel={closeBiliLogin} onOpenChange={(event) => { if (!event.open) closeBiliLogin(); }} style={OVERLAY_DIALOG_STYLE} backdropStyle={MODAL_BACKDROP}>
        <View testID="settings-bili-login-dialog" class="rounded-2xl gap-3" style={{ ...MODAL_PANEL_STYLE, width: Math.min(420, windowSize().width - 24) }}>
          <View class="flex-row items-center gap-3">
            <View class="items-center justify-center rounded-xl" style={{ width: 40, height: 40, backgroundColor: "#00a1d6" }}>
              <Text style={{ fontSize: 11, fontWeight: 700, color: "#ffffff" }}>B站</Text>
            </View>
            <View class="flex-1 gap-0">
              <Text style={{ fontSize: 15, fontWeight: 600, color: INK }}>登录 B 站</Text>
              <Text style={{ fontSize: 11.5, color: FAINT }}>扫码后自动保存 Cookie，用于 B 站直播与公演源</Text>
            </View>
            <Button testID="settings-bili-login-close" accessibilityLabel="关闭" onPress={closeBiliLogin} class="items-center justify-center rounded-full" style={{ width: 28, height: 28, backgroundColor: "#f3f1fa" }}>
              <Text style={{ fontSize: 13, color: MUTED }}>✕</Text>
            </Button>
          </View>
          <View class="items-center gap-3" style={{ paddingTop: 4, paddingBottom: 4 }}>
            <View testID="settings-bili-qr" class="items-center justify-center rounded-xl overflow-hidden" style={{ width: 228, height: 228, backgroundColor: "#ffffff", borderWidth: 1, borderColor: LINE }}>
              <If when={biliQr() !== null && !biliQrLoading()}>
                <WebView
                  html={`<!doctype html><html><head><meta charset="utf-8"><style>html,body{margin:0;padding:0;background:#fff;display:flex;align-items:center;justify-content:center;width:100%;height:100%;overflow:hidden}svg{display:block;max-width:100%;max-height:100%}</style></head><body>${biliQr()!.svg}</body></html>`}
                  baseUrl="https://desktop48.invalid/"
                  style={{ width: 220, height: 220 }}
                />
              </If>
              <If when={biliQrLoading()}>
                <Spinner size={26} />
              </If>
              <If when={biliQr() === null && !biliQrLoading()}>
                <Text style={{ fontSize: 12, color: MUTED }}>二维码加载失败</Text>
              </If>
            </View>
            <Text testID="settings-bili-qr-status" style={{ fontSize: 12.5, fontWeight: 500, color: biliQrError() !== "" ? DANGER : MUTED, textAlign: "center" }}>
              {biliQrError() !== "" ? biliQrError() : biliQrMessage()}
            </Text>
            <If when={biliQrExpired() || biliQrError() !== "" || biliQr() === null}>
              <Button testID="settings-bili-qr-refresh" accessibilityLabel="刷新 B 站登录二维码" disabled={biliQrLoading()} onPress={() => { void loadBiliQr(); }} class={`rounded-full ${MOTION_SURFACE}`} style={biliQrLoading() ? PILL_DISABLED : PILL_PRIMARY}>
                <Text style={{ fontSize: 12.5, fontWeight: 600, color: "#ffffff" }}>{biliQrLoading() ? "生成中…" : "刷新二维码"}</Text>
              </Button>
            </If>
          </View>
          <Text style={{ fontSize: 11.5, lineHeight: 17, color: FAINT }}>无法扫码？可点击「在浏览器打开 B 站登录页」，登录后复制 Cookie 粘贴到设置页输入框保存。</Text>
          <Button testID="settings-bili-open-browser" accessibilityLabel="在浏览器打开 B 站登录页" onPress={() => { openBilibiliLogin(); }} class={`rounded-full ${MOTION_SURFACE}`} style={PILL_SOFT}>
            <Text style={{ fontSize: 12.5, fontWeight: 600, color: BRAND_DEEP }}>在浏览器打开 B 站登录页</Text>
          </Button>
        </View>
      </Dialog>

      <Dialog open={siguaOpen()} animation="fade" accessibilityLabel="丝瓜账号登录" onCancel={() => siguaOpen.set(false)} onOpenChange={(event) => { if (!event.open) siguaOpen.set(false); }} style={OVERLAY_DIALOG_STYLE} backdropStyle={MODAL_BACKDROP}>
        <View testID="sigua-login-dialog" class="rounded-2xl gap-3" style={{ ...MODAL_PANEL_STYLE, width: Math.min(500, windowSize().width - 24) }}>
          <View class="flex-row items-center gap-3">
            <View class="flex-1 gap-0">
              <Text style={{ fontSize: 15, fontWeight: 600, color: INK }}>丝瓜账号登录</Text>
              <Text style={{ fontSize: 11.5, color: FAINT }}>在官方授权页内登录，成功后自动返回应用</Text>
            </View>
            <Button accessibilityLabel="关闭丝瓜登录" onPress={() => siguaOpen.set(false)} class="items-center justify-center rounded-full" style={{ width: 28, height: 28, backgroundColor: "#f3f1fa" }}>
              <Text style={{ fontSize: 13, color: MUTED }}>✕</Text>
            </Button>
          </View>
          <View style={{ height: 520, borderRadius: 12, overflow: "hidden", borderWidth: 1, borderColor: LINE, backgroundColor: "#ffffff" }}>
            <If when={siguaOpen()}>
              <WebView
                testID="sigua-login-webview"
                src={SIGUA_OAUTH_URL}
                incognito
                allowNavigation={["user.48.cn", "h5.48.cn"]}
                injectedJavaScriptBeforeContentLoaded={SIGUA_BRIDGE_SCRIPT}
                userAgent="Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36"
                style={{ width: "100%", height: "100%" }}
                onMessage={(event) => {
                  try {
                    const payload = JSON.parse(event.data) as { method?: string; args?: string };
                    if (payload.method) void submitSiguaCode(payload.method, payload.args ?? "{}");
                  } catch {
                    // 非桥接消息忽略
                  }
                }}
              />
            </If>
          </View>
          <Text style={{ fontSize: 11, lineHeight: 16, color: FAINT }}>丝瓜账号密码只留在官方页面内，应用仅接收一次性授权 code 并向口袋48换取登录 token。</Text>
        </View>
      </Dialog>
    </View>
  );
}
