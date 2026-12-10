//! Account storage module - manages reading and writing accounts.json

use std::fs;
use std::path::PathBuf;
use std::sync::{LazyLock, Mutex};

use anyhow::{Context, Result};
use chrono::{DateTime, Utc};

use crate::types::{
    parse_chatgpt_id_token_claims, AccountsStore, AppSettings, AuthData, AuthDotJson, StoredAccount,
};

pub fn sync_active_account_tokens(store: &mut AccountsStore, auth: &AuthDotJson) -> bool {
    let Some(active_id) = store.active_account_id.as_deref() else {
        return false;
    };
    let Some(tokens) = auth.tokens.as_ref() else {
        return false;
    };
    let Some(account) = store
        .accounts
        .iter_mut()
        .find(|account| account.id == active_id)
    else {
        return false;
    };
    let AuthData::ChatGPT {
        id_token,
        access_token,
        refresh_token,
        account_id,
    } = &mut account.auth_data
    else {
        return false;
    };

    let stored_claims = parse_chatgpt_id_token_claims(id_token);
    let current_claims = parse_chatgpt_id_token_claims(&tokens.id_token);
    let stored_email = stored_claims.email.as_deref().or(account.email.as_deref());
    let current_email = current_claims.email.as_deref();
    // Several people can belong to the same ChatGPT Team workspace. Matching
    // its account ID alone can save one person's refreshed tokens under another
    // person's active card, making the displayed account disagree with Codex.
    if (stored_email.is_some() || current_email.is_some())
        && !stored_email
            .zip(current_email)
            .is_some_and(|(stored, current)| stored.eq_ignore_ascii_case(current))
    {
        return false;
    }

    let stored_account_id = stored_claims
        .account_id
        .or_else(|| account_id.clone());
    let current_account_id = current_claims
        .account_id
        .or_else(|| tokens.account_id.clone());
    let (Some(stored_account_id), Some(current_account_id)) =
        (stored_account_id, current_account_id)
    else {
        return false;
    };
    if stored_account_id != current_account_id {
        return false;
    }

    let changed = *id_token != tokens.id_token
        || *access_token != tokens.access_token
        || *refresh_token != tokens.refresh_token
        || account_id.as_ref() != Some(&current_account_id);
    if !changed {
        return false;
    }

    id_token.clone_from(&tokens.id_token);
    access_token.clone_from(&tokens.access_token);
    refresh_token.clone_from(&tokens.refresh_token);
    *account_id = Some(current_account_id);
    true
}

static ACCOUNTS_STORE_LOCK: LazyLock<Mutex<()>> = LazyLock::new(|| Mutex::new(()));

/// Apply a read-modify-write update while preventing concurrent account mutations.
pub fn with_accounts_store<T>(
    operation: impl FnOnce(&mut AccountsStore) -> Result<T>,
) -> Result<T> {
    with_accounts_store_at(&get_accounts_file()?, operation)
}

pub(crate) fn with_accounts_store_at<T>(
    path: &std::path::Path,
    operation: impl FnOnce(&mut AccountsStore) -> Result<T>,
) -> Result<T> {
    let _lock = ACCOUNTS_STORE_LOCK
        .lock()
        .map_err(|_| anyhow::anyhow!("Accounts store lock was poisoned"))?;
    let _process = super::operation::lock_file(&path.with_extension("lock"))?;
    let original = match fs::read(path) {
        Ok(bytes) => Some(bytes),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => None,
        Err(err) => return Err(err.into()),
    };
    let mut store = match original.as_deref() {
        Some(bytes) => serde_json::from_slice(bytes)?,
        None => AccountsStore::default(),
    };
    let result = operation(&mut store)?;
    let updated = serde_json::to_vec_pretty(&store)?;
    // Retain the existing private file on no-op refreshes. Replacing it
    // wakes the accounts watcher and makes every window reload its data.
    if original.as_deref() == Some(updated.as_slice()) {
        let metadata = fs::symlink_metadata(path)?;
        #[cfg(unix)]
        let private = {
            use std::os::unix::fs::PermissionsExt;
            metadata.permissions().mode() & 0o777 == 0o600
        };
        #[cfg(not(unix))]
        let private = true;
        if metadata.is_file() && private {
            return Ok(result);
        }
    }
    super::atomic::write_private(path, &updated)?;
    Ok(result)
}

