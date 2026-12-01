// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT

//! STUB created by work package 1. Work package 2 replaces this crate with the daemon: control
//! socket and `/rpc` WebSocket, TLP host (`LinkHub`), registry, SQLite store, studio server, ...
//! (`docs/design/07-work-packages.md` § WP2).
//!
//! Interface the rest of the runtime relies on: `pub async fn main(args) -> ExitCode`, called by the
//! `twinlet` binary for `twinlet daemon ...` with the full argv (`args[0]` is the program).

use std::process::ExitCode;

/// `twinlet daemon`. The stub reports that it is not implemented and exits with status 1.
///
/// It also prints the SQLite version so that the static musl build provably links the bundled
/// SQLite C library from day one (`07-work-packages.md`, risk 7).
pub async fn main(args: Vec<String>) -> ExitCode {
    let _ = args;
    eprintln!(
        "twinlet daemon: not implemented yet (work package 2). Runtime {} with SQLite {}.",
        twinlet_proto::VERSION,
        rusqlite::version()
    );
    ExitCode::FAILURE
}
