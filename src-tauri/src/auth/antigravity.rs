//! Antigravity desktop session snapshots.

use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::{LazyLock, Mutex};

#[cfg(windows)]
use std::os::windows::process::CommandExt;

use anyhow::{Context, Result};
use base64::{engine::general_purpose::STANDARD as BASE64, Engine as _};
use chrono::{DateTime, Utc};
use reqwest::header::{HeaderMap, HeaderName, HeaderValue};
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use super::get_config_dir;

const AUTH_STATUS_KEY: &str = "antigravityAuthStatus";
const OAUTH_TOKEN_KEY: &str = "antigravityUnifiedStateSync.oauthToken";
#[cfg(windows)]
const CREDENTIAL_TARGET: &str = "gemini:antigravity";
#[cfg(windows)]
const CREDENTIAL_USER: &str = "antigravity";
const USER_STATUS_PATH: &str = "/exa.language_server_pb.LanguageServerService/GetUserStatus";

static OPERATION_LOCK: LazyLock<Mutex<()>> = LazyLock::new(|| Mutex::new(()));

#[derive(Debug, Clone)]
struct AntigravitySessionSnapshot {
    keychain_only: bool,
    profile_name: Option<String>,
    email: Option<String>,
    auth_status: String,
    oauth_token: String,
    credential_base64: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct AntigravityAccount {
    #[serde(default, rename = "linux_agy", alias = "agy_cli")]
    agy_cli: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    agy_auto_checked_at: Option<DateTime<Utc>>,
    #[serde(default)]
    keychain_only: bool,
    #[serde(default)]
    profile_name: Option<String>,
    id: String,
    name: String,
    email: Option<String>,
    auth_status: String,
    oauth_token: String,
    credential_base64: String,
    created_at: DateTime<Utc>,
    last_used_at: Option<DateTime<Utc>>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
struct AntigravityAccountsStore {
    #[serde(default = "default_version")]
    version: u32,
    #[serde(default)]
    active_account_id: Option<String>,
    #[serde(default)]
    active_agy_account_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pending_agy_account_id: Option<String>,
    #[serde(default)]
    accounts: Vec<AntigravityAccount>,
}

fn default_version() -> u32 {
    1
}

#[derive(Debug, Clone, Serialize)]
pub struct AntigravityAccountInfo {
    pub can_warm_inactive: bool,
    pub id: String,
    pub name: String,
    pub email: Option<String>,
    pub is_active: bool,
    pub agy_cli: bool,
    // Existing MCP consumers may still read the original property.
    #[serde(rename = "linux_agy")]
    legacy_cli_indicator: bool,
    pub created_at: DateTime<Utc>,
    pub last_used_at: Option<DateTime<Utc>>,
}

impl AntigravityAccountInfo {
    fn from_account(account: &AntigravityAccount, active_id: Option<&str>) -> Self {
        Self {
            id: account.id.clone(),
            name: account.name.clone(),
            email: account.email.clone(),
            is_active: active_id == Some(account.id.as_str()),
            agy_cli: account.agy_cli,
            can_warm_inactive: account.agy_cli && cfg!(target_os = "linux"),
            legacy_cli_indicator: account.agy_cli,
            created_at: account.created_at,
            last_used_at: account.last_used_at,
        }
    }
}

#[derive(Debug, Clone, Serialize)]
pub struct AntigravityProcessInfo {
    pub count: usize,
    pub can_switch: bool,
    pub process_names: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct KillAntigravityProcessesResult {
    pub targeted_count: usize,
    pub killed_process_names: Vec<String>,
    pub failed_process_names: Vec<String>,
}

pub fn list_antigravity_accounts() -> Result<Vec<AntigravityAccountInfo>> {
    let store = load_store()?;
    let active_id = store.active_account_id.as_deref();
    Ok(store
        .accounts
        .iter()
        .map(|account| {
            let selected = if account.agy_cli {
                store.active_agy_account_id.as_deref()
            } else {
                active_id
            };
            AntigravityAccountInfo::from_account(account, selected)
        })
        .collect())
}

pub(super) fn read_agy_login() -> Result<(String, Vec<u8>)> {
    let credential = super::antigravity_cli::read_credential()?;
    let email = super::antigravity_cli::probe_identity()?;
    anyhow::ensure!(
        super::antigravity_cli::read_credential()? == credential,
        "The agy login changed while checking its email. Try again once agy finishes signing in."
    );
    Ok((email, credential))
}

pub fn capture_agy_account(name: String) -> Result<AntigravityAccountInfo> {
    with_store(|store| {
        let (email, credential) = read_agy_login()?;
        store.pending_agy_account_id = None;
        Ok(upsert_agy_account(store, name.trim(), email, &credential))
    })
}

#[cfg(target_os = "linux")]
pub(super) fn save_current_agy_before_add() -> Result<()> {
    let live = BASE64.encode(super::antigravity_cli::read_credential()?);
    let saved = load_store()?;
    if !saved.accounts.iter().any(|a| a.agy_cli && a.credential_base64 == live
        && Some(&a.id) == saved.active_agy_account_id.as_ref()) {
        capture_agy_account(String::new())?;
    }
    Ok(())
}

#[cfg(target_os = "linux")]
pub(super) fn save_additional_agy_account(email: String, credential: &[u8]) -> Result<()> {
    with_store(|store| {
        let active = store.active_agy_account_id.clone();
        anyhow::ensure!(!store.accounts.iter().any(|a| a.agy_cli && a.email.as_ref() == Some(&email)
            && Some(&a.id) == active.as_ref()),
            "This agy account is already active. Choose another Google account.");
        upsert_agy_account(store, "", email, credential);
        store.active_agy_account_id = active;
        Ok(())
    })
}

fn upsert_agy_account(
    store: &mut AntigravityAccountsStore,
    name: &str,
    email: String,
    credential: &[u8],
) -> AntigravityAccountInfo {
    let encoded = BASE64.encode(credential);
    // Older macOS CLI-only captures may have no email. Reuse their ID and
    // label only when the live credential proves which snapshot they contain.
    if !store.accounts.iter().any(|a| a.agy_cli && a.email.as_ref() == Some(&email)) {
        if let Some(legacy) = store.accounts.iter_mut().find(|a| !a.agy_cli && a.keychain_only
            && a.credential_base64 == encoded && a.email.as_ref().is_none_or(|e| e == &email))
        {
            legacy.agy_cli = true;
            legacy.email = Some(email.clone());
            if store.active_account_id.as_ref() == Some(&legacy.id) {
                store.active_account_id = None;
            }
        }
    }
    if cfg!(any(windows, target_os = "macos")) {
        // The IDE and CLI share the OS credential. Do not later reconcile a
        // newer CLI credential into an unrelated saved IDE snapshot.
        if let Some(ide) = store.accounts.iter().find(|a| Some(&a.id) == store.active_account_id.as_ref()) {
            if ide.email.as_deref() != Some(&email) && ide.credential_base64 != encoded {
                store.active_account_id = None;
            }
        }
    }
    let account = if let Some(account) = store
        .accounts
        .iter_mut()
        .find(|account| account.agy_cli && account.email.as_deref() == Some(email.as_str()))
    {
        account.credential_base64 = BASE64.encode(credential);
        if !name.is_empty() {
            account.name = name.to_owned();
        }
        account
    } else {
        store.accounts.push(AntigravityAccount {
            agy_cli: true,
            agy_auto_checked_at: None,
            keychain_only: true,
            profile_name: None,
            id: Uuid::new_v4().to_string(),
            name: if name.is_empty() {
                email.clone()
            } else {
                name.to_owned()
            },
            email: Some(email),
            auth_status: String::new(),
            oauth_token: String::new(),
            credential_base64: BASE64.encode(credential),
            created_at: Utc::now(),
            last_used_at: None,
        });
        store.accounts.last_mut().unwrap()
    };
    store.active_agy_account_id = Some(account.id.clone());
    AntigravityAccountInfo::from_account(account, store.active_agy_account_id.as_deref())
}

pub fn capture_antigravity_account(name: String) -> Result<AntigravityAccountInfo> {
    with_store(|store| {
        let snapshot = read_current_session_snapshot()?;
        if cfg!(any(windows, target_os = "macos")) && !snapshot.keychain_only {
            if let Some(cli) = store.accounts.iter().find(|a| a.agy_cli && a.credential_base64 == snapshot.credential_base64) {
                if let (Some(cli_email), Some(ide_email)) = (&cli.email, &snapshot.email) {
                    anyhow::ensure!(cli_email.eq_ignore_ascii_case(ide_email),
                        "The IDE and agy are signed in to different accounts. Sign in to the same account in both before capturing an IDE profile.");
                } else if snapshot.email.is_none() {
                    // An unidentified new profile can still be captured. Reject
                    // only a pair that contradicts a previously verified IDE login.
                    let conflicts = store.accounts.iter().any(|other| !other.agy_cli
                        && other.oauth_token == snapshot.oauth_token
                        && other.email.as_ref().zip(cli.email.as_ref()).is_some_and(|(a,b)| !a.eq_ignore_ascii_case(b)));
                    anyhow::ensure!(!conflicts, "The saved IDE identity differs from the shared agy login. Sign in to that account in the IDE before capturing.");
                }
            }
        }
        insert_captured_account(store, account_from_snapshot(name, snapshot))
    })
}

fn insert_captured_account(
    store: &mut AntigravityAccountsStore,
    snapshot: AntigravityAccount,
) -> Result<AntigravityAccountInfo> {
    if store
        .accounts
        .iter()
        .any(|account| !account.agy_cli && account.name == snapshot.name)
    {
        anyhow::bail!(
            "An Antigravity account named '{}' already exists",
            snapshot.name
        );
    }
    if snapshot.email.as_ref().is_some_and(|email| {
        store
            .accounts
            .iter()
            .any(|account| !account.agy_cli && account.email.as_ref() == Some(email))
    }) {
        anyhow::bail!("This Antigravity account has already been captured");
    }

    store.accounts.push(snapshot.clone());
    // Capture always describes the live login, including accounts signed in
    // outside the switcher. Keeping the first capture active corrupts the
    // next reconciliation (or incorrectly blocks it as an identity mismatch).
    store.active_account_id = Some(snapshot.id.clone());
    Ok(AntigravityAccountInfo::from_account(
        &snapshot,
        store.active_account_id.as_deref(),
    ))
}

pub(crate) fn validate_agy_switch_target(id: &str) -> Result<()> {
    let _lock = lock_operations()?;
    let store = load_store()?;
    let target = store.accounts.iter().find(|a| a.id == id && a.agy_cli).context("Saved agy account not found")?;
    anyhow::ensure!(target.email.is_some() && !BASE64.decode(&target.credential_base64)?.is_empty(),
        "Capture the target agy account before switching");
    let (email, _) = read_agy_login()?;
    anyhow::ensure!(target.email.as_ref() != Some(&email), "This agy account is already active");
    Ok(())
}

pub fn switch_antigravity_account(account_id: &str, force: bool) -> Result<bool> {
    let _lock = lock_operations()?;
    let mut store = load_store()?;
    if let Some(_account) = store
        .accounts
        .iter()
        .find(|account| account.id == account_id && account.agy_cli)
        .cloned()
    {
        return switch_agy_account(&mut store, &_account, None, super::antigravity_cli::ensure_stopped, || Ok(())).map(|()| true);
    }
    #[cfg(any(windows, target_os = "macos"))]
    if store.pending_agy_account_id.is_some() {
        super::antigravity_cli::ensure_stopped()?;
        recover_agy_switch(&mut store)?;
    }
    // The frontend force-close flow must actually finish before replacing
    // credentials; a force flag is not proof that macOS processes exited.
    if !force || cfg!(any(windows, target_os = "macos")) {
        ensure_antigravity_not_running()?;
    }

    if store.active_account_id.as_deref() == Some(account_id) {
        return Ok(false);
    }

    let live_snapshot = if store.active_account_id.is_some() {
        Some(
            read_current_session_snapshot()
                .context("Failed to preserve the active Antigravity session before switching")?,
        )
    } else {
        read_current_session_snapshot().ok()
    };

    if let Some(snapshot) = live_snapshot.as_ref() {
        reconcile_active_account_snapshot(&mut store, snapshot)?;
    }

    let target = store
        .accounts
        .iter()
        .find(|account| account.id == account_id)
        .cloned()
        .context("Antigravity account not found")?;
    validate_account_identity(&target)?;

    // Persist the freshly reconciled active snapshot before overwriting the
    // desktop session. Atomic replacement keeps the previous store intact on error.
    save_store(&store)?;
    let rollback_account = store
        .active_account_id
        .as_deref()
        .and_then(|id| store.accounts.iter().find(|account| account.id == id))
        .cloned()
        .or_else(|| {
            live_snapshot
                .clone()
                .map(|snapshot| account_from_snapshot("rollback".to_string(), snapshot))
        });

    write_session(&target)?;

    store.active_account_id = Some(target.id.clone());
    if cfg!(any(windows, target_os = "macos")) {
        store.active_agy_account_id = store.accounts.iter()
            .find(|a| a.agy_cli && a.credential_base64 == target.credential_base64).map(|a| a.id.clone());
    }
    if let Some(account) = store
        .accounts
        .iter_mut()
        .find(|account| account.id == account_id)
    {
        account.last_used_at = Some(Utc::now());
    }

    if let Err(save_error) = save_store(&store) {
        let rollback_error = rollback_account
            .as_ref()
            .and_then(|account| write_session(account).err());
        return match rollback_error {
            Some(rollback_error) => Err(anyhow::anyhow!(
                "Failed to save the selected Antigravity account: {save_error:#}. Session rollback also failed: {rollback_error:#}"
            )),
            None => Err(save_error.context(
                "Failed to save the selected Antigravity account; the previous session was restored",
            )),
        };
    }

    Ok(false)
}

pub(crate) fn switch_agy_after_capture(id: &str) -> Result<()> {
    let _lock = lock_operations()?;
    let mut store = load_store()?;
    let target = store.accounts.iter().find(|a| a.agy_cli && a.id == id)
        .context("Saved agy account not found")?.clone();
    switch_agy_account(&mut store, &target, None, || Ok(()), || Ok(()))
}

fn switch_agy_account(
    store: &mut AntigravityAccountsStore,
    target: &AntigravityAccount,
    auto: Option<(&[u8], [Option<u8>; 2])>,
    check_processes: impl Fn() -> Result<()>,
    recheck: impl FnOnce() -> Result<()>,
) -> Result<()> {
    use super::antigravity_cli::{probe_identity, read_credential, read_usage, replace_credential};

    check_processes()?;
    recover_agy_switch(store)?;
    let (live_email, previous) = read_agy_login()?;
    let target_email = target.email.as_deref().context("Saved agy account has no verified email")?;
    if let Some((expected_credential, _)) = auto {
        anyhow::ensure!(previous == expected_credential, "The agy login changed during the quota check");
    }
    upsert_agy_account(store, "", live_email.clone(), &previous);
    save_store(store)?;
    if live_email == target_email {
        return Ok(());
    }

    let replacement = BASE64
        .decode(&target.credential_base64)
        .context("Stored agy credential is invalid")?;
    recheck()?;
    // Keep the current selection and both snapshots on disk until verification
    // commits, so another check can recover an interrupted credential change.
    store.pending_agy_account_id = Some(target.id.clone());
    save_store(store)?;
    let result = replace_and_verify_agy_login(
        &previous,
        replacement,
        |expected, next| {
            check_processes()?;
            replace_credential(expected, next)
        },
        |rollback_credential| {
            let email = probe_identity()?;
            anyhow::ensure!(
                email == target_email,
                "agy reported a different account than the selected login"
            );
            check_processes()?;
            *rollback_credential = read_credential()?;
            if let Some((_, current_headroom)) = auto {
                let candidate = read_usage(rollback_credential)?.headroom();
                anyhow::ensure!(
                    agy_candidate_has_headroom(current_headroom, candidate),
                    "The candidate agy account lacks verified quota in a monitored model group"
                );
                check_processes()?;
            }
            upsert_agy_account(store, "", email, rollback_credential);
            if let Some(account) = store.accounts.iter_mut().find(|account| account.id == target.id) {
                account.last_used_at = Some(Utc::now());
            }
            store.pending_agy_account_id = None;
            save_store(store)
        },
    );
    if result.is_err() {
        // A failed check usually restored the live credential already. Clear
        // the marker only if the persisted snapshots can confirm that state.
        let _ = load_store().and_then(|mut persisted| recover_agy_switch(&mut persisted));
    }
    result
}

fn recover_agy_switch(store: &mut AntigravityAccountsStore) -> Result<()> {
    use super::antigravity_cli::{ensure_stopped, read_credential, replace_credential};

    let Some(pending_id) = store.pending_agy_account_id.as_deref() else {
        return Ok(());
    };
    let credential_for = |id: Option<&str>| -> Result<Vec<u8>> {
        let account = store.accounts.iter().find(|account| account.agy_cli && Some(account.id.as_str()) == id)
            .context("An interrupted agy switch is missing a saved login. Verify and capture the current agy login.")?;
        BASE64.decode(&account.credential_base64).context("Stored agy credential is invalid")
    };
    let before = credential_for(store.active_agy_account_id.as_deref())?;
    let live = read_credential()?;
    if live != before {
        let staged = credential_for(Some(pending_id))?;
        anyhow::ensure!(live == staged, "The agy login changed after an interrupted switch. Verify and capture the current agy login.");
        ensure_stopped()?;
        replace_credential(&staged, &before)?;
    }
    store.pending_agy_account_id = None;
    save_store(store)
}

#[derive(Clone, Serialize, Deserialize)]
pub struct SavedAgyQuota {
    pub usage: super::antigravity_cli::AgyUsageInfo,
    pub reported_at: DateTime<Utc>,
}

fn quota_path(id: &str) -> Result<PathBuf> {
    Ok(get_config_dir()?.join("agy-quota").join(format!("{}.json", Uuid::parse_str(id)?)))
}

fn store_quota(id: &str, usage: super::antigravity_cli::AgyUsageInfo) -> Result<SavedAgyQuota> {
    let report = SavedAgyQuota { usage, reported_at: Utc::now() };
    super::atomic::write_private(&quota_path(id)?, &serde_json::to_vec(&report)?)?;
    Ok(report)
}

pub(crate) fn cached_agy_quota(id: &str) -> Result<Option<SavedAgyQuota>> {
    Ok(fs::read(quota_path(id)?).ok().and_then(|bytes| serde_json::from_slice(&bytes).ok()))
}

pub fn saved_agy_quota(id: &str) -> Result<Option<SavedAgyQuota>> {
    let store = load_store()?;
    #[cfg_attr(not(target_os = "linux"), allow(unused_variables))]
    let account = store.accounts.iter().find(|a| a.id == id && a.agy_cli).context("Unknown agy account")?;
    let cached = cached_agy_quota(id)?;
    #[cfg(target_os = "linux")]
    if store.active_agy_account_id.as_deref() != Some(id) && store.pending_agy_account_id.is_none()
        && cached.as_ref().is_none_or(|q| Utc::now() - q.reported_at >= chrono::Duration::minutes(1)) {
        let credential = BASE64.decode(&account.credential_base64)?;
        if let Ok((mut usage, refreshed)) = super::provider_login::isolated_agy_quota(&credential) {
            let _lock = lock_operations()?;
            let mut latest = load_store()?;
            let saved = latest.accounts.iter_mut().find(|a| a.id == id && a.agy_cli && a.credential_base64 == account.credential_base64)
                .context("Saved agy login changed while checking quota")?;
            if let Some(updated) = refreshed {
                if latest.active_agy_account_id.as_deref() != Some(id) && latest.pending_agy_account_id.is_none() {
                    saved.credential_base64 = BASE64.encode(updated);
                    save_store(&latest)?;
                }
            }
            usage.email.clone_from(&account.email);
            return store_quota(id, usage).map(Some);
        }
    }
    Ok(cached)
}

pub(super) fn check_agy_warmup_quota(usage: &super::antigravity_cli::AgyUsageInfo) -> Result<()> {
    let group = usage.gemini.as_ref().context("Gemini quota unavailable")?;
    let weekly = group.weekly.as_ref().context("Weekly Gemini quota unavailable")?;
    let now = Utc::now();
    anyhow::ensure!(weekly.remaining_percent > 0 && weekly.reset_at.as_ref().is_none_or(|date|
        DateTime::parse_from_rfc3339(date).is_ok_and(|reset| reset > now)), "Waiting for weekly Gemini quota");
    let (window, duration) = match &group.five_hour {
        Some(short) => (short, chrono::Duration::hours(5)),
        None => (weekly, chrono::Duration::weeks(1)),
    };
    anyhow::ensure!(window.remaining_percent == 100 && window.reset_at.as_ref().is_none_or(|date|
        DateTime::parse_from_rfc3339(date).is_ok_and(|reset|
            (reset.to_utc() - now - duration).num_seconds().abs() <= 300)), "Waiting for a fresh Gemini window");
    Ok(())
}

pub fn warm_agy_account(id: &str) -> Result<()> {
    use super::antigravity_cli as cli;
    let _lock = lock_operations()?;
    let mut store = load_store()?;
    anyhow::ensure!(store.pending_agy_account_id.is_none(), "Finish the pending agy switch first");
    let active = store.active_agy_account_id.as_deref() == Some(id);
    let account = store.accounts.iter_mut().find(|a| a.id == id && a.agy_cli).context("Unknown agy login")?;
    if active {
        #[cfg(target_os = "macos")]
        let email = cli::probe_identity()?;
        #[cfg(not(target_os = "macos"))]
        let (email, credential) = read_agy_login()?;
        anyhow::ensure!(account.email.as_ref().is_some_and(|e| e.eq_ignore_ascii_case(&email)), "The live agy login changed");
        #[cfg(target_os = "macos")]
        {
            check_agy_warmup_quota(&cli::query_usage()?)?;
            anyhow::ensure!(cli::probe_identity()? == email, "The live agy login changed");
        }
        #[cfg(not(target_os = "macos"))]
        check_agy_warmup_quota(&cli::read_usage(&credential)?)?;
        return cli::warm_gemini_pool();
    }
    #[cfg(target_os = "linux")]
    {
        let credential = BASE64.decode(&account.credential_base64)?;
        let (_, refreshed, error) = super::provider_login::isolated_agy_request(&credential, true)?;
        if let Some(updated) = refreshed {
            account.credential_base64 = BASE64.encode(updated);
            save_store(&store)?;
        }
        if let Some(reason) = error { anyhow::bail!(reason); }
        Ok(())
    }
    #[cfg(not(target_os = "linux"))]
    anyhow::bail!("Select this agy login before warming it on this platform")
}

// Only the CLI touches Keychain during a routine macOS refresh. Check the
// email on both sides of the query before attributing quota to a login.
#[cfg(target_os = "macos")]
pub fn get_live_agy_usage() -> Result<super::antigravity_cli::AgyUsageInfo> {
    use super::antigravity_cli::{login_status_email, query_usage, AgyUsageInfo};

    let _lock = lock_operations()?;
    let before = login_status_email().ok().flatten();
    let report = query_usage();
    let Some(email) = login_status_email().ok().flatten() else {
        return report;
    };
    if before.as_ref() != Some(&email) || report.is_err() {
        // The latest identity is still useful, but don't replace saved quota
        // with a failed reading or quotas from a different account.
        return Ok(AgyUsageInfo { email: Some(email), gemini: None, claude_and_gpt: None });
    }
    let mut usage = report?;
    usage.email = Some(email);
    cache_live_agy_quota(load_store().ok().as_ref(), &usage);
    Ok(usage)
}

#[cfg(not(target_os = "macos"))]
pub fn get_live_agy_usage() -> Result<super::antigravity_cli::AgyUsageInfo> {
    use super::antigravity_cli::{read_credential, read_usage};
    use sha2::{Digest, Sha256};

    static VERIFIED_EMAIL: Mutex<Option<([u8; 32], String)>> = Mutex::new(None);
    let _lock = lock_operations()?;
    let credential = read_credential()?;
    let mut usage = read_usage(&credential)?;
    let store = load_store().ok();
    if let Some(email) = store.as_ref().and_then(|store| agy_email_for_credential(store, &credential))
    {
        usage.email = Some(email);
    } else {
        let fingerprint: [u8; 32] = Sha256::digest(&credential).into();
        let mut cache = VERIFIED_EMAIL.lock().map_err(|_| anyhow::anyhow!("Could not read the verified agy login"))?;
        if let Some((_, email)) = cache.as_ref().filter(|(known, _)| *known == fingerprint) {
            usage.email = Some(email.clone());
        } else {
            let email = super::antigravity_cli::probe_identity().ok();
            anyhow::ensure!(
                read_credential()? == credential,
                "The agy login changed while checking its email. Refresh quota to check the new login."
            );
            if let Some(email) = email {
                *cache = Some((fingerprint, email.clone()));
                usage.email = Some(email);
            }
        }
    }
    cache_live_agy_quota(store.as_ref(), &usage);
    Ok(usage)
}

fn cache_live_agy_quota(store: Option<&AntigravityAccountsStore>, usage: &super::antigravity_cli::AgyUsageInfo) {
    let (Some(store), Some(email)) = (store, &usage.email) else { return };
    if let Some(account) = store.accounts.iter().find(|a| {
        a.agy_cli && a.email.as_ref().is_some_and(|saved| saved.eq_ignore_ascii_case(email))
    }) {
        let _ = store_quota(&account.id, usage.clone());
    }
}

#[cfg(any(test, not(target_os = "macos")))]
fn agy_email_for_credential(store: &AntigravityAccountsStore, credential: &[u8]) -> Option<String> {
    let mut emails = store.accounts.iter()
        .filter(|account| account.agy_cli)
        .filter(|account| BASE64.decode(&account.credential_base64).is_ok_and(|saved| saved == credential))
        .filter_map(|account| account.email.as_deref());
    let email = emails.next()?;
    emails.all(|other| other == email).then(|| email.to_owned())
}

fn agy_candidate_has_headroom(current: [Option<u8>; 2], candidate: [Option<u8>; 2]) -> bool {
    current.into_iter().zip(candidate).all(|(reported, available)| {
        reported.is_none() || available.is_some_and(|remaining| remaining > 0)
    })
}

pub fn auto_switch_agy() -> Result<super::ProviderSwitchOutcome> {
    use super::antigravity_cli::{ensure_stopped, read_credential, read_usage};

    let _lock = lock_operations()?;
    let mut store = load_store()?;
    recover_agy_switch(&mut store)?;
    let Some(active) = store.accounts.iter().find(|account| {
        account.agy_cli && store.active_agy_account_id.as_deref() == Some(&account.id)
    }) else {
        return Ok(super::ProviderSwitchOutcome::Waiting("Capture the current agy login before auto-switching.".into()));
    };
    if store.accounts.iter().filter(|account| account.agy_cli).count() < 2 {
        return Ok(super::ProviderSwitchOutcome::Waiting("Capture a second agy login to use auto-switch.".into()));
    }
    let email = active.email.clone().context("The saved agy login has no verified email")?;
    let active_id = active.id.clone();
    let now = Utc::now();
    let candidate_id = store.accounts.iter().filter(|account| {
        account.agy_cli && account.id != active_id
            && account.agy_auto_checked_at.is_none_or(|at| now - at >= chrono::TimeDelta::minutes(5))
    }).min_by_key(|account| (account.agy_auto_checked_at, account.last_used_at)).map(|a| a.id.clone());
    let Some(candidate_id) = candidate_id else {
        return Ok(super::ProviderSwitchOutcome::Waiting("Waiting to recheck alternative agy accounts.".into()));
    };
    // Anonymous usage can rule out a switch, never authorize one.
    #[cfg(target_os = "macos")]
    {
        if !super::antigravity_cli::query_usage()?.headroom().contains(&Some(0)) {
            return Ok(super::ProviderSwitchOutcome::Waiting("No agy model group has reported an exhausted quota window.".into()));
        }
        ensure_stopped()?;
    }
    let mut credential = read_credential()?;
    let mut headroom = read_usage(&credential)?.headroom();
    if !headroom.contains(&Some(0)) {
        return Ok(super::ProviderSwitchOutcome::Waiting("No agy model group has reported an exhausted quota window.".into()));
    }
    if BASE64.decode(&active.credential_base64)? != credential {
        ensure_stopped()?;
        let (live_email, live_credential) = read_agy_login()?;
        if live_email != email {
            return Ok(super::ProviderSwitchOutcome::Waiting("Capture the current agy login before auto-switching.".into()));
        }
        if live_credential != credential {
            credential = live_credential;
            headroom = read_usage(&credential)?.headroom();
            if !headroom.contains(&Some(0)) {
                return Ok(super::ProviderSwitchOutcome::Waiting("No agy model group has reported an exhausted quota window.".into()));
            }
        }
        upsert_agy_account(&mut store, "", email.clone(), &credential);
        save_store(&store)?;
    }
    ensure_stopped()?;
    let candidate = store.accounts.iter_mut().find(|a| a.id == candidate_id)
        .context("The candidate agy account changed")?;
    candidate.agy_auto_checked_at = Some(now);
    let candidate = candidate.clone();
    save_store(&store)?;
    switch_agy_account(&mut store, &candidate, Some((&credential, headroom)), ensure_stopped, || Ok(()))?;
    Ok(super::ProviderSwitchOutcome::Switched("Switched agy accounts. Start agy to use the selected login.".into()))
}

pub(crate) fn agent_switch_agy(account_id: &str, expected: &str, recheck: impl FnOnce() -> Result<()>) -> Result<()> {
    use super::antigravity_cli::{ensure_stopped, read_usage};

    let _lock = lock_operations()?;
    ensure_stopped()?;
    let mut store = load_store()?;
    recover_agy_switch(&mut store)?;
    anyhow::ensure!(account_id != expected, "agy target is already selected");
    let (email, credential) = read_agy_login()?;
    anyhow::ensure!(store.active_agy_account_id.as_deref() == Some(expected) && store.accounts.iter().any(|account| {
        account.agy_cli && account.id == expected && account.email.as_deref() == Some(email.as_str())
    }), "The active agy login changed; refresh quota options");
    let target = store.accounts.iter().find(|account| account.agy_cli && account.id == account_id)
        .context("Saved agy account not found")?.clone();
    let headroom = read_usage(&credential)?.headroom();
    anyhow::ensure!(headroom.iter().any(Option::is_some), "The current agy login has no complete quota group to compare");
    switch_agy_account(&mut store, &target, Some((&credential, headroom)), ensure_stopped, recheck).map_err(|error| {
        if error.to_string().starts_with("Could not restore the previous agy login") {
            anyhow::anyhow!("UNCERTAIN: {error}")
        } else { error }
    })
}

fn replace_and_verify_agy_login(
    previous: &[u8],
    mut replacement: Vec<u8>,
    replace: impl Fn(&[u8], &[u8]) -> Result<()>,
    verify: impl FnOnce(&mut Vec<u8>) -> Result<()>,
) -> Result<()> {
    replace(previous, &replacement)?;
    let finalize = verify(&mut replacement);
    if let Err(error) = finalize {
        return match replace(&replacement, previous) {
            Ok(()) => Err(error.context("The previous agy login was restored")),
            Err(rollback_error) => Err(error.context(format!(
                "Could not restore the previous agy login: {rollback_error:#}. Check the account in agy before retrying."
            ))),
        };
    }
    Ok(())
}

pub fn check_antigravity_processes() -> Result<AntigravityProcessInfo> {
    let process_names = running_antigravity_processes()?;
    Ok(AntigravityProcessInfo {
        count: process_names.len(),
        can_switch: process_names.is_empty(),
        process_names,
    })
}

#[cfg(not(target_os = "macos"))]
pub fn kill_antigravity_processes() -> Result<KillAntigravityProcessesResult> {
    let process_names = running_antigravity_processes()?;
    let targeted_count = process_names.len();
    let mut killed_process_names = Vec::new();
    let mut failed_process_names = Vec::new();

    #[cfg(windows)]
    for process_name in process_names {
        let killed = crate::commands::process::windows_system32_command("taskkill.exe")
            .creation_flags(crate::commands::process::CREATE_NO_WINDOW)
            .args(["/F", "/T", "/IM", &process_name])
            .status()
            .map(|status| status.success())
            .unwrap_or(false);
        if killed {
            killed_process_names.push(process_name);
        } else {
            failed_process_names.push(process_name);
        }
    }

    #[cfg(not(windows))]
    let _ = &process_names;

    Ok(KillAntigravityProcessesResult {
        targeted_count,
        killed_process_names,
        failed_process_names,
    })
}

#[cfg(target_os = "macos")]
pub fn kill_antigravity_processes() -> Result<KillAntigravityProcessesResult> {
    super::antigravity_macos::kill()
}

pub fn delete_antigravity_account(account_id: &str) -> Result<()> {
    with_store(|store| {
        anyhow::ensure!(
            store.pending_agy_account_id.is_none() || (store.pending_agy_account_id.as_deref() != Some(account_id)
                && store.active_agy_account_id.as_deref() != Some(account_id)),
            "Verify and capture the current agy login before removing accounts involved in an interrupted switch"
        );
        let previous_len = store.accounts.len();
        store.accounts.retain(|account| account.id != account_id);
        if store.accounts.len() == previous_len {
            anyhow::bail!("Antigravity account not found");
        }
        if store.active_account_id.as_deref() == Some(account_id) {
            store.active_account_id = None;
        }
        if store.active_agy_account_id.as_deref() == Some(account_id) {
            store.active_agy_account_id = None;
        }
        Ok(())
    })
}

fn with_store<T>(operation: impl FnOnce(&mut AntigravityAccountsStore) -> Result<T>) -> Result<T> {
    let _lock = lock_operations()?;
    let mut store = load_store()?;
    let result = operation(&mut store)?;
    save_store(&store)?;
    Ok(result)
}

fn lock_operations() -> Result<(std::sync::MutexGuard<'static, ()>, fs::File)> {
    let guard = OPERATION_LOCK.lock().map_err(|_| anyhow::anyhow!("Antigravity account operation lock was poisoned"))?;
    let process = super::operation::lock_file(&get_config_dir()?.join("antigravity-operation.lock"))?;
    Ok((guard, process))
}

fn store_path() -> Result<PathBuf> {
    Ok(get_config_dir()?.join("antigravity-accounts.json"))
}

fn load_store() -> Result<AntigravityAccountsStore> {
    let path = store_path()?;
    if !path.exists() {
        return Ok(AntigravityAccountsStore {
            version: default_version(),
            ..Default::default()
        });
    }
    let contents = fs::read_to_string(&path).with_context(|| {
        format!(
            "Failed to read Antigravity account store: {}",
            path.display()
        )
    })?;
    serde_json::from_str(&contents).context("Failed to parse Antigravity account store")
}

fn save_store(store: &AntigravityAccountsStore) -> Result<()> {
    let path = store_path()?;
    save_store_to_path(store, &path)
}

fn save_store_to_path(store: &AntigravityAccountsStore, path: &Path) -> Result<()> {
    let contents = serde_json::to_vec_pretty(store)?;
    atomic_write_sensitive(path, &contents).with_context(|| {
        format!(
            "Failed to write Antigravity account store: {}",
            path.display()
        )
    })
}

fn atomic_write_sensitive(path: &Path, contents: &[u8]) -> Result<()> {
    let parent = path
        .parent()
        .context("Antigravity account store path has no parent directory")?;
    fs::create_dir_all(parent)?;
    let temp_path = parent.join(format!(
        ".{}.{}.tmp",
        path.file_name()
            .and_then(|name| name.to_str())
            .unwrap_or("antigravity-accounts"),
        Uuid::new_v4()
    ));

    let result = (|| -> Result<()> {
        let mut temp = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&temp_path)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            temp.set_permissions(fs::Permissions::from_mode(0o600))?;
        }
        temp.write_all(contents)?;
        temp.sync_all()?;
        drop(temp);

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&temp_path, fs::Permissions::from_mode(0o600))?;
        }

        replace_file(&temp_path, path)?;
        Ok(())
    })();

    if result.is_err() {
        let _ = fs::remove_file(&temp_path);
    }
    result
}

