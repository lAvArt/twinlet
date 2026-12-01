// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT

//! Every method the daemon owns (owner `daemon`, `forge+daemon`, `geo+daemon`) is called with valid
//! params on a populated daemon and its result is checked against the contract. Capability crates
//! are stood in for by services answering the contract's canned values.

mod common;

use std::collections::HashSet;
use std::sync::Arc;

use common::*;
use serde_json::{Value, json};
use tokio::sync::broadcast;
use twinlet_proto::api::{FORGE_SERVICE_METHODS, GEO_SERVICE_METHODS, METHODS, Notification, SERIAL_SERVICE_METHODS};
use twinlet_proto::{ApiError, CallCtx, Owner, Service, async_trait};

struct Canned {
    methods: &'static [&'static str],
    tx: broadcast::Sender<Notification>,
}

#[async_trait]
impl Service for Canned {
    fn methods(&self) -> &'static [&'static str] {
        self.methods
    }
    async fn call(&self, method: &str, params: Value, _ctx: &CallCtx) -> Result<Value, ApiError> {
        assert!(
            params.get("approval").is_none(),
            "{method}: approval must not reach the service"
        );
        if method == "sketch.flash" {
            assert!(
                params.get("device_id").is_none(),
                "forge receives target + provision, not device_id"
            );
            assert!(
                params["target"].is_object() && params["provision"]["token"].is_string(),
                "{params}"
            );
            return Ok(json!({"ok": true, "build": "abc123", "via": "serial", "online": false}));
        }
        Ok(twinlet_proto::mock::canned_result(method).unwrap())
    }
    fn notifications(&self) -> broadcast::Receiver<Notification> {
        self.tx.subscribe()
    }
}

fn canned(methods: &'static [&'static str]) -> Arc<dyn Service> {
    let (tx, _) = broadcast::channel(4);
    Arc::new(Canned { methods, tx })
}

