//! Manual switch for a running Claude or agy CLI. The desktop UI and tray
//! share this path. Only verified linked CLI processes are eligible for closure.
use super::{account::SWITCH_SEQUENCE_LOCK, ide_bridge, process};
use crate::auth::{antigravity, antigravity_cli, claude};
use anyhow::{anyhow, ensure, Context, Result};
use std::collections::{BTreeMap, HashSet};

use crate::auth::provider_login::ProviderLogin as Provider;

impl Provider {
    fn name(self) -> &'static str {
        match self {
            Self::Claude => "claude",
            Self::Agy => "agy",
        }
    }

    fn jobs(self) -> Result<BTreeMap<u32, String>> {
        let pids = match self {
            Self::Claude => claude::running_pids()?,
            Self::Agy => antigravity_cli::switch_blockers()?.into_iter()
                .filter_map(|(pid, cli)| cli.then_some(pid)).collect(),
        };
        pids.into_iter()
            .map(|pid| {
                #[cfg(target_os = "linux")]
                let start = {
                    let stat = std::fs::read_to_string(format!("/proc/{pid}/stat"))
                        .context("Process list changed. Retry the switch.")?;
                    stat.rsplit_once(')')
                        .and_then(|(_, fields)| fields.split_whitespace().nth(19))
                        .context("Could not verify the provider process lifetime")?
                        .to_owned()
                };
                #[cfg(windows)]
                let start = process::windows_process_creation_time_ms(pid)
                    .context("Process list changed. Retry the switch.")?
                    .to_string();
                #[cfg(target_os = "macos")]
                let start = process::mac_start_us(pid)
                    .context("Process list changed. Retry the switch.")?.to_string();
                Ok((pid, start))
            })
            .collect()
    }

    #[cfg(target_os = "linux")]
    fn verify_conversation(self, pid: u32, id: uuid::Uuid, start: &str) -> Result<()> {
        let verified = match self {
            Self::Claude => {
                let path = claude::ClaudePaths::current()?
                    .config
                    .join("sessions")
                    .join(format!("{pid}.json"));
                let session: serde_json::Value = serde_json::from_slice(
                    &std::fs::read(path).context("Claude session registration is unavailable")?,
                )?;
                session["pid"].as_u64() == Some(u64::from(pid))
                    && session["sessionId"].as_str().and_then(|s| s.parse().ok()) == Some(id)
                    && (session["procStart"].as_str() == Some(start)
                        || session["procStart"]
                            .as_u64()
                            .is_some_and(|n| n.to_string() == start))
            }
            Self::Agy => {
                let mut locks = Vec::new();
                for entry in std::fs::read_dir(format!("/proc/{pid}/fd"))? {
                    let fd = entry?;
                    let Ok(file) = std::fs::read_link(fd.path()) else {
                        continue;
                    };
                    if !file.parent().is_some_and(|p| p.ends_with("presence"))
                        || file.extension().is_none_or(|ext| ext != "lock")
                    {
                        continue;
                    }
                    let Some(session) = file
                        .file_stem()
                        .and_then(|stem| stem.to_str())
                        .and_then(|s| s.parse::<uuid::Uuid>().ok())
                    else {
                        continue;
                    };
                    let info = std::fs::read_to_string(
                        std::path::Path::new(&format!("/proc/{pid}/fdinfo")).join(fd.file_name()),
                    )?;
                    if info.lines().any(|line| {
                        line.starts_with("lock:")
                            && line
                                .split_whitespace()
                                .nth(5)
                                .and_then(|s| s.parse::<u32>().ok())
                                == Some(pid)
                    }) {
                        locks.push(session);
                    }
                }
                locks == [id]
            }
        };
        ensure!(
            verified,
            "Could not verify the current conversation for {} PID {pid}.",
            self.name()
        );
        Ok(())
    }

    #[cfg(any(windows, target_os = "macos"))]
    fn verify_conversation(self, pid: u32, id: uuid::Uuid, start: &str) -> Result<()> {
        match self {
            Self::Claude => {
                let birth: i64 = start
                    .parse()
                    .context("Could not verify the provider process lifetime")?;
                let path = claude::ClaudePaths::current()?
                    .config
                    .join("sessions")
                    .join(format!("{pid}.json"));
                let session: serde_json::Value = serde_json::from_slice(
                    &std::fs::read(path).context("Claude session registration is unavailable")?,
                )?;
                #[cfg(target_os = "macos")]
                let born_ms = birth / 1000;
                #[cfg(windows)]
                let born_ms = birth;
                let now_ms = chrono::Utc::now().timestamp_millis();
                let started_at = session["startedAt"].as_i64();
                let verified = session["pid"].as_u64() == Some(u64::from(pid))
                    && session["sessionId"].as_str().and_then(|s| s.parse().ok()) == Some(id)
                    && started_at.is_some_and(|t| t >= born_ms + 1 && t <= now_ms);
                ensure!(
                    verified,
                    "Could not verify the current conversation for {} PID {pid}.",
                    self.name()
                );
                Ok(())
            }
            Self::Agy => Ok(()),
        }
    }

    fn validate(self, id: &str) -> Result<()> {
        match self {
            Self::Claude => claude::validate_switch_target(id),
            Self::Agy => antigravity::validate_agy_switch_target(id),
        }
    }

    fn activate(self, id: &str) -> Result<()> {
        match self {
            Self::Claude => claude::switch_after_capture(id),
            Self::Agy => antigravity::switch_agy_after_capture(id),
        }
    }
}

