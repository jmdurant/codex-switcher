use std::collections::HashMap;
use std::sync::{
    atomic::{AtomicU64, Ordering},
    LazyLock, Mutex,
};
use std::time::Duration;

use tauri::{
    menu::{CheckMenuItemBuilder, Menu, MenuItemBuilder, PredefinedMenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    AppHandle, Emitter, Manager, PhysicalPosition, Runtime, WebviewUrl, WebviewWindowBuilder,
    WindowEvent,
};

use crate::{
    api::usage::get_account_usage,
    auth::{
        get_active_account, get_accounts_file, load_accounts, load_app_settings,
    },
    commands::{
        is_codex_running_switch_block, restore_main_window, switch_account_by_id,
        window::TRAY_WINDOW,
    },
    types::{AccountsStore, TrayDisplayMode, UsageInfo},
};

#[cfg(not(target_os = "linux"))]
use crate::auth::{get_live_antigravity_usage, AntigravityUsageInfo};
use crate::auth::antigravity_cli::{AgyQuotaGroup, AgyUsageInfo};

#[derive(Clone)]
struct TrayReading {
    usage: UsageInfo,
    checked_at: chrono::DateTime<chrono::Local>,
}

impl TrayReading {
    fn update(&mut self, mut latest: UsageInfo) {
        if latest.error.is_some() {
            latest.primary_used_percent = self.usage.primary_used_percent;
            latest.primary_window_minutes = self.usage.primary_window_minutes;
            latest.secondary_used_percent = self.usage.secondary_used_percent;
            latest.secondary_window_minutes = self.usage.secondary_window_minutes;
        } else {
            self.checked_at = chrono::Local::now();
        }
        self.usage = latest;
    }
}

static TRAY_USAGE: LazyLock<Mutex<HashMap<String, TrayReading>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));
static TRAY_SWITCH_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
static TRAY_SWITCH_SEQUENCE: AtomicU64 = AtomicU64::new(0);
#[cfg(not(target_os = "linux"))]
static ANTIGRAVITY_USAGE: LazyLock<Mutex<Option<AntigravityUsageInfo>>> =
    LazyLock::new(|| Mutex::new(None));
static AGY_USAGE: Mutex<AgyTrayUsage> = Mutex::new(AgyTrayUsage {
    generation: 0,
    report: None,
    accounts: Vec::new(),
});

struct AgyTrayUsage {
    generation: u64,
    report: Option<Result<AgyUsageInfo, ()>>,
    accounts: Vec<(crate::auth::AntigravityAccountInfo, Option<AgyUsageInfo>)>,
}
static CLAUDE_USAGE: LazyLock<Mutex<Option<crate::auth::claude::ClaudeState>>> =
    LazyLock::new(|| Mutex::new(None));

const TRAY_ID: &str = "codex-switcher-tray";
const TRAY_ICON: tauri::image::Image<'static> = tauri::include_image!("./icons/tray.png");
const TRAY_REFRESH_EVENT: &str = "tray-refresh";
const ACCOUNTS_CHANGED_EVENT: &str = "accounts-changed";
const SWITCH_ACCOUNT_BLOCKED_EVENT: &str = "switch-account-blocked";
const ACCOUNT_ITEM_PREFIX: &str = "account:";
const ANTIGRAVITY_MENU_PREFIX: &str = "antigravity:";
const PROVIDER_TRAY_EVENT: &str = "provider-tray-action";
const OPEN_ITEM_ID: &str = "open";
const OPEN_CODEX_ITEM_ID: &str = "open-codex";
const QUIT_ITEM_ID: &str = "quit";
const TRAY_WIDTH: f64 = 300.0;
const TRAY_HEIGHT: f64 = 420.0;

#[derive(Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct SwitchAccountBlockedPayload {
    account_id: String,
    error: String,
}

pub fn setup(app: &AppHandle) -> tauri::Result<()> {
    #[cfg(not(target_os = "linux"))]
    create_tray_window(app)?;

    let menu = build_menu(app, &load_accounts().unwrap_or_default())?;

    #[cfg(target_os = "linux")]
    let icon = app
        .default_window_icon()
        .cloned()
        .expect("application icon should be configured");

    #[cfg(not(target_os = "linux"))]
    let icon = TRAY_ICON;

    let builder = TrayIconBuilder::with_id(TRAY_ID)
        .icon(icon)
        .tooltip("AI Account Switcher")
        .menu(&menu)
        .on_menu_event(handle_menu_event);

    #[cfg(target_os = "macos")]
    let builder = builder.icon_as_template(true);

    #[cfg(not(target_os = "linux"))]
    let builder = builder
        .on_tray_icon_event(handle_tray_icon_event)
        .show_menu_on_left_click(false);

    builder.build(app)?;
    refresh_menu(app);

    watch_accounts_file(app.clone());
    poll_active_account_usage(app.clone());
    poll_agy_usage(app.clone());
    #[cfg(not(target_os = "linux"))]
    poll_antigravity_usage(app.clone());
    poll_claude_usage(app.clone());
    Ok(())
}

pub fn refresh<R: Runtime>(app: &AppHandle<R>) {
    refresh_menu(app);
}

