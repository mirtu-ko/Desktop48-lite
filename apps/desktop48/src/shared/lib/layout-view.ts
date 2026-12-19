/**
 * 按窗口可用宽度模拟原版 `repeat(auto-fill, minmax(minCardWidth, 1fr))` 的列数。
 * 用于主列表页，保证最小窗口下卡片不被拉大、常规窗口下不出现多余留白。
 */
export function gridColumnCount(windowWidth: number, maxColumns: number, minCardWidth: number, gap: number, pagePaddingX = 28): number {
  const safeWidth = Number.isFinite(windowWidth) ? Math.max(0, windowWidth) : 0;
  const usable = Math.max(minCardWidth, safeWidth - pagePaddingX * 2);
  return Math.max(1, Math.min(maxColumns, Math.floor((usable + gap) / (minCardWidth + gap))));
}

/**
 * 成员页列数：窗口宽度扣除左右留白、详情 304px、栏间距与分区内边距后，
 * 按 72px（紧凑）或 104px（大卡）最小格宽计算，避免最小窗口下仍硬塞 8/10 列。
 */
export function memberGridColumnCount(windowWidth: number, compactGrid: boolean): number {
  return gridColumnCount(windowWidth, compactGrid ? 10 : 8, compactGrid ? 72 : 104, 6, 202);
}

/** 成员页全宽网格列数（不再为右侧详情留 304px），按原版 118/88px 最小卡宽计算。 */
export function memberPageColumnCount(windowWidth: number, compactGrid: boolean): number {
  return gridColumnCount(windowWidth, 16, compactGrid ? 88 : 118, 6, 28);
}

/** 原版底部悬浮 Dock 预留：短窗 70px，随窗高平滑增至 84px。 */
export function dockReserve(windowHeight: number): number {
  const safeHeight = Number.isFinite(windowHeight) ? Math.max(0, windowHeight) : 0;
  const progress = Math.min(1, Math.max(0, (safeHeight - 740) / (1080 - 740)));
  return Math.round(70 + 14 * progress);
}
