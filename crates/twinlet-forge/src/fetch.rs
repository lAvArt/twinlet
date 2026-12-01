// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT

//! Checksum-verified downloads, both user-initiated and refused when the network is switched off:
//!
//! * the pinned `arduino-cli` (URL, SHA-256 and size from `runtime.lock.json`), unpacked only after the check;
//! * a newer board catalogue (`boards.json` + its `.sha256`) from the project repository.
//!
//! Nothing here talks to any other host, and nothing runs in the background.

use std::path::{Path, PathBuf};
use std::time::Duration;

use serde::Serialize;
use twinlet_proto::{ApiError, Env, ErrorCode, Job};
use twinlet_serial::Catalog;
use twinlet_serial::catalog::{downloaded_path, parse_sha256_file, sha256_hex};

/// Where `twinlet forge catalog update` looks by default: the catalogue file in this project's repository.
pub const CATALOG_URL: &str = "https://github.com/lAvArt/twinlet/raw/main/crates/twinlet-serial/data/boards.json";
/// Largest catalogue accepted.
const MAX_CATALOG: usize = 4 * 1024 * 1024;
/// Largest arduino-cli archive accepted.
const MAX_ARCHIVE: usize = 200 * 1024 * 1024;
/// Plugin id, for finding `runtime.lock.json` in the installed plugin.
const PLUGIN_ID: &str = "io.github.lavart.twinlet";

/// `twinlet/<version> (open-source Omarchy plugin; <repo-url>)` (`project.json` `user_agent`).
pub fn user_agent(env: &Env) -> String {
    format!(
        "twinlet/{} (open-source Omarchy plugin; https://github.com/lAvArt/twinlet)",
        env.version
    )
}

fn client(env: &Env) -> Result<reqwest::Client, ApiError> {
    reqwest::Client::builder()
        .user_agent(user_agent(env))
        .connect_timeout(Duration::from_secs(15))
        .timeout(Duration::from_secs(600))
        .build()
        .map_err(|e| ApiError::internal(format!("HTTP client: {e}")))
}

/// GET a URL into memory, refusing more than `max` bytes. Progress (when sized) goes to `job`.
pub async fn get(env: &Env, url: &str, max: usize, job: Option<&Job>) -> Result<Vec<u8>, ApiError> {
    env.require_network()?;
    let mut resp = client(env)?
        .get(url)
        .send()
        .await
        .map_err(|e| ApiError::internal(format!("download from {url} failed: {e}")))?;
    if !resp.status().is_success() {
        return Err(ApiError::internal(format!(
            "download from {url} failed: HTTP {}",
            resp.status()
        )));
    }
    let total = resp.content_length();
    let mut out = Vec::new();
    let mut last_pct = -1.0;
    while let Some(chunk) = resp
        .chunk()
        .await
        .map_err(|e| ApiError::internal(format!("download interrupted: {e}")))?
    {
        out.extend_from_slice(&chunk);
        if out.len() > max {
            return Err(ApiError::internal(format!(
                "{url} is larger than expected ({} bytes); refused",
                out.len()
            )));
        }
        if let (Some(t), Some(job)) = (total, job)
            && t > 0
        {
            let pct = ((out.len() as f64 / t as f64) * 100.0).floor();
            if pct > last_pct {
                last_pct = pct;
                job.phase("downloading", Some(pct));
            }
        }
    }
    Ok(out)
}

/// One pinned artifact.
#[derive(Debug, Clone, PartialEq)]
pub struct Pinned {
    /// Version.
    pub version: String,
    /// URL.
    pub url: String,
    /// Expected SHA-256 (hex).
    pub sha256: String,
    /// Expected size.
    pub bytes: Option<u64>,
}

/// `runtime.lock.json`: `TWINLET_RUNTIME_LOCK`, else the installed plugin's copy.
pub fn runtime_lock_path(env: &Env) -> Option<PathBuf> {
    if let Some(p) = std::env::var_os("TWINLET_RUNTIME_LOCK").filter(|v| !v.is_empty()) {
        return Some(PathBuf::from(p));
    }
    let _ = env;
    let config = std::env::var_os("XDG_CONFIG_HOME")
        .map(PathBuf::from)
        .or_else(|| std::env::var_os("HOME").map(|h| PathBuf::from(h).join(".config")))?;
    let p = config.join("omarchy/plugins").join(PLUGIN_ID).join("runtime.lock.json");
    p.exists().then_some(p)
}

