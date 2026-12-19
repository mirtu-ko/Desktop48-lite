/**
 * 直播页 Bilibili 子页与页签入口状态（Cookie 有效性校验结果模块级共享）。
 * 有效 / 失效按原版 TTL 缓存：有效 60 秒、错误 10 秒；校验失败保留当前入口状态。
 */
import { signal } from "nsh";
import type { AppStore } from "../../app/store";

const enabled = signal(false);
let generation = 0;
let inflight: { gen: number; promise: Promise<void> } | null = null;
let lastCheckedAt = 0;
let lastState = "";

async function runValidation(store: AppStore, gen: number): Promise<void> {
  try {
    const validation = await store.bilibili.validate();
    if (gen !== generation) return;
    lastCheckedAt = Date.now();
    lastState = validation.state;
    if (validation.state === "valid") enabled.set(true);
    else if (validation.state === "missing" || validation.state === "invalid") enabled.set(false);
  } catch {
    if (gen !== generation) return;
    lastCheckedAt = Date.now();
    lastState = "error";
  }
}

export function bilibiliEnabled(): boolean {
  return enabled();
}

export function refreshBilibiliAccess(store: AppStore, force = false): Promise<void> {
  const ttl = lastState === "valid" ? 60_000 : 10_000;
  if (!force && lastCheckedAt > 0 && Date.now() - lastCheckedAt < ttl) {
    return Promise.resolve();
  }
  if (!inflight || inflight.gen !== generation) {
    const gen = generation;
    let promise: Promise<void>;
    promise = runValidation(store, gen).finally(() => {
      if (inflight?.promise === promise) inflight = null;
    });
    inflight = { gen, promise };
  }
  return inflight.promise;
}

/** Cookie 保存 / 清除 / 登录成功后立即失效缓存。 */
export function invalidateBilibiliAccess(): void {
  generation += 1;
  lastCheckedAt = 0;
  inflight = null;
}

/** 仅测试用：直接设定入口状态。 */
export function setBilibiliAccessForTest(value: boolean): void {
  enabled.set(value);
  lastCheckedAt = Date.now();
  lastState = value ? "valid" : "missing";
}
