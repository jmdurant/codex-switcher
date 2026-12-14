//! Process detection commands

use std::process::Command;

#[cfg(any(unix, windows, test))]
use anyhow::Context;

#[cfg(unix)]
use std::collections::HashMap;

#[cfg(any(unix, windows, test))]
use std::collections::HashSet;

#[cfg(windows)]
use std::os::windows::process::CommandExt;

#[cfg(windows)]
pub(crate) const CREATE_NO_WINDOW: u32 = 0x08000000;

/// `powershell.exe` is resolved by absolute path because some systems do not
/// have `System32\WindowsPowerShell\v1.0` on `PATH` (e.g. PowerShell 7-only
/// setups), which makes a bare `powershell.exe` spawn fail.
#[cfg(windows)]
pub(crate) fn windows_powershell_command() -> Command {
    let absolute = std::env::var_os("SystemRoot")
        .map(|root| {
            std::path::PathBuf::from(root)
                .join("System32")
                .join("WindowsPowerShell")
                .join("v1.0")
                .join("powershell.exe")
        })
        .filter(|path| path.is_file());

    match absolute {
        Some(path) => Command::new(path),
        None => Command::new("powershell.exe"),
    }
}

/// Same PATH caveat as [`windows_powershell_command`], for tools that live
/// directly in `System32` (`tasklist`, `taskkill`, `cmd`).
#[cfg(windows)]
pub(crate) fn windows_system32_command(executable: &str) -> Command {
    let absolute = std::env::var_os("SystemRoot")
        .map(|root| {
            std::path::PathBuf::from(root)
                .join("System32")
                .join(executable)
        })
        .filter(|path| path.is_file());

    match absolute {
        Some(path) => Command::new(path),
        None => Command::new(executable),
    }
}

#[cfg(any(windows, test))]
#[derive(Debug, Clone, serde::Deserialize)]
#[serde(rename_all = "PascalCase")]
struct WindowsCodexProcess {
    name: String,
    process_id: u32,
    parent_process_id: u32,
    #[serde(default)]
    command_line: String,
    #[serde(default)]
    executable_path: String,
    #[serde(default)]
    main_window_title: String,
}

/// Information about running Codex processes
#[derive(Debug, Clone, serde::Serialize)]
pub struct CodexProcessInfo {
    /// Number of active Codex app instances
    pub count: usize,
    /// Number of ignored background/stale Codex-related processes
    pub background_count: usize,
    /// Whether switching is allowed (no active Codex app instances)
    pub can_switch: bool,
    /// Process IDs of active Codex app instances
    pub pids: Vec<u32>,
}

/// Summary of a force-close operation for active Codex processes.
#[derive(Debug, Clone, serde::Serialize)]
pub struct KillCodexProcessesResult {
    /// Number of active Codex sessions targeted before expanding child processes.
    pub targeted_count: usize,
    /// Process IDs that were successfully signalled for termination.
    pub killed_pids: Vec<u32>,
    /// Process IDs that could not be terminated.
    pub failed_pids: Vec<u32>,
}

#[cfg(unix)]
struct UnixProcessSnapshot {
    children_by_parent: HashMap<u32, Vec<u32>>,
    uid_by_pid: HashMap<u32, u32>,
}

const CODEX_RUNNING_SWITCH_BLOCKED_PREFIX: &str = "Cannot switch accounts while ";

/// Check for running Codex processes
#[tauri::command]
pub async fn check_codex_processes() -> Result<CodexProcessInfo, String> {
    let (pids, bg_count) = find_codex_processes().map_err(|e| e.to_string())?;
    let count = pids.len();

    Ok(CodexProcessInfo {
        count,
        background_count: bg_count,
        can_switch: count == 0,
        pids,
    })
}

pub(crate) fn ensure_codex_not_running() -> Result<(), String> {
    let (pids, _) = find_codex_processes().map_err(|e| e.to_string())?;

    if pids.is_empty() {
        return Ok(());
    }

    Err(format!(
        "{CODEX_RUNNING_SWITCH_BLOCKED_PREFIX}{} Codex process{} running",
        pids.len(),
        if pids.len() == 1 { " is" } else { "es are" }
    ))
}

pub(crate) fn is_codex_running_switch_block(error: &str) -> bool {
    error.starts_with(CODEX_RUNNING_SWITCH_BLOCKED_PREFIX)
}

/// Force-close active Codex processes that currently block account switching.
#[tauri::command]
pub async fn kill_codex_processes() -> Result<KillCodexProcessesResult, String> {
    tokio::task::spawn_blocking(kill_codex_processes_blocking)
        .await
        .map_err(|e| e.to_string())?
}

fn kill_codex_processes_blocking() -> Result<KillCodexProcessesResult, String> {
    kill_codex_processes_scoped(None)
}

#[cfg(target_os = "macos")]
pub(super) fn mac_start_us(pid: u32) -> Option<u64> {
    let mut info = std::mem::MaybeUninit::<libc::proc_bsdinfo>::uninit();
    let size = std::mem::size_of_val(&info) as i32;
    // proc_pidinfo fills the fixed-size structure. Reject partial reads.
    let info = unsafe {
        if libc::proc_pidinfo(pid.try_into().ok()?, libc::PROC_PIDTBSDINFO, 0,
            info.as_mut_ptr().cast(), size) != size { return None; }
        info.assume_init()
    };
    (info.pbi_pid == pid).then_some(info.pbi_start_tvsec * 1_000_000 + info.pbi_start_tvusec)
}

fn same_process(before: &Births, pid: u32) -> bool {
    before.get(&pid).is_some_and(|birth| Some(*birth) == process_birth(pid))
}

fn process_birth(pid: u32) -> Option<u64> {
    #[cfg(target_os = "macos")]
    { mac_start_us(pid) }
    #[cfg(target_os = "linux")]
    {
        std::fs::read_to_string(format!("/proc/{pid}/stat")).ok()?
            .rsplit_once(')')?.1.split_whitespace().nth(19)?.parse().ok()
    }
    #[cfg(windows)]
    { windows_process_creation_time_ms(pid)?.try_into().ok() }
}

type Births = std::collections::HashMap<u32, u64>;

pub(super) async fn codex_births() -> Result<Births, String> {
    tokio::task::spawn_blocking(|| {
        let (pids, _) = find_codex_processes().map_err(|e| e.to_string())?;
        Ok(pids.into_iter().filter_map(|pid| Some((pid, process_birth(pid)?))).collect())
    }).await.map_err(|e| e.to_string())?
}

pub(crate) async fn kill_captured_codex_processes(terminals: Vec<u32>, before: Births) -> Result<KillCodexProcessesResult, String> {
    tokio::task::spawn_blocking(move || kill_codex_processes_scoped(Some((&terminals, &before))))
        .await.map_err(|e|e.to_string())?
}

fn captured_process_roots(pids: Vec<u32>, mut covered: impl FnMut(u32) -> Result<bool, String>) -> Result<Vec<u32>, String> {
    let mut roots = Vec::new();
    for pid in pids { if covered(pid)? { roots.push(pid); } }
    Ok(roots)
}

pub(crate) async fn captured_codex_still_running(terminals: &[u32]) -> Result<bool, String> {
    let (pids, _) = find_codex_processes().map_err(|e| e.to_string())?;
    for pid in pids {
        if captured_terminals_cover(&[pid], terminals)? { return Ok(true); }
    }
    Ok(false)
}

