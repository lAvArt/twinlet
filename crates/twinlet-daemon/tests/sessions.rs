// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT

//! TLP host acceptance: the two recorded sessions replayed byte for byte over TCP, the LAN
//! authentication table, serial auto-adoption and bridge devices through the LinkHub.

mod common;

use std::sync::Arc;
use std::time::Duration;

use common::*;
use serde_json::{Value, json};
use twinlet_daemon::FixedEntropy;
use twinlet_proto::model::{Bridge, BridgeFormat, Transport, TransportSerial, UsbId};
use twinlet_proto::{TransportKind, TransportMeta};

fn session(name: &str) -> Vec<(String, String)> {
    let text = std::fs::read_to_string(format!(
        "{}/../../contracts/protocol/examples/{name}",
        env!("CARGO_MANIFEST_DIR")
    ))
    .unwrap();
    text.lines()
        .filter(|l| !l.trim().is_empty())
        .map(|l| {
            let v: Value = serde_json::from_str(l).unwrap();
            (
                v["dir"].as_str().unwrap().to_string(),
                serde_json::to_string(&v["msg"]).unwrap(),
            )
        })
        .collect()
}

fn key(b64: &str) -> [u8; 32] {
    twinlet_proto::tlp::auth::decode_key(b64).unwrap()
}

const VECTOR_KEY: &str = "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8";

#[tokio::test]
async fn replays_session_basic_byte_for_byte() {
    let lines = session("session-basic.jsonl");
    let t = start_clock(
        "[safety]\napproval = \"off\"\n[link]\nheartbeat_s = 2\n",
        Some(1_796_140_800_000),
        |o| {
            o.challenge_host = Some("omarchy".into());
            o.entropy = Arc::new(FixedEntropy::new(
                vec!["000102030405060708090a0b0c0d0e0f".into()],
                vec![key(VECTOR_KEY)],
            ));
        },
    )
    .await;
    let cli = Arc::new(t.cli().await);
    // Path 1 of pairing: the device was added (and its key created) before it first connected.
    let added = cli
        .call(
            "device.add",
            json!({"id": "desk-sensor", "name": "Desk sensor", "kind": "arduino", "board": "esp32:esp32:esp32"}),
        )
        .await
        .unwrap();
    assert_eq!(added["device"]["status"], "never_seen");

    let mut dev = Dev::connect(t.port()).await;
    let mut pending_cmd: Option<tokio::task::JoinHandle<Value>> = None;
    for (dir, msg) in &lines {
        let t_ = serde_json::from_str::<Value>(msg).unwrap()["t"]
            .as_str()
            .unwrap()
            .to_string();
        if dir == "h2d" {
            // Trigger what makes the host send this line.
            match t_.as_str() {
                "cmd" => {
                    let c = cli.clone();
                    pending_cmd = Some(tokio::spawn(async move {
                        c.call(
                            "command.send",
                            json!({"device_id": "desk-sensor", "name": "led", "args": {"on": true}}),
                        )
                        .await
                        .unwrap()
                    }));
                }
                "cfg" => {
                    let r = cli
                        .call(
                            "device.update",
                            json!({"device_id": "desk-sensor", "interval_ms": 1000}),
                        )
                        .await
                        .unwrap();
                    assert_eq!(r["device"]["interval_ms"], 1000);
                }
                _ => {} // challenge and welcome come by themselves; ping after 2 s of silence
            }
            let got = dev
                .line()
                .await
                .unwrap_or_else(|| panic!("host closed before sending {msg}"));
            assert_eq!(&got, msg, "host line differs");
        } else {
            dev.send_raw(msg).await;
            if t_ == "ack" && pending_cmd.is_some() {
                let r = pending_cmd.take().unwrap().await.unwrap();
                valid("command.send", &r);
                assert_eq!(r["ok"], true);
                assert_eq!(r["command_id"], "c_0001");
                assert_eq!(r["result"], json!({"led": true}));
            }
        }
    }
    // After bye the device is offline; its data and log were stored.
    let core = t.daemon.core.clone();
    eventually(|| {
        core.store
            .device_get("desk-sensor")
            .unwrap()
            .map(|d| core.status_of(&d) == twinlet_proto::model::DeviceStatus::Offline)
            .unwrap_or(false)
    })
    .await;
    let show = cli
        .call("device.show", json!({"device_id": "desk-sensor"}))
        .await
        .unwrap();
    valid("device.show", &show);
    assert_eq!(show["device"]["uid"], "esp32-a1b2c3");
    assert_eq!(show["device"]["firmware"]["build"], "9f2c1a7e");
    let temp = show["latest"]
        .as_array()
        .unwrap()
        .iter()
        .find(|s| s["metric"] == "temp")
        .unwrap()
        .clone();
    assert_eq!(temp["value"], 21.5);
    assert_eq!(temp["ts"], 1_796_140_810_000i64);
    let led = show["latest"]
        .as_array()
        .unwrap()
        .iter()
        .find(|s| s["metric"] == "led")
        .unwrap()
        .clone();
    assert_eq!(led["value"], true);
    let logs = cli
        .call("device.logs", json!({"device_id": "desk-sensor", "source": "device"}))
        .await
        .unwrap();
    assert_eq!(logs["entries"][0]["msg"], "sensor ready");
    let st = cli
        .call("command.status", json!({"command_id": "c_0001"}))
        .await
        .unwrap();
    assert_eq!(st["state"], "acked");
    t.daemon.shutdown().await;
}

