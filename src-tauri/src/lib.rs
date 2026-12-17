//! AI Account Switcher - Multi-account manager for AI coding tools

pub mod api;
#[cfg(desktop)]
pub mod app_menu;
pub mod auth;
pub mod commands;
#[cfg(desktop)]
pub mod tray;
pub mod types;
pub mod web;
pub mod mcp;

use commands::{
    ack_close_behavior_prompt, add_account_from_file, cancel_login,
    capture_current_antigravity_account, check_antigravity_processes, check_codex_processes,
    complete_close_behavior, complete_ide_resume, complete_login, delete_account,
    delete_antigravity_account, export_accounts_full_encrypted_file, export_accounts_slim_text,
    get_account_reset_credits, get_account_usage_stats, get_active_account_info, get_antigravity_usage, get_app_settings,
    get_dock_display_mode, get_masked_account_ids, get_usage, hide_tray_window,
    import_accounts_full_encrypted_file, import_accounts_slim_text, kill_antigravity_processes,
    kill_codex_processes, list_accounts, list_antigravity_accounts, log_auto_quota_event, open_main_window,
    prepare_ide_resume, quit_app, refresh_account_metadata, refresh_all_accounts_usage,
    redeem_reset_credit, rename_account, report_usage, set_app_settings, set_dock_display_mode, set_masked_account_ids,
    start_login, start_relogin, switch_account, switch_antigravity_account, warmup_account,
    warmup_all_accounts,
};
#[cfg(target_os = "macos")]
use tauri::Emitter;
use tauri::Manager;

fn app_context() -> tauri::Context<tauri::Wry> {
    tauri::generate_context!()
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let mut builder = tauri::Builder::default();
    #[cfg(desktop)]
    {
        // Register first so a second desktop launch exits before other plugins
        // or startup work run. MCP and status-line invocations bypass run().
        builder = builder.plugin(tauri_plugin_single_instance::init(|app, _, _| {
            commands::restore_main_window(app);
        }));
    }
    builder
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_autostart::init(
            tauri_plugin_autostart::MacosLauncher::LaunchAgent,
            None,
        ))
        .setup(|app| {
            if let Err(error) = mcp::start_worker(app.handle().clone()) {
                eprintln!("Agent connection unavailable: {error}");
            }
            #[cfg(desktop)]
            {
                app.handle()
                    .plugin(tauri_plugin_updater::Builder::new().build())?;
                app_menu::setup(app.handle())?;
                tray::setup(app.handle())?;

                // Apply start-minimized setting: hide the main window on startup.
                let settings = auth::load_app_settings().unwrap_or_default();
                if settings.start_minimized {
                    if let Some(window) = app.get_webview_window("main") {
                        let _ = window.hide();
                    }
                }
            }
            Ok(())
        })
        .on_window_event(|window, event| {
            #[cfg(desktop)]
            if window.label() == "main" {
                if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                    api.prevent_close();
                    #[cfg(target_os = "macos")]
                    if commands::should_prompt_for_close_behavior() {
                        let payload = commands::window::next_close_behavior_prompt_payload();
                        let app_handle = tauri::Manager::app_handle(window);
                        commands::window::schedule_close_behavior_prompt_fallback(
                            app_handle.clone(),
                            payload.request_id,
                        );
                        let _ =
                            window.emit(commands::window::CLOSE_BEHAVIOR_REQUESTED_EVENT, payload);
                        return;
                    }
                    commands::hide_main_window(&tauri::Manager::app_handle(window));
                }
            }
        })
        .invoke_handler(tauri::generate_handler![
            mcp::get_agent_access,
            mcp::set_agent_access,
            mcp::get_agent_operations,
            commands::switch_account_with_resume,
            commands::get_switch_resume_status,
            commands::open_codex_app,
            // Account management
            list_accounts,
            commands::get_current_codex_login,
            commands::capture_current_codex_login,
            get_active_account_info,
            add_account_from_file,
            switch_account,
            delete_account,
            rename_account,
            list_antigravity_accounts,
            commands::claude::get_claude_state,
            commands::antigravity::add_provider_account,
            commands::claude::refresh_claude_tray,
            commands::claude::capture_claude_account,
            commands::claude::switch_claude_account,
            commands::provider_switch::switch_running_provider_account,
            commands::claude::auto_switch_claude_account,
            commands::antigravity::auto_switch_agy_account,
            commands::antigravity::get_agy_usage,
            commands::antigravity::get_saved_agy_quota,
            commands::antigravity::warm_provider_account,
            commands::claude::delete_claude_account,
            commands::claude::set_claude_usage_tracking,
            capture_current_antigravity_account,
            check_antigravity_processes,
            switch_antigravity_account,
            delete_antigravity_account,
            get_antigravity_usage,
            kill_antigravity_processes,
            export_accounts_slim_text,
            import_accounts_slim_text,
            export_accounts_full_encrypted_file,
            import_accounts_full_encrypted_file,
            // Masked accounts
            get_masked_account_ids,
            set_masked_account_ids,
            // OAuth
            start_login,
            start_relogin,
            complete_login,
            cancel_login,
            // Usage
            get_usage,
            log_auto_quota_event,
            commands::auto_quota_log::read_codex_quota_signal,
            get_account_reset_credits,
            get_account_usage_stats,
            redeem_reset_credit,
            refresh_account_metadata,
            refresh_all_accounts_usage,
            warmup_account,
            warmup_all_accounts,
            // Process detection
            check_codex_processes,
            kill_codex_processes,
            commands::get_ide_companions,
            prepare_ide_resume,
            complete_ide_resume,
            // Tray window
            hide_tray_window,
            open_main_window,
            quit_app,
            report_usage,
            get_dock_display_mode,
            set_dock_display_mode,
            complete_close_behavior,
            ack_close_behavior_prompt,
            // App settings (open-after-switch, launch-at-login, start-minimized)
            get_app_settings,
            set_app_settings,
        ])
        .build(app_context())
        .expect("error while building tauri application")
        .run(|_app, _event| {
            #[cfg(target_os = "macos")]
            if let tauri::RunEvent::Reopen { .. } = _event {
                commands::restore_main_window(_app);
            }
        });
}

#[cfg(all(test, target_os = "macos"))]
#[test]
fn macos_keeps_auto_switch_timers_running_in_the_hidden_main_window() {
    use tauri::utils::config::BackgroundThrottlingPolicy;

    // Check the merged config. The macOS window list replaces the base list.
    let context = app_context();
    let main = context
        .config()
        .app
        .windows
        .iter()
        .find(|window| window.label == "main")
        .expect("main window");
    assert_eq!(
        main.background_throttling,
        Some(BackgroundThrottlingPolicy::Disabled)
    );
}
