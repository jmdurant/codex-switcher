//! File-based coordination with the optional VS Code/Antigravity companion extension.

use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
#[cfg(windows)]
use std::process::Command;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use anyhow::{Context, Result};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

// v2 requires exact session binding and preserved launch options. Older hosts
// must reload the updated companion before they can authorize interruption.
const PROTOCOL_VERSION: u8 = 3;
const CLIENT_MAX_AGE_MS: u64 = 6_000;
// The extension may need to enumerate Codex threads to bind a running Linux
// terminal to its exact session before it can safely capture that terminal.
const PREPARE_TIMEOUT: Duration = Duration::from_secs(35);
const POLL_INTERVAL: Duration = Duration::from_millis(50);
const CLEANUP_MAX_AGE: Duration = Duration::from_secs(60 * 60);

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct IdeBridgeRequest {
    version: u8,
    request_id: String,
    tool: String,
    phase: String,
    created_at_ms: u64,
    completed_at_ms: Option<u64>,
    #[serde(default)]
    claude_quota_handoff: bool,
    #[serde(default)]
    continue_codex_after_switch: bool,
    #[serde(default)]
    continue_provider_after_switch: bool,
    #[serde(default)]
    continue_claude_session: Option<Uuid>,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IdeBridgeClient {
    #[serde(default)]
    extension_version: Option<String>,
    version: u8,
    client_id: String,
    ide_kind: String,
    updated_at_ms: u64,
    #[serde(default)]
    active_tools: Vec<String>,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct IdeBridgeResponse {
    // Only a companion that holds the original live terminal can opt in.
    #[serde(default)]
    codex_daemon_socket: Option<PathBuf>,
    #[serde(default)]
    supports_claude_copy: bool,
    #[serde(default)]
    diagnostics: Vec<String>,
    version: u8,
    request_id: String,
    client_id: String,
    ide_kind: String,
    #[serde(default)]
    captured_sessions: usize,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct IdeResumePreparation {
    #[serde(skip)]
    pub(super) codex_in_place: bool,
    pub diagnostics: Vec<String>,
    pub request_id: Option<String>,
    pub captured_sessions: usize,
    pub responding_clients: usize,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct IdeResumeCompletion {
    pub resumed_sessions: usize,
    pub reopened_antigravity: bool,
}

fn bridge_dir() -> Result<PathBuf> {
    Ok(crate::auth::get_config_dir()?.join("ide-bridge"))
}

pub(super) fn require_claude_copy_support(request: &str) -> Result<()> {
    let responses = request_responses(&bridge_dir()?, request, &HashSet::new());
    anyhow::ensure!(responses.iter().filter(|r| r.captured_sessions > 0).all(|r| r.supports_claude_copy),
        "Update and reload the IDE companion to enable automatic Claude conversation copies.");
    Ok(())
}

/// Only exact session IDs with known owning terminals qualify for agent-driven interruption.
pub(crate) fn captured_terminal_sessions(request_id: &str, tool: &str) -> Result<Vec<(u32, Uuid)>> {
    Uuid::parse_str(request_id)?;
    let root = bridge_dir()?.join("responses");
    let mut pids = Vec::new();
    for entry in fs::read_dir(root)?.filter_map(Result::ok) {
        let Some(value) = read_json::<serde_json::Value>(&entry.path()) else { continue; };
        if value["requestId"] != request_id || value["version"] != PROTOCOL_VERSION { continue; }
        if let Some(sessions) = value["sessions"].as_array() {
            for session in sessions {
                if session["tool"] != tool { continue; }
                let Some(id) = session["sessionId"].as_str().and_then(|s| Uuid::parse_str(s).ok()) else { continue };
                if let Some(pid) = session["terminalProcessId"].as_u64().filter(|pid|*pid>0 && *pid<=u32::MAX as u64) { pids.push((pid as u32, id)); }
            }
        }
    }
    Ok(pids)
}

/// On a partial close, release only conversations whose original process exited.
pub(super) fn retain_stopped_sessions(request_id: &str, stopped: &[u32]) -> Result<()> {
    Uuid::parse_str(request_id)?;
    for entry in fs::read_dir(bridge_dir()?.join("responses"))? {
        let path = entry?.path();
        if !path.file_name().and_then(|v| v.to_str()).is_some_and(|v| v.starts_with(&format!("{request_id}-")) && v.ends_with(".json")) { continue; }
        let mut response: serde_json::Value = serde_json::from_slice(&fs::read(&path)?)?;
        let sessions = response["sessions"].as_array_mut().context("Missing captured sessions")?;
        sessions.retain(|s| s["terminalProcessId"].as_u64().and_then(|pid| u32::try_from(pid).ok()).is_some_and(|pid| stopped.contains(&pid)));
        response["capturedSessions"] = sessions.len().into();
        crate::auth::atomic::write_private(&path, &serde_json::to_vec(&response)?)?;
    }
    Ok(())
}

pub(crate) fn resume_outcome(request_id: &str, expected: usize) -> Result<serde_json::Value> {
    Uuid::parse_str(request_id)?;
    Ok(read_outcomes(&bridge_dir()?.join("outcomes"), request_id, expected))
}

// A session can have multiple immutable records (e.g. startup followed by
// an early exit). Count it once and prefer a failure regardless of read order.
#[derive(Clone, Copy, Deserialize, Eq, Ord, PartialEq, PartialOrd)]
#[serde(rename_all = "snake_case")]
enum Outcome { StartupVerified, StillRunning, Recovered, Unverified, Failed }

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct OutcomeRecord {
    version: u8,
    session_key: String,
    state: Outcome,
}

fn read_outcomes(root: &Path, request_id: &str, expected: usize) -> serde_json::Value {
    let prefix = format!("{request_id}-");
    let mut sessions = HashMap::new();
    if let Ok(entries) = fs::read_dir(root) {
        for entry in entries.filter_map(Result::ok) {
            if !entry.file_name().to_string_lossy().starts_with(&prefix) { continue; }
            let Some(record) = read_json::<OutcomeRecord>(&entry.path()) else { continue; };
            if record.version != PROTOCOL_VERSION || !record.session_key.starts_with(&prefix) { continue; }
            sessions.entry(record.session_key)
                .and_modify(|state: &mut Outcome| *state = (*state).max(record.state))
                .or_insert(record.state);
        }
    }
    let count = |state| sessions.values().filter(|&&value| value == state).count();
    let running = count(Outcome::StillRunning);
    let recovered = count(Outcome::Recovered);
    let verified = count(Outcome::StartupVerified) + running + recovered;
    serde_json::json!({
        "resume_verified": expected > 0 && verified == expected && sessions.len() == expected,
        "resume_verified_sessions": verified,
        "resume_still_running_sessions": running,
        "resume_recovered_sessions": recovered,
        "resume_failed_sessions": count(Outcome::Failed),
        "resume_unverified_sessions": count(Outcome::Unverified),
        "resume_pending_sessions": expected.saturating_sub(sessions.len()),
    })
}

#[tauri::command]
pub async fn get_switch_resume_status(request_id: String, expected: usize) -> Result<serde_json::Value, String> {
    if expected == 0 || expected > 1000 { return Err("Invalid session count".into()); }
    resume_outcome(&request_id, expected).map_err(|error| error.to_string())
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

fn validate_tool(tool: &str) -> Result<()> {
    if matches!(tool, "codex" | "agy" | "claude") {
        Ok(())
    } else {
        anyhow::bail!("Unsupported IDE resume tool: {tool}")
    }
}

fn read_json<T: for<'de> Deserialize<'de>>(path: &Path) -> Option<T> {
    let contents = fs::read_to_string(path).ok()?;
    serde_json::from_str(&contents).ok()
}

fn write_json(path: &Path, value: &impl Serialize) -> Result<()> {
    let parent = path.parent().context("IDE bridge file has no parent")?;
    fs::create_dir_all(parent).with_context(|| {
        format!(
            "Failed to create IDE bridge directory: {}",
            parent.display()
        )
    })?;
    let contents = serde_json::to_vec(value).context("Failed to serialize IDE bridge state")?;
    fs::write(path, contents)
        .with_context(|| format!("Failed to write IDE bridge state: {}", path.display()))
}

fn connected_clients(root: &Path, current_ms: u64) -> Vec<IdeBridgeClient> {
    let clients_dir = root.join("clients");
    let Ok(entries) = fs::read_dir(clients_dir) else {
        return Vec::new();
    };

    entries
        .filter_map(Result::ok)
        .filter_map(|entry| read_json::<IdeBridgeClient>(&entry.path()))
        .filter(|client| {
            client.version == PROTOCOL_VERSION
                && matches!(client.ide_kind.as_str(), "vscode" | "antigravity")
                && current_ms.saturating_sub(client.updated_at_ms) <= CLIENT_MAX_AGE_MS
        })
        .collect()
}

fn live_clients(root: &Path, tool: &str, current_ms: u64) -> Vec<IdeBridgeClient> {
    connected_clients(root, current_ms).into_iter()
        .filter(|client| client.active_tools.iter().any(|active| active == tool))
        .collect()
}

#[tauri::command]
pub fn get_ide_companions() -> Result<Vec<IdeBridgeClient>, String> {
    let root = bridge_dir().map_err(|error| error.to_string())?;
    let mut clients = connected_clients(&root, now_ms());
    clients.sort_by(|a, b| a.client_id.cmp(&b.client_id));
    Ok(clients)
}

fn request_responses(
    root: &Path,
    request_id: &str,
    expected_clients: &HashSet<String>,
) -> Vec<IdeBridgeResponse> {
    let responses_dir = root.join("responses");
    let Ok(entries) = fs::read_dir(responses_dir) else {
        return Vec::new();
    };

    entries
        .filter_map(Result::ok)
        .filter(|entry| entry.path().extension().is_some_and(|ext| ext == "json"))
        .filter_map(|entry| read_json::<IdeBridgeResponse>(&entry.path()))
        .filter(|response| {
            response.version == PROTOCOL_VERSION
                && response.request_id == request_id
                && (expected_clients.is_empty()
                    || expected_clients.contains(response.client_id.as_str()))
        })
        .collect()
}

// A request has one phase for all clients. Never send an in-place handoff
// to a legacy companion, or to a terminal observing a different daemon.
fn can_continue_in_place(responses: &[IdeBridgeResponse], socket: &Path) -> bool {
    let mut captured = false;
    for response in responses.iter().filter(|r| r.captured_sessions > 0) {
        if response.codex_daemon_socket.as_deref() != Some(socket) {
            return false;
        }
        captured = true;
    }
    captured
}

fn cleanup_old_files(root: &Path) {
    for directory in ["clients", "requests", "responses", "claims"] {
        let Ok(entries) = fs::read_dir(root.join(directory)) else {
            continue;
        };
        for entry in entries.filter_map(Result::ok) {
            let is_old = entry
                .metadata()
                .ok()
                .and_then(|metadata| metadata.modified().ok())
                .and_then(|modified| modified.elapsed().ok())
                .is_some_and(|age| age > CLEANUP_MAX_AGE);
            if is_old {
                let _ = fs::remove_file(entry.path());
            }
        }
    }
}

/// Ask active companion extensions to persist their running terminal sessions.
/// If no extension reports the requested tool, this returns immediately.
#[tauri::command]
pub async fn prepare_ide_resume(tool: String) -> Result<IdeResumePreparation, String> {
    validate_tool(&tool).map_err(|error| error.to_string())?;
    let root = bridge_dir().map_err(|error| error.to_string())?;
    cleanup_old_files(&root);

    let clients = live_clients(&root, &tool, now_ms());
    if clients.is_empty() {
        return Ok(IdeResumePreparation {
            codex_in_place: false,
            diagnostics: Vec::new(),
            request_id: None,
            captured_sessions: 0,
            responding_clients: 0,
        });
    }

    let request_id = Uuid::new_v4().to_string();
    let request = IdeBridgeRequest {
        version: PROTOCOL_VERSION,
        request_id: request_id.clone(),
        tool,
        phase: "prepare".to_string(),
        created_at_ms: now_ms(),
        completed_at_ms: None,
        claude_quota_handoff: false,
        continue_codex_after_switch: false,
        continue_provider_after_switch: false,
        continue_claude_session: None,
    };
    let request_path = root.join("requests").join(format!("{request_id}.json"));
    write_json(&request_path, &request).map_err(|error| error.to_string())?;

    let expected_clients: HashSet<String> =
        clients.into_iter().map(|client| client.client_id).collect();
    let deadline = tokio::time::Instant::now() + PREPARE_TIMEOUT;
    let responses = loop {
        let responses = request_responses(&root, &request_id, &expected_clients);
        let responding: HashSet<&str> = responses
            .iter()
            .map(|response| response.client_id.as_str())
            .collect();
        if expected_clients
            .iter()
            .all(|client| responding.contains(client.as_str()))
            || tokio::time::Instant::now() >= deadline
        {
            break responses;
        }
        tokio::time::sleep(POLL_INTERVAL).await;
    };

    let mut diagnostics: Vec<_> = responses.iter().flat_map(|response| response.diagnostics.iter().cloned()).collect();
    let complete = expected_clients.iter().all(|id| responses.iter().any(|r| &r.client_id == id));
    if !complete {
        diagnostics.push("An IDE did not finish capturing its sessions.".into());
    }
    let codex_in_place = request.tool == "codex" && complete
        && crate::auth::get_codex_home().ok()
            .and_then(|home| home.join("app-server-control/app-server-control.sock").canonicalize().ok())
            .is_some_and(|socket| can_continue_in_place(&responses, &socket));
    Ok(IdeResumePreparation {
        codex_in_place,
        diagnostics,
        request_id: Some(request_id),
        captured_sessions: responses
            .iter()
            .map(|response| response.captured_sessions)
            .sum(),
        responding_clients: responses.len(),
    })
}

/// Release captured IDE terminals after the profile operation. A successful or
/// rolled-back switch both use `resume=true`; `false` discards the capture.
#[tauri::command]
pub async fn complete_ide_resume(
    request_id: String,
    resume: bool,
    agy_auto_switched: Option<bool>,
) -> Result<IdeResumeCompletion, String> {
    let handoff = if agy_auto_switched == Some(true) { SwitchHandoff::Agy } else { SwitchHandoff::None };
    finish_ide_resume(&request_id, resume, true, handoff).await
}

#[allow(dead_code)]
pub(crate) async fn complete_ide_resume_internal(
    request_id: &str,
    resume: bool,
    reopen_antigravity: bool,
) -> Result<IdeResumeCompletion, String> {
    finish_ide_resume(request_id, resume, reopen_antigravity, SwitchHandoff::None).await
}

#[derive(Debug, PartialEq, Eq)]
pub(super) enum SwitchHandoff {
    None,
    Codex,
    CodexInPlace,
    Agy,
    Claude { reporter: Option<Uuid> },
}

impl SwitchHandoff {
    pub(super) fn codex(in_place: bool, activation: Option<bool>, stopped: bool) -> (bool, Self) {
        match (in_place, activation) {
            // Only an acknowledged live login authorizes input without relaunch.
            (true, Some(true)) => (true, Self::CodexInPlace),
            // Standalone CLIs pick up saved credentials when they restart.
            (false, Some(_)) => (true, Self::Codex),
            // On rollback restore only sessions we actually interrupted.
            _ => (stopped, Self::None),
        }
    }
}

pub(super) async fn finish_ide_resume(
    request_id: &str,
    resume: bool,
    reopen_antigravity: bool,
    handoff: SwitchHandoff,
) -> Result<IdeResumeCompletion, String> {
    let parsed_request_id =
        Uuid::parse_str(request_id).map_err(|_| "IDE resume request ID is invalid".to_string())?;
    if parsed_request_id.to_string() != request_id {
        return Err("IDE resume request ID is invalid".to_string());
    }
    let root = bridge_dir().map_err(|error| error.to_string())?;
    let request_path = root.join("requests").join(format!("{request_id}.json"));
    let mut request: IdeBridgeRequest = read_json(&request_path)
        .ok_or_else(|| format!("IDE resume request not found: {request_id}"))?;
    if request.request_id != request_id || request.version != PROTOCOL_VERSION {
        return Err("IDE resume request is invalid".to_string());
    }

    let responses = request_responses(&root, &request_id, &HashSet::new());
    // Earlier extensions ignore this phase, so even a stale host cannot
    // mistake a live terminal for permission to launch a second writer.
    request.phase = if !resume { "cancelled" } else if request.tool == "codex" &&
        matches!(handoff, SwitchHandoff::CodexInPlace) { "inPlace" } else { "ready" }.to_string();
    request.continue_codex_after_switch = resume && request.tool == "codex" &&
        matches!(handoff, SwitchHandoff::Codex | SwitchHandoff::CodexInPlace);
    request.claude_quota_handoff = resume && request.tool == "claude" && matches!(handoff, SwitchHandoff::Claude { .. });
    request.continue_provider_after_switch = request.claude_quota_handoff
        || (resume && request.tool == "agy" && matches!(handoff, SwitchHandoff::Agy));
    request.continue_claude_session = match handoff {
        SwitchHandoff::Claude { reporter } if request.claude_quota_handoff => reporter,
        _ => None,
    };
    request.completed_at_ms = Some(now_ms());
    write_json(&request_path, &request).map_err(|error| error.to_string())?;

    Ok(resume_completion(&request.tool, resume, reopen_antigravity, &responses, open_antigravity_ide))
}

fn resume_completion(
    tool: &str,
    resume: bool,
    reopen_antigravity: bool,
    responses: &[IdeBridgeResponse],
    open_ide: impl FnOnce() -> bool,
) -> IdeResumeCompletion {
    if !resume {
        return IdeResumeCompletion { resumed_sessions: 0, reopened_antigravity: false };
    }
    // An agy profile switch may close the editor. Codex keeps the editor open.
    let reopened_antigravity = tool == "agy" && reopen_antigravity
        && responses.iter().any(|r| r.captured_sessions > 0 && r.ide_kind == "antigravity")
        && open_ide();
    IdeResumeCompletion {
        resumed_sessions: responses.iter().map(|r| r.captured_sessions).sum(),
        reopened_antigravity,
    }
}

#[cfg(windows)]
fn open_antigravity_ide() -> bool {
    let mut candidates = Vec::new();
    if let Some(local_app_data) = std::env::var_os("LOCALAPPDATA") {
        candidates.push(
            PathBuf::from(local_app_data)
                .join("Programs")
                .join("Antigravity IDE")
                .join("Antigravity IDE.exe"),
        );
    }
    if let Some(program_files) = std::env::var_os("ProgramFiles") {
        candidates.push(
            PathBuf::from(program_files)
                .join("Antigravity IDE")
                .join("Antigravity IDE.exe"),
        );
    }

    candidates
        .into_iter()
        .find(|path| path.is_file())
        .is_some_and(|path| Command::new(path).spawn().is_ok())
}

#[cfg(target_os = "macos")]
fn open_antigravity_ide() -> bool {
    crate::auth::antigravity_macos::open_ide()
}

#[cfg(target_os = "linux")]
fn open_antigravity_ide() -> bool {
    use std::process::{Command, Stdio};

    let open = |program: &Path| {
        Command::new(program)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn().is_ok()
    };
    open(Path::new("antigravity-ide")) || dirs::home_dir()
        .is_some_and(|home| open(&home.join(".local/bin/antigravity-ide")))
}

#[cfg(not(any(windows, target_os = "macos", target_os = "linux")))]
fn open_antigravity_ide() -> bool {
    false
}

#[cfg(test)]
mod tests {
    use super::{
        live_clients, request_responses, validate_tool, write_json, IdeBridgeClient,
        IdeBridgeResponse, CLIENT_MAX_AGE_MS, PROTOCOL_VERSION,
    };
    use std::collections::HashSet;
    use std::fs;
    use std::path::PathBuf;
    use uuid::Uuid;

    fn temp_bridge_dir() -> PathBuf {
        std::env::temp_dir().join(format!("codex-switcher-ide-bridge-test-{}", Uuid::new_v4()))
    }

    #[test]
    fn counts_running_and_recovered_separately_from_ordinary_verified_sessions() {
        let root = temp_bridge_dir();
        for (key, state) in [("a", "still_running"), ("b", "recovered"), ("c", "startup_verified")] {
            write_json(&root.join(format!("switch-{key}.json")), &serde_json::json!({
                "version": PROTOCOL_VERSION, "sessionKey": format!("switch-{key}"), "state": state
            })).unwrap();
        }
        let value = super::read_outcomes(&root, "switch", 3);
        assert_eq!(value["resume_verified"], true);
        assert_eq!(value["resume_verified_sessions"], 3);
        assert_eq!(value["resume_still_running_sessions"], 1);
        assert_eq!(value["resume_recovered_sessions"], 1);
        assert_eq!(value["resume_failed_sessions"], 0);
        assert_eq!(value["resume_pending_sessions"], 0);
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn missing_and_unverified_outcomes_are_not_failures_and_dispatch_is_not_verification() {
        let root = temp_bridge_dir();
        for (i, (key, state)) in [
            ("a", "startup_verified"), ("a", "failed"), ("b", "unverified"),
            ("c", "dispatched"), ("d", "still_running"), ("d", "still_running"),
        ].into_iter().enumerate() {
            write_json(&root.join(format!("switch-{i}.json")), &serde_json::json!({
                "version": PROTOCOL_VERSION, "sessionKey": format!("switch-{key}"), "state": state
            })).unwrap();
        }
        let value = super::read_outcomes(&root, "switch", 4);
        assert_eq!(value["resume_verified"], false);
        assert_eq!(value["resume_verified_sessions"], 1);
        assert_eq!(value["resume_unverified_sessions"], 1);
        assert_eq!(value["resume_failed_sessions"], 1);
        assert_eq!(value["resume_pending_sessions"], 1);
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn only_supported_resume_tools_are_accepted() {
        assert!(validate_tool("codex").is_ok());
        assert!(validate_tool("agy").is_ok());
        assert!(validate_tool("claude").is_ok());
        assert!(validate_tool("powershell").is_err());
    }

    #[test]
    fn client_schema_tracks_tool_and_freshness_fields() {
        let client = IdeBridgeClient {
            extension_version: None,
            version: PROTOCOL_VERSION,
            client_id: "client".into(),
            ide_kind: "vscode".into(),
            updated_at_ms: 10,
            active_tools: vec!["codex".into()],
        };
        assert_eq!(client.ide_kind, "vscode");
        assert!(client.active_tools.iter().any(|tool| tool == "codex"));
        assert!(CLIENT_MAX_AGE_MS > 0);
    }

    #[test]
    fn discovers_only_fresh_clients_running_the_requested_tool() {
        let root = temp_bridge_dir();
        let clients_dir = root.join("clients");
        let now = 50_000;
        let fresh = IdeBridgeClient {
            extension_version: Some("0.2.34".into()),
            version: PROTOCOL_VERSION,
            client_id: "fresh".into(),
            ide_kind: "vscode".into(),
            updated_at_ms: now,
            active_tools: vec!["codex".into()],
        };
        let stale = IdeBridgeClient {
            extension_version: None,
            version: PROTOCOL_VERSION,
            client_id: "stale".into(),
            ide_kind: "antigravity".into(),
            updated_at_ms: now - CLIENT_MAX_AGE_MS - 1,
            active_tools: vec!["codex".into()],
        };
        write_json(&clients_dir.join("fresh.json"), &fresh).unwrap();
        write_json(&clients_dir.join("stale.json"), &stale).unwrap();

        let clients = live_clients(&root, "codex", now);

        assert_eq!(clients.len(), 1);
        assert_eq!(clients[0].client_id, "fresh");
        assert!(live_clients(&root, "agy", now).is_empty());
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn live_input_requires_verified_activation_and_rollback_never_continues() {
        use super::SwitchHandoff as H;
        assert_eq!(H::codex(true, Some(true), false), (true, H::CodexInPlace));
        assert_eq!(H::codex(true, Some(false), false), (false, H::None));
        assert_eq!(H::codex(true, None, false), (false, H::None));
        assert_eq!(H::codex(false, Some(false), true), (true, H::Codex));
        assert_eq!(H::codex(false, Some(true), true), (true, H::Codex));
        assert_eq!(H::codex(false, None, true), (true, H::None));
        assert_eq!(H::codex(false, None, false), (false, H::None));
    }

    #[test]
    fn live_recovery_requires_matching_daemon_proof_for_every_captured_client() {
        let response = |count: usize, socket: Option<&str>| {
            serde_json::from_value::<IdeBridgeResponse>(serde_json::json!({
                "version": PROTOCOL_VERSION, "requestId": "request", "clientId": "client",
                "ideKind": "vscode", "capturedSessions": count, "codexDaemonSocket": socket
            })).unwrap()
        };
        let socket = std::path::Path::new("/local/daemon.sock");
        let live = || response(1, socket.to_str());
        assert!(super::can_continue_in_place(&[live(), live(), response(0, None)], socket));
        assert!(!super::can_continue_in_place(&[live(), response(1, None)], socket));
        assert!(!super::can_continue_in_place(&[response(1, Some("/other/daemon.sock"))], socket));
        assert!(!super::can_continue_in_place(&[response(0, None)], socket));
    }

    #[test]
    fn codex_close_and_switch_delivers_resume_without_launching_the_editor() {
        let captured: IdeBridgeResponse = serde_json::from_value(serde_json::json!({
            "version": PROTOCOL_VERSION, "requestId": "request", "clientId": "client",
            "ideKind": "antigravity", "capturedSessions": 1
        })).unwrap();
        let responses = [captured];
        let codex = super::resume_completion("codex", true, true, &responses, || panic!("duplicate IDE launch"));
        assert_eq!(codex.resumed_sessions, 1);
        assert!(!codex.reopened_antigravity);
        assert!(super::resume_completion("agy", true, true, &responses, || true).reopened_antigravity);
    }

    #[test]
    fn response_collection_is_scoped_to_request_and_expected_client() {
        let root = temp_bridge_dir();
        let responses_dir = root.join("responses");
        let response = IdeBridgeResponse {
            codex_daemon_socket: None,
            supports_claude_copy: true,
            diagnostics: Vec::new(),
            version: PROTOCOL_VERSION,
            request_id: "request-a".into(),
            client_id: "client-a".into(),
            ide_kind: "vscode".into(),
            captured_sessions: 1,
        };
        write_json(&responses_dir.join("response.json"), &response).unwrap();

        let expected = HashSet::from(["client-a".to_string()]);
        assert_eq!(request_responses(&root, "request-a", &expected).len(), 1);
        assert!(request_responses(&root, "request-b", &expected).is_empty());
        assert!(
            request_responses(&root, "request-a", &HashSet::from(["client-b".to_string()]))
                .is_empty()
        );
        fs::remove_dir_all(root).unwrap();
    }
}
