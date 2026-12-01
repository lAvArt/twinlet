// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT

//! STUB created by work package 1. Work package 6 replaces this crate with the device simulator,
//! the protocol conformance suite and the mock host (`docs/design/07-work-packages.md` § WP6).
//!
//! Interface the rest of the runtime relies on: `main(args)` for `twinlet sim run|conformance|host
//! ...` (full argv; `args[0]` is the program). Other `twinlet sim <verb>` words are control-API
//! commands and go to the CLI.

use std::process::ExitCode;

/// Subcommands this crate owns under `twinlet sim`.
pub const SUBCOMMANDS: &[&str] = &["run", "conformance", "host"];

/// `twinlet sim run|conformance|host`. The stub reports that it is not implemented and exits with status 1.
pub async fn main(args: Vec<String>) -> ExitCode {
    let _ = args;
    eprintln!("twinlet sim: not implemented yet (work package 6).");
    ExitCode::FAILURE
}
