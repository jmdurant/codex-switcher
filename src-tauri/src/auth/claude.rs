//! Claude Code subscription logins. Only the OAuth login and account metadata
//! are switched; MCP credentials, settings, projects and history stay in place.
use anyhow::{Context, Result};
use chrono::Utc;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    fs,
    path::{Path, PathBuf},
    process::{Command, Output},
    time::Duration,
};

use super::{atomic::write_private, operation::lock_file};

#[derive(Clone)]
pub(crate) struct ClaudePaths {
    pub config: PathBuf,
    pub metadata: PathBuf,
    pub data: PathBuf,
    #[cfg_attr(not(any(target_os = "macos", test)), allow(dead_code))]
    pub keychain_service: String,
}

impl ClaudePaths {
    pub fn current() -> Result<Self> {
        anyhow::ensure!(std::env::var_os("CLAUDE_SECURESTORAGE_CONFIG_DIR").is_none(),
            "Claude Code uses a separate secure-storage directory. Start the switcher without CLAUDE_SECURESTORAGE_CONFIG_DIR to manage standard logins.");
        let home = dirs::home_dir().context("Could not find home directory")?;
        Self::resolve(
            &home,
            std::env::var("CLAUDE_CONFIG_DIR").ok().as_deref(),
            &super::get_config_dir()?,
        )
    }

    fn resolve(home: &Path, custom: Option<&str>, root: &Path) -> Result<Self> {
        let config = custom
            .map(PathBuf::from)
            .unwrap_or_else(|| home.join(".claude"));
        anyhow::ensure!(
            config.is_absolute(),
            "CLAUDE_CONFIG_DIR must be an absolute path"
        );
        let metadata = if config.join(".config.json").is_file() {
            config.join(".config.json")
        } else {
            custom.map_or_else(
                || home.join(".claude.json"),
                |_| config.join(".claude.json"),
            )
        };
        let keychain_service = match custom {
            Some(value) => format!("Claude Code-credentials-{}", &hash(value)[..8]),
            None => "Claude Code-credentials".into(),
        };
        let scope = hash(&format!(
            "{}\n{}\n{}",
            config.display(),
            metadata.display(),
            keychain_service
        ));
        Ok(Self {
            config,
            metadata,
            data: root.join("claude").join(scope),
            keychain_service,
        })
    }

    pub(crate) fn lock(&self) -> Result<(fs::File, fs::File)> {
        self.lock_with_timeout(Duration::from_secs(2))
    }

    fn lock_for_login_refresh(&self) -> Result<(fs::File, fs::File)> {
        // A concurrent tray refresh can be waiting for the user to answer
        // a macOS Keychain prompt. Let the panel and login helper wait for it.
        if cfg!(target_os = "macos") {
            self.lock_with_timeout(Duration::from_secs(60))
        } else {
            self.lock()
        }
    }

    fn lock_with_timeout(&self, timeout: Duration) -> Result<(fs::File, fs::File)> {
        // The tray and account panel can refresh together after a switch.
        // Retry only contention, dropping any partial lock before sleeping.
        let deadline = std::time::Instant::now() + timeout;
        loop {
            match self.try_lock_pair() {
                Err(error) if matches!(
                    error.downcast_ref::<fs::TryLockError>(),
                    Some(fs::TryLockError::WouldBlock)
                ) => {
                    let remaining = deadline.saturating_duration_since(std::time::Instant::now());
                    if remaining.is_zero() {
                        anyhow::bail!("Claude account data is still busy. Wait for the current switch, refresh or warm-up to finish and retry.");
                    }
                    std::thread::sleep(remaining.min(Duration::from_millis(25)));
                }
                result => return result,
            }
        }
    }

    fn try_lock_pair(&self) -> Result<(fs::File, fs::File)> {
        // Also coordinate configurations that share the credential directory
        // through an alias, or use different metadata locations.
        let credential_lock = lock_file(&self.config.join(".account-switcher.lock"))?;
        let store_lock = lock_file(&self.data.join("operation.lock"))?;
        Ok((credential_lock, store_lock))
    }
}

pub(crate) fn hash(value: &str) -> String {
    format!("{:x}", Sha256::digest(value.as_bytes()))
}

