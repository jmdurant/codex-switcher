//! ChatGPT OAuth token refresh helpers

use anyhow::{Context, Result};
use base64::Engine;
use chrono::Utc;
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::sync::{LazyLock, Mutex};
use std::time::Duration;

use super::{
    load_accounts, read_current_auth, save_accounts, switch_to_account, sync_active_account_tokens,
    update_account_chatgpt_tokens,
};
use crate::types::{
    parse_chatgpt_id_token_claims, AccountsStore, AuthData, AuthDotJson, StoredAccount,
};

const DEFAULT_ISSUER: &str = "https://auth.openai.com";
const CLIENT_ID: &str = "app_EMoamEEZ73f0CkXaXp7hrann";
const EXPIRY_SKEW_SECONDS: i64 = 60;

// Remember only fingerprints, never credentials. A new login/token automatically
// escapes this process-local cache. Entries are serialized by AUTH_OPERATION_LOCK.
static REJECTED_REFRESH_TOKENS: LazyLock<Mutex<HashMap<String, Vec<u8>>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

#[derive(Debug)]
struct InvalidRefreshToken;

impl std::fmt::Display for InvalidRefreshToken {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(
            f,
            "This saved session has ended. Re-login to this account to reconnect it."
        )
    }
}

impl std::error::Error for InvalidRefreshToken {}

fn terminal_refresh_code(body: &str) -> Option<&'static str> {
    let Ok(value) = serde_json::from_str::<serde_json::Value>(body) else {
        return None;
    };
    match value.pointer("/error/code")?.as_str()? {
        "refresh_token_invalidated" => Some("refresh_token_invalidated"),
        "refresh_token_reused" => Some("refresh_token_reused"),
        "refresh_token_expired" => Some("refresh_token_expired"),
        _ => None,
    }
}

fn has_new_access_token(previous: &StoredAccount, current: &StoredAccount) -> bool {
    match (&previous.auth_data, &current.auth_data) {
        (
            AuthData::ChatGPT {
                access_token: old, ..
            },
            AuthData::ChatGPT {
                access_token: new, ..
            },
        ) => old != new,
        _ => false,
    }
}

#[derive(Debug, serde::Deserialize)]
struct RefreshTokenResponse {
    #[serde(default)]
    id_token: Option<String>,
    access_token: String,
    #[serde(default)]
    refresh_token: Option<String>,
}

#[derive(Debug)]
struct TokenRefreshUpdate {
    id_token: String,
    access_token: String,
    refresh_token: String,
    id_token_error: Option<anyhow::Error>,
}

#[derive(Clone, Copy, PartialEq)]
pub(crate) enum TokenUse {
    ApiRequest,
    Login,
}

impl TokenUse {
    fn needs_refresh(self, id_token: &str, access_token: &str, now: i64) -> bool {
        match self {
            Self::Login => chatgpt_tokens_need_refresh_at(id_token, access_token, now),
            Self::ApiRequest => access_token.is_empty() || token_expired_or_near_expiry_at(access_token, now),
        }
    }
}

/// Ensure the account has non-expired ChatGPT OAuth tokens.
/// Returns an updated account when a refresh was performed.
pub(crate) async fn ensure_chatgpt_tokens_fresh(account: &StoredAccount, usage: TokenUse) -> Result<StoredAccount> {
    let _auth_guard = crate::auth::operation::lock_auth().await?;
    ensure_chatgpt_tokens_fresh_locked(account, usage).await
}

