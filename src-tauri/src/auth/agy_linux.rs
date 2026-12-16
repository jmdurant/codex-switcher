use super::antigravity_cli::ensure_stopped;
use anyhow::{ensure, Context, Result};
use secret_service::blocking::{Item, SecretService};
use secret_service::EncryptionType;
use std::collections::HashMap;

const SESSION_MARKER: &str = ".gemini/antigravity-unified-session";

fn credential_attributes(home: &std::path::Path) -> Result<HashMap<&'static str, &'static str>> {
    // agy selects its keyring namespace by the session marker. Both entries
    // can coexist, so falling back to a stale login would change the identity.
    let username = if home.join(SESSION_MARKER).try_exists()? {
        "antigravity-unified"
    } else {
        "antigravity"
    };
    Ok(HashMap::from([("service", "gemini"), ("username", username)]))
}

pub(super) fn seed_private_login(credential: &[u8]) -> Result<()> {
    let home = dirs::home_dir().context("Missing private agy home")?;
    let service = SecretService::connect(EncryptionType::Dh)?;
    let collection = service.get_default_collection()?;
    ensure!(collection.get_all_items()?.is_empty(), "Expected an empty private keyring");
    if serde_json::from_slice::<serde_json::Value>(credential)
        .is_ok_and(|value| value["unified"] == true)
    {
        super::atomic::write_private(&home.join(SESSION_MARKER), b"")?;
    }
    collection.create_item("agy quota", credential_attributes(&home)?, credential, false, "text/plain")?;
    Ok(())
}

fn find_credential_item<'a>(service: &'a SecretService<'_>) -> Result<Option<Item<'a>>> {
    let mut matches = service
        .search_items(credential_attributes(&dirs::home_dir().context("Missing agy home")?)?)
        .context("Could not look up the agy login in the Linux keyring")?;
    ensure!(
        matches.unlocked.len() + matches.locked.len() <= 1,
        "Multiple agy logins found in the Linux keyring"
    );
    ensure!(
        matches.locked.is_empty(),
        "The Linux keyring is locked. Unlock it before using the agy account switcher."
    );
    Ok(matches.unlocked.pop())
}

fn credential_item<'a>(service: &'a SecretService<'_>) -> Result<Item<'a>> {
    find_credential_item(service)?
        .context("No agy login found in the Linux keyring. Sign in with agy first.")
}

pub(crate) fn has_credential() -> Result<bool> {
    let service = SecretService::connect(EncryptionType::Dh)
        .context("Could not connect to Linux Secret Service")?;
    let item = find_credential_item(&service)?;
    Ok(item.is_some())
}

pub(crate) fn restore_missing_credential(credential: &[u8]) -> Result<()> {
    let service = SecretService::connect(EncryptionType::Dh)?;
    if find_credential_item(&service)?.is_some() {
        return Ok(());
    }
    ensure_stopped()?;
    let collection = service.get_default_collection()?;
    collection
        .create_item(
            "agy login",
            credential_attributes(&dirs::home_dir().context("Missing agy home")?)?,
            credential,
            false,
            "text/plain",
        )
        .context("Could not restore the previous agy login in the Linux keyring")?;
    Ok(())
}

pub(crate) fn read_credential() -> Result<Vec<u8>> {
    let service = SecretService::connect(EncryptionType::Dh)
        .context("Could not connect to Linux Secret Service")?;
    let item = credential_item(&service)?;
    item.get_secret()
        .context("Could not read the agy login from the Linux keyring")
}

pub(crate) fn replace_credential(expected: &[u8], replacement: &[u8]) -> Result<()> {
    let service = SecretService::connect(EncryptionType::Dh)
        .context("Could not connect to Linux Secret Service")?;
    let item = credential_item(&service)?;
    ensure!(
        item.get_secret()? == expected,
        "The agy login changed during the operation. Verify the active account before retrying."
    );
    let content_type = item.get_secret_content_type()?;
    item.set_secret(replacement, &content_type)
        .context("Could not update the agy login in the Linux keyring")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keyring_namespace_follows_agy_session_mode() {
        let home = tempfile::tempdir().unwrap();
        assert_eq!(credential_attributes(home.path()).unwrap()["username"], "antigravity");
        super::super::atomic::write_private(&home.path().join(SESSION_MARKER), b"").unwrap();
        assert_eq!(credential_attributes(home.path()).unwrap()["username"], "antigravity-unified");
    }
}