/// Get the path to the codex-switcher config directory
pub fn get_config_dir() -> Result<PathBuf> {
    let home = dirs::home_dir().context("Could not find home directory")?;
    Ok(home.join(".codex-switcher"))
}

/// Get the path to accounts.json
pub fn get_accounts_file() -> Result<PathBuf> {
    Ok(get_config_dir()?.join("accounts.json"))
}

pub fn get_settings_file() -> Result<PathBuf> {
    Ok(get_config_dir()?.join("settings.json"))
}

/// Load the accounts store from disk
pub fn load_accounts() -> Result<AccountsStore> {
    let path = get_accounts_file()?;

    if !path.exists() {
        return Ok(AccountsStore::default());
    }

    let content = fs::read_to_string(&path)
        .with_context(|| format!("Failed to read accounts file: {}", path.display()))?;

    let store: AccountsStore = serde_json::from_str(&content)
        .with_context(|| format!("Failed to parse accounts file: {}", path.display()))?;

    Ok(store)
}

pub fn load_app_settings() -> Result<AppSettings> {
    let path = get_settings_file()?;

    if !path.exists() {
        return Ok(AppSettings::default());
    }

    let content = fs::read_to_string(&path)
        .with_context(|| format!("Failed to read settings file: {}", path.display()))?;

    let settings: AppSettings = serde_json::from_str(&content)
        .with_context(|| format!("Failed to parse settings file: {}", path.display()))?;

    Ok(settings)
}

pub fn save_app_settings(settings: &AppSettings) -> Result<()> {
    let path = get_settings_file()?;

    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)
            .with_context(|| format!("Failed to create config directory: {}", parent.display()))?;
    }

    let content = serde_json::to_string_pretty(settings).context("Failed to serialize settings")?;
    super::atomic::write_private(&path, content.as_bytes())
        .with_context(|| format!("Failed to write settings file: {}", path.display()))?;

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let perms = fs::Permissions::from_mode(0o600);
        fs::set_permissions(&path, perms)?;
    }

    Ok(())
}

/// Save the accounts store to disk
pub fn save_accounts(store: &AccountsStore) -> Result<()> {
    let path = get_accounts_file()?;
    let _lock = ACCOUNTS_STORE_LOCK.lock().map_err(|_| anyhow::anyhow!("Accounts store lock was poisoned"))?;
    let _process = super::operation::lock_file(&path.with_extension("lock"))?;

    // Ensure the config directory exists
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)
            .with_context(|| format!("Failed to create config directory: {}", parent.display()))?;
    }

    let content =
        serde_json::to_string_pretty(store).context("Failed to serialize accounts store")?;

    super::atomic::write_private(&path, content.as_bytes())
        .with_context(|| format!("Failed to write accounts file: {}", path.display()))?;

    // Set restrictive permissions on Unix
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let perms = fs::Permissions::from_mode(0o600);
        fs::set_permissions(&path, perms)?;
    }

    Ok(())
}

/// Add a new account to the store
pub fn add_account(account: StoredAccount) -> Result<StoredAccount> {
    with_accounts_store(|store| {
        if store.accounts.iter().any(|a| a.name == account.name) {
            anyhow::bail!("An account with name '{}' already exists", account.name);
        }

        let account_clone = account.clone();
        store.accounts.push(account);

        if store.accounts.len() == 1 {
            store.active_account_id = Some(account_clone.id.clone());
        }

        Ok(account_clone)
    })
}

fn chatgpt_account_id(account: &StoredAccount) -> Option<&str> {
    match &account.auth_data {
        AuthData::ChatGPT { account_id, .. } => account_id.as_deref(),
        AuthData::ApiKey { .. } => None,
    }
}

