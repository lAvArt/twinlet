// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT

//! STUB created by work package 1. Work package 3 replaces this crate with the serial port broker
//! (`docs/design/07-work-packages.md` § WP3).
//!
//! Interface the rest of the runtime relies on:
//! * `service(env)` returns one value that is both the `Service` for every `serial.*` method and the
//!   `PortLease` given to `twinlet_forge::service`. The daemon does
//!   `let s = twinlet_serial::service(env); let lease: Arc<dyn PortLease> = s.clone(); let svc: Arc<dyn Service> = s;`
//! * `main(args)` for `twinlet serial call <method> <params-json>` (full argv; `args[0]` is the program).

use std::process::ExitCode;
use std::sync::Arc;

use twinlet_proto::api::SERIAL_SERVICE_METHODS;
use twinlet_proto::{ApiError, CallCtx, Env, Lease, PortLease, Service, StubService, async_trait};

/// The serial service (stub: every call answers UNSUPPORTED).
pub struct SerialService {
    inner: StubService,
    _env: Arc<Env>,
}

/// Create the serial service and port lease.
pub fn service(env: Arc<Env>) -> Arc<SerialService> {
    Arc::new(SerialService {
        inner: StubService::new(SERIAL_SERVICE_METHODS, "work package 3"),
        _env: env,
    })
}

#[async_trait]
impl Service for SerialService {
    fn methods(&self) -> &'static [&'static str] {
        self.inner.methods()
    }

    async fn call(
        &self,
        method: &str,
        params: serde_json::Value,
        ctx: &CallCtx,
    ) -> Result<serde_json::Value, ApiError> {
        self.inner.call(method, params, ctx).await
    }

    fn notifications(&self) -> tokio::sync::broadcast::Receiver<twinlet_proto::api::Notification> {
        self.inner.notifications()
    }
}

#[async_trait]
impl PortLease for SerialService {
    async fn release(&self, port: &str) -> Result<Lease, ApiError> {
        Err(ApiError::unsupported(format!(
            "Releasing {port} is not implemented yet (work package 3)."
        )))
    }
}

/// `twinlet serial call ...`. The stub reports that it is not implemented and exits with status 1.
pub async fn main(args: Vec<String>) -> ExitCode {
    let _ = args;
    eprintln!("twinlet serial: not implemented yet (work package 3).");
    ExitCode::FAILURE
}