fn kill_codex_processes_scoped(scope: Option<(&[u32], &Births)>) -> Result<KillCodexProcessesResult, String> {
    let (mut pids, _) = find_codex_processes().map_err(|e| e.to_string())?;
    if let Some((terminals, before)) = scope {
        // Account auth is shared, but interruption is limited to captured IDE roots.
        pids = captured_process_roots(pids, |pid| captured_terminals_cover(&[pid], terminals))?;
        for pid in &pids {
            if !same_process(before, *pid) {
                return Err("Codex changed during IDE capture. Retry the switch.".into());
            }
        }
    }
    let targeted_count = pids.len();
    let mut killed_pids = Vec::new();
    let mut failed_pids = Vec::new();

    #[cfg(target_os = "macos")]
    let mut admin_targets: Vec<u32> = Vec::new();

    #[cfg(unix)]
    let snapshot = read_unix_process_snapshot();

    #[cfg(unix)]
    let targets = expand_process_targets(&pids, snapshot.as_ref());

    #[cfg(windows)]
    let targets = expand_process_targets(&pids);

    #[cfg(target_os = "macos")]
    let current_uid = current_unix_uid();

    for pid in targets {
        #[cfg(target_os = "macos")]
        if snapshot
            .as_ref()
            .and_then(|snapshot| snapshot.uid_by_pid.get(&pid).copied())
            .zip(current_uid)
            .is_some_and(|(owner_uid, current_uid)| owner_uid != current_uid)
        {
            admin_targets.push(pid);
            continue;
        }

        if terminate_process(pid) {
            killed_pids.push(pid);
        } else {
            failed_pids.push(pid);
        }
    }

    #[cfg(target_os = "macos")]
    {
        admin_targets.extend(failed_pids.iter().copied());
        admin_targets.sort_unstable();
        admin_targets.dedup();

        let mut still_failed = Vec::new();
        if force_kill_processes_with_admin_privileges(&admin_targets) {
            for pid in admin_targets.iter().copied() {
                if process_exists(pid) {
                    still_failed.push(pid);
                } else if !killed_pids.contains(&pid) {
                    killed_pids.push(pid);
                }
            }
        } else {
            still_failed.extend(
                admin_targets
                    .iter()
                    .copied()
                    .filter(|pid| process_exists(*pid)),
            );
        }
        failed_pids = still_failed;
    }

    Ok(KillCodexProcessesResult {
        targeted_count,
        killed_pids,
        failed_pids,
    })
}

pub(super) fn captured_terminals_cover(pids: &[u32], terminals: &[u32]) -> Result<bool, String> {
    #[cfg(windows)]
    {
        let snapshot = windows_process_snapshot()?;
        let parents: std::collections::HashMap<u32, u32> = snapshot
            .into_iter()
            .map(|(pid, parent, _)| (pid, parent))
            .collect();
        return Ok(pids.iter().all(|pid| has_captured_ancestor(*pid, terminals, &parents)));
    }
    #[cfg(unix)]
    {
        let snapshot = read_unix_process_snapshot().ok_or("Could not verify captured process ancestry")?;
        let covered = expand_process_targets(terminals,Some(&snapshot));
        return Ok(pids.iter().all(|pid|covered.contains(pid)));
    }
    #[allow(unreachable_code)]
    Ok(false)
}

#[cfg(windows)]
pub(crate) fn windows_process_snapshot() -> Result<Vec<(u32, u32, String)>, String> {
    use windows_sys::Win32::Foundation::{CloseHandle, GetLastError, ERROR_NO_MORE_FILES, INVALID_HANDLE_VALUE};
    use windows_sys::Win32::System::Diagnostics::ToolHelp::{
        CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W,
        TH32CS_SNAPPROCESS,
    };

    unsafe {
        let snapshot = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
        if snapshot == INVALID_HANDLE_VALUE || snapshot.is_null() {
            return Err("Could not snapshot Windows processes".into());
        }
        let mut entry: PROCESSENTRY32W = std::mem::zeroed();
        entry.dwSize = std::mem::size_of::<PROCESSENTRY32W>() as u32;
        let mut result = Vec::new();
        if Process32FirstW(snapshot, &mut entry) != 0 {
            loop {
                let len = entry
                    .szExeFile
                    .iter()
                    .position(|&ch| ch == 0)
                    .unwrap_or(entry.szExeFile.len());
                let name = String::from_utf16_lossy(&entry.szExeFile[..len]);
                result.push((entry.th32ProcessID, entry.th32ParentProcessID, name));
                if Process32NextW(snapshot, &mut entry) == 0 {
                    break;
                }
            }
        }
        let error = GetLastError();
        CloseHandle(snapshot);
        if result.is_empty() || error != ERROR_NO_MORE_FILES {
            return Err(format!("Incomplete Windows process snapshot (error {error})"));
        }
        Ok(result)
    }
}

#[cfg(windows)]
pub(crate) fn windows_process_creation_time_ms(pid: u32) -> Option<i64> {
    use windows_sys::Win32::Foundation::{CloseHandle, FILETIME};
    use windows_sys::Win32::System::Threading::{
        GetProcessTimes, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION,
    };

    unsafe {
        let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
        if handle.is_null() {
            return None;
        }
        let mut creation: FILETIME = std::mem::zeroed();
        let mut exit: FILETIME = std::mem::zeroed();
        let mut kernel: FILETIME = std::mem::zeroed();
        let mut user: FILETIME = std::mem::zeroed();
        let ok = GetProcessTimes(handle, &mut creation, &mut exit, &mut kernel, &mut user);
        CloseHandle(handle);
        if ok == 0 {
            return None;
        }
        let ft = ((creation.dwHighDateTime as u64) << 32) | (creation.dwLowDateTime as u64);
        let unix_ms = (ft / 10_000).checked_sub(11_644_473_600_000)?;
        i64::try_from(unix_ms).ok()
    }
}

#[cfg(any(windows,test))]
fn has_captured_ancestor(mut pid: u32, terminals: &[u32], parents: &std::collections::HashMap<u32,u32>) -> bool {
    let mut seen = HashSet::new();
    while seen.insert(pid) {
        if terminals.contains(&pid) { return true; }
        let Some(parent) = parents.get(&pid) else { return false; };
        pid = *parent;
    }
    false
}

#[cfg(unix)]
fn expand_process_targets(root_pids: &[u32], snapshot: Option<&UnixProcessSnapshot>) -> Vec<u32> {
    let mut targets = Vec::new();
    let mut visited = HashSet::new();

    if let Some(snapshot) = snapshot {
        for root_pid in root_pids {
            let mut stack = snapshot
                .children_by_parent
                .get(root_pid)
                .cloned()
                .unwrap_or_default();
            while let Some(pid) = stack.pop() {
                if !visited.insert(pid) {
                    continue;
                }
                targets.push(pid);

                if let Some(children) = snapshot.children_by_parent.get(&pid) {
                    stack.extend(children.iter().copied());
                }
            }
        }
    }

    for root_pid in root_pids {
        if visited.insert(*root_pid) {
            targets.push(*root_pid);
        }
    }

    targets
}

#[cfg(windows)]
fn expand_process_targets(root_pids: &[u32]) -> Vec<u32> {
    root_pids.to_vec()
}

#[cfg(unix)]
fn read_unix_process_snapshot() -> Option<UnixProcessSnapshot> {
    let output = Command::new("ps")
        .args(["-axo", "pid=,ppid=,uid="])
        .output()
        .ok()?;

    let stdout = String::from_utf8_lossy(&output.stdout);
    let mut children_by_parent = HashMap::new();
    let mut uid_by_pid = HashMap::new();

    for line in stdout.lines() {
        let mut parts = line.split_whitespace();
        let Some(pid_str) = parts.next() else {
            continue;
        };
        let Some(ppid_str) = parts.next() else {
            continue;
        };
        let Some(uid_str) = parts.next() else {
            continue;
        };
        let (Ok(pid), Ok(ppid), Ok(uid)) = (
            pid_str.parse::<u32>(),
            ppid_str.parse::<u32>(),
            uid_str.parse::<u32>(),
        ) else {
            continue;
        };

        children_by_parent
            .entry(ppid)
            .or_insert_with(Vec::new)
            .push(pid);
        uid_by_pid.insert(pid, uid);
    }

    Some(UnixProcessSnapshot {
        children_by_parent,
        uid_by_pid,
    })
}

