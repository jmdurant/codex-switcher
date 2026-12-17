//! Antigravity CLI credentials and account identity.

use std::io::{Read, Seek};
use std::path::Path;
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

use anyhow::{bail, ensure, Context, Result};
use portable_pty::{native_pty_system, CommandBuilder, PtySize};
use serde_json::Value;

#[cfg(any(target_os = "linux", target_os = "macos"))]
pub(super) const UNIFIED_SESSION_MARKER: &str = ".gemini/antigravity-unified-session";

// Both keyring entries can coexist. Follow agy's marker instead of picking
// whichever credential happens to exist first.
#[cfg(any(target_os = "linux", target_os = "macos"))]
pub(super) fn credential_account(home: &Path) -> Result<&'static str> {
    Ok(if home.join(UNIFIED_SESSION_MARKER).try_exists()? {
        "antigravity-unified"
    } else {
        "antigravity"
    })
}

#[derive(Clone, Copy)]
enum AgyQuotaPool {
    Gemini,
    ClaudeAndGpt,
}

impl AgyQuotaPool {
    fn label(self) -> &'static str {
        match self {
            Self::Gemini => "Gemini Models",
            Self::ClaudeAndGpt => "Claude and GPT models",
        }
    }
}

#[derive(Debug, Clone, serde::Deserialize, serde::Serialize)]
pub struct AgyQuotaWindow {
    pub remaining_percent: u8,
    pub reset_at: Option<String>,
}

#[derive(Debug, Clone, serde::Deserialize, serde::Serialize)]
pub struct AgyQuotaGroup {
    pub weekly: Option<AgyQuotaWindow>,
    pub five_hour: Option<AgyQuotaWindow>,
}

#[derive(Debug, Clone, serde::Deserialize, serde::Serialize)]
pub struct AgyUsageInfo {
    pub email: Option<String>,
    pub gemini: Option<AgyQuotaGroup>,
    pub claude_and_gpt: Option<AgyQuotaGroup>,
}

fn quota_windows(output: &Value, pool: AgyQuotaPool) -> Option<AgyQuotaGroup> {
    if output.get("status")?.as_str()? != "SUCCESS" {
        return None;
    }
    let mut weekly = None;
    let mut five_hour = None;
    for line in output.get("response")?.as_str()?.lines() {
        let mut cells = line.split('\t');
        if !cells.next()?.trim().eq_ignore_ascii_case(pool.label()) {
            continue;
        }
        let window = match cells.next()?.trim() {
            "Weekly Limit Remaining" => &mut weekly,
            "Five Hour Limit Remaining" => &mut five_hour,
            _ => continue,
        };
        let percentage = cells.next()?.trim();
        if percentage.eq_ignore_ascii_case("disabled") { continue; }
        let percent: u8 = percentage.strip_suffix('%')?.parse().ok()?;
        let reset_at = cells.next().and_then(|cell| {
            chrono::DateTime::parse_from_rfc3339(cell.trim())
                .ok()
                .map(|time| time.to_rfc3339())
        });
        if percent > 100
            || window
                .replace(AgyQuotaWindow {
                    remaining_percent: percent,
                    reset_at,
                })
                .is_some()
        {
            return None;
        }
    }
    (weekly.is_some() || five_hour.is_some()).then_some(AgyQuotaGroup { weekly, five_hour })
}

fn quota_remaining(quota: &AgyQuotaGroup) -> Option<u8> {
    Some(
        quota
            .weekly
            .as_ref()?
            .remaining_percent
            .min(quota.five_hour.as_ref()?.remaining_percent),
    )
}

pub(super) fn agy_path() -> Result<std::ffi::OsString> {
    let path = std::env::var_os("PATH").unwrap_or_default();
    let paths = std::env::split_paths(&path).filter(|entry| !entry.as_os_str().is_empty());
    let local = dirs::home_dir().map(|home| home.join(".local/bin"));
    let paths = paths.chain(local);
    #[cfg(windows)]
    let paths = paths
        .chain(dirs::data_local_dir().map(|p| p.join("agy/bin")))
        .chain(dirs::config_dir().map(|p| p.join("npm")));
    #[cfg(target_os = "macos")]
    let paths = paths.chain(["/opt/homebrew/bin".into(), "/usr/local/bin".into()]);
    Ok(std::env::join_paths(paths)?)
}

