// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT

//! command.send: ack ok, ack fail -> COMMAND_REJECTED, silence -> COMMAND_TIMEOUT, offline ->
//! DEVICE_OFFLINE, undeclared -> COMMAND_UNKNOWN.

mod common;

use std::sync::Arc;

use common::*;
use serde_json::json;
use twinlet_proto::ErrorCode;

const CMDS: &str = r#"[{"n":"led","args":{"on":"bool"}}]"#;

#[tokio::test]
async fn command_outcomes() {
    let t = start("[safety]\napproval = \"off\"\n", |_| {}).await;
    let cli = Arc::new(t.cli().await);
    let mut d = online_device(t.port(), "bench", serde_json::from_str(CMDS).unwrap()).await;

    // ack ok
    let c = cli.clone();
    let call = tokio::spawn(async move {
        c.call(
            "command.send",
            json!({"device_id": "bench", "name": "led", "args": {"on": true}}),
        )
        .await
    });
    let cmd = d.json().await;
    assert_eq!(cmd["t"], "cmd");
    assert_eq!(cmd["args"], json!({"on": true}));
    assert_eq!(cmd["ttl_ms"], 10000);
    d.send(&json!({"t":"ack","id":cmd["id"],"ok":true,"result":{"led":true}}))
        .await;
    let r = call.await.unwrap().unwrap();
    valid("command.send", &r);
    assert_eq!(r["result"], json!({"led": true}));

    // ack fail -> COMMAND_REJECTED with the device's own words
    let c = cli.clone();
    let call = tokio::spawn(async move {
        c.call(
            "command.send",
            json!({"device_id": "bench", "name": "led", "args": {"on": false}}),
        )
        .await
    });
    let cmd = d.json().await;
    d.send(&json!({"t":"ack","id":cmd["id"],"ok":false,"err":"relay is stuck"}))
        .await;
    let e = call.await.unwrap().unwrap_err();
    assert_eq!(e.code, ErrorCode::CommandRejected);
    assert!(e.message().contains("relay is stuck"), "{}", e.message());
    let st = cli
        .call("command.status", json!({"command_id": cmd["id"]}))
        .await
        .unwrap();
    valid("command.status", &st);
    assert_eq!(st["state"], "rejected");

    // silence -> COMMAND_TIMEOUT
    let e = cli
        .call(
            "command.send",
            json!({"device_id": "bench", "name": "led", "args": {"on": true}, "timeout_s": 0.5}),
        )
        .await
        .unwrap_err();
    assert_eq!(e.code, ErrorCode::CommandTimeout);
    assert!(e.message().contains("0.5 s"), "{}", e.message());
    let _ = d.json().await; // the cmd that was never answered

    // undeclared command
    let e = cli
        .call("command.send", json!({"device_id": "bench", "name": "fly"}))
        .await
        .unwrap_err();
    assert_eq!(e.code, ErrorCode::CommandUnknown);

    // offline: the device goes away, then commands fail at once
    drop(d);
    let core = t.daemon.core.clone();
    eventually(|| !core.link.is_online("bench", 45)).await;
    let e = cli
        .call(
            "command.send",
            json!({"device_id": "bench", "name": "led", "args": {"on": true}}),
        )
        .await
        .unwrap_err();
    assert_eq!(e.code, ErrorCode::DeviceOffline);
    assert!(e.message().contains("s ago"), "{}", e.message());

    let ev = cli
        .call(
            "event.list",
            json!({"device_id": "bench", "types": ["command_sent", "command_acked", "command_failed"]}),
        )
        .await
        .unwrap();
    valid("event.list", &ev);
    let types: Vec<&str> = ev["events"]
        .as_array()
        .unwrap()
        .iter()
        .map(|e| e["type"].as_str().unwrap())
        .collect();
    assert_eq!(types.iter().filter(|t| **t == "command_sent").count(), 3);
    assert_eq!(types.iter().filter(|t| **t == "command_acked").count(), 1);
    assert_eq!(types.iter().filter(|t| **t == "command_failed").count(), 2);
    t.daemon.shutdown().await;
}

#[tokio::test]
async fn interval_change_reaches_the_device() {
    let t = start("", |_| {}).await;
    let cli = t.cli().await;
    let mut d = online_device(t.port(), "tick", json!([])).await;
    cli.call("device.update", json!({"device_id": "tick", "interval_ms": 250}))
        .await
        .unwrap();
    let cfg = d.json().await;
    assert_eq!(cfg["t"], "cfg");
    assert_eq!(cfg["interval_ms"], 250);
    t.daemon.shutdown().await;
}
