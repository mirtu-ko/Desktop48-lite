/**
 * 页面级滚动与刷新注册表：主内容区各页的滚动容器上报滚动量，App 层的
 * BackTopButton / 应用级快捷键 / Dock 双击通过这些入口回顶与刷新当前页。
 */
import { signal } from "nsh";

export interface PageScrollMetrics {
  top: number;
  viewport: number;
  content: number;
}

export interface ScrollMetricsEvent {
  offset: { y: number };
  size: { height: number };
  contentSize: { height: number };
}

export interface PageScroller {
  scrollTo?(options: { x?: number; y?: number; animated?: boolean }): void;
  scrollToOffset?(options: { offset: number; animated?: boolean }): void;
}

/** 滚动超过该距离才显示回顶按钮（对照 archive BackTopButton）。 */
export const BACK_TOP_SHOW_THRESHOLD = 240;
/** 可滚动余量小于该值（内容不足一屏）时不显示。 */
export const BACK_TOP_MIN_SCROLLABLE = 40;

const states = signal<Record<string, PageScrollMetrics>>({});
const scrollers = new Map<string, () => PageScroller | null | undefined>();
const refreshers = new Map<string, () => void>();

export function reportPageScroll(key: string, event: ScrollMetricsEvent): void {
  const next: PageScrollMetrics = {
    top: event.offset.y,
    viewport: event.size.height,
    content: event.contentSize.height,
  };
  const current = states();
  const prev = current[key];
  if (prev && prev.top === next.top && prev.viewport === next.viewport && prev.content === next.content) {
    return;
  }
  states.set({ ...current, [key]: next });
}

export function resetPageScroll(key: string): void {
  const current = states();
  if (!(key in current)) return;
  const next = { ...current };
  delete next[key];
  states.set(next);
}

export function backTopVisible(metrics: PageScrollMetrics | undefined): boolean {
  if (!metrics) return false;
  const scrollable = metrics.content - metrics.viewport > BACK_TOP_MIN_SCROLLABLE;
  return scrollable && metrics.top > BACK_TOP_SHOW_THRESHOLD;
}

export function pageHasBackTop(key: string): boolean {
  return backTopVisible(states()[key]);
}

export function registerPageScroller(key: string, getter: () => PageScroller | null | undefined): void {
  scrollers.set(key, getter);
}

export function unregisterPageScroller(key: string, getter?: () => PageScroller | null | undefined): void {
  if (!getter || scrollers.get(key) === getter) scrollers.delete(key);
}

export function registerPageRefresh(key: string, handler: () => void): void {
  refreshers.set(key, handler);
}

export function unregisterPageRefresh(key: string, handler?: () => void): void {
  if (!handler || refreshers.get(key) === handler) refreshers.delete(key);
}

export function refreshPage(key: string): void {
  refreshers.get(key)?.();
}

export function scrollPageToTop(key: string): void {
  const scroller = scrollers.get(key)?.();
  if (!scroller) return;
  if (typeof scroller.scrollTo === "function") {
    scroller.scrollTo({ x: 0, y: 0, animated: true });
  } else if (typeof scroller.scrollToOffset === "function") {
    scroller.scrollToOffset({ offset: 0, animated: true });
  }
  const current = states();
  const prev = current[key];
  if (prev && prev.top !== 0) states.set({ ...current, [key]: { ...prev, top: 0 } });
}

/** 当前已注册的滚动/刷新入口（仅测试用于断言注册与界面状态不串页）。 */
export function hasPageScrollerForTest(key: string): boolean {
  return scrollers.has(key);
}
