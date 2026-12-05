// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT

//! Approvals: desktop mode cannot be decided by a cli/mcp peer (only a person: the studio session or
//! the verified shell plugin); agent-mode handshake; changed arguments -> APPROVAL_EXPIRED; denied
//! and pending; the serial.write grant lasts until the port closes.

mod common;

use std::sync::{Arc, Mutex};
use std::time::Duration;

use common::*;
use serde_json::{Value, json};
use tokio::sync::broadcast;
use twinlet_proto::api::{Notification, SerialPortsChangedNotification};
use twinlet_proto::rpc::ClientKind;
use twinlet_proto::{ApiError, CallCtx, ErrorCode, Service, async_trait};

async fn real_device(t: &T) -> Dev {
    online_device(t.port(), "desk", json!([{"n":"led","args":{"on":"bool"}}])).await
}

/// Answer the next cmd on `d` with ok.
async fn ack_next(d: &mut Dev) {
    let c = d.json().await;
    assert_eq!(c["t"], "cmd");
    d.send(&json!({"t":"ack","id":c["id"],"ok":true})).await;
}

#[tokio::test]
async fn desktop_mode_only_a_person_decides() {
    let t = start("", |_| {}).await; // approval mode: desktop (default)
    let mut d = real_device(&t).await;
    let mut studio = Studio::connect(&t).await;
    let cli = Arc::new(t.cli().await);
    let args = json!({"device_id": "desk", "name": "led", "args": {"on": true}});
    let r = cli.call("command.send", args.clone()).await.unwrap();
    valid("command.send", &r);
    assert_eq!(r["status"], "approval_required");
    assert_eq!(
        r["approval"]["mode"], "desktop",
        "a studio is open, so a person can see it"
    );
    let id = r["approval"]["id"].as_str().unwrap().to_string();
    assert!(r["next"].as_str().unwrap().contains(&id));

    // The CLI, the MCP server and a fake "plugin" (not quickshell) cannot approve.
    for kind in [ClientKind::Cli, ClientKind::Mcp, ClientKind::Plugin, ClientKind::Test] {
        let c = t.client(kind).await;
        let e = c
            .call("approval.decide", json!({"id": id, "decision": "approve"}))
            .await
            .unwrap_err();
        assert_eq!(e.code, ErrorCode::NotAllowed, "{kind:?}");
    }
    // The pending list shows it to the person.
    let list = studio.call("approval.list", json!({})).await;
    assert_eq!(list["result"]["approvals"][0]["id"], id.as_str());
    // Before a decision the second call waits, then says pending.
    let mut with_id = args.clone();
    with_id["approval"] = json!(id);
    let e = cli.call("command.send", with_id.clone()).await.unwrap_err();
    assert_eq!(e.code, ErrorCode::ApprovalPending);
    // The person approves in the studio; the waiting call then runs.
    let c = cli.clone();
    let w = with_id.clone();
    let call = tokio::spawn(async move { c.call("command.send", w).await });
    tokio::time::sleep(Duration::from_millis(200)).await;
    let ok = studio
        .call("approval.decide", json!({"id": id, "decision": "approve"}))
        .await;
    assert_eq!(ok["result"], json!({"ok": true}), "{ok}");
    ack_next(&mut d).await;
    let r = call.await.unwrap().unwrap();
    assert_eq!(r["ok"], true);
    // Single use.
    let e = cli.call("command.send", with_id).await.unwrap_err();
    assert_eq!(e.code, ErrorCode::ApprovalExpired);

    // Denied.
    let r = cli.call("command.send", args.clone()).await.unwrap();
    let id = r["approval"]["id"].as_str().unwrap().to_string();
    studio
        .call("approval.decide", json!({"id": id, "decision": "deny"}))
        .await;
    let mut with_id = args.clone();
    with_id["approval"] = json!(id);
    assert_eq!(
        cli.call("command.send", with_id).await.unwrap_err().code,
        ErrorCode::ApprovalDenied
    );

    // "Always allow" from the person: no approval for that command on that device afterwards.
    let r = cli.call("command.send", args.clone()).await.unwrap();
    let id = r["approval"]["id"].as_str().unwrap().to_string();
    studio
        .call(
            "approval.decide",
            json!({"id": id, "decision": "approve", "always": true}),
        )
        .await;
    let c = cli.clone();
    let a = args.clone();
    let call = tokio::spawn(async move { c.call("command.send", a).await });
    ack_next(&mut d).await;
    assert_eq!(call.await.unwrap().unwrap()["ok"], true);
    let cfg = std::fs::read_to_string(t.env().paths.config_file()).unwrap();
    assert!(cfg.contains("auto_approve") && cfg.contains("\"desk\""), "{cfg}");
    t.daemon.shutdown().await;
}

