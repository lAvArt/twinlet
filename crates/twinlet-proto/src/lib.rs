// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT

//! The shared interface of the Twinlet runtime (work package 1).
//!
//! * [`model`]: every `$defs` entry of the data model; [`api`]: typed params/results of every
//!   control-API method, the method table and notifications. Both are generated from `contracts/`
//!   by `dev/gen-proto`.
//! * [`ApiError`] / [`ErrorCode`]: the errors of `contracts/errors.json`.
//! * [`tlp`]: the device protocol, its line codec and pairing-key proofs.
//! * [`rpc`]: JSON-RPC framing of the control API; [`ControlClient`]: the client.
//! * [`Service`], [`CallCtx`], [`LinkHub`], [`PortLease`]: how capability crates plug into the daemon.
//! * [`Env`] / [`Paths`]: where everything lives (`TWINLET_HOME` honoured).
//! * [`contracts`] (embedded contract files) and [`schema`] (validation against them).
//! * [`mock`]: `twinlet mock-control`.

#![warn(missing_docs)]

#[path = "generated/model.rs"]
pub mod model;

#[path = "generated/api.rs"]
pub mod api;

#[path = "generated/errors.rs"]
mod errors_gen;

pub mod api_support;
pub mod client;
pub mod contracts;
pub mod env;
pub mod error;
pub mod mock;
mod model_ext;
pub mod rpc;
pub mod schema;
pub mod serde_util;
pub mod service;
pub mod tlp;

pub use api_support::{Approvable, Method, MethodInfo, Owner, Safety, method_info};
pub use client::{ConnectOptions, ControlClient, RawNotification};
pub use env::{CONTRACTS_VERSION, Env, Paths, VERSION};
pub use error::{ApiError, ErrorCode};
pub use service::{
    CallCtx, Job, JobSink, Lease, LinkEnd, LinkHub, NullLinkHub, PortLease, Service, StubService, TransportKind,
    TransportMeta,
};

/// Re-exported so implementers use the same version as the trait definitions.
pub use async_trait::async_trait;
/// Re-exported for `CallCtx::cancel`.
pub use tokio_util::sync::CancellationToken;