fn match_terminals(
    pids: impl Iterator<Item = u32>,
    terminals: &[u32],
    require_all: bool,
    mut owns: impl FnMut(u32, u32) -> Result<bool>,
) -> Result<Vec<(u32, u32)>> {
    let mut pairs = Vec::new();
    for pid in pids {
        let mut matches = Vec::new();
        for &terminal in terminals {
            if owns(pid, terminal)? {
                matches.push(terminal);
            }
        }
        if !require_all && matches.is_empty() { continue; }
        ensure!(matches.len() == 1, "PID {pid} has no unique linked IDE terminal. Close its terminal or background session before switching.");
        let terminal = matches[0];
        ensure!(
            !pairs.iter().any(|&(_, t)| t == terminal),
            "Multiple running sessions share terminal PID {terminal}. Close them manually."
        );
        pairs.push((pid, terminal));
    }
    ensure!(
        pairs.len() == terminals.len(),
        "The running sessions changed during capture. Retry the switch."
    );
    Ok(pairs)
}

#[tauri::command]
pub async fn switch_running_provider_account(
    app: tauri::AppHandle,
    provider: Provider,
    account_id: String,
) -> Result<String, String> {
    let _guard = SWITCH_SEQUENCE_LOCK.lock().await;
    let result = coordinated(provider, account_id, None)
        .await
        .map_err(|e| format!("{e:#}"));
    // ClaudeAccounts refreshes the tray after reloading the account panel.
    // Starting another refresh here races that reload for the Claude locks.
    if matches!(provider, Provider::Agy) {
        crate::tray::refresh_agy_usage(app);
    }
    result
}

pub(super) async fn automatic_claude() -> Result<crate::auth::ProviderSwitchOutcome> {
    use crate::auth::ProviderSwitchOutcome;
    let _guard = SWITCH_SEQUENCE_LOCK.lock().await;
    match tokio::task::spawn_blocking(claude::auto_switch_plan).await?? {
        claude::AutoSwitchPlan::Waiting(reason) => Ok(ProviderSwitchOutcome::Waiting(reason)),
        claude::AutoSwitchPlan::Warning { source, reporter, window, reset } => {
            #[cfg(target_os = "linux")]
            {
                let root = crate::auth::get_config_dir()?.join("claude-channel");
                if send_claude_warning(&root, &source, &reporter, window, reset)? {
                    return Ok(ProviderSwitchOutcome::Waiting("Sent a low-quota warning to the reporting Claude session.".into()));
                }
            }
            #[cfg(not(target_os = "linux"))]
            let _ = (source, reporter, window, reset);
            Ok(ProviderSwitchOutcome::Waiting("Claude quota is low and another login has headroom.".into()))
        }
        claude::AutoSwitchPlan::Ready { source, target, reporter } =>
            coordinated(Provider::Claude, target, Some((source, reporter))).await.map(ProviderSwitchOutcome::Switched),
    }
}

