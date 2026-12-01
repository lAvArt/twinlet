// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT

//! The contract files, embedded at build time, so every crate (and the shipped binary) works from
//! exactly the contracts it was compiled against. Parsed lazily on first use.

use std::sync::OnceLock;

use serde_json::Value;

macro_rules! contract {
    ($(#[$doc:meta])* $text:ident, $parsed:ident, $path:literal) => {
        $(#[$doc])*
        pub const $text: &str = include_str!(concat!(env!("CARGO_MANIFEST_DIR"), "/../../contracts/", $path));
        $(#[$doc])*
        pub fn $parsed() -> &'static Value {
            static CELL: OnceLock<Value> = OnceLock::new();
            CELL.get_or_init(|| serde_json::from_str($text).expect(concat!("contracts/", $path, " is valid JSON")))
        }
    };
}

contract!(/// `contracts/project.json`.
    PROJECT_JSON, project, "project.json");
contract!(/// `contracts/errors.json`.
    ERRORS_JSON, errors, "errors.json");
contract!(/// `contracts/protocol/tlp.schema.json`.
    TLP_SCHEMA_JSON, tlp_schema, "protocol/tlp.schema.json");
contract!(/// `contracts/data-model/defs.schema.json`.
    DEFS_SCHEMA_JSON, defs_schema, "data-model/defs.schema.json");
contract!(/// `contracts/control-api/methods.json`.
    METHODS_JSON, methods, "control-api/methods.json");
contract!(/// `contracts/mcp/tools.json`.
    MCP_TOOLS_JSON, mcp_tools, "mcp/tools.json");
contract!(/// `contracts/mcp/resources.json`.
    MCP_RESOURCES_JSON, mcp_resources, "mcp/resources.json");
contract!(/// `contracts/mcp/prompts.json`.
    MCP_PROMPTS_JSON, mcp_prompts, "mcp/prompts.json");
contract!(/// `contracts/viewer/bridge.json`.
    VIEWER_BRIDGE_JSON, viewer_bridge, "viewer/bridge.json");
contract!(/// `contracts/viewer/layers.schema.json`.
    VIEWER_LAYERS_SCHEMA_JSON, viewer_layers_schema, "viewer/layers.schema.json");
contract!(/// `contracts/examples/control-calls.json` (replayed by `twinlet mock-control`).
    CONTROL_CALLS_JSON, control_calls, "examples/control-calls.json");

/// `$id` of the data-model schema; `$ref`s in other contracts point into it.
pub const DEFS_ID: &str = "https://twinlet.invalid/contracts/data-model/defs.schema.json";
/// `$id` of the TLP schema.
pub const TLP_ID: &str = "https://twinlet.invalid/contracts/protocol/tlp.schema.json";

/// The entry of `methods.json` for one method.
pub fn method(name: &str) -> Option<&'static Value> {
    methods()["methods"].as_array()?.iter().find(|m| m["method"] == name)
}

/// The entry of `methods.json` `notifications` for one notification.
pub fn notification(name: &str) -> Option<&'static Value> {
    methods()["notifications"]
        .as_array()?
        .iter()
        .find(|m| m["method"] == name)
}

/// One `$defs` entry of the data model.
pub fn def(name: &str) -> Option<&'static Value> {
    defs_schema()["$defs"].get(name)
}
