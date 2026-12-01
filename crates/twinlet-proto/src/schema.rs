// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT

//! JSON Schema validation against the embedded contracts. The daemon uses it to answer -32602 for
//! params that violate a method's schema; mock-control and the tests use it to keep every canned or
//! produced value contract-valid.

use std::collections::HashMap;
use std::sync::{Arc, Mutex, OnceLock};

use jsonschema::{Registry, Validator};
use serde_json::{Value, json};

use crate::contracts::{self, DEFS_ID, TLP_ID};
use crate::error::ApiError;

fn registry() -> &'static Registry<'static> {
    static CELL: OnceLock<Registry<'static>> = OnceLock::new();
    CELL.get_or_init(|| {
        Registry::new()
            .add(DEFS_ID, contracts::defs_schema())
            .and_then(|r| r.add(TLP_ID, contracts::tlp_schema()))
            .and_then(|r| r.prepare())
            .expect("the embedded contract schemas form a valid registry")
    })
}

fn cache() -> &'static Mutex<HashMap<String, Arc<Validator>>> {
    static CELL: OnceLock<Mutex<HashMap<String, Arc<Validator>>>> = OnceLock::new();
    CELL.get_or_init(|| Mutex::new(HashMap::new()))
}

/// Compile (once, then cached under `key`) a validator for `schema`, resolving contract `$ref`s
/// offline.
pub fn validator(key: &str, schema: &Value) -> Result<Arc<Validator>, String> {
    if let Some(v) = cache().lock().expect("validator cache poisoned").get(key) {
        return Ok(v.clone());
    }
    let v = jsonschema::options()
        .with_registry(registry())
        .build(schema)
        .map_err(|e| format!("schema {key} does not compile: {e}"))?;
    let v = Arc::new(v);
    cache()
        .lock()
        .expect("validator cache poisoned")
        .insert(key.to_string(), v.clone());
    Ok(v)
}

/// All error messages of `instance` against a cached validator, each prefixed with its JSON path.
fn errors(key: &str, schema: &Value, instance: &Value) -> Result<(), String> {
    let v = validator(key, schema)?;
    let msgs: Vec<String> = v
        .iter_errors(instance)
        .map(|e| {
            let path = e.instance_path().to_string();
            if path.is_empty() {
                e.to_string()
            } else {
                format!("{path}: {e}")
            }
        })
        .collect();
    if msgs.is_empty() { Ok(()) } else { Err(msgs.join("; ")) }
}

/// Validate params of a control-API method. Unknown methods are INVALID_PARAMS too (callers check
/// the method name first to answer -32601).
pub fn validate_params(method: &str, params: &Value) -> Result<(), ApiError> {
    let m = contracts::method(method).ok_or_else(|| ApiError::invalid_params(format!("unknown method {method}")))?;
    errors(&format!("params:{method}"), &m["params"], params)
        .map_err(|e| ApiError::invalid_params(format!("{method}: {e}")))
}

/// Validate a result of a control-API method (a failure means a bug in the implementation).
pub fn validate_result(method: &str, result: &Value) -> Result<(), String> {
    let m = contracts::method(method).ok_or_else(|| format!("unknown method {method}"))?;
    errors(&format!("result:{method}"), &m["result"], result)
}

/// Validate the params of a notification.
pub fn validate_notification(method: &str, params: &Value) -> Result<(), String> {
    let n = contracts::notification(method).ok_or_else(|| format!("unknown notification {method}"))?;
    errors(&format!("notification:{method}"), &n["params"], params)
}

/// Validate a value against one `$defs` entry of the data model, e.g. `validate_def("Device", v)`.
pub fn validate_def(name: &str, value: &Value) -> Result<(), String> {
    if contracts::def(name).is_none() {
        return Err(format!("unknown definition {name}"));
    }
    errors(
        &format!("def:{name}"),
        &json!({"$ref": format!("{DEFS_ID}#/$defs/{name}")}),
        value,
    )
}

/// Validate one TLP message against `tlp.schema.json`.
pub fn validate_tlp(message: &Value) -> Result<(), String> {
    errors("tlp", &json!({"$ref": TLP_ID}), message)
}