#[cfg(windows)]
fn replace_file(temp_path: &Path, path: &Path) -> Result<()> {
    if !path.exists() {
        return fs::rename(temp_path, path).context("Failed to install Antigravity account store");
    }

    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Storage::FileSystem::{ReplaceFileW, REPLACEFILE_WRITE_THROUGH};

    let destination = path
        .as_os_str()
        .encode_wide()
        .chain(std::iter::once(0))
        .collect::<Vec<_>>();
    let replacement = temp_path
        .as_os_str()
        .encode_wide()
        .chain(std::iter::once(0))
        .collect::<Vec<_>>();
    let replaced = unsafe {
        ReplaceFileW(
            destination.as_ptr(),
            replacement.as_ptr(),
            std::ptr::null(),
            REPLACEFILE_WRITE_THROUGH,
            std::ptr::null(),
            std::ptr::null(),
        )
    };
    if replaced == 0 {
        return Err(std::io::Error::last_os_error())
            .context("Failed to atomically replace Antigravity account store");
    }
    Ok(())
}

#[cfg(not(windows))]
fn replace_file(temp_path: &Path, path: &Path) -> Result<()> {
    fs::rename(temp_path, path).context("Failed to atomically replace Antigravity account store")
}

fn read_current_session_snapshot() -> Result<AntigravitySessionSnapshot> {
    #[cfg(target_os = "macos")]
    if !antigravity_profile_dir()?
        .join("User/globalStorage/state.vscdb")
        .exists()
    {
        return Ok(AntigravitySessionSnapshot {
            keychain_only: true,
            profile_name: None,
            email: None,
            auth_status: String::new(),
            oauth_token: String::new(),
            credential_base64: BASE64.encode(read_antigravity_credential()?),
        });
    }
    let connection = open_state_db()?;
    // Antigravity IDE 2.x no longer writes the legacy auth-status row. Keep
    // the field optional so capture can use the unified OAuth state instead.
    #[cfg(not(target_os = "macos"))]
    let auth_status = read_state_value(&connection, AUTH_STATUS_KEY).unwrap_or_default();
    #[cfg(target_os = "macos")]
    let auth_status = connection
        .query_row(
            "SELECT value FROM ItemTable WHERE key = ?1",
            params![AUTH_STATUS_KEY],
            |row| row.get::<_, String>(0),
        )
        .optional()?
        .unwrap_or_default();
    let oauth_token = read_state_value(&connection, OAUTH_TOKEN_KEY)?;
    let credential = read_antigravity_credential()?;

    Ok(AntigravitySessionSnapshot {
        keychain_only: false,
        profile_name: antigravity_profile_dir()?
            .file_name()
            .and_then(|v| v.to_str())
            .map(str::to_owned),
        email: email_from_auth_status(&auth_status),
        auth_status,
        oauth_token,
        credential_base64: BASE64.encode(credential),
    })
}

