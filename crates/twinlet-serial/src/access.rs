// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT

//! Permission and ownership of ports, without opening them:
//!
//! * [`access_ok`]: `access(2)` for read and write (`project.json` `serial.access_test`). Opening a port to test
//!   it can reset a board, so it is never done.
//! * [`holders`]: which other program holds a node, found by scanning `/proc/*/fd` (for `PORT_BUSY`).
//! * [`grant_argv`] and [`CommandRunner`]: the one privileged command (`serial.grant_command`), run through an
//!   injected runner so tests never execute it.

use std::path::Path;

use nix::unistd::{AccessFlags, access};
use twinlet_proto::contracts;

/// May this user read and write the node? Follows symlinks.
pub fn access_ok(path: &Path) -> bool {
    access(path, AccessFlags::R_OK | AccessFlags::W_OK).is_ok()
}

/// A process holding a port open.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Holder {
    /// Process id.
    pub pid: u32,
    /// Program name (`/proc/<pid>/comm`).
    pub name: String,
}

/// Other processes that have `node` open (this process excluded). Unreadable processes (other users) are
/// skipped: a port held by another user also fails `access`, which is reported instead.
pub fn holders(proc_root: &Path, node: &Path) -> Vec<Holder> {
    let Ok(target) = std::fs::canonicalize(node) else {
        return Vec::new();
    };
    let me = std::process::id();
    let mut out = Vec::new();
    let Ok(rd) = std::fs::read_dir(proc_root) else {
        return out;
    };
    for e in rd.flatten() {
        let Some(pid) = e.file_name().to_str().and_then(|s| s.parse::<u32>().ok()) else {
            continue;
        };
        if pid == me {
            continue;
        }
        let Ok(fds) = std::fs::read_dir(e.path().join("fd")) else {
            continue;
        };
        let holds = fds
            .flatten()
            .any(|fd| std::fs::read_link(fd.path()).is_ok_and(|l| l == target));
        if holds {
            let name = std::fs::read_to_string(e.path().join("comm"))
                .map(|s| s.trim().to_string())
                .unwrap_or_else(|_| format!("process {pid}"));
            out.push(Holder { pid, name });
        }
    }
    out
}

/// Runs the privileged command. Injected so tests can record the call instead of executing it.
pub trait CommandRunner: Send + Sync {
    /// Run `argv` (argv[0] is the program) and return its exit code (`None` = killed or not started).
    fn run(&self, argv: &[String]) -> std::io::Result<Option<i32>>;
}

/// Runs commands for real (only the daemon's `serial.request_access` ever reaches it).
#[derive(Debug, Default, Clone, Copy)]
pub struct SystemRunner;

impl CommandRunner for SystemRunner {
    fn run(&self, argv: &[String]) -> std::io::Result<Option<i32>> {
        let (prog, args) = argv
            .split_first()
            .ok_or_else(|| std::io::Error::other("empty command"))?;
        let status = std::process::Command::new(prog).args(args).status()?;
        Ok(status.code())
    }
}

/// The udev rule text (`serial.udev_rule`).
pub fn udev_rule() -> String {
    contracts::project()["serial"]["udev_rule"]
        .as_str()
        .unwrap_or_default()
        .to_string()
}

/// Exactly `serial.grant_command` from `project.json`, split into argv, with the rule file path filled in.
/// The path is placed inside the contract's single quotes, so one containing a quote is refused rather than
/// escaped.
pub fn grant_argv(rule_file: &Path) -> Result<Vec<String>, String> {
    contract_argv("grant_command", Some(rule_file))
}

/// Exactly `serial.revoke_command`, split into argv (shown to the user; Twinlet never runs it itself).
pub fn revoke_argv() -> Result<Vec<String>, String> {
    contract_argv("revoke_command", None)
}

fn contract_argv(key: &str, rule_file: Option<&Path>) -> Result<Vec<String>, String> {
    let cmd = contracts::project()["serial"][key]
        .as_str()
        .ok_or_else(|| format!("project.json has no serial.{key}"))?;
    let cmd = match rule_file {
        Some(p) => {
            let p = p.display().to_string();
            if p.contains('\'') || p.contains('\n') {
                return Err(format!(
                    "the data folder path {p:?} contains a quote; cannot build the command safely"
                ));
            }
            cmd.replace("<rule-file-from-data-dir>", &p)
        }
        None => cmd.to_string(),
    };
    // The contract's form is `pkexec sh -c '<script>'`.
    let rest = cmd
        .strip_prefix("pkexec sh -c '")
        .and_then(|r| r.strip_suffix('\''))
        .ok_or_else(|| format!("serial.{key} does not have the expected form"))?;
    if rest.contains('\'') {
        return Err(format!("serial.{key} has nested quotes"));
    }
    Ok(vec!["pkexec".into(), "sh".into(), "-c".into(), rest.to_string()])
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn grant_command_is_the_contract_text() {
        let argv = grant_argv(Path::new("/home/u/.local/share/twinlet/udev/70-twinlet-serial.rules")).unwrap();
        let joined = format!("{} {} {} '{}'", argv[0], argv[1], argv[2], argv[3]);
        let want = contracts::project()["serial"]["grant_command"]
            .as_str()
            .unwrap()
            .replace(
                "<rule-file-from-data-dir>",
                "/home/u/.local/share/twinlet/udev/70-twinlet-serial.rules",
            );
        assert_eq!(joined, want);
        assert!(grant_argv(Path::new("/tmp/it's")).is_err());
    }
}
