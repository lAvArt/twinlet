// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT

//! The MCP tool catalogue (`contracts/mcp/tools.json`) made ready to advertise: every `$ref` into the
//! data model is inlined so each schema is self-contained (MCP clients do not resolve external
//! references), tools are grouped into toolsets (`docs/design/03-mcp.md` § Shape), and each tool keeps
//! its control-API method and safety class.

use std::collections::{BTreeSet, HashSet};
use std::sync::OnceLock;

use serde_json::{Map, Value, json};
use twinlet_proto::contracts;

/// Prefix of every `$ref` that points into the data model.
const DEFS_PREFIX: &str = "https://twinlet.invalid/contracts/data-model/defs.schema.json#/$defs/";

/// The definition a `$ref` names: absolute into the data model, or document-local (`#/$defs/Signal`,
/// as written inside the data model itself).
fn def_name(r: &str) -> Option<&str> {
    r.strip_prefix(DEFS_PREFIX).or_else(|| r.strip_prefix("#/$defs/"))
}

/// The toolsets of `twinlet mcp --tools`, in the order the design lists them, with the tool-name nouns
/// each one covers. `studio` is not named by the design; it sits in `admin` with `link` and `workspace`
/// (the catalogue table groups those three).
pub const TOOLSETS: &[(&str, &[&str])] = &[
    ("core", &["guide", "system", "device", "telemetry", "command", "event"]),
    ("serial", &["serial"]),
    ("build", &["template", "sketch", "board", "toolchain", "ssh"]),
    ("sim", &["sim"]),
    ("map", &["map", "model"]),
    ("space", &["context", "rule"]),
    ("admin", &["link", "workspace", "studio"]),
];

/// One advertised tool.
#[derive(Debug, Clone)]
pub struct ToolDef {
    /// `device_show`.
    pub name: String,
    /// Control-API method, `None` only for `guide` (answered locally).
    pub method: Option<String>,
    /// `read`, `write`, `write*`, `network`, `guarded`, `hardware`.
    pub safety: String,
    /// Toolset this tool belongs to.
    pub toolset: &'static str,
    /// The tool as sent in `tools/list` (name, title, description, bundled schemas, annotations).
    pub wire: Value,
    /// The bundled input schema, used to validate arguments before anything is forwarded.
    pub input_schema: Value,
}

/// The toolset of a tool name (by its noun, the part before the first `_`).
pub fn toolset_of(name: &str) -> &'static str {
    let noun = name.split('_').next().unwrap_or(name);
    TOOLSETS
        .iter()
        .find(|(_, nouns)| nouns.contains(&noun))
        .map(|(set, _)| *set)
        .unwrap_or("admin")
}

/// Every tool of the catalogue, bundled, in catalogue order. Built once.
pub fn tools() -> &'static [ToolDef] {
    static CELL: OnceLock<Vec<ToolDef>> = OnceLock::new();
    CELL.get_or_init(|| {
        contracts::mcp_tools()["tools"]
            .as_array()
            .expect("tools.json has a tools array")
            .iter()
            .map(|t| {
                let name = t["name"].as_str().expect("tool name").to_string();
                let input_schema = bundle_schema(&t["inputSchema"]);
                let output_schema = output_schema_for_mcp(bundle_schema(&t["outputSchema"]));
                let mut wire = Map::new();
                wire.insert("name".into(), json!(name));
                for k in ["title", "description"] {
                    if let Some(v) = t.get(k) {
                        wire.insert(k.into(), v.clone());
                    }
                }
                wire.insert("inputSchema".into(), input_schema.clone());
                wire.insert("outputSchema".into(), output_schema);
                if let Some(a) = t.get("annotations") {
                    wire.insert("annotations".into(), a.clone());
                }
                ToolDef {
                    // The catalogue names the set (`x-toolset`); the noun table is the fallback.
                    toolset: t["x-toolset"]
                        .as_str()
                        .and_then(|w| TOOLSETS.iter().find(|(s, _)| *s == w).map(|(s, _)| *s))
                        .unwrap_or_else(|| toolset_of(&name)),
                    method: t["x-control-method"].as_str().map(str::to_string),
                    safety: t["x-safety"].as_str().unwrap_or("read").to_string(),
                    name,
                    wire: Value::Object(wire),
                    input_schema,
                }
            })
            .collect()
    })
}

/// Look up one tool.
pub fn tool(name: &str) -> Option<&'static ToolDef> {
    tools().iter().find(|t| t.name == name)
}

/// The tool that maps onto a control-API method.
pub fn tool_for_method(method: &str) -> Option<&'static ToolDef> {
    tools().iter().find(|t| t.method.as_deref() == Some(method))
}

/// Parse `--tools core,serial` into the set of enabled tool names. `all` (or an empty list) enables
/// everything. Unknown set names are an error naming the valid ones.
pub fn parse_toolsets(spec: &str) -> Result<HashSet<String>, String> {
    let wanted: BTreeSet<&str> = spec.split(',').map(str::trim).filter(|s| !s.is_empty()).collect();
    if wanted.is_empty() || wanted.contains("all") {
        return Ok(tools().iter().map(|t| t.name.clone()).collect());
    }
    for w in &wanted {
        if !TOOLSETS.iter().any(|(s, _)| s == w) {
            let names: Vec<&str> = TOOLSETS.iter().map(|(s, _)| *s).collect();
            return Err(format!(
                "unknown toolset \"{w}\"; choose from all, {}",
                names.join(", ")
            ));
        }
    }
    Ok(tools()
        .iter()
        .filter(|t| wanted.contains(t.toolset))
        .map(|t| t.name.clone())
        .collect())
}

