/**
 * 项目统一 Toast：顶部居中轻提示，替代各页面各自拼的胶囊/横幅。
 *
 * - 业务侧只调 `showToast(text, kind)`；`App` 根节点只挂一处 `<ToastHost />`。
 * - 成功 / 警告 / 错误 / 信息四态共用同一套圆角、毛玻璃、描边、阴影、图标与入场动效；
 * - 浮窗等独立窗口没有 App 根节点时，直接复用 `<ToastBanner />` 保持视觉一致。
 */
import { Image, Text, View, createMotion, effect, reduceMotion, signal, type ImageAsset } from "nsh";
import { UI_ICONS } from "./icons";

export type ToastKind = "info" | "success" | "warning" | "error";

export interface ToastOptions {
  kind?: ToastKind;
  /** 毫秒；缺省按类型取 2400–3400。 */
  duration?: number;
  /** 覆盖默认类型图标（如浮窗复制链接沿用 link / pin）。 */
  icon?: ImageAsset;
}

export interface ToastState {
  id: number;
  text: string;
  kind: ToastKind;
  duration: number;
  icon?: ImageAsset;
}

const toastState = signal<ToastState | null>(null);
let nextToastId = 1;
let dismissTimer: ReturnType<typeof setTimeout> | undefined;

export function toastSnapshot(): ToastState | null {
  return toastState();
}

export function clearToast(): void {
  if (dismissTimer !== undefined) {
    clearTimeout(dismissTimer);
    dismissTimer = undefined;
  }
  if (toastState() !== null) toastState.set(null);
}

/** 弹出一条全局 toast；同文案会重置计时，新文案直接替换上一条。 */
export function showToast(text: string, kindOrOptions: ToastKind | ToastOptions = "info"): void {
  const message = String(text ?? "").trim();
  if (!message) return;
  const options: ToastOptions = typeof kindOrOptions === "string" ? { kind: kindOrOptions } : kindOrOptions;
  const kind = options.kind ?? "info";
  const duration = options.duration ?? (kind === "error" ? 3400 : kind === "warning" ? 2800 : 2400);
  toastState.set({ id: nextToastId++, text: message, kind, duration, icon: options.icon });
  if (dismissTimer !== undefined) clearTimeout(dismissTimer);
  const id = nextToastId - 1;
  dismissTimer = setTimeout(() => {
    dismissTimer = undefined;
    if (toastState()?.id === id) toastState.set(null);
  }, duration);
}

interface ToastPalette {
  background: string;
  border: string;
  text: string;
  accent: string;
  iconBackground: string;
}

const TOAST_PALETTES: Record<ToastKind, ToastPalette> = {
  info: {
    background: "rgba(255,255,255,0.97)",
    border: "#d9d3ee",
    text: "#4f3fc4",
    accent: "#7467c7",
    iconBackground: "#efecfb",
  },
  success: {
    background: "rgba(248,253,245,0.98)",
    border: "#b3e19d",
    text: "#3f6212",
    accent: "#4d9a2a",
    iconBackground: "#e6f4dd",
  },
  warning: {
    background: "rgba(255,251,242,0.98)",
    border: "#f3dca6",
    text: "#82570f",
    accent: "#d59a36",
    iconBackground: "#fdf1dc",
  },
  error: {
    background: "rgba(255,246,247,0.98)",
    border: "#fecdd3",
    text: "#be123c",
    accent: "#f43f5e",
    iconBackground: "#ffe4e6",
  },
};

function toastGlyph(kind: ToastKind): ImageAsset {
  if (kind === "success") return UI_ICONS.check;
  if (kind === "error") return UI_ICONS.close;
  return UI_ICONS.warning;
}

/** 纯展示胶囊：`ToastHost` 与浮窗 / 弹窗等局部提示共用同一份样式。 */
export function ToastBanner(props: { text: string; kind?: ToastKind; icon?: ImageAsset }) {
  const kind = (): ToastKind => props.kind ?? "info";
  const palette = (): ToastPalette => TOAST_PALETTES[kind()];
  const hasGlyph = (): boolean => kind() !== "info" || !!props.icon;
  return (
    <View
      testID="app-toast"
      class="flex-row items-center"
      style={{
        maxWidth: 560,
        flexShrink: 1,
        gap: 8,
        paddingLeft: 13,
        paddingRight: 16,
        paddingTop: 8,
        paddingBottom: 8,
        borderRadius: 999,
        backgroundColor: palette().background,
        borderWidth: 1,
        borderColor: palette().border,
        backdropFilter: "blur(14px) saturate(160%)",
        boxShadow: [
          { x: 0, y: 1, blur: 2, spread: 0, color: "rgba(55,42,108,0.06)" },
          { x: 0, y: 8, blur: 24, spread: -8, color: "rgba(55,42,108,0.22)" },
        ],
        pointerEvents: "none",
      }}
    >
      <View
        class="items-center justify-center rounded-full"
        style={{ width: 20, height: 20, flexShrink: 0, backgroundColor: palette().iconBackground }}
      >
        <If when={hasGlyph()}>
          <Image
            src={props.icon ?? toastGlyph(kind())}
            style={{ width: 12, height: 12, tintColor: palette().accent }}
          />
        </If>
        <If when={!hasGlyph()}>
          <View style={{ width: 7, height: 7, borderRadius: 99, backgroundColor: palette().accent }} />
        </If>
      </View>
      <Text
        testID="app-toast-text"
        style={{
          flexShrink: 1,
          fontSize: 12.5,
          fontWeight: 600,
          lineHeight: 18,
          color: palette().text,
          numberOfLines: 2,
        }}
      >
        {props.text}
      </Text>
    </View>
  );
}

/** App 根节点的全局唯一 Toast 容器：顶部居中，层级盖过页面控件，但不吃指针事件。 */
export function ToastHost() {
  const motion = createMotion({ initial: { opacity: 0, translateY: -8 } });

  effect(() => {
    const current = toastState();
    if (!current) return;
    if (reduceMotion()) {
      motion.opacity.set(1);
      motion.translateY.set(0);
      return;
    }
    motion.stop();
    motion.opacity.set(0);
    motion.translateY.set(-8);
    void motion.play({
      keyframes: { opacity: [0, 1], translateY: [-8, 0] },
      duration: 180,
      easing: "easeOut",
    });
  });

  return (
    <If when={toastState() !== null}>
      <View
        class="items-center"
        style={{
          position: "absolute",
          left: 0,
          right: 0,
          top: 50,
          zIndex: 900,
          paddingLeft: 16,
          paddingRight: 16,
          pointerEvents: "none",
        }}
      >
        <View style={motion.style}>
          <ToastBanner text={toastState()!.text} kind={toastState()!.kind} icon={toastState()!.icon} />
        </View>
      </View>
    </If>
  );
}
