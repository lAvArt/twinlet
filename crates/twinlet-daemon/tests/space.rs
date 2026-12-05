// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT

//! Contexts on a fixed sample set, rule thresholds with hold_s, stale rules, events, and retention
//! thinning with an injected clock.

mod common;

use std::collections::BTreeMap;

use common::*;
use serde_json::{Value, json};
use twinlet_daemon::Clock;
use twinlet_proto::model::Value as V;

const T0: i64 = 1_796_140_800_000;

fn square(w: f64, s: f64, e: f64, n: f64) -> Value {
    json!({"type": "Polygon", "coordinates": [[[w, s], [e, s], [e, n], [w, n], [w, s]]]})
}

async fn put(t: &T, id: &str, ts: i64, vals: &[(&str, V)]) {
    let m: BTreeMap<String, V> = vals.iter().map(|(k, v)| (k.to_string(), v.clone())).collect();
    t.daemon.core.store_samples(id, ts, &m);
}

fn metric<'a>(sum: &'a Value, k: &str) -> &'a Value {
    sum["metrics"]
        .as_array()
        .unwrap()
        .iter()
        .find(|m| m["metric"] == k)
        .unwrap()
}

#[tokio::test]
async fn context_membership_and_summary() {
    let t = start_clock("", Some(T0), |_| {}).await;
    let cli = t.cli().await;
    for id in ["a", "b", "c", "far"] {
        cli.call(
            "device.add",
            json!({"id": id, "name": id.to_uppercase(), "kind": "other"}),
        )
        .await
        .unwrap();
    }
    // a, b inside the footprint at room height; "high" above the prism; c assigned explicitly (temp only).
    for (id, lon, lat, h) in [("a", 0.2, 0.2, 4.0), ("b", 0.8, 0.8, 5.0), ("far", 2.0, 2.0, 4.0)] {
        let r = cli
            .call(
                "device.place",
                json!({"device_id": id, "position": {"lat": lat, "lon": lon, "height_m": h}}),
            )
            .await
            .unwrap();
        valid("device.place", &r);
    }
    let r = cli
        .call(
            "context.create",
            json!({"id": "room", "name": "Room", "footprint": square(0.0, 0.0, 1.0, 1.0), "base_m": 3.2, "height_m": 3,
                   "members": [{"device_id": "c", "metrics": ["temp"]}]}),
        )
        .await
        .unwrap();
    valid("context.create", &r);
    assert_eq!(r["included"], json!(["a", "b"]));
    let show = cli.call("context.show", json!({"context_id": "room"})).await.unwrap();
    valid("context.show", &show);
    let via: Vec<(String, String)> = show["devices"]
        .as_array()
        .unwrap()
        .iter()
        .map(|d| {
            (
                d["device_id"].as_str().unwrap().into(),
                d["via"].as_str().unwrap().into(),
            )
        })
        .collect();
    assert_eq!(
        via,
        vec![
            ("c".into(), "assigned".into()),
            ("a".into(), "inside".into()),
            ("b".into(), "inside".into())
        ]
    );
    // Moving a above the prism takes it out.
    let r = cli
        .call(
            "device.place",
            json!({"device_id": "a", "position": {"lat": 0.2, "lon": 0.2, "height_m": 6.2}}),
        )
        .await
        .unwrap();
    assert_eq!(r["contexts"], json!([]));
    cli.call(
        "device.place",
        json!({"device_id": "a", "position": {"lat": 0.2, "lon": 0.2, "height_m": 4.0}}),
    )
    .await
    .unwrap();

    // Fixed samples inside the 300 s window (and one older one outside it).
    put(&t, "a", T0 - 400_000, &[("temp", V::Number(99.0))]).await;
    put(
        &t,
        "a",
        T0 - 100_000,
        &[
            ("temp", V::Number(20.0)),
            ("door", V::Bool(true)),
            ("mode", V::String("eco".into())),
        ],
    )
    .await;
    put(
        &t,
        "b",
        T0 - 50_000,
        &[("temp", V::Number(22.0)), ("door", V::Bool(false))],
    )
    .await;
    put(
        &t,
        "c",
        T0 - 10_000,
        &[("temp", V::Number(24.0)), ("hum", V::Number(50.0))],
    )
    .await; // hum excluded (temp only)
    put(&t, "far", T0 - 10_000, &[("temp", V::Number(80.0))]).await;
    let s = cli
        .call("context.summary", json!({"context_id": "room"}))
        .await
        .unwrap();
    valid("context.summary", &s);
    assert_eq!(s["devices"], json!({"total": 3, "online": 0}));
    let temp = metric(&s, "temp");
    assert_eq!(temp["avg"], 22.0);
    assert_eq!(temp["min"], 20.0);
    assert_eq!(temp["max"], 24.0);
    assert_eq!(temp["last"], 24.0);
    assert_eq!(temp["devices"], 3);
    assert_eq!(temp["newest_ts"], T0 - 10_000);
    let door = metric(&s, "door");
    assert_eq!(door["avg"], 0.5, "booleans aggregate as 0/1");
    let mode = metric(&s, "mode");
    assert_eq!(mode["last"], "eco");
    assert!(mode["avg"].is_null(), "strings report last only");
    assert!(s["metrics"].as_array().unwrap().iter().all(|m| m["metric"] != "hum"));
    // Context-scoped telemetry.
    let q = cli
        .call(
            "telemetry.query",
            json!({"context_id": "room", "metric": "temp", "last_s": 300}),
        )
        .await
        .unwrap();
    valid("telemetry.query", &q);
    assert_eq!(q["points"].as_array().unwrap().len(), 3);
    let q = cli
        .call("telemetry.query", json!({"context_id": "room", "metric": "temp", "from": T0 - 300_000, "to": T0, "bucket_s": 300, "aggregate": "max"}))
        .await
        .unwrap();
    assert_eq!(q["points"][0]["value"], 24.0);
    assert_eq!(q["points"][0]["n"], 3);
    let l = cli.call("device.list", json!({"context_id": "room"})).await.unwrap();
    assert_eq!(l["devices"].as_array().unwrap().len(), 3);
    // A circle and an update that clears the height.
    let r = cli
        .call(
            "context.create",
            json!({"name": "Garden", "around": {"lat": 0.5, "lon": 0.5, "radius_m": 2000}}),
        )
        .await
        .unwrap();
    assert_eq!(r["context"]["id"], "garden");
    assert_eq!(
        r["context"]["footprint"]["coordinates"][0].as_array().unwrap().len(),
        17
    );
    let u = cli
        .call("context.update", json!({"context_id": "room", "height_m": null}))
        .await
        .unwrap();
    valid("context.update", &u);
    assert!(u["context"]["height_m"].is_null());
    let u = cli
        .call("context.unassign", json!({"context_id": "room", "device_ids": ["c"]}))
        .await
        .unwrap();
    assert_eq!(u["context"]["members"], json!([]));
    t.daemon.shutdown().await;
}