/// Store usage reported by the main app and refresh the native menu labels.
pub fn ingest_usage<R: Runtime>(app: &AppHandle<R>, usages: Vec<UsageInfo>) {
    let Ok(mut cache) = TRAY_USAGE.lock() else { return };
    let mut changed = false;
    for usage in usages {
        changed |= cache.get(&usage.account_id).is_none_or(|prev| {
            if usage.error.is_some() {
                return prev.usage.error.is_none();
            }
            prev.usage.error.is_some()
                || prev.usage.primary_used_percent != usage.primary_used_percent
                || prev.usage.primary_window_minutes != usage.primary_window_minutes
                || prev.usage.secondary_used_percent != usage.secondary_used_percent
                || prev.usage.secondary_window_minutes != usage.secondary_window_minutes
        });
        match cache.entry(usage.account_id.clone()) {
            std::collections::hash_map::Entry::Occupied(mut entry) => entry.get_mut().update(usage),
            std::collections::hash_map::Entry::Vacant(entry) => {
                entry.insert(TrayReading { usage, checked_at: chrono::Local::now() });
            }
        }
    }
    drop(cache);
    if changed {
        refresh_menu(app);
    }
}

// ============================================================================
// React popup window (used on macOS/Windows via tray click events)
// ============================================================================

#[cfg_attr(target_os = "linux", allow(dead_code))]
fn create_tray_window<R: Runtime>(app: &AppHandle<R>) -> tauri::Result<()> {
    if app.get_webview_window(TRAY_WINDOW).is_some() {
        return Ok(());
    }

    let window = WebviewWindowBuilder::new(app, TRAY_WINDOW, WebviewUrl::App("tray.html".into()))
        .title("AI Account Switcher")
        .inner_size(TRAY_WIDTH, TRAY_HEIGHT)
        .resizable(false)
        .decorations(false)
        .transparent(true)
        .always_on_top(true)
        .skip_taskbar(true)
        .visible(false)
        .build()?;

    // Hide the popup as soon as it loses focus so it behaves like a native menu.
    let app_handle = app.clone();
    window.on_window_event(move |event| {
        if let WindowEvent::Focused(false) = event {
            if let Some(window) = app_handle.get_webview_window(TRAY_WINDOW) {
                let _ = window.hide();
            }
        }
    });

    Ok(())
}

#[cfg_attr(target_os = "linux", allow(dead_code))]
fn handle_tray_icon_event<R: Runtime>(tray: &tauri::tray::TrayIcon<R>, event: TrayIconEvent) {
    if let TrayIconEvent::Click {
        button: MouseButton::Left,
        button_state: MouseButtonState::Up,
        position,
        ..
    } = event
    {
        toggle_tray_window(tray.app_handle(), position);
    }
}

#[cfg_attr(target_os = "linux", allow(dead_code))]
fn toggle_tray_window<R: Runtime>(app: &AppHandle<R>, cursor: PhysicalPosition<f64>) {
    let Some(window) = app.get_webview_window(TRAY_WINDOW) else {
        return;
    };

    if window.is_visible().unwrap_or(false) {
        let _ = window.hide();
        return;
    }

    position_near_cursor(&window, cursor);
    let _ = window.show();
    let _ = window.set_focus();
    let _ = app.emit_to(TRAY_WINDOW, TRAY_REFRESH_EVENT, ());
}

#[cfg_attr(target_os = "linux", allow(dead_code))]
fn position_near_cursor<R: Runtime>(
    window: &tauri::WebviewWindow<R>,
    cursor: PhysicalPosition<f64>,
) {
    let monitor = window.monitor_from_point(cursor.x, cursor.y).ok().flatten();
    let scale = monitor.as_ref().map(|m| m.scale_factor()).unwrap_or(1.0);
    let size = window.outer_size().ok();
    let width = size.map(|s| s.width as f64).unwrap_or(TRAY_WIDTH * scale);
    let height = size.map(|s| s.height as f64).unwrap_or(TRAY_HEIGHT * scale);
    let bounds = monitor.as_ref().map(|monitor| {
        let area = monitor.work_area();
        (
            area.position.x as f64,
            area.position.y as f64,
            area.size.width as f64,
            area.size.height as f64,
        )
    });
    let (x, y) = tray_popup_position(
        (cursor.x, cursor.y),
        (width, height),
        bounds,
        cfg!(target_os = "macos"),
        4.0 * scale,
    );

    let _ = window.set_position(PhysicalPosition::new(x, y));
}

fn tray_popup_position(
    cursor: (f64, f64),
    size: (f64, f64),
    bounds: Option<(f64, f64, f64, f64)>,
    below: bool,
    gap: f64,
) -> (f64, f64) {
    let x = cursor.0 - size.0 / 2.0;
    let y = if below {
        cursor.1 + gap
    } else {
        cursor.1 - size.1 - gap
    };
    match bounds {
        Some((left, top, width, height)) => (
            x.clamp(left, (left + width - size.0).max(left)),
            y.clamp(top, (top + height - size.1).max(top)),
        ),
        None => (x, y),
    }
}

// ============================================================================
// Native menu (the only tray interaction on Linux; right-click on macOS/Windows)
// ============================================================================