#[tokio::test]
async fn replays_session_pairing_byte_for_byte() {
    let lines = session("session-pairing.jsonl");
    let t = start_clock(
        "[safety]\napproval = \"off\"\n[link]\nallow_loopback_unauthenticated = false\n",
        Some(1_796_140_800_000),
        |o| {
            o.challenge_host = None;
            o.entropy = Arc::new(FixedEntropy::new(
                vec!["ffeeddccbbaa99887766554433221100".into()],
                vec![key(VECTOR_KEY)],
            ));
        },
    )
    .await;
    let cli = t.cli().await;
    // 127.0.0.2 with allow_loopback_unauthenticated = false stands in for the LAN.
    let mut dev = Dev::connect_from([127, 0, 0, 2], t.port()).await;
    let mut tels = 0;
    for (dir, msg) in &lines {
        let v: Value = serde_json::from_str(msg).unwrap();
        if dir == "h2d" {
            if v["t"] == "welcome" && v["state"] == "approved" {
                // While pending: values are held in memory only, nothing stored.
                let latest = cli
                    .call("telemetry.latest", json!({"device_ids": ["esp8266-77aa01"]}))
                    .await
                    .unwrap();
                assert_eq!(latest["samples"][0]["value"], 310.0);
                assert_eq!(t.daemon.core.store.sample_count().unwrap(), 0);
                let list = cli.call("device.list", json!({"status": "pending"})).await.unwrap();
                valid("device.list", &list);
                assert_eq!(list["devices"][0]["id"], "esp8266-77aa01");
                let disc = cli.call("device.discover", json!({"timeout_s": 0.5})).await.unwrap();
                assert_eq!(disc["pending"], json!(["esp8266-77aa01"]));
                // A person approves it 42 s later, under a better name.
                t.clock().set(1_796_140_842_000);
                let r = cli
                    .call(
                        "device.approve",
                        json!({"device_id": "esp8266-77aa01", "new_id": "window-light"}),
                    )
                    .await
                    .unwrap();
                valid("device.approve", &r);
                assert_eq!(r["device"]["id"], "window-light");
            }
            let got = dev.line().await.unwrap_or_else(|| panic!("host closed before {msg}"));
            assert_eq!(&got, msg, "host line differs");
        } else {
            dev.send_raw(msg).await;
            if v["t"] == "tel" {
                tels += 1;
            }
        }
    }
    assert_eq!(tels, 2);
    let core = t.daemon.core.clone();
    eventually(|| core.store.sample_count().unwrap() == 1).await;
    let latest = cli
        .call("telemetry.latest", json!({"device_ids": ["window-light"]}))
        .await
        .unwrap();
    assert_eq!(latest["samples"][0]["value"], 305.0);
    assert_eq!(latest["samples"][0]["ts"], 1_796_140_847_000i64);
    // The key the device received is the one stored for it.
    assert_eq!(
        core.secrets.lock().unwrap().key_b64("window-light").unwrap(),
        VECTOR_KEY
    );
    t.daemon.shutdown().await;
}