async fn rule_state(t: &T, id: &str) -> String {
    twinlet_daemon::rules::evaluate_now(&t.daemon.core).await;
    let r = t.daemon.core.store.rule_get(id).unwrap().unwrap();
    serde_json::to_value(r.state.unwrap())
        .unwrap()
        .as_str()
        .unwrap()
        .to_string()
}

#[tokio::test]
async fn threshold_rule_with_hold_and_events() {
    let t = start_clock("", Some(T0), |_| {}).await;
    let cli = t.cli().await;
    cli.call(
        "device.add",
        json!({"id": "s", "name": "Studio sensor", "kind": "other"}),
    )
    .await
    .unwrap();
    cli.call(
        "context.create",
        json!({"id": "studio", "name": "Studio", "footprint": square(0.0, 0.0, 1.0, 1.0),
        "members": [{"device_id": "s"}]}),
    )
    .await
    .unwrap();
    let rule = json!({"id": "too-warm", "name": "Studio too warm", "scope": {"context_id": "studio"}, "kind": "threshold",
        "metric": "temp", "aggregate": "avg", "window_s": 300, "op": "gt", "value": 28, "hold_s": 60,
        "actions": [{"type": "notify", "message": "The studio is above 28 C"}]});
    let r = cli.call("rule.create", json!({"rule": rule})).await.unwrap();
    valid("rule.create", &r);
    assert_eq!(r["rule"]["state"], "unknown");
    // Cool: unknown -> ok at once.
    put(&t, "s", T0, &[("temp", V::Number(21.0))]).await;
    assert_eq!(rule_state(&t, "too-warm").await, "ok");
    // Hot: the average rises above 28, but the rule waits hold_s before triggering.
    let c = t.clock();
    c.advance(301_000);
    put(&t, "s", c.now_ms(), &[("temp", V::Number(30.0))]).await;
    assert_eq!(rule_state(&t, "too-warm").await, "ok");
    c.advance(30_000);
    assert_eq!(rule_state(&t, "too-warm").await, "ok");
    c.advance(31_000);
    put(&t, "s", c.now_ms(), &[("temp", V::Number(31.0))]).await;
    assert_eq!(rule_state(&t, "too-warm").await, "triggered");
    let st = cli.call("system.status", json!({})).await.unwrap();
    assert_eq!(st["counts"]["rules_triggered"], 1);
    assert!(
        st["attention"]
            .as_array()
            .unwrap()
            .iter()
            .any(|a| a.as_str().unwrap().contains("Studio too warm"))
    );
    // Cooling down clears only after hold_s too (built-in hysteresis in time).
    c.advance(301_000);
    put(&t, "s", c.now_ms(), &[("temp", V::Number(20.0))]).await;
    assert_eq!(rule_state(&t, "too-warm").await, "triggered");
    c.advance(61_000);
    put(&t, "s", c.now_ms(), &[("temp", V::Number(20.0))]).await;
    assert_eq!(rule_state(&t, "too-warm").await, "ok");
    let ev = cli
        .call("event.list", json!({"types": ["rule_triggered", "rule_cleared"]}))
        .await
        .unwrap();
    valid("event.list", &ev);
    let evs = ev["events"].as_array().unwrap();
    assert_eq!(evs.len(), 2);
    assert_eq!(evs[0]["type"], "rule_cleared");
    assert_eq!(evs[1]["type"], "rule_triggered");
    assert_eq!(evs[1]["message"], "The studio is above 28 C");
    assert_eq!(evs[1]["context_id"], "studio");
    let sum = cli
        .call("context.summary", json!({"context_id": "studio"}))
        .await
        .unwrap();
    assert_eq!(sum["rules"][0]["state"], "ok");
    let list = cli.call("rule.list", json!({"state": "ok"})).await.unwrap();
    valid("rule.list", &list);
    assert_eq!(list["rules"].as_array().unwrap().len(), 1);
    t.daemon.shutdown().await;
}