/// The machine's architecture key in the lock (`x86_64`, `aarch64`).
pub fn arch() -> &'static str {
    std::env::consts::ARCH
}

/// The pinned arduino-cli for this machine, from a lock file's text. Placeholder hashes count as absent.
pub fn pinned_arduino_cli(lock_text: &str) -> Result<Pinned, String> {
    let v: serde_json::Value = serde_json::from_str(lock_text).map_err(|e| format!("runtime.lock.json: {e}"))?;
    let a = &v["arduino_cli"];
    let version = a["version"]
        .as_str()
        .ok_or("runtime.lock.json has no arduino_cli.version")?
        .to_string();
    let art = &a["artifacts"][arch()];
    let url = art["url"]
        .as_str()
        .ok_or_else(|| format!("runtime.lock.json has no arduino-cli for {}", arch()))?;
    let sha = art["sha256"].as_str().unwrap_or("").to_ascii_lowercase();
    if sha.len() != 64 || !sha.bytes().all(|b| b.is_ascii_hexdigit()) || sha.bytes().all(|b| b == b'0') {
        return Err("runtime.lock.json does not pin a real SHA-256 for arduino-cli yet".into());
    }
    if !url.starts_with("https://") && !url.starts_with("http://127.0.0.1") && !url.starts_with("file://") {
        return Err(format!("arduino-cli URL {url} is not https"));
    }
    Ok(Pinned {
        version,
        url: url.to_string(),
        sha256: sha,
        bytes: art["bytes"].as_u64(),
    })
}

/// Check a download against its pin.
pub fn verify(data: &[u8], pin: &Pinned) -> Result<(), ApiError> {
    if let Some(b) = pin.bytes
        && data.len() as u64 != b
    {
        return Err(ApiError::internal(format!(
            "the downloaded arduino-cli is {} bytes, the pin says {b}; it was deleted and nothing was installed",
            data.len()
        )));
    }
    let have = sha256_hex(data);
    if have != pin.sha256 {
        return Err(ApiError::internal(format!(
            "the downloaded arduino-cli does not match its pinned SHA-256 ({have} instead of {}); it was deleted and \
             nothing was installed",
            pin.sha256
        )));
    }
    Ok(())
}

/// Download, verify, then unpack `arduino-cli` into `<data>/runtime/arduino-cli/<version>/`. Returns the binary.
pub async fn fetch_arduino_cli(env: &Env, job: Option<&Job>) -> Result<PathBuf, ApiError> {
    let missing = |why: String| ApiError::new(ErrorCode::ToolchainMissing).with("reason", why);
    let lock = runtime_lock_path(env)
        .ok_or_else(|| missing("no runtime.lock.json to take the pinned arduino-cli from".into()))?;
    let text = std::fs::read_to_string(&lock).map_err(|e| missing(format!("{}: {e}", lock.display())))?;
    let pin = pinned_arduino_cli(&text).map_err(missing)?;
    install_pinned(env, &pin, job).await
}

/// [`fetch_arduino_cli`] for an explicit pin.
pub async fn install_pinned(env: &Env, pin: &Pinned, job: Option<&Job>) -> Result<PathBuf, ApiError> {
    if let Some(j) = job {
        j.phase("downloading arduino-cli", Some(0.0));
    }
    let data = if let Some(path) = pin.url.strip_prefix("file://") {
        std::fs::read(path).map_err(|e| ApiError::internal(format!("{path}: {e}")))?
    } else {
        get(env, &pin.url, MAX_ARCHIVE, job).await?
    };
    // Verification sits directly between download and unpack: an unverified archive never touches the disk
    // outside a temporary folder that is removed either way.
    verify(&data, pin)?;
    let dest_dir = env.paths.arduino_cli_dir(&pin.version);
    let tmp = env.paths.cache_dir.join(format!("arduino-cli-{}.partial", pin.version));
    let _ = std::fs::remove_dir_all(&tmp);
    std::fs::create_dir_all(&tmp).map_err(|e| ApiError::internal(e.to_string()))?;
    let archive = tmp.join("arduino-cli.tar.gz");
    std::fs::write(&archive, &data).map_err(|e| ApiError::internal(e.to_string()))?;
    if let Some(j) = job {
        j.phase("unpacking arduino-cli", None);
    }
    let st = tokio::process::Command::new("tar")
        .arg("-xzf")
        .arg(&archive)
        .arg("-C")
        .arg(&tmp)
        .arg("arduino-cli")
        .status()
        .await
        .map_err(|e| ApiError::internal(format!("tar: {e}")))?;
    let bin = tmp.join("arduino-cli");
    if !st.success() || !bin.is_file() {
        let _ = std::fs::remove_dir_all(&tmp);
        return Err(ApiError::internal(
            "the arduino-cli archive does not contain an arduino-cli binary".to_string(),
        ));
    }
    std::fs::create_dir_all(&dest_dir).map_err(|e| ApiError::internal(e.to_string()))?;
    let dest = dest_dir.join("arduino-cli");
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&bin, std::fs::Permissions::from_mode(0o755))
            .map_err(|e| ApiError::internal(e.to_string()))?;
    }
    std::fs::rename(&bin, &dest).map_err(|e| ApiError::internal(e.to_string()))?;
    let _ = std::fs::remove_dir_all(&tmp);
    Ok(dest)
}

