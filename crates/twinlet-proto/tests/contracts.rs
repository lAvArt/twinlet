// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT

//! WP1 acceptance: every example under contracts/ parses into the typed structs, re-serialises and
//! still validates against its schema; invalid.jsonl is rejected; the auth vector is reproduced.
//! Examples are read from disk (not the embedded copies) so a new example file is picked up.

use std::path::PathBuf;

use serde_json::Value;
use twinlet_proto::api::{self, METHODS, Notification};
use twinlet_proto::model::{Context, Device, Rule, SimSpec, Workspace};
use twinlet_proto::rpc::{HelloParams, HelloResult, RpcError};
use twinlet_proto::{ApiError, ErrorCode, schema, tlp};

fn contracts_dir() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../contracts")
}

fn read_json(rel: &str) -> Value {
    let p = contracts_dir().join(rel);
    serde_json::from_str(&std::fs::read_to_string(&p).unwrap_or_else(|e| panic!("{}: {e}", p.display())))
        .unwrap_or_else(|e| panic!("{}: {e}", p.display()))
}

/// Semantic JSON equality: a `null` member equals an absent one (nullable fields are written as
/// `null`), and numbers compare by value (`40` == `40.0`).
fn same(a: &Value, b: &Value) -> bool {
    match (a, b) {
        (Value::Object(x), Value::Object(y)) => {
            let keys: std::collections::BTreeSet<_> = x.keys().chain(y.keys()).collect();
            keys.into_iter()
                .all(|k| same(x.get(k).unwrap_or(&Value::Null), y.get(k).unwrap_or(&Value::Null)))
        }
        (Value::Array(x), Value::Array(y)) => x.len() == y.len() && x.iter().zip(y).all(|(p, q)| same(p, q)),
        (Value::Number(x), Value::Number(y)) => x.as_f64() == y.as_f64(),
        _ => a == b,
    }
}

fn assert_round_trip<T: serde::Serialize + serde::de::DeserializeOwned>(what: &str, v: &Value) -> Value {
    let typed: T = serde_json::from_value(v.clone()).unwrap_or_else(|e| panic!("{what}: does not parse: {e}"));
    let back = serde_json::to_value(&typed).unwrap();
    assert!(
        same(v, &back),
        "{what}: changed on round trip\n before: {v}\n after:  {back}"
    );
    back
}

#[test]
fn data_model_examples_round_trip_and_validate() {
    let cases: &[(&str, &str)] = &[
        ("examples/device.json", "Device"),
        ("examples/sim-climate.json", "SimSpec"),
        ("examples/context.json", "Context"),
        ("examples/rule.json", "Rule"),
        ("examples/workspace-demo.json", "Workspace"),
    ];
    // Every file in examples/ must be covered here or in the control-calls test below.
    let mut files: Vec<String> = std::fs::read_dir(contracts_dir().join("examples"))
        .unwrap()
        .map(|e| format!("examples/{}", e.unwrap().file_name().to_string_lossy()))
        .collect();
    files.sort();
    for f in &files {
        assert!(
            f == "examples/control-calls.json" || cases.iter().any(|(p, _)| p == f),
            "{f} is a new example: add it to this test"
        );
    }
    for (path, def) in cases {
        let v = read_json(path);
        schema::validate_def(def, &v).unwrap_or_else(|e| panic!("{path} (original): {e}"));
        let back = match *def {
            "Device" => assert_round_trip::<Device>(path, &v),
            "SimSpec" => assert_round_trip::<SimSpec>(path, &v),
            "Context" => assert_round_trip::<Context>(path, &v),
            "Rule" => assert_round_trip::<Rule>(path, &v),
            "Workspace" => assert_round_trip::<Workspace>(path, &v),
            _ => unreachable!(),
        };
        schema::validate_def(def, &back).unwrap_or_else(|e| panic!("{path} (re-serialised): {e}"));
    }
}

#[test]
fn control_call_examples_round_trip_and_validate() {
    let calls = read_json("examples/control-calls.json");
    let mut seen_request = 0;
    let mut seen_notification = 0;
    for c in calls["calls"].as_array().unwrap() {
        if let Some(n) = c.get("notification") {
            let typed: Notification = serde_json::from_value(serde_json::json!({
                "method": n["method"], "params": n["params"]
            }))
            .unwrap_or_else(|e| panic!("notification {}: {e}", n["method"]));
            let back = serde_json::to_value(&typed).unwrap();
            assert!(
                same(&n["params"], &back["params"]),
                "notification changed on round trip: {back}"
            );
            schema::validate_notification(typed.method(), &back["params"]).unwrap();
            seen_notification += 1;
            continue;
        }
        let req = &c["request"];
        let resp = &c["response"];
        let method = req["method"].as_str().unwrap();
        assert_eq!(req["jsonrpc"], "2.0");
        assert_eq!(req["id"], resp["id"], "{method}: response id differs from request id");
        seen_request += 1;
        if method == "hello" {
            assert_round_trip::<HelloParams>("hello params", &req["params"]);
            assert_round_trip::<HelloResult>("hello result", &resp["result"]);
            continue;
        }
        let params = api::reserialize_params(method, req["params"].clone())
            .unwrap_or_else(|| panic!("{method}: unknown method"))
            .unwrap_or_else(|e| panic!("{method} params: {e}"));
        assert!(same(&req["params"], &params), "{method} params changed: {params}");
        schema::validate_params(method, &params).unwrap_or_else(|e| panic!("{method} params: {e}"));
        if let Some(result) = resp.get("result") {
            let back = api::reserialize_result(method, result.clone())
                .unwrap()
                .unwrap_or_else(|e| panic!("{method} result: {e}"));
            assert!(
                same(result, &back),
                "{method} result changed:\n before: {result}\n after:  {back}"
            );
            schema::validate_result(method, &back).unwrap_or_else(|e| panic!("{method} result: {e}"));
        } else {
            let err: RpcError = serde_json::from_value(resp["error"].clone()).unwrap();
            let api_err = err.to_api_error();
            // Our renderer must reproduce the example's message and error object exactly.
            assert_eq!(api_err.message(), err.message, "{method}: rendered message differs");
            assert!(
                same(&api_err.to_object(), err.data.as_ref().unwrap()),
                "{method}: error object differs"
            );
            assert_eq!(api_err.rpc_code(), err.code);
        }
    }
    assert!(seen_request >= 9 && seen_notification >= 1);
}