pub(super) fn provider_executable(name: &str) -> Result<std::path::PathBuf> {
    let search_path = agy_path()?;
    let dirs: Vec<_> = std::env::split_paths(&search_path)
        .filter(|dir| dir.is_absolute())
        .collect();
    let filename = format!("{name}{}", std::env::consts::EXE_SUFFIX);
    if let Some(found) = dirs.iter().map(|dir| dir.join(&filename)).find(|file| file.is_file()) {
        return Ok(found);
    }
    #[cfg(windows)]
    {
        let cmd_name = format!("{name}.cmd");
        if let Some(found) = dirs.iter().map(|dir| dir.join(&cmd_name)).find(|file| file.is_file()) {
            return Ok(found);
        }
    }
    anyhow::bail!("Could not find {filename}. Install the native CLI and restart the switcher.")
}

impl AgyUsageInfo {
    pub(super) fn headroom(&self) -> [Option<u8>; 2] {
        [self.gemini.as_ref(), self.claude_and_gpt.as_ref()]
            .map(|group| group.and_then(quota_remaining))
    }
}

pub(super) fn read_usage(credential: &[u8]) -> Result<AgyUsageInfo> {
    read_usage_with(credential, read_credential, query_usage)
}

fn read_usage_with(
    credential: &[u8],
    mut read: impl FnMut() -> Result<Vec<u8>>,
    query: impl FnOnce() -> Result<AgyUsageInfo>,
) -> Result<AgyUsageInfo> {
    ensure!(
        read()? == credential,
        "The agy login changed before checking quota"
    );
    let usage = query()?;
    ensure!(
        read()? == credential,
        "The agy login changed while checking quota"
    );
    Ok(usage)
}

pub(super) fn warm_gemini_pool() -> Result<()> {
    let directory = tempfile::tempdir()?;
    let mut command = Command::new(provider_executable("agy")?);
    command.current_dir(directory.path()).stdin(Stdio::null()).args([
        "--model", "gemini-4-hydrogen-low", "--mode", "plan", "--disable-slash-commands",
        "--print-timeout", "30s", "--output-format", "json", "--print", "Reply only OK.",
    ]);
    let output = super::claude::run_command(&mut command, 40)?;
    let response: Value = serde_json::from_slice(&output.stdout).unwrap_or(Value::Null);
    ensure!(output.status.success() && response["status"] == "SUCCESS",
        "agy could not warm this login with Gemini 4 Hydrogen Low. Check model access and quota.");
    Ok(())
}

pub(super) fn query_usage() -> Result<AgyUsageInfo> {
    let mut output = tempfile::tempfile()?;
    let mut command = Command::new(provider_executable("agy")?);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(crate::commands::process::CREATE_NO_WINDOW);
    }
    let mut child = command.args(["usage", "--json"])
        .env("PATH", agy_path()?)
        .stdin(Stdio::null())
        .stdout(output.try_clone()?)
        .stderr(Stdio::null())
        .spawn()
        .context("Could not start agy usage")?;
    let deadline = Instant::now() + Duration::from_secs(20);
    loop {
        match child.try_wait() {
            Ok(Some(status)) => {
                ensure!(status.success(), "agy could not report account quota");
                break;
            }
            Ok(None) if Instant::now() < deadline => std::thread::sleep(Duration::from_millis(50)),
            result => {
                let _ = child.kill();
                let _ = child.wait();
                result.context("Could not check the agy usage process")?;
                bail!("agy usage timed out");
            }
        }
    }
    output.rewind()?;
    let value = serde_json::from_reader(output.take(128 * 1024))
        .context("agy usage returned invalid JSON")?;
    let usage = AgyUsageInfo {
        email: None,
        gemini: quota_windows(&value, AgyQuotaPool::Gemini),
        claude_and_gpt: quota_windows(&value, AgyQuotaPool::ClaudeAndGpt),
    };
    ensure!(
        usage.gemini.is_some() || usage.claude_and_gpt.is_some(),
        "agy did not report quota for the current login"
    );
    Ok(usage)
}

#[cfg(target_os = "linux")]
pub(crate) use super::agy_linux::{
    has_credential, read_credential, replace_credential, restore_missing_credential,
};