fn reauthenticated_account(
    existing: &StoredAccount,
    authenticated: StoredAccount,
) -> Result<StoredAccount> {
    if !matches!(existing.auth_data, AuthData::ChatGPT { .. }) {
        anyhow::bail!("Only ChatGPT OAuth accounts can be re-authenticated");
    }
    if !matches!(authenticated.auth_data, AuthData::ChatGPT { .. }) {
        anyhow::bail!("Re-login did not return ChatGPT OAuth credentials");
    }

    let expected_account_id = chatgpt_account_id(existing);
    let actual_account_id = chatgpt_account_id(&authenticated);
    if let (Some(expected), Some(actual)) = (expected_account_id, actual_account_id) {
        if expected != actual {
            anyhow::bail!(
                "Re-login account mismatch: expected ChatGPT account {expected}, received {actual}"
            );
        }
    }

    let normalize_email = |email: &str| email.trim().to_lowercase();
    if let (Some(expected), Some(actual)) =
        (existing.email.as_deref(), authenticated.email.as_deref())
    {
        if normalize_email(expected) != normalize_email(actual) {
            anyhow::bail!("Re-login identity mismatch: expected {expected}, received {actual}");
        }
    }

    let has_matching_account_id = matches!(
        (expected_account_id, actual_account_id),
        (Some(expected), Some(actual)) if expected == actual
    );
    let has_matching_email = matches!(
        (existing.email.as_deref(), authenticated.email.as_deref()),
        (Some(expected), Some(actual)) if normalize_email(expected) == normalize_email(actual)
    );
    if !has_matching_account_id && !has_matching_email {
        anyhow::bail!(
            "Could not verify that the new login belongs to '{}'",
            existing.name
        );
    }

    let mut updated = authenticated;
    updated.id.clone_from(&existing.id);
    updated.name.clone_from(&existing.name);
    updated.created_at = existing.created_at;
    updated.last_used_at = existing.last_used_at;
    if updated.email.is_none() {
        updated.email.clone_from(&existing.email);
    }
    if updated.plan_type.is_none() {
        updated.plan_type.clone_from(&existing.plan_type);
    }
    Ok(updated)
}

/// Replace a ChatGPT account's credentials after an explicitly requested
/// OAuth re-login while retaining the switcher's stable account identity.
pub fn replace_account_after_relogin(
    account_id: &str,
    authenticated: StoredAccount,
) -> Result<StoredAccount> {
    with_accounts_store(|store| {
        let account = store
            .accounts
            .iter_mut()
            .find(|account| account.id == account_id)
            .context("Account not found")?;
        let updated = reauthenticated_account(account, authenticated)?;
        account.clone_from(&updated);
        Ok(updated)
    })
}

/// Remove an account by ID
pub fn remove_account(account_id: &str) -> Result<()> {
    with_accounts_store(|store| {
        remove_account_from_store(store, account_id)?;
        Ok(())
    })
}

/// Forget a saved profile. Selection is cleared rather than activating another
/// account; removal must not change the live Codex login or require valid tokens.
pub(crate) fn remove_account_from_store(
    store: &mut AccountsStore,
    account_id: &str,
) -> Result<()> {
    if !store
        .accounts
        .iter()
        .any(|account| account.id == account_id)
    {
        anyhow::bail!("Account not found: {account_id}");
    }

    let removed_is_active = store.active_account_id.as_deref() == Some(account_id);
    store.accounts.retain(|account| account.id != account_id);
    store.masked_account_ids.retain(|id| id != account_id);
    if removed_is_active {
        store.active_account_id = None;
    }

    Ok(())
}

/// Update the active account ID
pub fn set_active_account(account_id: &str) -> Result<()> {
    with_accounts_store(|store| {
        if !store.accounts.iter().any(|a| a.id == account_id) {
            anyhow::bail!("Account not found: {account_id}");
        }

        store.active_account_id = Some(account_id.to_string());
        Ok(())
    })
}

/// Get an account by ID
pub fn get_account(account_id: &str) -> Result<Option<StoredAccount>> {
    let store = load_accounts()?;
    Ok(store.accounts.into_iter().find(|a| a.id == account_id))
}

