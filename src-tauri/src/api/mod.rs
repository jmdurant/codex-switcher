//! API client module

pub mod usage;

pub use usage::*;

// Authentication is attached to each request. The connection pool is shared.
pub(crate) static HTTP_CLIENT: std::sync::LazyLock<reqwest::Client> =
    std::sync::LazyLock::new(reqwest::Client::new);