fn build_menu<R: Runtime>(app: &AppHandle<R>, store: &AccountsStore) -> tauri::Result<Menu<R>> {
    if let Ok(mut cache) = TRAY_USAGE.lock() {
        let ids: std::collections::HashSet<_> = store.accounts.iter().map(|a| a.id.as_str()).collect();
        cache.retain(|id, _| ids.contains(id.as_str()));
    }
    let menu = Menu::new(app)?;

    menu.append(&MenuItemBuilder::with_id(OPEN_ITEM_ID, "Open AI Account Switcher").build(app)?)?;
    menu.append(&MenuItemBuilder::with_id(OPEN_CODEX_ITEM_ID, "Open Codex").build(app)?)?;
    menu.append(&PredefinedMenuItem::separator(app)?)?;
    menu.append(&MenuItemBuilder::with_id("codex:manage", "Codex").build(app)?)?;
    if store.accounts.is_empty() {
        menu.append(
            &MenuItemBuilder::with_id("empty", "No accounts configured")
                .enabled(false)
                .build(app)?,
        )?;
    } else {
        // Pin active account first, then the rest.
        let active_id = store.active_account_id.as_deref();
        let mut ordered: Vec<_> = store.accounts.iter().collect();
        ordered.sort_by_key(|a| {
            if Some(a.id.as_str()) == active_id {
                0
            } else {
                1
            }
        });

        for (i, account) in ordered.iter().enumerate() {
            let label = format!("{}{}", account.name, usage_suffix(&account.id));
            let item =
                CheckMenuItemBuilder::with_id(account_menu_id(&account.id), menu_label(&label))
                    .checked(active_id == Some(&account.id))
                    .build(app)?;
            menu.append(&item)?;
            // Separator after the active account when there are other accounts.
            if i == 0 && ordered.len() > 1 && Some(account.id.as_str()) == active_id {
                menu.append(&PredefinedMenuItem::separator(app)?)?;
            }
        }
    }

    append_agy_usage(app, &menu)?;
    #[cfg(not(target_os = "linux"))]
    append_antigravity_usage(app, &menu)?;
    append_claude_usage(app, &menu)?;

    menu.append(&PredefinedMenuItem::separator(app)?)?;
    #[cfg(target_os = "macos")]
    append_dock_settings_menu(app, &menu)?;
    #[cfg(target_os = "macos")]
    menu.append(&PredefinedMenuItem::separator(app)?)?;
    menu.append(&MenuItemBuilder::with_id(QUIT_ITEM_ID, "Quit").build(app)?)?;
    Ok(menu)
}

#[cfg(target_os = "macos")]
fn append_dock_settings_menu<R: Runtime>(app: &AppHandle<R>, menu: &Menu<R>) -> tauri::Result<()> {
    let settings = load_app_settings().unwrap_or_default();
    let dock_settings = tauri::menu::Submenu::with_items(
        app,
        "Dock Icon",
        true,
        &[
            &CheckMenuItemBuilder::with_id(crate::app_menu::DOCK_SHOW_IN_DOCK_ID, "Show in Dock")
                .checked(settings.dock_display_mode == crate::app_menu::DockDisplayMode::ShowInDock)
                .build(app)?,
            &CheckMenuItemBuilder::with_id(crate::app_menu::DOCK_MENU_BAR_ONLY_ID, "Menu Bar Only")
                .checked(
                    settings.dock_display_mode == crate::app_menu::DockDisplayMode::MenuBarOnly,
                )
                .build(app)?,
        ],
    )?;
    menu.append(&dock_settings)?;
    Ok(())
}

fn handle_menu_event(app: &AppHandle, event: tauri::menu::MenuEvent) {
    let item_id = event.id().as_ref();

    #[cfg(target_os = "macos")]
    if let Some(mode) = crate::app_menu::dock_display_mode_for_item(item_id) {
        crate::app_menu::update_dock_display_mode(app, mode);
        return;
    }

    match item_id {
        OPEN_ITEM_ID | "codex:manage" => show_main_window(app),
        OPEN_CODEX_ITEM_ID => {
            let _ = crate::commands::process::open_codex_app_blocking();
        }
        QUIT_ITEM_ID => app.exit(0),
        _ => {
            if let Some((provider, action)) = item_id.split_once(':') {
                if matches!(provider, "agy" | "claude") {
                    if action == "manage" || action.starts_with("manage:") || action.starts_with("account:") {
                        refresh_menu(app);
                        show_main_window(app);
                        let _ = app.emit_to("main", PROVIDER_TRAY_EVENT, serde_json::json!({
                            "provider": provider,
                            "accountId": action.strip_prefix("account:"),
                        }));
                    }
                    return;
                }
            }
            if item_id.starts_with(ANTIGRAVITY_MENU_PREFIX) {
                refresh_antigravity_usage(app.clone());
                return;
            }

            let Some(account_id) = item_id.strip_prefix(ACCOUNT_ITEM_PREFIX) else {
                return;
            };

            let app = app.clone();
            let account_id = account_id.to_string();
            let request_sequence = TRAY_SWITCH_SEQUENCE.fetch_add(1, Ordering::AcqRel) + 1;
            tauri::async_runtime::spawn(async move {
                let _tray_switch_guard = TRAY_SWITCH_LOCK.lock().await;
                if request_sequence != TRAY_SWITCH_SEQUENCE.load(Ordering::Acquire) {
                    return;
                }

                if let Err(error) = switch_account_by_id(&account_id, false).await {
                    eprintln!("Failed to switch account from tray: {error}");
                    refresh_menu(&app);
                    if is_codex_running_switch_block(&error) {
                        show_main_window(&app);
                        let _ = app.emit(
                            SWITCH_ACCOUNT_BLOCKED_EVENT,
                            SwitchAccountBlockedPayload { account_id, error },
                        );
                    }
                    return;
                }

                refresh_menu(&app);
                let _ = app.emit(ACCOUNTS_CHANGED_EVENT, ());
            });
        }
    }
}