/// Get the currently active account
pub fn get_active_account() -> Result<Option<StoredAccount>> {
    let store = load_accounts()?;
    let active_id = match &store.active_account_id {
        Some(id) => id,
        None => return Ok(None),
    };
    Ok(store.accounts.into_iter().find(|a| a.id == *active_id))
}

/// Update an account's last_used_at timestamp
pub fn touch_account(account_id: &str) -> Result<()> {
    with_accounts_store(|store| {
        if let Some(account) = store.accounts.iter_mut().find(|a| a.id == account_id) {
            account.last_used_at = Some(chrono::Utc::now());
        }
        Ok(())
    })
}

/// Update an account's metadata (name, email, plan_type, subscription expiry)
pub fn update_account_metadata(
    account_id: &str,
    name: Option<String>,
    email: Option<String>,
    plan_type: Option<String>,
    subscription_expires_at: Option<Option<DateTime<Utc>>>,
) -> Result<StoredAccount> {
    with_accounts_store(|store| {
        if let Some(ref new_name) = name {
            if store
                .accounts
                .iter()
                .any(|a| a.id != account_id && a.name == *new_name)
            {
                anyhow::bail!("An account with name '{new_name}' already exists");
            }
        }

        let account = store
            .accounts
            .iter_mut()
            .find(|a| a.id == account_id)
            .context("Account not found")?;

        if let Some(new_name) = name {
            account.name = new_name;
        }

        if email.is_some() {
            account.email = email;
        }

        if plan_type.is_some() {
            account.plan_type = plan_type;
        }

        if let Some(subscription_expires_at) = subscription_expires_at {
            account.subscription_expires_at = subscription_expires_at;
        }

        Ok(account.clone())
    })
}

/// Update ChatGPT OAuth tokens for an account and return the updated account.
pub fn update_account_chatgpt_tokens(
    account_id: &str,
    id_token: String,
    access_token: String,
    refresh_token: String,
    chatgpt_account_id: Option<String>,
    email: Option<String>,
    plan_type: Option<String>,
    subscription_expires_at: Option<DateTime<Utc>>,
) -> Result<StoredAccount> {
    with_accounts_store(|store| {
        let account = store
            .accounts
            .iter_mut()
            .find(|a| a.id == account_id)
            .context("Account not found")?;

        match &mut account.auth_data {
            AuthData::ChatGPT {
                id_token: stored_id_token,
                access_token: stored_access_token,
                refresh_token: stored_refresh_token,
                account_id: stored_account_id,
            } => {
                *stored_id_token = id_token;
                *stored_access_token = access_token;
                *stored_refresh_token = refresh_token;
                if let Some(new_account_id) = chatgpt_account_id {
                    *stored_account_id = Some(new_account_id);
                }
            }
            AuthData::ApiKey { .. } => {
                anyhow::bail!("Cannot update OAuth tokens for an API key account");
            }
        }

        if let Some(new_email) = email {
            account.email = Some(new_email);
        }

        if let Some(new_plan_type) = plan_type {
            account.plan_type = Some(new_plan_type);
        }

        if let Some(subscription_expires_at) = subscription_expires_at {
            account.subscription_expires_at = Some(subscription_expires_at);
        }

        Ok(account.clone())
    })
}

/// Get the list of masked account IDs
pub fn get_masked_account_ids() -> Result<Vec<String>> {
    let store = load_accounts()?;
    Ok(store.masked_account_ids.clone())
}

/// Set the list of masked account IDs
pub fn set_masked_account_ids(ids: Vec<String>) -> Result<()> {
    with_accounts_store(|store| {
        store.masked_account_ids = ids;
        Ok(())
    })
}

#[cfg(test)]
mod tests {
    use super::{reauthenticated_account, remove_account_from_store, sync_active_account_tokens};
    use crate::types::{AccountsStore, AuthData, AuthDotJson, StoredAccount, TokenData};
    use base64::Engine;

