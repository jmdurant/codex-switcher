//! Tauri commands for Antigravity desktop account snapshots.

use crate::auth::{
    capture_antigravity_account, check_antigravity_processes as check_processes,
    delete_antigravity_account as delete_snapshot, get_live_antigravity_usage,
    kill_antigravity_processes as kill_processes, list_antigravity_accounts as list_snapshots,
    switch_antigravity_account as switch_snapshot, AntigravityAccountInfo, AntigravityProcessInfo,
    AntigravityUsageInfo, KillAntigravityProcessesResult,
};

#[tauri::command]
pub async fn warm_provider_account(
    provider: crate::auth::provider_login::ProviderLogin,
    account_id: String,
) -> Result<(), String> {
    use crate::auth::provider_login::ProviderLogin;
    tokio::task::spawn_blocking(move || match provider {
        ProviderLogin::Claude => crate::auth::claude::warm_account(&account_id),
        ProviderLogin::Agy => crate::auth::antigravity::warm_agy_account(&account_id),
    }).await.map_err(|error| error.to_string())?.map_err(|error| format!("{error:#}"))
}

#[tauri::command]
pub async fn add_provider_account(
    app: tauri::AppHandle,
    provider: crate::auth::provider_login::ProviderLogin,
) -> Result<(), String> {
    let result = tokio::task::spawn_blocking(move || crate::auth::provider_login::open(provider))
        .await
        .map_err(|error| error.to_string())?
        .map_err(|error| format!("{error:#}"));
    match provider {
        crate::auth::provider_login::ProviderLogin::Claude => {
            crate::tray::refresh_claude_usage(app)
        }
        crate::auth::provider_login::ProviderLogin::Agy => crate::tray::refresh_agy_usage(app),
    }
    result
}

#[tauri::command]
pub async fn get_agy_usage() -> Result<crate::auth::antigravity_cli::AgyUsageInfo, String> {
    tokio::task::spawn_blocking(crate::auth::get_live_agy_usage)
        .await
        .map_err(|error| error.to_string())?
        .map_err(|error| format!("{error:#}"))
}

#[tauri::command]
pub async fn get_saved_agy_quota(account_id: String) -> Result<Option<crate::auth::antigravity::SavedAgyQuota>, String> {
    tokio::task::spawn_blocking(move || crate::auth::antigravity::saved_agy_quota(&account_id))
        .await.map_err(|error| error.to_string())?.map_err(|error| format!("{error:#}"))
}

#[tauri::command]
pub async fn auto_switch_agy_account(
    app: tauri::AppHandle,
) -> Result<crate::auth::ProviderSwitchOutcome, String> {
    let _sequence = super::account::SWITCH_SEQUENCE_LOCK.lock().await;
    let outcome = tokio::task::spawn_blocking(crate::auth::auto_switch_agy)
        .await
        .map_err(|e| e.to_string())?
        .map_err(|e| format!("{e:#}"))?;
    if matches!(outcome, crate::auth::ProviderSwitchOutcome::Switched(_)) {
        crate::tray::refresh_agy_usage(app);
    }
    Ok(outcome)
}

#[tauri::command]
pub async fn list_antigravity_accounts() -> Result<Vec<AntigravityAccountInfo>, String> {
    list_snapshots().map_err(|error| error.to_string())
}

#[tauri::command]
pub async fn capture_current_antigravity_account(
    _app: tauri::AppHandle,
    name: String,
    agy: Option<bool>,
) -> Result<AntigravityAccountInfo, String> {
    let account = tokio::task::spawn_blocking(move || {
        if agy.unwrap_or(false) {
            return crate::auth::capture_agy_account(name);
        }
        capture_antigravity_account(name)
    })
    .await
    .map_err(|error| error.to_string())?
    .map_err(|error| format!("{error:#}"))?;
    if account.agy_cli {
        crate::tray::refresh_agy_usage(_app);
    }
    Ok(account)
}

#[tauri::command]
pub async fn switch_antigravity_account(
    _app: tauri::AppHandle,
    account_id: String,
    force: Option<bool>,
) -> Result<(), String> {
    let _sequence = super::account::SWITCH_SEQUENCE_LOCK.lock().await;
    let _switched_agy =
        tokio::task::spawn_blocking(move || switch_snapshot(&account_id, force.unwrap_or(false)))
            .await
            .map_err(|error| error.to_string())?
            .map_err(|error| format!("{error:#}"))?;
    if _switched_agy {
        crate::tray::refresh_agy_usage(_app);
    }
    Ok(())
}

#[tauri::command]
pub async fn delete_antigravity_account(
    _app: tauri::AppHandle,
    account_id: String,
) -> Result<(), String> {
    let agy_account = list_snapshots().is_ok_and(|accounts| {
        accounts
            .iter()
            .any(|account| account.id == account_id && account.agy_cli)
    });
    delete_snapshot(&account_id).map_err(|error| error.to_string())?;
    if agy_account {
        crate::tray::refresh_agy_usage(_app);
    }
    Ok(())
}

#[tauri::command]
pub async fn get_antigravity_usage() -> Result<AntigravityUsageInfo, String> {
    get_live_antigravity_usage()
        .await
        .map_err(|error| error.to_string())
}

#[tauri::command]
pub async fn check_antigravity_processes() -> Result<AntigravityProcessInfo, String> {
    tokio::task::spawn_blocking(check_processes)
        .await
        .map_err(|error| error.to_string())?
        .map_err(|error| format!("{error:#}"))
}

#[tauri::command]
pub async fn kill_antigravity_processes() -> Result<KillAntigravityProcessesResult, String> {
    tokio::task::spawn_blocking(kill_processes)
        .await
        .map_err(|error| error.to_string())?
        .map_err(|error| format!("{error:#}"))
}
