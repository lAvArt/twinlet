// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT

//! Simulator supervision: specs in `sims/<id>.json`, one `twinlet sim run` child per running
//! simulator (speaking TLP to the loopback listener like any device), presets, and `sim.inject`
//! (applied by the daemon to the simulator's telemetry, so it needs no side channel to the child).

use std::collections::{BTreeMap, HashMap};
use std::path::PathBuf;
use std::sync::{Arc, Mutex};

use serde_json::json;
use tokio_util::sync::CancellationToken;
use twinlet_proto::api::{Notification, SimChangedNotification};
use twinlet_proto::model::{CommandDecl, Firmware, MetricDecl, MetricKind, Sim, SimSpec, Transport, TransportTcp};
use twinlet_proto::{ApiError, ErrorCode};

use crate::core::Core;
use crate::store::DeviceRec;

#[derive(Default)]
struct Running {
    cancel: CancellationToken,
    pid: Option<i64>,
}

/// Running simulator children.
#[derive(Default)]
pub struct SimState {
    running: Mutex<HashMap<String, Running>>,
}

impl SimState {
    /// Pid of a running simulator.
    pub fn pid(&self, id: &str) -> Option<Option<i64>> {
        self.running.lock().unwrap().get(id).map(|r| r.pid)
    }

    /// Stop every child (daemon shutdown).
    pub fn stop_all(&self) {
        for (_, r) in self.running.lock().unwrap().drain() {
            r.cancel.cancel();
        }
    }
}

/// A ready-made spec.
pub fn preset(name: &str, id: &str, display: Option<&str>) -> Option<SimSpec> {
    let fw = json!({"name": "twinlet-sim", "ver": twinlet_proto::VERSION});
    let v = match name {
        "climate" => json!({
            "id": id, "name": display.unwrap_or("Simulated climate sensor"), "firmware": fw, "interval_ms": 2000,
            "metrics": [
                {"key": "temp", "unit": "C", "kind": "number", "signal": {"kind": "sum", "of": [
                    {"kind": "sine", "min": 19, "max": 25, "period_s": 600}, {"kind": "noise", "mean": 0, "sd": 0.15}], "round": 1}},
                {"key": "hum", "unit": "%", "kind": "number", "signal": {"kind": "walk", "start": 45, "step": 0.4, "min": 30, "max": 70, "round": 0}},
                {"key": "led", "kind": "boolean", "signal": {"kind": "state", "key": "led"}}
            ],
            "state": {"led": false},
            "commands": [{"name": "led", "args": {"on": "bool"}, "set": {"led": "$args.on"}}, {"name": "identify", "delay_ms": 300}],
            "faults": {"latency_ms": 0}, "seed": 7, "time_scale": 1
        }),
        "blink" => json!({
            "id": id, "name": display.unwrap_or("Simulated blink board"), "firmware": fw, "interval_ms": 2000,
            "metrics": [
                {"key": "led", "kind": "boolean", "signal": {"kind": "state", "key": "led"}},
                {"key": "uptime_s", "unit": "s", "kind": "number", "signal": {"kind": "ramp", "from": 0, "to": 86400, "period_s": 86400, "round": 0}}
            ],
            "state": {"led": false},
            "commands": [{"name": "led", "args": {"on": "bool"}, "set": {"led": "$args.on"}}, {"name": "identify", "delay_ms": 300}],
            "seed": 1, "time_scale": 1
        }),
        "door" => json!({
            "id": id, "name": display.unwrap_or("Simulated door sensor"), "firmware": fw, "interval_ms": 2000,
            "metrics": [
                {"key": "door_open", "kind": "boolean", "signal": {"kind": "square", "low": 0, "high": 1, "period_s": 120, "duty": 0.2}},
                {"key": "battery", "unit": "%", "kind": "number", "signal": {"kind": "walk", "start": 92, "step": 0.05, "min": 80, "max": 100, "round": 0}}
            ],
            "seed": 3, "time_scale": 1
        }),
        "power" => json!({
            "id": id, "name": display.unwrap_or("Simulated power meter"), "firmware": fw, "interval_ms": 2000,
            "metrics": [
                {"key": "power_w", "unit": "W", "kind": "number", "signal": {"kind": "sum", "of": [
                    {"kind": "steps", "values": [40, 40, 180, 900, 120], "dwell_s": 30}, {"kind": "noise", "mean": 0, "sd": 4}], "round": 0}},
                {"key": "relay", "kind": "boolean", "signal": {"kind": "state", "key": "relay"}}
            ],
            "state": {"relay": true},
            "commands": [{"name": "relay", "args": {"on": "bool"}, "set": {"relay": "$args.on"}}],
            "seed": 5, "time_scale": 1
        }),
        "motion" => json!({
            "id": id, "name": display.unwrap_or("Simulated motion sensor"), "firmware": fw, "interval_ms": 1000,
            "metrics": [
                {"key": "motion", "kind": "boolean", "signal": {"kind": "square", "low": 0, "high": 1, "period_s": 45, "duty": 0.1}},
                {"key": "lux", "unit": "lx", "kind": "number", "signal": {"kind": "sine", "min": 20, "max": 600, "period_s": 900, "round": 0}}
            ],
            "seed": 9, "time_scale": 1
        }),
        _ => return None,
    };
    serde_json::from_value(v).ok()
}