fn refresh_menu<R: Runtime>(app: &AppHandle<R>) {
    let app_handle = app.clone();
    if let Err(error) = app.run_on_main_thread(move || {
        refresh_menu_on_main_thread(&app_handle);
    }) {
        eprintln!("Failed to schedule tray menu refresh: {error}");
    }
}

fn refresh_menu_on_main_thread<R: Runtime>(app: &AppHandle<R>) {
    let Some(tray) = app.tray_by_id(TRAY_ID) else {
        return;
    };

    match load_accounts()
        .map_err(|error| error.to_string())
        .and_then(|store| {
            let settings = load_app_settings().unwrap_or_default();
            let title = active_tray_title(
                store.active_account_id.as_deref(),
                settings.tray_display_mode,
            );
            let menu = build_menu(app, &store).map_err(|error| error.to_string())?;
            Ok((menu, title, settings.tray_display_mode))
        }) {
        Ok((menu, title, mode)) => {
            if let Err(error) = tray.set_menu(Some(menu)) {
                eprintln!("Failed to refresh tray menu: {error}");
            }
            refresh_tray_display(&tray, mode, title.as_deref());
        }
        Err(error) => eprintln!("Failed to build tray menu: {error}"),
    }
}

fn refresh_tray_display<R: Runtime>(
    tray: &tauri::tray::TrayIcon<R>,
    mode: TrayDisplayMode,
    title: Option<&str>,
) {
    match mode {
        TrayDisplayMode::IconAndSession => {
            if let Err(error) = tray.set_visible(true) {
                eprintln!("Failed to show tray icon: {error}");
            }
            #[cfg(not(target_os = "linux"))]
            {
                if let Err(error) = tray.set_icon(Some(TRAY_ICON)) {
                    eprintln!("Failed to refresh tray icon: {error}");
                }
                #[cfg(target_os = "macos")]
                {
                    if let Err(error) = tray.set_icon_as_template(true) {
                        eprintln!("Failed to refresh tray icon template mode: {error}");
                    }
                }
            }
            if let Err(error) = tray.set_title(title) {
                eprintln!("Failed to refresh tray title: {error}");
            }
        }
        TrayDisplayMode::ActiveUsageText => {
            if let Err(error) = tray.set_visible(true) {
                eprintln!("Failed to show tray icon: {error}");
            }
            #[cfg(target_os = "macos")]
            if let Err(error) = tray.set_icon(None) {
                eprintln!("Failed to hide tray icon: {error}");
            }
            #[cfg(target_os = "windows")]
            if let Err(error) = tray.set_icon(Some(TRAY_ICON)) {
                eprintln!("Failed to refresh tray icon: {error}");
            }
            if let Err(error) = tray.set_title(title) {
                eprintln!("Failed to refresh tray title: {error}");
            }
        }
        TrayDisplayMode::Hidden => {
            if let Err(error) = tray.set_title(None::<&str>) {
                eprintln!("Failed to clear tray title: {error}");
            }
            if let Err(error) = tray.set_visible(false) {
                eprintln!("Failed to hide tray icon: {error}");
            }
        }
    }
}

fn show_main_window<R: Runtime>(app: &AppHandle<R>) {
    restore_main_window(app);
}

// The tray title sits after the icon, e.g. "[icon] 66%".
fn active_session_title(active_account_id: Option<&str>) -> Option<String> {
    let active_account_id = active_account_id?;
    let cache = TRAY_USAGE.lock().ok()?;
    let usage = &cache.get(active_account_id)?.usage;
    session_remaining_title(
        usage.primary_used_percent.or(usage.secondary_used_percent),
        usage.error.is_some(),
    )
}

fn active_tray_title(active_account_id: Option<&str>, mode: TrayDisplayMode) -> Option<String> {
    match mode {
        TrayDisplayMode::IconAndSession => active_session_title(active_account_id),
        TrayDisplayMode::ActiveUsageText => Some(active_usage_title(active_account_id)),
        TrayDisplayMode::Hidden => None,
    }
}

fn active_usage_title(active_account_id: Option<&str>) -> String {
    let Some(active_account_id) = active_account_id else {
        return "Codex".to_string();
    };

    let usage = TRAY_USAGE
        .lock()
        .ok()
        .and_then(|cache| cache.get(active_account_id).map(|reading| reading.usage.clone()));

    match usage {
        Some(usage) if usage.error.is_none() => usage_title(
            usage.primary_used_percent,
            usage.primary_window_minutes,
            usage.secondary_used_percent,
            usage.secondary_window_minutes,
        ),
        _ => "H:-- W:--".to_string(),
    }
}

fn usage_title(
    primary_used_percent: Option<f64>,
    primary_window_minutes: Option<i64>,
    secondary_used_percent: Option<f64>,
    secondary_window_minutes: Option<i64>,
) -> String {
    let mut parts = Vec::new();
    if let Some(remaining) = remaining_percent_label(primary_used_percent) {
        let label =
            window_duration_label(primary_window_minutes).unwrap_or_else(|| "H".to_string());
        parts.push(format!("{label}:{remaining}"));
    }
    if let Some(remaining) = remaining_percent_label(secondary_used_percent) {
        let label =
            window_duration_label(secondary_window_minutes).unwrap_or_else(|| "W".to_string());
        parts.push(format!("{label}:{remaining}"));
    }

    if parts.is_empty() {
        "H:-- W:--".to_string()
    } else {
        parts.join(" ")
    }
}

