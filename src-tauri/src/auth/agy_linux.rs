use super::antigravity_cli::ensure_stopped;
use anyhow::{ensure, Context, Result};
use secret_service::blocking::{Item, SecretService};
use secret_service::EncryptionType;
use std::collections::HashMap;

fn find_credential_item<'a>(service: &'a SecretService<'_>) -> Result<Option<Item<'a>>> {
    let mut matches = service
        .search_items(HashMap::from([
            ("service", "gemini"),
            ("username", "antigravity"),
        ]))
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
            HashMap::from([("service", "gemini"), ("username", "antigravity")]),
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
