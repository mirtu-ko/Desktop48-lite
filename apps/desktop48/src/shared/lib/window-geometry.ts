/**
 * 主窗口初始几何与显示器变化后的可见区回收。
 * 移植自 archive/tauri-v0.2.8 的 `window_geometry.rs`（对照 Electron
 * `window-bounds.ts`）：基准 1400×900，大屏按工作区等比放大（封顶 1.2 倍），
 * 小屏按轴收敛并夹住长宽比；创建时居中；显示器变化只回收越界窗口，不覆盖用户尺寸。
 */

export interface GeometryArea {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface WindowSizeSpec {
  width: number;
  height: number;
  minWidth: number;
  minHeight: number;
}

export const MAIN_WINDOW_PREFERRED: WindowSizeSpec = {
  width: 1400,
  height: 900,
  minWidth: 720,
  minHeight: 560,
};

const WIDE_SCREEN_RATIO = 0.65;
const WIDE_SCREEN_MAX_SCALE = 1.2;
const WINDOW_EDGE_GAP = 32;
const WINDOW_MAX_ASPECT = 1.7;

function clampMin(value: number, minimum: number, maximum: number): number {
  return Math.min(value, Math.max(minimum, maximum));
}

function fitEdge(area: number, preferred: number, min: number): number {
  const threshold = preferred / WIDE_SCREEN_RATIO;
  const scale = Math.min(WIDE_SCREEN_MAX_SCALE, area / threshold);
  const wanted = Math.max(preferred, Math.round(preferred * scale));
  const withGap = area - 2 * WINDOW_EDGE_GAP;
  return Math.min(wanted, clampMin(withGap, min, area));
}

function fitWideScreen(area: GeometryArea, preferred: WindowSizeSpec): WindowSizeSpec | null {
  const scale = Math.min(
    area.width / (preferred.width / WIDE_SCREEN_RATIO),
    area.height / (preferred.height / WIDE_SCREEN_RATIO),
  );
  if (scale <= 1.0) return null;
  const capped = Math.min(WIDE_SCREEN_MAX_SCALE, scale);
  const width = Math.round(preferred.width * capped);
  const height = Math.round(preferred.height * capped);
  return {
    width,
    height,
    minWidth: Math.min(preferred.minWidth, width),
    minHeight: Math.min(preferred.minHeight, height),
  };
}

export function computeWindowBounds(
  area: GeometryArea,
  preferred: WindowSizeSpec = MAIN_WINDOW_PREFERRED,
): WindowSizeSpec {
  const wide = fitWideScreen(area, preferred);
  if (wide) return wide;
  const height = fitEdge(area.height, preferred.height, preferred.minHeight);
  const rawWidth = fitEdge(area.width, preferred.width, preferred.minWidth);
  const aspectCap = Math.max(Math.round(height * WINDOW_MAX_ASPECT), preferred.minWidth);
  const width = height < preferred.height ? Math.min(rawWidth, aspectCap) : rawWidth;
  return {
    width,
    height,
    minWidth: Math.min(preferred.minWidth, width),
    minHeight: Math.min(preferred.minHeight, height),
  };
}

export function centerWindow(
  area: GeometryArea,
  width: number,
  height: number,
): { x: number; y: number } {
  return {
    x: area.x + Math.round((area.width - width) / 2),
    y: area.y + Math.round((area.height - height) / 2),
  };
}

export function fitWindowToWorkArea(current: GeometryArea, area: GeometryArea): GeometryArea {
  const width = Math.min(current.width, area.width);
  const height = Math.min(current.height, area.height);
  return {
    x: Math.min(Math.max(current.x, area.x), area.x + area.width - width),
    y: Math.min(Math.max(current.y, area.y), area.y + area.height - height),
    width,
    height,
  };
}

export interface DisplayLike {
  primary: boolean;
  visibleBounds: {
    origin: { x: number; y: number };
    size: { width: number; height: number };
  };
}

export function boundsToArea(bounds: {
  origin: { x: number; y: number };
  size: { width: number; height: number };
}): GeometryArea {
  return {
    x: bounds.origin.x,
    y: bounds.origin.y,
    width: bounds.size.width,
    height: bounds.size.height,
  };
}

export function primaryWorkArea(displays: readonly DisplayLike[]): GeometryArea {
  const display = displays.find((item) => item.primary) ?? displays[0];
  if (!display) return { x: 0, y: 0, width: 1440, height: 900 };
  return boundsToArea(display.visibleBounds);
}

export function initialMainGeometry(
  displays: readonly DisplayLike[],
  preferred: WindowSizeSpec = MAIN_WINDOW_PREFERRED,
): { size: WindowSizeSpec; position: { x: number; y: number } } {
  const area = primaryWorkArea(displays);
  const size = computeWindowBounds(area, preferred);
  return { size, position: centerWindow(area, size.width, size.height) };
}
