import { Scroll, Text, View, effect, signal, windowSize, type ScrollRef } from "nsh";
import { dockReserve } from "../../shared/lib/layout-view";
import { registerPageScroller, reportPageScroll, unregisterPageScroller } from "../../shared/lib/page-control";
import { Input } from "nsh/base";
import { Button } from "../../shared/ui/button";
import type { Account, SmsResult } from "desktop48-native";
import type { AppStore } from "../../app/store";
import { MOTION_SURFACE } from "../../shared/ui/chrome";
import { showToast } from "../../shared/ui/toast";

const CARD_BG = "rgba(255,255,255,0.88)";
const CARD_BORDER = "rgba(255,255,255,0.85)";
const CARD_SHADOW = [{ x: 0, y: 1, blur: 3, spread: 0, color: "rgba(55,42,108,0.05)" }, { x: 0, y: 6, blur: 16, spread: -4, color: "rgba(55,42,108,0.07)" }];
const PILL_STYLE = {
  position: "absolute" as const,
  top: 12,
  zIndex: 6,
  borderRadius: 999,
  backgroundColor: "rgba(255,255,255,0.84)",
  borderWidth: 1,
  borderColor: "rgba(116,103,199,0.10)",
  backdropFilter: "blur(18px) saturate(165%)",
  boxShadow: [{ x: 0, y: 6, blur: 20, spread: 0, color: "rgba(55,42,108,0.09)" }],
};

function formatSavedAt(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "—";
  return new Date(ms).toLocaleString();
}

function firstGlyph(account: Account): string {
  const value = account.nickname.trim() || account.userId.trim();
  return value ? Array.from(value)[0] : "口";
}

