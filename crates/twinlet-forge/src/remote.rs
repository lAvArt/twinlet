// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT

//! Linux devices over SSH (`02-protocols.md` § Device library for Linux boards): the system `ssh` with
//! `BatchMode=yes`, so Twinlet never asks for, sees or stores a password.

use std::process::Stdio;
use std::time::Duration;

use tokio::io::AsyncWriteExt;
use twinlet_proto::api::SshCheckResult;
use twinlet_proto::{ApiError, ErrorCode};

/// An ssh destination Twinlet will pass on (`pi@garden.local`, a Host alias). Never an option.
pub fn valid_target(t: &str) -> bool {
    !t.is_empty()
        && !t.starts_with('-')
        && t.len() <= 255
        && t.bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'.' | b'@' | b':' | b'-' | b'[' | b']'))
}

/// A remote folder Twinlet will write to: `~/...` or an absolute path of plain characters.
pub fn valid_remote_dir(d: &str) -> bool {
    (d.starts_with("~/") || d == "~" || d.starts_with('/'))
        && !d.contains("..")
        && d.bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'.' | b'/' | b'~' | b'-'))
}

fn ssh_err(target: &str, detail: impl Into<String>) -> ApiError {
    ApiError::new(ErrorCode::SshFailed)
        .with("target", target)
        .with("detail", detail.into())
}

/// Run one remote command, optionally feeding `stdin`. Returns (exit code, stdout, stderr).
pub async fn ssh(
    target: &str,
    command: &str,
    stdin: Option<&[u8]>,
    timeout: Duration,
) -> Result<(Option<i32>, String, String), ApiError> {
    if !valid_target(target) {
        return Err(ApiError::invalid_params(format!(
            "{target:?} is not an ssh destination Twinlet accepts"
        )));
    }
    let mut child = tokio::process::Command::new("ssh")
        .args([
            "-T",
            "-o",
            "BatchMode=yes",
            "-o",
            "ConnectTimeout=10",
            "--",
            target,
            command,
        ])
        .stdin(if stdin.is_some() { Stdio::piped() } else { Stdio::null() })
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .map_err(|e| ssh_err(target, format!("cannot start ssh: {e}")))?;
    if let (Some(data), Some(mut si)) = (stdin, child.stdin.take()) {
        si.write_all(data).await.map_err(|e| ssh_err(target, e.to_string()))?;
        drop(si);
    }
    let out = tokio::time::timeout(timeout, child.wait_with_output())
        .await
        .map_err(|_| ssh_err(target, "no answer in time"))?
        .map_err(|e| ssh_err(target, e.to_string()))?;
    Ok((
        out.status.code(),
        String::from_utf8_lossy(&out.stdout).into_owned(),
        String::from_utf8_lossy(&out.stderr).into_owned(),
    ))
}

/// `ssh.check`.
pub async fn check(target: &str) -> Result<SshCheckResult, ApiError> {
    let cmd = "python3 -c 'import sys,platform;print(sys.version.split()[0]);print(platform.machine())' 2>/dev/null || (echo; uname -m)";
    let (code, out, err) = match ssh(target, cmd, None, Duration::from_secs(20)).await {
        Ok(r) => r,
        Err(e) if e.code == ErrorCode::InvalidParams => return Err(e),
        Err(e) => {
            return Ok(SshCheckResult {
                ok: false,
                python: None,
                arch: None,
                detail: Some(e.message()),
            });
        }
    };
    if code != Some(0) {
        let why = crate::cli::last_line(&err);
        return Ok(SshCheckResult {
            ok: false,
            python: None,
            arch: None,
            detail: Some(if why.is_empty() {
                format!("ssh exited with {code:?}")
            } else {
                why
            }),
        });
    }
    let mut lines = out.lines().map(str::trim);
    let python = lines.next().filter(|l| !l.is_empty()).map(str::to_string);
    let arch = lines.next().filter(|l| !l.is_empty()).map(str::to_string);
    let detail = match &python {
        Some(v) => format!("Reached {target} without a password; Python {v} is installed."),
        None => format!("Reached {target} without a password, but python3 is not installed there."),
    };
    Ok(SshCheckResult {
        ok: python.is_some(),
        python,
        arch,
        detail: Some(detail),
    })
}

/// The `systemd --user` unit that runs the device script.
pub fn unit_text(remote_dir: &str) -> String {
    let dir = remote_dir
        .strip_prefix("~/")
        .map(|r| format!("%h/{r}"))
        .unwrap_or_else(|| {
            if remote_dir == "~" {
                "%h".to_string()
            } else {
                remote_dir.to_string()
            }
        });
    format!(
        "[Unit]\nDescription=Twinlet device script\nAfter=network-online.target\n\n[Service]\nExecStart=/usr/bin/env python3 {dir}/agent.py\nRestart=always\nRestartSec=5\n\n[Install]\nWantedBy=default.target\n"
    )
}

/// Copy the script, the library and `config.json` to `remote_dir`, then (re)start the user unit.
pub async fn deploy(
    target: &str,
    remote_dir: &str,
    script: &[u8],
    library: Option<&[u8]>,
    config_json: &[u8],
) -> Result<String, ApiError> {
    if !valid_remote_dir(remote_dir) {
        return Err(ApiError::invalid_params(format!(
            "{remote_dir:?} is not a remote folder Twinlet accepts"
        )));
    }
    let put = |name: &str| format!("mkdir -p {remote_dir} && umask 077 && cat > {remote_dir}/{name}");
    let mut log = String::new();
    let mut files: Vec<(&str, &[u8])> = vec![("agent.py", script), ("config.json", config_json)];
    if let Some(l) = library {
        files.push(("twinlet_device.py", l));
    }
    let unit = unit_text(remote_dir);
    for (name, data) in files {
        let (code, _, err) = ssh(target, &put(name), Some(data), Duration::from_secs(60)).await?;
        if code != Some(0) {
            return Err(ssh_err(
                target,
                format!("copying {name}: {}", crate::cli::last_line(&err)),
            ));
        }
        log.push_str(&format!("copied {name}\n"));
    }
    let (code, _, err) = ssh(
        target,
        "mkdir -p ~/.config/systemd/user && cat > ~/.config/systemd/user/twinlet-device.service",
        Some(unit.as_bytes()),
        Duration::from_secs(60),
    )
    .await?;
    if code != Some(0) {
        return Err(ssh_err(
            target,
            format!("installing the unit: {}", crate::cli::last_line(&err)),
        ));
    }
    let (code, _, err) = ssh(
        target,
        "systemctl --user daemon-reload && systemctl --user enable twinlet-device.service && systemctl --user restart twinlet-device.service",
        None,
        Duration::from_secs(60),
    )
    .await?;
    if code != Some(0) {
        return Err(ssh_err(
            target,
            format!("starting the script: {}", crate::cli::last_line(&err)),
        ));
    }
    log.push_str("started twinlet-device.service\n");
    Ok(log)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn targets_and_dirs() {
        assert!(valid_target("pi@garden.local"));
        assert!(!valid_target("-oProxyCommand=x"));
        assert!(!valid_target("a b"));
        assert!(valid_remote_dir("~/.twinlet"));
        assert!(!valid_remote_dir("~/x; rm -rf /"));
        assert!(unit_text("~/.twinlet").contains("%h/.twinlet/agent.py"));
    }
}