/// Ensure ChatGPT OAuth tokens are fresh while the caller holds AUTH_OPERATION_LOCK.
pub(crate) async fn ensure_chatgpt_tokens_fresh_locked(
    account: &StoredAccount,
    usage: TokenUse,
) -> Result<StoredAccount> {
    if matches!(account.auth_data, AuthData::ApiKey { .. }) {
        return Ok(account.clone());
    }

    // Codex may have refreshed the active account while this task waited for
    // the lock. Prefer those live credentials over rotating the stored token.
    let (current, _) = load_account_reconciling_live_auth(&account.id)?;

    match &current.auth_data {
        AuthData::ApiKey { .. } => Ok(current.clone()),
        AuthData::ChatGPT {
            id_token,
            access_token,
            ..
        } => {
            if usage.needs_refresh(id_token, access_token, Utc::now().timestamp()) {
                println!(
                    "[Auth] OAuth token expired/near expiry for account {}, refreshing",
                    current.name
                );
                refresh_chatgpt_tokens_inner(&current, false, usage).await
            } else {
                Ok(current)
            }
        }
    }
}

/// Recover from a rejected access token, reusing a concurrent refresh first.
pub async fn refresh_chatgpt_tokens(account: &StoredAccount) -> Result<StoredAccount> {
    if matches!(account.auth_data, AuthData::ApiKey { .. }) {
        return Ok(account.clone());
    }

    let _auth_guard = crate::auth::operation::lock_auth().await?;
    refresh_chatgpt_tokens_inner(account, false, TokenUse::ApiRequest).await
}

pub(crate) async fn refresh_host_managed_tokens(account: &StoredAccount) -> Result<StoredAccount> {
    // An activation holds this lock while awaiting the daemon actor. Do not
    // deadlock that activation if a refresh arrived just before its request.
    let _auth_guard = crate::auth::operation::try_lock_auth()?;
    if load_accounts()?.active_account_id.as_deref() != Some(account.id.as_str()) {
        anyhow::bail!("Host-managed account is no longer selected");
    }
    refresh_chatgpt_tokens_inner(account, true, TokenUse::Login).await
}

async fn refresh_chatgpt_tokens_inner(account: &StoredAccount, host_managed: bool, usage: TokenUse) -> Result<StoredAccount> {
    let (current, is_active) = load_account_reconciling_live_auth(&account.id)?;
    let auth_before_refresh = read_current_auth()?;
    let owns_live_auth = auth_before_refresh.as_ref().and_then(|auth| {
        serde_json::to_string(auth).ok().and_then(|text| super::import_from_auth_json_contents(&text, String::new()).ok())
    }).is_some_and(|live| crate::commands::current_login::same_login(&current, &live));
    if host_managed && !owns_live_auth {
        anyhow::bail!("The local Codex login changed; refusing to refresh the previous account");
    }

    // Multiple API calls can fail with the same snapshot. Once another caller
    // (or Codex) replaces it, retry that replacement rather than rotating again.
    if has_new_access_token(account, &current) && !account_tokens_need_refresh(&current, usage) {
        return Ok(current);
    }

    if !host_managed && is_active && crate::commands::process::ensure_codex_not_running().is_err() {
        println!(
            "[Auth] Using the running app's live credentials for active account {}",
            current.name
        );
        return Ok(current);
    }

    let (current_id_token, current_refresh_token, current_account_id) = match &current.auth_data {
        AuthData::ChatGPT {
            id_token,
            refresh_token,
            account_id,
            ..
        } => (id_token.clone(), refresh_token.clone(), account_id.clone()),
        AuthData::ApiKey { .. } => return Ok(current),
    };

    if current_refresh_token.is_empty() {
        anyhow::bail!("Missing refresh token for account {}", current.name);
    }

    let fingerprint = Sha256::digest(current_refresh_token.as_bytes()).to_vec();
    if REJECTED_REFRESH_TOKENS.lock().unwrap().get(&account.id) == Some(&fingerprint) {
        return Err(InvalidRefreshToken.into());
    }
    let refreshed = match refresh_tokens_with_refresh_token(&current_refresh_token).await {
        Ok(response) => response,
        Err(error) => {
            if error.downcast_ref::<InvalidRefreshToken>().is_some() {
                REJECTED_REFRESH_TOKENS
                    .lock()
                    .unwrap()
                    .insert(account.id.clone(), fingerprint);
            }
            return Err(error);
        }
    };
    REJECTED_REFRESH_TOKENS.lock().unwrap().remove(&account.id);
    let next = merge_refresh_response(
        current_id_token,
        current_refresh_token,
        refreshed,
        Utc::now().timestamp(),
    );

    let claims = parse_chatgpt_id_token_claims(&next.id_token);
    let next_account_id = claims.account_id.or(current_account_id);

    let updated = update_account_chatgpt_tokens(
        &account.id,
        next.id_token,
        next.access_token,
        next.refresh_token,
        next_account_id,
        claims.email,
        claims.plan_type,
        claims.subscription_expires_at,
    )?;

    // Refresh tokens can be single-use. Persist a rotated replacement before
    // reporting an unusable ID token, so a later retry can still recover.
    if usage == TokenUse::Login {
        if let Some(error) = next.id_token_error {
            return Err(error);
        }
    }

    // Re-read active state after the network request before touching auth.json.
    let is_active = load_accounts()?.active_account_id.as_deref() == Some(account.id.as_str());
    if is_active && owns_live_auth && serde_json::to_value(read_current_auth()?)? == serde_json::to_value(auth_before_refresh)? {
        if let Err(err) = switch_to_account(&updated) {
            println!("[Auth] Failed to sync active auth.json after token refresh: {err}");
        }
    }

    Ok(updated)
}

