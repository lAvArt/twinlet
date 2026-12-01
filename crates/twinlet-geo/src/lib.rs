// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT

//! STUB created by work package 1. Work package 4 replaces this crate with the map data service
//! (OpenStreetMap areas, place search, OBJ import; `docs/design/07-work-packages.md` § WP4).
//!
//! Interface the rest of the runtime relies on: `service(env)` returns the `Service` for the methods
//! in `twinlet_proto::api::GEO_SERVICE_METHODS`; `main(args)` handles `twinlet geo ...` (full argv;
//! `args[0]` is the program).

use std::process::ExitCode;
use std::sync::Arc;

use twinlet_proto::api::GEO_SERVICE_METHODS;
use twinlet_proto::{Env, Service, StubService};

/// Create the geo service.
pub fn service(env: Arc<Env>) -> impl Service + 'static {
    let _ = env;
    StubService::new(GEO_SERVICE_METHODS, "work package 4")
}

/// `twinlet geo ...`. The stub reports that it is not implemented and exits with status 1.
///
/// It builds (but never uses) an HTTP client so that the static musl build provably links the TLS
/// library from day one (`07-work-packages.md`, risk 7). Building a client opens no connection.
pub async fn main(args: Vec<String>) -> ExitCode {
    let _ = args;
    let tls = reqwest::Client::builder().build().is_ok();
    eprintln!("twinlet geo: not implemented yet (work package 4). HTTP client available: {tls}.");
    ExitCode::FAILURE
}
