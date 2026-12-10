//! Launch the provider's interactive sign-in in a local terminal, then capture it.

use std::ffi::OsStr;
#[cfg(target_os = "linux")]
use std::io::ErrorKind;
use std::path::Path;
use std::process::Command;

use anyhow::{bail, ensure, Context, Result};
use serde::{Deserialize, Serialize};

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ProviderLogin {
    Claude,
    Agy,
}

impl ProviderLogin {
    fn cli(self) -> &'static str {
        match self {
            Self::Claude => "claude",
            Self::Agy => "agy",
        }
    }
}

#[derive(Serialize, Deserialize)]
struct LoginReceipt {
    error: Option<String>,
}

pub fn open(provider: ProviderLogin) -> Result<()> {
    #[cfg(target_os = "linux")]
    if matches!(provider, ProviderLogin::Agy) {
        if super::antigravity_cli::has_credential()? {
            super::antigravity::save_current_agy_before_add()?;
            return add_isolated_agy();
        }
        if super::antigravity_cli::ensure_stopped().is_err() {
            return add_isolated_agy();
        }
    }
    let previous_agy = if matches!(provider, ProviderLogin::Agy) {
        super::antigravity_cli::ensure_stopped()?;
        super::antigravity_cli::has_credential()?
            .then(super::antigravity_cli::read_credential)
            .transpose()?
    } else {
        None
    };
    let result = open_terminal(provider.cli());
    if let (Err(error), Some(previous)) = (&result, previous_agy) {
        if let Err(recovery) = super::antigravity_cli::restore_missing_credential(&previous) {
            return Err(anyhow::anyhow!(
                "{error:#}. Could not restore the previous agy login: {recovery:#}"
            ));
        }
    }
    result
}

fn open_terminal(provider: &str) -> Result<()> {
    let exchange = tempfile::tempdir()?;
    let receipt_path = exchange.path().join("receipt.json");
    let executable = std::env::current_exe()?;
    launch_helper(&executable, provider, &receipt_path)?;
    let receipt: LoginReceipt = serde_json::from_slice(
        &std::fs::read(&receipt_path)
            .context("The sign-in window closed before the login was captured")?,
    )?;
    if let Some(error) = receipt.error {
        bail!(error);
    }
    Ok(())
}

#[cfg(target_os = "macos")]
fn launch_helper(executable: &Path, provider: &str, receipt: &Path) -> Result<()> {
    use std::os::unix::fs::PermissionsExt;
    use std::time::{Duration, Instant};

    let script = receipt.with_file_name("Provider sign-in.command");
    let started = receipt.with_file_name("started");
    let quote = |path: &Path| format!("'{}'", path.to_string_lossy().replace('\'', "'\"'\"'"));
    // LaunchServices opens the script in Terminal without an Apple Events grant.
    // exec preserves the PID, allowing closure of just this tab to cancel the wait.
    let body = format!(
        "#!/bin/sh\nprintf '%s' \"$$\" > {}\nexec {} --provider-login {} {}\n",
        quote(&started),
        quote(executable),
        provider,
        quote(receipt)
    );
    std::fs::write(&script, body)?;
    std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o700))?;
    ensure!(
        Command::new("/usr/bin/open")
            .args(["-a", "Terminal"])
            .arg(script)
            .status()?
            .success(),
        "Could not launch Terminal for sign-in"
    );
    let deadline = Instant::now() + Duration::from_secs(60);
    while !receipt.try_exists()? {
        if let Some(pid) = std::fs::read_to_string(&started)
            .ok()
            .and_then(|s| s.parse::<u32>().ok())
        {
            let running = Command::new("/bin/kill")
                .args(["-0", &pid.to_string()])
                .output()?
                .status
                .success();
            ensure!(
                running || receipt.try_exists()?,
                "The sign-in terminal closed before capture"
            );
        } else {
            ensure!(
                Instant::now() < deadline,
                "Terminal did not start the provider sign-in"
            );
        }
        std::thread::sleep(Duration::from_millis(300));
    }
    Ok(())
}

