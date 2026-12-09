use super::*;
use std::os::unix::fs::PermissionsExt;
use std::process::{Command, Stdio};

/// Invokes the GUI backend and MCP executor with the real Secret Service
/// adapter, in a separate bus and home directory owned by this test.
#[test]
#[ignore = "requires dbus-run-session, gnome-keyring-daemon and python3-gi Secret"]
fn isolated_linux_agy_gui_and_mcp() {
    let name = "mcp::agy_parity::isolated_linux_agy_gui_and_mcp";
    let Some(home) = std::env::var_os("SWITCHER_PARITY_HOME").map(PathBuf::from) else {
        let dir = tempfile::tempdir().unwrap();
        let home = dir.path();
        fs::write(home.join("private-session"), "").unwrap();
        let runtime = home.join("runtime");
        fs::create_dir(&runtime).unwrap();
        fs::set_permissions(&runtime, fs::Permissions::from_mode(0o700)).unwrap();
        let status = Command::new("dbus-run-session")
            .arg("--")
            .arg(std::env::current_exe().unwrap())
            .args(["--exact", name, "--ignored", "--nocapture"])
            .env("HOME", home)
            .env("SWITCHER_PARITY_HOME", home)
            .env("XDG_RUNTIME_DIR", &runtime)
            .env("XDG_DATA_HOME", home.join("data"))
            .env("XDG_CONFIG_HOME", home.join("config"))
            .env_remove("GNOME_KEYRING_CONTROL")
            .env_remove("DISPLAY")
            .env_remove("WAYLAND_DISPLAY")
            .status()
            .unwrap();
        assert!(status.success());
        return;
    };
    assert_eq!(dirs::home_dir().as_ref(), Some(&home));
    assert!(home.join("private-session").is_file());
    let mut daemon = Command::new("gnome-keyring-daemon")
        .args(["--unlock", "--components=secrets"])
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .spawn()
        .unwrap();
    use std::io::Write;
    daemon
        .stdin
        .take()
        .unwrap()
        .write_all(b"fixture-password")
        .unwrap();
    assert!(daemon.wait().unwrap().success());

    let bin = home.join("bin");
    fs::create_dir(&bin).unwrap();
    for (name, body) in [
        ("agy", include_str!("agy_linux.py")),
        ("ps", "#!/bin/sh\nexit 0\n"),
    ] {
        let file = bin.join(name);
        fs::write(&file, body).unwrap();
        fs::set_permissions(file, fs::Permissions::from_mode(0o700)).unwrap();
    }
    std::env::set_var(
        "PATH",
        std::env::join_paths([bin, PathBuf::from("/usr/bin"), PathBuf::from("/bin")]).unwrap(),
    );
    let capture = |label: &str| {
        assert!(Command::new("agy")
            .args(["seed", label])
            .status()
            .unwrap()
            .success());
        auth::capture_agy_account(label.into()).unwrap().id
    };
    let first = capture("first");
    let second = capture("second");
    assert_ne!(first, second);
    let runtime = tokio::runtime::Runtime::new().unwrap();
    let quota = || {
        runtime
            .block_on(quota_options(json!({"provider":"agy"})))
            .unwrap()
    };
    let view = quota();
    assert_eq!(view["accounts"].as_array().unwrap().len(), 2);
    assert_eq!(view["current_login"]["email"], "second@example.test");
    assert_eq!(
        view["current_login"]["usage"]["gemini"]["weekly"]["remaining_percent"],
        65
    );
    assert!(auth::switch_antigravity_account(&first, false).unwrap());
    assert_eq!(quota()["active_account_id"], first);
    let switch = |from: &str, to: &str| {
        let op = Uuid::new_v4().to_string();
        let args = json!({"provider":"agy","expected_active_account_id":from,"account_id":to,"operation_id":op});
        runtime.block_on(execute_operation(
            &op,
            "switch_provider_account",
            &args.to_string(),
        ))
    };
    assert_eq!(
        switch(&first, &second).unwrap()["activation_verified"],
        true
    );
    fs::write(home.join("exhausted"), "").unwrap();
    assert!(switch(&second, &first).is_err());
    assert_eq!(quota()["active_account_id"], second);
    assert_eq!(quota()["current_login"]["email"], "second@example.test");
}