#[cfg(target_os = "linux")]
fn send_claude_warning(root: &std::path::Path, source: &str, reporter: &str, window: &str, reset: i64) -> Result<bool> {
    use std::os::unix::net::UnixDatagram;
    ensure!(reporter.len() == 64 && reporter.bytes().all(|b| b.is_ascii_hexdigit()), "Invalid Claude reporter");
    let endpoint = root.join(format!("{}.sock", &reporter[..32]));
    let socket = UnixDatagram::unbound()?;
    if let Err(error) = socket.connect(endpoint) {
        return match error.kind() {
            std::io::ErrorKind::NotFound | std::io::ErrorKind::ConnectionRefused => Ok(false),
            _ => Err(error.into()),
        };
    }
    socket.set_nonblocking(true)?;
    let _lock = crate::auth::operation::lock_file(&root.join("delivery.lock"))?;
    let ledger = root.join("sent.json");
    let mut sent = claude::read_json(&ledger)?;
    let claims = sent.as_object_mut().context("Invalid Claude warning ledger")?;
    let now = chrono::Utc::now().timestamp();
    claims.retain(|_, expires| expires.as_i64().is_some_and(|t| t > now));
    let event = claude::hash(&format!("{reporter}:{source}:{window}:{reset}"));
    if reset <= now || claims.contains_key(&event) { return Ok(false); }
    claims.insert(event.clone(), reset.into());
    claude::write_json(&ledger, &sent)?;
    let packet = serde_json::to_vec(&serde_json::json!({"event_id":event,"window":window,"expires":reset.min(now+10)}))?;
    if let Err(error) = socket.send(&packet) {
        sent.as_object_mut().unwrap().remove(&event);
        claude::write_json(&ledger, &sent)?;
        return Err(error.into());
    }
    Ok(true)
}

async fn coordinated(provider: Provider, account_id: String, quota_source: Option<(String, Option<String>)>) -> Result<String> {
    let _process_guard = crate::auth::operation::lock_file(
        &crate::auth::get_config_dir()?.join("switch-sequence.lock"),
    )?;
    let target = account_id.clone();
    let before = tokio::task::spawn_blocking(move || {
        provider.validate(&target)?;
        provider.jobs()
    })
    .await??;
    let quota_handoff = quota_source.is_some();
    let reporter = quota_source.as_ref().and_then(|(_, reporter)| reporter.clone());
    let activate = move || match quota_source {
        Some((source, _)) => claude::activate_auto_target(&source, &account_id),
        None => provider.activate(&account_id),
    };
    if before.is_empty() {
        tokio::task::spawn_blocking(activate).await??;
        return Ok("Account switched.".into());
    }
    let preparation = match ide_bridge::prepare_ide_resume(provider.name().into()).await {
        Ok(preparation) => Some(preparation),
        Err(error) if quota_handoff => return Err(anyhow!(error)),
        Err(_) => None,
    };
    let Some((preparation, request)) = preparation.as_ref()
        .and_then(|p| p.request_id.as_deref().map(|id| (p, id))) else {
        ensure!(!quota_handoff, "No linked IDE session for automatic handoff.");
        tokio::task::spawn_blocking(activate).await??;
        return Ok("Account switched. Restart open sessions to use the new login.".into());
    };
    let running_count = before.len();
    let mut stopped = Vec::new();
    let mut continue_session = None;
    let capture_result: Result<()> = async {
        ensure!(
            !quota_handoff || preparation.diagnostics.is_empty(),
            "{}",
            preparation.diagnostics.join(" ")
        );
        if quota_handoff {
            ide_bridge::require_claude_copy_support(request)?;
        }
        let sessions = ide_bridge::captured_terminal_sessions(request, provider.name())?;
        ensure!(
            sessions
                .iter()
                .map(|(_, id)| id)
                .collect::<HashSet<_>>()
                .len()
                == sessions.len(),
            "Multiple terminals are attached to the same conversation."
        );
        continue_session = match reporter {
            Some(digest) => sessions.iter().map(|(_, id)| *id).find(|id| claude::hash(&id.to_string()) == digest),
            None if sessions.len() == 1 => Some(sessions[0].1),
            None => None,
        };
        let terminals: Vec<_> = sessions.iter().map(|(pid, _)| *pid).collect();
        ensure!(
            terminals.len() == preparation.captured_sessions,
            "Could not verify every captured conversation."
        );
        let (closed, result) = tokio::task::spawn_blocking(move || {
            let mut closed = Vec::new();
            let result = (|| -> Result<()> {
                let mut remaining = before;
                let owns = |pid, terminal| {
                    process::captured_terminals_cover(&[pid], &[terminal])
                        .map_err(anyhow::Error::msg)
                };
                let pairs = match_terminals(remaining.keys().copied(), &terminals, quota_handoff, owns)?;
                let verify = |pid: u32, terminal: u32, jobs: &BTreeMap<u32, String>| {
                    let id = sessions
                        .iter()
                        .find(|(t, _)| *t == terminal)
                        .context("Missing terminal capture")?
                        .1;
                    provider.verify_conversation(
                        pid,
                        id,
                        jobs.get(&pid).context("Missing process lifetime")?,
                    )
                };
                for &(pid, terminal) in &pairs {
                    verify(pid, terminal, &remaining)?;
                }
                for (pid, terminal) in pairs {
                    ensure!(
                        provider.jobs()? == remaining && owns(pid, terminal)?,
                        "Running sessions changed before closure. Retry the switch."
                    );
                    verify(pid, terminal, &remaining)?;
                    process::terminate_process(pid);
                    for _ in 0..20 {
                        if !process::process_exists(pid) {
                            break;
                        }
                        std::thread::sleep(std::time::Duration::from_millis(100));
                    }
                    ensure!(
                        !process::process_exists(pid),
                        "Could not close {} PID {pid}.",
                        provider.name()
                    );
                    closed.push(terminal);
                    remaining.remove(&pid);
                }
                Ok(())
            })();
            (closed, result)
        })
        .await?;
        stopped = closed;
        result
    }
    .await;
    // A manual switch can proceed without a usable capture. After a partial
    // closure, resume the stopped sessions on the original account instead.
    let result = match capture_result {
        Err(error) if quota_handoff || !stopped.is_empty() => Err(error),
        _ => tokio::task::spawn_blocking(activate).await.unwrap_or_else(|error| Err(error.into())),
    };
    if !stopped.is_empty() && stopped.len() != preparation.captured_sessions {
        ide_bridge::retain_stopped_sessions(request, &stopped)?;
    }
    let handoff = if quota_handoff && result.is_ok() {
        ide_bridge::SwitchHandoff::Claude { reporter: continue_session }
    } else {
        ide_bridge::SwitchHandoff::None
    };
    let completion = ide_bridge::finish_ide_resume(request, !stopped.is_empty(), false, handoff)
        .await
        .map_err(|err| {
            anyhow!(
                "{}; could not release the IDE capture: {err}",
                if result.is_ok() {
                    "Account switched".to_owned()
                } else {
                    format!("{:#}", result.as_ref().unwrap_err())
                }
            )
        })?;
    result.with_context(|| {
        if stopped.is_empty() {
            "No sessions were stopped.".to_owned()
        } else {
            format!("Resume requested for {} closed sessions.", stopped.len())
        }
    })?;
    if stopped.is_empty() {
        return Ok("Account switched. Restart open sessions to use the new login.".into());
    }
    let count = completion.resumed_sessions;
    let restart = if stopped.len() < running_count {
        " Restart unlinked sessions to use the new login."
    } else { "" };
    let noun = if count == 1 { "session" } else { "sessions" };
    Ok(format!(
        "Account switched. Resume requested for {count} linked IDE {noun}.{restart}"
    ))
}