fn hello(uid: &str, mac: Option<String>) -> Value {
    let mut h =
        json!({"t":"hello","v":1,"uid":uid,"fw":{"name":"x","ver":"1"},"metrics":[{"k":"lux","kind":"number"}]});
    if let Some(m) = mac {
        h["mac"] = json!(m);
    }
    h
}

#[tokio::test]
async fn lan_authentication_table() {
    let t = start(
        "[safety]\napproval = \"off\"\n[link]\nallow_loopback_unauthenticated = false\n",
        |o| {
            o.entropy = Arc::new(FixedEntropy::new(vec![], vec![key(VECTOR_KEY)]));
        },
    )
    .await;
    let cli = t.cli().await;
    cli.call("device.add", json!({"id": "known", "name": "Known", "kind": "arduino"}))
        .await
        .unwrap();
    let k = key(VECTOR_KEY);

    // Known device, correct mac -> approved (first contact also records its uid).
    let mut d = Dev::connect_from([127, 0, 0, 2], t.port()).await;
    let c = d.json().await;
    let nonce = c["nonce"].as_str().unwrap().to_string();
    let mut h = hello(
        "known-uid",
        Some(twinlet_proto::tlp::auth::hello_mac(&k, &nonce, "known-uid")),
    );
    h["id"] = json!("known");
    d.send(&h).await;
    let w = d.json().await;
    assert_eq!(
        (w["t"].as_str(), w["state"].as_str(), w["id"].as_str()),
        (Some("welcome"), Some("approved"), Some("known"))
    );
    drop(d);

    // Known device, wrong mac -> bye auth, then a 5 s penalty for that address.
    let mut d = Dev::connect_from([127, 0, 0, 3], t.port()).await;
    let _ = d.json().await;
    d.send(&hello("known-uid", Some("0".repeat(64)))).await;
    let b = d.json().await;
    assert_eq!(b, json!({"t":"bye","reason":"auth"}));
    assert!(d.closed_or_line().await.is_none());
    let mut again = Dev::connect_from([127, 0, 0, 3], t.port()).await;
    assert!(
        again.closed_or_line().await.is_none(),
        "penalised address gets no answer"
    );
    let logs = cli
        .call("device.logs", json!({"device_id": "known", "source": "link"}))
        .await
        .unwrap();
    assert!(logs["entries"][0]["msg"].as_str().unwrap().contains("127.0.0.3"));

    // Known device, missing mac -> bye auth too.
    let mut d = Dev::connect_from([127, 0, 0, 4], t.port()).await;
    let _ = d.json().await;
    d.send(&hello("known-uid", None)).await;
    assert_eq!(d.json().await["reason"], "auth");

    // Unknown uid, no mac -> pending; at most 8 pending, the 9th is closed without answer.
    let mut keep = Vec::new();
    for i in 0..8 {
        let mut d = Dev::connect_from([127, 0, 1, 1 + i], t.port()).await;
        let _ = d.json().await;
        d.send(&hello(&format!("stranger-{i}"), None)).await;
        let w = d.json().await;
        assert_eq!(w["state"], "pending", "{w}");
        assert_eq!(w["id"], format!("stranger-{i}"));
        keep.push(d);
    }
    let mut ninth = Dev::connect_from([127, 0, 1, 50], t.port()).await;
    let _ = ninth.json().await;
    ninth.send(&hello("stranger-9", None)).await;
    assert!(
        ninth.closed_or_line().await.is_none(),
        "ninth pending device is refused silently"
    );
    let status = cli.call("system.status", json!({})).await.unwrap();
    valid("system.status", &status);
    assert_eq!(status["counts"]["pending"], 8);
    // Pending devices never receive commands.
    let e = cli
        .call("command.send", json!({"device_id": "stranger-0", "name": "x"}))
        .await
        .unwrap_err();
    assert_eq!(e.code, twinlet_proto::ErrorCode::DevicePending);
    drop(keep);
    t.daemon.shutdown().await;
}

#[tokio::test]
async fn loopback_trusted_by_default_and_hello_timeout() {
    let t = start("", |o| o.hello_timeout = Duration::from_millis(300)).await;
    let _d = online_device(t.port(), "nc-user-1", json!([])).await;
    let cli = t.cli().await;
    let l = cli.call("device.list", json!({})).await.unwrap();
    assert_eq!(l["devices"][0]["id"], "nc-user-1");
    assert_eq!(l["devices"][0]["status"], "online");
    // A connection that never says hello is closed.
    let mut silent = Dev::connect(t.port()).await;
    let _ = silent.json().await;
    assert!(silent.closed_or_line().await.is_none());
    t.daemon.shutdown().await;
}

