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
    let previous_agy = if matches!(provider, ProviderLogin::Agy) {
        super::antigravity_cli::ensure_stopped()?;
        super::antigravity_cli::has_credential()?
            .then(super::antigravity_cli::read_credential)
            .transpose()?
    } else {
        None
    };
    let result = open_terminal(provider);
    if let (Err(error), Some(previous)) = (&result, previous_agy) {
        if let Err(recovery) = super::antigravity_cli::restore_missing_credential(&previous) {
            return Err(anyhow::anyhow!(
                "{error:#}. Could not restore the previous agy login: {recovery:#}"
            ));
        }
    }
    result
}

fn open_terminal(provider: ProviderLogin) -> Result<()> {
    let exchange = tempfile::tempdir()?;
    let receipt_path = exchange.path().join("receipt.json");
    let executable = std::env::current_exe()?;
    launch_helper(&executable, provider.cli(), &receipt_path)?;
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
fn launch_helper(executable: &Path, provider: &str, receipt: &Path) -> Result<()> {
    for (terminal, flags) in [
        ("gnome-terminal", &["--wait", "--"][..]),
        ("konsole", &["--nofork", "-e"][..]),
        ("xterm", &["-e"][..]),
    ] {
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
    let provider = match provider.to_str() {
        Some("claude") => ProviderLogin::Claude,
        Some("agy") => ProviderLogin::Agy,
        _ => bail!("Unsupported provider"),
    };
    let result = sign_in_and_capture(provider);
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