fn reconcile_active_account_from_auth(
    store: &mut AccountsStore,
    account_id: &str,
    auth: &AuthDotJson,
) -> bool {
    if store.active_account_id.as_deref() != Some(account_id) {
        return false;
    }

    sync_active_account_tokens(store, auth)
}

fn load_account_reconciling_live_auth(account_id: &str) -> Result<(StoredAccount, bool)> {
    let mut store = load_accounts()?;
    let is_active = store.active_account_id.as_deref() == Some(account_id);

    if is_active {
        if let Some(auth) = read_current_auth()? {
            if reconcile_active_account_from_auth(&mut store, account_id, &auth) {
                save_accounts(&store)?;
            }
        }
    }

    let account = store
        .accounts
        .into_iter()
        .find(|stored| stored.id == account_id)
        .context("Account not found")?;
    Ok((account, is_active))
}

/// Build a new ChatGPT account from a refresh token.
/// This is used by slim import to recreate full credentials.
pub async fn create_chatgpt_account_from_refresh_token(
    account_name: String,
    refresh_token: String,
) -> Result<StoredAccount> {
    if refresh_token.trim().is_empty() {
        anyhow::bail!("Missing refresh token for account {account_name}");
    }

    let refreshed = refresh_tokens_with_refresh_token(&refresh_token).await?;
    let id_token = refreshed
        .id_token
        .context("Refresh response did not include id_token")?;
    let next_refresh_token = refreshed.refresh_token.unwrap_or(refresh_token);
    let claims = parse_chatgpt_id_token_claims(&id_token);

    Ok(StoredAccount::new_chatgpt(
        account_name,
        claims.email,
        claims.plan_type,
        claims.subscription_expires_at,
        id_token,
        refreshed.access_token,
        next_refresh_token,
        claims.account_id,
    ))
}

fn account_tokens_need_refresh(account: &StoredAccount, usage: TokenUse) -> bool {
    match &account.auth_data {
        AuthData::ApiKey { .. } => false,
        AuthData::ChatGPT {
            id_token,
            access_token,
            ..
        } => usage.needs_refresh(id_token, access_token, Utc::now().timestamp()),
    }
}

fn chatgpt_tokens_need_refresh_at(id_token: &str, access_token: &str, now: i64) -> bool {
    id_token_needs_refresh_at(id_token, now) || token_expired_or_near_expiry_at(access_token, now)
}

fn id_token_needs_refresh_at(token: &str, now: i64) -> bool {
    match parse_jwt_exp(token) {
        Some(expiry) => expiry <= now + EXPIRY_SKEW_SECONDS,
        None => true,
    }
}

