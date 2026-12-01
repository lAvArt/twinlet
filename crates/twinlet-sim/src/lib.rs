// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT

//! The device side of Twinlet inside the runtime (work package 6):
//!
//! * `twinlet sim run SPEC|PRESET [--host H:P | --serial PTY] [--key K]`: a virtual device driven by a
//!   `SimSpec` ([`device`], [`signal`], [`spec`]). It speaks TLP over a real socket exactly like
//!   hardware, so the daemon cannot tell it apart except by the registry's `simulated` flag.
//! * `twinlet sim conformance --host H:P`: the protocol test-suite for a host ([`conformance`]).
//! * `twinlet sim host --listen H:P | --serial PTY [--key K] [--script FILE]`: a mock host that
//!   speaks the host side and checks a device's lines ([`host`], [`script`]); the acceptance test of
//!   the firmware libraries, and usable with a real board on the bench.
//!
//! The daemon supervises simulators as child processes (`twinlet sim run --events --control-stdin`,
//! see [`cli`] for the line formats), and can use [`spec::preset`] and [`spec::parse_value`] for
//! `sim.create`.

pub mod cli;
pub mod conformance;
pub mod device;
pub mod host;
pub mod link;
pub mod script;
pub mod signal;
pub mod spec;

use std::process::ExitCode;

pub use device::{Control, DeviceOptions, Fault, SessionEnd, SimDevice, SimEvent};
pub use spec::{PRESETS, preset};

/// Subcommands this crate owns under `twinlet sim`.
pub const SUBCOMMANDS: &[&str] = &["run", "conformance", "host"];

/// `twinlet sim run|conformance|host ...` (full argv; `args[0]` is the program).
pub async fn main(args: Vec<String>) -> ExitCode {
    cli::main(args).await
}