#[cfg(windows)]
fn launch_helper(executable: &Path, provider: &str, receipt: &Path) -> Result<()> {
    use std::os::windows::process::CommandExt;
    // A console PowerShell waits for the GUI-subsystem helper. The helper
    // opens this console's handles for the interactive provider CLI.
    let status = crate::commands::process::windows_powershell_command()
        .creation_flags(0x00000010)
        .args(["-NoProfile", "-Command", "& $env:SWITCHER_LOGIN_EXE --provider-login $env:SWITCHER_LOGIN_PROVIDER $env:SWITCHER_LOGIN_RECEIPT | Out-Null; exit $LASTEXITCODE"])
        .env("SWITCHER_LOGIN_EXE", executable).env("SWITCHER_LOGIN_PROVIDER", provider)
        .env("SWITCHER_LOGIN_RECEIPT", receipt).status()?;
    ensure!(
        status.success(),
        "Could not open the provider sign-in console"
    );
    Ok(())
}

#[cfg(target_os = "linux")]
const LINUX_TERMINALS: &[(&str, &[&str])] = &[
    ("gnome-terminal", &["--wait", "--"]),
    ("konsole", &["--nofork", "-e"]),
    ("xterm", &["-e"]),
];

#[cfg(target_os = "linux")]
fn launch_helper(executable: &Path, provider: &str, receipt: &Path) -> Result<()> {
    for &(terminal, flags) in LINUX_TERMINALS {
        match Command::new(terminal)
            .args(flags)
            .arg(executable)
            .args(["--provider-login", provider])
            .arg(receipt)
            .status()
        {
            Ok(_) => return Ok(()),
            Err(error) if error.kind() == ErrorKind::NotFound => continue,
            Err(error) => {
                return Err(error).context("Could not open the provider sign-in terminal")
            }
        }
    }
    bail!("No supported terminal found. Open the CLI, sign in, then use Capture in the switcher.")
}

pub fn run_in_terminal(provider: &OsStr, receipt: &Path) -> Result<()> {
    #[cfg(windows)]
    unsafe {
        windows_sys::Win32::System::Console::AttachConsole(
            windows_sys::Win32::System::Console::ATTACH_PARENT_PROCESS,
        );
    }
    let result = match provider.to_str() {
        Some("claude") => sign_in_and_capture(ProviderLogin::Claude),
        Some("agy") => sign_in_and_capture(ProviderLogin::Agy),
        #[cfg(target_os = "linux")]
        Some("agy-isolated") => add_isolated_agy(),
        _ => bail!("Unsupported provider"),
    };
    let receipt_body = LoginReceipt {
        error: result.as_ref().err().map(|error| format!("{error:#}")),
    };
    super::atomic::write_private(receipt, &serde_json::to_vec(&receipt_body)?)?;
    result
}

fn show_instruction(text: &str) -> Result<()> {
    #[cfg(windows)]
    {
        use std::io::Write;
        writeln!(
            std::fs::OpenOptions::new().write(true).open("CONOUT$")?,
            "{text}"
        )?;
    }
    #[cfg(not(windows))]
    println!("{text}");
    Ok(())
}