/// What a catalogue update did.
#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct CatalogUpdate {
    /// Revision in use before.
    pub revision_before: i64,
    /// Revision of the fetched file.
    pub revision_fetched: i64,
    /// Whether it replaced the one in use.
    pub updated: bool,
    /// Boards in the fetched file.
    pub boards: usize,
    /// SHA-256 that was verified.
    pub sha256: String,
    /// Plain-language summary.
    pub message: String,
}

/// Fetch a newer board catalogue: the file and its `.sha256` (or a digest the caller pins), verified, parsed and
/// checked for a higher revision before it replaces anything. A failure leaves the catalogue in use untouched.
pub async fn catalog_update(
    env: &Env,
    url: Option<&str>,
    pinned_sha256: Option<&str>,
) -> Result<CatalogUpdate, ApiError> {
    env.require_network()?;
    let url = url.unwrap_or(CATALOG_URL);
    let want = match pinned_sha256 {
        Some(s) => parse_sha256_file(s).ok_or_else(|| ApiError::invalid_params("the SHA-256 must be 64 hex digits"))?,
        None => {
            let sum = get(env, &format!("{url}.sha256"), 4096, None).await?;
            parse_sha256_file(&String::from_utf8_lossy(&sum))
                .ok_or_else(|| ApiError::internal(format!("{url}.sha256 is not a SHA-256 checksum file")))?
        }
    };
    let data = get(env, url, MAX_CATALOG, None).await?;
    let have = sha256_hex(&data);
    if have != want {
        return Err(ApiError::internal(format!(
            "the downloaded board catalogue does not match its checksum ({have} instead of {want}); nothing was changed"
        )));
    }
    let text =
        String::from_utf8(data).map_err(|_| ApiError::internal("the board catalogue is not UTF-8 text".to_string()))?;
    let cat = Catalog::parse(&text)
        .map_err(|e| ApiError::internal(format!("the fetched board catalogue was refused: {e}")))?;
    let (current, _) = Catalog::load(&env.paths);
    let before = current.revision;
    if cat.revision <= before {
        return Ok(CatalogUpdate {
            revision_before: before,
            revision_fetched: cat.revision,
            updated: false,
            boards: cat.boards.len(),
            sha256: have,
            message: format!("The board catalogue is already up to date (revision {before})."),
        });
    }
    let dest = downloaded_path(&env.paths);
    write_pair(&dest, text.as_bytes(), &format!("{have}  boards.json\n"))
        .map_err(|e| ApiError::internal(format!("cannot save the catalogue: {e}")))?;
    Ok(CatalogUpdate {
        revision_before: before,
        revision_fetched: cat.revision,
        updated: true,
        boards: cat.boards.len(),
        sha256: have,
        message: format!(
            "Board catalogue updated from revision {before} to {} ({} boards).",
            cat.revision,
            cat.boards.len()
        ),
    })
}

fn write_pair(dest: &Path, data: &[u8], sum: &str) -> std::io::Result<()> {
    let dir = dest.parent().ok_or_else(|| std::io::Error::other("no folder"))?;
    std::fs::create_dir_all(dir)?;
    let tmp = dir.join(".boards.json.tmp");
    std::fs::write(&tmp, data)?;
    // The checksum file is written first: a crash between the two renames leaves a pair that fails verification
    // and is ignored (the built-in catalogue is used), never a half-trusted file.
    let sum_path = dest.with_extension("json.sha256");
    std::fs::write(dir.join(".boards.json.sha256.tmp"), sum)?;
    std::fs::rename(dir.join(".boards.json.sha256.tmp"), &sum_path)?;
    std::fs::rename(&tmp, dest)
}
