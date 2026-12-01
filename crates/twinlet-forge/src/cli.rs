// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT

//! `arduino-cli` as a subprocess (`01-architecture.md` § Toolchain).
//!
//! * Lookup: `TWINLET_ARDUINO_CLI`, `config.toml` `toolchain.arduino_cli`, `PATH`, mise installs, then the copy
//!   Twinlet fetched itself (`<data>/runtime/arduino-cli/<version>/arduino-cli`).
//! * Only the `version core board lib compile upload` subcommands exist here ([`Sub`]); no account, ever.
//! * The user's arduino-cli configuration is never written: extra board indexes go on the command line
//!   (`--additional-urls`), libraries Twinlet installs go to its own sketchbook folder
//!   (`ARDUINO_DIRECTORIES_USER`), and the update check that would reach the internet is switched off.

use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;

use tokio::io::{AsyncRead, AsyncReadExt};
use tokio::process::Command;
use twinlet_proto::{ApiError, CancellationToken, Env, ErrorCode, Job};

use crate::Scrub;

/// The subcommands Twinlet may run.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Sub {
    /// `version`.
    Version,
    /// `core`.
    Core,
    /// `board`.
    Board,
    /// `lib`.
    Lib,
    /// `compile`.
    Compile,
    /// `upload`.
    Upload,
}

impl Sub {
    fn as_str(self) -> &'static str {
        match self {
            Sub::Version => "version",
            Sub::Core => "core",
            Sub::Board => "board",
            Sub::Lib => "lib",
            Sub::Compile => "compile",
            Sub::Upload => "upload",
        }
    }
}

/// What a run produced.
#[derive(Debug, Clone, Default)]
pub struct Output {
    /// Exit code (`None`: killed or cancelled).
    pub code: Option<i32>,
    /// Standard output (scrubbed).
    pub stdout: String,
    /// Standard error (scrubbed).
    pub stderr: String,
}

impl Output {
    /// Exited with 0.
    pub fn ok(&self) -> bool {
        self.code == Some(0)
    }
}

/// A located arduino-cli.
#[derive(Debug, Clone)]
pub struct ArduinoCli {
    /// Executable.
    pub path: PathBuf,
    /// Twinlet's own sketchbook folder (libraries it installs).
    pub user_dir: PathBuf,
    /// Shared compile cache.
    pub build_cache: PathBuf,
}

fn executable(p: &Path) -> bool {
    use std::os::unix::fs::PermissionsExt;
    std::fs::metadata(p).is_ok_and(|m| m.is_file() && m.permissions().mode() & 0o111 != 0)
}

fn version_key(name: &str) -> Vec<u64> {
    name.split(['.', '-']).map(|s| s.parse().unwrap_or(0)).collect()
}

/// Highest-versioned `<dir>/<version>/arduino-cli`.
fn newest_in(dir: &Path) -> Option<PathBuf> {
    let mut best: Option<(Vec<u64>, PathBuf)> = None;
    for e in std::fs::read_dir(dir).ok()?.flatten() {
        let name = e.file_name().to_string_lossy().into_owned();
        if !name.starts_with(|c: char| c.is_ascii_digit()) {
            continue;
        }
        let p = e.path().join("arduino-cli");
        if executable(&p) {
            let k = version_key(&name);
            if best.as_ref().is_none_or(|(bk, _)| k > *bk) {
                best = Some((k, p));
            }
        }
    }
    best.map(|(_, p)| p)
}

/// Find arduino-cli without running anything.
pub fn locate(env: &Env, configured: Option<&str>) -> Option<PathBuf> {
    if let Some(p) = std::env::var_os(twinlet_proto::env::ENV_ARDUINO_CLI).filter(|v| !v.is_empty()) {
        let p = PathBuf::from(p);
        return executable(&p).then_some(p);
    }
    if let Some(c) = configured.filter(|c| !c.is_empty()) {
        let p = PathBuf::from(c);
        if executable(&p) {
            return Some(p);
        }
    }
    if let Some(path) = std::env::var_os("PATH") {
        for d in std::env::split_paths(&path) {
            let p = d.join("arduino-cli");
            if executable(&p) {
                return Some(p);
            }
        }
    }
    let mise = std::env::var_os("MISE_DATA_DIR")
        .map(PathBuf::from)
        .or_else(|| std::env::var_os("HOME").map(|h| PathBuf::from(h).join(".local/share/mise")));
    if let Some(m) = mise
        && let Some(p) = newest_in(&m.join("installs/arduino-cli"))
    {
        return Some(p);
    }
    newest_in(&env.paths.data_dir.join("runtime").join("arduino-cli"))
}