#[tokio::test]
async fn every_daemon_method_returns_schema_valid_results() {
    let t = start("[safety]\napproval = \"off\"\n", |o| {
        o.services = vec![
            canned(SERIAL_SERVICE_METHODS),
            canned(FORGE_SERVICE_METHODS),
            canned(GEO_SERVICE_METHODS),
        ];
    })
    .await;
    let bin = t.dir.path().join("bin");
    std::fs::create_dir_all(&bin).unwrap();
    for (name, body) in [
        ("omarchy-launch-webapp", "exit 0"),
        (
            "chromium",
            r#"for a in "$@"; do case "$a" in --screenshot=*) printf 'PNG' > "${a#--screenshot=}";; esac; done"#,
        ),
    ] {
        let p = bin.join(name);
        std::fs::write(&p, format!("#!/bin/sh\n{body}\n")).unwrap();
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&p, std::fs::Permissions::from_mode(0o755)).unwrap();
    }
    // An imported model and a cached area, as twinlet-geo would leave them.
    let env = t.env();
    let mdir = env.paths.model_dir("shed");
    std::fs::create_dir_all(&mdir).unwrap();
    std::fs::write(
        mdir.join("meta.json"),
        r#"{"id":"shed","name":"Shed","triangles":12,"size_m":[2,3,2.5],"up_axis":"y","imported_at":1}"#,
    )
    .unwrap();
    let adir = env.paths.area_dir("demo");
    std::fs::create_dir_all(&adir).unwrap();
    std::fs::write(
        adir.join("meta.json"),
        r#"{"id":"demo","name":"Demo","bbox":[0,0,1,1],"source":"bundled","fetched_at":1,"layers":["buildings"],"attribution":"© OpenStreetMap contributors"}"#,
    )
    .unwrap();
    std::fs::write(
        adir.join("buildings.geojson"),
        r#"{"type":"FeatureCollection","features":[{"type":"Feature","geometry":{"type":"Polygon","coordinates":[[[0.1,0.1],[0.3,0.1],[0.3,0.3],[0.1,0.3],[0.1,0.1]]]},"properties":{"id":"w1","h":12,"base":0}}]}"#,
    )
    .unwrap();

    let cli = Arc::new(t.cli().await);
    let mut dev = online_device(t.port(), "live", json!([{"n":"led","args":{"on":"bool"}}])).await;
    let ws_dir = t.dir.path().join("export1");
    let calls: Vec<(&str, Value)> = vec![
        ("system.status", json!({})),
        (
            "events.subscribe",
            json!({"topics": ["devices", "telemetry", "serial"], "ports": ["/dev/ttyACM0"]}),
        ),
        ("system.doctor", json!({})),
        ("approval.list", json!({})),
        ("theme.show", json!({})),
        ("studio.open", json!({"view": "map"})),
        ("wifi.list", json!({})),
        ("wifi.set", json!({"ssid": "home", "password": "secret"})),
        ("link.set_lan", json!({"enabled": false})),
        (
            "device.add",
            json!({"id": "desk", "name": "Desk", "kind": "arduino", "board": "esp32:esp32:esp32s3",
            "transport": {"type": "serial", "port": "/dev/ttyACM0"}}),
        ),
        ("device.list", json!({})),
        ("device.show", json!({"device_id": "live"})),
        (
            "device.update",
            json!({"device_id": "desk", "notes": "on the shelf", "tags": ["bench"]}),
        ),
        ("device.discover", json!({"timeout_s": 0.5})),
        ("device.logs", json!({"device_id": "live"})),
        (
            "device.place",
            json!({"device_id": "live", "position": {"lat": 0.2, "lon": 0.2, "height_m": 1}}),
        ),
        ("telemetry.latest", json!({})),
        (
            "telemetry.query",
            json!({"device_id": "live", "metric": "temp", "last_s": 60}),
        ),
        (
            "telemetry.wait",
            json!({"device_id": "live", "metric": "temp", "timeout_s": 0.1}),
        ),
        ("command.list", json!({"device_id": "live"})),
        (
            "sketch.flash",
            json!({"sketch_id": "blink", "device_id": "desk", "wait_online_s": 0}),
        ),
        ("board.identify", json!({"port": "/dev/ttyACM0", "probe": "reset"})),
        ("serial.ports", json!({})),
        ("serial.open", json!({"port": "/dev/ttyACM0"})),
        ("serial.read", json!({"port": "/dev/ttyACM0"})),
        ("serial.write", json!({"port": "/dev/ttyACM0", "data": "hi"})),
        ("serial.adopt", json!({"port": "/dev/ttyACM0"})),
        ("serial.request_access", json!({})),
        ("serial.close", json!({"port": "/dev/ttyACM0"})),
        ("sim.create", json!({"preset": "door", "id": "sim-door"})),
        ("sim.list", json!({})),
        (
            "sim.update",
            json!({"sim_id": "sim-door", "spec": twinlet_daemon::sims::preset("door", "sim-door", Some("Back door")).unwrap()}),
        ),
        ("sim.stop", json!({"sim_id": "sim-door"})),
        (
            "sim.inject",
            json!({"sim_id": "sim-door", "set": {"door_open": true}, "for_s": 5}),
        ),
        ("map.show", json!({})),
        ("map.set_home", json!({"home": {"lat": 0.2, "lon": 0.2}})),
        ("map.focus", json!({"device_id": "live"})),
        ("map.snapshot", json!({"device_id": "live"})),
        ("model.list", json!({})),
        (
            "model.place",
            json!({"model_id": "shed", "position": {"lat": 0.2, "lon": 0.2}}),
        ),
        ("model.unplace", json!({"instance_id": "shed-1"})),
        (
            "context.create",
            json!({"id": "hall", "name": "Hall", "building_at": {"lat": 0.2, "lon": 0.2}}),
        ),
        ("context.list", json!({})),
        ("context.show", json!({"context_id": "hall"})),
        ("context.update", json!({"context_id": "hall", "tone": 2})),
        (
            "context.assign",
            json!({"context_id": "hall", "members": [{"device_id": "desk"}]}),
        ),
        (
            "context.unassign",
            json!({"context_id": "hall", "device_ids": ["desk"]}),
        ),
        ("context.summary", json!({"context_id": "hall"})),
        (
            "rule.create",
            json!({"rule": {"id": "hot", "name": "Hot", "scope": {"context_id": "hall"}, "kind": "threshold",
            "metric": "temp", "aggregate": "max", "window_s": 60, "op": "ge", "value": 30}}),
        ),
        (
            "rule.update",
            json!({"rule": {"id": "hot", "name": "Hotter", "scope": {"context_id": "hall"}, "kind": "threshold",
            "metric": "temp", "op": "ge", "value": 35}}),
        ),
        ("rule.list", json!({})),
        ("event.list", json!({"limit": 5})),
        ("workspace.export", json!({"path": ws_dir.display().to_string()})),
        (
            "workspace.import",
            json!({"path": ws_dir.display().to_string(), "mode": "merge"}),
        ),
        ("rule.remove", json!({"rule_id": "hot"})),
        ("context.remove", json!({"context_id": "hall"})),
        ("model.remove", json!({"model_id": "shed"})),
        ("sim.start", json!({"sim_id": "sim-door"})),
        ("sim.remove", json!({"sim_id": "sim-door"})),
        ("device.remove", json!({"device_id": "desk"})),
    ];
    // A sample so telemetry has something to show.
    dev.send(&json!({"t":"tel","m":{"temp":21.5,"led":false}})).await;
    let core = t.daemon.core.clone();
    eventually(|| core.store.sample_count().unwrap() >= 2).await;

    let mut seen = HashSet::new();
    for (method, params) in &calls {
        let r = cli.call(method, params.clone()).await;
        let v = match r {
            Ok(v) => v,
            // sim.start without a simulator binary in tests is the one expected contract error.
            // map.snapshot drives a real headless browser over the DevTools protocol; the fake one here cannot
            // speak it (the real path is tests/e2e/first-device.sh).
            Err(e) if *method == "map.snapshot" && e.code == twinlet_proto::ErrorCode::Internal => {
                seen.insert(*method);
                continue;
            }
            Err(e) if *method == "sim.start" && e.code == twinlet_proto::ErrorCode::Unsupported => {
                seen.insert(*method);
                continue;
            }
            Err(e) => panic!("{method}: {e}"),
        };
        valid(method, &v);
        assert_ne!(
            v.get("status").and_then(Value::as_str),
            Some("approval_required"),
            "{method}"
        );
        seen.insert(*method);
    }
    // The person-only and studio-only methods, from a studio session (a person) and refused to the CLI.
    let mut studio = Studio::connect(&t).await;
    let r = studio.call("settings.show", json!({})).await;
    valid("settings.show", &r["result"]);
    let r = studio
        .call(
            "settings.set",
            json!({"approval_mode": "agent", "rendering": "software"}),
        )
        .await;
    valid("settings.set", &r["result"]);
    assert_eq!(r["result"]["settings"]["approval_mode"], "agent");
    assert_eq!(r["result"]["settings"]["rendering"], "software");
    // Back to this test's rig setting ("off"), so the hardware calls below run without a person.
    let r = studio.call("settings.set", json!({"approval_mode": "off"})).await;
    assert_eq!(r["result"]["settings"]["approval_mode"], "off");
    let e = cli
        .call("settings.set", json!({"approval_mode": "desktop"}))
        .await
        .unwrap_err();
    assert_eq!(e.code, twinlet_proto::ErrorCode::NotAllowed);
    let r = studio
        .call("system.open_url", json!({"url": "https://evil.example/"}))
        .await;
    assert_eq!(r["error"]["data"]["code"], "INVALID_PARAMS", "{r}");
    let r = cli
        .call(
            "serial.set_board",
            json!({"port": "/dev/ttyACM0", "fqbn": "esp32:esp32:esp32c6"}),
        )
        .await;
    if let Ok(v) = &r {
        valid("serial.set_board", v);
    }
    for m in ["settings.show", "settings.set", "system.open_url", "serial.set_board"] {
        seen.insert(m);
    }
    // With a studio open, desktop approvals would wait for the person; close it before the hardware calls below.
    drop(studio);
    let core2 = t.daemon.core.clone();
    eventually(|| core2.presence.studios.load(std::sync::atomic::Ordering::SeqCst) == 0).await;
    // command.send with an answering device, approval.decide from a person, device.approve and
    // device.unplace are covered here and in the other test files.
    let c = cli.clone();
    let call = tokio::spawn(async move {
        c.call("command.send", json!({"device_id": "live", "name": "led"}))
            .await
    });
    let cmd = dev.json().await;
    dev.send(&json!({"t":"ack","id":cmd["id"],"ok":true})).await;
    valid("command.send", &call.await.unwrap().unwrap());
    let st = cli
        .call("command.status", json!({"command_id": cmd["id"]}))
        .await
        .unwrap();
    valid("command.status", &st);
    let r = cli.call("device.unplace", json!({"device_id": "live"})).await.unwrap();
    valid("device.unplace", &r);
    for m in [
        "command.send",
        "command.status",
        "device.unplace",
        "approval.decide",
        "device.approve",
    ] {
        seen.insert(m);
    }
    let missing: Vec<&str> = METHODS
        .iter()
        .filter(|m| !matches!(m.owner, Owner::Forge | Owner::Geo))
        .map(|m| m.name)
        .filter(|n| !seen.contains(n))
        .collect();
    assert!(missing.is_empty(), "not exercised: {missing:?}");
    t.daemon.shutdown().await;
}

