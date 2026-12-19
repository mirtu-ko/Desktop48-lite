/**
 * 右下角回到顶部悬浮按钮（对照 archive BackTopButton）：
 * 仅当前页主滚动容器可滚动且超过 240pt 时显示，位于 DownloadsEntry 上方并垂直对齐。
 */
import { Image, signal } from "nsh";
import { Button } from "./button";
import { MOTION_SURFACE } from "./chrome";
import { UI_ICONS } from "./icons";
import { pageHasBackTop, scrollPageToTop } from "../lib/page-control";

export function BackTopButton(props: { page: () => string }) {
  const hovered = signal(false);
  return (
    <If when={pageHasBackTop(props.page())}>
      <Button
        testID="back-top"
        accessibilityLabel="回到顶部"
        onPress={() => scrollPageToTop(props.page())}
        onMouseEnter={() => hovered.set(true)}
        onMouseLeave={() => hovered.set(false)}
        class={`items-center justify-center rounded-full ${MOTION_SURFACE}`}
        style={{
          position: "absolute",
          right: 18,
          bottom: 74,
          zIndex: 95,
          width: 40,
          height: 40,
          padding: 0,
          borderRadius: 999,
          borderWidth: 1,
          borderColor: hovered() ? "transparent" : "rgba(255,255,255,0.85)",
          backgroundColor: hovered() ? "#7467c7" : "rgba(255,255,255,0.88)",
          backgroundImage: hovered() ? "linear-gradient(135deg, #8a7ed6, #7467c7)" : undefined,
          boxShadow: hovered()
            ? [{ x: 0, y: 4, blur: 14, spread: -4, color: "rgba(116,103,199,0.56)" }]
            : [{ x: 0, y: 1, blur: 3, spread: 0, color: "rgba(55,42,108,0.05)" }, { x: 0, y: 6, blur: 16, spread: -4, color: "rgba(55,42,108,0.07)" }],
          transform: hovered() ? "translateY(-2px)" : undefined,
        }}
        activeStyle={{ transform: "scale(0.95)" }}
        focusVisibleStyle={{ borderColor: "#7467c7", boxShadow: [{ x: 0, y: 0, blur: 0, spread: 3, color: "rgba(116,103,199,0.22)" }] }}
      >
        <Image src={UI_ICONS.arrowUp} style={{ width: 16, height: 16, tintColor: hovered() ? "#ffffff" : "#564aa6" }} />
      </Button>
    </If>
  );
}
