//! Authentication module

pub mod antigravity;
#[cfg(target_os = "linux")]
mod agy_linux;
pub mod antigravity_cli;
pub mod claude;
pub mod claude_usage;
pub(crate) mod atomic;
pub(crate) mod operation;
#[cfg(target_os = "macos")]
pub(crate) mod antigravity_macos;
pub mod oauth_server;
pub mod provider_login;
pub mod storage;
pub mod switcher;
pub mod token_refresh;

// ponytail: refreshes are rare; one global lock keeps auth.json and accounts.json ordered.
pub(crate) static AUTH_OPERATION_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

pub use antigravity::*;
pub use oauth_server::*;
pub use storage::*;
pub use switcher::*;
pub use token_refresh::*;

#[derive(serde::Serialize)]
#[serde(tag = "state", content = "message", rename_all = "snake_case")]
pub enum ProviderSwitchOutcome {
    Waiting(String),
    Switched(String),
}