#[tokio::test]
async fn stale_rule() {
    let t = start_clock("", Some(T0), |_| {}).await;
    let cli = t.cli().await;
    cli.call("device.add", json!({"id": "pi", "name": "Garden Pi", "kind": "linux"}))
        .await
        .unwrap();
    cli.call(
        "rule.create",
        json!({"rule": {"id": "pi-quiet", "name": "Pi quiet", "scope": {"device_id": "pi"},
        "kind": "stale", "metric": "cpu_temp", "window_s": 60}}),
    )
    .await
    .unwrap();
    put(&t, "pi", T0, &[("cpu_temp", V::Number(45.0))]).await;
    assert_eq!(rule_state(&t, "pi-quiet").await, "ok");
    t.clock().advance(59_000);
    assert_eq!(rule_state(&t, "pi-quiet").await, "ok");
    t.clock().advance(2_000);
    assert_eq!(rule_state(&t, "pi-quiet").await, "triggered");
    put(&t, "pi", t.clock().now_ms(), &[("cpu_temp", V::Number(46.0))]).await;
    assert_eq!(rule_state(&t, "pi-quiet").await, "ok");
    let ev = cli.call("event.list", json!({"device_id": "pi"})).await.unwrap();
    let types: Vec<&str> = ev["events"]
        .as_array()
        .unwrap()
        .iter()
        .map(|e| e["type"].as_str().unwrap())
        .collect();
    assert_eq!(types, vec!["rule_cleared", "rule_triggered"]);
    t.daemon.shutdown().await;
}