/// Ask an interactive Codex process to exit cleanly before falling back to a
/// hard kill. Codex's terminal UI enables mouse reporting and alternate-screen
/// mode; SIGKILL skips its cleanup and can leave those modes enabled in the
/// integrated terminal, which causes raw sequences such as `35;53;7M` to be
/// echoed after the account switch.
pub(super) fn terminate_process(pid: u32) -> bool {
    #[cfg(unix)]
    {
        let graceful = Command::new("/bin/kill")
            .arg("-TERM")
            .arg(pid.to_string())
            .status()
            .map(|status| status.success())
            .unwrap_or(false);
        if graceful || !process_exists(pid) {
            for _ in 0..10 {
                if !process_exists(pid) {
                    return true;
                }
                std::thread::sleep(std::time::Duration::from_millis(50));
            }
            if !process_exists(pid) {
                return true;
            }
        }

        let killed = Command::new("/bin/kill")
            .arg("-KILL")
            .arg(pid.to_string())
            .status()
            .map(|status| status.success())
            .unwrap_or(false);
        return killed || !process_exists(pid);
    }

    #[cfg(windows)]
    {
        let graceful = windows_system32_command("taskkill.exe")
            .creation_flags(CREATE_NO_WINDOW)
            .args(["/T", "/PID", &pid.to_string()])
            .status()
            .map(|status| status.success())
            .unwrap_or(false);
        if graceful || !process_exists(pid) {
            for _ in 0..10 {
                if !process_exists(pid) {
                    return true;
                }
                std::thread::sleep(std::time::Duration::from_millis(50));
            }
            if !process_exists(pid) {
                return true;
            }
        }

        let killed = windows_system32_command("taskkill.exe")
            .creation_flags(CREATE_NO_WINDOW)
            .args(["/F", "/T", "/PID", &pid.to_string()])
            .status()
            .map(|status| status.success())
            .unwrap_or(false);
        return killed || !process_exists(pid);
    }

    #[allow(unreachable_code)]
    false
}

#[cfg(target_os = "macos")]
fn force_kill_processes_with_admin_privileges(pids: &[u32]) -> bool {
    if pids.is_empty() {
        return true;
    }

    let pid_args = pids
        .iter()
        .map(u32::to_string)
        .collect::<Vec<_>>()
        .join(" ");
    let script = format!(
        r#"do shell script "for pid in {pid_args}; do /bin/kill -9 \"$pid\" 2>/dev/null || true; done" with administrator privileges with prompt "AI Account Switcher needs permission to force close sudo/root Codex processes.""#
    );

    Command::new("/usr/bin/osascript")
        .arg("-e")
        .arg(script)
        .status()
        .map(|status| status.success())
        .unwrap_or(false)
}

#[cfg(target_os = "macos")]
fn current_unix_uid() -> Option<u32> {
    Command::new("id")
        .arg("-u")
        .output()
        .ok()
        .and_then(|output| {
            if output.status.success() {
                String::from_utf8_lossy(&output.stdout)
                    .trim()
                    .parse::<u32>()
                    .ok()
            } else {
                None
            }
        })
}

pub(super) fn process_exists(pid: u32) -> bool {
    #[cfg(unix)]
    {
        return Command::new("ps")
            .arg("-p")
            .arg(pid.to_string())
            .args(["-o", "pid="])
            .output()
            .map(|output| {
                output.status.success()
                    && String::from_utf8_lossy(&output.stdout)
                        .split_whitespace()
                        .any(|value| value == pid.to_string())
            })
            .unwrap_or(false);
    }

    #[cfg(windows)]
    {
        use windows_sys::Win32::Foundation::{CloseHandle, GetLastError, ERROR_ACCESS_DENIED, STILL_ACTIVE};
        use windows_sys::Win32::System::Threading::{
            GetExitCodeProcess, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION,
        };

        unsafe {
            let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
            if handle.is_null() {
                return GetLastError() == ERROR_ACCESS_DENIED;
            }
            let mut exit_code: u32 = 0;
            let ok = GetExitCodeProcess(handle, &mut exit_code);
            CloseHandle(handle);
            return ok != 0 && exit_code == STILL_ACTIVE as u32;
        }
    }

    #[allow(unreachable_code)]
    false
}

/// Find all running codex processes. Returns (active_pids, background_count)
fn find_codex_processes() -> anyhow::Result<(Vec<u32>, usize)> {
    #[cfg(unix)]
    {
        let mut pids = Vec::new();
        let mut bg_count = 0;
        let process_names = read_unix_process_names()?;

        // Include TTY so we can distinguish interactive CLI sessions from
        // background helper processes such as lingering app-server instances.
        let output = Command::new("ps")
            .args(["-axo", "pid=,tty=,command="])
            .output()
            .context("Failed to check for running Codex processes")?;

        anyhow::ensure!(
            output.status.success(),
            "Failed to check for running Codex processes: ps exited with {}",
            output.status
        );

        {
            let stdout = String::from_utf8_lossy(&output.stdout);
            for line in stdout.lines() {
                let line = line.trim();
                if line.is_empty() {
                    continue;
                }

                let mut parts = line.splitn(2, char::is_whitespace);
                let Some(pid_str) = parts.next() else {
                    continue;
                };
                let Some(rest) = parts.next() else {
                    continue;
                };
                let mut parts = rest.trim_start().splitn(2, char::is_whitespace);
                let tty = parts.next().unwrap_or("");
                // Preserve spaces inside app bundle paths for Info.plist lookup.
                let command = parts.next().unwrap_or("").trim_start();
                if command.is_empty() {
                    continue;
                }

                let Ok(pid) = pid_str.parse::<u32>() else {
                    continue;
                };

                let lowercase_command = command.to_ascii_lowercase();
                let is_switcher = lowercase_command.contains("codex-switcher");

                if is_switcher {
                    continue;
                }

                // macOS app bundle paths can contain spaces (`Codex Helper.app`), so
                // splitting on whitespace can turn helper processes into false
                // positives for the main `Codex` app. Detect by full command shape
                // instead of relying on the first token.
                let process_name = process_names.get(&pid).map(String::as_str);
                let is_codex_cli = is_unix_codex_cli_process(command, process_name);
                #[cfg(target_os = "macos")]
                let bundle_identifier = read_macos_app_bundle_identifier(&command, process_name);
                #[cfg(not(target_os = "macos"))]
                let bundle_identifier: Option<String> = None;
                let is_codex_desktop = is_macos_codex_desktop_process(
                    &command,
                    process_name,
                    bundle_identifier.as_deref(),
                );

                if !is_codex_cli && !is_codex_desktop {
                    continue;
                }

                if pid == std::process::id() || pids.contains(&pid) {
                    continue;
                }

                let is_ide_plugin = is_ide_plugin_process(&lowercase_command);
                let is_app_server = lowercase_command.contains("codex app-server");
                let has_tty = tty != "??" && tty != "?";

                if is_ide_plugin || is_app_server {
                    bg_count += 1;
                    continue;
                }

                if is_codex_desktop || has_tty {
                    pids.push(pid);
                } else {
                    // Headless or orphaned codex processes should not block switching.
                    bg_count += 1;
                }
            }
        }

        pids.sort_unstable();
        pids.dedup();

        return Ok((pids, bg_count));
    }

    #[cfg(windows)]
    {
        return find_windows_codex_processes();
    }

    #[allow(unreachable_code)]
    Ok((Vec::new(), 0))
}