fn token_expired_or_near_expiry_at(token: &str, now: i64) -> bool {
    match parse_jwt_exp(token) {
        Some(expiry) => expiry <= now + EXPIRY_SKEW_SECONDS,
        None => false,
    }
}

fn resolve_refreshed_id_token(
    current_id_token: String,
    refreshed_id_token: Option<String>,
    now: i64,
) -> Result<String> {
    match refreshed_id_token {
        Some(id_token) if id_token_needs_refresh_at(&id_token, now) => {
            anyhow::bail!("Token refresh returned an invalid or expired id_token")
        }
        Some(id_token) => Ok(id_token),
        None if id_token_needs_refresh_at(&current_id_token, now) => {
            anyhow::bail!(
                "Token refresh did not return a fresh id_token; sign in to the account again"
            )
        }
        None => Ok(current_id_token),
    }
}

fn merge_refresh_response(
    current_id_token: String,
    current_refresh_token: String,
    refreshed: RefreshTokenResponse,
    now: i64,
) -> TokenRefreshUpdate {
    let (id_token, id_token_error) =
        match resolve_refreshed_id_token(current_id_token.clone(), refreshed.id_token, now) {
            Ok(id_token) => (id_token, None),
            Err(error) => (current_id_token, Some(error)),
        };

    TokenRefreshUpdate {
        id_token,
        access_token: refreshed.access_token,
        refresh_token: refreshed.refresh_token.unwrap_or(current_refresh_token),
        id_token_error,
    }
}

fn parse_jwt_exp(token: &str) -> Option<i64> {
    let parts: Vec<&str> = token.split('.').collect();
    if parts.len() != 3 {
        return None;
    }

    let payload = base64::engine::general_purpose::URL_SAFE_NO_PAD
        .decode(parts[1])
        .ok()?;
    let json: serde_json::Value = serde_json::from_slice(&payload).ok()?;
    json.get("exp").and_then(|v| v.as_i64())
}

async fn refresh_tokens_with_refresh_token(refresh_token: &str) -> Result<RefreshTokenResponse> {
    let client = reqwest::Client::new();
    let body = format!(
        "grant_type=refresh_token&refresh_token={}&client_id={}",
        urlencoding::encode(refresh_token),
        urlencoding::encode(CLIENT_ID),
    );

    // A timeout does not prove the server failed to consume this single-use
    // token. Never automatically replay an ambiguous refresh request.
    let response = client
        .post(format!("{DEFAULT_ISSUER}/oauth/token"))
        .timeout(Duration::from_secs(10))
        .header("Content-Type", "application/x-www-form-urlencoded")
        .body(body)
        .send()
        .await
        .context("Token refresh request failed; its outcome is unknown")?;

    if !response.status().is_success() {
        let status = response.status();
        let body = response.text().await.unwrap_or_default();
        if let Some(code) = terminal_refresh_code(&body) {
            eprintln!("[Auth] Saved session refresh rejected: {code}");
            return Err(InvalidRefreshToken.into());
        }
        anyhow::bail!("Token refresh failed: {status} - {body}");
    }

    response
        .json::<RefreshTokenResponse>()
        .await
        .context("Failed to parse token refresh response")
}