#[tokio::test]
async fn rule_command_on_a_real_device_needs_approval() {
    let t = start("[safety]\napproval = \"agent\"\n", |_| {}).await;
    let cli = t.cli().await;
    cli.call("device.add", json!({"id": "fan", "name": "Fan", "kind": "arduino"}))
        .await
        .unwrap();
    let rule = json!({"id": "cool", "name": "Cool down", "scope": {"device_id": "fan"}, "kind": "threshold",
        "metric": "temp", "op": "gt", "value": 30, "actions": [{"type": "command", "device_id": "fan", "name": "on"}]});
    let r = cli.call("rule.create", json!({"rule": rule})).await.unwrap();
    valid("rule.create", &r);
    assert_eq!(r["status"], "approval_required");
    let r2 = cli
        .call("rule.create", json!({"rule": rule, "approval": r["approval"]["id"]}))
        .await
        .unwrap();
    assert_eq!(r2["rule"]["id"], "cool");
    // The same rule without a command needs nothing.
    let plain = json!({"id": "warm", "name": "Warm", "scope": {"device_id": "fan"}, "kind": "threshold", "metric": "temp", "op": "gt", "value": 25});
    assert_eq!(
        cli.call("rule.create", json!({"rule": plain})).await.unwrap()["rule"]["id"],
        "warm"
    );
    t.daemon.shutdown().await;
}

#[tokio::test]
async fn imported_rules_that_command_a_real_device_need_approval_too() {
    // workspace.import in merge mode must not be a way around rule.create's approval.
    let t = start("[safety]\napproval = \"agent\"\n", |_| {}).await;
    let cli = t.cli().await;
    cli.call("device.add", json!({"id": "fan", "name": "Fan", "kind": "arduino"}))
        .await
        .unwrap();
    let dir = tempfile::tempdir().unwrap();
    let ws_dir = dir.path().join("ws");
    cli.call("workspace.export", json!({"path": ws_dir.display().to_string()}))
        .await
        .unwrap();
    let file = ws_dir.join("workspace.json");
    let mut ws: Value = serde_json::from_slice(&std::fs::read(&file).unwrap()).unwrap();
    // A device the workspace calls "simulated" without a simulator for it is still real.
    let mut pump = ws["devices"][0].clone();
    pump["id"] = json!("pump");
    pump["name"] = json!("Pump");
    pump["simulated"] = json!(true);
    pump.as_object_mut().unwrap().remove("uid");
    ws["devices"].as_array_mut().unwrap().push(pump);
    ws["rules"] = json!([
        {"id": "cool", "name": "Cool down", "scope": {"device_id": "fan"}, "kind": "threshold",
         "metric": "temp", "op": "gt", "value": 30, "actions": [{"type": "command", "device_id": "fan", "name": "on"}]},
        {"id": "drain", "name": "Drain", "scope": {"device_id": "pump"}, "kind": "threshold",
         "metric": "temp", "op": "gt", "value": 30, "actions": [{"type": "command", "device_id": "pump", "name": "on"}]}
    ]);
    std::fs::write(&file, serde_json::to_vec(&ws).unwrap()).unwrap();
    let args = json!({"path": ws_dir.display().to_string(), "mode": "merge"});
    let r = cli.call("workspace.import", args.clone()).await.unwrap();
    valid("workspace.import", &r);
    assert_eq!(r["status"], "approval_required", "{r}");
    let summary = r["approval"]["summary"].as_str().unwrap();
    assert!(summary.contains("Fan") && summary.contains("Pump"), "{summary}");
    let rules = cli.call("rule.list", json!({})).await.unwrap();
    assert_eq!(rules["rules"], json!([]), "nothing is stored before the approval");
    let mut with_id = args.clone();
    with_id["approval"] = r["approval"]["id"].clone();
    let done = cli.call("workspace.import", with_id).await.unwrap();
    assert_eq!(done["added"]["rules"], 2, "{done}");
    let pump = cli.call("device.show", json!({"device_id": "pump"})).await.unwrap();
    assert_eq!(pump["device"]["simulated"], false, "{pump}");
    t.daemon.shutdown().await;
}

