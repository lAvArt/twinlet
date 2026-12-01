// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT

//! Hand-written companions of the generated control-API types: the [`Method`] trait, the method
//! table entry, owners, safety classes and the [`Approvable`] result wrapper.

use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};

use crate::api::METHODS;
use crate::model::ApprovalRequired;

/// Which crate implements a method (`owner` in `contracts/control-api/methods.json`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum Owner {
    /// `crates/twinlet-daemon`.
    Daemon,
    /// `crates/twinlet-forge`, routed by the daemon unchanged.
    Forge,
    /// `crates/twinlet-geo`, routed by the daemon unchanged.
    Geo,
    /// The daemon does part of the work and calls the forge service (see the method's notes).
    ForgeDaemon,
    /// The daemon does part of the work and calls the geo service (see the method's notes).
    GeoDaemon,
}

impl Owner {
    /// The contract spelling, e.g. `forge+daemon`.
    pub fn as_str(&self) -> &'static str {
        match self {
            Owner::Daemon => "daemon",
            Owner::Forge => "forge",
            Owner::Geo => "geo",
            Owner::ForgeDaemon => "forge+daemon",
            Owner::GeoDaemon => "geo+daemon",
        }
    }
}

/// Safety class of a method (`safety_classes` in `methods.json`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum Safety {
    /// No change anywhere.
    Read,
    /// Changes Twinlet's own local state or files only. No approval.
    Write,
    /// `write`, escalated to `hardware` under the condition in the method's notes (`write*`).
    WriteEscalating,
    /// Reaches a public internet service; refused with NETWORK_DISABLED when the network is off.
    Network,
    /// Deletes data, downloads a lot, or changes exposure. Needs approval.
    Guarded,
    /// Changes a real device. Needs approval unless the target is simulated or always-allowed.
    Hardware,
    /// Only a person may do it (shell plugin, studio session; never MCP).
    Human,
}

impl Safety {
    /// The contract spelling, e.g. `write*`.
    pub fn as_str(&self) -> &'static str {
        match self {
            Safety::Read => "read",
            Safety::Write => "write",
            Safety::WriteEscalating => "write*",
            Safety::Network => "network",
            Safety::Guarded => "guarded",
            Safety::Hardware => "hardware",
            Safety::Human => "human",
        }
    }
}

/// One row of the method table ([`crate::api::METHODS`]).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct MethodInfo {
    /// JSON-RPC method name, e.g. `device.show`.
    pub name: &'static str,
    /// Implementing crate.
    pub owner: Owner,
    /// Safety class.
    pub safety: Safety,
    /// MCP tool name, if the method is exposed over MCP.
    pub mcp_tool: Option<&'static str>,
    /// One-line summary from the contract.
    pub summary: &'static str,
    /// Extra contract notes (routing, escalation), if any.
    pub notes: Option<&'static str>,
}

/// Look a method up by its JSON-RPC name.
pub fn method_info(name: &str) -> Option<&'static MethodInfo> {
    METHODS.iter().find(|m| m.name == name)
}

/// A control-API method with typed params and result. Implemented by the marker types in
/// [`crate::api::method`].
pub trait Method {
    /// JSON-RPC method name.
    const NAME: &'static str;
    /// Implementing crate.
    const OWNER: Owner;
    /// Safety class.
    const SAFETY: Safety;
    /// MCP tool name, if exposed.
    const MCP_TOOL: Option<&'static str>;
    /// Request params.
    type Params: Serialize + DeserializeOwned + Send + Sync + 'static;
    /// Successful result.
    type Result: Serialize + DeserializeOwned + Send + Sync + 'static;
}

/// Result of a method that may need a person's approval first: either the normal result or
/// `approval_required` (which is not an error; see `03-mcp.md` § approval).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum Approvable<T> {
    /// The call is waiting for approval; call again with `approval: <id>`.
    ApprovalRequired(ApprovalRequired),
    /// The call ran.
    Done(T),
}

impl<T> Approvable<T> {
    /// The normal result, if the call ran.
    pub fn done(self) -> Option<T> {
        match self {
            Approvable::Done(t) => Some(t),
            Approvable::ApprovalRequired(_) => None,
        }
    }

    /// True when the answer is `approval_required`.
    pub fn needs_approval(&self) -> bool {
        matches!(self, Approvable::ApprovalRequired(_))
    }
}