fn window_duration_label(window_minutes: Option<i64>) -> Option<String> {
    let minutes = window_minutes?;
    if minutes <= 0 {
        return None;
    }
    if minutes < 24 * 60 {
        Some(format!("{}h", (minutes + 59) / 60))
    } else {
        Some(format!("{}d", (minutes + 24 * 60 - 1) / (24 * 60)))
    }
}

fn session_remaining_title(used_percent: Option<f64>, has_error: bool) -> Option<String> {
    if has_error {
        return None;
    }

    remaining_percent_label(used_percent)
}

fn remaining_percent_label(used_percent: Option<f64>) -> Option<String> {
    let used_percent = used_percent?;
    if !used_percent.is_finite() {
        return None;
    }

    Some(format!("{:.0}%", (100.0 - used_percent).clamp(0.0, 100.0)))
}

// "  —  S:73% W:51%" remaining-quota suffix for a menu label, or "" when unknown.
fn usage_suffix(account_id: &str) -> String {
    let Ok(cache) = TRAY_USAGE.lock() else {
        return String::new();
    };
    let Some(reading) = cache.get(account_id) else {
        return String::new();
    };
    let usage = &reading.usage;

    let mut parts = Vec::new();
    if let Some(remaining) = session_remaining_title(usage.primary_used_percent, false) {
        let label =
            window_duration_label(usage.primary_window_minutes).unwrap_or_else(|| "S".to_string());
        parts.push(format!("{label}:{remaining}"));
    }
    if let Some(used) = usage.secondary_used_percent {
        if used.is_finite() {
            let label = window_duration_label(usage.secondary_window_minutes)
                .unwrap_or_else(|| "W".to_string());
            parts.push(format!("{label}:{:.0}%", (100.0 - used).clamp(0.0, 100.0)));
        }
    }

    if usage.error.is_some() {
        if parts.is_empty() { return "  —  Quota unavailable".into(); }
        parts.push(format!("(last reported {})", reading.checked_at.format("%b %d %H:%M")));
    }
    if parts.is_empty() {
        String::new()
    } else {
        format!("  —  {}", parts.join(" "))
    }
}

fn account_menu_id(account_id: &str) -> String {
    format!("{ACCOUNT_ITEM_PREFIX}{account_id}")
}

fn menu_label(label: &str) -> String {
    label.replace('&', "&&")
}

// ============================================================================
// Shared: react to external account changes
// ============================================================================

fn watch_accounts_file<R: Runtime>(app: AppHandle<R>) {
    std::thread::spawn(move || {
        let accounts_path = match get_accounts_file() {
            Ok(path) => path,
            Err(error) => {
                eprintln!("Failed to resolve accounts file for tray: {error}");
                return;
            }
        };
        let mut last_modified = modified_at(&accounts_path);

        loop {
            std::thread::sleep(Duration::from_secs(1));
            let modified = modified_at(&accounts_path);
            if modified != last_modified {
                last_modified = modified;
                refresh_menu(&app); // keep the native menu current
                let _ = app.emit(ACCOUNTS_CHANGED_EVENT, ()); // refresh the React UIs
            }
        }
    });
}

fn modified_at(path: &std::path::Path) -> Option<std::time::SystemTime> {
    path.metadata()
        .and_then(|metadata| metadata.modified())
        .ok()
}

/// Poll the active account's usage so the tray title stays fresh even when the
/// main window's webview poller is hidden or suspended by the OS.
fn poll_active_account_usage<R: Runtime>(app: AppHandle<R>) {
    std::thread::spawn(move || loop {
        if let Ok(Some(account)) = get_active_account() {
            match tauri::async_runtime::block_on(get_account_usage(&account)) {
                // Keep the last known title on transient fetch errors.
                Ok(usage) => ingest_usage(&app, vec![usage]),
                Err(error) => ingest_usage(&app, vec![UsageInfo::error(account.id, error.to_string())]),
            }
        }

        std::thread::sleep(Duration::from_secs(60));
    });
}

fn poll_agy_usage<R: Runtime>(app: AppHandle<R>) {
    std::thread::spawn(move || loop {
        if let Ok(cache) = AGY_USAGE.lock() {
            let generation = cache.generation;
            drop(cache);
            update_agy_usage(&app, generation);
        }
        std::thread::sleep(Duration::from_secs(60));
    });
}

#[cfg(not(target_os = "linux"))]
fn poll_antigravity_usage<R: Runtime>(app: AppHandle<R>) {
    std::thread::spawn(move || loop {
        if let Ok(usage) = tauri::async_runtime::block_on(get_live_antigravity_usage()) {
            if let Ok(mut cache) = ANTIGRAVITY_USAGE.lock() {
                *cache = Some(usage);
            }
            refresh_menu(&app);
        }
        std::thread::sleep(Duration::from_secs(60));
    });
}