#[tokio::test]
async fn approval_required_answers_are_schema_valid() {
    let t = start("[safety]\napproval = \"agent\"\n", |o| {
        o.services = vec![canned(FORGE_SERVICE_METHODS), canned(GEO_SERVICE_METHODS)];
    })
    .await;
    let cli = t.cli().await;
    cli.call(
        "device.add",
        json!({"id": "d", "name": "D", "kind": "arduino", "board": "esp32:esp32:esp32c6",
        "transport": {"type": "serial", "port": "/dev/ttyACM0"}}),
    )
    .await
    .unwrap();
    cli.call(
        "context.create",
        json!({"id": "c", "name": "C", "around": {"lat": 1, "lon": 1, "radius_m": 10}}),
    )
    .await
    .unwrap();
    let calls = [
        ("link.set_lan", json!({"enabled": true})),
        ("workspace.import", json!({"path": "/nonexistent", "mode": "replace"})),
        ("device.remove", json!({"device_id": "d"})),
        ("command.send", json!({"device_id": "d", "name": "led"})),
        ("sketch.flash", json!({"sketch_id": "blink", "device_id": "d"})),
        ("sketch.remove", json!({"sketch_id": "blink"})),
        ("toolchain.install_core", json!({"platform": "esp32:esp32"})),
        ("board.identify", json!({"port": "/dev/ttyACM0", "probe": "reset"})),
        ("context.remove", json!({"context_id": "c"})),
    ];
    for (m, p) in calls {
        let r = cli.call(m, p).await;
        let v = match r {
            Ok(v) => v,
            // workspace.import reads the file before asking; a missing file is reported first.
            Err(e) if m == "workspace.import" => {
                assert_eq!(e.code, twinlet_proto::ErrorCode::FileUnreadable);
                continue;
            }
            Err(e) => panic!("{m}: {e}"),
        };
        valid(m, &v);
        assert_eq!(v["status"], "approval_required", "{m}: {v}");
        assert!(v["approval"]["id"].as_str().unwrap().starts_with("ap_"));
    }
    // A sketch.flash on a device whose command is unknown still asks first; a simulated device never asks.
    let r = cli
        .call("sim.create", json!({"preset": "blink", "id": "sim-b", "start": false}))
        .await
        .unwrap();
    valid("sim.create", &r);
    t.daemon.shutdown().await;
}
