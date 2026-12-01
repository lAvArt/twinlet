// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT

//! STUB created by work package 1. Work package 3 replaces this crate with the toolchain service
//! (arduino-cli, sketches, boards, flashing; `docs/design/07-work-packages.md` § WP3).
//!
//! Interface the rest of the runtime relies on: `service(env, ports)` returns the `Service` for the
//! methods in `twinlet_proto::api::FORGE_SERVICE_METHODS`; `main(args)` handles `twinlet forge ...`
//! (full argv; `args[0]` is the program).

use std::process::ExitCode;
use std::sync::Arc;

use twinlet_proto::api::FORGE_SERVICE_METHODS;
use twinlet_proto::{Env, PortLease, Service, StubService};

/// Create the forge service. `ports` lends serial ports to the uploader.
pub fn service(env: Arc<Env>, ports: Arc<dyn PortLease>) -> impl Service + 'static {
    let _ = (env, ports);
    StubService::new(FORGE_SERVICE_METHODS, "work package 3")
}

/// `twinlet forge ...`. The stub reports that it is not implemented and exits with status 1.
pub async fn main(args: Vec<String>) -> ExitCode {
    let _ = args;
    eprintln!("twinlet forge: not implemented yet (work package 3).");
    ExitCode::FAILURE
}