/// Device record values derived from a spec.
pub fn device_from_spec(spec: &SimSpec, now: i64) -> DeviceRec {
    DeviceRec {
        id: spec.id.clone(),
        name: spec.name.clone(),
        kind: "sim".into(),
        simulated: true,
        uid: Some(spec.uid.clone().unwrap_or_else(|| format!("sim-{}", spec.id))),
        board: None,
        transport: Transport::Tcp(TransportTcp { peer: None }),
        approved: true,
        last_seen: None,
        firmware: Some(spec.firmware.clone().unwrap_or(Firmware {
            name: "twinlet-sim".into(),
            ver: twinlet_proto::VERSION.into(),
            build: None,
            sketch_id: None,
        })),
        sketch_id: None,
        metrics: spec
            .metrics
            .iter()
            .map(|m| MetricDecl {
                key: m.key.clone(),
                unit: m.unit.clone(),
                kind: m.kind.unwrap_or(MetricKind::Number),
                label: None,
            })
            .collect(),
        commands: spec
            .commands
            .iter()
            .flatten()
            .map(|c| CommandDecl {
                name: c.name.clone(),
                label: None,
                args: c.args.clone(),
            })
            .collect(),
        position: None,
        bridge: None,
        interval_ms: spec.interval_ms.unwrap_or(2000).max(100),
        tags: vec![],
        notes: String::new(),
        created_at: now,
    }
}

/// Read one spec file.
pub fn load_spec(core: &Core, id: &str) -> Result<SimSpec, ApiError> {
    let path = core.env.paths.sim_file(id);
    let bytes = std::fs::read(&path).map_err(|_| ApiError::not_found("simulator", id))?;
    serde_json::from_slice(&bytes).map_err(|e| ApiError::internal(format!("{}: {e}", path.display())))
}

/// Write one spec file.
pub fn save_spec(core: &Core, spec: &SimSpec) -> Result<(), ApiError> {
    let bytes = serde_json::to_vec_pretty(spec).map_err(|e| ApiError::internal(e.to_string()))?;
    crate::util::write_atomic(&core.env.paths.sim_file(&spec.id), &bytes, None)
        .map_err(|e| ApiError::internal(e.to_string()))
}

/// Every spec on disk.
pub fn list_specs(core: &Core) -> Vec<SimSpec> {
    let mut v: Vec<SimSpec> = std::fs::read_dir(core.env.paths.sims_dir())
        .into_iter()
        .flatten()
        .flatten()
        .filter(|e| e.path().extension().is_some_and(|x| x == "json"))
        .filter_map(|e| std::fs::read(e.path()).ok())
        .filter_map(|b| serde_json::from_slice(&b).ok())
        .collect();
    v.sort_by(|a: &SimSpec, b: &SimSpec| a.id.cmp(&b.id));
    v
}

/// The contract view.
pub fn view(core: &Core, spec: SimSpec) -> Sim {
    let state = core.sims.pid(&spec.id);
    Sim {
        device_id: spec.id.clone(),
        running: state.is_some(),
        pid: state.flatten(),
        spec,
    }
}

fn announce(core: &Core, id: &str) {
    if let Ok(spec) = load_spec(core, id) {
        core.emit(Notification::SimChanged(SimChangedNotification {
            sim: view(core, spec),
        }));
    }
}

fn sim_exe(core: &Core) -> Option<PathBuf> {
    if let Some(p) = &core.opts.sim_exe {
        return Some(p.clone());
    }
    let exe = std::env::current_exe().ok()?;
    (exe.file_name()? == "twinlet").then_some(exe)
}