#[tokio::test]
async fn desktop_mode_fails_closed_when_nobody_can_see_it() {
    // No panel, no studio, no notifier: the request must not turn into agent self-confirmation.
    let t = start("", |_| {}).await;
    let _d = real_device(&t).await;
    let cli = t.cli().await;
    let args = json!({"device_id": "desk", "name": "led"});
    let r = cli.call("command.send", args.clone()).await.unwrap();
    valid("command.send", &r);
    assert_eq!(r["status"], "approval_required");
    assert_eq!(r["approval"]["mode"], "desktop");
    assert!(
        r["next"].as_str().unwrap().contains("Nobody can see this request"),
        "{r}"
    );
    // The confirming call does not approve it: it waits for a person, then says pending.
    let mut with_id = args.clone();
    with_id["approval"] = r["approval"]["id"].clone();
    let e = cli.call("command.send", with_id).await.unwrap_err();
    assert_eq!(e.code, ErrorCode::ApprovalPending);
    // And system.status says why.
    let s = cli.call("system.status", json!({})).await.unwrap();
    let attention = s["attention"].to_string();
    assert!(attention.contains("No Twinlet panel or studio is open"), "{attention}");
    t.daemon.shutdown().await;
}

#[tokio::test]
async fn agent_mode_handshake_and_changed_arguments() {
    let t = start("[safety]\napproval = \"agent\"\n", |_| {}).await;
    let mut d = real_device(&t).await;
    let cli = Arc::new(t.cli().await);
    let args = json!({"device_id": "desk", "name": "led", "args": {"on": true}});
    let r = cli.call("command.send", args.clone()).await.unwrap();
    assert_eq!(r["approval"]["mode"], "agent");
    let id = r["approval"]["id"].as_str().unwrap().to_string();
    // Changed arguments: the approval does not carry over.
    let e = cli
        .call(
            "command.send",
            json!({"device_id": "desk", "name": "led", "args": {"on": false}, "approval": id}),
        )
        .await
        .unwrap_err();
    assert_eq!(e.code, ErrorCode::ApprovalExpired);
    // A fresh request, then the same arguments plus approval: runs.
    let r = cli.call("command.send", args.clone()).await.unwrap();
    let mut with_id = args.clone();
    with_id["approval"] = r["approval"]["id"].clone();
    let c = cli.clone();
    let call = tokio::spawn(async move { c.call("command.send", with_id).await });
    ack_next(&mut d).await;
    assert_eq!(call.await.unwrap().unwrap()["ok"], true);
    // Simulated devices never need approval: guarded deletes still do.
    let r = cli
        .call("context.remove", json!({"context_id": "nope"}))
        .await
        .unwrap_err();
    assert_eq!(r.code, ErrorCode::NotFound);
    let r = cli.call("device.remove", json!({"device_id": "desk"})).await.unwrap();
    assert_eq!(r["status"], "approval_required");
    t.daemon.shutdown().await;
}

#[tokio::test]
async fn approvals_expire() {
    let t = start_clock(
        "[safety]\napproval = \"agent\"\napproval_timeout_s = 120\n",
        Some(1_000_000),
        |_| {},
    )
    .await;
    let _d = real_device(&t).await;
    let cli = t.cli().await;
    let args = json!({"device_id": "desk", "name": "led"});
    let r = cli.call("command.send", args.clone()).await.unwrap();
    assert_eq!(r["approval"]["expires_at"], 1_120_000);
    t.clock().advance(121_000);
    let mut with_id = args;
    with_id["approval"] = r["approval"]["id"].clone();
    assert_eq!(
        cli.call("command.send", with_id).await.unwrap_err().code,
        ErrorCode::ApprovalExpired
    );
    t.daemon.shutdown().await;
}

// ---- serial write grant ----------------------------------------------------------------------------------

struct FakeSerial {
    tx: broadcast::Sender<Notification>,
    writes: Mutex<Vec<Value>>,
}

#[async_trait]
impl Service for FakeSerial {
    fn methods(&self) -> &'static [&'static str] {
        twinlet_proto::api::SERIAL_SERVICE_METHODS
    }
    async fn call(&self, method: &str, params: Value, _ctx: &CallCtx) -> Result<Value, ApiError> {
        match method {
            "serial.write" => {
                assert!(
                    params.get("approval").is_none(),
                    "the daemon strips approval before routing"
                );
                self.writes.lock().unwrap().push(params.clone());
                Ok(json!({"written": params["data"].as_str().unwrap().len() + 1, "seq": 7}))
            }
            "serial.close" => Ok(json!({"ok": true})),
            "serial.ports" => Ok(json!({"ports": []})),
            _ => Ok(twinlet_proto::mock::canned_result(method).unwrap()),
        }
    }
    fn notifications(&self) -> broadcast::Receiver<Notification> {
        self.tx.subscribe()
    }
}