#[cfg(unix)]
fn read_unix_process_names() -> anyhow::Result<HashMap<u32, String>> {
    let output = Command::new("ps")
        .args(["-axo", "pid=,ucomm="])
        .output()
        .context("Failed to read process names")?;
    anyhow::ensure!(
        output.status.success(),
        "Failed to read process names: ps exited with {}",
        output.status
    );

    Ok(String::from_utf8_lossy(&output.stdout)
        .lines()
        .filter_map(|line| {
            let mut parts = line.trim().splitn(2, char::is_whitespace);
            let pid = parts.next()?.parse::<u32>().ok()?;
            let name = parts.next()?.trim();
            (!name.is_empty()).then(|| (pid, name.to_string()))
        })
        .collect())
}

#[cfg(unix)]
fn is_unix_codex_cli_process(command: &str, process_name: Option<&str>) -> bool {
    // ucomm identifies the executable even when its installation path has spaces.
    // Prefer it to argv so another command mentioning codex cannot match.
    match process_name {
        Some(name) => name == "codex",
        None => {
            let executable = command.split_whitespace().next().unwrap_or("");
            executable == "codex" || executable.ends_with("/codex")
        }
    }
}

#[cfg(unix)]
fn is_macos_codex_desktop_process(
    command: &str,
    process_name: Option<&str>,
    bundle_identifier: Option<&str>,
) -> bool {
    #[cfg(not(target_os = "macos"))]
    let _ = bundle_identifier;

    const LEGACY_EXECUTABLE_SUFFIX: &str = "/Codex.app/Contents/MacOS/Codex";
    #[cfg(target_os = "macos")]
    const CURRENT_EXECUTABLE_SUFFIX: &str = "/ChatGPT.app/Contents/MacOS/ChatGPT";
    #[cfg(target_os = "macos")]
    const CODEX_BUNDLE_IDENTIFIER: &str = "com.openai.codex";

    let executable_suffix = match process_name {
        Some("Codex") => LEGACY_EXECUTABLE_SUFFIX,
        #[cfg(target_os = "macos")]
        Some("ChatGPT") if bundle_identifier == Some(CODEX_BUNDLE_IDENTIFIER) => {
            CURRENT_EXECUTABLE_SUFFIX
        }
        _ => return false,
    };

    command.find(executable_suffix).is_some_and(|index| {
        command[index + executable_suffix.len()..]
            .chars()
            .next()
            .is_none_or(char::is_whitespace)
    })
}

#[cfg(target_os = "macos")]
fn read_macos_app_bundle_identifier(command: &str, process_name: Option<&str>) -> Option<String> {
    const APP_BUNDLE_SUFFIX: &str = "/ChatGPT.app";
    const EXECUTABLE_SUFFIX: &str = "/ChatGPT.app/Contents/MacOS/ChatGPT";

    if process_name != Some("ChatGPT") {
        return None;
    }

    let executable_index = command.find(EXECUTABLE_SUFFIX)?;
    let executable_end = executable_index + EXECUTABLE_SUFFIX.len();
    if command[executable_end..]
        .chars()
        .next()
        .is_some_and(|character| !character.is_whitespace())
    {
        return None;
    }

    let bundle_end = executable_index + APP_BUNDLE_SUFFIX.len();
    let info_plist = std::path::Path::new(&command[..bundle_end]).join("Contents/Info.plist");
    let value = plist::Value::from_file(info_plist).ok()?;

    value
        .as_dictionary()?
        .get("CFBundleIdentifier")?
        .as_string()
        .map(str::to_owned)
}

#[cfg(windows)]
fn find_windows_codex_processes() -> anyhow::Result<(Vec<u32>, usize)> {
    // tasklist counts every Electron helper (`--type=gpu-process`, crashpad, renderer, etc.),
    // which inflates the badge and incorrectly blocks switching. Use PowerShell so we can inspect
    // the command line and only count live top-level app instances.
    const POWERSHELL_SCRIPT: &str = r#"
$windowTitles = @{}
Get-Process -Name Codex,ChatGPT -ErrorAction SilentlyContinue | ForEach-Object {
  $windowTitles[[uint32]$_.Id] = $_.MainWindowTitle
}

Get-CimInstance Win32_Process |
  Where-Object { $_.Name -ieq 'Codex.exe' -or $_.Name -ieq 'ChatGPT.exe' } |
  ForEach-Object {
    [PSCustomObject]@{
      Name = $_.Name
      ProcessId = [uint32]$_.ProcessId
      ParentProcessId = [uint32]$_.ParentProcessId
      CommandLine = if ($_.CommandLine) { $_.CommandLine } else { '' }
      ExecutablePath = if ($_.ExecutablePath) { $_.ExecutablePath } else { '' }
      MainWindowTitle = if ($windowTitles.ContainsKey([uint32]$_.ProcessId)) {
        [string]$windowTitles[[uint32]$_.ProcessId]
      } else {
        ''
      }
    }
  } |
  ConvertTo-Json -Compress
"#;

    let output = windows_powershell_command()
        .creation_flags(CREATE_NO_WINDOW)
        .args([
            "-NoProfile",
            "-NonInteractive",
            "-Command",
            POWERSHELL_SCRIPT,
        ])
        .output()
        .context("failed to query Windows process list")?;

    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        anyhow::bail!("PowerShell process query failed: {}", stderr.trim());
    }

    let stdout = String::from_utf8_lossy(&output.stdout);
    let processes = parse_windows_codex_processes(&stdout)?;

    Ok(classify_windows_codex_processes(&processes))
}

#[cfg(any(windows, test))]
fn classify_windows_codex_processes(processes: &[WindowsCodexProcess]) -> (Vec<u32>, usize) {
    let mut active_pids = Vec::new();
    let mut ignored_count = 0;

    for process in processes
        .iter()
        .filter(|process| is_windows_codex_root_process(process))
    {
        let command = process.command_line.to_ascii_lowercase();
        if is_ide_plugin_process(&command) {
            ignored_count += 1;
            continue;
        }

        let has_window = !process.main_window_title.trim().is_empty();
        let has_renderer =
            windows_has_descendant_matching(process.process_id, processes, |child| {
                child
                    .command_line
                    .to_ascii_lowercase()
                    .contains("--type=renderer")
            });
        let has_app_server =
            windows_has_descendant_matching(process.process_id, processes, |child| {
                let command = normalize_windows_path(&child.command_line);
                command.contains("resources\\codex.exe") && command.contains("app-server")
            });

        if has_window || has_renderer || has_app_server {
            active_pids.push(process.process_id);
            continue;
        }

        // The markers above only exist for the Electron desktop app. A CLI
        // session (npm/standalone codex.exe running in a terminal) has no
        // window title and no helper children, so it must be detected by
        // install location instead: desktop builds live under the app
        // installer/package directories, while a codex.exe anywhere else is a
        // live CLI process that should block switching.
        if is_windows_codex_cli_process(process) && !command.contains("app-server") {
            active_pids.push(process.process_id);
        } else {
            // Ignore stale helper trees left behind after the window has already closed.
            ignored_count += 1;
        }
    }

    active_pids.sort_unstable();
    active_pids.dedup();

    (active_pids, ignored_count)
}

