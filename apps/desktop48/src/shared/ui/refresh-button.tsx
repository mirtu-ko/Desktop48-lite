/**
 * 右上角 FloatingRefreshDock 的刷新圆钮，对齐原版 FloatingRefreshDock.vue：
 * 浅紫柔底 + 深紫图标；悬停切品牌渐变、白图标与轻投影；按压轻微回弹；
 * 加载中换成旋转圆环，减少动态效果时静止。
 */
import { Image, View, signal, windowSize } from "nsh";
import { Button } from "./button";
import { UI_ICONS } from "./icons";
import { MOTION_SURFACE, SPIN_LOOP } from "./chrome";

/** 原版 fluid(28px, 32px)：随窗口高度 641..900 线性过渡，并保留 1.4x 余量。 */
function refreshButtonSize(height: number): number {
  const progress = Math.min(1.4, Math.max(0, (height - 641) / (900 - 641)));
  return 28 + 4 * progress;
}

export function FloatingRefreshButton(props: {
  accessibilityLabel: string;
  accessibilityHint?: string;
  testID?: string;
  onPress: () => void;
  disabled?: boolean;
  loading?: boolean;
}) {
  const hovered = signal(false);
  const busy = () => props.loading === true;
  const enabled = () => !props.disabled && !busy();
  const lit = () => hovered() && enabled();
  const diameter = () => refreshButtonSize(windowSize().height);

  return (
    <Button
      testID={props.testID}
      accessibilityLabel={props.accessibilityLabel}
      accessibilityHint={props.accessibilityHint}
      onPress={props.onPress}
      disabled={!enabled()}
      busy={busy()}
      onMouseEnter={() => hovered.set(true)}
      onMouseLeave={() => hovered.set(false)}
      class={`items-center justify-center rounded-full ${MOTION_SURFACE}`}
      style={{
        width: diameter(),
        height: diameter(),
        borderRadius: 999,
        backgroundColor: lit() ? "#7467c7" : "rgba(116,103,199,0.11)",
        backgroundImage: lit() ? "linear-gradient(135deg, #8a7ed6, #7467c7)" : undefined,
        borderWidth: 1,
        borderColor: "transparent",
        boxShadow: lit() ? [{ x: 0, y: 2, blur: 8, spread: -2, color: "rgba(116,103,199,0.34)" }] : undefined,
        opacity: busy() ? 0.86 : props.disabled ? 0.5 : 1,
      }}
      activeStyle={enabled() ? { transform: "scale(0.94)" } : undefined}
      focusVisibleStyle={{
        borderColor: "#7467c7",
        boxShadow: [{ x: 0, y: 0, blur: 0, spread: 3, color: "rgba(116,103,199,0.22)" }],
      }}
    >
      <If when={busy()}>
        <View
          class={SPIN_LOOP}
          style={{
            width: 15,
            height: 15,
            borderRadius: 999,
            borderWidth: 2,
            borderColor: "rgba(86,74,166,0.24)",
            borderTopColor: "#564aa6",
          }}
        />
      </If>
      <If when={!busy()}>
        <Image src={UI_ICONS.refresh} style={{ width: 15, height: 15, tintColor: lit() ? "#ffffff" : "#564aa6" }} />
      </If>
    </Button>
  );
}
