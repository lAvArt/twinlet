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

/// Exactly `serial.grant_command` from `project.json`, split into argv. It is a fixed string: the rule text and the
/// destination are written into the command itself, so nothing the user (or anything running as the user) controls
/// reaches the privileged shell: no path, no file read from user-writable storage, no argument.
pub fn grant_argv() -> Result<Vec<String>, String> {
    contract_argv("grant_command")
}

/// Exactly `serial.revoke_command`, split into argv (shown to the user; Twinlet never runs it itself).
pub fn revoke_argv() -> Result<Vec<String>, String> {
    contract_argv("revoke_command")
}

fn contract_argv(key: &str) -> Result<Vec<String>, String> {
    let cmd = contracts::project()["serial"][key]
        .as_str()
        .ok_or_else(|| format!("project.json has no serial.{key}"))?;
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
        let argv = grant_argv().unwrap();
        let joined = format!("{} {} {} '{}'", argv[0], argv[1], argv[2], argv[3]);
        assert_eq!(joined, contracts::project()["serial"]["grant_command"].as_str().unwrap());
        // Fixed text: no placeholder is left for anything to fill in.
        assert!(!joined.contains('<') && !joined.contains('$') && !joined.contains('`'));
    }

    /// The command writes exactly the contract's rule, and nothing else is in the part that runs before the
    /// reload (checked by running that part with the destination pointed at a temporary file).
    #[test]
    fn grant_command_writes_exactly_the_rule() {
        let argv = grant_argv().unwrap();
        let dest = "/etc/udev/rules.d/70-twinlet-serial.rules";
        let script = &argv[3];
        assert_eq!(script.matches(dest).count(), 1);
        let write_part = script.split(" && udevadm").next().unwrap();
        let tmp = std::env::temp_dir().join(format!("twinlet-rule-test-{}", std::process::id()));
        let out = std::process::Command::new("sh")
            .arg("-c")
            .arg(write_part.replace(dest, &tmp.display().to_string()))
            .status()
            .unwrap();
        assert!(out.success());
        let got = std::fs::read_to_string(&tmp).unwrap();
        let _ = std::fs::remove_file(&tmp);
        assert_eq!(got, udev_rule());
    }
}