#[cfg(any(windows, test))]
fn parse_windows_codex_processes(stdout: &str) -> anyhow::Result<Vec<WindowsCodexProcess>> {
    let trimmed = stdout.trim();
    if trimmed.is_empty() {
        return Ok(Vec::new());
    }

    let value: serde_json::Value =
        serde_json::from_str(trimmed).context("failed to parse Windows process JSON")?;

    match value {
        serde_json::Value::Array(values) => values
            .into_iter()
            .map(|value| {
                serde_json::from_value(value)
                    .context("failed to deserialize Windows Codex process entry")
            })
            .collect(),
        value => Ok(vec![serde_json::from_value(value)
            .context("failed to deserialize Windows Codex process entry")?]),
    }
}

#[cfg(any(windows, test))]
fn is_windows_codex_root_process(process: &WindowsCodexProcess) -> bool {
    let name = process.name.to_ascii_lowercase();
    let command = normalize_windows_path(&process.command_line);

    if command.contains("codex-switcher") || command.contains("--type=") {
        return false;
    }

    if name == "codex.exe" {
        let executable_path = normalize_windows_path(&process.executable_path);
        return !command.contains("resources\\codex.exe")
            && !executable_path.contains("resources\\codex.exe");
    }

    name == "chatgpt.exe" && is_windows_codex_package_chatgpt_process(process)
}

#[cfg(any(windows, test))]
fn is_windows_codex_cli_process(process: &WindowsCodexProcess) -> bool {
    if !process.name.eq_ignore_ascii_case("codex.exe") {
        return false;
    }

    let executable_path = normalize_windows_path(&process.executable_path);
    let command = normalize_windows_path(&process.command_line);
    let is_desktop_install =
        |value: &str| value.contains("\\programs\\codex\\") || value.contains("\\windowsapps\\");

    !is_desktop_install(&executable_path) && !is_desktop_install(&command)
}

#[cfg(any(windows, test))]
fn is_windows_codex_package_chatgpt_process(process: &WindowsCodexProcess) -> bool {
    let executable_path = process.executable_path.trim();
    if !executable_path.is_empty() {
        return is_windows_codex_package_chatgpt_path(executable_path);
    }

    windows_command_executable_path(&process.command_line)
        .is_some_and(is_windows_codex_package_chatgpt_path)
}

#[cfg(any(windows, test))]
fn is_windows_codex_package_chatgpt_path(path: &str) -> bool {
    let normalized = normalize_windows_path(path.trim().trim_matches('"'));
    let Some(package_path) = normalized.strip_suffix("\\app\\chatgpt.exe") else {
        return false;
    };
    let mut components = package_path.rsplit('\\');
    let Some(package_name) = components.next() else {
        return false;
    };
    let Some(package_parent) = components.next() else {
        return false;
    };

    package_parent == "windowsapps"
        && package_name.starts_with("openai.codex_")
        && package_name.ends_with("__2p2nqsd0c76g0")
}

#[cfg(any(windows, test))]
fn windows_command_executable_path(command: &str) -> Option<&str> {
    let command = command.trim_start();
    if let Some(quoted) = command.strip_prefix('"') {
        return quoted
            .split_once('"')
            .map(|(path, _)| path)
            .filter(|path| !path.is_empty());
    }

    command.split_whitespace().next()
}

#[cfg(any(windows, test))]
fn normalize_windows_path(value: &str) -> String {
    value.replace('/', "\\").to_ascii_lowercase()
}

#[cfg(any(unix, windows, test))]
fn is_ide_plugin_process(command: &str) -> bool {
    command.contains(".antigravity")
        || command.contains("openai.chatgpt")
        || command.contains(".vscode")
}

#[cfg(test)]
mod tests {
    use super::captured_process_roots;

    #[test]
    fn codex_capture_rejects_missing_or_reused_process_ids() {
        let pid = std::process::id();
        let birth = super::process_birth(pid).unwrap();
        assert!(birth > 0);
        assert!(super::same_process(&super::Births::from([(pid, birth)]), pid));
        assert!(!super::same_process(&super::Births::from([(pid, birth - 1)]), pid));
        assert!(!super::same_process(&super::Births::new(), pid));
    }

    #[test]
    fn scoped_switch_leaves_uncaptured_processes_running() {
        assert_eq!(captured_process_roots(vec![10,20,30], |pid| Ok(pid == 20)).unwrap(), vec![20]);
        assert!(captured_process_roots(vec![10], |_| Ok(false)).unwrap().is_empty());
        assert!(captured_process_roots(vec![10,20], |pid| if pid == 20 {Err("ancestry unavailable".into())} else {Ok(true)}).is_err());
    }

    #[test]
    fn agent_interruption_requires_each_process_to_belong_to_a_captured_terminal() {
        let parents=std::collections::HashMap::from([(10,1),(20,10),(30,20),(40,1),(50,51),(51,50)]);
        assert!(super::has_captured_ancestor(30,&[10],&parents));
        assert!(!super::has_captured_ancestor(40,&[10],&parents));
        assert!(!super::has_captured_ancestor(99,&[10],&parents));
        assert!(!super::has_captured_ancestor(50,&[10],&parents));
    }
    #[cfg(unix)]
    use super::is_macos_codex_desktop_process;
    use super::{
        classify_windows_codex_processes, is_windows_codex_root_process,
        parse_windows_codex_processes, WindowsCodexProcess,
    };

    #[cfg(unix)]
    #[test]
    fn detects_cli_in_paths_with_spaces_without_matching_other_commands() {
        assert!(super::is_unix_codex_cli_process(
            "/Users/Test User/bin/codex resume --last",
            Some("codex")
        ));
        assert!(!super::is_unix_codex_cli_process(
            "/bin/sh -c /Users/Test User/bin/codex",
            Some("sh")
        ));
        assert!(!super::is_unix_codex_cli_process(
            "/Applications/Codex.app/Contents/MacOS/Codex",
            Some("Codex")
        ));
        assert!(super::is_unix_codex_cli_process(
            "/opt/homebrew/bin/codex",
            None
        ));
        assert!(!super::is_unix_codex_cli_process("echo codex", None));
    }

    fn windows_process(
        name: &str,
        process_id: u32,
        parent_process_id: u32,
        executable_path: &str,
        command_line: &str,
        main_window_title: &str,
    ) -> WindowsCodexProcess {
        WindowsCodexProcess {
            name: name.to_string(),
            process_id,
            parent_process_id,
            command_line: command_line.to_string(),
            executable_path: executable_path.to_string(),
            main_window_title: main_window_title.to_string(),
        }
    }

