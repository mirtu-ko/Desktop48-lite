//! 域名级熔断器：防止第三方域整体不可用时反复打爆已挂掉的接口。
//!
//! 对照主仓库 `src/renderer/src/services/net-circuit.ts`：
//! - 同一域名连续失败（网络异常 / 408 / 429 / 5xx）达到阈值后打开，冷却期内直接返回不可用；
//! - 冷却到期只放一个半开探针，成功即关闭恢复；探针失败重新打开并把冷却时间翻倍（有上限）；
//! - 2xx 与其余 4xx 说明域名可达，重置失败计数。

use std::collections::HashMap;
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

pub const CIRCUIT_FAILURE_THRESHOLD: u32 = 5;
pub const CIRCUIT_BASE_COOLDOWN: Duration = Duration::from_secs(30);
pub const CIRCUIT_MAX_COOLDOWN: Duration = Duration::from_secs(5 * 60);
pub const CIRCUIT_OPEN_MESSAGE: &str = "服务暂时不可用，请稍后再试";

#[derive(Debug, Clone)]
struct CircuitState {
    failures: u32,
    open_until: Option<Instant>,
    cooldown: Duration,
    probe_in_flight: bool,
}

impl Default for CircuitState {
    fn default() -> Self {
        Self {
            failures: 0,
            open_until: None,
            cooldown: CIRCUIT_BASE_COOLDOWN,
            probe_in_flight: false,
        }
    }
}

/// 按域名隔离的熔断状态表。
#[derive(Debug, Default)]
pub struct CircuitBreaker {
    states: Mutex<HashMap<String, CircuitState>>,
}

impl CircuitBreaker {
    pub fn new() -> Self {
        Self::default()
    }

    /// 请求发出前调用：熔断打开或半开探针已在途时返回 `Err`。
    pub fn acquire(&self, url: &str) -> Result<(), String> {
        self.acquire_at(url, Instant::now())
    }

    /// 请求发出前调用，返回 RAII 许可；若异步任务在汇报结果前被取消或丢弃，
    /// 会自动释放半开探针槽位，避免该域名永久卡在半开状态。
    pub fn acquire_permit(&self, url: &str) -> Result<CircuitPermit<'_>, String> {
        self.acquire_permit_at(url, Instant::now())
    }

    fn acquire_permit_at(&self, url: &str, now: Instant) -> Result<CircuitPermit<'_>, String> {
        self.acquire_at(url, now)?;
        Ok(CircuitPermit {
            breaker: self,
            url: url.to_string(),
            settled: false,
        })
    }

    fn release_probe(&self, url: &str) {
        let host = host_of(url);
        let mut states = self
            .states
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if let Some(state) = states.get_mut(&host)
            && state.open_until.is_some()
        {
            state.probe_in_flight = false;
        }
    }

    fn acquire_at(&self, url: &str, now: Instant) -> Result<(), String> {
        let host = host_of(url);
        let mut states = self
            .states
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let Some(state) = states.get_mut(&host) else {
            return Ok(());
        };
        let Some(open_until) = state.open_until else {
            return Ok(());
        };
        if now < open_until {
            return Err(CIRCUIT_OPEN_MESSAGE.to_string());
        }
        if state.probe_in_flight {
            return Err(CIRCUIT_OPEN_MESSAGE.to_string());
        }
        state.probe_in_flight = true;
        Ok(())
    }

    pub fn report_success(&self, url: &str) {
        let host = host_of(url);
        let mut states = self
            .states
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if let Some(state) = states.get_mut(&host) {
            state.failures = 0;
            state.open_until = None;
            state.cooldown = CIRCUIT_BASE_COOLDOWN;
            state.probe_in_flight = false;
        }
    }

    pub fn report_failure(&self, url: &str) {
        self.report_failure_at(url, Instant::now());
    }

    fn report_failure_at(&self, url: &str, now: Instant) {
        let host = host_of(url);
        let mut states = self
            .states
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let state = states.entry(host).or_default();
        if state.open_until.is_some() {
            if !state.probe_in_flight {
                return;
            }
            state.probe_in_flight = false;
            state.cooldown = (state.cooldown * 2).min(CIRCUIT_MAX_COOLDOWN);
            state.open_until = Some(now + state.cooldown);
            return;
        }
        state.failures += 1;
        if state.failures >= CIRCUIT_FAILURE_THRESHOLD {
            state.failures = 0;
            state.cooldown = CIRCUIT_BASE_COOLDOWN;
            state.open_until = Some(now + state.cooldown);
        }
    }

    /// 408 / 429 / 5xx 视为域名级故障；其余 HTTP 状态码说明域名可达。
    pub fn should_trip_status(status: u16) -> bool {
        status == 408 || status == 429 || status >= 500
    }
}