fn poll_claude_usage<R: Runtime>(app: AppHandle<R>) {
    std::thread::spawn(move || loop {
        update_claude_usage(&app);
        std::thread::sleep(Duration::from_secs(60));
    });
}

fn update_claude_usage<R: Runtime>(app: &AppHandle<R>) {
    let state = crate::auth::claude::state().ok();
    if let Ok(mut cache) = CLAUDE_USAGE.lock() { *cache = state; }
    refresh_menu(app);
}

pub(crate) fn refresh_claude_usage<R: Runtime>(app: AppHandle<R>) {
    std::thread::spawn(move || update_claude_usage(&app));
}

fn append_claude_usage<R: Runtime>(app: &AppHandle<R>, menu: &Menu<R>) -> tauri::Result<()> {
    let cache = CLAUDE_USAGE.lock().ok();
    let state = cache.as_deref().and_then(Option::as_ref);
    menu.append(&PredefinedMenuItem::separator(app)?)?;
    menu.append(&MenuItemBuilder::with_id("claude:manage", "Claude Code").build(app)?)?;
    if let Some(view) = state {
        let mut accounts: Vec<_> = view.accounts.iter().collect();
        accounts.sort_by_key(|account| !account.matches_login);
        let mut after_active = false;
        if !accounts.iter().any(|account| account.matches_login) {
            if let Some(email) = &view.current_email {
                let label = claude_account_label(email, view.usage.as_ref(), false);
                menu.append(&CheckMenuItemBuilder::with_id("claude:manage:current", menu_label(&label)).checked(true).build(app)?)?;
                after_active = true;
            }
        }
        for account in accounts {
            let active = account.matches_login;
            if after_active && !active {
                menu.append(&PredefinedMenuItem::separator(app)?)?;
            }
            after_active = active;
            let mut label = claude_account_label(&account.name, account.usage.as_ref(), !active);
            if account.needs_login { label.push_str(" · sign in again"); }
            let id = if active || account.needs_login { format!("claude:manage:{}", account.id) } else { format!("claude:account:{}", account.id) };
            menu.append(&CheckMenuItemBuilder::with_id(id, menu_label(&label)).checked(active).build(app)?)?;
        }
    }
    Ok(())
}

fn claude_account_label(name: &str, usage: Option<&crate::auth::claude_usage::ClaudeUsage>, inactive: bool) -> String {
    let mut label = name.to_owned();
    if let Some(usage) = usage {
        let now = chrono::Utc::now().timestamp();
        for (period, window) in [("5h", &usage.five_hour), ("Week", &usage.seven_day)] {
            let Some(window) = window else { continue };
            if window.resets_at > now {
                label.push_str(&format!(" · {period}:{:.0}%", 100.0 - window.used_percent));
            } else if inactive && period == "5h" {
                label.push_str(" · 5h:100% (estimated)");
            }
        }
        if label != name && now.saturating_sub(usage.observed_at) > 300 { label.push_str(" (last reported)"); }
    }
    label
}

fn append_agy_usage<R: Runtime>(app: &AppHandle<R>, menu: &Menu<R>) -> tauri::Result<()> {
    menu.append(&PredefinedMenuItem::separator(app)?)?;
    menu.append(&MenuItemBuilder::with_id("agy:manage", "agy").build(app)?)?;
    let cache = AGY_USAGE.lock().ok();
    let usage = cache.as_ref().and_then(|cache| cache.report.as_ref()).and_then(|report| report.as_ref().ok());
    let email = usage.and_then(|report| report.email.as_deref());
    if let Some(cache) = cache.as_ref() {
        let mut accounts: Vec<_> = cache.accounts.iter().map(|(account, saved)| {
            let active = email.map_or(usage.is_none() && account.is_active, |live| account.email.as_deref().is_some_and(|saved| live.eq_ignore_ascii_case(saved)));
            (account, active, saved.as_ref())
        }).collect();
        accounts.sort_by_key(|(_, active, _)| !active);
        let mut after_active = false;
        if !accounts.iter().any(|(_, active, _)| *active) {
            if let Some(report) = usage {
                let label = agy_account_label(email.unwrap_or("Current login"), Some(report));
                menu.append(&CheckMenuItemBuilder::with_id("agy:manage:current", menu_label(&label)).checked(true).build(app)?)?;
                after_active = true;
            }
        }
        for (account, active, saved) in accounts {
            if after_active && !active {
                menu.append(&PredefinedMenuItem::separator(app)?)?;
            }
            after_active = active;
            let mut label = agy_account_label(&account.name, if active { usage } else { saved });
            if !active && label != account.name {
                label.push_str(" (last reported)");
            }
            let id = if active { format!("agy:manage:{}", account.id) } else { format!("agy:account:{}", account.id) };
            menu.append(&CheckMenuItemBuilder::with_id(id, menu_label(&label)).checked(active).build(app)?)?;
        }
    }
    Ok(())
}

fn agy_account_label(name: &str, usage: Option<&AgyUsageInfo>) -> String {
    let mut label = name.to_owned();
    if let Some(usage) = usage {
        for (pool, group) in [("Gemini", &usage.gemini), ("Claude/GPT", &usage.claude_and_gpt)] {
            if let Some(group) = group {
                label.push_str(&agy_quota_label(pool, group));
            }
        }
    }
    label
}

