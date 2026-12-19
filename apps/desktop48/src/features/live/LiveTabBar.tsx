import { Image, Text, View, effect, signal } from "nsh";
import { Button } from "../../shared/ui/button";
import { MOTION_SURFACE } from "../../shared/ui/chrome";
import { UI_ICONS } from "../../shared/ui/icons";
import type { AppStore } from "../../app/store";
import { bilibiliEnabled, refreshBilibiliAccess } from "./bilibili-access";

export type LiveTabKey = "live" | "playback" | "bilibili";

export function LiveTabBar(props: {
  store: AppStore;
  active: () => LiveTabKey;
  pageActive?: () => boolean;
  onOpenLive: () => void;
  onOpenReplays: () => void;
  onOpenBilibili: () => void;
  onRefresh: () => void;
}) {
  const hoveredTab = signal<LiveTabKey | "">("");
  const activeTab = (): LiveTabKey => props.active();
  let lastActiveTab: LiveTabKey | "" = "";
  let lastPageActive = false;
  let lastTabPressKey: LiveTabKey | "" = "";
  let lastTabPressAt = 0;

  effect(() => {
    const active = activeTab();
    const pageActive = props.pageActive ? props.pageActive() : true;
    if (active === lastActiveTab && pageActive === lastPageActive) return;
    lastActiveTab = active;
    lastPageActive = pageActive;
    if (pageActive) void refreshBilibiliAccess(props.store);
  });

  const tabBase = {
    height: 32,
    gap: 6,
    paddingLeft: 15,
    paddingRight: 15,
    borderRadius: 999,
  } as const;

  function iconFor(key: LiveTabKey, selected: boolean, hovered: boolean, tint: string) {
    if (key === "bilibili") {
      return (
        <View
          class="items-center justify-center"
          style={{ width: 14, height: 14, borderRadius: 999, backgroundColor: selected ? "#ffffff" : "#00a1d6" }}
        >
          <Text style={{ fontSize: 9, fontWeight: 700, lineHeight: 11, color: selected ? "#00a1d6" : "#ffffff" }}>B</Text>
        </View>
      );
    }
    const icon = key === "playback" ? UI_ICONS.dockFilm : UI_ICONS.dockLive;
    return <Image src={icon} style={{ width: 14, height: 14, tintColor: selected ? "#ffffff" : hovered ? tint : "#68617c" }} />;
  }

  function handleTabPress(key: LiveTabKey) {
    const now = Date.now();
    if (key === activeTab() && key === lastTabPressKey && now - lastTabPressAt <= 350) {
      lastTabPressAt = 0;
      lastTabPressKey = "";
      props.onRefresh();
      return;
    }
    lastTabPressKey = key;
    lastTabPressAt = now;
    if (key === activeTab()) return;
    if (key === "live") props.onOpenLive();
    else if (key === "playback") props.onOpenReplays();
    else props.onOpenBilibili();
  }

  function TabButton(props: {
    tab: LiveTabKey;
    label: string;
    color: string;
    onPress: () => void;
    testID: string;
  }) {
    const selected = () => activeTab() === props.tab;
    const hovered = () => hoveredTab() === props.tab;
    return (
      <Button
        testID={props.testID}
        accessibilityLabel={props.testID}
        onPress={props.onPress}
        onMouseEnter={() => hoveredTab.set(props.tab)}
        onMouseLeave={() => { if (hoveredTab() === props.tab) hoveredTab.set(""); }}
        class={`flex-row items-center justify-center ${MOTION_SURFACE}`}
        style={{
          ...tabBase,
          backgroundColor: selected()
            ? props.color
            : hovered() ? "rgba(116,103,199,0.11)" : "transparent",
          backgroundImage: selected()
            ? props.tab === "bilibili"
              ? "linear-gradient(135deg, #34c6ed, #00a1d6)"
              : "linear-gradient(135deg, #8a7ed6, #7467c7)"
            : undefined,
          boxShadow: selected()
            ? [{ x: 0, y: 2, blur: 8, spread: -2, color: props.tab === "bilibili" ? "rgba(0,161,214,0.36)" : "rgba(116,103,199,0.36)" }]
            : undefined,
        }}
      >
        {iconFor(props.tab, selected(), hovered(), "#564aa6")}
        <Text
          style={{
            fontSize: 13.5,
            fontWeight: selected() ? 600 : 500,
            lineHeight: 18,
            color: selected() ? "#ffffff" : hovered() ? "#564aa6" : "#68617c",
          }}
        >
          {props.label}
        </Text>
      </Button>
    );
  }

  return (
    <View
      testID="live-tab-bar"
      class="flex-row items-center"
      style={{
        position: "absolute",
        left: 12,
        top: 12,
        zIndex: 6,
        gap: 3,
        padding: 4,
        borderRadius: 999,
        backgroundColor: "rgba(255,255,255,0.84)",
        borderWidth: 1,
        borderColor: "rgba(116,103,199,0.10)",
        backdropFilter: "blur(18px) saturate(165%)",
        boxShadow: [{ x: 0, y: 6, blur: 20, spread: 0, color: "rgba(55,42,108,0.09)" }],
      }}
    >
      <TabButton
        tab="live"
        label="直播"
        color="#7467c7"
        testID="live-tab-live"
        onPress={() => handleTabPress("live")}
      />
      <TabButton
        tab="playback"
        label="回放"
        color="#7467c7"
        testID="live-tab-replay"
        onPress={() => handleTabPress("playback")}
      />
      <If when={bilibiliEnabled()}>
        <TabButton
          tab="bilibili"
          label="Bilibili"
          color="#00a1d6"
          testID="live-tab-bilibili"
          onPress={() => handleTabPress("bilibili")}
        />
      </If>
    </View>
  );
}