#[tokio::test]
async fn loopback_still_needs_the_mac_for_a_device_with_a_key() {
    // Loopback is trusted by default, but only for devices without a pairing key: any local process
    // can reach the listener, so a keyed device must still prove itself there.
    let t = start("[safety]\napproval = \"off\"\n", |o| {
        o.entropy = Arc::new(FixedEntropy::new(vec![], vec![key(VECTOR_KEY)]));
    })
    .await;
    let cli = t.cli().await;
    cli.call("device.add", json!({"id": "keyed", "name": "Keyed", "kind": "arduino"}))
        .await
        .unwrap();
    let k = key(VECTOR_KEY);
    // No mac from 127.0.0.1 -> bye auth.
    let mut d = Dev::connect(t.port()).await;
    let _ = d.json().await;
    let mut h = hello("keyed-uid", None);
    h["id"] = json!("keyed");
    d.send(&h).await;
    assert_eq!(d.json().await, json!({"t":"bye","reason":"auth"}));
    drop(d);
    // With the mac -> approved (from another loopback address: the first one is penalised now).
    let mut d = Dev::connect_from([127, 0, 0, 9], t.port()).await;
    let c = d.json().await;
    let nonce = c["nonce"].as_str().unwrap().to_string();
    let mut h = hello(
        "keyed-uid",
        Some(twinlet_proto::tlp::auth::hello_mac(&k, &nonce, "keyed-uid")),
    );
    h["id"] = json!("keyed");
    d.send(&h).await;
    let w = d.json().await;
    assert_eq!(
        (w["t"].as_str(), w["state"].as_str()),
        (Some("welcome"), Some("approved")),
        "{w}"
    );
    t.daemon.shutdown().await;
}

#[tokio::test]
async fn three_bad_lines_close_with_bye_protocol() {
    let t = start("", |_| {}).await;
    let mut d = online_device(t.port(), "noisy", json!([])).await;
    for _ in 0..3 {
        d.send_raw("{not json").await;
    }
    assert_eq!(d.json().await, json!({"t":"bye","reason":"protocol"}));
    t.daemon.shutdown().await;
}

#[tokio::test]
async fn ping_without_pong_closes_the_link() {
    let t = start("[link]\nheartbeat_s = 1\n", |o| {
        o.pong_timeout = Duration::from_millis(500)
    })
    .await;
    let mut d = online_device(t.port(), "sleepy", json!([])).await;
    assert_eq!(d.json().await, json!({"t":"ping"}));
    assert!(d.closed_or_line().await.is_none());
    let core = t.daemon.core.clone();
    eventually(|| {
        let r = core.store.device_get("sleepy").unwrap().unwrap();
        core.status_of(&r) == twinlet_proto::model::DeviceStatus::Offline
    })
    .await;
    let ev = t
        .cli()
        .await
        .call("event.list", json!({"device_id": "sleepy"}))
        .await
        .unwrap();
    let types: Vec<&str> = ev["events"]
        .as_array()
        .unwrap()
        .iter()
        .map(|e| e["type"].as_str().unwrap())
        .collect();
    assert!(
        types.contains(&"device_online") && types.contains(&"device_offline"),
        "{types:?}"
    );
    t.daemon.shutdown().await;
}

#[tokio::test]
async fn a_second_session_replaces_the_first() {
    let t = start("", |_| {}).await;
    let mut a = online_device(t.port(), "twice", json!([])).await;
    let _b = online_device(t.port(), "twice", json!([])).await;
    assert_eq!(a.json().await, json!({"t":"bye","reason":"replaced"}));
    let l = t.cli().await.call("device.list", json!({})).await.unwrap();
    assert_eq!(l["devices"].as_array().unwrap().len(), 1);
    assert_eq!(l["devices"][0]["status"], "online");
    t.daemon.shutdown().await;
}

fn serial_meta(kind: TransportKind, bridge: Option<Bridge>) -> TransportMeta {
    TransportMeta {
        kind,
        trusted: true,
        transport: Transport::Serial(TransportSerial {
            port: "/dev/ttyFAKE0".into(),
            baud: Some(115_200),
            usb: Some(UsbId {
                vid: "1a86".into(),
                pid: "7523".into(),
                serial: None,
                by_id: Some("usb-1a86_USB_Serial-if00-port0".into()),
            }),
        }),
        bridge,
    }
}

