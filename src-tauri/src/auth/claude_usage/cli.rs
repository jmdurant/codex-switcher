//! macOS quota polling via Claude Code's stream-JSON control protocol.
//! No user turn is submitted. The CLI owns authentication and token refresh.
use super::{identity, read_record, save_usage, ClaudePaths, ClaudeUsage, ClaudeWindow};
use crate::auth::{antigravity_cli, claude};
use chrono::{DateTime, Utc};
use serde_json::Value;
use std::{
    io::{Seek, Write},
    path::Path,
    process::Command,
    sync::Mutex,
};

// Keep this short-lived CLI out of Claude session discovery without
// excluding any of the user's own headless Claude processes.
pub(crate) static PROBE_PROCESS: Mutex<()> = Mutex::new(());

const REQUESTS: &[u8] = br#"{"type":"control_request","request_id":"account","request":{"subtype":"initialize"}}
{"type":"control_request","request_id":"quota","request":{"subtype":"get_usage","skip_behaviors":true}}
"#;

fn window(value: &Value, now: i64) -> Option<ClaudeWindow> {
    let used = value["utilization_precise"]
        .as_f64()
        .or_else(|| value["utilization"].as_f64())?;
    let resets_at = DateTime::parse_from_rfc3339(value["resets_at"].as_str()?)
        .ok()?
        .timestamp();
    if !(0.0..=100.0).contains(&used) || resets_at <= now {
        return None;
    }
    Some(ClaudeWindow {
        used_percent: used,
        resets_at,
    })
}

fn parse(output: &[u8], expected: &Value, now: i64) -> Option<ClaudeUsage> {
    let mut account = None;
    let mut limits = None;
    for line in output.split(|&byte| byte == b'\n') {
        let Ok(event) = serde_json::from_slice::<Value>(line) else {
            continue;
        };
        let reply = &event["response"];
        if event["type"] != "control_response" || reply["subtype"] != "success" {
            continue;
        }
        let body = &reply["response"];
        match reply["request_id"].as_str() {
            Some("account") => account = Some(body["account"].clone()),
            Some("quota") if body["rate_limits_available"] == true => {
                limits = Some(body["rate_limits"].clone());
            }
            _ => {}
        }
    }
    let account = account?;
    let email = expected["emailAddress"].as_str()?.trim();
    if email.is_empty()
        || !account["email"]
            .as_str()?
            .trim()
            .eq_ignore_ascii_case(email)
        || account["apiProvider"] != "firstParty"
        || expected["organizationName"]
            .as_str()
            .is_some_and(|name| !name.is_empty() && account["organization"] != name)
    {
        return None;
    }
    let limits = limits?;
    let five_hour = window(&limits["five_hour"], now);
    let seven_day = window(&limits["seven_day"], now);
    (five_hour.is_some() || seven_day.is_some()).then_some(ClaudeUsage {
        observed_at: now,
        stale: false,
        reporter: None,
        five_hour,
        seven_day,
    })
}

/// Older CLIs and rate-limited requests can omit the report. In that case
/// leave any existing status-line reading and its timestamp untouched.
pub(crate) fn query(account: &Value, isolated: Option<&Path>) -> Option<ClaudeUsage> {
    let scratch = tempfile::tempdir().ok()?;
    let mut input = tempfile::tempfile().ok()?;
    input.write_all(REQUESTS).ok()?;
    input.rewind().ok()?;
    let mut command = Command::new(antigravity_cli::provider_executable("claude").ok()?);
    command
        .current_dir(scratch.path())
        .env("PATH", antigravity_cli::agy_path().ok()?)
        .stdin(input)
        .args([
            "--safe-mode",
            "--tools",
            "",
            "--strict-mcp-config",
            "--no-session-persistence",
            "--input-format",
            "stream-json",
            "--output-format",
            "stream-json",
            "--verbose",
            "-p",
        ]);
    if let Some(config) = isolated {
        command
            .env("CLAUDE_CONFIG_DIR", config)
            .env("CLAUDE_SECURESTORAGE_CONFIG_DIR", config);
    }
    let _process = PROBE_PROCESS.lock().ok()?;
    let started = Utc::now().timestamp();
    let result = claude::run_command(&mut command, 12).ok()?;
    drop(_process);
    if !result.status.success() {
        return None;
    }
    parse(&result.stdout, account, started)
}