fn sign_in_and_capture(provider: ProviderLogin) -> Result<()> {
    let home = dirs::home_dir().context("Could not find your home directory")?;
    let mut command = Command::new(super::antigravity_cli::provider_executable(provider.cli())?);
    command
        .current_dir(&home)
        .env("PATH", super::antigravity_cli::agy_path()?);
    #[cfg(windows)]
    {
        use std::fs::OpenOptions;
        command
            .stdin(std::fs::File::open("CONIN$")?)
            .stdout(OpenOptions::new().write(true).open("CONOUT$")?)
            .stderr(OpenOptions::new().write(true).open("CONOUT$")?);
    }
    if matches!(provider, ProviderLogin::Claude) && super::claude::running_count()? > 0 {
        show_instruction("Sign in to the additional Claude account. Your running sessions will keep their current login.")?;
        return super::claude::add_isolated_login(&mut command);
    }
    let previous = match provider {
        ProviderLogin::Claude => super::claude::prepare_interactive_login()?,
        ProviderLogin::Agy => {
            super::antigravity_cli::ensure_stopped()?;
            if super::antigravity_cli::has_credential()? {
                show_instruction("In agy, enter /logout, sign in to the other Google account, then exit agy to save it.")?;
                Some(super::capture_agy_account(String::new())?.id)
            } else {
                show_instruction("Sign in with Google and exit agy to save the account.")?;
                None
            }
        }
    };
    if matches!(provider, ProviderLogin::Claude) {
        command.args(["auth", "login", "--claudeai"]);
    }
    let status = command
        .status()
        .with_context(|| format!("Could not start {}", provider.cli()))?;
    if matches!(provider, ProviderLogin::Claude) {
        ensure!(status.success(), "Claude sign-in did not complete");
    }
    if matches!(provider, ProviderLogin::Agy)
        && previous.is_some()
        && !super::antigravity_cli::has_credential()?
    {
        show_instruction("Sign in with Google, then exit agy to save the new account.")?;
        command
            .status()
            .context("Could not reopen agy for sign-in")?;
    }
    let captured = match provider {
        ProviderLogin::Claude => super::claude::capture_interactive_login()?,
        ProviderLogin::Agy => super::capture_agy_account(String::new())?.id,
    };
    ensure!(
        Some(captured) != previous,
        "You signed in to the same account. Choose a different account to add another login."
    );
    Ok(())
}

/// The browser and terminal emulator need the desktop bus. The agy process
/// inside the terminal needs the private bus, whose lifetime the GUI owns.
#[cfg(target_os = "linux")]
fn install_desktop_launchers(bin: &Path) -> Result<()> {
    use std::os::unix::{ffi::OsStrExt, fs::PermissionsExt};

    let opener = super::antigravity_cli::provider_executable("xdg-open")?;
    std::fs::create_dir(bin)?;
    let mut script = b"#!/bin/sh\nset -e\n".to_vec();
    fn literal(script: &mut Vec<u8>, value: &OsStr) {
        script.push(b'\'');
        for byte in value.as_bytes() {
            if *byte == b'\'' { script.extend_from_slice(b"'\\''"); }
            else { script.push(*byte); }
        }
        script.push(b'\'');
    }
    for name in ["HOME", "PATH", "BROWSER", "DBUS_SESSION_BUS_ADDRESS", "DBUS_SESSION_BUS_PID",
        "DBUS_SESSION_BUS_WINDOWID", "GNOME_KEYRING_CONTROL", "XDG_RUNTIME_DIR", "XDG_CONFIG_HOME",
        "XDG_CACHE_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME"] {
        if let Some(value) = std::env::var_os(name) {
            script.extend_from_slice(format!("export {name}=").as_bytes());
            literal(&mut script, &value);
        } else {
            script.extend_from_slice(format!("unset {name}").as_bytes());
        }
        script.push(b'\n');
    }
    let (terminal, flags) = LINUX_TERMINALS.iter().find_map(|(name, flags)| {
        super::antigravity_cli::provider_executable(name).ok().map(|exe| (exe, flags))
    }).context("Install a supported terminal to open agy sign-in")?;
    // Save the private environment in the command arguments before restoring
    // the desktop environment for the terminal emulator (which may use D-Bus).
    let mut terminal_script = br#"#!/bin/sh
set -e
set -- /usr/bin/env "HOME=$HOME" "PATH=$PATH" "BROWSER=$BROWSER" "DBUS_SESSION_BUS_ADDRESS=$DBUS_SESSION_BUS_ADDRESS" "GNOME_KEYRING_CONTROL=$GNOME_KEYRING_CONTROL" "XDG_RUNTIME_DIR=$XDG_RUNTIME_DIR" "XDG_CONFIG_HOME=$XDG_CONFIG_HOME" "XDG_CACHE_HOME=$XDG_CACHE_HOME" "XDG_DATA_HOME=$XDG_DATA_HOME" "XDG_STATE_HOME=$XDG_STATE_HOME" "$@"
"#.to_vec();
    terminal_script.extend_from_slice(&script);
    terminal_script.extend_from_slice(b"exec ");
    literal(&mut terminal_script, terminal.as_os_str());
    for flag in *flags {
        terminal_script.push(b' ');
        literal(&mut terminal_script, OsStr::new(flag));
    }
    terminal_script.extend_from_slice(b" \"$@\"\n");
    let launcher = bin.join("login-terminal");
    std::fs::write(&launcher, terminal_script)?;
    std::fs::set_permissions(launcher, std::fs::Permissions::from_mode(0o700))?;

    script.extend_from_slice(b"exec ");
    literal(&mut script, opener.as_os_str());
    script.extend_from_slice(b" \"$@\"\n");
    let wrapper = bin.join("xdg-open");
    std::fs::write(&wrapper, script)?;
    std::fs::set_permissions(&wrapper, std::fs::Permissions::from_mode(0o700))?;

    if let Ok(gio) = super::antigravity_cli::provider_executable("gio") {
        let mut script = b"#!/bin/sh\nif [ \"$1\" = open ]; then shift; exec ".to_vec();
        literal(&mut script, wrapper.as_os_str());
        script.extend_from_slice(b" \"$@\"; fi\nexec ");
        literal(&mut script, gio.as_os_str());
        script.extend_from_slice(b" \"$@\"\n");
        let file = bin.join("gio");
        std::fs::write(&file, script)?;
        std::fs::set_permissions(file, std::fs::Permissions::from_mode(0o700))?;
    }
    Ok(())
}

