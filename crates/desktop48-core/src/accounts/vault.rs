//! 系统钥匙串抽象：生产环境走 macOS Keychain / Windows Credential Manager /
//! Linux Secret Service，单元测试使用内存实现，绝不触碰真实钥匙串。
//!
//! 任何错误信息与日志都不得包含凭证明文。

/// 系统钥匙串条目使用的 service（独立于旧 Tauri 版的 `com.desktop48.lite`）。
pub const KEYRING_SERVICE: &str = "com.desktop48.nsh";

/// 按账号条目 key 读写单个凭证。`load` 找不到条目时返回 `Ok(None)`。
pub trait SecretVault: Send + Sync {
    fn save(&self, account: &str, secret: &str) -> Result<(), String>;
    fn load(&self, account: &str) -> Result<Option<String>, String>;
    fn delete(&self, account: &str) -> Result<(), String>;
}

/// 系统钥匙串实现。
#[derive(Debug, Clone, Default)]
pub struct KeyringVault {
    service: String,
}

impl KeyringVault {
    pub fn new(service: impl Into<String>) -> Self {
        Self {
            service: service.into(),
        }
    }

    fn entry(&self, account: &str) -> Result<keyring::Entry, String> {
        keyring::Entry::new(&self.service, account)
            .map_err(|error| format!("系统钥匙串不可用：{error}"))
    }
}

impl SecretVault for KeyringVault {
    fn save(&self, account: &str, secret: &str) -> Result<(), String> {
        self.entry(account)?
            .set_password(secret)
            .map_err(|error| format!("写入系统钥匙串失败：{error}"))
    }

    fn load(&self, account: &str) -> Result<Option<String>, String> {
        match self.entry(account)?.get_password() {
            Ok(secret) => Ok(Some(secret)),
            Err(keyring::Error::NoEntry) => Ok(None),
            Err(error) => Err(format!("读取系统钥匙串失败：{error}")),
        }
    }

    fn delete(&self, account: &str) -> Result<(), String> {
        match self.entry(account)?.delete_credential() {
            Ok(()) => Ok(()),
            Err(keyring::Error::NoEntry) => Ok(()),
            Err(error) => Err(format!("删除系统钥匙串条目失败：{error}")),
        }
    }
}

/// 单元测试使用：可注入固定凭证、并检查钥匙串里的条目。
#[cfg(test)]
#[derive(Debug, Default)]
pub struct MemoryVault {
    entries: std::sync::Mutex<std::collections::HashMap<String, String>>,
}

#[cfg(test)]
impl MemoryVault {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn contains(&self, account: &str) -> bool {
        self.entries
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .contains_key(account)
    }

    pub fn secret(&self, account: &str) -> Option<String> {
        self.entries
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .get(account)
            .cloned()
    }
}

#[cfg(test)]
impl SecretVault for MemoryVault {
    fn save(&self, account: &str, secret: &str) -> Result<(), String> {
        self.entries
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .insert(account.to_string(), secret.to_string());
        Ok(())
    }

    fn load(&self, account: &str) -> Result<Option<String>, String> {
        Ok(self
            .entries
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .get(account)
            .cloned())
    }

    fn delete(&self, account: &str) -> Result<(), String> {
        self.entries
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .remove(account);
        Ok(())
    }
}

/// 单元测试使用：模拟系统钥匙串不可用（全部操作失败）。`load` 返回读取错误
/// （模拟钥匙串被锁 / 未授权），`OK_EMPTY` 场景用 `MissingVault`。
#[cfg(test)]
#[derive(Debug, Default)]
pub struct FailingVault;

#[cfg(test)]
impl SecretVault for FailingVault {
    fn save(&self, _account: &str, _secret: &str) -> Result<(), String> {
        Err("模拟钥匙串不可用".to_string())
    }

    fn load(&self, _account: &str) -> Result<Option<String>, String> {
        Err("模拟钥匙串不可用".to_string())
    }

    fn delete(&self, _account: &str) -> Result<(), String> {
        Err("模拟钥匙串不可用".to_string())
    }
}

/// 单元测试使用：模拟系统钥匙串可用但没有目标条目。
#[cfg(test)]
#[derive(Debug, Default)]
pub struct EmptyVault;

#[cfg(test)]
impl SecretVault for EmptyVault {
    fn save(&self, _account: &str, _secret: &str) -> Result<(), String> {
        Err("模拟钥匙串只读".to_string())
    }

    fn load(&self, _account: &str) -> Result<Option<String>, String> {
        Ok(None)
    }

    fn delete(&self, _account: &str) -> Result<(), String> {
        Ok(())
    }
}