fn account_from_snapshot(name: String, snapshot: AntigravitySessionSnapshot) -> AntigravityAccount {
    let display_name = name.trim();
    let name = if display_name.is_empty() {
        snapshot
            .email
            .clone()
            .unwrap_or_else(|| "Antigravity account".to_string())
    } else {
        display_name.to_string()
    };

    AntigravityAccount {
        agy_cli: false,
        agy_auto_checked_at: None,
        keychain_only: snapshot.keychain_only,
        profile_name: snapshot.profile_name,
        id: Uuid::new_v4().to_string(),
        name,
        email: snapshot.email,
        auth_status: snapshot.auth_status,
        oauth_token: snapshot.oauth_token,
        credential_base64: snapshot.credential_base64,
        created_at: Utc::now(),
        last_used_at: None,
    }
}

fn email_from_auth_status(auth_status: &str) -> Option<String> {
    serde_json::from_str::<serde_json::Value>(auth_status)
        .ok()
        .and_then(|value| value.get("email")?.as_str().map(str::to_owned))
        .map(|email| email.trim().to_lowercase())
        .filter(|email| !email.is_empty())
}

fn validate_account_identity(account: &AntigravityAccount) -> Result<()> {
    let snapshot_email = email_from_auth_status(&account.auth_status);
    ensure_identity_matches(
        account.email.as_deref(),
        snapshot_email.as_deref(),
        &account.name,
    )
}

