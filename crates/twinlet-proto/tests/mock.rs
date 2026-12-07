// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT

//! mock-control answers: every method gets a schema-valid result, examples replay exactly, and the
//! ControlClient talks to it over a real Unix socket.

use std::sync::Arc;

use serde_json::{Value, json};
use twinlet_proto::api::{METHODS, method};
use twinlet_proto::mock::{self, Mock};
use twinlet_proto::rpc::ClientKind;
use twinlet_proto::{ControlClient, ErrorCode, contracts, schema};

#[test]
fn canned_results_and_notifications_are_schema_valid() {
    for m in METHODS {
        let r = mock::canned_result(m.name).unwrap();
        schema::validate_result(m.name, &r).unwrap_or_else(|e| panic!("{}: canned result invalid: {e}\n{r}", m.name));
        // The typed result accepts it too.
        twinlet_proto::api::reserialize_result(m.name, r)
            .unwrap()
            .unwrap_or_else(|e| panic!("{}: {e}", m.name));
    }
    for n in contracts::methods()["notifications"].as_array().unwrap() {
        let name = n["method"].as_str().unwrap();
        let p = mock::canned_notification(name).unwrap();
        schema::validate_notification(name, &p).unwrap_or_else(|e| panic!("{name}: canned params invalid: {e}"));
    }
}

#[test]
fn replays_examples_and_enforces_the_handshake() {
    let mock = Mock::new();
    let mut conn = mock::Conn::default();
    let line = |id: i64, m: &str, p: Value| json!({"jsonrpc":"2.0","id":id,"method":m,"params":p}).to_string();
    let first = mock.handle_text(&mut conn, &line(1, "device.list", json!({})));
    assert!(
        first[0].contains("-32600"),
        "requests before hello are refused: {first:?}"
    );
    let hello = mock.handle_text(
        &mut conn,
        &line(2, "hello", json!({"client":"test","version":"0","contracts_version":1})),
    );
    let hello: Value = serde_json::from_str(&hello[0]).unwrap();
    assert_eq!(hello["result"], json!({"daemon_version":"0.1.1","contracts_version":1}));
    for c in contracts::control_calls()["calls"].as_array().unwrap() {
        let Some(req) = c.get("request") else { continue };
        if req["method"] == "hello" {
            continue;
        }
        let out = mock.handle_text(&mut conn, &req.to_string());
        let got: Value = serde_json::from_str(&out[0]).unwrap();
        assert_eq!(got, c["response"], "replay of {}", req["method"]);
    }
    let unknown: Value = serde_json::from_str(&mock.handle_text(&mut conn, &line(9, "no.such", json!({})))[0]).unwrap();
    assert_eq!(unknown["error"]["code"], -32601);
    let bad: Value =
        serde_json::from_str(&mock.handle_text(&mut conn, &line(10, "device.show", json!({"device_id": 5})))[0])
            .unwrap();
    assert_eq!(bad["error"]["code"], -32602);
    assert_eq!(bad["error"]["data"]["code"], "INVALID_PARAMS");
    let mismatch = mock.handle_text(
        &mut conn,
        &line(
            11,
            "hello",
            json!({"client":"test","version":"0","contracts_version":2}),
        ),
    );
    assert!(mismatch[0].contains("UNSUPPORTED"));
}

#[test]
fn subscribe_pushes_one_notification_per_type() {
    let mock = Mock::new();
    let mut conn = mock::Conn::default();
    mock.handle_text(
        &mut conn,
        r#"{"jsonrpc":"2.0","id":1,"method":"hello","params":{"client":"test","version":"0","contracts_version":1}}"#,
    );
    let out = mock.handle_text(
        &mut conn,
        r#"{"jsonrpc":"2.0","id":2,"method":"events.subscribe","params":{"topics":["telemetry","serial"]}}"#,
    );
    let msgs: Vec<Value> = out.iter().map(|l| serde_json::from_str(l).unwrap()).collect();
    assert_eq!(msgs[0]["result"], json!({"ok": true}));
    let methods: Vec<&str> = msgs[1..].iter().map(|m| m["method"].as_str().unwrap()).collect();
    assert_eq!(methods, ["telemetry.sample", "serial.line", "serial.ports_changed"]);
    assert_eq!(
        msgs[1]["params"]["samples"][0]["value"], 22.1,
        "the example notification is used"
    );
}

#[tokio::test]
async fn control_client_against_mock_socket() {
    let dir = tempfile::tempdir().unwrap();
    let sock = dir.path().join("c.sock");
    let listener = tokio::net::UnixListener::bind(&sock).unwrap();
    let server = tokio::spawn(mock::serve_unix(listener, Arc::new(Mock::new())));
    let client = ControlClient::connect_socket(&sock, ClientKind::Test).await.unwrap();
    assert_eq!(client.hello().daemon_version, "0.1.1");
    let shown = client
        .call_typed::<method::DeviceShow>(twinlet_proto::api::DeviceShowParams {
            device_id: "desk-sensor".into(),
        })
        .await
        .unwrap();
    assert_eq!(shown.device.name, "Desk sensor");
    let ports = client.call("serial.ports", json!({})).await.unwrap();
    assert_eq!(ports["ports"][1]["usb"]["vid"], "303a");
    let err = client
        .call(
            "command.send",
            json!({"device_id":"garden-pi","name":"pump","args":{"on":true},"approval":"ap_aaaaaaaaaaaa"}),
        )
        .await
        .unwrap_err();
    assert_eq!(err.code, ErrorCode::DeviceOffline);
    assert_eq!(
        err.message(),
        "\"Garden Pi\" was last seen 3 hours ago. It cannot receive this now."
    );
    let mut rx = client.notifications();
    client.subscribe(&[twinlet_proto::api::Topic::Telemetry]).await.unwrap();
    let n = tokio::time::timeout(std::time::Duration::from_secs(5), rx.recv())
        .await
        .unwrap()
        .unwrap();
    assert!(matches!(
        n.typed().unwrap(),
        twinlet_proto::api::Notification::TelemetrySample(_)
    ));
    // Concurrent calls are matched to their answers.
    let (a, b) = tokio::join!(
        client.call("device.list", json!({})),
        client.call("system.status", json!({}))
    );
    assert!(a.unwrap().get("devices").is_some());
    assert!(b.unwrap().get("version").is_some());
    server.abort();
}

#[tokio::test]
async fn no_daemon_and_no_autostart_is_daemon_unavailable() {
    let dir = tempfile::tempdir().unwrap();
    let env = twinlet_proto::Env::for_test(dir.path());
    let mut opts = twinlet_proto::ConnectOptions::new(ClientKind::Test);
    opts.autostart = false;
    let err = ControlClient::connect_with(&env, opts).await.err().unwrap();
    assert_eq!(err.code, ErrorCode::DaemonUnavailable);
    // With autostart on, a test binary is never re-executed as the daemon.
    let err = ControlClient::connect(&env, ClientKind::Test).await.err().unwrap();
    assert_eq!(err.code, ErrorCode::DaemonUnavailable);
}