#[test]
fn protocol_sessions_round_trip_and_validate() {
    for f in [
        "protocol/examples/session-basic.jsonl",
        "protocol/examples/session-pairing.jsonl",
    ] {
        let text = std::fs::read_to_string(contracts_dir().join(f)).unwrap();
        for (i, line) in text.lines().enumerate() {
            let entry: Value = serde_json::from_str(line).unwrap();
            let msg_json = &entry["msg"];
            let wire = serde_json::to_string(msg_json).unwrap();
            let msg = tlp::decode_line(&wire).unwrap_or_else(|e| panic!("{f}:{}: {e}", i + 1));
            assert!(!matches!(msg, tlp::Message::Unknown(_)), "{f}:{}: unknown type", i + 1);
            let encoded = tlp::encode_line(&msg).unwrap();
            assert!(encoded.ends_with('\n') && !encoded[..encoded.len() - 1].contains('\n'));
            let back: Value = serde_json::from_str(&encoded).unwrap();
            assert!(
                same(msg_json, &back),
                "{f}:{}: changed\n before: {msg_json}\n after:  {back}",
                i + 1
            );
            schema::validate_tlp(&back).unwrap_or_else(|e| panic!("{f}:{}: {e}", i + 1));
        }
    }
}

#[test]
fn invalid_protocol_lines_are_rejected() {
    let text = std::fs::read_to_string(contracts_dir().join("protocol/examples/invalid.jsonl")).unwrap();
    let mut n = 0;
    for line in text.lines() {
        let entry: Value = serde_json::from_str(line).unwrap();
        let wire = serde_json::to_string(&entry["msg"]).unwrap();
        let why = entry["why"].as_str().unwrap();
        assert!(
            tlp::decode_line(&wire).is_err(),
            "accepted an invalid line ({why}): {wire}"
        );
        assert!(schema::validate_tlp(&entry["msg"]).is_err(), "schema accepted ({why})");
        n += 1;
    }
    assert!(n >= 6);
}

#[test]
fn auth_vector_is_reproduced() {
    let v = read_json("protocol/examples/auth-vector.json");
    let s = |k: &str| v[k].as_str().unwrap().to_string();
    let key = tlp::auth::decode_key(&s("key_base64url")).unwrap();
    assert_eq!(hex::encode(key), s("key_hex"));
    assert_eq!(tlp::auth::encode_key(&key), s("key_base64url"));
    assert_eq!(format!("{}:{}", s("nonce"), s("uid")), s("message_ascii"));
    assert_eq!(tlp::auth::hello_mac(&key, &s("nonce"), &s("uid")), s("mac"));
    assert_eq!(tlp::auth::host_mac(&key, &s("cn"), &s("nonce")), s("host_mac"));
    assert!(tlp::auth::verify_hello_mac(&key, &s("nonce"), &s("uid"), &s("mac")));
    assert!(!tlp::auth::verify_hello_mac(&key, &s("nonce"), "other-uid", &s("mac")));
    assert!(tlp::auth::verify_host_mac(&key, &s("cn"), &s("nonce"), &s("host_mac")));
}

#[test]
fn tables_match_the_contracts() {
    let methods = read_json("control-api/methods.json");
    let names: Vec<&str> = methods["methods"]
        .as_array()
        .unwrap()
        .iter()
        .map(|m| m["method"].as_str().unwrap())
        .collect();
    assert_eq!(METHODS.iter().map(|m| m.name).collect::<Vec<_>>(), names);
    for m in METHODS {
        let c = twinlet_proto::contracts::method(m.name).unwrap();
        assert_eq!(c["owner"], m.owner.as_str());
        assert_eq!(c["safety"], m.safety.as_str());
        assert_eq!(c["mcp_tool"].as_str(), m.mcp_tool);
    }
    let errors = read_json("errors.json");
    let codes: Vec<&str> = errors["errors"]
        .as_array()
        .unwrap()
        .iter()
        .map(|e| e["code"].as_str().unwrap())
        .collect();
    assert_eq!(ErrorCode::ALL.iter().map(|c| c.as_str()).collect::<Vec<_>>(), codes);
    let project = read_json("project.json");
    assert_eq!(
        project["version"],
        twinlet_proto::VERSION,
        "workspace version must equal project.json version"
    );
    assert_eq!(project["contracts_version"], twinlet_proto::CONTRACTS_VERSION);
    // The embedded copies are the files on disk.
    assert_eq!(*twinlet_proto::contracts::methods(), methods);
}

#[test]
fn every_error_code_renders_without_panicking() {
    for c in ErrorCode::ALL {
        let e = ApiError::new(*c);
        assert!(!e.message().is_empty() || c.message_template().is_empty());
        assert_eq!(ApiError::from_object(&e.to_object()), e);
    }
}
