import { Image, Scroll, Text, View, signal, effect } from "nsh";
import type { GiftPendingReview, GiftQuantities, LiveGift, LiveGiftCatalog, RoomGiftCatalog } from "desktop48-native";
import type { AppStore } from "../../app/store";
import { Button } from "../../shared/ui/button";
import { UI_ICONS } from "../../shared/ui/icons";
import { showToast } from "../../shared/ui/toast";

export interface GiftPanelProps {
  store: AppStore;
  /** live = 个人直播礼物；room = 房间礼物（收礼人固定房主）。 */
  kind: "live" | "room";
  liveId?: string;
  channelId?: string;
  account: string;
  memberName?: string;
  canSend: boolean;
  onClose: () => void;
  onSent?: (balance?: number) => void;
}

function errorText(caught: unknown): string {
  return caught instanceof Error ? caught.message : String(caught);
}

/** 直播 / 房间送礼面板：礼物目录、数量选择、余额校验、理性消费提醒与待核对锁定。 */
export function GiftPanel(props: GiftPanelProps) {
  const loading = signal(true);
  const error = signal("");
  const catalog = signal<LiveGiftCatalog | RoomGiftCatalog | null>(null);
  const pending = signal<GiftPendingReview | null>(null);
  const balance = signal<number | null>(null);
  const selectedId = signal("");
  const selectedPocket = signal(false);
  const quantities = signal<GiftQuantities | null>(null);
  const quantity = signal(1);
  const sending = signal(false);
  const reminder = signal("");
  const pendingConfirm = signal(false);
  const dismissToday = signal(false);
  let disposed = false;
  let selectSeq = 0;

  const gifts = (): LiveGift[] => catalog()?.gifts ?? [];
  const selectedGift = (): LiveGift | null => {
    const id = selectedId();
    const pocket = selectedPocket();
    return gifts().find((gift) => gift.id === id && gift.pocket === pocket) ?? null;
  };
  const memberName = (): string => catalog()?.memberName || props.memberName || "主播";
  const maxQuantity = (): number => props.kind === "live" ? 999 : 100;

  async function load() {
    loading.set(true);
    error.set("");
    try {
      const nextPending = await props.store.gifts.review(props.account);
      if (disposed) return;
      pending.set(nextPending);
      const nextCatalog = props.kind === "live"
        ? await props.store.gifts.liveCatalog(props.liveId ?? "")
        : await props.store.gifts.roomCatalog(props.channelId ?? "");
      if (disposed) return;
      catalog.set(nextCatalog);
      void props.store.gifts.liveBalance(props.account).then((value) => {
        if (!disposed) balance.set(value);
      }).catch(() => undefined);
      const first = nextCatalog.gifts.find((gift) => gift.restriction === "") ?? nextCatalog.gifts[0];
      if (first) await selectGift(first);
    } catch (caught) {
      if (!disposed) error.set(errorText(caught));
    } finally {
      if (!disposed) loading.set(false);
    }
  }

  async function selectGift(gift: LiveGift) {
    const seq = ++selectSeq;
    selectedId.set(gift.id);
    selectedPocket.set(gift.pocket);
    pendingConfirm.set(false);
    reminder.set("");
    error.set("");
    quantities.set(null);
    let limits: GiftQuantities;
    try {
      limits = props.kind === "live"
        ? await props.store.gifts.liveQuantities(gift.id)
        : await props.store.gifts.roomQuantities(gift.id);
    } catch {
      if (disposed || seq !== selectSeq) return;
      quantities.set(null);
      error.set("礼物数量规则加载失败，请重新选择");
      return;
    }
    if (disposed || seq !== selectSeq) return;
    quantities.set(limits);
    quantity.set(limits.choices[0] ?? 1);
  }

  function quantityIssue(gift: LiveGift): string {
    const count = quantity();
    if (gift.restriction) return gift.restriction;
    const limits = quantities();
    if (!limits) return "正在加载礼物数量规则";
    if (!Number.isInteger(count) || count < 1 || count > maxQuantity()) return `请输入 1–${maxQuantity()} 的整数`;
    if (!limits.custom && !limits.choices.includes(count)) return "请选择可赠送的数量";
    if (!gift.pocket) {
      if (balance() === null) return "暂时无法确认鸡腿余额，请稍后重试";
      if (count * gift.price > balance()!) return "鸡腿不足，请在口袋48 App 内充值";
    } else if (count > gift.stock) {
      return "背包库存不足";
    }
    return "";
  }

  async function submitSend() {
    const gift = selectedGift();
    if (!gift || sending() || pending() !== null) return;
    const issue = quantityIssue(gift);
    if (issue) {
      error.set(issue);
      return;
    }
    sending.set(true);
    error.set("");
    try {
      if (!pendingConfirm()) {
        try {
          const text = await props.store.gifts.consumeReminder(props.account);
          if (disposed) return;
          if (text) {
            reminder.set(text);
            pendingConfirm.set(true);
            return;
          }
        } catch {
          // 提醒接口失败不阻断赠送。
        }
      }
      const count = quantity();
      const result = props.kind === "live"
        ? await props.store.gifts.sendLive({
          liveId: props.liveId ?? "",
          memberId: catalog()?.memberId ?? "",
          account: props.account,
          giftId: gift.id,
          name: gift.name,
          pocket: gift.pocket,
          price: gift.price,
          quantity: count,
        })
        : await props.store.gifts.sendRoom({
          channelId: props.channelId ?? "",
          memberId: catalog()?.memberId ?? "",
          account: props.account,
          giftId: gift.id,
          name: gift.name,
          pocket: gift.pocket,
          price: gift.price,
          quantity: count,
        });
      if (disposed) return;
      if (pendingConfirm() && dismissToday()) {
        void props.store.gifts.rememberConsumeReminder(props.account).catch(() => undefined);
      }
      pendingConfirm.set(false);
      if (result.status === "sent") {
        showToast(`已赠送 ${count} ×「${gift.name}」`, "success");
        if (result.balance !== undefined && result.balance !== null) balance.set(result.balance);
        props.onSent?.(result.balance ?? undefined);
        props.onClose();
        return;
      }
      if (result.pendingReview) pending.set(result.pendingReview);
      error.set("赠送结果待确认，请到口袋48 App 核对送礼记录与余额后再解除限制");
    } catch (caught) {
      if (!disposed) error.set(errorText(caught));
    } finally {
      if (!disposed) sending.set(false);
    }
  }

  async function clearReview() {
    const item = pending();
    if (!item || sending()) return;
    try {
      await props.store.gifts.clearReview(props.account, item.id);
      if (disposed) return;
      pending.set(null);
      error.set("");
    } catch (caught) {
      if (!disposed) error.set(errorText(caught));
    }
  }

  effect(() => {
    void load();
    return () => { disposed = true; };
  });

  return (
    <View testID="gift-panel" class="rounded-2xl" style={{ width: 360, maxHeight: 560, backgroundColor: "#ffffff", borderWidth: 1, borderColor: "#e8e3f4", overflow: "hidden", boxShadow: [{ x: 0, y: 16, blur: 36, spread: -10, color: "rgba(36,26,74,0.35)" }] }}>
      <View class="flex-row items-center" style={{ gap: 8, paddingLeft: 14, paddingRight: 10, paddingTop: 11, paddingBottom: 10, borderBottomWidth: 1, borderBottomColor: "#ece7f7" }}>
        <View class="items-center justify-center rounded-full" style={{ width: 28, height: 28, backgroundColor: "rgba(229,160,13,0.16)" }}>
          <Image src={UI_ICONS.dockElections} style={{ width: 15, height: 15, tintColor: "#c08309" }} />
        </View>
        <View class="flex-1 min-w-0" style={{ gap: 1 }}>
          <Text style={{ fontSize: 13.5, fontWeight: 600, color: "#1f1b2e" }}>{props.kind === "live" ? "送礼物" : "房间送礼"}</Text>
          <Text style={{ fontSize: 10.5, color: "#68617c", numberOfLines: 1 }}>{`${memberName()}${balance() !== null ? ` · 鸡腿 ${balance()}` : ""}`}</Text>
        </View>
        <Button testID="gift-panel-close" accessibilityLabel="关闭礼物面板" onPress={props.onClose} class="items-center justify-center rounded-full" style={{ width: 24, height: 24, backgroundColor: "#f3f1fa" }}>
          <Image src={UI_ICONS.close} style={{ width: 10, height: 10, tintColor: "#68617c" }} />
        </Button>
      </View>

      <Scroll style={{ maxHeight: 470 }} contentStyle={{ paddingLeft: 12, paddingRight: 12, paddingTop: 10, paddingBottom: 12, gap: 10 }}>
        <If when={error() !== ""}>
          <View testID="gift-panel-error" class="rounded-xl" style={{ padding: 9, backgroundColor: "#fff1f2", borderWidth: 1, borderColor: "#fecdd3" }}>
            <Text style={{ fontSize: 11.5, lineHeight: 17, color: "#be123c" }}>{error()}</Text>
          </View>
        </If>
        <If when={pending() !== null}>
          <View testID="gift-pending-review" class="rounded-xl gap-2" style={{ padding: 10, backgroundColor: "#fff6e7", borderWidth: 1, borderColor: "#f3dca6" }}>
            <Text style={{ fontSize: 12, fontWeight: 600, color: "#7c5a18" }}>赠送结果待确认</Text>
            <Text style={{ fontSize: 11, lineHeight: 17, color: "#7c5a18" }}>{`${pending()!.giftName} × ${pending()!.quantity}（${pending()!.memberName}）`}</Text>
            <Text style={{ fontSize: 10.5, lineHeight: 16, color: "#8a6208" }}>请先在口袋48 App 核对送礼记录和余额，再解除限制。</Text>
            <Button testID="gift-clear-review" accessibilityLabel="我已核对，解除限制" disabled={sending()} onPress={() => { void clearReview(); }} class="rounded-lg" style={{ paddingTop: 6, paddingBottom: 6, backgroundColor: "#e5a00d" }}>
              <Text style={{ fontSize: 11.5, fontWeight: 600, color: "#ffffff", textAlign: "center" }}>我已核对，解除限制</Text>
            </Button>
          </View>
        </If>
        <If when={loading()}>
          <Text style={{ fontSize: 12, color: "#8e87a3", textAlign: "center", paddingTop: 20, paddingBottom: 20 }}>正在加载礼物…</Text>
        </If>
        <If when={!loading() && error() === "" && catalog() !== null && (catalog()!.verificationIssue !== "")}>
          <View class="rounded-xl" style={{ padding: 10, backgroundColor: "#fff1f2", borderWidth: 1, borderColor: "#fecdd3" }}>
            <Text style={{ fontSize: 11.5, lineHeight: 17, color: "#be123c" }}>{catalog()!.verificationIssue}</Text>
          </View>
        </If>
        <If when={!loading() && catalog() !== null && catalog()!.verificationIssue === ""}>
          <View class="flex-row flex-wrap" style={{ gap: 6 }}>
            {gifts().map((gift) => {
              const active = selectedId() === gift.id && selectedPocket() === gift.pocket;
              const disabled = gift.restriction !== "" || (gift.pocket ? gift.stock < 1 : false);
              return (
                <Button
                  testID={`gift-item-${gift.id}-${gift.pocket ? "pocket" : "paid"}`}
                  accessibilityLabel={gift.name}
                  disabled={disabled || sending()}
                  onPress={() => { if (!disabled) void selectGift(gift); }}
                  class="items-center gap-1 rounded-xl"
                  style={{ width: 100, paddingLeft: 4, paddingRight: 4, paddingTop: 8, paddingBottom: 7, backgroundColor: active ? "rgba(229,160,13,0.14)" : "#faf8fd", borderWidth: 1, borderColor: active ? "#e5a00d" : "#eee9f8", opacity: disabled ? 0.5 : 1 }}
                >
                  <View class="items-center justify-center overflow-hidden rounded-lg" style={{ width: 44, height: 44, backgroundColor: "#f1effb" }}>
                    {gift.image !== "" ? <Image src={gift.image} style={{ width: 42, height: 42, objectFit: "contain" }} /> : <Image src={UI_ICONS.dockElections} style={{ width: 22, height: 22, tintColor: "#c08309" }} />}
                  </View>
                  <Text style={{ fontSize: 11, fontWeight: active ? 600 : 400, color: active ? "#8a6208" : "#1f1b2e", textAlign: "center", numberOfLines: 1 }}>{gift.name}</Text>
                  <Text style={{ fontSize: 9.5, color: "#8e87a3", textAlign: "center", numberOfLines: 1 }}>{gift.restriction || (gift.pocket ? `库存 ${gift.stock}` : `${gift.price} 鸡腿`)}</Text>
                </Button>
              );
            })}
          </View>

          <If when={selectedGift() !== null}>
            <View class="rounded-xl gap-2" style={{ padding: 10, backgroundColor: "#faf8fd", borderWidth: 1, borderColor: "#eee9f8" }}>
              <View class="flex-row items-center justify-between">
                <Text style={{ fontSize: 12, fontWeight: 600, color: "#1f1b2e" }}>{`${selectedGift()!.name}${selectedGift()!.pocket ? "（背包）" : ` × ${quantity()}`}`}</Text>
                <Text style={{ fontSize: 11, color: "#8a6208" }}>{selectedGift()!.pocket ? "" : `共 ${quantity() * selectedGift()!.price} 鸡腿`}</Text>
              </View>
              <If when={quantities() !== null}>
                <View class="flex-row flex-wrap items-center" style={{ gap: 5 }}>
                  {(quantities()!.choices.length > 0 ? quantities()!.choices : [1]).slice(0, 8).map((choice) => (
                    <Button
                      accessibilityLabel={`数量 ${choice}`}
                      disabled={sending()}
                      onPress={() => quantity.set(choice)}
                      class="items-center justify-center rounded-lg"
                      style={{ minWidth: 38, paddingLeft: 7, paddingRight: 7, paddingTop: 5, paddingBottom: 5, backgroundColor: quantity() === choice ? "#e5a00d" : "#ffffff", borderWidth: 1, borderColor: quantity() === choice ? "#e5a00d" : "#e8e3f4" }}
                    >
                      <Text style={{ fontSize: 11, fontWeight: 600, color: quantity() === choice ? "#ffffff" : "#433d57" }}>{choice}</Text>
                    </Button>
                  ))}
                </View>
              </If>
              <If when={quantities()?.custom === true}>
                <View class="flex-row items-center" style={{ gap: 6 }}>
                  <Button accessibilityLabel="减少数量" disabled={sending() || quantity() <= 1} onPress={() => quantity.set(Math.max(1, quantity() - 1))} class="items-center justify-center rounded-lg" style={{ width: 30, height: 30, backgroundColor: "#ffffff", borderWidth: 1, borderColor: "#e8e3f4" }}>
                    <Text style={{ fontSize: 15, fontWeight: 600, color: "#433d57" }}>−</Text>
                  </Button>
                  <Text testID="gift-quantity" style={{ minWidth: 34, fontSize: 12, fontWeight: 600, color: "#1f1b2e", textAlign: "center" }}>{quantity()}</Text>
                  <Button accessibilityLabel="增加数量" disabled={sending() || quantity() >= maxQuantity()} onPress={() => quantity.set(Math.min(maxQuantity(), quantity() + 1))} class="items-center justify-center rounded-lg" style={{ width: 30, height: 30, backgroundColor: "#ffffff", borderWidth: 1, borderColor: "#e8e3f4" }}>
                    <Text style={{ fontSize: 15, fontWeight: 600, color: "#433d57" }}>＋</Text>
                  </Button>
                  <Text style={{ flex: 1, fontSize: 10, color: "#9a94ab" }}>自定义 1–{maxQuantity()}</Text>
                </View>
              </If>
            </View>
          </If>

          <If when={pendingConfirm() && reminder() !== ""}>
            <View testID="gift-consume-reminder" class="rounded-xl gap-2" style={{ padding: 10, backgroundColor: "#fff6e7", borderWidth: 1, borderColor: "#f3dca6" }}>
              <Text style={{ fontSize: 11.5, fontWeight: 600, lineHeight: 17, color: "#7c5a18" }}>{reminder()}</Text>
              <View class="flex-row items-center gap-2">
                <Button accessibilityLabel="今日不再提醒" onPress={() => dismissToday.set(!dismissToday())} class="flex-row items-center gap-1" style={{ backgroundColor: "transparent" }}>
                  <View class="items-center justify-center rounded" style={{ width: 14, height: 14, borderRadius: 3, backgroundColor: dismissToday() ? "#e5a00d" : "#ffffff", borderWidth: 1, borderColor: "#e5a00d" }}>
                    {dismissToday() ? <Text style={{ fontSize: 9, color: "#ffffff" }}>✓</Text> : null}
                  </View>
                  <Text style={{ fontSize: 10.5, color: "#7c5a18" }}>今日不再提醒</Text>
                </Button>
                <Button testID="gift-confirm-send" accessibilityLabel="确认赠送" disabled={sending()} onPress={() => { void submitSend(); }} class="rounded-lg" style={{ marginLeft: "auto", paddingLeft: 12, paddingRight: 12, paddingTop: 6, paddingBottom: 6, backgroundColor: "#e5a00d" }}>
                  <Text style={{ fontSize: 11.5, fontWeight: 600, color: "#ffffff" }}>{sending() ? "赠送中…" : "确认赠送"}</Text>
                </Button>
              </View>
            </View>
          </If>

          <If when={!pendingConfirm()}>
            <Button
              testID="gift-send"
              accessibilityLabel="赠送"
              disabled={!props.canSend || sending() || pending() !== null || selectedGift() === null || quantityIssue(selectedGift()!) !== ""}
              onPress={() => { void submitSend(); }}
              class="items-center justify-center rounded-xl"
              style={{ height: 40, backgroundColor: !props.canSend || sending() || pending() !== null || selectedGift() === null || quantityIssue(selectedGift()!) !== "" ? "#d8d2c4" : "linear-gradient(135deg, #f0b43c, #e5a00d)" }}
            >
              <Text style={{ fontSize: 13, fontWeight: 600, color: "#ffffff" }}>{sending() ? "赠送中…" : `赠送（${selectedGift()?.pocket ? `库存 ${selectedGift()!.stock}` : `${quantity() * (selectedGift()?.price ?? 0)} 鸡腿`}）`}</Text>
            </Button>
          </If>
          <Text style={{ fontSize: 10, lineHeight: 15, color: "#9a94ab" }}>理性消费，量力而行。赠送结果不明时会先锁定本账号的赠送入口，请到口袋48 App 核对后再解除。</Text>
        </If>
      </Scroll>
    </View>
  );
}