/// agy uses a fixed Secret Service entry. A private bus and keyring let another
/// terminal authenticate without replacing the desktop's current credential.
#[cfg(target_os = "linux")]
fn add_isolated_agy() -> Result<()> {
    use std::os::unix::fs::PermissionsExt;
    let folder = tempfile::Builder::new()
        .permissions(std::fs::Permissions::from_mode(0o700))
        .tempdir()?;
    let home = folder.path();
    let result = home.join("login.json");
    let agy = super::antigravity_cli::provider_executable("agy")?;
    let bin = home.join("desktop-open");
    install_desktop_launchers(&bin)?;
    let cli_path = super::antigravity_cli::agy_path()?;
    let path = std::env::join_paths(std::iter::once(bin.clone()).chain(std::env::split_paths(&cli_path)))?;
    show_instruction("Sign in to the additional Google account and exit agy to save it. If the browser does not open, open the sign-in link in your browser.")?;
    let status = Command::new("dbus-run-session")
        .args(["--", "/bin/sh", "-ec", r#"
            head -c 32 /dev/urandom | base64 | gnome-keyring-daemon --unlock --components=secrets >/dev/null
            "$4" "$1" || :
            exec "$2" --agy-save-isolated-login "$3"
        "#, "agy-login"])
        .arg(agy).arg(std::env::current_exe()?).arg(&result).arg(bin.join("login-terminal"))
        .env("HOME", home).env("XDG_RUNTIME_DIR", home)
        .env("XDG_CONFIG_HOME", home.join("config")).env("XDG_CACHE_HOME", home.join("cache"))
        .env("XDG_DATA_HOME", home.join("data")).env("XDG_STATE_HOME", home.join("state"))
        .env("GNOME_KEYRING_CONTROL", home.join("keyring")).env("BROWSER", bin.join("xdg-open"))
        .env("PATH", path).current_dir(home).status()
        .context("Could not start an isolated agy login using dbus-run-session")?;
    ensure!(status.success(), "Could not capture a verified agy login. Complete Google sign-in and wait for agy to show your account before closing its window.");
    let (email, credential): (String, Vec<u8>) = serde_json::from_slice(&std::fs::read(result)?)?;
    super::antigravity::save_additional_agy_account(email, &credential)
}

/// Run the CLI's quota command with a saved login on a private Secret Service bus.
#[cfg(target_os = "linux")]
pub(super) fn isolated_agy_quota(credential: &[u8]) -> Result<(super::antigravity_cli::AgyUsageInfo, Option<Vec<u8>>)> {
    let (usage, refreshed, _) = isolated_agy_request(credential, false)?;
    Ok((usage, refreshed))
}

#[cfg(target_os = "linux")]
pub(super) fn isolated_agy_request(credential: &[u8], warm: bool) -> Result<(super::antigravity_cli::AgyUsageInfo, Option<Vec<u8>>, Option<String>)> {
    use std::io::{Seek, Write};
    use std::process::Stdio;
    let folder = tempfile::tempdir()?;
    let home = folder.path();
    let mut input = tempfile::tempfile()?;
    input.write_all(credential)?;
    input.rewind()?;
    let mut command = Command::new("dbus-run-session");
    command.args(["--", "/bin/sh", "-ec", r#"
        test -n "$DBUS_SESSION_BUS_ADDRESS" && test "$DBUS_SESSION_BUS_ADDRESS" != "$SWITCHER_PARENT_BUS"
        head -c 32 /dev/urandom | base64 | gnome-keyring-daemon --unlock --components=secrets >/dev/null
        exec "$1" "$2"
    "#, "agy-quota"])
        .arg(std::env::current_exe()?)
        .arg(if warm { "--agy-isolated-warmup" } else { "--agy-isolated-quota" })
        .env("SWITCHER_PARENT_BUS", std::env::var_os("DBUS_SESSION_BUS_ADDRESS").unwrap_or_default())
        .env("HOME", home).env("XDG_RUNTIME_DIR", home)
        .env("XDG_CONFIG_HOME", home.join("config")).env("XDG_CACHE_HOME", home.join("cache"))
        .env("XDG_DATA_HOME", home.join("data")).env("XDG_STATE_HOME", home.join("state"))
        .env("GNOME_KEYRING_CONTROL", home.join("keyring")).env("PATH", super::antigravity_cli::agy_path()?)
        .current_dir(home).stdin(Stdio::from(input));
    let result = super::claude::run_command(&mut command, if warm { 75 } else { 30 })?;
    ensure!(result.status.success(), "Saved agy request failed. Check the login, Gemini quota and model availability.");
    let refreshed = match std::fs::read(home.join("refreshed-login")) {
        Ok(bytes) => Some(bytes),
        Err(error) if error.kind() == ErrorKind::NotFound => None,
        Err(error) => return Err(error.into()),
    };
    let error = if warm && home.join("warmup-error").try_exists()? {
        Some(std::fs::read_to_string(home.join("warmup-error"))?)
    } else { None };
    Ok((serde_json::from_slice(&result.stdout)?, refreshed, error))
}

#[cfg(target_os = "linux")]
pub fn print_isolated_agy_quota(warm: bool) -> Result<()> {
    use std::io::Read;
    let bus = std::env::var("DBUS_SESSION_BUS_ADDRESS")?;
    ensure!(!bus.is_empty() && bus != std::env::var("SWITCHER_PARENT_BUS")?, "A private bus is required");
    let mut credential = Vec::new();
    std::io::stdin().take(1024 * 1024).read_to_end(&mut credential)?;
    ensure!(!credential.is_empty(), "Missing saved login");
    let service = secret_service::blocking::SecretService::connect(secret_service::EncryptionType::Dh)?;
    let collection = service.get_default_collection()?;
    ensure!(collection.get_all_items()?.is_empty(), "Expected an empty private keyring");
    collection.create_item("agy quota", std::collections::HashMap::from([("service", "gemini"), ("username", "antigravity")]),
        &credential, false, "text/plain")?;
    let report = super::antigravity_cli::query_usage()?;
    if warm {
        if let Err(error) = super::antigravity::check_agy_warmup_quota(&report)
            .and_then(|()| super::antigravity_cli::warm_gemini_pool()) {
            super::atomic::write_private(&std::env::current_dir()?.join("warmup-error"), error.to_string().as_bytes())?;
        }
    }
    let refreshed = super::antigravity_cli::read_credential()?;
    if refreshed != credential {
        super::atomic::write_private(&std::env::current_dir()?.join("refreshed-login"), &refreshed)?;
    }
    serde_json::to_writer(std::io::stdout(), &report)?;
    Ok(())
}

#[cfg(target_os = "linux")]
pub fn export_isolated_agy_login(file: &Path) -> Result<()> {
    let login = super::antigravity::read_agy_login()?;
    super::atomic::write_private(file, &serde_json::to_vec(&login)?)
}