#[cfg(any(windows, target_os = "macos"))]
pub(crate) use super::antigravity::read_antigravity_credential as read_credential;

#[cfg(any(windows, target_os = "macos"))]
pub(crate) fn has_credential() -> Result<bool> {
    match read_credential() {
        Ok(_) => Ok(true),
        Err(error) => {
            #[cfg(windows)]
            let missing = error
                .downcast_ref::<std::io::Error>()
                .is_some_and(|cause| cause.raw_os_error() == Some(1168));
            #[cfg(target_os = "macos")]
            let missing = error
                .downcast_ref::<security_framework::base::Error>()
                .is_some_and(|cause| cause.code() == -25300);
            if missing {
                Ok(false)
            } else {
                Err(error)
            }
        }
    }
}

#[cfg(any(windows, target_os = "macos"))]
pub(crate) fn replace_credential(expected: &[u8], replacement: &[u8]) -> Result<()> {
    ensure!(
        read_credential()? == expected,
        "The agy login changed during the switch"
    );
    super::antigravity::write_antigravity_credential(replacement)
}

#[cfg(any(windows, target_os = "macos"))]
pub(crate) fn restore_missing_credential(previous: &[u8]) -> Result<()> {
    if !has_credential()? {
        ensure_stopped()?;
        if !has_credential()? {
            super::antigravity::write_antigravity_credential(previous)?;
        }
    }
    Ok(())
}

#[cfg(any(windows, target_os = "macos"))]
pub(super) fn ensure_stopped() -> Result<()> {
    ensure!(
        super::antigravity::check_antigravity_processes()?.can_switch,
        "Quit agy and Antigravity before switching the agy login"
    );
    Ok(())
}

/// Includes editors that share the credential. Only CLI processes can be
/// closed through a captured terminal.
pub(crate) fn switch_blockers() -> Result<Vec<(u32, bool)>> {
    #[cfg(target_os = "macos")]
    return super::antigravity_macos::switch_blockers();
    #[cfg(windows)]
    {
        let snapshot = crate::commands::process::windows_process_snapshot()
            .map_err(|err| anyhow::anyhow!("Could not inspect Antigravity processes: {err}"))?;
        let mut pids = Vec::new();
        for (pid, _, name) in snapshot {
            let stem = name
                .strip_suffix(".exe")
                .or_else(|| name.strip_suffix(".EXE"))
                .unwrap_or(&name)
                .to_ascii_lowercase();
            if matches!(
                stem.as_str(),
                "agy" | "antigravity" | "antigravity-ide" | "antigravity ide"
            ) {
                pids.push((pid, stem == "agy"));
            }
        }
        Ok(pids)
    }
    #[cfg(target_os = "linux")]
    {
        let output = std::process::Command::new("ps").args(["x", "-o", "pid=,comm="]).output()?;
        ensure!(output.status.success(), "Could not inspect Antigravity processes");
        parse_switch_blockers(&String::from_utf8_lossy(&output.stdout))
    }
}

#[cfg(target_os = "linux")]
fn parse_switch_blockers(output: &str) -> Result<Vec<(u32, bool)>> {
    let mut pids = Vec::new();
    for line in output.lines().filter(|line| !line.trim().is_empty()) {
        let (pid, name) = line.trim().split_once(char::is_whitespace).context("Invalid process list")?;
        let name = name.trim().to_ascii_lowercase();
        if matches!(name.as_str(), "agy" | "antigravity" | "antigravity-ide" | "antigravity ide") {
            pids.push((pid.parse()?, name == "agy"));
        }
    }
    Ok(pids)
}

#[cfg(target_os = "linux")]
pub(super) fn ensure_stopped() -> Result<()> {
    ensure!(switch_blockers()?.is_empty(), "Quit agy and Antigravity before switching the agy login");
    Ok(())
}

fn normalize_email(email: &str) -> Option<String> {
    let email = email.trim();
    let (user, domain) = email.split_once('@')?;
    if user.is_empty()
        || domain.is_empty()
        || domain.contains('@')
        || email.chars().any(|c| c.is_whitespace() || c.is_control())
    {
        return None;
    }
    Some(email.to_lowercase())
}