#[tokio::test]
async fn retention_and_thinning_with_injected_clock() {
    let day = 86_400_000;
    let t = start_clock("[storage]\nretention_days = 30\n", Some(T0), |_| {}).await;
    let cli = t.cli().await;
    cli.call("device.add", json!({"id": "m", "name": "Meter", "kind": "other"}))
        .await
        .unwrap();
    // 31 days old (pruned), 2 days old at one sample per 5 s (thinned to one per minute), today (kept).
    put(&t, "m", T0 - 31 * day, &[("w", V::Number(1.0))]).await;
    let old = T0 - 2 * day;
    for i in 0..36 {
        put(&t, "m", old + i * 5_000, &[("w", V::Number(i as f64))]).await; // 3 minutes
    }
    for i in 0..12 {
        put(&t, "m", T0 - 60_000 + i * 5_000, &[("w", V::Number(i as f64))]).await;
    }
    assert_eq!(t.daemon.core.store.sample_count().unwrap(), 1 + 36 + 12);
    let (pruned, thinned) = twinlet_daemon::maintain(&t.daemon.core);
    assert_eq!(pruned, 1);
    assert_eq!(thinned, 33);
    assert_eq!(t.daemon.core.store.sample_count().unwrap(), 3 + 12);
    // The survivor of each minute is the last one of it.
    let q = cli
        .call(
            "telemetry.query",
            json!({"device_id": "m", "metric": "w", "from": old, "to": old + 180_000}),
        )
        .await
        .unwrap();
    let vals: Vec<f64> = q["points"]
        .as_array()
        .unwrap()
        .iter()
        .map(|p| p["value"].as_f64().unwrap())
        .collect();
    assert_eq!(vals, vec![11.0, 23.0, 35.0]);
    t.daemon.shutdown().await;
}

#[tokio::test]
async fn telemetry_wait_and_sim_inject() {
    let t = start_clock("", Some(T0), |_| {}).await;
    let cli = std::sync::Arc::new(t.cli().await);
    // No simulator binary in tests: the sim exists with its device but does not run.
    let r = cli
        .call("sim.create", json!({"preset": "climate", "id": "sim-climate"}))
        .await
        .unwrap();
    valid("sim.create", &r);
    assert_eq!(r["sim"]["running"], false);
    assert_eq!(r["device"]["simulated"], true);
    let c = cli.clone();
    let wait = tokio::spawn(async move {
        c.call(
            "telemetry.wait",
            json!({"device_id": "sim-climate", "metric": "temp", "op": "gt", "value": 40, "timeout_s": 5}),
        )
        .await
        .unwrap()
    });
    tokio::time::sleep(std::time::Duration::from_millis(200)).await;
    let r = cli
        .call(
            "sim.inject",
            json!({"sim_id": "sim-climate", "set": {"temp": 45}, "for_s": 10}),
        )
        .await
        .unwrap();
    valid("sim.inject", &r);
    let w = wait.await.unwrap();
    valid("telemetry.wait", &w);
    assert_eq!(w["matched"], true);
    assert_eq!(w["sample"]["value"], 45.0);
    // While injected, the simulator's own values for that key are replaced.
    let m: BTreeMap<String, V> = [("temp".to_string(), V::Number(21.0))].into_iter().collect();
    t.daemon.core.ingest_tel("sim-climate", None, &m);
    let l = cli
        .call(
            "telemetry.latest",
            json!({"device_ids": ["sim-climate"], "metrics": ["temp"]}),
        )
        .await
        .unwrap();
    valid("telemetry.latest", &l);
    assert_eq!(l["samples"][0]["value"], 45.0);
    let none = cli
        .call(
            "telemetry.wait",
            json!({"device_id": "sim-climate", "metric": "hum", "timeout_s": 0.2}),
        )
        .await
        .unwrap();
    assert_eq!(none["matched"], false);
    t.daemon.shutdown().await;
}
