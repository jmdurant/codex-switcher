// Prevents additional console window on Windows in release, DO NOT REMOVE!!
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    let args: Vec<_> = std::env::args_os().collect();
    #[cfg(target_os = "linux")]
    if args.get(1).is_some_and(|v| v == "--agy-isolated-quota" || v == "--agy-isolated-warmup") {
        if codex_switcher_lib::auth::provider_login::print_isolated_agy_quota(args[1] == "--agy-isolated-warmup").is_err() {
            std::process::exit(1);
        }
        return;
    }
    #[cfg(target_os = "linux")]
    if args.get(1).is_some_and(|v| v == "--agy-save-isolated-login") {
        let Some(file) = args.get(2) else { std::process::exit(2) };
        if let Err(error) = codex_switcher_lib::auth::provider_login::export_isolated_agy_login(std::path::Path::new(file)) {
            eprintln!("{error:#}");
            std::process::exit(1);
        }
        return;
    }
    if args.get(1).is_some_and(|v| v == "--provider-login") {
        if let (Some(provider), Some(receipt)) = (args.get(2), args.get(3)) {
            if let Err(error) = codex_switcher_lib::auth::provider_login::run_in_terminal(provider, std::path::Path::new(receipt)) {
                eprintln!("{error:#}");
            }
        }
        return;
    }
    if args.get(1).is_some_and(|v| v == "--agy-account-probe") {
        if let Some(path) = args.get(2) {
            let _ = codex_switcher_lib::auth::antigravity_cli::report_identity(std::path::Path::new(path));
        }
        return;
    }
    if args.get(1).is_some_and(|v| v == "--claude-statusline") {
        if let Some(path) = args.get(2) {
            // Status-line failures must never start a desktop window.
            let _ = codex_switcher_lib::auth::claude_usage::run_statusline(std::path::Path::new(path));
        }
        return;
    }
    if std::env::args().any(|arg| arg == "--mcp") {
        if let Err(error) = codex_switcher_lib::mcp::run_stdio() {
            eprintln!("Account Switcher MCP: {error}");
            std::process::exit(1);
        }
        return;
    }
    codex_switcher_lib::run()
}