export function AccountPage(props: { store: AppStore; onBack: () => void }) {
  const account = (): Account => props.store.account();
  const mobile = signal("");
  const code = signal("");
  const area = signal("86");
  const captcha = signal("");
  const captchaQuestion = signal("");
  const captchaOptions = signal<string[]>([]);
  const saving = signal(false);
  const followActionBusy = signal(false);
  const followSyncing = () => followActionBusy() || props.store.follows.syncing();
  const error = signal("");
  let scrollRef: ScrollRef | undefined;

  /** 从口袋拉取关注并合并进本地名单；返回是否成功（失败时 error 已置原因）。 */
  async function syncFollows(manual: boolean): Promise<boolean> {
    if (followActionBusy()) return false;
    followActionBusy.set(true);
    if (manual) error.set("");
    try {
      const result = await props.store.follows.sync();
      showToast(`口袋关注已拉取 ${result.pulled} 人 · 新增 ${result.added} 人 · 本地关注 ${result.total} 人（可解析成员 ${result.resolved} 人）`, "success");
      return true;
    } catch (caught) {
      if (manual) error.set(`拉取关注失败：${errorText(caught)}`);
      return false;
    } finally {
      followActionBusy.set(false);
    }
  }

  async function requestSms() {
    if (saving()) return;
    saving.set(true);
    error.set("");
    try {
      const answer = captcha().trim();
      const result: SmsResult = await props.store.auth.sendLoginSms(
        mobile().trim(),
        area().trim() || "86",
        answer ? answer : null,
      );
      if (result.needCaptcha) {
        captchaQuestion.set(result.question);
        captchaOptions.set(result.options);
        showToast(`真实接口要求额外验证：${result.question || "请完成验证后重试"}`, "warning");
      } else {
        captchaQuestion.set("");
        captchaOptions.set([]);
        showToast(result.message || "验证码已发送", "success");
      }
    } catch (caught) {
      error.set(`发送验证码失败：${errorText(caught)}`);
    } finally {
      saving.set(false);
    }
  }

  function errorText(caught: unknown): string {
    return String(caught).replace(/^Error:\s*/, "");
  }

  async function login() {
    if (saving()) return;
    saving.set(true);
    error.set("");
    try {
      await props.store.auth.loginWithSms(mobile().trim(), code(), area().trim() || "86");
      showToast("真实登录成功。会话只保存在数据目录，令牌不会进入 TSX。", "success");
      code.set("");
      captcha.set("");
      captchaQuestion.set("");
      captchaOptions.set([]);
      // 登录成功后顺带把账号侧关注并进本地名单；失败保留登录成功提示（静默降级）。
      await syncFollows(false);
    } catch (caught) {
      error.set(`验证码登录失败：${errorText(caught)}`);
    } finally {
      code.set("");
      saving.set(false);
    }
  }

  async function verify() {
    if (saving()) return;
    saving.set(true);
    error.set("");
    try {
      await props.store.auth.refreshAccount();
      showToast("服务器已确认会话有效，资料已刷新。", "success");
    } catch (caught) {
      error.set(String(caught));
    } finally {
      saving.set(false);
    }
  }

  function logout() {
    if (saving()) return;
    const next = props.store.auth.logoutAccount();
    showToast(next.message || "已退出登录", "success");
    error.set("");
    captchaQuestion.set("");
    captchaOptions.set([]);
  }

  effect(() => {
    const scrollerGetter = () => scrollRef;
    registerPageScroller("account", scrollerGetter);
    return () => { unregisterPageScroller("account", scrollerGetter); };
  });

  const inputBoxStyle = { backgroundColor: "#f8f6fd", borderWidth: 1, borderColor: CARD_BORDER, height: 46, borderRadius: 12 };
  const inputStyle = { flex: 1, height: 44, paddingLeft: 14, paddingRight: 14, fontSize: 14, color: "#1f1b2e" };

  return (
    <View class="flex-1 min-h-0" style={{ position: "relative", overflow: "hidden" }}>
      {/* 左上浮动返回入口 */}
      <View style={{ ...PILL_STYLE, left: 12, padding: 4 }}>
        <Button accessibilityLabel="account-back-settings" onPress={props.onBack} class={`rounded-full flex-row items-center ${MOTION_SURFACE}`} style={{ height: 32, paddingLeft: 14, paddingRight: 14, backgroundColor: "transparent" }}>
          <Text style={{ fontSize: 13, fontWeight: 600, color: "#564aa6" }}>← 返回设置</Text>
        </Button>
      </View>

      {/* 右上浮动状态胶囊 */}
      <View class="flex-row items-center gap-2" style={{ ...PILL_STYLE, right: 12, padding: 4, paddingLeft: 14, paddingRight: 8 }}>
        <View style={{ width: 8, height: 8, borderRadius: 4, backgroundColor: account().loggedIn ? (account().verified ? "#5da864" : "#d59a36") : "#b3adc2" }} />
        <Text style={{ fontSize: 12, fontWeight: 600, color: account().loggedIn ? "#3f6212" : "#68617c" }}>{account().loggedIn ? (account().verified ? "已登录 · 已校验" : "已恢复会话 · 待校验") : "未登录"}</Text>
        <View class="rounded-full" style={{ paddingLeft: 10, paddingRight: 10, paddingTop: 5, paddingBottom: 5, backgroundColor: account().loggedIn ? "#eef7e8" : "#ece9f6" }}>
          <Text style={{ fontSize: 10.5, fontWeight: 600, color: account().loggedIn ? "#3f6212" : "#564aa6" }}>Pocket</Text>
        </View>
      </View>

      <Scroll
        ref={(node) => { scrollRef = node ?? undefined; }}
        class="flex-1 min-h-0"
        contentClass="items-center"
        onScroll={(event) => { reportPageScroll("account", event); }}
      >
        <View class="gap-4" style={{ width: "100%", maxWidth: 1120, paddingLeft: 28, paddingRight: 28, paddingTop: 62, paddingBottom: 24 + dockReserve(windowSize().height) }}>
          <View class="gap-1" style={{ marginLeft: 4 }}>
            <View class="flex-row items-center gap-2">
              <View style={{ width: 3, height: 12, borderRadius: 999, backgroundImage: "linear-gradient(135deg, #8a7ed6, #7467c7)" }} />
              <Text style={{ fontSize: 14, fontWeight: 600, color: "#1f1b2e" }}>账号 · 真实口袋登录</Text>
            </View>
            <Text style={{ paddingLeft: 11, fontSize: 11.5, lineHeight: 18, color: "#8e87a3" }}>
              真实调用 Pocket 短信验证码登录接口，会话仅写入数据目录权限 600 的文件，不读取也不改写 Tauri 钥匙串与账号。
            </Text>
          </View>

          <If when={error() !== ""}>
            <View class="rounded-2xl px-4 py-3" style={{ backgroundColor: "#fff1f2", borderWidth: 1, borderColor: "#fecdd3" }}>
              <Text style={{ fontSize: 13, fontWeight: 600, color: "#be123c", lineHeight: 21 }}>{error()}</Text>
            </View>
          </If>

          <If when={account().loggedIn}>
            <View class="flex-row gap-5 items-start">
              <View class="flex-1 rounded-2xl gap-4" style={{ padding: 20, borderRadius: 18, backgroundColor: CARD_BG, borderWidth: 1, borderColor: CARD_BORDER, boxShadow: CARD_SHADOW }}>
                <View class="flex-row items-center gap-4">
                  <View class="rounded-full items-center justify-center" style={{ width: 64, height: 64, backgroundImage: "linear-gradient(135deg, #8b7ad6, #7467c7)" }}>
                    <Text style={{ fontSize: 28, fontWeight: 700, color: "#ffffff" }}>{firstGlyph(account())}</Text>
                  </View>
                  <View class="flex-1 min-w-0 gap-1">
                    <Text style={{ fontSize: 20, fontWeight: 700, color: "#1f1b2e" }}>{account().nickname || "已登录口袋账号"}</Text>
                    <Text style={{ fontSize: 11.5, color: "#8e87a3" }}>{`用户 ID：${account().userId || "—"}`}</Text>
                    <Text style={{ fontSize: 11.5, color: "#8e87a3" }}>{`手机号：${account().mobileMasked || "—"} · 保存于 ${formatSavedAt(account().savedAtMs)}`}</Text>
                  </View>
                </View>
                <View class="rounded-xl p-4 gap-1" style={{ backgroundColor: "#f8f6fd", borderWidth: 1, borderColor: "#ece9f5" }}>
                  <Text style={{ fontSize: 11.5, fontWeight: 700, color: account().verified ? "#3f6212" : "#82570f" }}>{account().verified ? "服务器校验通过" : "本地恢复的会话尚未校验"}</Text>
                  <Text style={{ fontSize: 11.5, lineHeight: 19, color: "#68617c" }}>{account().message || "令牌只保留在 Rust 后端；TSX 仅拿到昵称、头像地址、脱敏手机和状态。"}</Text>
                </View>
                <View class="flex-row gap-3">
                  <Button accessibilityLabel="account-refresh" onPress={() => { void verify(); }} disabled={saving()} class="rounded-xl px-4 py-3 items-center" style={{ backgroundColor: saving() ? "#b9b2df" : "#7467c7" }}>
                    <Text style={{ fontSize: 13, fontWeight: 700, color: "#ffffff" }}>{saving() ? "正在请求服务器…" : "校验登录状态并刷新资料"}</Text>
                  </Button>
                  <Button accessibilityLabel="account-sync-follows" onPress={() => { void syncFollows(true); }} disabled={saving() || followSyncing()} class="rounded-xl px-4 py-3 items-center" style={{ backgroundColor: saving() || followSyncing() ? "#ece9f6" : "#e9e4fb", borderWidth: 1, borderColor: "#d9d2f2" }}>
                    <Text style={{ fontSize: 13, fontWeight: 700, color: saving() || followSyncing() ? "#9a94ab" : "#564aa6" }}>{followSyncing() ? "正在拉取关注…" : "从口袋拉取关注"}</Text>
                  </Button>
                  <Button accessibilityLabel="account-logout" onPress={logout} disabled={saving()} class={`rounded-xl px-4 py-3 items-center ${MOTION_SURFACE}`} style={{ backgroundColor: "#fff1f2", borderWidth: 1, borderColor: "#fecdd3" }}>
                    <Text style={{ fontSize: 13, fontWeight: 700, color: "#be123c" }}>退出预览账号</Text>
                  </Button>
                </View>
                <Text style={{ fontSize: 11, lineHeight: 19, color: "#8e87a3" }}>退出仅清除数据目录 `pocket-session.json` 并丢弃内存会话，不会注销或改动 Tauri 应用中的账号。</Text>
              </View>
              <View class="rounded-2xl gap-3" style={{ width: 360, padding: 18, borderRadius: 18, backgroundColor: CARD_BG, borderWidth: 1, borderColor: CARD_BORDER, boxShadow: CARD_SHADOW }}>
                <Text style={{ fontSize: 12, fontWeight: 600, color: "#68617c" }}>会话边界</Text>
                <Text style={{ fontSize: 14, fontWeight: 600, color: "#1f1b2e" }}>真实登录，独立会话</Text>
                <Text style={{ fontSize: 11.5, lineHeight: 20, color: "#68617c" }}>· 仅保留短信验证码登录；输入验证码在请求后立即从界面 signal 清空。</Text>
                <Text style={{ fontSize: 11.5, lineHeight: 20, color: "#68617c" }}>· Bearer token 不进入 DTO、不打印日志、不写入文档；优先保存在系统钥匙串，不可用时才以 0600 权限明文保存在数据目录自己的会话文件。</Text>
                <Text style={{ fontSize: 11.5, lineHeight: 20, color: "#68617c" }}>· 数据库写入只发生在数据目录 database.json / user-flags.json；不读取或改动旧 Tauri 应用的数据与凭证。</Text>
                <Text style={{ fontSize: 11.5, lineHeight: 20, color: "#be536d" }}>真实房间读取、实时接收与手动发送已接入此会话；凭证已优先存入系统钥匙串，未读提示音与自动弹幕仍待补齐。</Text>
              </View>
            </View>
          </If>

          <If when={!account().loggedIn}>
            <View class="flex-row gap-5 items-start">
              <View class="flex-1 rounded-2xl gap-4" style={{ padding: 20, borderRadius: 18, backgroundColor: CARD_BG, borderWidth: 1, borderColor: CARD_BORDER, boxShadow: CARD_SHADOW }}>
                <View class="gap-4">
                  <View class="flex-row gap-3 items-end">
                    <View class="gap-2" style={{ width: 108 }}>
                      <Text style={{ fontSize: 12, fontWeight: 600, color: "#433d57" }}>区号</Text>
                      <View class="rounded-xl overflow-hidden" style={inputBoxStyle}>
                        <Input testID="account-area" accessibilityLabel="手机区号" value={area()} onChange={(event) => area.set(event.value)} placeholder="86" autoComplete="tel" style={inputStyle} />
                      </View>
                    </View>
                    <View class="flex-1 gap-2">
                      <Text style={{ fontSize: 12, fontWeight: 600, color: "#433d57" }}>手机号</Text>
                      <View class="rounded-xl overflow-hidden" style={inputBoxStyle}>
                        <Input testID="account-mobile" accessibilityLabel="登录手机号" value={mobile()} onChange={(event) => mobile.set(event.value)} placeholder="手机号（不含区号）" autoComplete="tel" style={inputStyle} />
                      </View>
                    </View>
                  </View>
                  <View class="gap-2">
                    <Text style={{ fontSize: 12, fontWeight: 600, color: "#433d57" }}>短信验证码</Text>
                    <View class="flex-row gap-3 items-center">
                      <View class="flex-1 rounded-xl overflow-hidden" style={inputBoxStyle}>
                        <Input testID="account-code" accessibilityLabel="短信验证码" value={code()} onChange={(event) => code.set(event.value)} onSubmit={() => { void login(); }} placeholder="服务器短信验证码" autoComplete="one-time-code" style={inputStyle} />
                      </View>
                      <Button accessibilityLabel="account-send-sms" onPress={() => { void requestSms(); }} disabled={saving()} class="rounded-xl px-4 py-3 items-center" style={{ backgroundColor: saving() ? "#f3f1fa" : "#ece9f6" }}>
                        <Text style={{ fontSize: 13, fontWeight: 700, color: saving() ? "#9a94ab" : "#564aa6" }}>{saving() ? "请求中…" : captchaQuestion() ? "提交验证并重发" : "发送真实短信"}</Text>
                      </Button>
                    </View>
                  </View>
                  <If when={captchaQuestion() !== ""}>
                    <View class="rounded-xl p-4 gap-2" style={{ backgroundColor: "#fff8eb", borderWidth: 1, borderColor: "#f3e3bf" }}>
                      <Text style={{ fontSize: 11.5, fontWeight: 700, color: "#82570f" }}>额外验证问题</Text>
                      <Text style={{ fontSize: 13, fontWeight: 600, color: "#433d57" }}>{captchaQuestion()}</Text>
                      <View class="flex-row flex-wrap gap-2">
                        {captchaOptions().map((option) => (
                          <Button accessibilityLabel={`account-captcha-${option}`} onPress={() => captcha.set(option)} class="rounded-lg px-3 py-2" style={{ backgroundColor: captcha() === option ? "#7467c7" : "#ffffff", borderWidth: 1, borderColor: captcha() === option ? "#7467c7" : CARD_BORDER }}>
                            <Text style={{ fontSize: 11.5, fontWeight: 600, color: captcha() === option ? "#ffffff" : "#433d57" }}>{option}</Text>
                          </Button>
                        ))}
                      </View>
                      <View class="rounded-xl overflow-hidden" style={{ backgroundColor: "#ffffff", borderWidth: 1, borderColor: CARD_BORDER, height: 42 }}>
                        <Input testID="account-captcha-answer" accessibilityLabel="额外验证答案" value={captcha()} onChange={(event) => captcha.set(event.value)} placeholder="选择或输入答案后点击「提交验证并重发」" style={{ flex: 1, height: 40, paddingLeft: 12, paddingRight: 12, fontSize: 13, color: "#1f1b2e" }} />
                      </View>
                    </View>
                  </If>
                  <Button accessibilityLabel="account-login-sms" onPress={() => { void login(); }} disabled={saving()} class="rounded-xl py-4 items-center" style={{ backgroundColor: saving() ? "#b9b2df" : "#7467c7", boxShadow: saving() ? undefined : [{ x: 0, y: 8, blur: 20, spread: 0, color: "rgba(116,103,199,0.26)" }] }}>
                    <Text style={{ fontSize: 15, fontWeight: 700, color: "#ffffff" }}>{saving() ? "正在验证并登录…" : "真实短信验证码登录"}</Text>
                  </Button>
                </View>
                <Text style={{ fontSize: 11, lineHeight: 19, color: "#8e87a3" }}>不要把验证码发给他人。这里直接请求 Pocket 官方网关；风控可能要求短信额外验证，真实验证码只应输入到你本人手机收到的短信中。</Text>
              </View>

              <View class="rounded-2xl gap-3" style={{ width: 360, padding: 18, borderRadius: 18, backgroundColor: CARD_BG, borderWidth: 1, borderColor: CARD_BORDER, boxShadow: CARD_SHADOW }}>
                <Text style={{ fontSize: 12, fontWeight: 600, color: "#68617c" }}>登录之前</Text>
                <Text style={{ fontSize: 14, fontWeight: 600, color: "#1f1b2e" }}>先说明边界</Text>
                <Text style={{ fontSize: 11.5, lineHeight: 20, color: "#68617c" }}>· 登录成功会真实保存 Pocket 下发的会话令牌到数据目录 `pocket-session.json`（目录 700 / 文件 600）。</Text>
                <Text style={{ fontSize: 11.5, lineHeight: 20, color: "#68617c" }}>· 短信登录使用区号 + 手机号；发送验证码后输入你本人手机收到的验证码。</Text>
                <Text style={{ fontSize: 11.5, lineHeight: 20, color: "#68617c" }}>· 发送验证码请求若被频控/风控拒绝会如实显示真实返回错误；不要连续快速点击。</Text>
                <Text style={{ fontSize: 11.5, lineHeight: 20, color: "#68617c" }}>· 登录态会自动用于口袋关注同步、房间页口袋关注/取关双写与房间发言权限校验。</Text>
                <Text style={{ fontSize: 11.5, lineHeight: 20, color: "#68617c" }}>· 失败不会回退到假账号、假昵称或游客伪登录。</Text>
              </View>
            </View>
          </If>

          <View class="p-4 flex-row flex-wrap gap-x-5 gap-y-1" style={{ borderRadius: 16, backgroundColor: "rgba(255,255,255,0.88)", borderWidth: 1, borderColor: "rgba(255,255,255,0.85)", boxShadow: CARD_SHADOW }}>
            <Text style={{ fontSize: 11, color: "#8e87a3" }}>真实账号域：desktop48-core · pocket_auth</Text>
            <Text style={{ fontSize: 11, color: "#8e87a3" }}>网关：pocketapi.48.cn（共享 NetGate 白名单）</Text>
            <Text style={{ fontSize: 11, color: "#8e87a3" }}>本地会话独立于 Tauri 账号 · 令牌不出 Rust</Text>
          </View>
        </View>
      </Scroll>
    </View>
  );
}
