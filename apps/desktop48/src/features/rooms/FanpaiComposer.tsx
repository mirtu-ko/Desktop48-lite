import { Image, Scroll, Text, View, effect, signal, windowSize } from "nsh";
import { Dialog, Input } from "nsh/base";
import type { PocketFanpaiCost } from "desktop48-native";
import type { AppStore } from "../../app/store";
import { Button } from "../../shared/ui/button";
import { MODAL_BACKDROP, MOTION_SURFACE, SPIN_LOOP } from "../../shared/ui/chrome";
import { UI_ICONS } from "../../shared/ui/icons";
import { showToast } from "../../shared/ui/toast";
import { trackEvent } from "../../shared/lib/umami";
import {
  FANPAI_MAX_LENGTH,
  FANPAI_VISIBILITIES,
  fanpaiAvailableAnswers,
  fanpaiClientError,
  fanpaiConfirmMessage,
  fanpaiDialogHeight,
  fanpaiInitialChoice,
  fanpaiMinimum,
  loadFanpaiPreference,
  saveFanpaiPreference,
} from "./fanpai-view";

const C = {
  pink: "#ec4899",
  pinkInk: "#9d174d",
  text: "#1f1b2e",
  regular: "#433d57",
  secondary: "#68617c",
  placeholder: "#9a94ab",
  border: "#e8e3f4",
  borderStrong: "#dcd6ec",
  fill: "#f5f3fb",
  fillLight: "#faf8fd",
  bg: "#ffffff",
  danger: "#be123c",
  dangerBg: "#fff1f2",
  dangerBorder: "#fecdd3",
} as const;

const OVERLAY_DIALOG_STYLE = {
  flex: 1,
  width: "100%",
  height: "100%",
  alignItems: "center",
  justifyContent: "center",
  padding: 0,
  backgroundColor: "transparent",
} as const;

function errorText(caught: unknown): string {
  if (caught instanceof Error) return caught.message.trim();
  return String(caught ?? "").replace(/^Error:\s*/, "").trim();
}

function pocketAuthErrorMessage(caught: unknown): string {
  let message = errorText(caught);
  message = message
    .replace(/^Error invoking remote method '[^']*':\s*Error:\s*/, "")
    .replace(/^Error:\s*/, "")
    .trim();
  if (!message) return "操作失败，请稍后重试";
  if (message.includes("今日已领取") || message.includes("今日已签到")) return "今日已领取，明天再来";
  return message;
}

function ChoicePill(props: {
  testID: string;
  label: string;
  selected: boolean;
  disabled?: boolean;
  onPress: () => void;
}) {
  return (
    <Button
      testID={props.testID}
      accessibilityLabel={props.testID}
      disabled={props.disabled}
      onPress={props.onPress}
      class={`items-center justify-center rounded-full ${MOTION_SURFACE}`}
      style={{
        paddingLeft: 14,
        paddingRight: 14,
        paddingTop: 5,
        paddingBottom: 5,
        borderRadius: 999,
        backgroundColor: props.selected ? C.pink : C.fill,
        opacity: props.disabled ? 0.5 : 1,
      }}
    >
      <Text
        style={{
          fontSize: 12,
          fontWeight: props.selected ? 600 : 400,
          lineHeight: 18,
          color: props.selected ? "#ffffff" : C.regular,
        }}
      >
        {props.label}
      </Text>
    </Button>
  );
}

/**
 * 发翻牌提问弹窗：价格表、回答形式、公开范围、出价。
 * 校验顺序与文案对齐 Android / Rust `pocket_fanpai::submit`，这里只做即时反馈。
 */