    #[cfg(unix)]
    #[test]
    fn detects_only_the_legacy_macos_codex_desktop_root_process() {
        assert!(is_macos_codex_desktop_process(
            "/Applications/Codex.app/Contents/MacOS/Codex",
            Some("Codex"),
            None
        ));
        assert!(is_macos_codex_desktop_process(
            "/Users/test/Applications With Spaces/Codex.app/Contents/MacOS/Codex --flag",
            Some("Codex"),
            None
        ));
        assert!(!is_macos_codex_desktop_process(
            "/Applications/Codex.app/Contents/Frameworks/Codex Framework.framework/Helpers/Codex (Service).app/Contents/MacOS/Codex (Service) --type=gpu-process",
            Some("Codex (Service)"),
            None
        ));
        assert!(!is_macos_codex_desktop_process(
            "/Applications/Codex.app/Contents/Frameworks/Codex Framework.framework/Helpers/Codex (Renderer).app/Contents/MacOS/Codex (Renderer) --type=renderer",
            Some("Codex (Renderer)"),
            None
        ));
        assert!(!is_macos_codex_desktop_process(
            "/Applications/Codex.app/Contents/Resources/codex app-server",
            Some("codex"),
            None
        ));
        assert!(!is_macos_codex_desktop_process(
            "/Applications/Codex.app/Contents/Frameworks/Codex Framework.framework/Helpers/Codex (Renderer).app/Contents/MacOS/Codex (Renderer) --app-executable /Applications/Codex.app/Contents/MacOS/Codex --type=renderer",
            Some("Codex (Renderer)"),
            None
        ));
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn detects_only_the_current_macos_codex_desktop_root_process() {
        assert!(is_macos_codex_desktop_process(
            "/Applications/ChatGPT.app/Contents/MacOS/ChatGPT",
            Some("ChatGPT"),
            Some("com.openai.codex")
        ));
        assert!(is_macos_codex_desktop_process(
            "/Users/test/Applications With Spaces/ChatGPT.app/Contents/MacOS/ChatGPT --flag",
            Some("ChatGPT"),
            Some("com.openai.codex")
        ));
        assert!(!is_macos_codex_desktop_process(
            "/Applications/ChatGPT.app/Contents/MacOS/ChatGPT",
            Some("ChatGPT"),
            Some("com.openai.chat")
        ));
        assert!(!is_macos_codex_desktop_process(
            "/Applications/ChatGPT.app/Contents/MacOS/ChatGPT",
            Some("ChatGPT"),
            None
        ));
        assert!(!is_macos_codex_desktop_process(
            "/Applications/ChatGPT.app/Contents/MacOS/ChatGPT",
            Some("Codex"),
            Some("com.openai.codex")
        ));
        assert!(!is_macos_codex_desktop_process(
            "/Applications/ChatGPT.app/Contents/Frameworks/Codex Framework.framework/Helpers/Codex (Renderer).app/Contents/MacOS/Codex (Renderer) --app-executable /Applications/ChatGPT.app/Contents/MacOS/ChatGPT --type=renderer",
            Some("Codex (Renderer)"),
            Some("com.openai.codex")
        ));
    }

    #[test]
    fn parses_legacy_and_current_windows_process_snapshots() {
        let processes = parse_windows_codex_processes(
            r#"[
                {"Name":"Codex.exe","ProcessId":10,"ParentProcessId":1,"CommandLine":"Codex.exe","MainWindowTitle":"Codex"},
                {"Name":"ChatGPT.exe","ProcessId":20,"ParentProcessId":1,"CommandLine":"ChatGPT.exe","ExecutablePath":"C:\\Program Files\\WindowsApps\\OpenAI.Codex_26.707.3748.0_x64__2p2nqsd0c76g0\\app\\ChatGPT.exe","MainWindowTitle":"Codex"}
            ]"#,
        )
        .expect("legacy and current process snapshots should parse");

        assert_eq!(processes.len(), 2);
        assert_eq!(processes[0].name, "Codex.exe");
        assert!(processes[0].executable_path.is_empty());
        assert_eq!(processes[1].name, "ChatGPT.exe");
        assert!(processes[1].executable_path.ends_with(r"\app\ChatGPT.exe"));
    }

    #[test]
    fn parses_single_windows_process_snapshot() {
        let processes = parse_windows_codex_processes(
            r#"{"Name":"Codex.exe","ProcessId":10,"ParentProcessId":1,"CommandLine":"Codex.exe","MainWindowTitle":"Codex"}"#,
        )
        .expect("single process snapshot should parse");

        assert_eq!(processes.len(), 1);
        assert_eq!(processes[0].process_id, 10);
    }

    #[test]
    fn windows_root_detection_supports_legacy_and_current_packages() {
        let legacy_root = windows_process(
            "Codex.exe",
            10,
            1,
            r"C:\Users\test\AppData\Local\Programs\Codex\Codex.exe",
            r#""C:\Users\test\AppData\Local\Programs\Codex\Codex.exe""#,
            "Codex",
        );
        let current_root = windows_process(
            "ChatGPT.exe",
            20,
            1,
            r"C:\Program Files\WindowsApps\OpenAI.Codex_26.707.3748.0_x64__2p2nqsd0c76g0\app\ChatGPT.exe",
            r#""C:\Program Files\WindowsApps\OpenAI.Codex_26.707.3748.0_x64__2p2nqsd0c76g0\app\ChatGPT.exe""#,
            "Codex",
        );
        let current_root_from_command = windows_process(
            "ChatGPT.exe",
            21,
            1,
            "",
            r#""D:\WindowsApps\OpenAI.Codex_26.707.9999.0_arm64__2p2nqsd0c76g0\app\ChatGPT.exe" --flag"#,
            "Codex",
        );

        assert!(is_windows_codex_root_process(&legacy_root));
        assert!(is_windows_codex_root_process(&current_root));
        assert!(is_windows_codex_root_process(&current_root_from_command));
    }

    #[test]
    fn windows_root_detection_rejects_helpers_backends_and_unrelated_chatgpt() {
        let bundled_backend = windows_process(
            "Codex.exe",
            30,
            20,
            r"C:\Program Files\WindowsApps\OpenAI.Codex_26.707.3748.0_x64__2p2nqsd0c76g0\app\resources\codex.exe",
            "",
            "",
        );
        let packaged_renderer = windows_process(
            "ChatGPT.exe",
            31,
            20,
            r"C:\Program Files\WindowsApps\OpenAI.Codex_26.707.3748.0_x64__2p2nqsd0c76g0\app\ChatGPT.exe",
            r#""C:\Program Files\WindowsApps\OpenAI.Codex_26.707.3748.0_x64__2p2nqsd0c76g0\app\ChatGPT.exe" --type=renderer"#,
            "",
        );
        let unrelated_chatgpt = windows_process(
            "ChatGPT.exe",
            32,
            1,
            r"C:\Program Files\WindowsApps\OpenAI.ChatGPT_26.707.3748.0_x64__2p2nqsd0c76g0\app\ChatGPT.exe",
            r#""C:\Program Files\WindowsApps\OpenAI.ChatGPT_26.707.3748.0_x64__2p2nqsd0c76g0\app\ChatGPT.exe""#,
            "ChatGPT",
        );
        let wrong_publisher = windows_process(
            "ChatGPT.exe",
            33,
            1,
            r"C:\Program Files\WindowsApps\OpenAI.Codex_26.707.3748.0_x64__notcodex\app\ChatGPT.exe",
            "",
            "Codex",
        );
        let lookalike_outside_windows_apps = windows_process(
            "ChatGPT.exe",
            34,
            1,
            r"C:\Temp\OpenAI.Codex_26.707.3748.0_x64__2p2nqsd0c76g0\app\ChatGPT.exe",
            "",
            "Codex",
        );
        let spoofed_argument = windows_process(
            "ChatGPT.exe",
            35,
            1,
            "",
            r#""C:\Program Files\ChatGPT\ChatGPT.exe" --inspect "C:\Program Files\WindowsApps\OpenAI.Codex_26.707.3748.0_x64__2p2nqsd0c76g0\app\ChatGPT.exe""#,
            "ChatGPT",
        );

        assert!(!is_windows_codex_root_process(&bundled_backend));
        assert!(!is_windows_codex_root_process(&packaged_renderer));
        assert!(!is_windows_codex_root_process(&unrelated_chatgpt));
        assert!(!is_windows_codex_root_process(&wrong_publisher));
        assert!(!is_windows_codex_root_process(
            &lookalike_outside_windows_apps
        ));
        assert!(!is_windows_codex_root_process(&spoofed_argument));
    }

