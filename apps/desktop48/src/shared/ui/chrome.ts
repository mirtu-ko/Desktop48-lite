/** 详情抽屉随窗口收窄，极窄窗口下不溢出但保留最小可读宽度。 */
export function detailDrawerWidth(windowWidth: number, preferred: number, margin = 12): number {
  const safeWidth = Number.isFinite(windowWidth) ? Math.max(0, windowWidth) : 0;
  return Math.max(240, Math.min(preferred, safeWidth - margin * 2));
}

/** 主列表页共用的空态圆形图标底。 */
export const EMPTY_ICON_STYLE = {
  width: 92,
  height: 92,
  marginBottom: 8,
  borderRadius: 999,
  backgroundColor: "#f1effb",
};

/**
 * 全页共用的 NSH 原生动效类。Tailwind 的 transition / keyframes 由 NSH 在 UI
 * 线程解析执行，不经过 JS 每帧计算；motion-reduce 下尊重“减少动态效果”设置。
 */
export const MOTION_SURFACE =
  "transition-[transform,background-color,border-color,box-shadow,color,opacity] duration-200 ease-out motion-reduce:transition-none";
export const MOTION_COLORS = "transition-colors duration-200 ease-out motion-reduce:transition-none";
export const MOTION_TRANSFORM = "transition-transform duration-200 ease-out motion-reduce:transition-none";
export const MOTION_OPACITY = "transition-opacity duration-200 ease-out motion-reduce:transition-none";
export const SPIN_LOOP = "animate-spin motion-reduce:animate-none";

/**
 * 弹层遮罩：沿用原版 app.scss 的 --overlay-scrim-rgb: 20, 16, 36 色相，
 * 只降浓度并去掉 backdropFilter（NSH 桌面端全屏 blur 会把底层页面糊成不可辨色块）。
 */
export const MODAL_BACKDROP = {
  backgroundColor: "rgba(20, 16, 36, 0.32)",
};

/** 原版 el-image-viewer 默认蒙版：单层纯黑约 50%，不叠模糊。 */
export const IMAGE_VIEWER_BACKDROP = "rgba(0, 0, 0, 0.55)";