async fn read_stream<R: AsyncRead + Unpin>(mut r: R, job: Option<&Job>, scrub: &Scrub) -> String {
    let mut all = Vec::new();
    let mut pending = Vec::new();
    let mut buf = [0u8; 4096];
    loop {
        let n = match r.read(&mut buf).await {
            Ok(0) | Err(_) => break,
            Ok(n) => n,
        };
        all.extend_from_slice(&buf[..n]);
        if let Some(job) = job {
            for &b in &buf[..n] {
                if b == b'\n' || b == b'\r' {
                    let line = scrub.apply(String::from_utf8_lossy(&pending).trim());
                    pending.clear();
                    if !line.is_empty() {
                        if let Some(pct) = percent(&line) {
                            job.phase(&phase_name(&line), Some(pct));
                        }
                        job.line(&line);
                    }
                } else {
                    pending.push(b);
                }
            }
        }
    }
    scrub.apply(&String::from_utf8_lossy(&all))
}

/// The last percentage in a progress line (`... 45.3 MiB / 120 MiB  37.5%`).
pub fn percent(line: &str) -> Option<f64> {
    let i = line.rfind('%')?;
    let head = &line[..i];
    let start = head
        .rfind(|c: char| !(c.is_ascii_digit() || c == '.'))
        .map(|k| k + 1)
        .unwrap_or(0);
    head[start..].parse::<f64>().ok().filter(|p| (0.0..=100.0).contains(p))
}

fn phase_name(line: &str) -> String {
    let l = line.to_ascii_lowercase();
    if l.contains("download") {
        "downloading".into()
    } else if l.contains("install") {
        "installing".into()
    } else if l.contains("upload") || l.contains("writing") {
        "uploading".into()
    } else {
        "working".into()
    }
}

impl ArduinoCli {
    /// Use `path`, with Twinlet's folders under `env`.
    pub fn new(env: &Env, path: PathBuf) -> ArduinoCli {
        ArduinoCli {
            path,
            user_dir: env.paths.data_dir.join("arduino").join("user"),
            build_cache: env.paths.cache_dir.join("arduino-build-cache"),
        }
    }