export function FanpaiComposer(props: {
  store: AppStore;
  memberId: () => string;
  memberName: () => string;
  onClose: () => void;
  onSent: () => void;
}) {
  const costs = signal<PocketFanpaiCost[]>([]);
  const loading = signal(false);
  const loadError = signal("");
  /** 发言闸门（实名 / 禁言）的拦截文案；非空时整张表单换成说明态 */
  const blocked = signal("");
  const submitting = signal(false);
  const confirming = signal(false);
  const confirmText = signal("");
  let loadSeq = 0;

  const content = signal("");
  const answerType = signal(1);
  const scope = signal(1);
  const costText = signal("1");

  const memberId = (): string => props.memberId().trim();
  const memberName = (): string => props.memberName().trim();
  const costNumber = (): number => {
    const parsed = Number.parseInt(costText().trim(), 10);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
  };
  const availableAnswers = () => fanpaiAvailableAnswers(costs());
  const minimum = () => fanpaiMinimum(costs(), answerType(), scope());
  const canSubmit = (): boolean =>
    !submitting() &&
    !blocked() &&
    content().trim() !== "" &&
    costNumber() > 0 &&
    !loading() &&
    availableAnswers().length > 0;

  function pickAnswerType(value: number) {
    answerType.set(value);
    const min = fanpaiMinimum(costs(), value, scope());
    if (min > 0) costText.set(String(min));
  }

  function pickScope(value: number) {
    scope.set(value);
    const min = fanpaiMinimum(costs(), answerType(), value);
    if (min > 0) costText.set(String(min));
  }

  function resetForm() {
    content.set("");
    scope.set(1);
    costText.set("1");
  }

  function close() {
    if (submitting()) return;
    props.onClose();
  }

  async function loadCosts() {
    if (!memberId()) return;
    const seq = ++loadSeq;
    loading.set(true);
    loadError.set("");
    try {
      const nextCosts = await props.store.fanpai.costs(memberId());
      if (seq !== loadSeq) return;
      costs.set(nextCosts);
      const preference = await loadFanpaiPreference();
      if (seq !== loadSeq) return;
      // 上次提交成功的偏好先顶上；记住的回答形式只在本次价格表开放它时才用。
      const initial = fanpaiInitialChoice(nextCosts, preference);
      answerType.set(initial.answerType);
      scope.set(initial.type);
      costText.set(String(initial.cost));
    } catch (caught) {
      if (seq !== loadSeq) return;
      costs.set([]);
      loadError.set(pocketAuthErrorMessage(caught));
      trackEvent("fanpai:costs_fail", { starName: memberName() });
    } finally {
      if (seq === loadSeq) loading.set(false);
    }
  }

  /**
   * 打开弹窗即验：先过共用发言闸门（实名 / 禁言），被拦就直接展示原因，
   * 不让用户白填一遍表单。闸门接口本身失败时不拦人（最终由服务端判定）。
   */
  async function prepare() {
    if (!memberId()) return;
    blocked.set("");
    costs.set([]);
    loading.set(true);
    const seq = ++loadSeq;
    try {
      const permission = await props.store.fanpai.speakPermission(false, true);
      if (seq !== loadSeq) return;
      if (!permission.allowed) {
        blocked.set(permission.message);
        trackEvent("fanpai:blocked", { starName: memberName(), reason: permission.reason || "unknown" });
        loading.set(false);
        return;
      }
    } catch {
      if (seq !== loadSeq) return;
      // 闸门查不到（接口挂了 / 字段缺失）就不挡：交给服务端最终判定
    }
    await loadCosts();
  }

  let composeOpenTracked = false;
  effect(() => {
    if (!composeOpenTracked && memberId()) {
      composeOpenTracked = true;
      trackEvent("fanpai:compose_open", { starName: memberName() });
    }
    void prepare();
    return () => {
      loadSeq++;
    };
  });

  function submit() {
    if (!canSubmit()) return;
    const message = fanpaiClientError(
      {
        content: content(),
        answerType: answerType(),
        type: scope(),
        cost: costNumber(),
      },
      minimum(),
    );
    if (message) {
      showToast(message, "warning");
      return;
    }
    confirmText.set(
      fanpaiConfirmMessage({
        memberName: memberName(),
        content: content(),
        answerType: answerType(),
        type: scope(),
        cost: costNumber(),
      }),
    );
    confirming.set(true);
  }

  async function confirmSubmit() {
    confirming.set(false);
    if (submitting()) return;
    const requestMemberId = memberId();
    const requestStarName = memberName();
    const requestAnswerType = answerType();
    const requestScope = scope();
    const requestCost = costNumber();
    if (!requestMemberId) return;
    submitting.set(true);
    try {
      await props.store.fanpai.submit({
        memberId: requestMemberId,
        content: content().trim(),
        answerType: requestAnswerType,
        type: requestScope,
        cost: requestCost,
        costs: costs().map((item) => ({ ...item })),
      });
      await saveFanpaiPreference({ answerType: requestAnswerType, type: requestScope });
      trackEvent("fanpai:submit", {
        starName: requestStarName,
        result: "ok",
        answerType: requestAnswerType,
        type: requestScope,
      });
      showToast("提问成功", "success");
      props.onSent();
      props.onClose();
    } catch (caught) {
      // 不带提问内容与鸡腿数额
      trackEvent("fanpai:submit", {
        starName: requestStarName,
        result: "fail",
        answerType: requestAnswerType,
        type: requestScope,
      });
      showToast(pocketAuthErrorMessage(caught), "error");
    } finally {
      submitting.set(false);
    }
  }

  const dialogWidth = () => Math.max(300, Math.min(680, windowSize().width - 48));
  const dialogMaxHeight = () => Math.max(320, windowSize().height - 80);
  // NSH 里只给 maxHeight 时，flex-1 的 Scroll 会按 0 高计算并把正文裁掉；这里给出明确高度。
  const showForm = (): boolean =>
    blocked() === "" && !loading() && loadError() === "" && availableAnswers().length > 0;
  const dialogHeight = () => fanpaiDialogHeight(windowSize().height, showForm());

  return (
    <Dialog
      open
      animation="fade"
      accessibilityLabel="发翻牌"
      closeOnEscape={!submitting()}
      onCancel={close}
      onOpenChange={(event) => {
        if (!event.open) close();
      }}
      style={OVERLAY_DIALOG_STYLE}
      backdropStyle={MODAL_BACKDROP}
    >
      <View
        testID="fanpai-dialog"
        class="flex-col overflow-hidden"
        style={{
          width: dialogWidth(),
          height: dialogHeight(),
          maxHeight: dialogMaxHeight(),
          borderRadius: 18,
          backgroundColor: C.bg,
          borderWidth: 1,
          borderColor: "#e3dff0",
          boxShadow: [{ x: 0, y: 14, blur: 38, spread: 0, color: "rgba(55,42,108,0.18)" }],
        }}
      >
        {/* 标题头 */}
        <View
          class="flex-row items-center"
          style={{
            flexShrink: 0,
            gap: 8,
            paddingLeft: 18,
            paddingRight: 48,
            paddingTop: 14,
            paddingBottom: 10,
            borderBottomWidth: 1,
            borderBottomColor: "rgba(116,103,199,0.06)",
          }}
        >
          <View
            class="items-center justify-center"
            style={{ width: 28, height: 28, borderRadius: 9, backgroundColor: "rgba(236,72,153,0.14)" }}
          >
            <Image src={UI_ICONS.chatLine} style={{ width: 15, height: 15, tintColor: C.pink }} />
          </View>
          <Text style={{ fontSize: 14, fontWeight: 600, color: C.text }}>发翻牌</Text>
          <Text style={{ fontSize: 12, color: C.secondary, numberOfLines: 1 }}>{memberName() || "成员"}</Text>
          <Text style={{ marginLeft: "auto", fontSize: 12, color: C.placeholder }}>价格由成员设定</Text>
        </View>

        {/* 表单 / 状态 */}
        <Scroll class="flex-1 min-h-0" contentStyle={{ paddingLeft: 20, paddingRight: 20, paddingTop: 14, paddingBottom: 16, gap: 14 }}>
          <If when={blocked() !== ""}>
            <View testID="fanpai-blocked" class="items-center justify-center" style={{ minHeight: 120, padding: 8 }}>
              <Text style={{ fontSize: 13, lineHeight: 21, color: C.secondary, textAlign: "center" }}>{blocked()}</Text>
            </View>
          </If>
          <If when={blocked() === "" && loading()}>
            <View testID="fanpai-loading" class="flex-row items-center justify-center" style={{ minHeight: 120, gap: 8 }}>
              <View class={SPIN_LOOP} style={{ width: 16, height: 16, borderRadius: 999, borderWidth: 2, borderColor: "#f3d1e2", borderTopColor: C.pink }} />
              <Text style={{ fontSize: 13, color: C.secondary }}>正在读取价格…</Text>
            </View>
          </If>
          <If when={blocked() === "" && !loading() && loadError() !== ""}>
            <View testID="fanpai-load-error" class="items-center justify-center" style={{ minHeight: 120, gap: 10 }}>
              <Text style={{ fontSize: 13, lineHeight: 20, color: C.danger, textAlign: "center" }}>{loadError()}</Text>
              <Button
                testID="fanpai-retry"
                accessibilityLabel="fanpai-retry"
                onPress={() => { void loadCosts(); }}
                class="rounded-full"
                style={{ paddingLeft: 14, paddingRight: 14, paddingTop: 5, paddingBottom: 5, backgroundColor: C.fill }}
              >
                <Text style={{ fontSize: 12, fontWeight: 600, color: C.regular }}>重试</Text>
              </Button>
            </View>
          </If>
          <If when={blocked() === "" && !loading() && loadError() === "" && availableAnswers().length === 0}>
            <View testID="fanpai-closed" class="items-center justify-center" style={{ minHeight: 120 }}>
              <Text style={{ fontSize: 13, color: C.secondary }}>该成员的翻牌已关闭</Text>
            </View>
          </If>
          <If when={blocked() === "" && !loading() && loadError() === "" && availableAnswers().length > 0}>
            <View style={{ gap: 14 }}>
              <View style={{ gap: 6 }}>
                <Text style={{ fontSize: 12, color: C.regular }}>翻牌内容</Text>
                <View
                  class="rounded-xl overflow-hidden"
                  style={{ minHeight: 150, backgroundColor: C.fillLight, borderWidth: 1, borderColor: C.borderStrong }}
                >
                  <Input
                    testID="fanpai-content"
                    accessibilityLabel="翻牌内容"
                    multiline
                    value={content()}
                    onChange={(event) => content.set(event.value)}
                    placeholder="在这里写下你的问题"
                    maxLength={FANPAI_MAX_LENGTH}
                    style={{
                      flex: 1,
                      minHeight: 148,
                      paddingLeft: 12,
                      paddingRight: 12,
                      paddingTop: 10,
                      paddingBottom: 10,
                      fontSize: 13,
                      color: C.text,
                    }}
                  />
                </View>
                <Text style={{ alignSelf: "flex-end", fontSize: 11, color: C.placeholder }}>
                  {`${content().length}/${FANPAI_MAX_LENGTH}`}
                </Text>
              </View>

              <View class="flex-row" style={{ gap: 16 }}>
                <View style={{ flex: 1, minWidth: 0, gap: 6 }}>
                  <Text style={{ fontSize: 12, color: C.regular }}>回答形式</Text>
                  <View class="flex-row flex-wrap" style={{ gap: 6 }}>
                    {availableAnswers().map((option) => (
                      <ChoicePill
                        testID={`fanpai-answer-${option.value}`}
                        label={option.label}
                        selected={answerType() === option.value}
                        onPress={() => pickAnswerType(option.value)}
                      />
                    ))}
                  </View>
                </View>
                <View style={{ flex: 1, minWidth: 0, gap: 6 }}>
                  <Text style={{ fontSize: 12, color: C.regular }}>公开范围</Text>
                  <View class="flex-row flex-wrap" style={{ gap: 6 }}>
                    {FANPAI_VISIBILITIES.map((option) => (
                      <ChoicePill
                        testID={`fanpai-scope-${option.value}`}
                        label={option.label}
                        selected={scope() === option.value}
                        onPress={() => pickScope(option.value)}
                      />
                    ))}
                  </View>
                </View>
              </View>

              <View style={{ gap: 6 }}>
                <Text style={{ fontSize: 12, color: C.regular }}>鸡腿</Text>
                <View class="flex-row items-center" style={{ gap: 10 }}>
                  <View
                    class="rounded-lg overflow-hidden"
                    style={{ width: 120, height: 34, backgroundColor: C.fillLight, borderWidth: 1, borderColor: C.borderStrong }}
                  >
                    <Input
                      testID="fanpai-cost"
                      accessibilityLabel="鸡腿"
                      value={costText()}
                      onChange={(event) => {
                        const digits = event.value.replace(/\D/g, "").slice(0, 9);
                        costText.set(digits);
                      }}
                      placeholder={String(Math.max(1, minimum()))}
                      style={{
                        flex: 1,
                        height: 32,
                        paddingLeft: 10,
                        paddingRight: 10,
                        fontSize: 13,
                        color: C.text,
                      }}
                    />
                  </View>
                  <Text style={{ fontSize: 11, color: C.placeholder }}>{`最低 ${minimum()} 个鸡腿`}</Text>
                </View>
              </View>
            </View>
          </If>
        </Scroll>

        {/* 底部操作条 */}
        <View
          class="flex-row items-center justify-end"
          style={{
            flexShrink: 0,
            gap: 8,
            paddingLeft: 20,
            paddingRight: 20,
            paddingTop: 11,
            paddingBottom: 12,
            borderTopWidth: 1,
            borderTopColor: "rgba(116,103,199,0.06)",
          }}
        >
          <Button
            testID="fanpai-cancel"
            accessibilityLabel="fanpai-cancel"
            disabled={submitting()}
            onPress={close}
            class="items-center justify-center rounded-full"
            style={{
              paddingLeft: 18,
              paddingRight: 18,
              paddingTop: 7,
              paddingBottom: 7,
              backgroundColor: C.fill,
              opacity: submitting() ? 0.5 : 1,
            }}
          >
            <Text style={{ fontSize: 12.5, fontWeight: 600, color: C.regular }}>取消</Text>
          </Button>
          <Button
            testID="fanpai-submit"
            accessibilityLabel="fanpai-submit"
            disabled={!canSubmit()}
            onPress={submit}
            class="items-center justify-center rounded-full"
            hoverStyle={canSubmit() ? { backgroundColor: "#d61f7f" } : undefined}
            style={{
              paddingLeft: 20,
              paddingRight: 20,
              paddingTop: 7,
              paddingBottom: 7,
              backgroundColor: canSubmit() ? C.pink : "#f3d1e2",
            }}
          >
            <Text style={{ fontSize: 12.5, fontWeight: 600, color: "#ffffff" }}>
              {submitting() ? "提交中…" : "提问"}
            </Text>
          </Button>
        </View>

        {/* 右上关闭 */}
        <Button
          testID="fanpai-close"
          accessibilityLabel="关闭"
          disabled={submitting()}
          onPress={close}
          class="items-center justify-center rounded-full"
          style={{
            position: "absolute",
            right: 14,
            top: 13,
            width: 28,
            height: 28,
            borderRadius: 999,
            backgroundColor: C.fill,
            opacity: submitting() ? 0.4 : 1,
          }}
        >
          <Image src={UI_ICONS.close} style={{ width: 13, height: 13, tintColor: C.secondary }} />
        </Button>

        {/* 确认提问（对齐旧版 ElMessageBox.confirm） */}
        <If when={confirming()}>
          <View
            class="items-center justify-center"
            style={{ position: "absolute", left: 0, top: 0, right: 0, bottom: 0, backgroundColor: "rgba(20,16,36,0.32)" }}
          >
            <View
              testID="fanpai-confirm-dialog"
              style={{
                width: Math.min(420, dialogWidth() - 48),
                paddingLeft: 20,
                paddingRight: 20,
                paddingTop: 18,
                paddingBottom: 16,
                gap: 12,
                borderRadius: 16,
                backgroundColor: C.bg,
                borderWidth: 1,
                borderColor: C.border,
                boxShadow: [{ x: 0, y: 18, blur: 48, spread: 0, color: "rgba(15,12,30,0.24)" }],
              }}
            >
              <Text style={{ fontSize: 15, fontWeight: 600, color: C.text }}>确认提问</Text>
              <Text style={{ fontSize: 13, lineHeight: 21, color: C.secondary }}>{confirmText()}</Text>
              <View class="flex-row items-center justify-end" style={{ gap: 10, marginTop: 2 }}>
                <Button
                  testID="fanpai-confirm-cancel"
                  accessibilityLabel="fanpai-confirm-cancel"
                  onPress={() => confirming.set(false)}
                  class="rounded-full"
                  style={{ paddingLeft: 16, paddingRight: 16, paddingTop: 7, paddingBottom: 7, backgroundColor: C.fill }}
                >
                  <Text style={{ fontSize: 12, fontWeight: 600, color: C.regular }}>取消</Text>
                </Button>
                <Button
                  testID="fanpai-confirm-ok"
                  accessibilityLabel="fanpai-confirm-ok"
                  onPress={() => { void confirmSubmit(); }}
                  class="rounded-full"
                  style={{ paddingLeft: 16, paddingRight: 16, paddingTop: 7, paddingBottom: 7, backgroundColor: C.pink }}
                >
                  <Text style={{ fontSize: 12, fontWeight: 600, color: "#ffffff" }}>确定</Text>
                </Button>
              </View>
            </View>
          </View>
        </If>
      </View>
    </Dialog>
  );
}