fn ensure_identity_matches(
    expected_email: Option<&str>,
    actual_email: Option<&str>,
    account_name: &str,
) -> Result<()> {
    let normalize = |email: &str| email.trim().to_lowercase();
    if let (Some(expected), Some(actual)) = (expected_email, actual_email) {
        if normalize(expected) != normalize(actual) {
            anyhow::bail!(
                "Antigravity session identity mismatch for '{account_name}': expected {expected}, found {actual}"
            );
        }
    }
    Ok(())
}

fn reconcile_active_account_snapshot(
    store: &mut AntigravityAccountsStore,
    snapshot: &AntigravitySessionSnapshot,
) -> Result<()> {
    let Some(active_id) = store.active_account_id.as_deref() else {
        return Ok(());
    };
    let active = store
        .accounts
        .iter_mut()
        .find(|account| account.id == active_id)
        .context("Stored active Antigravity account was not found")?;

    anyhow::ensure!(active.keychain_only == snapshot.keychain_only,
        "The Antigravity installation changed since capture; capture the live session again before switching");
    if let (Some(stored), Some(live)) = (&active.profile_name, &snapshot.profile_name) {
        anyhow::ensure!(stored == live,
            "The live Antigravity profile differs from the captured profile; capture the live session separately before switching");
    }
    if active.email.is_none() || snapshot.email.is_none() {
        anyhow::ensure!(active.credential_base64 == snapshot.credential_base64,
            "The live Antigravity credential changed, but this version does not expose an account identity. Capture the live session separately before switching so the wrong account is not overwritten");
    }

    ensure_identity_matches(active.email.as_deref(), snapshot.email.as_deref(), &active.name)
        .context(
            "The live Antigravity session does not match the stored active account; capture the live session separately before switching",
        )?;
    if active.email.is_none() {
        active.email.clone_from(&snapshot.email);
    }
    active.auth_status.clone_from(&snapshot.auth_status);
    active.profile_name.clone_from(&snapshot.profile_name);
    active.oauth_token.clone_from(&snapshot.oauth_token);
    active
        .credential_base64
        .clone_from(&snapshot.credential_base64);
    Ok(())
}