    /// Run one subcommand. Output is scrubbed of secrets before anyone sees it; progress lines go to `job`.
    pub async fn run(
        &self,
        sub: Sub,
        args: &[String],
        job: Option<&Job>,
        cancel: &CancellationToken,
        timeout: Duration,
        scrub: &Scrub,
    ) -> Result<Output, ApiError> {
        let _ = std::fs::create_dir_all(&self.user_dir);
        let mut cmd = Command::new(&self.path);
        cmd.arg(sub.as_str())
            .args(args)
            .env("ARDUINO_DIRECTORIES_USER", &self.user_dir)
            .env("ARDUINO_BUILD_CACHE_PATH", &self.build_cache)
            .env("ARDUINO_UPDATER_ENABLE_NOTIFICATION", "false")
            .env("ARDUINO_METRICS_ENABLED", "false")
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);
        let mut child = cmd.spawn().map_err(|e| {
            ApiError::new(ErrorCode::ToolchainMissing).with("reason", format!("{}: {e}", self.path.display()))
        })?;
        let out = child.stdout.take().expect("piped");
        let err = child.stderr.take().expect("piped");
        let io = async {
            let (o, e) = tokio::join!(read_stream(out, job, scrub), read_stream(err, job, scrub));
            let status = child.wait().await;
            (o, e, status)
        };
        tokio::select! {
            (o, e, status) = io => Ok(Output { code: status.ok().and_then(|s| s.code()), stdout: o, stderr: e }),
            _ = cancel.cancelled() => Err(ApiError::internal("cancelled".to_string())),
            _ = tokio::time::sleep(timeout) => Err(ApiError::internal(format!("arduino-cli {} took longer than {} s", sub.as_str(), timeout.as_secs()))),
        }
    }

    /// `arduino-cli version`.
    pub async fn version(&self) -> Result<String, ApiError> {
        let o = self
            .run(
                Sub::Version,
                &["--json".into()],
                None,
                &CancellationToken::new(),
                Duration::from_secs(20),
                &Scrub::default(),
            )
            .await?;
        let v: serde_json::Value = serde_json::from_str(o.stdout.trim()).unwrap_or_default();
        v["VersionString"]
            .as_str()
            .map(str::to_string)
            .or_else(|| {
                o.stdout
                    .split_whitespace()
                    .find(|w| w.starts_with(|c: char| c.is_ascii_digit()))
                    .map(str::to_string)
            })
            .ok_or_else(|| ApiError::internal(format!("cannot read the version of {}", self.path.display())))
    }

    /// Installed platforms: `(id, installed_version, name)`.
    pub async fn installed_platforms(&self) -> Result<Vec<(String, String, Option<String>)>, ApiError> {
        let o = self
            .run(
                Sub::Core,
                &["list".into(), "--json".into()],
                None,
                &CancellationToken::new(),
                Duration::from_secs(60),
                &Scrub::default(),
            )
            .await?;
        if !o.ok() {
            return Err(ApiError::internal(format!(
                "arduino-cli core list failed: {}",
                last_line(&o.stderr)
            )));
        }
        Ok(parse_core_list(&o.stdout))
    }

    /// `board list` as JSON (`detected_ports`).
    pub async fn board_list(&self) -> Result<serde_json::Value, ApiError> {
        let o = self
            .run(
                Sub::Board,
                &["list".into(), "--json".into()],
                None,
                &CancellationToken::new(),
                Duration::from_secs(30),
                &Scrub::default(),
            )
            .await?;
        if !o.ok() {
            return Err(ApiError::internal(format!(
                "arduino-cli board list failed: {}",
                last_line(&o.stderr)
            )));
        }
        serde_json::from_str(o.stdout.trim()).map_err(|e| ApiError::internal(format!("arduino-cli board list: {e}")))
    }
}

/// Installed platforms from `core list --json` (older versions print a bare array).
pub fn parse_core_list(text: &str) -> Vec<(String, String, Option<String>)> {
    let v: serde_json::Value = serde_json::from_str(text.trim()).unwrap_or_default();
    let arr = v["platforms"]
        .as_array()
        .or_else(|| v.as_array())
        .cloned()
        .unwrap_or_default();
    arr.iter()
        .filter_map(|p| {
            let id = p["id"].as_str()?.to_string();
            let ver = p["installed_version"]
                .as_str()
                .or_else(|| p["installed"].as_str())?
                .to_string();
            if ver.is_empty() {
                return None;
            }
            let name = p["releases"][&ver]["name"]
                .as_str()
                .or_else(|| p["name"].as_str())
                .map(str::to_string);
            Some((id, ver, name))
        })
        .collect()
}

/// The last non-empty line.
pub fn last_line(s: &str) -> String {
    s.lines()
        .rev()
        .map(str::trim)
        .find(|l| !l.is_empty())
        .unwrap_or("")
        .chars()
        .take(300)
        .collect()
}

/// Is `ssh` available?
pub fn ssh_available() -> bool {
    std::env::var_os("PATH").is_some_and(|p| std::env::split_paths(&p).any(|d| executable(&d.join("ssh"))))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn percent_parsing() {
        assert_eq!(
            percent("Downloading packages... esp32:xtensa 45.3 MiB / 120 MiB  37.5%"),
            Some(37.5)
        );
        assert_eq!(percent("100% done"), Some(100.0));
        assert_eq!(percent("no number"), None);
    }

    #[test]
    fn core_list_shapes() {
        let new = r#"{"platforms":[{"id":"esp32:esp32","installed_version":"3.3.12","latest_version":"3.3.12","releases":{"3.3.12":{"name":"esp32"}}},{"id":"x:y","latest_version":"1"}]}"#;
        assert_eq!(
            parse_core_list(new),
            vec![("esp32:esp32".into(), "3.3.12".into(), Some("esp32".into()))]
        );
        let old = r#"[{"id":"arduino:avr","installed":"1.8.6","name":"Arduino AVR Boards"}]"#;
        assert_eq!(parse_core_list(old)[0].1, "1.8.6");
    }
}