#[cfg(test)]
mod tests {
    use super::{
        account_tokens_need_refresh, TokenUse, chatgpt_tokens_need_refresh_at, merge_refresh_response,
        reconcile_active_account_from_auth, resolve_refreshed_id_token, RefreshTokenResponse,
    };
    use crate::types::{AccountsStore, AuthData, AuthDotJson, StoredAccount, TokenData};
    use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine as _};

    #[test]
    fn only_explicit_terminal_refresh_errors_are_classified_as_ended_sessions() {
        for code in [
            "refresh_token_invalidated",
            "refresh_token_reused",
            "refresh_token_expired",
        ] {
            assert_eq!(super::terminal_refresh_code(&format!(
                r#"{{"error":{{"code":"{code}"}}}}"#
            )), Some(code));
        }
        for body in [
            "timeout",
            "<html>Unauthorized</html>",
            r#"{"error":{"code":"server_error"}}"#,
            r#"{"error":{"message":"Unauthorized"}}"#,
        ] {
            assert_eq!(super::terminal_refresh_code(body), None);
        }
    }

    #[test]
    fn replacement_access_token_avoids_duplicate_refresh_but_same_token_does_not() {
        let now = chrono::Utc::now().timestamp();
        let original = StoredAccount::new_chatgpt(
            "Test".into(),
            None,
            None,
            None,
            jwt_with_exp(now + 3600),
            jwt_with_exp(now + 3600),
            "old-refresh".into(),
            None,
        );
        let mut replacement = original.clone();
        assert!(!super::has_new_access_token(&original, &replacement));
        if let AuthData::ChatGPT {
            access_token,
            refresh_token,
            ..
        } = &mut replacement.auth_data
        {
            *access_token = jwt_with_exp(now + 7200);
            *refresh_token = "replacement-refresh".into();
        }
        assert!(super::has_new_access_token(&original, &replacement));
        assert!(!account_tokens_need_refresh(&replacement, TokenUse::Login));
        // A genuinely expired replacement must still be refreshed.
        if let AuthData::ChatGPT { access_token, .. } = &mut replacement.auth_data {
            *access_token = jwt_with_exp(now - 3600);
        }
        assert!(account_tokens_need_refresh(&replacement, TokenUse::Login));
    }

    fn jwt_with_exp(exp: i64) -> String {
        let payload = URL_SAFE_NO_PAD.encode(format!(r#"{{"exp":{exp}}}"#));
        format!("header.{payload}.signature")
    }

    fn account_jwt(account_id: &str, exp: i64, signature: &str) -> String {
        let payload = URL_SAFE_NO_PAD.encode(format!(
            r#"{{"exp":{exp},"https://api.openai.com/auth":{{"chatgpt_account_id":"{account_id}"}}}}"#
        ));
        format!("header.{payload}.{signature}")
    }

    #[test]
    fn refresh_required_when_id_token_expired_but_access_token_valid() {
        let now = 1_800_000_000;
        let id_token = jwt_with_exp(now - 3_600);
        let access_token = jwt_with_exp(now + 3_600);

        assert!(chatgpt_tokens_need_refresh_at(
            &id_token,
            &access_token,
            now
        ));
    }

    #[test]
    fn api_requests_only_require_a_usable_access_token() {
        let now = 1_800_000_000;
        let id = jwt_with_exp(now - 3600);
        assert!(!TokenUse::ApiRequest.needs_refresh(&id, &jwt_with_exp(now + 3600), now));
        assert!(TokenUse::ApiRequest.needs_refresh(&id, &jwt_with_exp(now + 30), now));
        assert!(TokenUse::ApiRequest.needs_refresh(&id, "", now));
    }

    #[test]
    fn refresh_not_required_when_both_tokens_are_valid() {
        let now = 1_800_000_000;
        let id_token = jwt_with_exp(now + 3_600);
        let access_token = jwt_with_exp(now + 3_600);

        assert!(!chatgpt_tokens_need_refresh_at(
            &id_token,
            &access_token,
            now
        ));
    }

    #[test]
    fn refresh_required_when_access_token_expired() {
        let now = 1_800_000_000;
        let id_token = jwt_with_exp(now + 3_600);
        let access_token = jwt_with_exp(now - 3_600);

        assert!(chatgpt_tokens_need_refresh_at(
            &id_token,
            &access_token,
            now
        ));
    }

    #[test]
    fn expired_id_token_requires_replacement_from_refresh_response() {
        let now = 1_800_000_000;
        let current_id_token = jwt_with_exp(now - 3_600);

        let error = resolve_refreshed_id_token(current_id_token, None, now).unwrap_err();

        assert!(error
            .to_string()
            .contains("did not return a fresh id_token"));
    }

    #[test]
    fn valid_id_token_can_be_preserved_when_refresh_response_omits_it() {
        let now = 1_800_000_000;
        let current_id_token = jwt_with_exp(now + 3_600);

        let resolved = resolve_refreshed_id_token(current_id_token.clone(), None, now).unwrap();

        assert_eq!(resolved, current_id_token);
    }

    #[test]
    fn active_account_uses_fresh_tokens_from_live_auth() {
        let now = chrono::Utc::now().timestamp();
        let mut account = StoredAccount::new_chatgpt(
            "Active".into(),
            None,
            None,
            None,
            account_jwt("workspace-a", now - 3_600, "stored"),
            jwt_with_exp(now - 3_600),
            "stored-refresh".into(),
            Some("workspace-a".into()),
        );
        let local_id = account.id.clone();
        let mut store = AccountsStore {
            accounts: vec![account.clone()],
            active_account_id: Some(local_id.clone()),
            ..AccountsStore::default()
        };
        let auth = AuthDotJson {
            openai_api_key: None,
            tokens: Some(TokenData {
                id_token: account_jwt("workspace-a", now + 3_600, "live"),
                access_token: jwt_with_exp(now + 3_600),
                refresh_token: "live-refresh".into(),
                account_id: Some("workspace-a".into()),
            }),
            last_refresh: None,
        };

        assert!(account_tokens_need_refresh(&account, TokenUse::Login));
        assert!(reconcile_active_account_from_auth(
            &mut store, &local_id, &auth
        ));

        account = store.accounts.remove(0);
        assert!(!account_tokens_need_refresh(&account, TokenUse::Login));
        let AuthData::ChatGPT { refresh_token, .. } = account.auth_data else {
            panic!("expected ChatGPT account");
        };
        assert_eq!(refresh_token, "live-refresh");
    }

    #[test]
    fn inactive_account_does_not_use_live_auth() {
        let now = chrono::Utc::now().timestamp();
        let account = StoredAccount::new_chatgpt(
            "Inactive".into(),
            None,
            None,
            None,
            account_jwt("workspace-a", now - 3_600, "stored"),
            jwt_with_exp(now - 3_600),
            "stored-refresh".into(),
            Some("workspace-a".into()),
        );
        let local_id = account.id.clone();
        let mut store = AccountsStore {
            accounts: vec![account],
            active_account_id: Some("different-local-account".into()),
            ..AccountsStore::default()
        };
        let auth = AuthDotJson {
            openai_api_key: None,
            tokens: Some(TokenData {
                id_token: account_jwt("workspace-a", now + 3_600, "live"),
                access_token: jwt_with_exp(now + 3_600),
                refresh_token: "live-refresh".into(),
                account_id: Some("workspace-a".into()),
            }),
            last_refresh: None,
        };

        assert!(!reconcile_active_account_from_auth(
            &mut store, &local_id, &auth
        ));
        let AuthData::ChatGPT { refresh_token, .. } = &store.accounts[0].auth_data else {
            panic!("expected ChatGPT account");
        };
        assert_eq!(refresh_token, "stored-refresh");
    }

    #[test]
    fn rotated_refresh_token_is_retained_when_id_token_is_missing() {
        let now = 1_800_000_000;
        let current_id_token = jwt_with_exp(now - 3_600);
        let refreshed = RefreshTokenResponse {
            id_token: None,
            access_token: "new-access".into(),
            refresh_token: Some("rotated-refresh".into()),
        };

        let update = merge_refresh_response(
            current_id_token.clone(),
            "old-refresh".into(),
            refreshed,
            now,
        );

        assert_eq!(update.id_token, current_id_token);
        assert_eq!(update.refresh_token, "rotated-refresh");
        assert!(update.id_token_error.is_some());
    }
}