fn write_session(account: &AntigravityAccount) -> Result<()> {
    validate_account_identity(account)?;
    if account.keychain_only {
        anyhow::ensure!(
            cfg!(target_os = "macos"),
            "This agy account requires macOS Keychain"
        );
        // Do not leave an installed editor's OAuth state paired with a different
        // CLI credential. Recapture once an editor profile is installed.
        anyhow::ensure!(!antigravity_profile_dir()?.join("User/globalStorage/state.vscdb").exists(),
            "This agy account was captured without a desktop profile; capture it again with Antigravity installed before switching");
        return write_antigravity_credential(
            &BASE64
                .decode(&account.credential_base64)
                .context("Stored Antigravity credential is invalid")?,
        );
    }
    if let Some(profile) = account.profile_name.as_deref() {
        anyhow::ensure!(antigravity_profile_dir()?.file_name().and_then(|v| v.to_str()) == Some(profile),
            "This account was captured from {profile}; the selected Antigravity profile has changed. Capture it again before switching");
    }
    let mut connection = open_state_db()?;
    write_session_with(
        &mut connection,
        account,
        read_antigravity_credential,
        write_antigravity_credential,
    )
}

fn write_session_with(
    connection: &mut Connection,
    account: &AntigravityAccount,
    read_credential: impl FnOnce() -> Result<Vec<u8>>,
    mut write_credential: impl FnMut(&[u8]) -> Result<()>,
) -> Result<()> {
    let credential = BASE64
        .decode(&account.credential_base64)
        .context("Stored Antigravity credential is invalid")?;
    let previous_credential = read_credential()?;
    let transaction = connection.transaction()?;
    // Newer IDE versions no longer have the legacy auth-status field.
    if !account.auth_status.is_empty() {
        write_state_value(&transaction, AUTH_STATUS_KEY, &account.auth_status)?;
    }
    write_state_value(&transaction, OAUTH_TOKEN_KEY, &account.oauth_token)?;
    write_credential(&credential).context(
        "Failed to update the Antigravity credential; database changes were rolled back",
    )?;

    if let Err(commit_error) = transaction.commit() {
        let rollback_error = write_credential(&previous_credential).err();
        return match rollback_error {
            Some(rollback_error) => Err(anyhow::anyhow!(
                "Failed to commit the Antigravity session database: {commit_error}. Credential rollback also failed: {rollback_error:#}"
            )),
            None => Err(commit_error).context(
                "Failed to commit the Antigravity session database; the previous credential was restored",
            ),
        };
    }
    Ok(())
}

fn open_state_db() -> Result<Connection> {
    let path = antigravity_profile_dir()?
        .join("User")
        .join("globalStorage")
        .join("state.vscdb");
    if !path.exists() {
        anyhow::bail!(
            "Antigravity desktop profile was not found at {}",
            path.display()
        );
    }
    Connection::open(path).context("Failed to open Antigravity desktop state database")
}

fn antigravity_profile_dir() -> Result<PathBuf> {
    #[cfg(windows)]
    {
        let app_data = std::env::var_os("APPDATA").context("APPDATA is not set")?;
        return Ok(PathBuf::from(app_data).join("Antigravity"));
    }
    #[cfg(target_os = "macos")]
    {
        let home = dirs::home_dir().context("Could not find home directory")?;
        let support = home.join("Library").join("Application Support");
        let ide = support.join("Antigravity IDE");
        return Ok(if ide.join("User/globalStorage/state.vscdb").is_file() {
            ide
        } else {
            support.join("Antigravity")
        });
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        let config_dir = dirs::config_dir().context("Could not find config directory")?;
        // The standalone IDE uses the spaced application name. Older desktop
        // builds used the shorter directory, so retain it as a fallback.
        let ide = config_dir.join("Antigravity IDE");
        return Ok(if ide.join("User/globalStorage/state.vscdb").is_file() {
            ide
        } else {
            config_dir.join("Antigravity")
        });
    }
}

fn read_state_value(connection: &Connection, key: &str) -> Result<String> {
    connection
        .query_row(
            "SELECT value FROM ItemTable WHERE key = ?1",
            params![key],
            |row| row.get(0),
        )
        .optional()?
        .with_context(|| format!("Antigravity session field '{key}' was not found"))
}

fn write_state_value(connection: &Connection, key: &str, value: &str) -> Result<()> {
    connection.execute(
        "INSERT INTO ItemTable (key, value) VALUES (?1, ?2) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        params![key, value],
    )?;
    Ok(())
}

#[cfg(windows)]
pub(crate) fn read_antigravity_credential() -> Result<Vec<u8>> {
    read_windows_credential(CREDENTIAL_TARGET)
}

#[cfg(windows)]
fn read_windows_credential(target_name: &str) -> Result<Vec<u8>> {
    use std::{ptr, slice};
    use windows_sys::Win32::Security::Credentials::{
        CredFree, CredReadW, CREDENTIALW, CRED_TYPE_GENERIC,
    };

    let target = wide_null(target_name);
    let mut credential: *mut CREDENTIALW = ptr::null_mut();
    if unsafe { CredReadW(target.as_ptr(), CRED_TYPE_GENERIC, 0, &mut credential) } == 0 {
        return Err(std::io::Error::last_os_error())
            .context("Failed to read the Antigravity credential from Windows Credential Manager");
    }

    let value = unsafe {
        let credential = &*credential;
        if credential.CredentialBlob.is_null() || credential.CredentialBlobSize == 0 {
            Vec::new()
        } else {
            slice::from_raw_parts(credential.CredentialBlob, credential.CredentialBlobSize as usize).to_vec()
        }
    };
    unsafe { CredFree(credential.cast()) };
    anyhow::ensure!(!value.is_empty(), "Windows Credential Manager returned an empty agy credential");
    Ok(value)
}

#[cfg(windows)]
pub(super) fn write_antigravity_credential(value: &[u8]) -> Result<()> {
    write_windows_credential(CREDENTIAL_TARGET, value)
}

#[cfg(windows)]
fn write_windows_credential(target_name: &str, value: &[u8]) -> Result<()> {
    use windows_sys::Win32::Security::Credentials::{
        CredWriteW, CREDENTIALW, CRED_PERSIST_LOCAL_MACHINE, CRED_TYPE_GENERIC,
    };

    let mut target = wide_null(target_name);
    let mut user = wide_null(CREDENTIAL_USER);
    let mut blob = value.to_vec();
    let mut credential: CREDENTIALW = unsafe { std::mem::zeroed() };
    credential.Type = CRED_TYPE_GENERIC;
    credential.TargetName = target.as_mut_ptr();
    credential.CredentialBlobSize = blob
        .len()
        .try_into()
        .context("Antigravity credential is too large")?;
    credential.CredentialBlob = blob.as_mut_ptr();
    credential.Persist = CRED_PERSIST_LOCAL_MACHINE;
    credential.UserName = user.as_mut_ptr();

    if unsafe { CredWriteW(&credential, 0) } == 0 {
        return Err(std::io::Error::last_os_error())
            .context("Failed to write the Antigravity credential to Windows Credential Manager");
    }
    Ok(())
}

#[cfg(windows)]
fn wide_null(value: &str) -> Vec<u16> {
    value.encode_utf16().chain(std::iter::once(0)).collect()
}

#[cfg(target_os = "macos")]
pub(crate) fn read_antigravity_credential() -> Result<Vec<u8>> {
    super::antigravity_macos::read_credential()
}