/// 熔断器单次请求许可：在 `Drop` 时若尚未汇报成功或失败（例如 Future 被取消），
/// 自动释放半开探针占用，避免域名永久拒绝后续探测。
pub struct CircuitPermit<'a> {
    breaker: &'a CircuitBreaker,
    url: String,
    settled: bool,
}

impl CircuitPermit<'_> {
    pub fn report_success(mut self) {
        self.settled = true;
        self.breaker.report_success(&self.url);
    }

    pub fn report_failure(mut self) {
        self.settled = true;
        self.breaker.report_failure(&self.url);
    }
}

impl Drop for CircuitPermit<'_> {
    fn drop(&mut self) {
        if !self.settled {
            self.breaker.release_probe(&self.url);
        }
    }
}

/// 进程级默认熔断器（供所有 `PocketApi` 实例共享域名健康状态）。
pub fn global_circuit() -> &'static CircuitBreaker {
    static GLOBAL: OnceLock<CircuitBreaker> = OnceLock::new();
    GLOBAL.get_or_init(CircuitBreaker::new)
}

fn host_of(url: &str) -> String {
    reqwest::Url::parse(url)
        .ok()
        .and_then(|parsed| parsed.host_str().map(|host| host.to_ascii_lowercase()))
        .unwrap_or_else(|| url.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn trips_after_threshold_and_recovers_on_half_open_probe() {
        let breaker = CircuitBreaker::new();
        let url = "https://api.snh48.com/getvideolist.php?gid=1";
        let t0 = Instant::now();
        for _ in 0..CIRCUIT_FAILURE_THRESHOLD - 1 {
            assert!(breaker.acquire_at(url, t0).is_ok());
            breaker.report_failure_at(url, t0);
        }
        assert!(breaker.acquire_at(url, t0).is_ok());
        breaker.report_failure_at(url, t0);
        // 冷却期内直接拒绝
        assert_eq!(
            breaker.acquire_at(url, t0 + Duration::from_secs(10)),
            Err(CIRCUIT_OPEN_MESSAGE.to_string())
        );
        // 冷却结束只放行一个半开探针
        let after_cooldown = t0 + CIRCUIT_BASE_COOLDOWN;
        assert!(breaker.acquire_at(url, after_cooldown).is_ok());
        assert!(breaker.acquire_at(url, after_cooldown).is_err());
        // 探针失败：冷却翻倍
        breaker.report_failure_at(url, after_cooldown);
        assert!(
            breaker
                .acquire_at(url, after_cooldown + Duration::from_secs(45))
                .is_err()
        );
        let after_double = after_cooldown + CIRCUIT_BASE_COOLDOWN * 2;
        assert!(breaker.acquire_at(url, after_double).is_ok());
        breaker.report_success(url);
        assert!(breaker.acquire_at(url, after_double).is_ok());
    }

    #[test]
    fn status_classification_matches_contract() {
        assert!(CircuitBreaker::should_trip_status(408));
        assert!(CircuitBreaker::should_trip_status(429));
        assert!(CircuitBreaker::should_trip_status(500));
        assert!(CircuitBreaker::should_trip_status(503));
        assert!(!CircuitBreaker::should_trip_status(200));
        assert!(!CircuitBreaker::should_trip_status(404));
        assert!(!CircuitBreaker::should_trip_status(403));
    }

    #[test]
    fn dropping_half_open_permit_releases_probe_slot() {
        let breaker = CircuitBreaker::new();
        let url = "https://api.snh48.com/getvideolist.php?gid=1";
        let t0 = Instant::now();
        for _ in 0..CIRCUIT_FAILURE_THRESHOLD {
            assert!(breaker.acquire_at(url, t0).is_ok());
            breaker.report_failure_at(url, t0);
        }
        let after_cooldown = t0 + CIRCUIT_BASE_COOLDOWN;
        let permit = breaker.acquire_permit_at(url, after_cooldown).unwrap();
        assert!(breaker.acquire_permit_at(url, after_cooldown).is_err());
        drop(permit);
        let retry = breaker.acquire_permit_at(url, after_cooldown).unwrap();
        retry.report_success();
        assert!(breaker.acquire_at(url, after_cooldown).is_ok());
    }
}