fn agy_quota_label(pool: &str, group: &AgyQuotaGroup) -> String {
    let windows: Vec<_> = [("5h", &group.five_hour), ("Week", &group.weekly)].into_iter()
        .filter_map(|(period, window)| window.as_ref().map(|w| format!("{period}:{}%", w.remaining_percent)))
        .collect();
    if windows.is_empty() { String::new() } else { format!(" · {pool} {}", windows.join(" ")) }
}

#[cfg(not(target_os = "linux"))]
fn append_antigravity_usage<R: Runtime>(app: &AppHandle<R>, menu: &Menu<R>) -> tauri::Result<()> {
    menu.append(&PredefinedMenuItem::separator(app)?)?;
    menu.append(
        &MenuItemBuilder::with_id("antigravity:refresh", "Antigravity / Gemini").build(app)?,
    )?;

    let usage = ANTIGRAVITY_USAGE
        .lock()
        .ok()
        .and_then(|usage| usage.clone());
    let Some(usage) = usage else {
        menu.append(
            &MenuItemBuilder::with_id("antigravity:status", "Checking live quota...")
                .enabled(false)
                .build(app)?,
        )?;
        return Ok(());
    };

    let models = default_antigravity_models(&usage);
    if models.is_empty() {
        menu.append(
            &MenuItemBuilder::with_id("antigravity:status", "No model quota available")
                .enabled(false)
                .build(app)?,
        )?;
        return Ok(());
    }

    for model in models {
        let label = format!("{}: {:.0}% remaining", model.label, model.remaining_percent);
        menu.append(
            &MenuItemBuilder::with_id(
                format!("antigravity:model:{}", model.model_id),
                menu_label(&label),
            )
            .enabled(false)
            .build(app)?,
        )?;
    }
    Ok(())
}

#[cfg(not(target_os = "linux"))]
fn default_antigravity_models(
    usage: &AntigravityUsageInfo,
) -> Vec<&crate::auth::AntigravityModelUsage> {
    ["argon", "flash", "pro", "claude"]
        .into_iter()
        .filter_map(|group| {
            usage
                .models
                .iter()
                .filter(|model| model.label.to_lowercase().contains(group))
                .max_by(|left, right| compare_model_versions(&left.label, &right.label))
        })
        .collect()
}

#[cfg(target_os = "linux")]
fn refresh_antigravity_usage<R: Runtime>(app: AppHandle<R>) {
    refresh_agy_usage(app);
}

pub(crate) fn refresh_agy_usage<R: Runtime>(app: AppHandle<R>) {
    let Ok(mut cache) = AGY_USAGE.lock() else { return; };
    cache.generation = cache.generation.wrapping_add(1);
    cache.report = None;
    let generation = cache.generation;
    drop(cache);
    refresh_menu(&app);
    std::thread::spawn(move || update_agy_usage(&app, generation));
}

fn update_agy_usage<R: Runtime>(app: &AppHandle<R>, generation: u64) {
    let report = crate::auth::get_live_agy_usage().map_err(|_| ());
    let accounts = crate::auth::list_antigravity_accounts().unwrap_or_default()
        .into_iter().filter(|account| account.agy_cli).map(|account| {
            let saved = crate::auth::antigravity::cached_agy_quota(&account.id)
                .ok().flatten().map(|report| report.usage);
            (account, saved)
        }).collect();
    let Ok(mut cache) = AGY_USAGE.lock() else { return; };
    if cache.generation == generation {
        cache.report = Some(report);
        cache.accounts = accounts;
        drop(cache);
        refresh_menu(app);
    }
}

#[cfg(not(target_os = "linux"))]
fn refresh_antigravity_usage<R: Runtime>(app: AppHandle<R>) {
    std::thread::spawn(move || {
        if let Ok(usage) = tauri::async_runtime::block_on(get_live_antigravity_usage()) {
            if let Ok(mut cache) = ANTIGRAVITY_USAGE.lock() {
                *cache = Some(usage);
            }
        }
        refresh_menu(&app);
    });
}

