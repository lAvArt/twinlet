// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT

//! STUB created by work package 1. Work package 5 replaces this crate with the command line
//! (`twinlet <noun> <verb>`, `doctor`, `wifi add`, `skill install`) and the MCP server
//! (`twinlet mcp`; `docs/design/07-work-packages.md` § WP5).
//!
//! Interface the rest of the runtime relies on: `main(args)` receives the full argv (`args[0]` is
//! the program) for everything the `twinlet` binary does not route elsewhere, including `mcp` and
//! `--version`.

use std::process::ExitCode;

/// `twinlet ...` (CLI and `twinlet mcp`). The stub answers `--version` and otherwise reports that
/// it is not implemented and exits with status 1.
pub async fn main(args: Vec<String>) -> ExitCode {
    match args.get(1).map(String::as_str) {
        Some("--version") | Some("-V") => {
            println!("twinlet {}", twinlet_proto::VERSION);
            ExitCode::SUCCESS
        }
        _ => {
            eprintln!("twinlet: the command line and MCP server are not implemented yet (work package 5).");
            ExitCode::FAILURE
        }
    }
}