#[tokio::test]
async fn serial_write_grant_lasts_until_the_port_closes() {
    let (tx, _) = broadcast::channel(16);
    let serial = Arc::new(FakeSerial {
        tx: tx.clone(),
        writes: Mutex::new(vec![]),
    });
    let s2 = serial.clone();
    let t = start("[safety]\napproval = \"agent\"\n", move |o| o.services = vec![s2]).await;
    let cli = t.cli().await;
    let w = |data: &str| json!({"port": "/dev/ttyUSB0", "data": data});
    let r = cli.call("serial.write", w("LED 1")).await.unwrap();
    valid("serial.write", &r);
    assert_eq!(r["status"], "approval_required");
    let mut a = w("LED 1");
    a["approval"] = r["approval"]["id"].clone();
    let r = cli.call("serial.write", a).await.unwrap();
    valid("serial.write", &r);
    assert_eq!(r["written"], 6);
    // Same port session: no new approval.
    let r = cli.call("serial.write", w("LED 0")).await.unwrap();
    assert_eq!(r["written"], 6);
    // Another port needs its own approval.
    let r = cli
        .call("serial.write", json!({"port": "/dev/ttyACM0", "data": "x"}))
        .await
        .unwrap();
    assert_eq!(r["status"], "approval_required");
    // Closing the port ends the grant.
    cli.call("serial.close", json!({"port": "/dev/ttyUSB0"})).await.unwrap();
    let r = cli.call("serial.write", w("LED 1")).await.unwrap();
    assert_eq!(r["status"], "approval_required");
    // ... and so does the port vanishing (serial.ports_changed without it).
    let mut a = w("again");
    let r = cli.call("serial.write", a.clone()).await.unwrap();
    a["approval"] = r["approval"]["id"].clone();
    cli.call("serial.write", a).await.unwrap();
    assert_eq!(cli.call("serial.write", w("still")).await.unwrap()["written"], 6);
    tx.send(Notification::SerialPortsChanged(SerialPortsChangedNotification {
        ports: vec![],
    }))
    .unwrap();
    let core = t.daemon.core.clone();
    eventually(|| core.serial_grants.lock().unwrap().is_empty()).await;
    let r = cli.call("serial.write", w("LED 1")).await.unwrap();
    assert_eq!(r["status"], "approval_required");
    assert_eq!(serial.writes.lock().unwrap().len(), 4);
    // request_access: the system prompt is the approval; the daemon asks for none.
    let r = cli.call("serial.request_access", json!({})).await.unwrap();
    assert_ne!(r.get("status").and_then(Value::as_str), Some("approval_required"));
    t.daemon.shutdown().await;
}

#[tokio::test]
async fn wifi_password_is_hidden_from_agents_in_device_text() {
    let t = start("[safety]\napproval = \"agent\"\n", |_| {}).await;
    let mut d = real_device(&t).await;
    let mut studio = Studio::connect(&t).await;
    let pass = r#"hunter"2\pw"#;
    let r = studio.call("wifi.set", json!({"ssid": "home", "password": pass})).await;
    assert!(r.get("error").is_none(), "{r}");
    // Firmware printing its configuration, raw and as the C string in twinlet_config.h.
    d.send(&json!({"t":"log","lvl":"info","msg": format!("wifi pass={pass}")}))
        .await;
    d.send(&json!({"t":"log","lvl":"info","msg": r#"#define TWINLET_WIFI_PASS "hunter\"2\\pw""#}))
        .await;
    let cli = t.cli().await;
    let mut text = String::new();
    for _ in 0..100 {
        let logs = cli.call("device.logs", json!({"device_id": "desk"})).await.unwrap();
        text = logs["entries"].to_string();
        if text.matches("[hidden]").count() >= 2 {
            break;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    assert_eq!(text.matches("[hidden]").count(), 2, "{text}");
    assert!(!text.contains("hunter"), "{text}");
    // A person sees the text as the device sent it.
    let mine = studio.call("device.logs", json!({"device_id": "desk"})).await;
    assert!(mine["result"].to_string().contains("hunter"), "{mine}");
    t.daemon.shutdown().await;
}

#[tokio::test]
async fn agents_cannot_pick_a_catalogue_mirror_or_export_anywhere() {
    let t = start("", |_| {}).await;
    let mcp = t.client(ClientKind::Mcp).await;
    for params in [
        json!({"url": "https://evil.example/boards.json"}),
        json!({"sha256": "a".repeat(64)}),
    ] {
        let e = mcp.call("board.catalog_update", params).await.unwrap_err();
        assert_eq!(e.code, ErrorCode::NotAllowed);
    }
    // Without them the call is the agent's to make (here: no forge service, so not NOT_ALLOWED).
    if let Err(e) = mcp.call("board.catalog_update", json!({})).await {
        assert_ne!(e.code, ErrorCode::NotAllowed);
    }
    // workspace.export: an agent may not write outside the home or data folder.
    let outside = tempfile::tempdir().unwrap();
    let e = mcp
        .call(
            "workspace.export",
            json!({"path": outside.path().join("ws").display().to_string()}),
        )
        .await
        .unwrap_err();
    assert_eq!(e.code, ErrorCode::InvalidParams);
    assert!(!outside.path().join("ws").exists());
    // The default folder (in the data folder) is fine, and the command line may choose.
    mcp.call("workspace.export", json!({})).await.unwrap();
    t.cli()
        .await
        .call(
            "workspace.export",
            json!({"path": outside.path().join("ws").display().to_string()}),
        )
        .await
        .unwrap();
    t.daemon.shutdown().await;
}