#[cfg(target_os = "macos")]
pub(super) fn write_antigravity_credential(value: &[u8]) -> Result<()> {
    super::antigravity_macos::write_credential(value)
}

#[cfg(not(any(windows, target_os = "macos")))]
pub(crate) fn read_antigravity_credential() -> Result<Vec<u8>> {
    // Linux stores the complete OAuth credential in the unified state row;
    // there is no separate credential-manager blob to copy.
    Ok(Vec::new())
}

#[cfg(not(any(windows, target_os = "macos")))]
pub(super) fn write_antigravity_credential(_value: &[u8]) -> Result<()> {
    Ok(())
}

fn ensure_antigravity_not_running() -> Result<()> {
    let running = running_antigravity_processes()?;
    if !running.is_empty() {
        anyhow::bail!(
            "Quit {} before switching the Antigravity account",
            running.join(" and ")
        );
    }
    Ok(())
}

fn running_antigravity_processes() -> Result<Vec<String>> {
    #[cfg(windows)]
    {
        let snapshot = crate::commands::process::windows_process_snapshot()
            .map_err(|err| anyhow::anyhow!("Could not inspect running Antigravity processes: {err}"))?;
        let mut running = Vec::new();
        for executable in ["Antigravity IDE.exe", "Antigravity.exe", "agy.exe"] {
            if snapshot
                .iter()
                .any(|(_, _, name)| name.eq_ignore_ascii_case(executable))
            {
                running.push(executable.to_string());
            }
        }
        return Ok(running);
    }

    #[cfg(target_os = "macos")]
    return super::antigravity_macos::running();

    #[cfg(not(any(windows, target_os = "macos")))]
    Ok(Vec::new())
}

#[derive(Debug, Clone, Serialize)]
pub struct AntigravityModelUsage {
    pub label: String,
    pub model_id: String,
    pub remaining_percent: f64,
    pub reset_at: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct AntigravityUsageInfo {
    pub plan_name: Option<String>,
    pub prompt_credits_available: Option<f64>,
    pub prompt_credits_monthly: Option<f64>,
    pub flow_credits_available: Option<f64>,
    pub flow_credits_monthly: Option<f64>,
    pub models: Vec<AntigravityModelUsage>,
}

/// Read live quota data from the running Antigravity desktop language server.
pub async fn get_live_antigravity_usage() -> Result<AntigravityUsageInfo> {
    let servers = tokio::task::spawn_blocking(discover_language_servers).await??;
    let body = serde_json::json!({ "wrapper_data": {} });
    let client = reqwest::Client::builder()
        .danger_accept_invalid_certs(true)
        .no_proxy()
        .connect_timeout(std::time::Duration::from_secs(2))
        .timeout(std::time::Duration::from_secs(5))
        .build()
        .context("Failed to create Antigravity quota client")?;
    let mut headers = HeaderMap::new();
    headers.insert(
        HeaderName::from_static("connect-protocol-version"),
        HeaderValue::from_static("1"),
    );

    let mut last_error = None;
    for (ports, csrf_token) in servers {
        headers.insert(
            HeaderName::from_static("x-codeium-csrf-token"),
            HeaderValue::from_str(&csrf_token).context("Invalid Antigravity CSRF token")?,
        );
        for port in ports {
            for scheme in ["https", "http"] {
                let url = format!("{scheme}://127.0.0.1:{port}{USER_STATUS_PATH}");
                match client
                    .post(&url)
                    .headers(headers.clone())
                    .json(&body)
                    .send()
                    .await
                {
                    Ok(response) if response.status().is_success() => {
                        let value = response
                            .json::<serde_json::Value>()
                            .await
                            .context("Failed to parse Antigravity quota response")?;
                        return parse_live_usage(&value);
                    }
                    Ok(response) => {
                        last_error = Some(anyhow::anyhow!(
                            "Antigravity quota server returned {}",
                            response.status()
                        ));
                    }
                    Err(error) => last_error = Some(error.into()),
                }
            }
        }
    }
    Err(last_error.unwrap_or_else(|| anyhow::anyhow!("Antigravity quota server is unavailable")))
}

fn parse_live_usage(value: &serde_json::Value) -> Result<AntigravityUsageInfo> {
    let status = value
        .get("userStatus")
        .context("Antigravity quota response did not include userStatus")?;
    let plan_status = status.get("planStatus");
    let plan_info = plan_status.and_then(|plan| plan.get("planInfo"));
    let models = status
        .pointer("/cascadeModelConfigData/clientModelConfigs")
        .and_then(serde_json::Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(|item| {
                    let quota = item.get("quotaInfo")?;
                    let fraction = quota.get("remainingFraction")?.as_f64()?;
                    Some(AntigravityModelUsage {
                        label: item
                            .get("label")
                            .and_then(serde_json::Value::as_str)
                            .unwrap_or("Unknown model")
                            .to_string(),
                        model_id: item
                            .pointer("/modelOrAlias/model")
                            .and_then(serde_json::Value::as_str)
                            .unwrap_or("unknown")
                            .to_string(),
                        remaining_percent: (fraction * 100.0).clamp(0.0, 100.0),
                        reset_at: quota
                            .get("resetTime")
                            .and_then(serde_json::Value::as_str)
                            .map(str::to_string),
                    })
                })
                .collect()
        })
        .unwrap_or_default();

    Ok(AntigravityUsageInfo {
        plan_name: plan_info
            .and_then(|plan| plan.get("planName"))
            .and_then(serde_json::Value::as_str)
            .map(str::to_string),
        prompt_credits_available: number_at(plan_status, "availablePromptCredits"),
        prompt_credits_monthly: number_at(plan_info, "monthlyPromptCredits"),
        flow_credits_available: number_at(plan_status, "availableFlowCredits"),
        flow_credits_monthly: number_at(plan_info, "monthlyFlowCredits"),
        models,
    })
}

fn number_at(value: Option<&serde_json::Value>, key: &str) -> Option<f64> {
    value
        .and_then(|value| value.get(key))
        .and_then(|value| value.as_f64().or_else(|| value.as_str()?.parse().ok()))
}

#[cfg(windows)]
#[derive(Deserialize)]
#[serde(rename_all = "PascalCase")]
struct LanguageServerProcess {
    command_line: String,
    ports: Vec<u16>,
}

#[cfg(windows)]
fn discover_language_servers() -> Result<Vec<(Vec<u16>, String)>> {
    let output = crate::commands::process::windows_powershell_command()
        .creation_flags(crate::commands::process::CREATE_NO_WINDOW)
        .args([
            "-NoProfile",
            "-NonInteractive",
            "-Command",
            "$servers = Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -match '--extension_server_port' -and $_.CommandLine -match '--app_data_dir(?:=|\\s+)antigravity(?:-ide)?' }; $servers | ForEach-Object { [PSCustomObject]@{ ProcessId = $_.ProcessId; CommandLine = $_.CommandLine; Ports = @(Get-NetTCPConnection -State Listen -OwningProcess $_.ProcessId -ErrorAction SilentlyContinue | Select-Object -ExpandProperty LocalPort) } } | ConvertTo-Json -Compress",
        ])
        .output()
        .context("Failed to inspect Antigravity language-server processes")?;
    let output = String::from_utf8_lossy(&output.stdout);
    let value: serde_json::Value =
        serde_json::from_str(&output).context("Open Antigravity desktop to retrieve live usage")?;
    let processes: Vec<LanguageServerProcess> = match value {
        serde_json::Value::Array(_) => serde_json::from_value(value)?,
        serde_json::Value::Object(_) => vec![serde_json::from_value(value)?],
        _ => Vec::new(),
    };
    let servers = processes
        .into_iter()
        .filter_map(|process| {
            let csrf_token = process
                .command_line
                .split("--csrf_token")
                .nth(1)
                .and_then(parse_argument_value)?;
            let mut ports = process.ports;
            if let Some(port) = process
                .command_line
                .split("--extension_server_port")
                .nth(1)
                .and_then(parse_argument_value)
                .and_then(|value| value.parse().ok())
            {
                ports.push(port);
            }
            ports.retain(|port| *port != 0);
            ports.sort_unstable();
            ports.dedup();
            (!ports.is_empty()).then_some((ports, csrf_token))
        })
        .collect::<Vec<_>>();
    if servers.is_empty() {
        anyhow::bail!("Open Antigravity desktop to retrieve live usage");
    }
    Ok(servers)
}

#[cfg(windows)]
fn parse_argument_value(value: &str) -> Option<String> {
    value
        .trim_start()
        .strip_prefix('=')
        .unwrap_or(value.trim_start())
        .split_whitespace()
        .next()
        .map(|value| value.trim_matches(['\'', '"']).to_string())
        .filter(|value| !value.is_empty())
}

#[cfg(target_os = "macos")]
fn discover_language_servers() -> Result<Vec<(Vec<u16>, String)>> {
    super::antigravity_macos::discover_language_servers()
}

#[cfg(all(unix, not(target_os = "macos")))]
fn discover_language_servers() -> Result<Vec<(Vec<u16>, String)>> {
    // Linux language servers expose the same loopback quota endpoint as macOS,
    // but process discovery must use /bin/ps and /usr/bin/lsof.
    let uid = std::process::Command::new("/usr/bin/id")
        .arg("-u")
        .output()
        .context("Could not determine the current user")?;
    anyhow::ensure!(uid.status.success(), "Could not determine the current user");
    let uid = String::from_utf8_lossy(&uid.stdout).trim().to_owned();
    let listing = std::process::Command::new("/bin/ps")
        .args(["-axo", "pid=,uid=,comm="])
        .output()
        .context("Failed to inspect Antigravity language-server processes")?;
    anyhow::ensure!(listing.status.success(), "Process inspection failed");
    let mut servers = Vec::new();
    for line in String::from_utf8_lossy(&listing.stdout).lines() {
        let mut fields = line.split_whitespace();
        let Some(pid) = fields.next() else { continue };
        let Some(process_uid) = fields.next() else { continue };
        let executable = fields.next().unwrap_or_default();
        if process_uid != uid || !executable.starts_with("language_server") {
            continue;
        }
        let command = std::process::Command::new("/bin/ps")
            .args(["-p", pid, "-o", "command="])
            .output()
            .ok()
            .filter(|output| output.status.success())
            .map(|output| String::from_utf8_lossy(&output.stdout).into_owned())
            .unwrap_or_default();
        let Some(csrf) = linux_argument_value(&command, "--csrf_token") else {
            continue;
        };
        let sockets = std::process::Command::new("/usr/bin/lsof")
            .args(["-nP", "-a", "-p", pid, "-iTCP", "-sTCP:LISTEN", "-Fn"])
            .output()
            .ok();
        let Some(sockets) = sockets else { continue };
        let mut ports = Vec::new();
        for line in String::from_utf8_lossy(&sockets.stdout).lines() {
            let Some(address) = line.strip_prefix('n') else { continue };
            let Some(port) = address.rsplit_once(':').and_then(|(_, p)| p.parse().ok()) else {
                continue;
            };
            if port != 0 { ports.push(port); }
        }
        ports.sort_unstable();
        ports.dedup();
        if !ports.is_empty() { servers.push((ports, csrf)); }
    }
    anyhow::ensure!(!servers.is_empty(), "Open Antigravity or agy to retrieve live usage");
    Ok(servers)
}