    fn account(name: &str, account_id: &str, suffix: &str) -> StoredAccount {
        StoredAccount::new_chatgpt(
            name.into(),
            None,
            None,
            None,
            format!("id-{suffix}"),
            format!("access-{suffix}"),
            format!("refresh-{suffix}"),
            Some(account_id.into()),
        )
    }

    fn auth(account_id: &str, suffix: &str) -> AuthDotJson {
        AuthDotJson {
            openai_api_key: None,
            tokens: Some(TokenData {
                id_token: format!("id-{suffix}"),
                access_token: format!("access-{suffix}"),
                refresh_token: format!("refresh-{suffix}"),
                account_id: Some(account_id.into()),
            }),
            last_refresh: None,
        }
    }

    fn refresh_token(account: &StoredAccount) -> &str {
        match &account.auth_data {
            AuthData::ChatGPT { refresh_token, .. } => refresh_token,
            AuthData::ApiKey { .. } => panic!("expected ChatGPT account"),
        }
    }

    fn id_token_with_account_id(account_id: &str, suffix: &str) -> String {
        let payload =
            format!(r#"{{"https://api.openai.com/auth":{{"chatgpt_account_id":"{account_id}"}}}}"#);
        let encoded = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(payload);
        format!("header.{encoded}.{suffix}")
    }

    fn id_token_with_identity(account_id: &str, email: &str, suffix: &str) -> String {
        let payload = serde_json::json!({
            "email": email,
            "https://api.openai.com/auth": { "chatgpt_account_id": account_id }
        });
        let encoded = base64::engine::general_purpose::URL_SAFE_NO_PAD
            .encode(serde_json::to_vec(&payload).unwrap());
        format!("header.{encoded}.{suffix}")
    }

    #[test]
    fn unchanged_account_refresh_preserves_the_watched_file() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("accounts.json");
        let edit = |version| super::with_accounts_store_at(&path, |store| {
            store.version = version;
            Ok(())
        });
        edit(1).unwrap();
        let marker = std::time::SystemTime::UNIX_EPOCH + std::time::Duration::from_secs(3600);
        std::fs::File::options().write(true).open(&path).unwrap().set_modified(marker).unwrap();
        let original = std::fs::metadata(&path).unwrap().modified().unwrap();
        edit(1).unwrap();
        assert_eq!(std::fs::metadata(&path).unwrap().modified().unwrap(), original);
        edit(2).unwrap();
        assert_ne!(std::fs::metadata(&path).unwrap().modified().unwrap(), original);
    }

    #[test]
    fn does_not_copy_another_persons_tokens_from_the_same_team_workspace() {
        let mut active = account("A", "shared-team", "old");
        active.email = Some("person@example.com".into());
        if let AuthData::ChatGPT { id_token, .. } = &mut active.auth_data {
            *id_token = id_token_with_identity("shared-team", "person@example.com", "old");
        }
        let mut store = AccountsStore {
            active_account_id: Some(active.id.clone()),
            accounts: vec![active],
            ..AccountsStore::default()
        };

        let mut other_person = auth("shared-team", "new");
        other_person.tokens.as_mut().unwrap().id_token =
            id_token_with_identity("shared-team", "other@example.com", "new");
        assert!(!sync_active_account_tokens(&mut store, &other_person));
        assert_eq!(refresh_token(&store.accounts[0]), "refresh-old");

        let mut rotated = auth("shared-team", "rotated");
        rotated.tokens.as_mut().unwrap().id_token =
            id_token_with_identity("shared-team", "PERSON@example.com", "rotated");
        assert!(sync_active_account_tokens(&mut store, &rotated));
        assert_eq!(refresh_token(&store.accounts[0]), "refresh-rotated");
    }