pub(crate) fn read_json(path: &Path) -> Result<Value> {
    match fs::read(path) {
        Ok(bytes) => {
            let value: Value = serde_json::from_slice(&bytes)
                .with_context(|| format!("Invalid JSON in {}", path.display()))?;
            anyhow::ensure!(
                value.is_object(),
                "Expected a JSON object in {}",
                path.display()
            );
            Ok(value)
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(json!({})),
        Err(error) => Err(error).with_context(|| format!("Could not read {}", path.display())),
    }
}

pub(crate) fn write_json(path: &Path, value: &impl Serialize) -> Result<()> {
    write_private(path, &serde_json::to_vec_pretty(value)?)
}

#[derive(Clone, Serialize, Deserialize, PartialEq)]
struct Login {
    oauth: Value,
    account: Value,
}

impl Login {
    fn identity(&self) -> Option<String> {
        identity(&self.account)
    }

    fn signed_out(&self) -> bool {
        if self.oauth.is_null() {
            return self.account.is_null() || cfg!(target_os = "macos");
        }
        // Claude on macOS can leave the account metadata and an OAuth
        // placeholder in Keychain after sign-out. Preserve any partial
        // credential (including refresh-only) or unrecognized login format.
        cfg!(target_os = "macos") && self.oauth.as_object().is_some_and(|fields| {
            fields.iter().all(|(key, value)| match key.as_str() {
                "accessToken" | "refreshToken" => {
                    value.is_null() || value.as_str().is_some_and(|s| s.trim().is_empty())
                }
                "expiresAt" | "refreshTokenExpiresAt" | "scopes" | "subscriptionType"
                | "rateLimitTier" => true,
                _ => false,
            })
        })
    }

    fn validate_for_switch(&self) -> Result<Option<String>> {
        // Keep the exact signed-out state for rollback, never as a snapshot.
        if self.signed_out() {
            return Ok(None);
        }
        self.validate().context("The current Claude login is incomplete. Verify it in Claude Code before switching")?;
        Ok(self.identity())
    }

    fn validate(&self) -> Result<()> {
        anyhow::ensure!(self.identity().is_some(), "Claude Code account metadata is missing. Run claude auth login, quit Claude Code, then capture again.");
        anyhow::ensure!(self.oauth.get("accessToken").and_then(Value::as_str).is_some_and(|s| !s.trim().is_empty()),
            "No Claude Code subscription login found. Run claude auth login, quit Claude Code, then capture again.");
        Ok(())
    }
}

pub(crate) fn identity(account: &Value) -> Option<String> {
    let user = account
        .get("accountUuid")?
        .as_str()
        .filter(|v| !v.is_empty())?;
    let org = account
        .get("organizationUuid")?
        .as_str()
        .filter(|v| !v.is_empty())?;
    Some(format!("{user}:{org}"))
}

#[derive(Clone, Serialize, Deserialize)]
struct Account {
    id: String,
    name: String,
    login: Login,
    created_at: String,
    last_used_at: Option<String>,
}

#[derive(Default, Serialize, Deserialize)]
struct Store {
    #[serde(default)]
    selected: Option<String>,
    #[serde(default)]
    accounts: Vec<Account>,
}

#[derive(Serialize)]
pub struct ClaudeAccountInfo {
    pub last_five_hour_reset: Option<i64>,
    pub usage: Option<super::claude_usage::ClaudeUsage>,
    pub id: String,
    pub name: String,
    pub email: Option<String>,
    pub plan: Option<String>,
    pub is_selected: bool,
    pub matches_login: bool,
    pub needs_login: bool,
    pub created_at: String,
    pub last_used_at: Option<String>,
}

#[derive(Serialize)]
pub struct ClaudeState {
    pub accounts: Vec<ClaudeAccountInfo>,
    pub has_subscription_login: bool,
    pub current_email: Option<String>,
    pub config_directory: String,
    pub warning: Option<String>,
    pub usage_tracking_enabled: bool,
    pub usage: Option<super::claude_usage::ClaudeUsage>,
}

fn load_store(paths: &ClaudePaths) -> Result<Store> {
    serde_json::from_value(read_json(&paths.data.join("accounts.json"))?)
        .context("Invalid Claude account store")
}

fn save_store(paths: &ClaudePaths, store: &Store) -> Result<()> {
    write_json(&paths.data.join("accounts.json"), store)
}

#[derive(Clone, Serialize, Deserialize, PartialEq)]
enum CredentialBackend {
    File,
    Keychain,
}

#[cfg(target_os = "macos")]
fn keychain_user() -> Result<String> {
    if let Ok(user) = std::env::var("USER") {
        if !user.is_empty() {
            return Ok(user);
        }
    }
    let output = run_command(Command::new("/usr/bin/id").arg("-un"), 5)?;
    anyhow::ensure!(
        output.status.success(),
        "Could not determine the Keychain account"
    );
    Ok(String::from_utf8(output.stdout)?.trim().into())
}

fn credentials(paths: &ClaudePaths) -> Result<(CredentialBackend, Value)> {
    #[cfg(target_os = "macos")]
    {
        match security_framework::passwords::get_generic_password(
            &paths.keychain_service,
            &keychain_user()?,
        ) {
            Ok(bytes) => {
                let value: Value =
                    serde_json::from_slice(&bytes).context("Invalid Claude Code Keychain entry")?;
                anyhow::ensure!(value.is_object(), "Invalid Claude Code Keychain entry");
                return Ok((CredentialBackend::Keychain, value));
            }
            Err(error) if error.code() == -25300 => {} // item not found: official file fallback
            Err(_) => anyhow::bail!(
                "Could not read the Claude Code Keychain entry. Unlock Keychain and allow access."
            ),
        }
    }
    Ok((
        CredentialBackend::File,
        read_json(&paths.config.join(".credentials.json"))?,
    ))
}

fn put_credentials(paths: &ClaudePaths, backend: &CredentialBackend, value: &Value) -> Result<()> {
    match backend {
        CredentialBackend::File => write_json(&paths.config.join(".credentials.json"), value),
        CredentialBackend::Keychain => {
            #[cfg(target_os = "macos")]
            {
                security_framework::passwords::set_generic_password(
                    &paths.keychain_service,
                    &keychain_user()?,
                    &serde_json::to_vec(value)?,
                )
                .context("Could not update the Claude Code Keychain entry")
            }
            #[cfg(not(target_os = "macos"))]
            {
                anyhow::bail!("This Claude snapshot requires macOS Keychain")
            }
        }
    }
}

fn read_login(paths: &ClaudePaths) -> Result<(CredentialBackend, Login)> {
    let (backend, value) = credentials(paths)?;
    let metadata = read_json(&paths.metadata)?;
    Ok((
        backend,
        Login {
            oauth: value.get("claudeAiOauth").cloned().unwrap_or(Value::Null),
            account: metadata.get("oauthAccount").cloned().unwrap_or(Value::Null),
        },
    ))
}

fn replace_field(document: &mut Value, field: &str, value: &Value) {
    if value.is_null() {
        document.as_object_mut().unwrap().remove(field);
    } else {
        document[field] = value.clone();
    }
}

fn replace_oauth(
    paths: &ClaudePaths,
    backend: &CredentialBackend,
    expected: &Value,
    target: &Value,
) -> Result<()> {
    let (actual_backend, mut document) = credentials(paths)?;
    anyhow::ensure!(
        &actual_backend == backend,
        "Claude credential storage changed; capture the current login before switching"
    );
    anyhow::ensure!(
        document.get("claudeAiOauth").unwrap_or(&Value::Null) == expected,
        "Claude credentials changed during the operation; the newer login was preserved"
    );
    replace_field(&mut document, "claudeAiOauth", target);
    put_credentials(paths, backend, &document)
}

fn replace_account(paths: &ClaudePaths, expected: &Value, target: &Value) -> Result<()> {
    let mut document = read_json(&paths.metadata)?;
    anyhow::ensure!(
        document.get("oauthAccount").unwrap_or(&Value::Null) == expected,
        "Claude account metadata changed during the operation; the newer login was preserved"
    );
    replace_field(&mut document, "oauthAccount", target);
    // These values describe a particular login; Claude repopulates them. Keep
    // project trust, preferences, MCP servers and all other fields untouched.
    for key in [
        "cachedExtraUsageDisabledReason",
        "modelAccessCache",
        "orgModelDefaultCache",
        "additionalModelOptionsCache",
        "additionalModelCostsCache",
        "s1mAccessCache",
        "groveConfigCache",
        "metricsStatusCache",
        "penguinModeOrgEnabled",
    ] {
        document.as_object_mut().unwrap().remove(key);
    }
    write_json(&paths.metadata, &document)
}

#[derive(Serialize, Deserialize)]
struct PendingSwitch {
    target_id: String,
    backend: CredentialBackend,
    before: Login,
    after: Login,
}

fn recover(paths: &ClaudePaths, store: &Store) -> Result<()> {
    let path = paths.data.join("pending-switch.json");
    if !path.try_exists()? {
        return Ok(());
    }
    let pending: PendingSwitch =
        serde_json::from_value(read_json(&path)?).context("Invalid pending Claude switch")?;
    let (backend, live) = read_login(paths)?;
    anyhow::ensure!(
        backend == pending.backend,
        "Claude credential storage changed during a pending switch"
    );
    if store.selected.as_deref() == Some(&pending.target_id) && live == pending.after {
        fs::remove_file(path)?;
        return Ok(());
    }
    anyhow::ensure!((live.oauth == pending.before.oauth || live.oauth == pending.after.oauth)
        && (live.account == pending.before.account || live.account == pending.after.account),
        "Claude login changed after an interrupted switch. The newer login was preserved; use Capture Session to keep it and clear the pending switch.");
    replace_oauth(paths, &backend, &live.oauth, &pending.before.oauth)?;
    replace_account(paths, &live.account, &pending.before.account)?;
    fs::remove_file(path)?;
    Ok(())
}

fn needs_login(login: &Login, now: i64) -> bool {
    let refresh = login
        .oauth
        .get("refreshToken")
        .and_then(Value::as_str)
        .is_some_and(|v| !v.is_empty());
    let refresh_expired = login
        .oauth
        .get("refreshTokenExpiresAt")
        .and_then(Value::as_i64)
        .is_some_and(|v| v <= now);
    let access_expired = login
        .oauth
        .get("expiresAt")
        .and_then(Value::as_i64)
        .is_none_or(|v| v <= now);
    access_expired && (!refresh || refresh_expired)
}

fn override_warning(paths: &ClaudePaths) -> Result<Option<String>> {
    for key in [
        "ANTHROPIC_API_KEY",
        "ANTHROPIC_AUTH_TOKEN",
        "ANTHROPIC_BASE_URL",
        "ANTHROPIC_PROFILE",
        "CLAUDE_CODE_OAUTH_TOKEN",
        "CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR",
        "CLAUDE_CODE_API_KEY_FILE_DESCRIPTOR",
        "CLAUDE_CODE_HOST_CREDS_FILE",
        "CLAUDE_CODE_USE_BEDROCK",
        "CLAUDE_CODE_USE_VERTEX",
        "CLAUDE_CODE_USE_FOUNDRY",
        "CLAUDE_CODE_OAUTH_CLIENT_ID",
        "CLAUDE_CODE_CUSTOM_OAUTH_URL",
        "CLAUDE_CODE_USE_ANTHROPIC_PROFILE",
    ] {
        if std::env::var(key).is_ok_and(|v| !v.is_empty() && v != "0" && v != "false") {
            return Ok(Some(format!("{key} overrides Claude authentication. Subscription switching is disabled in this environment.")));
        }
    }
    let settings = read_json(&paths.config.join("settings.json"))?;
    if read_json(&paths.metadata)?
        .get("primaryApiKey")
        .and_then(Value::as_str)
        .is_some_and(|v| !v.is_empty())
    {
        return Ok(Some("Claude has a saved Console API key. Sign in to a Claude subscription before capturing or switching subscription accounts.".into()));
    }
    if settings.get("apiKeyHelper").is_some_and(|v| !v.is_null())
        || settings
            .get("forceLoginMethod")
            .and_then(Value::as_str)
            .is_some_and(|v| v != "claudeai")
    {
        return Ok(Some("Claude settings select a different authentication method. Subscription switching is disabled.".into()));
    }
    if settings
        .get("env")
        .and_then(Value::as_object)
        .is_some_and(|env| {
            env.keys().any(|key| {
                key.starts_with("ANTHROPIC_")
                    || key.starts_with("CLAUDE_CODE_OAUTH")
                    || key.starts_with("CLAUDE_CODE_USE_")
            })
        })
    {
        return Ok(Some("Claude settings contain authentication overrides. Review them before switching subscriptions.".into()));
    }
    Ok(None)
}

pub fn state() -> Result<ClaudeState> {
    state_at(&ClaudePaths::current()?)
}

pub(crate) fn refresh_state(_manual: bool) -> Result<ClaudeState> {
    let paths = ClaudePaths::current()?;
    #[cfg(target_os = "macos")]
    {
        // The tray, panel and auto-switch timer can all refresh at once.
        // Serialize these reads, but don't hold either account file lock
        // during the CLI request. Switches and status-line writes can proceed.
        use std::{sync::Mutex, time::Instant};
        static LAST_CHECK: Mutex<Option<(String, Instant)>> = Mutex::new(None);
        let mut last = LAST_CHECK.lock().unwrap_or_else(|err| err.into_inner());
        let (view, account) = snapshot(&paths)?;
        let Some(account) = account.filter(|_| view.usage_tracking_enabled) else { return Ok(view) };
        let Some(id) = identity(&account) else { return Ok(view) };
        let min_age = if _manual { 5 } else { 50 };
        if view.usage.as_ref().is_some_and(|u| Utc::now().timestamp().saturating_sub(u.observed_at) < min_age)
            || last.as_ref().is_some_and(|(key, at)| key == &id && at.elapsed().as_secs() < min_age as u64)
        {
            return Ok(view);
        }
        *last = Some((id.clone(), Instant::now()));
        if let Some(usage) = super::claude_usage::cli::query(&account, None) {
            let _guard = paths.lock_for_login_refresh()?;
            if identity(&read_json(&paths.metadata)?["oauthAccount"]).as_ref() == Some(&id) {
                let _ = super::claude_usage::cli::record(&paths, &account, usage);
            }
        }
    }
    state_at(&paths)
}

fn state_at(paths: &ClaudePaths) -> Result<ClaudeState> {
    snapshot(paths).map(|(view, _)| view)
}

fn snapshot(paths: &ClaudePaths) -> Result<(ClaudeState, Option<Value>)> {
    let _guard = paths.lock_for_login_refresh()?;
    let store = load_store(paths)?;
    let mut warning = override_warning(paths)?;
    let live = match read_login(paths) {
        Ok((_, login)) => login.validate().ok().map(|()| login),
        Err(error) => {
            warning = Some(error.to_string());
            None
        }
    };
    if paths.data.join("pending-switch.json").try_exists()? {
        warning = Some("A Claude switch was interrupted. Quit Claude Code and retry switching, or capture the current login to keep it.".into());
    }
    // A valid external login can differ from the saved selection. Display
    // its own quota, but never query through an auth override or mid-switch.
    let can_query = warning.is_none();
    let current_identity = live.as_ref().and_then(Login::identity);
    if warning.is_none()
        && store
            .selected
            .as_ref()
            .and_then(|id| store.accounts.iter().find(|a| &a.id == id))
            .is_some_and(|account| account.login.identity() != current_identity)
    {
        warning = Some("The selected Claude account differs from the local login. Choose Switch to activate a saved account.".into());
    }
    let accounts = store
        .accounts
        .iter()
        .map(|account| ClaudeAccountInfo {
            last_five_hour_reset: account.login.identity().and_then(|id| super::claude_usage::last_five_hour_reset(paths, &id).ok().flatten()),
            usage: super::claude_usage::read_usage_for_view(
                paths, account.login.identity().as_deref(),
                current_identity != account.login.identity(),
            ).ok().flatten(),
            id: account.id.clone(),
            name: account.name.clone(),
            email: account
                .login
                .account
                .get("emailAddress")
                .and_then(Value::as_str)
                .map(str::to_owned),
            plan: account
                .login
                .oauth
                .get("subscriptionType")
                .and_then(Value::as_str)
                .map(str::to_owned),
            is_selected: store.selected.as_deref() == Some(&account.id),
            matches_login: current_identity.is_some() && current_identity == account.login.identity(),
            needs_login: needs_login(
                live.as_ref()
                    .filter(|v| v.identity().is_some() && v.identity() == account.login.identity())
                    .unwrap_or(&account.login),
                Utc::now().timestamp_millis(),
            ),
            created_at: account.created_at.clone(),
            last_used_at: account.last_used_at.clone(),
        })
        .collect();
    let usage = super::claude_usage::read_usage(paths, current_identity.as_deref())?;
    let view = ClaudeState {
        accounts,
        has_subscription_login: live.is_some(),
        current_email: live.as_ref().and_then(|v| {
            v.account
                .get("emailAddress")
                .and_then(Value::as_str)
                .map(str::to_owned)
        }),
        config_directory: paths.config.display().to_string(),
        warning,
        usage_tracking_enabled: super::claude_usage::enabled(paths)?,
        usage,
    };
    Ok((view, live.filter(|_| can_query).map(|login| login.account)))
}

pub fn capture(name: String) -> Result<()> {
    let paths = ClaudePaths::current()?;
    let _guard = paths.lock()?;
    if let Some(warning) = override_warning(&paths)? {
        anyhow::bail!(warning);
    }
    ensure_stopped()?;
    let mut store = load_store(&paths)?;
    let (_, live) = read_login(&paths)?;
    live.validate()?;
    // An explicit capture adopts an external login. A partial pending switch
    // must first be rolled back, rather than capturing mismatched credentials.
    let pending = paths.data.join("pending-switch.json");
    if pending.try_exists()? {
        let transaction: PendingSwitch = serde_json::from_value(read_json(&pending)?)?;
        if live.oauth == transaction.before.oauth || live.oauth == transaction.after.oauth {
            recover(&paths, &store)?;
        }
    }
    let (_, live) = read_login(&paths)?;
    live.validate()?;
    store.selected = Some(upsert_login(&mut store, live, &name));
    save_store(&paths, &store)?;
    if pending.try_exists()? {
        fs::remove_file(pending)?;
    }
    Ok(())
}

fn upsert_login(store: &mut Store, live: Login, name: &str) -> String {
    let identity = live.identity();
    let name = name.trim();
    if let Some(account) = store
        .accounts
        .iter_mut()
        .find(|v| v.login.identity() == identity)
    {
        account.login = live;
        if !name.is_empty() {
            account.name = name.into();
        }
        account.id.clone()
    } else {
        let name = if name.is_empty() {
            live.account
                .get("emailAddress")
                .and_then(Value::as_str)
                .unwrap_or("Claude account")
        } else {
            name
        }
        .to_owned();
        let id = uuid::Uuid::new_v4().to_string();
        store.accounts.push(Account {
            id: id.clone(),
            name,
            login: live,
            created_at: Utc::now().to_rfc3339(),
            last_used_at: None,
        });
        id
    }
}

pub(crate) fn warm_account(id: &str) -> Result<()> {
    warm_account_at(ClaudePaths::current()?, id, &super::antigravity_cli::provider_executable("claude")?)
}

fn warm_account_at(paths: ClaudePaths, id: &str, executable: &Path) -> Result<()> {
    let _guard = paths.lock()?;
    if let Some(reason) = override_warning(&paths)? {
        anyhow::bail!(reason);
    }
    anyhow::ensure!(!paths.data.join("pending-switch.json").try_exists()?, "Finish the pending Claude switch first");
    let mut store = load_store(&paths)?;
    let account = store.accounts.iter_mut().find(|a| a.id == id).context("Unknown Claude login")?;
    account.login.validate()?;
    let (_, live) = read_login(&paths)?;
    let active = live.validate().is_ok() && live.identity() == account.login.identity();
    let scratch = tempfile::tempdir()?;
    let directory = scratch.path().canonicalize()?;
    let mut command = Command::new(executable);
    command.env_remove("ANTHROPIC_DEFAULT_HAIKU_MODEL");
    command.current_dir(&directory).stdin(std::process::Stdio::null()).args([
        "--safe-mode", "--model", "haiku", "--tools", "", "--strict-mcp-config",
        "--no-session-persistence", "--system-prompt", "Reply only OK.", "-p", "Hi",
    ]);
    let isolated = ClaudePaths::resolve(&directory,
        Some(directory.to_str().context("Invalid temporary path")?), &directory)?;
    if !active {
        put_credentials(&isolated, &CredentialBackend::File, &json!({"claudeAiOauth":account.login.oauth}))?;
        write_json(&isolated.metadata, &json!({"oauthAccount":account.login.account,"hasCompletedOnboarding":true}))?;
        command.env("CLAUDE_CONFIG_DIR", &directory).env("CLAUDE_SECURESTORAGE_CONFIG_DIR", &directory);
    }
    let result = run_command(&mut command, 45);
    if !active {
        // Preserve rotated OAuth credentials even if the model request failed.
        let (_, updated) = read_login(&isolated)?;
        updated.validate()?;
        anyhow::ensure!(updated.identity() == account.login.identity(), "Isolated Claude login changed");
        if updated != account.login {
            account.login = updated;
            save_store(&paths, &store)?;
        }
        #[cfg(target_os = "macos")]
        match security_framework::passwords::delete_generic_password(&isolated.keychain_service, &keychain_user()?) {
            Ok(()) => {},
            Err(error) if error.code() == -25300 => {},
            Err(error) => return Err(error.into()),
        }
    }
    anyhow::ensure!(result?.status.success(), "Claude Haiku warm-up failed. Check subscription login, quota and model access.");
    Ok(())
}

pub(super) fn add_isolated_login(command: &mut Command) -> Result<()> {
    let paths = ClaudePaths::current()?;
    if let Some(warning) = override_warning(&paths)? {
        anyhow::bail!(warning);
    }
    let scratch = tempfile::tempdir()?;
    let directory = scratch.path().canonicalize()?;
    let isolated = ClaudePaths::resolve(&directory,
        Some(directory.to_str().context("Claude login directory must be Unicode")?), &directory)?;
    #[cfg(target_os = "macos")]
    anyhow::ensure!(isolated.keychain_service != paths.keychain_service,
        "Could not isolate the temporary Claude Keychain entry. Retry adding the account.");
    let result = (|| -> Result<()> {
        let status = command.current_dir(&directory)
            .env("CLAUDE_CONFIG_DIR", &directory)
            .env("CLAUDE_SECURESTORAGE_CONFIG_DIR", &directory)
            .args(["auth", "login", "--claudeai"]).status()
            .context("Could not start Claude sign-in")?;
        anyhow::ensure!(status.success(), "Claude sign-in did not complete");
        // Ask the CLI for the new account's quota while its temporary
        // profile still exists. Read the login afterwards to keep refreshes.
        #[cfg(target_os = "macos")]
        let initial_usage = if super::claude_usage::enabled(&paths).unwrap_or(false) {
            let account = read_json(&isolated.metadata)?["oauthAccount"].clone();
            super::claude_usage::cli::query(&account, Some(&directory))
                .map(|usage| (account, usage))
        } else {
            None
        };
        let (_, login) = read_login(&isolated)?;
        #[cfg(target_os = "macos")]
        let added = login.identity();
        save_additional_login(&paths, login)?;
        #[cfg(target_os = "macos")]
        if let Some((account, usage)) = initial_usage.filter(|(a, _)| identity(a) == added) {
            if let Ok(_guard) = paths.lock_for_login_refresh() {
                let _ = super::claude_usage::cli::record(&paths, &account, usage);
            }
        }
        Ok(())
    })();
    #[cfg(target_os = "macos")]
    {
        match security_framework::passwords::delete_generic_password(&isolated.keychain_service, &keychain_user()?) {
            Ok(()) => {},
            Err(error) if error.code() == -25300 => {},
            Err(error) => return Err(anyhow::anyhow!("Could not clean up the temporary Claude Keychain entry: {error}")),
        }
    }
    result
}

fn save_additional_login(paths: &ClaudePaths, login: Login) -> Result<()> {
    login.validate()?;
    let _guard = paths.lock_for_login_refresh()?;
    let (_, current) = read_login(paths)?;
    let mut store = load_store(paths)?;
    anyhow::ensure!(!paths.data.join("pending-switch.json").try_exists()?,
        "Finish the interrupted Claude switch before saving another account.");
    if current.validate().is_ok() {
        anyhow::ensure!(current.identity() != login.identity(),
            "You signed in to the current Claude account. Choose a different account to add another login.");
        anyhow::ensure!(read_login(paths)?.1 == current, "Claude login changed during sign-in. Retry adding the account.");
        store.selected = Some(upsert_login(&mut store, current, ""));
    }
    upsert_login(&mut store, login, "");
    save_store(paths, &store)
}

pub(super) fn prepare_interactive_login() -> Result<Option<String>> {
    let paths = ClaudePaths::current()?;
    ensure_stopped()?;
    if let Some(warning) = override_warning(&paths)? {
        anyhow::bail!(warning);
    }
    let (_, live) = read_login(&paths)?;
    if live.validate().is_ok() {
        return capture_interactive_login().map(Some);
    }
    anyhow::ensure!(live.oauth.is_null(), "The current Claude login is incomplete. Verify it in Claude Code before adding another account.");
    Ok(None)
}

pub(super) fn capture_interactive_login() -> Result<String> {
    capture(String::new())?;
    let store = load_store(&ClaudePaths::current()?)?;
    store.selected.context("The new Claude login was not selected")
}

pub(crate) fn validate_switch_target(id: &str) -> Result<()> {
    let paths = ClaudePaths::current()?;
    let _guard = paths.lock()?;
    if let Some(warning) = override_warning(&paths)? { anyhow::bail!(warning); }
    let store = load_store(&paths)?;
    let (_, before) = read_login(&paths)?;
    let target = store.accounts.iter().find(|a| a.id == id).context("Saved Claude account not found")?;
    target.login.validate()?;
    anyhow::ensure!(!needs_login(&target.login, Utc::now().timestamp_millis()), "Sign in to the target Claude account again");
    let active = before.validate_for_switch()?;
    anyhow::ensure!(target.login.identity() != active, "This Claude account is already active");
    Ok(())
}

pub fn switch(account_id: &str) -> Result<()> {
    ensure_stopped()?;
    switch_after_capture(account_id)
}

pub(crate) fn switch_after_capture(account_id: &str) -> Result<()> {
    let paths = ClaudePaths::current()?;
    let _guard = paths.lock()?;
    if let Some(warning) = override_warning(&paths)? {
        anyhow::bail!(warning);
    }
    let mut store = load_store(&paths)?;
    recover(&paths, &store)?;
    switch_with(&paths, &mut store, account_id, None, save_store)
}

pub(crate) fn agent_quota(account_id: &str) -> Result<Option<super::claude_usage::ClaudeUsage>> {
    let paths = ClaudePaths::current()?;
    let _guard = paths.lock()?;
    let store = load_store(&paths)?;
    let identity = store.accounts.iter().find(|account| account.id == account_id)
        .and_then(|account| account.login.identity());
    super::claude_usage::read_usage(&paths, identity.as_deref())
}

pub(crate) fn agent_switch(account_id: &str, expected: &str, recheck: impl FnOnce() -> Result<()>) -> Result<()> {
    let paths = ClaudePaths::current()?;
    let _guard = paths.lock()?;
    if let Some(warning) = override_warning(&paths)? {
        anyhow::bail!(warning);
    }
    ensure_stopped()?;
    let mut store = load_store(&paths)?;
    recover(&paths, &store)?;
    agent_switch_at(&paths, &mut store, account_id, expected, recheck)
}

fn agent_switch_at(paths: &ClaudePaths, store: &mut Store, account_id: &str, expected: &str, recheck: impl FnOnce() -> Result<()>) -> Result<()> {
    anyhow::ensure!(account_id != expected, "Claude target is already selected");
    let live = read_login(paths)?.1;
    live.validate()?;
    let identity = live.identity().context("Claude login could not be verified")?;
    anyhow::ensure!(store.selected.as_deref() == Some(expected) && store.accounts.iter().any(|account| {
        account.id == expected && account.login.identity().as_deref() == Some(&identity)
    }), "The active Claude login changed; refresh quota options");
    let target = store.accounts.iter().find(|account| account.id == account_id).context("Saved Claude account not found")?;
    let target_identity = target.login.identity().context("Saved Claude identity is missing")?;
    anyhow::ensure!(super::claude_usage::read_usage(paths, Some(&target_identity))?.and_then(|usage| usage.headroom()).is_some(),
        "The target Claude account needs a recent report with quota remaining in both windows");
    recheck()?;
    switch_with(paths, store, account_id, Some(&identity), save_store).map_err(|error| {
        if error.to_string().contains("Recovery pending") { anyhow::anyhow!("UNCERTAIN: {error}") } else { error }
    })
}

pub(crate) enum AutoSwitchPlan {
    Waiting(String),
    Warning { source: String, reporter: String, window: &'static str, reset: i64 },
    Ready { source: String, target: String, reporter: Option<String> },
}

pub(crate) fn auto_switch_plan() -> Result<AutoSwitchPlan> {
    let paths = ClaudePaths::current()?;
    let _guard = paths.lock()?;
    if let Some(warning) = override_warning(&paths)? {
        return Ok(AutoSwitchPlan::Waiting(warning));
    }
    if !super::claude_usage::enabled(&paths)? {
        return Ok(AutoSwitchPlan::Waiting("Enable Claude usage tracking to use auto-switch.".into()));
    }
    select_auto_switch(&paths)
}

fn select_auto_switch(paths: &ClaudePaths) -> Result<AutoSwitchPlan> {
    use super::claude_usage;

    let store = load_store(paths)?;
    let live = read_login(paths)?.1;
    if live.validate().is_err() {
        return Ok(AutoSwitchPlan::Waiting("Capture the current Claude login before auto-switching.".into()));
    }
    let current = store.accounts.iter().find(|account| {
        store.selected.as_deref() == Some(&account.id) && account.login.identity() == live.identity()
    });
    let Some((source, current_identity)) = current.and_then(|account| Some((account.id.clone(), account.login.identity()?))) else {
        return Ok(AutoSwitchPlan::Waiting("Capture the current Claude login before auto-switching.".into()));
    };
    let Some(usage) = claude_usage::read_usage(paths, Some(&current_identity))?.filter(|u| !u.stale) else {
        return Ok(AutoSwitchPlan::Waiting("Waiting for Claude to report an exhausted quota window.".into()));
    };
    let low = [("5h", usage.five_hour.as_ref()), ("7d", usage.seven_day.as_ref())]
        .into_iter().filter_map(|(name, window)| Some((name, window?)))
        .filter(|(_, window)| window.used_percent >= 90.0)
        .max_by(|a, b| a.1.used_percent.total_cmp(&b.1.used_percent));
    let Some((window, low)) = low else {
        return Ok(AutoSwitchPlan::Waiting("Waiting for Claude to report low quota.".into()));
    };
    let mut best = None;
    let now = Utc::now().timestamp_millis();
    for account in &store.accounts {
        let Some(identity) = account.login.identity().filter(|identity| identity != &current_identity) else {
            continue;
        };
        if account.login.validate().is_err() || needs_login(&account.login, now) {
            continue;
        }
        if let Some(score) = claude_usage::read_usage(paths, Some(&identity))?.and_then(|usage| usage.headroom()) {
            if best.as_ref().is_none_or(|(_, best_score)| score > *best_score) {
                best = Some((account.id.clone(), score));
            }
        }
    }
    let Some((target, _)) = best else {
        return Ok(AutoSwitchPlan::Waiting("No other Claude account has recent headroom in both quota windows.".into()));
    };
    if !usage.exhausted() {
        return Ok(match usage.reporter {
            Some(reporter) => AutoSwitchPlan::Warning { source, reporter, window, reset: low.resets_at },
            None => AutoSwitchPlan::Waiting("Low Claude quota. Waiting for a reporting session.".into()),
        });
    }
    Ok(AutoSwitchPlan::Ready { source, target, reporter: usage.reporter })
}

pub(crate) fn activate_auto_target(source: &str, target: &str) -> Result<()> {
    agent_switch(target, source, || {
        let paths = ClaudePaths::current()?;
        let identity = read_login(&paths)?.1.identity();
        anyhow::ensure!(super::claude_usage::enabled(&paths)?
            && super::claude_usage::read_usage(&paths, identity.as_deref())?.is_some_and(|u| u.exhausted()),
            "Claude quota changed during capture. Checking again on the next poll.");
        Ok(())
    })
}

fn switch_with(
    paths: &ClaudePaths,
    store: &mut Store,
    account_id: &str,
    expected_identity: Option<&str>,
    commit: impl FnOnce(&ClaudePaths, &Store) -> Result<()>,
) -> Result<()> {
    let (backend, before) = read_login(paths)?;
    let active = before.validate_for_switch()?;
    if let Some(identity) = expected_identity {
        anyhow::ensure!(active.as_deref() == Some(identity), "The current Claude login changed during the quota check");
    }
    if active.is_some() {
        upsert_login(store, before.clone(), "");
    }
    let target = store
        .accounts
        .iter()
        .find(|v| v.id == account_id)
        .context("Claude account not found")?
        .clone();
    target.login.validate()?;
    anyhow::ensure!(
        !needs_login(&target.login, Utc::now().timestamp_millis()),
        "This saved Claude login has expired. Sign in with claude auth login and capture it again."
    );
    save_store(paths, store)?;
    let pending = PendingSwitch {
        target_id: target.id.clone(),
        backend,
        before,
        after: target.login,
    };
    write_json(&paths.data.join("pending-switch.json"), &pending)?;
    let result = (|| {
        replace_oauth(
            paths,
            &pending.backend,
            &pending.before.oauth,
            &pending.after.oauth,
        )?;
        replace_account(paths, &pending.before.account, &pending.after.account)?;
        anyhow::ensure!(
            read_login(paths)?.1 == pending.after,
            "Claude login verification failed"
        );
        store.selected = Some(target.id.clone());
        store
            .accounts
            .iter_mut()
            .find(|v| v.id == target.id)
            .unwrap()
            .last_used_at = Some(Utc::now().to_rfc3339());
        commit(paths, store)
    })();
    if let Err(error) = result {
        let persisted = load_store(paths)?;
        return match recover(paths, &persisted) {
            Ok(()) => Err(error.context("Claude switch failed; the previous login was restored")),
            Err(recovery) => Err(anyhow::anyhow!(
                "Claude switch failed: {error}. Recovery pending: {recovery}"
            )),
        };
    }
    fs::remove_file(paths.data.join("pending-switch.json"))?;
    Ok(())
}

pub fn remove(account_id: &str) -> Result<()> {
    let paths = ClaudePaths::current()?;
    let _guard = paths.lock()?;
    anyhow::ensure!(
        !paths.data.join("pending-switch.json").try_exists()?,
        "Resolve the interrupted Claude switch before removing a snapshot"
    );
    let mut store = load_store(&paths)?;
    anyhow::ensure!(
        store.accounts.iter().any(|v| v.id == account_id),
        "Claude account not found"
    );
    store.accounts.retain(|v| v.id != account_id);
    if store.selected.as_deref() == Some(account_id) {
        store.selected = None;
    }
    // Removing a snapshot never signs out the running CLI.
    save_store(&paths, &store)
}

pub(crate) fn run_command(command: &mut Command, seconds: u64) -> Result<Output> {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(crate::commands::process::CREATE_NO_WINDOW);
    }
    let mut async_command =
        tokio::process::Command::from(std::mem::replace(command, Command::new("unused")));
    async_command.kill_on_drop(true);
    tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()?
        .block_on(async {
            tokio::time::timeout(Duration::from_secs(seconds), async_command.output())
                .await
                .context("Claude process inspection timed out")?
                .context("Could not inspect Claude processes")
        })
}

fn is_claude_process(name: &str, command: &str) -> bool {
    if name
        .replace('\\', "/")
        .to_ascii_lowercase()
        .contains("/claude/versions/")
    {
        return true;
    }
    let name = name
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or(name)
        .to_ascii_lowercase();
    if matches!(name.as_str(), "claude" | "claude.exe" | "claude-code") {
        return true;
    }
    if command
        .replace('\\', "/")
        .to_ascii_lowercase()
        .contains("/claude/versions/")
    {
        return true;
    }
    if !matches!(name.as_str(), "node" | "node.exe" | "bun" | "bun.exe") {
        return false;
    }
    let command = command.replace('\\', "/").to_ascii_lowercase();
    command.contains("/@anthropic-ai/claude-code/")
        || command.split_whitespace().any(|part| {
            let part = part.trim_matches(['\'', '"']);
            part.ends_with("/bin/claude") || part.ends_with("/claude/cli.js")
        })
}

#[cfg(any(unix, test))]
fn ps_entries(output: &str) -> std::collections::HashMap<u32, String> {
    output
        .lines()
        .filter_map(|line| {
            let (pid, text) = line.trim().split_once(char::is_whitespace)?;
            Some((pid.parse().ok()?, text.trim().to_owned()))
        })
        .collect()
}

pub(super) fn running_count() -> Result<usize> { Ok(running_pids()?.len()) }

pub(crate) fn running_pids() -> Result<Vec<u32>> {
    #[cfg(target_os = "macos")]
    let _probe = super::claude_usage::cli::PROBE_PROCESS.lock().unwrap_or_else(|err| err.into_inner());
    #[cfg(windows)]
    let pids = {
        let output = run_command(crate::commands::process::windows_powershell_command().args([
            "-NoProfile", "-NonInteractive", "-Command",
            "$ErrorActionPreference='Stop'; ConvertTo-Json -Compress -InputObject @(Get-CimInstance Win32_Process -Filter \"Name='claude.exe' OR Name='node.exe' OR Name='bun.exe'\" | ForEach-Object { @{pid=$_.ProcessId; name=$_.Name; command=$_.CommandLine} })"
        ]), 30)?;
        anyhow::ensure!(
            output.status.success(),
            "Could not check running Claude Code sessions; switching was cancelled"
        );
        let processes: Vec<Value> = serde_json::from_slice(&output.stdout)
            .context("Could not parse the Claude process list")?;
        processes
            .iter()
            .filter(|v| {
                is_claude_process(
                    v["name"].as_str().unwrap_or(""),
                    v["command"].as_str().unwrap_or(""),
                )
            })
            .map(|row| row["pid"].as_u64().and_then(|v| u32::try_from(v).ok()).context("Missing Claude process ID"))
            .collect::<Result<Vec<_>>>()?
    };
    #[cfg(unix)]
    let pids = {
        let uid = run_command(Command::new("/usr/bin/id").arg("-u"), 5)?;
        anyhow::ensure!(uid.status.success(), "Could not identify the current user");
        let output = run_command(
            Command::new("/bin/ps").args([
                "-ww",
                "-u",
                String::from_utf8_lossy(&uid.stdout).trim(),
                "-o",
                "pid=,comm=",
            ]),
            10,
        )?;
        anyhow::ensure!(
            output.status.success(),
            "Could not check running Claude Code sessions; switching was cancelled"
        );
        let commands = run_command(
            Command::new("/bin/ps").args([
                "-ww",
                "-u",
                String::from_utf8_lossy(&uid.stdout).trim(),
                "-o",
                "pid=,args=",
            ]),
            10,
        )?;
        anyhow::ensure!(
            commands.status.success(),
            "Could not inspect Claude command lines; switching was cancelled"
        );
        let arguments = ps_entries(&String::from_utf8_lossy(&commands.stdout));
        ps_entries(&String::from_utf8_lossy(&output.stdout))
            .iter()
            .filter(|(pid, name)| {
                is_claude_process(name, arguments.get(pid).map(String::as_str).unwrap_or(""))
            })
            .map(|(pid, _)| *pid).collect()
    };
    Ok(pids)
}

fn ensure_stopped() -> Result<()> {
    let count = running_count()?;
    anyhow::ensure!(count == 0, "Quit all Claude Code sessions and Claude windows before capturing or switching ({count} processes found). Restart Claude Code after switching.");
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn login(user: &str, token: &str) -> Login {
        Login {
            oauth: json!({"accessToken":token,"refreshToken":"test-refresh","expiresAt":4102444800000i64,"subscriptionType":"max"}),
            account: json!({"accountUuid":user,"organizationUuid":"org","emailAddress":format!("{user}@example.com")}),
        }
    }

    fn fixture() -> (tempfile::TempDir, ClaudePaths, Store) {
        let dir = tempfile::tempdir().unwrap();
        let config = dir.path().join("config");
        let paths = ClaudePaths::resolve(
            dir.path(),
            Some(config.to_str().unwrap()),
            &dir.path().join("switcher"),
        )
        .unwrap();
        let accounts = ["a", "b"]
            .map(|id| Account {
                id: id.into(),
                name: id.into(),
                login: login(id, id),
                created_at: "now".into(),
                last_used_at: None,
            })
            .to_vec();
        let store = Store {
            selected: Some("a".into()),
            accounts,
        };
        write_json(&paths.config.join(".credentials.json"), &json!({"claudeAiOauth":store.accounts[0].login.oauth,"mcpOAuth":{"keep":"private mcp token"}})).unwrap();
        write_json(&paths.metadata, &json!({"oauthAccount":store.accounts[0].login.account,"projects":{"keep":true},"theme":"dark"})).unwrap();
        save_store(&paths, &store).unwrap();
        (dir, paths, store)
    }

    #[test]
    fn claude_busy_store_times_out_without_holding_credentials() {
        let (_dir, paths, _) = fixture();
        let _writer = lock_file(&paths.data.join("operation.lock")).unwrap();
        let error = paths.lock_with_timeout(Duration::from_millis(30)).unwrap_err();
        assert!(error.to_string().contains("Claude account data is still busy"));
        assert!(lock_file(&paths.config.join(".account-switcher.lock")).is_ok());
    }

    #[test]
    fn claude_state_waits_for_a_concurrent_refresh_or_usage_write() {
        let (_dir, paths, _) = fixture();
        for path in [paths.config.join(".account-switcher.lock"), paths.data.join("operation.lock")] {
            let guard = lock_file(&path).unwrap();
            let release = std::thread::spawn(move || {
                std::thread::sleep(Duration::from_millis(60));
                drop(guard);
            });
            let view = state_at(&paths).unwrap();
            release.join().unwrap();
            assert_eq!(view.current_email.as_deref(), Some("a@example.com"));
        }
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn warm_saved_claude_login_preserves_live_login_and_saves_rotated_token() {
        use std::os::unix::fs::PermissionsExt;
        let (dir, paths, original) = fixture();
        let stub = dir.path().join("claude");
        fs::write(&stub, r#"#!/bin/sh
set -eu
case " $* " in *" --model haiku "*) ;; *) exit 2 ;; esac
cd "$CLAUDE_CONFIG_DIR"
test "$PWD" = "$CLAUDE_SECURESTORAGE_CONFIG_DIR"
sed -i 's/"accessToken":[ ]*"b"/"accessToken":"renewed"/' .credentials.json
"#).unwrap();
        fs::set_permissions(&stub, fs::Permissions::from_mode(0o700)).unwrap();
        warm_account_at(paths.clone(), "b", &stub).unwrap();
        assert!(read_login(&paths).unwrap().1 == original.accounts[0].login);
        let saved = load_store(&paths).unwrap();
        assert_eq!(saved.selected, original.selected);
        assert_eq!(saved.accounts[1].login.oauth["accessToken"], "renewed");
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn macos_add_always_runs_claude_in_a_separate_profile() {
        use std::os::unix::fs::PermissionsExt;

        // Run the actual Terminal helper in a child with a disposable HOME,
        // custom config and fake CLI, without changing the test runner's env.
        if let Some(home) = std::env::var_os("SWITCHER_TEST_CLAUDE_HOME") {
            let home = PathBuf::from(home);
            let paths = ClaudePaths::current().unwrap();
            assert_eq!(paths.config, home.join("live"));
            assert!(paths.data.starts_with(&home));
            let live = login("a", "original");
            put_credentials(&paths, &CredentialBackend::File, &json!({"claudeAiOauth":live.oauth})).unwrap();
            write_json(&paths.metadata, &json!({"oauthAccount":live.account})).unwrap();
            let receipt = home.join("receipt.json");
            let add = || super::super::provider_login::run_in_terminal("claude".as_ref(), &receipt);

            fs::write(home.join("cancel"), "").unwrap();
            assert!(add().is_err());
            assert!(read_login(&paths).unwrap().1 == live);
            assert!(load_store(&paths).unwrap().accounts.is_empty());
            fs::remove_file(home.join("cancel")).unwrap();
            assert!(refresh_state(false).unwrap().usage.is_none());
            assert!(!home.join("queries").exists());
            super::super::claude_usage::set_enabled(true).unwrap();
            add().unwrap();
            assert!(read_login(&paths).unwrap().1 == live);
            let store = load_store(&paths).unwrap();
            assert_eq!(store.accounts.len(), 2);
            assert_eq!(store.selected.as_ref(), Some(&store.accounts[0].id));
            assert!(store.accounts[0].login == live);
            assert_eq!(store.accounts[1].login.identity().as_deref(), Some("b:org"));
            let view = refresh_state(false).unwrap();
            let percent = |usage: &Option<super::super::claude_usage::ClaudeUsage>| {
                usage.as_ref().unwrap().five_hour.as_ref().unwrap().used_percent
            };
            assert_eq!(percent(&view.usage), 20.);
            assert_eq!(percent(&view.accounts[0].usage), 20.);
            assert_eq!(percent(&view.accounts[1].usage), 65.);
            assert_eq!(percent(&refresh_state(false).unwrap().usage), 20.);
            assert_eq!(fs::read_to_string(home.join("queries")).unwrap(), "b\na\n");
            return;
        }
        let home = tempfile::tempdir().unwrap();
        let cli = home.path().join("claude");
        fs::write(&cli, r#"#!/bin/sh
set -eu
if [ "$1" = "--safe-mode" ]; then
    read -r init; read -r quota
    case "$init" in *initialize*) ;; *) exit 1 ;; esac
    case "$quota" in *get_usage*) ;; *) exit 1 ;; esac
    if [ "$CLAUDE_CONFIG_DIR" = "$HOME/live" ]; then
        user=a; used=20
    else
        test "$CLAUDE_CONFIG_DIR" = "$CLAUDE_SECURESTORAGE_CONFIG_DIR"
        user=b; used=65
    fi
    echo "$user" >> "$HOME/queries"
    printf '{"type":"control_response","response":{"request_id":"account","subtype":"success","response":{"account":{"email":"%s@example.com","apiProvider":"firstParty"}}}}\n' "$user"
    printf '{"type":"control_response","response":{"request_id":"quota","subtype":"success","response":{"rate_limits_available":true,"rate_limits":{"five_hour":{"utilization":%s,"resets_at":"2099-01-01T00:00:00Z"}}}}}\n' "$used"
    exit 0
fi
test "$*" = "auth login --claudeai"
test "$CLAUDE_CONFIG_DIR" != "$HOME/live"
test "$CLAUDE_CONFIG_DIR" = "$CLAUDE_SECURESTORAGE_CONFIG_DIR"
test "$PWD" = "$CLAUDE_CONFIG_DIR"
test ! -e "$HOME/cancel"
echo '{"oauthAccount":{"accountUuid":"b","organizationUuid":"org","emailAddress":"b@example.com"}}' > .claude.json
echo '{"claudeAiOauth":{"accessToken":"synthetic"}}' > .credentials.json
"#).unwrap();
        fs::set_permissions(&cli, fs::Permissions::from_mode(0o700)).unwrap();
        let result = Command::new(std::env::current_exe().unwrap())
            .args(["--exact", std::thread::current().name().unwrap()])
            .env_clear()
            .env("SWITCHER_TEST_CLAUDE_HOME", home.path())
            .env("HOME", home.path()).env("PATH", home.path())
            .env("CLAUDE_CONFIG_DIR", home.path().join("live"))
            .status().unwrap();
        assert!(result.success());
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn macos_can_add_and_activate_the_login_named_by_signed_out_metadata() {
        let (_dir, paths, _) = fixture();
        write_json(&paths.config.join(".credentials.json"), &json!({})).unwrap();
        let renewed = login("a", "renewed");
        save_additional_login(&paths, renewed.clone()).unwrap();
        assert!(!state_at(&paths).unwrap().has_subscription_login);
        let mut store = load_store(&paths).unwrap();
        switch_with(&paths, &mut store, "a", None, save_store).unwrap();
        assert!(read_login(&paths).unwrap().1 == renewed);
    }

    #[test]
    fn adding_another_login_preserves_the_live_login_and_selection() {
        let (_dir, paths, _) = fixture();
        let original = read_login(&paths).unwrap().1;
        save_additional_login(&paths, login("c", "new")).unwrap();
        save_additional_login(&paths, login("c", "renewed")).unwrap();
        assert!(save_additional_login(&paths, original.clone()).is_err());
        assert!(read_login(&paths).unwrap().1 == original);
        let store = load_store(&paths).unwrap();
        assert_eq!(store.selected.as_deref(), Some("a"));
        assert_eq!(store.accounts.len(), 3);
        assert!(store.accounts[2].login == login("c", "renewed"));
    }

    #[test]
    fn adding_first_saved_account_also_captures_the_existing_cli_login() {
        let (_dir, paths, _) = fixture();
        save_store(&paths, &Store::default()).unwrap();
        save_additional_login(&paths, login("c", "new")).unwrap();
        let store = load_store(&paths).unwrap();
        assert_eq!(store.accounts.len(), 2);
        let selected = store.accounts.iter().find(|a| Some(&a.id) == store.selected.as_ref()).unwrap();
        assert!(selected.login == read_login(&paths).unwrap().1);
    }

    #[test]
    fn claude_paths_separate_default_and_explicit_configuration() {
        let dir = tempfile::tempdir().unwrap();
        let default = ClaudePaths::resolve(dir.path(), None, dir.path()).unwrap();
        assert_eq!(default.metadata, dir.path().join(".claude.json"));
        assert_eq!(default.keychain_service, "Claude Code-credentials");
        let custom = ClaudePaths::resolve(
            dir.path(),
            Some(default.config.to_str().unwrap()),
            dir.path(),
        )
        .unwrap();
        assert_eq!(custom.metadata, default.config.join(".claude.json"));
        assert_ne!(custom.keychain_service, default.keychain_service);
        assert_ne!(custom.data, default.data);
        assert!(ClaudePaths::resolve(dir.path(), Some("relative"), dir.path()).is_err());
    }

    #[test]
    fn claude_switch_preserves_mcp_preferences_and_refreshed_login() {
        let (_dir, paths, mut store) = fixture();
        let refreshed = login("a", "fresh-token");
        replace_oauth(
            &paths,
            &CredentialBackend::File,
            &store.accounts[0].login.oauth,
            &refreshed.oauth,
        )
        .unwrap();
        switch_with(&paths, &mut store, "b", None, save_store).unwrap();
        assert!(read_login(&paths).unwrap().1 == login("b", "b"));
        let persisted = load_store(&paths).unwrap();
        assert_eq!(persisted.selected.as_deref(), Some("b"));
        assert!(persisted.accounts[0].login == refreshed);
        assert_eq!(
            read_json(&paths.config.join(".credentials.json")).unwrap()["mcpOAuth"]["keep"],
            "private mcp token"
        );
        assert_eq!(
            read_json(&paths.metadata).unwrap()["projects"]["keep"],
            true
        );
        assert_eq!(read_json(&paths.metadata).unwrap()["theme"], "dark");
        assert!(!paths.data.join("pending-switch.json").exists());
    }

    #[test]
    fn automatic_claude_switch_selects_fresh_headroom_without_changing_accounts() {
        let (_dir, paths, _) = fixture();
        let now = Utc::now().timestamp();
        let write_usage = |id, observed, used| {
            let file = paths.data.join("usage").join(format!("{}.json", hash(id)));
            write_json(&file, &json!({"identity": id, "usage": {
                "observed_at": observed, "stale": false,
                "five_hour": {"used_percent": used, "resets_at": now + 900},
                "seven_day": {"used_percent": 10, "resets_at": now + 900}
            }})).unwrap();
        };
        write_usage("b:org", now, 20);
        let source_file = paths.data.join("usage").join(format!("{}.json", hash("a:org")));
        for (used, alt_time, warn) in [(89, now, false), (90, now - 301, false), (90, now, true)] {
            write_usage("a:org", now, used);
            write_usage("b:org", alt_time, 20);
            let mut record = read_json(&source_file).unwrap();
            record["usage"]["reporter"] = json!(hash("session"));
            write_json(&source_file, &record).unwrap();
            assert_eq!(matches!(select_auto_switch(&paths).unwrap(), AutoSwitchPlan::Warning { window: "5h", .. }), warn);
        }
        write_usage("a:org", now, 100);
        write_usage("b:org", now - 301, 20);
        assert!(matches!(select_auto_switch(&paths).unwrap(), AutoSwitchPlan::Waiting(_)));
        write_usage("b:org", now, 20);
        assert!(matches!(select_auto_switch(&paths).unwrap(), AutoSwitchPlan::Ready { source, target, .. } if source == "a" && target == "b"));
        assert_eq!(load_store(&paths).unwrap().selected.as_deref(), Some("a"));
    }

    #[test]
    fn agent_switch_checks_active_login_recent_quota_and_permission_again() {
        let (_dir, paths, mut store) = fixture();
        assert!(agent_switch_at(&paths, &mut store, "b", "a", || Ok(())).is_err());
        let now = Utc::now().timestamp();
        let usage = paths.data.join("usage").join(format!("{}.json", hash("b:org")));
        write_json(&usage, &json!({"identity":"b:org","usage": {
            "observed_at":now,"stale":false,
            "five_hour":{"used_percent":40,"resets_at":now+900},
            "seven_day":{"used_percent":30,"resets_at":now+900}
        }})).unwrap();
        assert!(agent_switch_at(&paths, &mut store, "b", "other", || Ok(())).is_err());
        assert!(agent_switch_at(&paths, &mut store, "b", "a", || anyhow::bail!("revoked")).is_err());
        assert_eq!(load_store(&paths).unwrap().selected.as_deref(), Some("a"));
        agent_switch_at(&paths, &mut store, "b", "a", || Ok(())).unwrap();
        assert_eq!(load_store(&paths).unwrap().selected.as_deref(), Some("b"));
    }

    #[test]
    fn claude_commit_failure_restores_previous_login() {
        let (_dir, paths, mut store) = fixture();
        let result = switch_with(&paths, &mut store, "b", None, |_, _| {
            anyhow::bail!("simulated full disk")
        });
        assert!(result
            .unwrap_err()
            .to_string()
            .contains("previous login was restored"));
        assert!(read_login(&paths).unwrap().1 == login("a", "a"));
        assert_eq!(load_store(&paths).unwrap().selected.as_deref(), Some("a"));
        assert!(!paths.data.join("pending-switch.json").exists());
    }

    #[test]
    fn claude_partial_switch_recovers_without_losing_new_preferences() {
        let (_dir, paths, store) = fixture();
        let pending = PendingSwitch {
            target_id: "b".into(),
            backend: CredentialBackend::File,
            before: login("a", "a"),
            after: login("b", "b"),
        };
        write_json(&paths.data.join("pending-switch.json"), &pending).unwrap();
        replace_oauth(
            &paths,
            &pending.backend,
            &pending.before.oauth,
            &pending.after.oauth,
        )
        .unwrap();
        let mut metadata = read_json(&paths.metadata).unwrap();
        metadata["theme"] = "light".into();
        write_json(&paths.metadata, &metadata).unwrap();
        recover(&paths, &store).unwrap();
        assert!(read_login(&paths).unwrap().1 == pending.before);
        assert_eq!(read_json(&paths.metadata).unwrap()["theme"], "light");
    }

    #[test]
    fn claude_recovery_preserves_a_new_external_login() {
        let (_dir, paths, store) = fixture();
        let pending = PendingSwitch {
            target_id: "b".into(),
            backend: CredentialBackend::File,
            before: login("a", "a"),
            after: login("b", "b"),
        };
        write_json(&paths.data.join("pending-switch.json"), &pending).unwrap();
        let external = login("c", "external");
        replace_oauth(
            &paths,
            &pending.backend,
            &pending.before.oauth,
            &external.oauth,
        )
        .unwrap();
        replace_account(&paths, &pending.before.account, &external.account).unwrap();
        assert!(recover(&paths, &store).is_err());
        assert!(read_login(&paths).unwrap().1 == external);
        assert!(paths.data.join("pending-switch.json").exists());
    }

    #[test]
    fn claude_switch_saves_an_uncaptured_login_before_replacing_it() {
        let (_dir, paths, mut store) = fixture();
        store.accounts.remove(0);
        switch_with(&paths, &mut store, "b", None, save_store).unwrap();
        let saved = load_store(&paths).unwrap();
        assert!(saved.accounts.iter().any(|a| a.login == login("a", "a")));
        assert!(read_login(&paths).unwrap().1 == login("b", "b"));
    }

    #[test]
    fn stale_claude_metadata_does_not_hide_or_disable_saved_logins() {
        let (_dir, paths, _) = fixture();
        write_json(&paths.config.join(".credentials.json"), &json!({})).unwrap();
        let state = state_at(&paths).unwrap();
        assert!(!state.has_subscription_login);
        assert!(state.current_email.is_none());
        assert_eq!(state.accounts.len(), 2);
        assert!(state.accounts.iter().all(|a| !a.matches_login && !a.needs_login));
    }

    #[test]
    fn claude_switch_accepts_signed_out_but_preserves_incomplete_logins() {
        let (_dir, paths, mut store) = fixture();
        write_json(&paths.metadata, &json!({})).unwrap();
        assert!(switch_with(&paths, &mut store, "b", None, save_store).is_err());
        assert!(read_login(&paths).unwrap().1.oauth == login("a", "a").oauth);
        write_json(&paths.config.join(".credentials.json"), &json!({})).unwrap();
        switch_with(&paths, &mut store, "b", None, save_store).unwrap();
        assert!(read_login(&paths).unwrap().1 == login("b", "b"));
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn macos_switch_from_empty_oauth_preserves_snapshots_and_can_roll_back() {
        let (_dir, paths, mut store) = fixture();
        let file = paths.config.join(".credentials.json");
        let placeholder = json!({
            "claudeAiOauth": {
                "accessToken": "", "refreshToken": "", "expiresAt": 0,
                "scopes": [], "subscriptionType": null, "rateLimitTier": null
            },
            "mcpOAuth": {"keep": true}
        });
        write_json(&file, &placeholder).unwrap();
        let before = read_login(&paths).unwrap().1;
        assert!(before.validate().is_err());
        assert_eq!(before.validate_for_switch().unwrap(), None);
        assert!(switch_with(&paths, &mut store, "b", None, |_, _| {
            anyhow::bail!("simulated commit failure")
        }).is_err());
        assert_eq!(read_json(&file).unwrap(), placeholder);
        assert!(read_login(&paths).unwrap().1 == before);

        let mut store = load_store(&paths).unwrap();
        switch_with(&paths, &mut store, "b", None, save_store).unwrap();
        let saved = load_store(&paths).unwrap();
        assert!(saved.accounts[0].login == login("a", "a"));
        assert_eq!(saved.selected.as_deref(), Some("b"));
        assert!(read_login(&paths).unwrap().1 == login("b", "b"));
        assert_eq!(read_json(&file).unwrap()["mcpOAuth"], placeholder["mcpOAuth"]);
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn macos_switch_refuses_to_replace_partial_or_unknown_credentials() {
        let (_dir, paths, mut store) = fixture();
        let file = paths.config.join(".credentials.json");
        for oauth in [
            json!({"accessToken": "", "refreshToken": "preserve"}),
            json!({"accessToken": null, "refreshToken": {"unknown": true}}),
            json!({"otherCredential": "preserve"}),
        ] {
            let original = json!({"claudeAiOauth": oauth});
            write_json(&file, &original).unwrap();
            assert!(switch_with(&paths, &mut store, "b", None, save_store).is_err());
            assert_eq!(read_json(&file).unwrap(), original);
            assert!(!paths.data.join("pending-switch.json").exists());
        }
    }

    #[test]
    fn claude_login_expiry_allows_the_cli_to_refresh() {
        let mut value = login("a", "a");
        value.oauth["expiresAt"] = 1.into();
        assert!(!needs_login(&value, 100));
        value.oauth["refreshTokenExpiresAt"] = 2.into();
        assert!(needs_login(&value, 100));
    }

    #[test]
    fn claude_process_guard_recognizes_native_and_npm_installations() {
        let parsed = ps_entries(
            " 42 /Users/Test User/.local/share/claude/versions/2.1.207\n43 /usr/bin/node",
        );
        assert!(is_claude_process(&parsed[&42], ""));
        assert!(is_claude_process("claude.exe", ""));
        assert!(is_claude_process("/usr/local/bin/claude", ""));
        assert!(is_claude_process(
            "node.exe",
            r"node C:\Users\test\node_modules\@anthropic-ai\claude-code\cli.js"
        ));
        assert!(is_claude_process(
            "2.1.207",
            "/home/test/.local/share/claude/versions/2.1.207"
        ));
        assert!(!is_claude_process("node", "node other-cli.js claude"));
        assert!(!is_claude_process(
            "code",
            "code /project/claude-code/README.md"
        ));
    }
}