#[tokio::test]
async fn serial_trusted_unknown_uid_is_auto_registered() {
    let t = start("", |_| {}).await;
    let mut end = t.daemon.hub().attach(serial_meta(TransportKind::Serial, None));
    let c: Value = serde_json::from_str(&end.from_host.recv().await.unwrap()).unwrap();
    assert_eq!(c["t"], "challenge");
    // Boot noise before hello is just monitor text.
    end.to_host.send("ets Jul 29 2019 12:21:46".into()).await.unwrap();
    end.to_host
        .send(r#"{"t":"hello","v":1,"uid":"esp32-ffee01","fw":{"name":"blink-report","ver":"0.1.0"},"metrics":[{"k":"temp","kind":"number"}]}"#.into())
        .await
        .unwrap();
    let w: Value = serde_json::from_str(&end.from_host.recv().await.unwrap()).unwrap();
    assert_eq!(w["state"], "approved");
    assert_eq!(w["id"], "esp32-ffee01");
    end.to_host
        .send(r#"{"t":"tel","m":{"temp":20.5}}"#.into())
        .await
        .unwrap();
    end.to_host.send("plain debug print".into()).await.unwrap();
    let cli = t.cli().await;
    let core = t.daemon.core.clone();
    eventually(|| core.store.sample_count().unwrap() == 1).await;
    let show = cli
        .call("device.show", json!({"device_id": "esp32-ffee01"}))
        .await
        .unwrap();
    valid("device.show", &show);
    assert_eq!(show["device"]["transport"]["type"], "serial");
    assert_eq!(show["device"]["transport"]["usb"]["vid"], "1a86");
    assert_eq!(show["device"]["status"], "online");
    eventually(|| core.store.log_list("esp32-ffee01", None, None, None, 10).unwrap().len() == 1).await;
    assert_eq!(
        core.store.log_list("esp32-ffee01", None, None, None, 10).unwrap()[0].msg,
        "plain debug print"
    );
    t.daemon.shutdown().await;
}

#[tokio::test]
async fn serial_sessions_get_one_challenge_and_registered_boards_become_auto_open_targets() {
    let t = start("", |_| {}).await;
    let mut end = t.daemon.hub().attach(serial_meta(TransportKind::Serial, None));
    let c: Value = serde_json::from_str(&end.from_host.recv().await.unwrap()).unwrap();
    assert_eq!(c["t"], "challenge");
    // The port broker repeats the challenge on serial; the hub never does (the board would get doubles).
    assert!(
        tokio::time::timeout(Duration::from_millis(2500), end.from_host.recv())
            .await
            .is_err(),
        "the hub repeated the challenge"
    );
    end.to_host
        .send(
            r#"{"t":"hello","v":1,"uid":"esp32-c6-bench","id":"bench-board","fw":{"name":"cue-light","ver":"0.1.0"}}"#
                .into(),
        )
        .await
        .unwrap();
    let w: Value = serde_json::from_str(&end.from_host.recv().await.unwrap()).unwrap();
    assert_eq!(w["state"], "approved");
    // A simulator is never a target; the serial board is, with its adapter's identity.
    t.cli()
        .await
        .call(
            "sim.create",
            json!({"preset": "climate", "id": "sim-c", "start": false}),
        )
        .await
        .unwrap();
    let targets = twinlet_daemon::serial_auto_targets(&t.daemon.core);
    assert_eq!(targets.len(), 1, "{targets:?}");
    assert_eq!(targets[0].device_id, "bench-board");
    assert_eq!(targets[0].port, "/dev/ttyFAKE0");
    assert_eq!(targets[0].baud, Some(115_200));
    assert_eq!(
        targets[0].usb.as_ref().and_then(|u| u.by_id.as_deref()),
        Some("usb-1a86_USB_Serial-if00-port0")
    );
    t.daemon.shutdown().await;
}

#[tokio::test]
async fn config_toml_turns_auto_open_off_per_device_and_sets_its_line_policy() {
    let t = start(
        "[serial]\nauto_open = true\n\n[serial.devices.bench-board]\nauto_open = false\nlines = \"keep\"\n",
        |_| {},
    )
    .await;
    let mut end = t.daemon.hub().attach(serial_meta(TransportKind::Serial, None));
    let _challenge = end.from_host.recv().await.unwrap();
    end.to_host
        .send(
            r#"{"t":"hello","v":1,"uid":"esp32-c6-bench","id":"bench-board","fw":{"name":"cue-light","ver":"0.1.0"}}"#
                .into(),
        )
        .await
        .unwrap();
    let w: Value = serde_json::from_str(&end.from_host.recv().await.unwrap()).unwrap();
    assert_eq!(w["state"], "approved");
    assert!(t.daemon.core.cfg().serial_auto_open());
    let targets = twinlet_daemon::serial_auto_targets(&t.daemon.core);
    assert_eq!(targets.len(), 1);
    assert!(!targets[0].auto_open);
    assert_eq!(targets[0].lines, Some(twinlet_serial::OpenLines::Keep));
    t.daemon.shutdown().await;
}

#[tokio::test]
async fn bridge_client_yields_a_device_with_bridge() {
    let t = start("", |_| {}).await;
    let bridge = Bridge {
        format: BridgeFormat::Kv,
        columns: None,
        units: Some([("temp".to_string(), "C".to_string())].into_iter().collect()),
        commands: None,
        ignore: None,
    };
    let mut end = t.daemon.hub().attach(serial_meta(TransportKind::Bridge, Some(bridge)));
    let _challenge = end.from_host.recv().await.unwrap();
    end.to_host
        .send(r#"{"t":"hello","v":1,"uid":"usb-1a86-7523","fw":{"name":"serial-bridge","ver":"0"},"metrics":[{"k":"temp","u":"C","kind":"number"}]}"#.into())
        .await
        .unwrap();
    let w: Value = serde_json::from_str(&end.from_host.recv().await.unwrap()).unwrap();
    assert_eq!(w["state"], "approved");
    let show = t
        .cli()
        .await
        .call("device.show", json!({"device_id": "usb-1a86-7523"}))
        .await
        .unwrap();
    valid("device.show", &show);
    assert_eq!(show["device"]["bridge"]["format"], "kv");
    assert_eq!(show["device"]["kind"], "other");
    t.daemon.shutdown().await;
}

#[tokio::test]
async fn ssh_transport_runs_ssh_and_attaches_its_stdio() {
    let t = start("", |_| {}).await;
    let bin = t.dir.path().join("bin");
    std::fs::create_dir_all(&bin).unwrap();
    let ssh = bin.join("ssh");
    std::fs::write(
        &ssh,
        r#"#!/bin/sh
printf '%s\n' "$@" > "$(dirname "$0")/ssh.args"
read challenge
echo '{"t":"hello","v":1,"uid":"pi-garden","fw":{"name":"pi-cpu-temp","ver":"0.1.0"},"metrics":[{"k":"cpu_temp","u":"C"}]}'
read welcome
echo '{"t":"tel","m":{"cpu_temp":48.5}}'
echo 'remote stderr line' >&2
sleep 5
"#,
    )
    .unwrap();
    use std::os::unix::fs::PermissionsExt;
    std::fs::set_permissions(&ssh, std::fs::Permissions::from_mode(0o755)).unwrap();
    let cli = t.cli().await;
    cli.call(
        "device.add",
        json!({"id": "garden-pi", "name": "Garden Pi", "kind": "linux",
               "transport": {"type": "ssh", "target": "pi@garden.local"}}),
    )
    .await
    .unwrap();
    let core = t.daemon.core.clone();
    eventually(|| core.store.sample_count().unwrap() == 1).await;
    let show = cli
        .call("device.show", json!({"device_id": "garden-pi"}))
        .await
        .unwrap();
    assert_eq!(show["device"]["status"], "online");
    assert_eq!(show["device"]["transport"]["type"], "ssh");
    assert_eq!(show["latest"][0]["value"], 48.5);
    let args = std::fs::read_to_string(bin.join("ssh.args")).unwrap();
    assert_eq!(
        args.lines().collect::<Vec<_>>(),
        vec![
            "-T",
            "-o",
            "BatchMode=yes",
            "-o",
            "ServerAliveInterval=15",
            "pi@garden.local",
            "python3 ~/.twinlet/agent.py --stdio"
        ]
    );
    t.daemon.shutdown().await;
}