    #[test]
    fn preserves_rotated_tokens_before_switching_away_and_back() {
        let account_a = account("A", "workspace-a", "a1");
        let account_a_id = account_a.id.clone();
        let account_b = account("B", "workspace-b", "b1");
        let account_b_id = account_b.id.clone();
        let mut store = AccountsStore {
            accounts: vec![account_a, account_b],
            active_account_id: Some(account_a_id.clone()),
            ..AccountsStore::default()
        };

        assert!(!sync_active_account_tokens(
            &mut store,
            &auth("workspace-b", "wrong-account")
        ));
        assert_eq!(refresh_token(&store.accounts[0]), "refresh-a1");

        let mut auth_without_top_level_id = auth("workspace-b", "missing-id");
        let tokens = auth_without_top_level_id.tokens.as_mut().unwrap();
        tokens.id_token = id_token_with_account_id("workspace-b", "signature");
        tokens.account_id = None;
        assert!(!sync_active_account_tokens(
            &mut store,
            &auth_without_top_level_id
        ));
        assert_eq!(refresh_token(&store.accounts[0]), "refresh-a1");

        let mut auth_without_identity = auth("workspace-a", "unknown");
        auth_without_identity.tokens.as_mut().unwrap().account_id = None;
        assert!(!sync_active_account_tokens(
            &mut store,
            &auth_without_identity
        ));
        assert_eq!(refresh_token(&store.accounts[0]), "refresh-a1");

        assert!(sync_active_account_tokens(
            &mut store,
            &auth("workspace-a", "a2")
        ));
        store.active_account_id = Some(account_b_id);

        let restored_a = store
            .accounts
            .iter()
            .find(|account| account.id == account_a_id)
            .unwrap();
        let AuthData::ChatGPT { refresh_token, .. } = &restored_a.auth_data else {
            panic!("expected ChatGPT account");
        };
        assert_eq!(refresh_token, "refresh-a2");
    }

    #[test]
    fn rejects_live_tokens_when_stored_account_identity_is_unknown() {
        let mut account = account("A", "workspace-a", "a1");
        let account_id = account.id.clone();
        let AuthData::ChatGPT {
            id_token,
            account_id: chatgpt_account_id,
            ..
        } = &mut account.auth_data
        else {
            panic!("expected ChatGPT account");
        };
        *id_token = "opaque-id-token".into();
        *chatgpt_account_id = None;

        let mut store = AccountsStore {
            accounts: vec![account],
            active_account_id: Some(account_id),
            ..AccountsStore::default()
        };

        assert!(!sync_active_account_tokens(
            &mut store,
            &auth("workspace-a", "a2")
        ));
        assert_eq!(refresh_token(&store.accounts[0]), "refresh-a1");
    }

    #[test]
    fn derives_stored_identity_from_id_token_and_backfills_account_id() {
        let mut account = account("A", "workspace-a", "a1");
        let account_id = account.id.clone();
        let AuthData::ChatGPT {
            id_token,
            account_id: chatgpt_account_id,
            ..
        } = &mut account.auth_data
        else {
            panic!("expected ChatGPT account");
        };
        *id_token = id_token_with_account_id("workspace-a", "stored");
        *chatgpt_account_id = None;

        let mut store = AccountsStore {
            accounts: vec![account],
            active_account_id: Some(account_id),
            ..AccountsStore::default()
        };

        assert!(sync_active_account_tokens(
            &mut store,
            &auth("workspace-a", "a2")
        ));
        let AuthData::ChatGPT { account_id, .. } = &store.accounts[0].auth_data else {
            panic!("expected ChatGPT account");
        };
        assert_eq!(account_id.as_deref(), Some("workspace-a"));
        assert_eq!(refresh_token(&store.accounts[0]), "refresh-a2");
    }

    #[test]
    fn relogin_replaces_credentials_but_preserves_switcher_identity() {
        let mut existing = account("Saved name", "workspace-a", "old");
        existing.email = Some("Person@Example.com".into());
        existing.last_used_at = Some(chrono::Utc::now());
        let original_id = existing.id.clone();
        let original_created_at = existing.created_at;
        let original_last_used_at = existing.last_used_at;

        let mut authenticated = account("OAuth-generated name", "workspace-a", "new");
        authenticated.email = Some("person@example.com".into());
        authenticated.plan_type = Some("pro".into());

        let updated = reauthenticated_account(&existing, authenticated).unwrap();

        assert_eq!(updated.id, original_id);
        assert_eq!(updated.name, "Saved name");
        assert_eq!(updated.created_at, original_created_at);
        assert_eq!(updated.last_used_at, original_last_used_at);
        assert_eq!(updated.plan_type.as_deref(), Some("pro"));
        assert_eq!(refresh_token(&updated), "refresh-new");
    }