#[cfg(not(target_os = "linux"))]
fn compare_model_versions(left: &str, right: &str) -> std::cmp::Ordering {
    let numbers = |value: &str| {
        value
            .split(|character: char| !character.is_ascii_digit() && character != '.')
            .filter(|part| !part.is_empty())
            .map(|part| part.parse::<f64>().unwrap_or(0.0))
            .collect::<Vec<_>>()
    };
    let left = numbers(left);
    let right = numbers(right);
    for index in 0..left.len().max(right.len()) {
        match left
            .get(index)
            .unwrap_or(&0.0)
            .total_cmp(right.get(index).unwrap_or(&0.0))
        {
            std::cmp::Ordering::Equal => continue,
            ordering => return ordering,
        }
    }
    std::cmp::Ordering::Equal
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn failed_tray_reads_preserve_last_observation_until_next_success() {
        let mut good = UsageInfo::error("slot".into(), String::new());
        good.error = None;
        good.secondary_used_percent = Some(100.0);
        let checked_at = chrono::Local::now() - chrono::Duration::minutes(5);
        let mut reading = TrayReading { usage: good.clone(), checked_at };
        reading.update(UsageInfo::error("slot".into(), "429".into()));
        assert!(reading.usage.error.is_some());
        assert_eq!(reading.usage.secondary_used_percent, Some(100.0));
        assert_eq!(reading.checked_at, checked_at);
        good.secondary_used_percent = None;
        reading.update(good);
        assert!(reading.usage.error.is_none());
        assert!(reading.usage.secondary_used_percent.is_none());
        assert!(reading.checked_at > checked_at);
    }

    #[test]
    fn agy_tray_quota_distinguishes_exhausted_and_unavailable_windows() {
        let group = AgyQuotaGroup {
            weekly: Some(crate::auth::antigravity_cli::AgyQuotaWindow {
                remaining_percent: 0,
                reset_at: None,
            }),
            five_hour: None,
        };
        assert_eq!(agy_quota_label("Gemini", &group), " · Gemini Week:0%");
    }

    #[test]
    fn popup_stays_on_the_clicked_monitor_including_negative_coordinates() {
        assert_eq!(
            tray_popup_position(
                (-20.0, 12.0),
                (300.0, 420.0),
                Some((-1920.0, 24.0, 1920.0, 1056.0)),
                true,
                4.0,
            ),
            (-300.0, 24.0)
        );
        assert_eq!(
            tray_popup_position(
                (1900.0, -1068.0),
                (300.0, 420.0),
                Some((0.0, -1056.0, 1920.0, 1056.0)),
                true,
                4.0,
            ),
            (1620.0, -1056.0)
        );
    }

    #[test]
    fn popup_uses_physical_bounds_on_retina_and_bottom_trays() {
        assert_eq!(
            tray_popup_position(
                (2860.0, 20.0),
                (600.0, 840.0),
                Some((0.0, 48.0, 2880.0, 1752.0)),
                true,
                8.0,
            ),
            (2280.0, 48.0)
        );
        assert_eq!(
            tray_popup_position(
                (1900.0, 1060.0),
                (300.0, 420.0),
                Some((0.0, 0.0, 1920.0, 1040.0)),
                false,
                4.0,
            ),
            (1620.0, 620.0)
        );
        assert_eq!(
            tray_popup_position(
                (100.0, 12.0),
                (300.0, 420.0),
                Some((0.0, 24.0, 200.0, 200.0)),
                true,
                4.0,
            ),
            (0.0, 24.0)
        );
    }

    #[test]
    fn embedded_tray_icon_is_not_an_opaque_block() {
        let alphas: Vec<_> = TRAY_ICON
            .rgba()
            .iter()
            .skip(3)
            .step_by(4)
            .copied()
            .collect();
        let width = TRAY_ICON.width() as usize;

        assert_eq!(
            [
                alphas[0],
                alphas[width - 1],
                alphas[alphas.len() - width],
                alphas[alphas.len() - 1]
            ],
            [0, 0, 0, 0]
        );
        assert!(alphas.contains(&0));
        assert!(alphas.contains(&255));
    }

    #[test]
    fn account_ids_are_namespaced_for_tray_events() {
        assert_eq!(account_menu_id("abc-123"), "account:abc-123");
    }

    #[test]
    fn menu_labels_escape_mnemonic_markers() {
        assert_eq!(
            menu_label("Research & Development"),
            "Research && Development"
        );
    }

    #[test]
    fn session_title_shows_remaining_percentage() {
        assert_eq!(
            session_remaining_title(Some(34.0), false),
            Some("66%".to_string())
        );
    }

    #[test]
    fn session_title_hides_unknown_or_invalid_usage() {
        assert_eq!(session_remaining_title(None, false), None);
        assert_eq!(session_remaining_title(Some(f64::NAN), false), None);
        assert_eq!(session_remaining_title(Some(34.0), true), None);
    }

    #[test]
    fn session_title_clamps_remaining_percentage() {
        assert_eq!(
            session_remaining_title(Some(-5.0), false),
            Some("100%".to_string())
        );
        assert_eq!(
            session_remaining_title(Some(105.0), false),
            Some("0%".to_string())
        );
    }

    #[test]
    fn usage_title_omits_missing_windows() {
        assert_eq!(
            usage_title(Some(27.0), Some(5 * 60), Some(82.0), Some(30 * 24 * 60)),
            "5h:73% 30d:18%"
        );
        assert_eq!(
            usage_title(None, None, Some(35.0), Some(7 * 24 * 60)),
            "7d:65%"
        );
        assert_eq!(usage_title(Some(27.0), Some(5 * 60), None, None), "5h:73%");
        assert_eq!(usage_title(None, None, None, None), "H:-- W:--");
    }

    #[test]
    fn window_duration_labels_round_to_hours_and_days() {
        assert_eq!(window_duration_label(Some(5 * 60)), Some("5h".to_string()));
        assert_eq!(
            window_duration_label(Some(12 * 60)),
            Some("12h".to_string())
        );
        assert_eq!(
            window_duration_label(Some(7 * 24 * 60)),
            Some("7d".to_string())
        );
        assert_eq!(
            window_duration_label(Some(30 * 24 * 60)),
            Some("30d".to_string())
        );
        assert_eq!(window_duration_label(Some(0)), None);
        assert_eq!(window_duration_label(None), None);
    }

    #[test]
    fn active_usage_title_falls_back_when_usage_is_missing() {
        assert_eq!(active_usage_title(Some("missing")), "H:-- W:--");
        assert_eq!(active_usage_title(None), "Codex");
    }

    #[test]
    fn hidden_tray_mode_has_no_title() {
        assert_eq!(
            active_tray_title(Some("active"), TrayDisplayMode::Hidden),
            None
        );
    }
}