#[cfg(all(unix, not(target_os = "macos")))]
fn linux_argument_value(command: &str, flag: &str) -> Option<String> {
    let mut tokens = command.split_whitespace();
    while let Some(token) = tokens.next() {
        if token == flag { return tokens.next().map(|v| v.trim_matches(['\'', '"']).to_owned()); }
        if let Some(value) = token.strip_prefix(&format!("{flag}=")) {
            return Some(value.trim_matches(['\'', '"']).to_owned());
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::RefCell;

    #[cfg(all(unix, not(target_os = "macos")))]
    #[tokio::test]
    #[ignore = "requires a running signed-in Antigravity language server; read-only"]
    async fn linux_live_usage_smoke() {
        let usage = get_live_antigravity_usage().await.unwrap();
        assert!(!usage.models.is_empty(), "no model quota entries returned");
        println!("Retrieved {} model quota entries", usage.models.len());
    }

    fn snapshot(email: Option<&str>, suffix: &str) -> AntigravitySessionSnapshot {
        AntigravitySessionSnapshot {
            keychain_only: false,
            profile_name: None,
            email: email.map(str::to_string),
            auth_status: email
                .map(|email| serde_json::json!({ "email": email }).to_string())
                .unwrap_or_else(|| "{}".to_string()),
            oauth_token: format!("oauth-{suffix}"),
            credential_base64: BASE64.encode(format!("credential-{suffix}")),
        }
    }

    fn account(email: Option<&str>, suffix: &str) -> AntigravityAccount {
        let mut account =
            account_from_snapshot(format!("Account {suffix}"), snapshot(email, suffix));
        account.id = format!("account-{suffix}");
        account
    }

    fn state_database(auth_status: &str, oauth_token: &str) -> Connection {
        let connection = Connection::open_in_memory().unwrap();
        connection
            .execute(
                "CREATE TABLE ItemTable (key TEXT PRIMARY KEY, value TEXT NOT NULL)",
                [],
            )
            .unwrap();
        write_state_value(&connection, AUTH_STATUS_KEY, auth_status).unwrap();
        write_state_value(&connection, OAUTH_TOKEN_KEY, oauth_token).unwrap();
        connection
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn macos_quota_poll_uses_only_cli_and_caches_only_verified_usage() {
        use std::os::unix::fs::PermissionsExt;
        if let Some(temp) = std::env::var_os("SWITCHER_TEST_QUOTA_CHILD") {
            let home = PathBuf::from(temp);
            assert_eq!(get_config_dir().unwrap(), home.join(".codex-switcher"));
            assert!(load_store().unwrap().accounts.is_empty());
            let mut store = AntigravityAccountsStore::default();
            let first = upsert_agy_account(&mut store, "", "a@example.org".into(), b"first");
            let active = upsert_agy_account(&mut store, "", "b@example.org".into(), b"second");
            save_store(&store).unwrap();
            let report = get_live_agy_usage().unwrap();
            assert_eq!(report.headroom()[0], Some(42));
            assert!(report.email.is_none());
            assert!(cached_agy_quota(&active.id).unwrap().is_none());
            assert!(cached_agy_quota(&first.id).unwrap().is_none());
            assert!(matches!(auto_switch_agy().unwrap(), super::super::ProviderSwitchOutcome::Waiting(reason)
                if reason.contains("No agy model group")));

            // The CLI can change independently of the last saved selection.
            fs::write(home.join("email"), "A@Example.org").unwrap();
            let report = get_live_agy_usage().unwrap();
            assert_eq!(report.email.as_deref(), Some("a@example.org"));
            assert_eq!(cached_agy_quota(&first.id).unwrap().unwrap().usage.headroom()[0], Some(42));
            assert!(cached_agy_quota(&active.id).unwrap().is_none());

            fs::write(home.join("change"), "").unwrap();
            let changed = get_live_agy_usage().unwrap();
            assert_eq!(changed.email.as_deref(), Some("b@example.org"));
            assert!(changed.gemini.is_none());
            assert!(cached_agy_quota(&active.id).unwrap().is_none());

            fs::write(home.join("offline"), "").unwrap();
            let offline = get_live_agy_usage().unwrap();
            assert_eq!(offline.email.as_deref(), Some("b@example.org"));
            assert!(offline.gemini.is_none());
            assert!(cached_agy_quota(&active.id).unwrap().is_none());
            return;
        }
        let home = tempfile::tempdir().unwrap();
        let cli = home.path().join("agy");
        fs::write(&cli, r#"#!/bin/sh
if [ "$*" = "login --status" ]; then
    [ -f "$HOME/email" ] || exit 1
    printf 'Signed in as %s (Google OAuth).\n' "$(/bin/cat "$HOME/email")"
    exit 0
fi
[ "$*" = "usage --json" ] || exit 1
[ ! -f "$HOME/offline" ] || exit 1
if [ -f "$HOME/change" ]; then echo 'b@example.org' > "$HOME/email"; fi
printf '%s\n' '{"status":"SUCCESS","response":"Gemini Models\tWeekly Limit Remaining\t42%\t-\nGemini Models\tFive Hour Limit Remaining\t81%\t-"}'
"#).unwrap();
        fs::set_permissions(&cli, fs::Permissions::from_mode(0o700)).unwrap();
        let result = std::process::Command::new(std::env::current_exe().unwrap())
            .args(["--exact", std::thread::current().name().unwrap()])
            .env("SWITCHER_TEST_QUOTA_CHILD", home.path())
            .env("HOME", home.path()).env("PATH", home.path()).status().unwrap();
        assert!(result.success());
    }

    #[test]
    fn identity_matching_is_case_insensitive_but_rejects_other_accounts() {
        ensure_identity_matches(
            Some(" Person@Example.com "),
            Some("person@example.com"),
            "Personal",
        )
        .unwrap();

        let error = ensure_identity_matches(
            Some("person@example.com"),
            Some("other@example.com"),
            "Personal",
        )
        .unwrap_err();
        assert!(error.to_string().contains("identity mismatch"));
    }

    #[test]
    fn agy_capture_updates_the_same_email_without_changing_the_ide_login() {
        let email = "work@example.com";
        let desktop = account(Some(email), "desktop");
        let desktop_id = desktop.id.clone();
        let mut store = AntigravityAccountsStore {
            active_account_id: Some(desktop_id.clone()),
            accounts: vec![desktop],
            ..Default::default()
        };

        let first = upsert_agy_account(&mut store, "Work", email.to_string(), b"first");
        let updated = upsert_agy_account(&mut store, "", email.to_string(), b"updated");
        assert_eq!(agy_email_for_credential(&store, b"updated").as_deref(), Some(email));
        assert_eq!(agy_email_for_credential(&store, b"first"), None);
        assert_eq!(first.id, updated.id);
        assert_eq!(updated.name, "Work");
        assert_eq!(store.accounts.len(), 2);
        assert_eq!(store.active_account_id, Some(desktop_id));
        assert_eq!(store.active_agy_account_id, Some(first.id));
        assert_eq!(BASE64.decode(&store.accounts[1].credential_base64).unwrap(), b"updated");
    }

    #[test]
    fn legacy_keychain_capture_retains_its_id_and_label_when_verified() {
        let mut old = account(None, "legacy");
        old.keychain_only = true;
        old.name = "Personal".into();
        old.credential_base64 = BASE64.encode(b"live");
        let id = old.id.clone();
        let mut store = AntigravityAccountsStore {
            active_account_id: Some(id.clone()), accounts: vec![old], ..Default::default()
        };
        let saved = upsert_agy_account(&mut store, "", "person@example.com".into(), b"live");
        assert_eq!(saved.id, id);
        assert_eq!(saved.name, "Personal");
        assert_eq!(store.accounts.len(), 1);
        assert!(saved.agy_cli && store.active_account_id.is_none());
        let json = serde_json::to_value(&store).unwrap();
        assert_eq!(json["accounts"][0]["linux_agy"], true);
        assert!(serde_json::from_value::<AntigravityAccountsStore>(json).unwrap().accounts[0].agy_cli);
    }

    #[cfg(any(windows, target_os = "macos"))]
    #[test]
    #[ignore = "requires an unlocked disposable desktop credential store"]
    fn native_credential_switch_and_rollback() {
        let service = format!("ai-switcher-test-{}", Uuid::new_v4());
        #[cfg(windows)]
        let (read, write) = (|| read_windows_credential(&service), |v: &[u8]| write_windows_credential(&service, v));
        #[cfg(target_os = "macos")]
        let (read, write) = (|| super::super::antigravity_macos::read_service(&service, "antigravity"),
            |v: &[u8]| super::super::antigravity_macos::write_service(&service, "antigravity", v));
        assert!(read().is_err());
        write(b"account-a").unwrap();
        let exchange = |expected: &[u8], replacement: &[u8]| {
            anyhow::ensure!(read()? == expected, "unexpected credential");
            write(replacement)
        };
        let result = (|| -> Result<()> {
            replace_and_verify_agy_login(b"account-a", b"account-b".to_vec(), exchange,
                |_| { anyhow::ensure!(read()? == b"account-b"); Ok(()) })?;
            let rejected = replace_and_verify_agy_login(b"account-b", b"account-a".to_vec(), exchange,
                |_| anyhow::bail!("simulated verification failure"));
            anyhow::ensure!(rejected.is_err() && read()? == b"account-b");
            Ok(())
        })();
        #[cfg(windows)]
        assert_ne!(unsafe { windows_sys::Win32::Security::Credentials::CredDeleteW(wide_null(&service).as_ptr(),
            windows_sys::Win32::Security::Credentials::CRED_TYPE_GENERIC, 0) }, 0);
        #[cfg(target_os = "macos")]
        security_framework::passwords::delete_generic_password(&service, "antigravity").unwrap();
        result.unwrap();
    }

    #[test]
    fn agy_switch_maintains_headroom_in_each_reported_group() {
        let current = [Some(10), Some(0)];
        assert!(agy_candidate_has_headroom(current, [Some(1), Some(25)]));
        assert!(!agy_candidate_has_headroom(current, [Some(0), Some(25)]));
        assert!(!agy_candidate_has_headroom(current, [Some(30), None]));
        assert!(agy_candidate_has_headroom([None, Some(0)], [None, Some(30)]));
    }

    #[test]
    fn failed_agy_verification_restores_the_previous_login() {
        use std::cell::RefCell;

        let keyring = RefCell::new(b"previous".to_vec());
        let result = replace_and_verify_agy_login(
            b"previous",
            b"replacement".to_vec(),
            |expected, next| {
                assert_eq!(*keyring.borrow(), expected);
                keyring.replace(next.to_vec());
                Ok(())
            },
            |_| {
                assert_eq!(*keyring.borrow(), b"replacement");
                anyhow::bail!("unexpected account")
            },
        );
        assert_eq!(*keyring.borrow(), b"previous");
        assert!(result.unwrap_err().to_string().contains("previous agy login was restored"));
    }

    #[test]
    fn active_snapshot_reconciliation_preserves_new_live_credentials() {
        let stored = account(Some("person@example.com"), "old");
        let active_id = stored.id.clone();
        let mut store = AntigravityAccountsStore {
            version: 1,
            active_account_id: Some(active_id),
            accounts: vec![stored],
            ..Default::default()
        };
        let live = snapshot(Some("PERSON@example.com"), "new");

        reconcile_active_account_snapshot(&mut store, &live).unwrap();

        let updated = &store.accounts[0];
        assert_eq!(updated.oauth_token, "oauth-new");
        assert_eq!(
            BASE64.decode(&updated.credential_base64).unwrap(),
            b"credential-new"
        );
    }

    #[test]
    fn active_snapshot_reconciliation_rejects_mismatched_identity_without_mutating() {
        let stored = account(Some("person@example.com"), "old");
        let active_id = stored.id.clone();
        let mut store = AntigravityAccountsStore {
            version: 1,
            active_account_id: Some(active_id),
            accounts: vec![stored],
            ..Default::default()
        };
        let live = snapshot(Some("other@example.com"), "new");

        assert!(reconcile_active_account_snapshot(&mut store, &live).is_err());
        assert_eq!(store.accounts[0].oauth_token, "oauth-old");
        assert_eq!(
            BASE64.decode(&store.accounts[0].credential_base64).unwrap(),
            b"credential-old"
        );
    }

    #[test]
    fn failed_credential_write_rolls_back_database_transaction() {
        let mut connection = state_database("old-auth", "old-oauth");
        let target = account(Some("person@example.com"), "new");
        let attempted_credentials = RefCell::new(Vec::new());

        let result = write_session_with(
            &mut connection,
            &target,
            || Ok(b"credential-old".to_vec()),
            |credential| {
                attempted_credentials.borrow_mut().push(credential.to_vec());
                anyhow::bail!("simulated credential failure")
            },
        );

        assert!(result.is_err());
        assert_eq!(
            read_state_value(&connection, AUTH_STATUS_KEY).unwrap(),
            "old-auth"
        );
        assert_eq!(
            read_state_value(&connection, OAUTH_TOKEN_KEY).unwrap(),
            "old-oauth"
        );
        assert_eq!(attempted_credentials.borrow().len(), 1);
    }

    #[test]
    fn successful_session_write_updates_database_and_credential_together() {
        let mut connection = state_database("old-auth", "old-oauth");
        let target = account(Some("person@example.com"), "new");
        let written_credential = RefCell::new(Vec::new());

        write_session_with(
            &mut connection,
            &target,
            || Ok(b"credential-old".to_vec()),
            |credential| {
                written_credential.replace(credential.to_vec());
                Ok(())
            },
        )
        .unwrap();

        assert_eq!(
            read_state_value(&connection, AUTH_STATUS_KEY).unwrap(),
            target.auth_status
        );
        assert_eq!(
            read_state_value(&connection, OAUTH_TOKEN_KEY).unwrap(),
            "oauth-new"
        );
        assert_eq!(&*written_credential.borrow(), b"credential-new");
    }

    #[test]
    fn newer_ide_session_does_not_create_legacy_auth_status() {
        let mut connection = state_database("old-auth", "old-oauth");
        connection
            .execute(
                "DELETE FROM ItemTable WHERE key = ?1",
                params![AUTH_STATUS_KEY],
            )
            .unwrap();
        let mut target = account(None, "new");
        target.auth_status.clear();
        write_session_with(&mut connection, &target, || Ok(b"old".to_vec()), |_| Ok(())).unwrap();
        assert!(read_state_value(&connection, AUTH_STATUS_KEY).is_err());
        assert_eq!(
            read_state_value(&connection, OAUTH_TOKEN_KEY).unwrap(),
            "oauth-new"
        );
    }

    #[test]
    fn capturing_another_live_login_updates_the_active_account() {
        let mut store = AntigravityAccountsStore::default();
        let first = account(Some("first@example.com"), "first");
        let second = account(Some("second@example.com"), "second");
        insert_captured_account(&mut store, first.clone()).unwrap();
        let captured = insert_captured_account(&mut store, second.clone()).unwrap();
        assert!(captured.is_active);
        assert_eq!(store.active_account_id.as_deref(), Some(second.id.as_str()));
        assert_eq!(store.accounts[0].credential_base64, first.credential_base64);
        reconcile_active_account_snapshot(
            &mut store,
            &snapshot(Some("second@example.com"), "rotated"),
        )
        .unwrap();
        assert_eq!(store.accounts[0].credential_base64, first.credential_base64);
        assert_eq!(store.accounts[1].oauth_token, "oauth-rotated");
    }

    #[test]
    fn changed_unidentified_session_does_not_overwrite_captured_account() {
        let stored = account(None, "old");
        let mut store = AntigravityAccountsStore {
            version: 1,
            active_account_id: Some(stored.id.clone()),
            accounts: vec![stored],
            ..Default::default()
        };
        assert!(reconcile_active_account_snapshot(&mut store, &snapshot(None, "new")).is_err());
        assert_eq!(store.accounts[0].oauth_token, "oauth-old");
        reconcile_active_account_snapshot(&mut store, &snapshot(None, "old")).unwrap();
    }

    #[test]
    fn profile_migration_does_not_overwrite_the_old_profile_snapshot() {
        let mut stored = account(Some("person@example.com"), "old");
        stored.profile_name = Some("Antigravity".into());
        let mut store = AntigravityAccountsStore {
            version: 1,
            active_account_id: Some(stored.id.clone()),
            accounts: vec![stored],
            ..Default::default()
        };
        let mut live = snapshot(Some("person@example.com"), "new");
        live.profile_name = Some("Antigravity IDE".into());
        assert!(reconcile_active_account_snapshot(&mut store, &live).is_err());
        assert_eq!(store.accounts[0].oauth_token, "oauth-old");
    }

    #[test]
    fn database_commit_failure_restores_the_previous_credential() {
        let mut connection = state_database("old-auth", "old-oauth");
        connection.execute_batch("PRAGMA foreign_keys = ON;
            CREATE TABLE parent (id INTEGER PRIMARY KEY);
            CREATE TABLE child (id INTEGER REFERENCES parent(id) DEFERRABLE INITIALLY DEFERRED);
            CREATE TRIGGER fail_commit AFTER UPDATE ON ItemTable BEGIN INSERT INTO child VALUES (1); END;").unwrap();
        let target = account(Some("person@example.com"), "new");
        let writes = RefCell::new(Vec::new());
        let result = write_session_with(
            &mut connection,
            &target,
            || Ok(b"credential-old".to_vec()),
            |value| {
                writes.borrow_mut().push(value.to_vec());
                Ok(())
            },
        );
        assert!(result.is_err());
        assert_eq!(
            *writes.borrow(),
            vec![b"credential-new".to_vec(), b"credential-old".to_vec()]
        );
        assert_eq!(
            read_state_value(&connection, OAUTH_TOKEN_KEY).unwrap(),
            "old-oauth"
        );
    }

    #[test]
    fn atomic_store_replacement_always_leaves_valid_json() {
        let directory = std::env::temp_dir().join(format!(
            "codex-switcher-antigravity-test-{}",
            Uuid::new_v4()
        ));
        fs::create_dir_all(&directory).unwrap();
        let path = directory.join("accounts.json");
        let mut store = AntigravityAccountsStore {
            version: 1,
            active_account_id: None,
            accounts: vec![account(Some("first@example.com"), "first")],
            ..Default::default()
        };

        save_store_to_path(&store, &path).unwrap();
        store.accounts = vec![account(Some("second@example.com"), "second")];
        save_store_to_path(&store, &path).unwrap();

        let parsed: AntigravityAccountsStore =
            serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
        assert_eq!(parsed.accounts.len(), 1);
        assert_eq!(
            parsed.accounts[0].email.as_deref(),
            Some("second@example.com")
        );
        assert_eq!(fs::read_dir(&directory).unwrap().count(), 1);
        fs::remove_dir_all(directory).unwrap();
    }
}