    #[test]
    fn relogin_rejects_a_different_chatgpt_account() {
        let mut existing = account("Saved name", "workspace-a", "old");
        existing.email = Some("person@example.com".into());
        let mut authenticated = account("OAuth-generated name", "workspace-b", "new");
        authenticated.email = Some("person@example.com".into());

        let error = reauthenticated_account(&existing, authenticated).unwrap_err();

        assert!(error.to_string().contains("account mismatch"));
        assert_eq!(refresh_token(&existing), "refresh-old");
    }

    #[test]
    fn relogin_rejects_a_different_email() {
        let mut existing = account("Saved name", "workspace-a", "old");
        existing.email = Some("person@example.com".into());
        let mut authenticated = account("OAuth-generated name", "workspace-a", "new");
        authenticated.email = Some("other@example.com".into());

        let error = reauthenticated_account(&existing, authenticated).unwrap_err();

        assert!(error.to_string().contains("identity mismatch"));
        assert_eq!(refresh_token(&existing), "refresh-old");
    }

    #[test]
    fn deleting_active_account_clears_selection_and_cleans_masked_state() {
        let account_a = account("A", "workspace-a", "a");
        let account_a_id = account_a.id.clone();
        let account_b = account("B", "workspace-b", "b");
        let account_b_id = account_b.id.clone();
        let mut store = AccountsStore {
            accounts: vec![account_a, account_b],
            active_account_id: Some(account_a_id.clone()),
            masked_account_ids: vec![account_a_id.clone(), account_b_id.clone()],
            ..AccountsStore::default()
        };

        remove_account_from_store(&mut store, &account_a_id).unwrap();

        assert!(store.active_account_id.is_none());
        assert_eq!(store.masked_account_ids, vec![account_b_id]);
        assert_eq!(store.accounts.len(), 1);
    }

    #[test]
    fn deleting_last_active_account_clears_active_and_masked_state() {
        let only_account = account("Only", "workspace-only", "only");
        let account_id = only_account.id.clone();
        let mut store = AccountsStore {
            accounts: vec![only_account],
            active_account_id: Some(account_id.clone()),
            masked_account_ids: vec![account_id.clone()],
            ..AccountsStore::default()
        };

        remove_account_from_store(&mut store, &account_id).unwrap();
        assert!(store.accounts.is_empty());
        assert!(store.active_account_id.is_none());
        assert!(store.masked_account_ids.is_empty());
    }

    #[test]
    fn deleting_inactive_account_preserves_active_account() {
        let account_a = account("A", "workspace-a", "a");
        let account_a_id = account_a.id.clone();
        let account_b = account("B", "workspace-b", "b");
        let account_b_id = account_b.id.clone();
        let mut store = AccountsStore {
            accounts: vec![account_a, account_b],
            active_account_id: Some(account_a_id.clone()),
            masked_account_ids: vec![account_b_id.clone()],
            ..AccountsStore::default()
        };

        remove_account_from_store(&mut store, &account_b_id).unwrap();
        assert_eq!(
            store.active_account_id.as_deref(),
            Some(account_a_id.as_str())
        );
        assert!(store.masked_account_ids.is_empty());
    }

    #[test]
    fn deleting_unknown_account_does_not_mutate_store() {
        let account_a = account("A", "workspace-a", "a");
        let account_a_id = account_a.id.clone();
        let mut store = AccountsStore {
            accounts: vec![account_a],
            active_account_id: Some(account_a_id.clone()),
            masked_account_ids: vec![account_a_id],
            ..AccountsStore::default()
        };
        let original = serde_json::to_value(&store).unwrap();

        let error = remove_account_from_store(&mut store, "missing").unwrap_err();

        assert!(error.to_string().contains("Account not found"));
        assert_eq!(serde_json::to_value(&store).unwrap(), original);
    }
}