/// Start a simulator child. Errors: NOT_FOUND, UNSUPPORTED (no simulator binary).
pub fn start(core: &Arc<Core>, id: &str) -> Result<(), ApiError> {
    load_spec(core, id)?;
    if core.sims.pid(id).is_some() {
        return Ok(());
    }
    let exe = sim_exe(core).ok_or_else(|| {
        ApiError::unsupported("The simulator program is not available in this build (run the twinlet binary).")
    })?;
    let port = core
        .link
        .tcp_port()
        .ok_or_else(|| ApiError::internal("the device listener is not running"))?;
    let mut args: Vec<String> = vec![
        "sim".into(),
        "run".into(),
        core.env.paths.sim_file(id).display().to_string(),
        "--host".into(),
        format!("127.0.0.1:{port}"),
    ];
    // A pairing key is only needed when loopback connections must authenticate.
    if !core.cfg().allow_loopback_unauthenticated() {
        let key = core
            .secrets
            .lock()
            .unwrap()
            .key_b64(id)
            .ok_or_else(|| ApiError::internal("simulator has no pairing key"))?;
        args.push("--key".into());
        args.push(key);
    }
    let mut child = tokio::process::Command::new(&exe)
        .args(&args)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .kill_on_drop(true)
        .spawn()
        .map_err(|e| ApiError::internal(format!("cannot start the simulator: {e}")))?;
    let cancel = core.cancel.child_token();
    core.sims.running.lock().unwrap().insert(
        id.to_string(),
        Running {
            cancel: cancel.clone(),
            pid: child.id().map(|p| p as i64),
        },
    );
    let core2 = core.clone();
    let id2 = id.to_string();
    tokio::spawn(async move {
        tokio::select! {
            _ = child.wait() => {}
            _ = cancel.cancelled() => { let _ = child.start_kill(); let _ = child.wait().await; }
        }
        core2.sims.running.lock().unwrap().remove(&id2);
        announce(&core2, &id2);
    });
    announce(core, id);
    Ok(())
}

/// Stop a simulator child (its device goes offline).
pub fn stop(core: &Core, id: &str) -> Result<(), ApiError> {
    load_spec(core, id)?;
    if let Some(r) = core.sims.running.lock().unwrap().remove(id) {
        r.cancel.cancel();
    }
    core.link.close(id, twinlet_proto::tlp::ByeReason::Shutdown);
    announce(core, id);
    Ok(())
}

/// Validate a spec beyond its schema: id is a slug, metric keys are keys, commands unique.
pub fn check_spec(spec: &SimSpec) -> Result<(), ApiError> {
    if !twinlet_proto::tlp::is_slug_id(&spec.id) {
        return Err(ApiError::invalid_params(format!("\"{}\" is not a valid id", spec.id)));
    }
    let mut seen = std::collections::HashSet::new();
    for m in &spec.metrics {
        if !twinlet_proto::tlp::is_key(&m.key) || !seen.insert(m.key.clone()) {
            return Err(ApiError::invalid_params(format!(
                "metric key \"{}\" is invalid or repeated",
                m.key
            )));
        }
    }
    Ok(())
}

/// `sim.inject`: force values for a while, or simulate a fault.
pub fn inject(
    core: &Arc<Core>,
    id: &str,
    set: Option<BTreeMap<String, twinlet_proto::model::Value>>,
    fault: Option<&str>,
    for_s: f64,
) -> Result<(), ApiError> {
    load_spec(core, id)?;
    let until = core.now() + (for_s.max(0.1) * 1000.0) as i64;
    match fault {
        Some("disconnect") => {
            core.link.close(id, twinlet_proto::tlp::ByeReason::Other);
        }
        Some("freeze") => {
            core.inject.lock().unwrap().insert(
                id.to_string(),
                crate::core::Injection {
                    set: BTreeMap::new(),
                    freeze: true,
                    until,
                },
            );
        }
        Some("garbage") => {
            core.log(
                id,
                twinlet_proto::model::LogEntrySource::Link,
                twinlet_proto::model::LogLevel::Warn,
                "Injected fault: a line that is not valid TLP was received and dropped.",
                None,
            );
        }
        Some(other) => return Err(ApiError::invalid_params(format!("unknown fault {other}"))),
        None => {}
    }
    if let Some(set) = set {
        if set.is_empty() {
            return Ok(());
        }
        let rec = core.device_rec(id)?;
        for k in set.keys() {
            if !rec.metrics.iter().any(|m| &m.key == k) {
                return Err(ApiError::new(ErrorCode::InvalidParams)
                    .with("detail", format!("simulator \"{id}\" has no metric \"{k}\"")));
            }
        }
        core.inject.lock().unwrap().insert(
            id.to_string(),
            crate::core::Injection {
                set: set.clone(),
                freeze: false,
                until,
            },
        );
        // The forced value is visible at once, not only at the next tick.
        core.store_samples(id, core.now(), &set);
    }
    Ok(())
}
