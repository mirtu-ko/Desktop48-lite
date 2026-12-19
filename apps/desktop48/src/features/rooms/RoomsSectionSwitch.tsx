import { Text, View } from "nsh";
import type { AppStore } from "../../app/store";
import { Button } from "../../shared/ui/button";
import { MOTION_SURFACE } from "../../shared/ui/chrome";
import { unreadTotal } from "./rooms-view";

/**
 * 房间 / 消息 的双页签切换条（对照旧版 `RoomsSectionSwitch.vue`）。
 *
 * 两个红点口径不同：房间用未读快照的总数，消息用最近一次会话列表里是否存在
 * unreadCount > 0——消息盒没有后台轮询，只做轻量提示。
 */
export function RoomsSectionSwitch(props: {
  store: AppStore;
  active: "rooms" | "messages";
  onOpenRooms: () => void;
  onOpenMessages: () => void;
}) {
  const roomUnreadText = (): string => {
    const count = unreadTotal(props.store.unread.snapshot());
    if (count <= 0) return "";
    return count > 99 ? "99+" : String(count);
  };

  function switchTo(target: "rooms" | "messages") {
    if (props.active === target) return;
    if (target === "rooms") props.onOpenRooms();
    else props.onOpenMessages();
  }

  function Tab(propsTab: {
    tab: "rooms" | "messages";
    label: string;
    color: string;
    deep: string;
  }) {
    const active = (): boolean => props.active === propsTab.tab;
    return (
      <Button
        testID={`rooms-section-${propsTab.tab}`}
        accessibilityLabel={`rooms-section-${propsTab.tab}`}
        role="tab"
        onPress={() => switchTo(propsTab.tab)}
        class={`flex-1 flex-row items-center justify-center ${MOTION_SURFACE}`}
        style={{
          position: "relative",
          minWidth: 0,
          gap: 5,
          paddingLeft: 10,
          paddingRight: 10,
          paddingTop: 5,
          paddingBottom: 5,
          borderRadius: 999,
          backgroundColor: active() ? "transparent" : "transparent",
          backgroundImage: active()
            ? `linear-gradient(135deg, ${propsTab.color}bd, ${propsTab.color})`
            : undefined,
          boxShadow: active()
            ? [{ x: 0, y: 3, blur: 10, spread: -4, color: `${propsTab.color}99` }]
            : undefined,
        }}
      >
        <Text
          style={{
            fontSize: 12,
            fontWeight: active() ? 600 : 500,
            lineHeight: 18,
            color: active() ? "#ffffff" : "#68617c",
          }}
        >
          {propsTab.label}
        </Text>
        <If when={propsTab.tab === "rooms" && roomUnreadText() !== ""}>
          <View
            testID="rooms-section-unread"
            class="items-center justify-center"
            style={{
              minWidth: 16,
              height: 16,
              paddingLeft: 4,
              paddingRight: 4,
              borderRadius: 999,
              backgroundColor: active() ? "#ffffff" : "#ef4444",
            }}
          >
            <Text
              style={{
                fontSize: 9,
                fontWeight: 700,
                lineHeight: 11,
                color: active() ? propsTab.deep : "#ffffff",
              }}
            >
              {roomUnreadText()}
            </Text>
          </View>
        </If>
        <If when={propsTab.tab === "messages" && props.store.messages.unread()}>
          <View
            testID="rooms-section-messages-dot"
            accessibilityLabel="有未读消息"
            style={{
              width: 6,
              height: 6,
              borderRadius: 999,
              backgroundColor: active() ? "#ffffff" : "#ef4444",
            }}
          />
        </If>
      </Button>
    );
  }

  return (
    <View
      accessibilityLabel="房间与消息切换"
      class="flex-row"
      style={{
        flexShrink: 0,
        gap: 3,
        marginLeft: 12,
        marginRight: 12,
        marginBottom: 8,
        padding: 3,
        borderRadius: 999,
        backgroundColor: "#f5f3fb",
      }}
    >
      {Tab({ tab: "rooms", label: "房间", color: "#06b6d4", deep: "#0e7490" })}
      {Tab({ tab: "messages", label: "消息", color: "#ec4899", deep: "#9d174d" })}
    </View>
  );
}