fn email_from_status(value: &Value) -> Option<String> {
    normalize_email(value.get("email")?.as_str()?)
}

#[cfg(any(target_os = "linux", target_os = "macos"))]
fn signed_in_email(status: &str) -> Option<String> {
    let line = status.trim().strip_prefix("Signed in as ")?;
    normalize_email(line.split_whitespace().next()?)
}

/// Noninteractive. Older agy versions may not support this command.
#[cfg(any(target_os = "linux", target_os = "macos"))]
pub(super) fn login_status_email() -> Result<Option<String>> {
    let mut command = Command::new(provider_executable("agy")?);
    command.args(["login", "--status"]).env("PATH", agy_path()?).stdin(Stdio::null());
    let output = super::claude::run_command(&mut command, 10)?;
    if !output.status.success() {
        return Ok(None);
    }
    Ok(signed_in_email(&String::from_utf8_lossy(&output.stdout)))
}

/// The temporary status line receives the documented agy payload. Save only
/// the email that identifies the login, never the rest of the terminal state.
pub fn report_identity(path: &Path) -> Result<()> {
    let input = std::io::stdin().take(128 * 1024);
    let value = serde_json::from_reader(input)?;
    if let Some(email) = email_from_status(&value) {
        super::atomic::write_private(path, email.as_bytes())?;
    }
    Ok(())
}

#[cfg(not(windows))]
fn shell_quote(path: &Path) -> String {
    format!("'{}'", path.to_string_lossy().replace('\'', "'\"'\"'"))
}