/// Caller holds the account lock. A conversation may have reported newer
/// usage while the CLI was fetching this account's limits.
pub(crate) fn record(
    paths: &ClaudePaths,
    account: &Value,
    usage: ClaudeUsage,
) -> anyhow::Result<()> {
    let Some(id) = identity(account) else {
        return Ok(());
    };
    if super::enabled(paths)?
        && !paths.data.join("pending-switch.json").try_exists()?
        && read_record(&paths.data, &id)?
            .is_none_or(|old| old.usage.observed_at < usage.observed_at)
    {
        save_usage(&paths.data, id, usage)?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn reply(email: &str, limits: Value) -> Vec<u8> {
        let init = json!({"type":"control_response","response":{
            "subtype":"success","request_id":"account","response":{"account":{
                "email":email,"apiProvider":"firstParty","organization":"Example"
            }}
        }});
        let quota = json!({"type":"control_response","response":{
            "subtype":"success","request_id":"quota","response":{
                "rate_limits_available":true,"rate_limits":limits
            }
        }});
        format!("{init}\n{quota}\n").into_bytes()
    }

    #[test]
    fn matches_login_and_parses_percentages_and_iso_resets() {
        let mut account = json!({"emailAddress":"A@example.org","organizationName":"Example"});
        let limits = json!({
            "five_hour":{"utilization":52,"utilization_precise":51.7,"resets_at":"2026-12-17T23:30:00+00:00"},
            "seven_day":{"utilization":0,"resets_at":"2026-12-21T19:00:00Z"}
        });
        let output = reply("a@example.org", limits.clone());
        let report = parse(&output, &account, 100).unwrap();
        let short = report.five_hour.unwrap();
        assert_eq!(short.used_percent, 51.7);
        assert_eq!(
            short.resets_at,
            "2026-12-17T23:30:00Z"
                .parse::<DateTime<Utc>>()
                .unwrap()
                .timestamp()
        );
        assert_eq!(report.seven_day.unwrap().used_percent, 0.);
        assert!(parse(&reply("b@example.org", limits), &account, 100).is_none());
        account["organizationName"] = json!("Other");
        assert!(parse(&output, &account, 100).is_none());
    }

    #[test]
    fn missing_invalid_and_expired_limits_are_never_zero_filled() {
        let account = json!({"emailAddress":"a@example.org"});
        for limits in [
            Value::Null,
            json!({"five_hour":{"utilization":101,"resets_at":"2026-12-17T23:30:00Z"}}),
            json!({"seven_day":{"utilization":20,"resets_at":"1970-01-01T00:00:59Z"}}),
        ] {
            assert!(parse(&reply("a@example.org", limits), &account, 100).is_none());
        }
        let weekly = reply(
            "a@example.org",
            json!({
                "seven_day":{"utilization":47,"resets_at":"2026-12-21T19:00:00Z"}
            }),
        );
        let report = parse(&weekly, &account, 100).unwrap();
        assert!(report.five_hour.is_none());
        assert_eq!(report.seven_day.unwrap().used_percent, 47.);
    }

    #[test]
    #[ignore = "requires a signed-in Claude Code subscription with active usage windows"]
    fn live_cli_quota_smoke() {
        let paths = ClaudePaths::current().unwrap();
        let account = &claude::read_json(&paths.metadata).unwrap()["oauthAccount"];
        let report = query(account, None).expect("No verified Claude CLI report");
        assert!(report.five_hour.is_some() || report.seven_day.is_some());
    }
}
