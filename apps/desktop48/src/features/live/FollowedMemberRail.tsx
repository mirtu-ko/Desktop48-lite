import { Image, Scroll, Text, View, effect, signal, windowSize, type ScrollRef } from "nsh";
import { rgbaColor } from "../members/member-view";
import { Button } from "../../shared/ui/button";
import { MOTION_SURFACE } from "../../shared/ui/chrome";
import { UI_ICONS } from "../../shared/ui/icons";
import { followedRailLabel, layoutFollowedRail, type FollowedRailItem } from "./followed-members";
import type { FollowedMemberEntry } from "./followed-members";

const ACCENT = "#e5a00d";
const TRACK_GAP = 5;
const CHIP_SIZE = 32;

/**
 * 回放页的关注成员快速筛选条：一排圆形头像，点击只看某人的回放，再次点击同一项取消筛选。
 *
 * 纯展示组件：成员条目由 LivePage 从快照派生；选中态与右上角级联筛选共用同一个筛选轴。
 * 贴在右上角筛选器左侧，宽度自适应：内容短时贴合内容，长了先横向滚动并渐隐两端。
 * 条目默认只放在役成员，暂休 / 退团 / 荣誉毕业生收进「+N」折叠区。
 */
export function FollowedMemberRail(props: {
  members: () => FollowedMemberEntry[];
  activeUserId: () => string | null;
  onSelect: (userId: string) => void;
}) {
  const expanded = signal(false);
  const fadeLeft = signal(false);
  const fadeRight = signal(false);
  const failedAvatars = signal<Set<string>>(new Set<string>());
  let trackRef: ScrollRef | undefined;
  let scrollPosition = 0;
  let viewportWidth = 0;
  let contentWidth = 0;

  const layout = () => layoutFollowedRail(props.members(), props.activeUserId(), expanded());

  const railMaxWidth = (): number => Math.max(120, Math.min(520, windowSize().width - 640));

  function estimatedContentWidth(items: readonly FollowedRailItem[]): number {
    let width = 4;
    for (const item of items) {
      if (item.divider) width += 1 + 4 + TRACK_GAP;
      width += CHIP_SIZE + TRACK_GAP;
    }
    return Math.max(0, width - TRACK_GAP);
  }

  function trackWidth(): number {
    const current = layout();
    const reserve = 20 + (current.collapsible ? 52 : 0) + 6;
    const room = Math.max(CHIP_SIZE, railMaxWidth() - reserve);
    return Math.max(CHIP_SIZE, Math.min(room, estimatedContentWidth(current.items)));
  }

  function updateFade() {
    const left = scrollPosition > 2;
    const right = viewportWidth > 0 && scrollPosition + viewportWidth < contentWidth - 2;
    if (fadeLeft() !== left) fadeLeft.set(left);
    if (fadeRight() !== right) fadeRight.set(right);
  }

  function handleScroll(event: {
    offset: { x: number };
    size: { width: number };
    contentSize: { width: number };
  }) {
    scrollPosition = Math.max(0, event.offset.x);
    viewportWidth = event.size.width;
    contentWidth = event.contentSize.width;
    updateFade();
  }

  function maskImage(): string | undefined {
    const left = fadeLeft();
    const right = fadeRight();
    if (left && right) {
      return "linear-gradient(to right, transparent, #000 14px, #000 calc(100% - 14px), transparent)";
    }
    if (left) return "linear-gradient(to right, transparent, #000 14px)";
    if (right) return "linear-gradient(to right, #000 calc(100% - 14px), transparent)";
    return undefined;
  }

  function revealActive() {
    const active = props.activeUserId();
    if (!active) return;
    const items = layout().items;
    const index = items.findIndex((item) => item.member.userId === active);
    if (index < 0 || viewportWidth <= 0) return;
    let offset = 2;
    for (let cursor = 0; cursor < index; cursor += 1) {
      const item = items[cursor];
      if (item.divider) offset += 1 + 4 + TRACK_GAP;
      offset += CHIP_SIZE + TRACK_GAP;
    }
    const chipEnd = offset + CHIP_SIZE;
    if (offset < scrollPosition + 2) {
      try {
        trackRef?.scrollTo({ x: Math.max(0, offset - 2), animated: false });
      } catch {
        // 轨道尚未挂载
      }
    } else if (chipEnd > scrollPosition + viewportWidth - 2) {
      try {
        trackRef?.scrollTo({ x: Math.max(0, chipEnd - viewportWidth + 2), animated: false });
      } catch {
        // 轨道尚未挂载
      }
    }
  }

  function markAvatarFailed(url: string) {
    if (!url || failedAvatars().has(url)) return;
    const next = new Set(failedAvatars());
    next.add(url);
    failedAvatars.set(next);
  }

  function toggleExpanded() {
    expanded.set(!expanded());
    setTimeout(() => {
      updateFade();
      revealActive();
    }, 0);
  }

  function handleWheel(event: { delta: { x: number; y: number } }) {
    if (contentWidth <= viewportWidth) return;
    const delta = event.delta.y + event.delta.x;
    if (!delta) return;
    const next = Math.max(0, Math.min(contentWidth - viewportWidth, scrollPosition + delta));
    try {
      trackRef?.scrollTo({ x: next, animated: false });
    } catch {
      // 轨道尚未挂载
    }
  }

  effect(() => {
    // 读取成员列表与展开态，列表变化后重算渐隐并滚到当前选中项。
    const items = layout().items;
    void items.length;
    const timer = setTimeout(() => {
      updateFade();
      revealActive();
    }, 0);
    return () => clearTimeout(timer);
  });

  effect(() => {
    const active = props.activeUserId();
    if (!active) return;
    const timer = setTimeout(revealActive, 0);
    return () => clearTimeout(timer);
  });

  function Chip(propsItem: { item: FollowedRailItem }) {
    const member = (): FollowedMemberEntry => propsItem.item.member;
    const active = (): boolean => member().userId === props.activeUserId();
    const avatar = (): string => member().avatar;
    const color = (): string => member().color;
    const showImage = (): boolean => avatar() !== "" && !failedAvatars().has(avatar());
    const label = (): string => followedRailLabel(member(), props.activeUserId());
    return (
      <View class="flex-row items-center" style={{ flexShrink: 0 }}>
        <If when={propsItem.item.divider}>
          <View style={{ width: 1, height: 16, marginLeft: 2, marginRight: 2, backgroundColor: "#e8e3f4" }} />
        </If>
        <Button
          testID={`followed-rail-chip-${member().userId}`}
          accessibilityLabel={label()}
          role="button"
          selected={active()}
          onPress={() => props.onSelect(member().userId)}
          class={`items-center justify-center rounded-full ${MOTION_SURFACE}`}
          hoverStyle={{ backgroundColor: "rgba(229,160,13,0.14)", opacity: 1 }}
          style={{
            width: CHIP_SIZE,
            height: CHIP_SIZE,
            padding: 0,
            borderRadius: 999,
            backgroundColor: active() ? "rgba(229,160,13,0.22)" : "transparent",
            opacity: active() ? 1 : member().active ? 1 : 0.62,
          }}
        >
          <View style={{ position: "relative", width: 28, height: 28 }}>
            <View
              class="items-center justify-center overflow-hidden"
              style={{
                width: 28,
                height: 28,
                borderRadius: 999,
                backgroundColor: color() ? rgbaColor(color(), 0.12) : "#f1effb",
                boxShadow: active()
                  ? [
                      { x: 0, y: 0, blur: 0, spread: 1, color: "#f6f4fc" },
                      { x: 0, y: 0, blur: 0, spread: 2, color: ACCENT },
                    ]
                  : [
                      {
                        x: 0,
                        y: 0,
                        blur: 0,
                        spread: 1,
                        color: color() ? rgbaColor(color(), 0.45) : "rgba(116,103,199,0.2)",
                      },
                    ],
              }}
            >
              <If when={!showImage()}>
                <Text
                  style={{
                    fontSize: 12,
                    fontWeight: 600,
                    color: color() || "#7467c7",
                  }}
                >
                  {Array.from(member().name.trim())[0] || "?"}
                </Text>
              </If>
              <If when={showImage()}>
                <Image
                  src={avatar()}
                  onError={() => markAvatarFailed(avatar())}
                  style={{ width: 28, height: 28, borderRadius: 999, objectFit: "cover" }}
                />
              </If>
            </View>
            <If when={active()}>
              <View
                testID={`followed-rail-clear-${member().userId}`}
                class="items-center justify-center"
                style={{
                  position: "absolute",
                  right: -2,
                  bottom: -2,
                  width: 12,
                  height: 12,
                  borderRadius: 999,
                  backgroundColor: ACCENT,
                  borderWidth: 1.5,
                  borderColor: "rgba(246,244,252,0.94)",
                }}
              >
                <Image src={UI_ICONS.close} style={{ width: 7, height: 7, tintColor: "#ffffff" }} />
              </View>
            </If>
          </View>
        </Button>
      </View>
    );
  }

  return (
    <View
      testID="followed-member-rail"
      class="flex-row items-center"
      style={{
        flexShrink: 0,
        gap: 6,
        maxWidth: railMaxWidth(),
        padding: 4,
        borderRadius: 999,
        backgroundColor: "rgba(255,255,255,0.84)",
        borderWidth: 1,
        borderColor: "rgba(116,103,199,0.10)",
        backdropFilter: "blur(18px) saturate(165%)",
        boxShadow: [{ x: 0, y: 6, blur: 20, spread: 0, color: "rgba(55,42,108,0.09)" }],
      }}
    >
      <View
        accessibilityLabel="已关注成员"
        class="items-center justify-center"
        style={{ flexShrink: 0, paddingLeft: 4, width: 16 }}
      >
        <Image src={UI_ICONS.starFilled} style={{ width: 12, height: 12, tintColor: ACCENT }} />
      </View>

      <Scroll
        ref={(node) => {
          trackRef = node ?? undefined;
        }}
        horizontal
        scrollbar={false}
        onScroll={handleScroll}
        onWheel={handleWheel}
        style={{ width: trackWidth(), height: CHIP_SIZE, flexShrink: 0, maskImage: maskImage() }}
        contentStyle={{
          flexDirection: "row",
          alignItems: "center",
          gap: TRACK_GAP,
          paddingLeft: 2,
          paddingRight: 2,
        }}
      >
        {layout().items.map((item) => (
          <Chip item={item} />
        ))}
      </Scroll>

      <If when={layout().collapsible}>
        <Button
          testID="followed-rail-toggle"
          accessibilityLabel={expanded() ? "收起暂休 / 退团 / 荣誉毕业生" : "展开暂休 / 退团 / 荣誉毕业生"}
          expanded={expanded()}
          onPress={toggleExpanded}
          hoverStyle={{ backgroundColor: "#f5f3fb", borderColor: "#dcd6ec" }}
          class={`flex-row items-center ${MOTION_SURFACE}`}
          style={{
            flexShrink: 0,
            gap: 3,
            height: 26,
            paddingLeft: 9,
            paddingRight: 9,
            borderRadius: 999,
            borderWidth: 1,
            borderColor: "#e8e3f4",
            backgroundColor: "transparent",
          }}
        >
          <Text style={{ fontSize: 11, lineHeight: 16, color: expanded() ? "#433d57" : "#68617c" }}>
            {expanded() ? "收起" : `+${layout().rest.length}`}
          </Text>
          <Image
            src={expanded() ? UI_ICONS.arrowUp : UI_ICONS.arrowDown}
            style={{ width: 9, height: 9, tintColor: "#68617c" }}
          />
        </Button>
      </If>
    </View>
  );
}