pub(super) fn probe_identity() -> Result<String> {
    #[cfg(any(target_os = "linux", target_os = "macos"))]
    if let Some(email) = login_status_email()? {
        return Ok(email);
    }
    // Older versions only report the signed-in email in the status line.
    let temp = tempfile::tempdir()?;
    let identity = temp.path().join("email");
    #[cfg(not(windows))]
    let command = format!(
        "{} --agy-account-probe {}",
        shell_quote(&std::env::current_exe()?),
        shell_quote(&identity)
    );
    #[cfg(windows)]
    let command =
        r#"type nul >nul && "%SWITCHER_PROBE_EXE%" --agy-account-probe "%SWITCHER_PROBE_FILE%""#;
    let settings = serde_json::json!({
        "statusLine": { "type": "command", "command": command, "enabled": true }
    });
    let mut command = CommandBuilder::new(provider_executable("agy")?);
    command.args(["--settings", &settings.to_string()]);
    #[cfg(windows)]
    {
        command.env("SWITCHER_PROBE_EXE", std::env::current_exe()?);
        command.env("SWITCHER_PROBE_FILE", &identity);
    }
    command.env("TERM", "xterm-256color");
    command.env("PATH", agy_path()?);

    let pty = native_pty_system()
        .openpty(PtySize {
            rows: 32,
            cols: 120,
            pixel_width: 0,
            pixel_height: 0,
        })
        .map_err(|error| anyhow::anyhow!("Could not open a terminal for agy: {error}"))?;
    let mut reader = pty
        .master
        .try_clone_reader()
        .map_err(|error| anyhow::anyhow!("Could not read the agy terminal: {error}"))?;
    let mut child = pty
        .slave
        .spawn_command(command)
        .map_err(|error| anyhow::anyhow!("Could not start agy to check its account: {error}"))?;
    drop(pty.slave);
    std::thread::spawn(move || std::io::copy(&mut reader, &mut std::io::sink()));

    let deadline = Instant::now() + Duration::from_secs(12);
    let observed = loop {
        if let Ok(email) = std::fs::read_to_string(&identity) {
            break Some(email);
        }
        if Instant::now() >= deadline || !matches!(child.try_wait(), Ok(None)) {
            break std::fs::read_to_string(&identity).ok();
        }
        std::thread::sleep(Duration::from_millis(50));
    };

    if matches!(child.try_wait(), Ok(None)) {
        child
            .kill()
            .context("Could not close the agy account check")?;
        child
            .wait()
            .context("Could not wait for the agy account check to exit")?;
    }
    drop(pty.master);
    if let Some(email) = observed {
        return Ok(email);
    }
    bail!("agy did not report a signed-in email. Open agy and verify its Google login.")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(any(target_os = "linux", target_os = "macos"))]
    #[test]
    fn keyring_account_follows_the_session_marker() {
        let home = tempfile::tempdir().unwrap();
        assert_eq!(credential_account(home.path()).unwrap(), "antigravity");
        super::super::atomic::write_private(&home.path().join(UNIFIED_SESSION_MARKER), b"").unwrap();
        assert_eq!(credential_account(home.path()).unwrap(), "antigravity-unified");
    }

    #[cfg(any(target_os = "linux", target_os = "macos"))]
    #[test]
    fn login_status_requires_an_explicit_signed_in_email() {
        assert_eq!(
            signed_in_email("Signed in as Work@Example.org (Google OAuth).\n").as_deref(),
            Some("work@example.org")
        );
        for status in ["Signed out", "Last login: work@example.org", "Signed in as API key",
            "Signed in as a@@example.org", "Signed in as user@"] {
            assert_eq!(signed_in_email(status), None);
        }
    }

    #[test]
    fn quota_does_not_launch_cli_when_keychain_access_is_unavailable() {
        let result = read_usage_with(b"login", || anyhow::bail!("approval required"),
            || panic!("must not launch agy when Keychain access is blocked"));
        assert!(result.unwrap_err().to_string().contains("approval required"));
    }

    #[test]
    fn quota_rejects_a_login_changed_during_the_query() {
        let mut reads = 0;
        let result = read_usage_with(b"login", || {
            reads += 1;
            Ok(if reads == 1 { b"login".to_vec() } else { b"other".to_vec() })
        }, || Ok(AgyUsageInfo { email: None, gemini: None, claude_and_gpt: None }));
        assert!(result.unwrap_err().to_string().contains("changed while checking quota"));
        assert_eq!(reads, 2);
    }

    #[test]
    fn quota_is_bound_to_both_windows_of_the_selected_model_group() {
        let response = "Gemini Models\tWeekly Limit Remaining\t0%\t2026-12-14T17:41:17Z\nGemini Models\tFive Hour Limit Remaining\t72%\t\nClaude and GPT models\tWeekly Limit Remaining\t100%\t\nClaude and GPT models\tFive Hour Limit Remaining\t95%\t";
        let usage = |status, response| serde_json::json!({"status": status, "response": response});
        let output = usage("SUCCESS", response);
        let gemini = quota_windows(&output, AgyQuotaPool::Gemini).unwrap();
        assert_eq!(quota_remaining(&gemini), Some(0));
        assert_eq!(
            gemini.weekly.unwrap().reset_at.as_deref(),
            Some("2026-12-14T17:41:17+00:00")
        );
        assert_eq!(gemini.five_hour.unwrap().reset_at, None);
        let claude = quota_windows(&output, AgyQuotaPool::ClaudeAndGpt).unwrap();
        assert_eq!(quota_remaining(&claude), Some(95));
        assert!(quota_windows(&usage("ERROR", response), AgyQuotaPool::Gemini).is_none());
        let partial = quota_windows(
            &usage("SUCCESS", response.lines().next().unwrap()),
            AgyQuotaPool::Gemini,
        )
        .unwrap();
        assert_eq!(partial.weekly.as_ref().unwrap().remaining_percent, 0);
        assert_eq!(quota_remaining(&partial), None);
    }

    #[test]
    fn disabled_five_hour_limit_keeps_the_reported_weekly_quota() {
        let output = serde_json::json!({"status":"SUCCESS","response":
            "Gemini Models\tWeekly Limit Remaining\t0%\t2026-12-13T14:15:27Z\nGemini Models\tFive Hour Limit Remaining\tdisabled\t"});
        let group = quota_windows(&output, AgyQuotaPool::Gemini).unwrap();
        assert_eq!(group.weekly.unwrap().remaining_percent, 0);
        assert!(group.five_hour.is_none());
    }

    #[test]
    fn reads_only_an_explicit_signed_in_email() {
        assert_eq!(
            email_from_status(&serde_json::json!({
                "email": " Work@Example.com ", "conversation_title": "private"
            }))
            .as_deref(),
            Some("work@example.com")
        );
        assert!(email_from_status(&serde_json::json!({"email": "Gemini API key"})).is_none());
        assert!(email_from_status(&serde_json::json!({"title": "work@example.com"})).is_none());
    }
}
