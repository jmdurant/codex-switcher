use std::fs::{self, OpenOptions};
use std::io::Write;
use std::sync::Mutex;
use tauri::Manager;

static LOG_LOCK: Mutex<()> = Mutex::new(());

#[tauri::command]
pub fn log_auto_quota_event(
    app: tauri::AppHandle,
    event: String,
    detail: serde_json::Value,
) -> Result<(), String> {
    if event.len() > 80 || detail.to_string().len() > 4096 {
        return Err("Auto-quota log event is too large".into());
    }
    let _guard = LOG_LOCK.lock().map_err(|e| e.to_string())?;
    let dir = app.path().app_log_dir().map_err(|e| e.to_string())?;
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let path = dir.join("auto-quota.jsonl");
    if path.metadata().map(|m| m.len() > 2_000_000).unwrap_or(false) {
        let previous = dir.join("auto-quota.previous.jsonl");
        let _ = fs::remove_file(&previous);
        fs::rename(&path, previous).map_err(|e| e.to_string())?;
    }
    let line = serde_json::json!({
        "at": chrono::Utc::now().to_rfc3339(),
        "event": event,
        "detail": detail,
    });
    let mut file = OpenOptions::new().create(true).append(true).open(path).map_err(|e| e.to_string())?;
    writeln!(file, "{line}").map_err(|e| e.to_string())
}

#[derive(serde::Serialize)]
pub struct QuotaSignal {
    cursor: i64,
    changed: bool,
}

// Only inspect new dispatch records. The account and quota values come from the
// regular verified quota check, never from a diagnostic message.
fn read_signal(db: &rusqlite::Connection, after: Option<i64>) -> rusqlite::Result<QuotaSignal> {
    let cursor: i64 = db.query_row("SELECT coalesce(max(id), 0) FROM logs", [], |row| row.get(0))?;
    let changed = match after {
        Some(last) if last >= 0 && last < cursor => db.query_row(
            "SELECT EXISTS(SELECT 1 FROM logs NOT INDEXED WHERE id > ?1 AND id <= ?2
              AND target = 'codex_app_server::outgoing_message'
              AND feedback_log_body GLOB 'app-server event: account/rateLimits/updated targeted_connections=*')",
            [last.max(cursor - 2048), cursor], |row| row.get(0),
        )?,
        _ => false,
    };
    Ok(QuotaSignal { cursor, changed })
}

#[tauri::command]
pub async fn read_codex_quota_signal(after: Option<i64>) -> Option<QuotaSignal> {
    tokio::task::spawn_blocking(move || {
        let home = crate::auth::get_codex_home().ok()?;
        let dir = std::env::var_os("CODEX_SQLITE_HOME").map(std::path::PathBuf::from).unwrap_or(home);
        let db = rusqlite::Connection::open_with_flags(
            dir.join("logs_2.sqlite"), rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY,
        ).ok()?;
        db.busy_timeout(std::time::Duration::from_millis(100)).ok()?;
        read_signal(&db, after).ok()
    }).await.ok().flatten()
}

#[cfg(test)]
mod signal_tests {
    use super::*;
    #[test]
    fn follows_only_new_quota_dispatches_and_rebases_after_rotation() {
        let db = rusqlite::Connection::open_in_memory().unwrap();
        db.execute_batch("CREATE TABLE logs(id INTEGER PRIMARY KEY, target TEXT, feedback_log_body TEXT)").unwrap();
        let insert = |target: &str, body: &str| db.execute("INSERT INTO logs(target,feedback_log_body) VALUES(?,?)", [target,body]).unwrap();
        let body = "app-server event: account/rateLimits/updated targeted_connections=1";
        insert("codex_app_server::outgoing_message", body);
        let baseline = read_signal(&db, None).unwrap();
        assert!(!baseline.changed);
        insert("another_target", body);
        assert!(!read_signal(&db, Some(baseline.cursor)).unwrap().changed);
        insert("codex_app_server::outgoing_message", body);
        let new = read_signal(&db, Some(baseline.cursor)).unwrap();
        assert!(new.changed);
        assert!(!read_signal(&db, Some(new.cursor)).unwrap().changed);
        db.execute_batch("DELETE FROM logs").unwrap();
        let rotated = read_signal(&db, Some(new.cursor)).unwrap();
        assert_eq!(rotated.cursor, 0);
        assert!(!rotated.changed);
    }
}