#[cfg(test)]
mod tests {
    #[cfg(target_os = "linux")]
    #[test]
    fn channel_warning_is_claimed_once_per_session_account_and_window() {
        use std::os::unix::net::UnixDatagram;
        let dir = tempfile::tempdir().unwrap();
        let reporter = super::claude::hash("test-session");
        let root = dir.path();
        let reset = chrono::Utc::now().timestamp() + 60;
        let send = |window| super::send_claude_warning(root, "source", &reporter, window, reset).unwrap();
        assert!(!send("5h"));
        let listener = UnixDatagram::bind(root.join(format!("{}.sock", &reporter[..32]))).unwrap();
        assert!(send("5h"));
        assert!(!send("5h"));
        let mut buf = [0; 512];
        let n = listener.recv(&mut buf).unwrap();
        let value: serde_json::Value = serde_json::from_slice(&buf[..n]).unwrap();
        assert_eq!(value["window"], "5h");
        assert!(send("7d"));
    }

    use super::*;
    #[test]
    fn manual_switch_only_closes_linked_sessions() {
        let jobs = [11, 21];
        let pairs = match_terminals(jobs.into_iter(), &[1], false, |pid, t| Ok(pid / 10 == t)).unwrap();
        assert_eq!(pairs, [(11, 1)]);
        assert!(match_terminals(jobs.into_iter(), &[], false, |_, _| Ok(false)).unwrap().is_empty());
    }

    #[test]
    fn closure_requires_one_exact_terminal_for_every_process() {
        let run = |jobs: &[u32], terminals: &[u32]| {
            match_terminals(jobs.iter().copied(), terminals, true, |pid, t| Ok(pid / 10 == t))
        };
        assert_eq!(run(&[11, 21], &[1, 2]).unwrap(), [(11, 1), (21, 2)]);
        assert!(run(&[11, 21], &[1]).is_err());
        assert!(run(&[11, 12], &[1, 2]).is_err());
        assert!(run(&[11], &[1, 1]).is_err());
        assert!(run(&[11], &[1, 2]).is_err());
    }
}