// ---- bundling ------------------------------------------------------------------------------------------

/// Data-model definitions that reach themselves (today only `Signal`). They cannot be inlined, so they
/// are carried in the schema's own `$defs` and referenced locally (`#/$defs/Signal`).
fn recursive_defs() -> &'static HashSet<String> {
    static CELL: OnceLock<HashSet<String>> = OnceLock::new();
    CELL.get_or_init(|| {
        let defs = contracts::defs_schema()["$defs"].as_object().expect("defs");
        let direct = |name: &str| -> BTreeSet<String> {
            let mut out = BTreeSet::new();
            collect_refs(&defs[name], &mut out);
            out
        };
        defs.keys()
            .filter(|name| {
                let mut seen = BTreeSet::new();
                let mut stack: Vec<String> = direct(name).into_iter().collect();
                while let Some(n) = stack.pop() {
                    if n == **name {
                        return true;
                    }
                    if seen.insert(n.clone()) && defs.contains_key(&n) {
                        stack.extend(direct(&n));
                    }
                }
                false
            })
            .cloned()
            .collect()
    })
}

fn collect_refs(v: &Value, out: &mut BTreeSet<String>) {
    match v {
        Value::Object(o) => {
            if let Some(r) = o.get("$ref").and_then(Value::as_str)
                && let Some(name) = def_name(r)
            {
                out.insert(name.to_string());
            }
            o.values().for_each(|x| collect_refs(x, out));
        }
        Value::Array(a) => a.iter().for_each(|x| collect_refs(x, out)),
        _ => {}
    }
}

/// A copy of `schema` with every data-model `$ref` inlined. Siblings of a `$ref` (usually a
/// `description`) override the same keys of the inlined definition. Recursive definitions go to a
/// local `$defs`. The result has no reference that leaves the document.
pub fn bundle_schema(schema: &Value) -> Value {
    let mut local = BTreeSet::new();
    let mut out = inline(schema, &mut local);
    if !local.is_empty()
        && let Some(o) = out.as_object_mut()
    {
        let mut defs = Map::new();
        let mut done = BTreeSet::new();
        while let Some(name) = local.iter().find(|n| !done.contains(*n)).cloned() {
            done.insert(name.clone());
            let def = contracts::def(&name).cloned().unwrap_or(json!({}));
            let body = inline(&def, &mut local);
            defs.insert(name, body);
        }
        o.insert("$defs".into(), Value::Object(defs));
    }
    out
}

fn inline(v: &Value, local: &mut BTreeSet<String>) -> Value {
    match v {
        Value::Object(o) => {
            if let Some(r) = o.get("$ref").and_then(Value::as_str)
                && let Some(name) = def_name(r)
            {
                let siblings: Map<String, Value> = o
                    .iter()
                    .filter(|(k, _)| k.as_str() != "$ref")
                    .map(|(k, x)| (k.clone(), inline(x, local)))
                    .collect();
                if recursive_defs().contains(name) {
                    local.insert(name.to_string());
                    let mut m = Map::new();
                    m.insert("$ref".into(), json!(format!("#/$defs/{name}")));
                    m.extend(siblings);
                    return Value::Object(m);
                }
                let def = contracts::def(name).cloned().unwrap_or(json!({}));
                let mut body = match inline(&def, local) {
                    Value::Object(m) => m,
                    other => return other,
                };
                for (k, x) in siblings {
                    body.insert(k, x);
                }
                return Value::Object(body);
            }
            Value::Object(o.iter().map(|(k, x)| (k.clone(), inline(x, local))).collect())
        }
        Value::Array(a) => Value::Array(a.iter().map(|x| inline(x, local)).collect()),
        other => other.clone(),
    }
}

/// MCP requires `outputSchema` to be an object schema with `"type": "object"` at its root; several
/// catalogue entries are `anyOf [result, ApprovalRequired]`. Every alternative is itself an object, so
/// adding the root `type` does not change what validates. (Clients built on the TypeScript SDK reject the
/// whole tool list otherwise.)
fn output_schema_for_mcp(mut schema: Value) -> Value {
    if let Some(o) = schema.as_object_mut()
        && !o.contains_key("type")
    {
        o.insert("type".into(), json!("object"));
    }
    schema
}

/// The schema of one property of a control-API method's params, with `$ref`s resolved (CLI use).
pub fn param_schema(method: &str, prop: &str) -> Option<Value> {
    let m = contracts::method(method)?;
    m["params"]["properties"].get(prop).map(bundle_schema)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_tool_has_a_set_and_no_external_ref() {
        assert_eq!(tools().len(), 78);
        for t in tools() {
            let text = t.wire.to_string();
            assert!(
                !text.contains("twinlet.invalid"),
                "{} still references the contracts",
                t.name
            );
            assert!(TOOLSETS.iter().any(|(s, _)| *s == t.toolset));
        }
        assert_eq!(toolset_of("studio_open"), "admin");
        assert_eq!(toolset_of("guide"), "core");
        assert_eq!(toolset_of("model_import"), "map");
    }

    #[test]
    fn signal_is_carried_locally() {
        assert!(recursive_defs().contains("Signal"));
        let sim = tool("sim_create").unwrap();
        let s = sim.input_schema.to_string();
        assert!(s.contains("#/$defs/Signal"));
        assert!(sim.input_schema["$defs"]["Signal"].is_object());
    }

    #[test]
    fn toolset_parsing() {
        assert_eq!(parse_toolsets("all").unwrap().len(), 78);
        let s = parse_toolsets("serial").unwrap();
        assert!(s.contains("serial_ports") && !s.contains("guide"));
        assert!(parse_toolsets("core,nope").is_err());
    }
}