    #[test]
    fn classifies_legacy_and_current_windows_trees_by_root_pid() {
        let processes = vec![
            windows_process(
                "Codex.exe",
                100,
                1,
                r"C:\Users\test\AppData\Local\Programs\Codex\Codex.exe",
                r#""C:\Users\test\AppData\Local\Programs\Codex\Codex.exe""#,
                "",
            ),
            windows_process(
                "Codex.exe",
                101,
                100,
                r"C:\Users\test\AppData\Local\Programs\Codex\Codex.exe",
                r#""C:\Users\test\AppData\Local\Programs\Codex\Codex.exe" --type=renderer"#,
                "",
            ),
            windows_process(
                "ChatGPT.exe",
                200,
                1,
                r"C:\Program Files\WindowsApps\OpenAI.Codex_26.707.3748.0_x64__2p2nqsd0c76g0\app\ChatGPT.exe",
                r#""C:\Program Files\WindowsApps\OpenAI.Codex_26.707.3748.0_x64__2p2nqsd0c76g0\app\ChatGPT.exe""#,
                "",
            ),
            windows_process(
                "Codex.exe",
                201,
                200,
                r"C:\Program Files\WindowsApps\OpenAI.Codex_26.707.3748.0_x64__2p2nqsd0c76g0\app\resources\codex.exe",
                r#""C:\Program Files\WindowsApps\OpenAI.Codex_26.707.3748.0_x64__2p2nqsd0c76g0\app\resources\codex.exe" app-server"#,
                "",
            ),
        ];

        assert_eq!(
            classify_windows_codex_processes(&processes),
            (vec![100, 200], 0)
        );
    }

    #[test]
    fn ignores_stale_legacy_and_current_windows_roots() {
        let processes = vec![
            windows_process(
                "Codex.exe",
                100,
                1,
                r"C:\Users\test\AppData\Local\Programs\Codex\Codex.exe",
                r#""C:\Users\test\AppData\Local\Programs\Codex\Codex.exe""#,
                "",
            ),
            windows_process(
                "ChatGPT.exe",
                200,
                1,
                r"C:\Program Files\WindowsApps\OpenAI.Codex_26.707.3748.0_x64__2p2nqsd0c76g0\app\ChatGPT.exe",
                r#""C:\Program Files\WindowsApps\OpenAI.Codex_26.707.3748.0_x64__2p2nqsd0c76g0\app\ChatGPT.exe""#,
                "",
            ),
        ];

        assert_eq!(classify_windows_codex_processes(&processes), (vec![], 2));
    }

    #[test]
    fn detects_windows_cli_sessions_as_active() {
        let processes = vec![
            windows_process(
                "codex.exe",
                100,
                1,
                r"C:\Users\test\AppData\Roaming\npm\node_modules\@openai\codex\node_modules\@openai\codex-win32-x64\vendor\x86_64-pc-windows-msvc\codex\codex.exe",
                r#"C:\Users\test\AppData\Roaming\npm\node_modules\@openai\codex\node_modules\@openai\codex-win32-x64\vendor\x86_64-pc-windows-msvc\codex\codex.exe"#,
                "",
            ),
            // IDE plugin instances stay ignored even though they are CLI binaries.
            windows_process(
                "codex.exe",
                200,
                1,
                r"C:\Users\test\.antigravity-ide\extensions\openai.chatgpt-26.5721.30844-win32-x64\bin\windows-x86_64\codex.exe",
                r#"c:\Users\test\.antigravity-ide\extensions\openai.chatgpt-26.5721.30844-win32-x64\bin\windows-x86_64\codex.exe -c feature_flag"#,
                "",
            ),
            // Background app-server instances do not block switching.
            windows_process(
                "codex.exe",
                300,
                1,
                r"C:\Users\test\AppData\Roaming\npm\node_modules\@openai\codex\node_modules\@openai\codex-win32-x64\vendor\x86_64-pc-windows-msvc\codex\codex.exe",
                r#"C:\Users\test\AppData\Roaming\npm\node_modules\@openai\codex\node_modules\@openai\codex-win32-x64\vendor\x86_64-pc-windows-msvc\codex\codex.exe app-server"#,
                "",
            ),
        ];

        assert_eq!(classify_windows_codex_processes(&processes), (vec![100], 2));
    }

    #[test]
    fn windows_codex_shortcut_filter_excludes_switcher() {
        assert!(super::is_windows_codex_shortcut_name("Codex.lnk"));
        assert!(super::is_windows_codex_shortcut_name("OpenAI Codex.lnk"));
        assert!(!super::is_windows_codex_shortcut_name("Codex Switcher.lnk"));
        assert!(!super::is_windows_codex_shortcut_name("codex-switcher.lnk"));
        assert!(!super::is_windows_codex_shortcut_name("Codex.txt"));
    }
}

#[cfg(any(windows, test))]
fn windows_has_descendant_matching<F>(
    root_pid: u32,
    processes: &[WindowsCodexProcess],
    mut predicate: F,
) -> bool
where
    F: FnMut(&WindowsCodexProcess) -> bool,
{
    let mut queue = vec![root_pid];
    let mut visited = HashSet::new();

    while let Some(parent_pid) = queue.pop() {
        for process in processes
            .iter()
            .filter(|process| process.parent_process_id == parent_pid)
        {
            if !visited.insert(process.process_id) {
                continue;
            }

            if predicate(process) {
                return true;
            }

            queue.push(process.process_id);
        }
    }

    false
}

/// Open the Codex desktop app if it is installed.
#[tauri::command]
pub async fn open_codex_app() -> Result<(), String> {
    tokio::task::spawn_blocking(open_codex_app_blocking)
        .await
        .map_err(|e| e.to_string())?
}

pub(crate) fn open_codex_app_blocking() -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        if command_succeeds(Command::new("open").args(["-b", "com.openai.codex"])) {
            return Ok(());
        }

        if command_succeeds(Command::new("open").args(["-a", "Codex"])) {
            return Ok(());
        }

        return Err("Codex app is not installed or could not be opened".to_string());
    }

    #[cfg(windows)]
    {
        if open_windows_registered_app() {
            return Ok(());
        }

        if let Some(path) = find_windows_codex_app() {
            if spawn_windows_codex_exe(&path) {
                return Ok(());
            }
        }

        for shortcut in find_windows_codex_shortcuts() {
            if open_windows_shortcut(&shortcut) {
                return Ok(());
            }
        }

        return Err("Codex app is not installed or could not be opened".to_string());
    }

    #[allow(unreachable_code)]
    Err("Opening Codex app is only supported on macOS and Windows".to_string())
}

fn command_succeeds(command: &mut Command) -> bool {
    command
        .status()
        .map(|status| status.success())
        .unwrap_or(false)
}

#[cfg(windows)]
fn find_windows_codex_app() -> Option<std::path::PathBuf> {
    let mut candidates = Vec::new();

    for key in ["LOCALAPPDATA", "ProgramFiles", "ProgramFiles(x86)"] {
        if let Some(base) = std::env::var_os(key) {
            let base = std::path::PathBuf::from(base);
            candidates.push(base.join("Programs").join("Codex").join("Codex.exe"));
            candidates.push(base.join("Programs").join("codex").join("Codex.exe"));
            candidates.push(base.join("Codex").join("Codex.exe"));
            candidates.push(base.join("OpenAI").join("Codex").join("Codex.exe"));
            candidates.push(
                base.join("OpenAI")
                    .join("Codex")
                    .join("bin")
                    .join("codex.exe"),
            );
            candidates.push(base.join("OpenAI Codex").join("Codex.exe"));
            candidates.push(base.join("Codex Desktop").join("Codex.exe"));
        }
    }

    candidates.extend(find_windows_codex_apps_in_programs());
    candidates.extend(find_windows_codex_apps_in_package_cache());

    candidates
        .into_iter()
        .find(|path| path.is_file() && looks_like_windows_desktop_app(path))
}

