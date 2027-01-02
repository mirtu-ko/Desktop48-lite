/**
 * 域名级熔断器纯状态机（对照主仓库 `services/net-circuit.ts` 与 Rust `network/circuit.rs`）。
 *
 * - 同一域名连续失败达到阈值（5 次）后打开，冷却 30s，翻倍上限 5min；
 * - 冷却到期仅放行一个半开探针，成功则关闭恢复；
 * - 4xx（除 408 / 429）说明域名可达，按成功重置失败计数。
 */

export const CIRCUIT_FAILURE_THRESHOLD = 5;
export const CIRCUIT_BASE_COOLDOWN_MS = 30_000;
export const CIRCUIT_MAX_COOLDOWN_MS = 5 * 60_000;
const PROBE_BUSY_RETRY_MS = 1_000;

export class CircuitOpenError extends Error {
  readonly host: string;
  readonly retryAfterMs: number;

  constructor(host: string, retryAfterMs: number) {
    super("服务暂时不可用，请稍后再试");
    this.name = "CircuitOpenError";
    this.host = host;
    this.retryAfterMs = retryAfterMs;
  }
}

interface CircuitState {
  failures: number;
  openUntil: number;
  cooldownMs: number;
  probeInFlight: boolean;
}

const circuits = new Map<string, CircuitState>();

function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

function stateOf(host: string): CircuitState {
  let state = circuits.get(host);
  if (!state) {
    state = { failures: 0, openUntil: 0, cooldownMs: CIRCUIT_BASE_COOLDOWN_MS, probeInFlight: false };
    circuits.set(host, state);
  }
  return state;
}

export function acquireCircuit(url: string, now: number = Date.now()): void {
  const host = hostOf(url);
  const state = circuits.get(host);
  if (!state || state.openUntil === 0) return;
  if (now < state.openUntil) throw new CircuitOpenError(host, state.openUntil - now);
  if (state.probeInFlight) throw new CircuitOpenError(host, PROBE_BUSY_RETRY_MS);
  state.probeInFlight = true;
}

export function reportCircuitSuccess(url: string): void {
  const state = circuits.get(hostOf(url));
  if (!state) return;
  state.failures = 0;
  state.openUntil = 0;
  state.cooldownMs = CIRCUIT_BASE_COOLDOWN_MS;
  state.probeInFlight = false;
}

export function reportCircuitFailure(url: string, now: number = Date.now()): void {
  const state = stateOf(hostOf(url));
  if (state.openUntil > 0) {
    if (!state.probeInFlight) return;
    state.probeInFlight = false;
    state.cooldownMs = Math.min(state.cooldownMs * 2, CIRCUIT_MAX_COOLDOWN_MS);
    state.openUntil = now + state.cooldownMs;
    return;
  }
  state.failures += 1;
  if (state.failures >= CIRCUIT_FAILURE_THRESHOLD) {
    state.failures = 0;
    state.cooldownMs = CIRCUIT_BASE_COOLDOWN_MS;
    state.openUntil = now + state.cooldownMs;
  }
}

export function resetCircuitBreaker(): void {
  circuits.clear();
}