#[cfg(windows)]
fn looks_like_windows_desktop_app(path: &std::path::Path) -> bool {
    let Some(parent) = path.parent() else {
        return false;
    };

    if is_windows_openai_codex_bin(path) {
        return true;
    }

    parent.join("resources").join("app.asar").is_file()
        || parent.join("resources").join("app").is_dir()
        || parent.join("resources").is_dir()
}

#[cfg(windows)]
fn is_windows_openai_codex_bin(path: &std::path::Path) -> bool {
    let Some(file_name) = path.file_name().and_then(|name| name.to_str()) else {
        return false;
    };

    if !file_name.eq_ignore_ascii_case("codex.exe") {
        return false;
    }

    let normalized = path
        .to_string_lossy()
        .replace('/', "\\")
        .to_ascii_lowercase();
    normalized.contains("\\openai\\codex\\bin\\codex.exe")
}

#[cfg(windows)]
fn spawn_windows_codex_exe(path: &std::path::Path) -> bool {
    let mut command = Command::new(path);
    command.creation_flags(CREATE_NO_WINDOW);
    if let Some(parent) = path.parent() {
        command.current_dir(parent);
    }
    command.spawn().is_ok()
}

#[cfg(windows)]
fn open_windows_registered_app() -> bool {
    let script = r#"
$app = Get-StartApps |
  Where-Object {
    $name = [string]$_.Name
    $appId = [string]$_.AppID
    $text = ($name + ' ' + $appId).ToLowerInvariant()
    $isSwitcher = $text.Contains('codex switcher') -or $text.Contains('codex-switcher') -or $text.Contains('lampese')
    $isCodex = $name -eq 'Codex' -or $name -eq 'OpenAI Codex' -or $appId -like 'OpenAI.Codex*' -or ($text.Contains('openai') -and $text.Contains('codex'))
    $isCodex -and -not $isSwitcher
  } |
  Sort-Object @{ Expression = {
    if ($_.Name -eq 'Codex') { 0 }
    elseif ($_.Name -eq 'OpenAI Codex') { 1 }
    elseif ($_.AppID -like 'OpenAI.Codex*') { 2 }
    else { 3 }
  } }, Name |
  Select-Object -First 1
if ($null -eq $app) { exit 1 }
Start-Process ("shell:AppsFolder\" + $app.AppID)
"#;

    let mut command = windows_powershell_command();
    command.creation_flags(CREATE_NO_WINDOW);
    command.args(["-NoProfile", "-NonInteractive", "-Command", script]);
    command_succeeds(&mut command)
}

#[cfg(windows)]
fn find_windows_codex_shortcuts() -> Vec<std::path::PathBuf> {
    let mut candidates = Vec::new();

    for key in ["APPDATA", "ProgramData"] {
        if let Some(base) = std::env::var_os(key) {
            let programs = std::path::PathBuf::from(base)
                .join("Microsoft")
                .join("Windows")
                .join("Start Menu")
                .join("Programs");
            candidates.push(programs.join("Codex.lnk"));
            candidates.push(programs.join("OpenAI").join("Codex.lnk"));
            collect_windows_codex_shortcuts(&programs, &mut candidates, 0);
        }
    }

    candidates
        .into_iter()
        .filter(|path| path.is_file())
        .collect()
}

#[cfg(windows)]
fn open_windows_shortcut(path: &std::path::Path) -> bool {
    let mut command = windows_system32_command("cmd.exe");
    command.creation_flags(CREATE_NO_WINDOW);
    command.arg("/C").arg("start").arg("").arg(path);
    command_succeeds(&mut command)
}

#[cfg(windows)]
fn find_windows_codex_apps_in_programs() -> Vec<std::path::PathBuf> {
    let mut candidates = Vec::new();

    let Some(local_app_data) = std::env::var_os("LOCALAPPDATA") else {
        return candidates;
    };

    let programs = std::path::PathBuf::from(local_app_data).join("Programs");
    collect_windows_codex_apps(&programs, &mut candidates, 0);
    candidates
}

#[cfg(windows)]
fn find_windows_codex_apps_in_package_cache() -> Vec<std::path::PathBuf> {
    let mut candidates = Vec::new();

    let Some(local_app_data) = std::env::var_os("LOCALAPPDATA") else {
        return candidates;
    };

    let packages = std::path::PathBuf::from(local_app_data).join("Packages");
    let Ok(entries) = std::fs::read_dir(packages) else {
        return candidates;
    };

    for entry in entries.flatten() {
        let path = entry.path();
        let Some(dir_name) = path.file_name().and_then(|name| name.to_str()) else {
            continue;
        };

        if !dir_name.to_ascii_lowercase().starts_with("openai.codex_") {
            continue;
        }

        candidates.push(
            path.join("LocalCache")
                .join("Local")
                .join("OpenAI")
                .join("Codex")
                .join("bin")
                .join("codex.exe"),
        );
    }

    candidates
}

#[cfg(windows)]
fn collect_windows_codex_apps(
    dir: &std::path::Path,
    candidates: &mut Vec<std::path::PathBuf>,
    depth: usize,
) {
    if depth > 2 {
        return;
    }

    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };

    for entry in entries.flatten() {
        let path = entry.path();
        if path.is_dir() {
            collect_windows_codex_apps(&path, candidates, depth + 1);
            continue;
        }

        let Some(file_name) = path.file_name().and_then(|name| name.to_str()) else {
            continue;
        };

        if file_name.eq_ignore_ascii_case("Codex.exe") {
            candidates.push(path);
        }
    }
}

#[cfg(windows)]
fn collect_windows_codex_shortcuts(
    dir: &std::path::Path,
    candidates: &mut Vec<std::path::PathBuf>,
    depth: usize,
) {
    if depth > 3 {
        return;
    }

    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };

    for entry in entries.flatten() {
        let path = entry.path();
        if path.is_dir() {
            collect_windows_codex_shortcuts(&path, candidates, depth + 1);
            continue;
        }

        let Some(file_name) = path.file_name().and_then(|name| name.to_str()) else {
            continue;
        };

        if is_windows_codex_shortcut_name(file_name) {
            candidates.push(path);
        }
    }
}

#[cfg(any(windows, test))]
fn is_windows_codex_shortcut_name(file_name: &str) -> bool {
    if !file_name
        .rsplit_once('.')
        .is_some_and(|(_, extension)| extension.eq_ignore_ascii_case("lnk"))
    {
        return false;
    }

    let shortcut_name = file_name
        .rsplit_once('.')
        .map(|(name, _)| name)
        .unwrap_or(file_name)
        .to_ascii_lowercase();

    if shortcut_name.contains("codex switcher")
        || shortcut_name.contains("codex-switcher")
        || shortcut_name.contains("switcher")
    {
        return false;
    }

    shortcut_name == "codex"
        || shortcut_name.starts_with("codex ")
        || shortcut_name.contains("openai codex")
        || (shortcut_name.contains("openai") && shortcut_name.contains("codex"))
}

#[cfg(all(test, windows))]
mod windows_native_tests {
    use super::*;

    #[test]
    fn native_win32_process_helpers_inspect_current_process() {
        let pid = std::process::id();
        assert!(process_exists(pid));
        let snapshot = windows_process_snapshot().expect("snapshot should succeed");
        assert!(snapshot.iter().any(|(id, _, _)| *id == pid));
        let born = windows_process_creation_time_ms(pid).expect("creation time should succeed");
        let now = chrono::Utc::now().timestamp_millis();
        assert!(born > 1_577_836_800_000 && born <= now + 5_000);
    }
}
