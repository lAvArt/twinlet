// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT

//! Loading, validating and preparing a `SimSpec`, and the ready-made presets.

use std::collections::{BTreeMap, BTreeSet};
use std::path::Path;

use twinlet_proto::ApiError;
use twinlet_proto::model::{ArgType, MetricKind, SimSpec, Value};
use twinlet_proto::tlp::{self, HelloCmd, HelloMetric};

use crate::signal::{self, Generator};

/// Names accepted by `sim.create {preset}` and `twinlet sim run --preset`.
pub const PRESETS: &[&str] = &["blink", "climate", "door", "power", "motion"];

/// The JSON text of a preset.
pub fn preset_json(name: &str) -> Option<&'static str> {
    Some(match name {
        "blink" => include_str!("../presets/blink.json"),
        "climate" => include_str!("../presets/climate.json"),
        "door" => include_str!("../presets/door.json"),
        "power" => include_str!("../presets/power.json"),
        "motion" => include_str!("../presets/motion.json"),
        _ => return None,
    })
}

/// A preset as a typed spec. `None` for an unknown name.
pub fn preset(name: &str) -> Option<SimSpec> {
    preset_json(name).map(|s| serde_json::from_str(s).expect("presets are valid SimSpecs (tested)"))
}

/// Parse a spec from JSON text, checking it against the contract schema and the rules below.
pub fn parse(text: &str, base_dir: Option<&Path>) -> Result<SimSpec, ApiError> {
    let v: serde_json::Value =
        serde_json::from_str(text).map_err(|e| ApiError::invalid_params(format!("spec is not valid JSON: {e}")))?;
    parse_value(&v, base_dir)
}

/// Like [`parse`] for an already parsed value.
pub fn parse_value(v: &serde_json::Value, base_dir: Option<&Path>) -> Result<SimSpec, ApiError> {
    twinlet_proto::schema::validate_def("SimSpec", v)
        .map_err(|e| ApiError::invalid_params(format!("spec does not match SimSpec: {e}")))?;
    let spec: SimSpec =
        serde_json::from_value(v.clone()).map_err(|e| ApiError::invalid_params(format!("spec: {e}")))?;
    validate(&spec, base_dir)?;
    Ok(spec)
}

/// Read a spec file, or a preset when `path_or_preset` names one and no such file exists.
pub fn load(path_or_preset: &str) -> Result<(SimSpec, Option<std::path::PathBuf>), ApiError> {
    let p = Path::new(path_or_preset);
    if !p.exists()
        && let Some(s) = preset(path_or_preset)
    {
        return Ok((s, None));
    }
    let text = std::fs::read_to_string(p)
        .map_err(|e| ApiError::invalid_params(format!("cannot read spec {path_or_preset}: {e}")))?;
    let dir = p
        .parent()
        .map(|d| if d.as_os_str().is_empty() { Path::new(".") } else { d })
        .map(Path::to_path_buf);
    let spec = parse(&text, dir.as_deref())?;
    Ok((spec, dir))
}

/// The rules the schema cannot express: every signal has the parameters its kind needs, metric keys
/// and command names are unique protocol keys, `state` signals refer to declared state (or state a
/// command sets), and `$args.x` refers to a declared argument. All problems are reported at once.
pub fn validate(spec: &SimSpec, base_dir: Option<&Path>) -> Result<(), ApiError> {
    let mut p: Vec<String> = Vec::new();
    let uid = uid(spec);
    if uid.is_empty() || uid.len() > 40 || !uid.chars().all(|c| c.is_ascii_alphanumeric() || "_.:-".contains(c)) {
        p.push(format!("uid {uid:?} must match ^[A-Za-z0-9_.:-]{{1,40}}$"));
    }
    if spec.metrics.len() > 32 {
        p.push("at most 32 metrics".into());
    }
    let mut keys = BTreeSet::new();
    let mut state_keys: BTreeSet<String> = spec.state.iter().flatten().map(|(k, _)| k.clone()).collect();
    for c in spec.commands.iter().flatten() {
        if let Some(set) = &c.set {
            state_keys.extend(set.keys().cloned());
        }
    }
    for (i, m) in spec.metrics.iter().enumerate() {
        if !tlp::is_key(&m.key) {
            p.push(format!(
                "metrics[{i}].key {:?} must match ^[a-z][a-z0-9_]{{0,23}}$",
                m.key
            ));
        }
        if !keys.insert(m.key.clone()) {
            p.push(format!("metrics[{i}].key {:?} is declared twice", m.key));
        }
        if let Some(u) = &m.unit
            && u.chars().count() > 12
        {
            p.push(format!("metrics[{i}].unit is longer than 12 characters"));
        }
        let path = format!("metrics[{i}].signal");
        signal::check(&m.signal, &path, base_dir, &mut p);
        state_refs(&m.signal, &path, &state_keys, &mut p);
    }
    let mut names = BTreeSet::new();
    for (i, c) in spec.commands.iter().flatten().enumerate() {
        if !tlp::is_key(&c.name) {
            p.push(format!(
                "commands[{i}].name {:?} must match ^[a-z][a-z0-9_]{{0,23}}$",
                c.name
            ));
        }
        if !names.insert(c.name.clone()) {
            p.push(format!("commands[{i}].name {:?} is declared twice", c.name));
        }
        for (k, v) in c.set.iter().flatten() {
            if let Some(arg) = v.as_str().and_then(|s| s.strip_prefix("$args.")) {
                if !c.args.as_ref().is_some_and(|a| a.contains_key(arg)) {
                    p.push(format!(
                        "commands[{i}].set.{k} copies $args.{arg}, which the command does not declare"
                    ));
                }
            } else if !(v.is_number() || v.is_boolean() || v.as_str().is_some_and(|s| s.chars().count() <= 64)) {
                p.push(format!(
                    "commands[{i}].set.{k} must be a number, a boolean, a short string or \"$args.<name>\""
                ));
            }
        }
    }
    if names.len() > 32 {
        p.push("at most 32 commands".into());
    }
    if p.is_empty() {
        Ok(())
    } else {
        Err(ApiError::invalid_params(format!("spec problems: {}", p.join("; "))))
    }
}

fn state_refs(sig: &twinlet_proto::model::Signal, path: &str, known: &BTreeSet<String>, out: &mut Vec<String>) {
    use twinlet_proto::model::{SignalKind, SignalOf};
    if sig.kind == SignalKind::State
        && let Some(k) = &sig.key
        && !known.contains(k)
    {
        out.push(format!(
            "{path}: state key {k:?} is neither in `state` nor set by a command"
        ));
    }
    match &sig.of {
        Some(SignalOf::List(l)) => {
            for (i, s) in l.iter().enumerate() {
                state_refs(s, &format!("{path}.of[{i}]"), known, out);
            }
        }
        Some(SignalOf::Signal(s)) => state_refs(s, &format!("{path}.of"), known, out),
        None => {}
    }
}

/// The hardware id the simulator reports: `uid`, or `sim-<id>`.
pub fn uid(spec: &SimSpec) -> String {
    spec.uid.clone().unwrap_or_else(|| format!("sim-{}", spec.id))
}

/// The metric kind reported for a metric (declared, or what its signal produces).
pub fn metric_kind(m: &twinlet_proto::model::SimSpecMetricsItem) -> MetricKind {
    m.kind.unwrap_or_else(|| Generator::natural_kind(&m.signal))
}

/// `hello.metrics` for a spec.
pub fn hello_metrics(spec: &SimSpec) -> Vec<HelloMetric> {
    spec.metrics
        .iter()
        .map(|m| HelloMetric {
            k: m.key.clone(),
            u: m.unit.clone().filter(|u| !u.is_empty()),
            kind: Some(metric_kind(m)),
            label: None,
        })
        .collect()
}

/// `hello.cmds` for a spec.
pub fn hello_cmds(spec: &SimSpec) -> Vec<HelloCmd> {
    spec.commands
        .iter()
        .flatten()
        .map(|c| HelloCmd {
            n: c.name.clone(),
            label: None,
            args: c.args.clone().filter(|a| !a.is_empty()),
        })
        .collect()
}

/// Convert a signal's value to the metric's kind (lenient: numbers become booleans by being
/// non-zero, anything becomes a string, booleans become 1/0).
pub fn coerce(v: Value, kind: MetricKind) -> Value {
    match (kind, v) {
        (MetricKind::Number, Value::Number(n)) => Value::Number(n),
        (MetricKind::Number, other) => Value::Number(signal::as_number(&other)),
        (MetricKind::Boolean, Value::Bool(b)) => Value::Bool(b),
        (MetricKind::Boolean, Value::Number(n)) => Value::Bool(n != 0.0),
        (MetricKind::Boolean, Value::String(s)) => {
            Value::Bool(matches!(s.to_ascii_lowercase().as_str(), "true" | "on" | "1" | "yes"))
        }
        (MetricKind::String, Value::String(s)) => Value::String(s.chars().take(64).collect()),
        (MetricKind::String, Value::Number(n)) => Value::String(fmt_number(n)),
        (MetricKind::String, Value::Bool(b)) => Value::String(b.to_string()),
    }
}

fn fmt_number(n: f64) -> String {
    if n.fract() == 0.0 && n.abs() < 1e15 {
        format!("{}", n as i64)
    } else {
        format!("{n}")
    }
}

/// Check command arguments against the declared types. Returns the reason for `ack.err` on failure.
pub fn check_args(
    declared: Option<&BTreeMap<String, ArgType>>,
    args: Option<&serde_json::Map<String, serde_json::Value>>,
) -> Result<(), String> {
    let empty = BTreeMap::new();
    let declared = declared.unwrap_or(&empty);
    for (name, ty) in declared {
        let Some(v) = args.and_then(|a| a.get(name)) else {
            return Err(format!("missing argument {name}"));
        };
        let ok = match ty {
            ArgType::Bool => v.is_boolean(),
            ArgType::Int => v.as_i64().is_some() || v.as_f64().is_some_and(|f| f.fract() == 0.0),
            ArgType::Number => v.is_number(),
            ArgType::String => v.is_string(),
        };
        if !ok {
            return Err(format!("argument {name} must be {}", ty.as_str()));
        }
    }
    if let Some(a) = args
        && let Some(extra) = a.keys().find(|k| !declared.contains_key(*k))
    {
        return Err(format!("unknown argument {extra}"));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn presets_are_valid_and_climate_matches_the_contract_example() {
        for name in PRESETS {
            let text = preset_json(name).unwrap();
            let spec = parse(text, None).unwrap_or_else(|e| panic!("{name}: {}", e.message()));
            assert!(spec.id.starts_with("sim-"), "{name}");
        }
        let example: serde_json::Value =
            serde_json::from_str(include_str!("../../../contracts/examples/sim-climate.json")).unwrap();
        let preset: serde_json::Value = serde_json::from_str(preset_json("climate").unwrap()).unwrap();
        assert_eq!(example, preset);
        assert!(preset_json("nope").is_none());
    }

    #[test]
    fn validation_collects_every_problem() {
        let bad = serde_json::json!({
            "id": "x", "name": "x",
            "metrics": [
                {"key": "temp", "signal": {"kind": "sine", "min": 0}},
                {"key": "temp", "signal": {"kind": "state", "key": "nowhere"}}
            ],
            "commands": [{"name": "led", "set": {"led": "$args.on"}}]
        });
        let e = parse_value(&bad, None).unwrap_err();
        let m = e.message();
        assert!(m.contains("period_s"), "{m}");
        assert!(m.contains("declared twice"), "{m}");
        assert!(m.contains("nowhere"), "{m}");
        assert!(m.contains("$args.on"), "{m}");
        // Schema violations are caught before the semantic rules.
        let e = parse_value(&serde_json::json!({"id": "X!", "name": "x", "metrics": []}), None).unwrap_err();
        assert!(e.message().contains("SimSpec"), "{}", e.message());
        let e = parse_value(
            &serde_json::json!({"id": "x", "name": "x", "metrics": [], "extra": 1}),
            None,
        )
        .unwrap_err();
        assert!(e.message().contains("SimSpec"));
    }

    #[test]
    fn args_and_coercion() {
        let mut d = BTreeMap::new();
        d.insert("on".to_string(), ArgType::Bool);
        let ok = serde_json::json!({"on": true});
        assert!(check_args(Some(&d), ok.as_object()).is_ok());
        assert!(check_args(Some(&d), serde_json::json!({"on": 1}).as_object()).is_err());
        assert!(check_args(Some(&d), None).is_err());
        assert!(check_args(Some(&d), serde_json::json!({"on": true, "x": 1}).as_object()).is_err());
        assert_eq!(coerce(Value::Number(1.0), MetricKind::Boolean), Value::Bool(true));
        assert_eq!(
            coerce(Value::Number(3.0), MetricKind::String),
            Value::String("3".into())
        );
        assert_eq!(coerce(Value::Bool(true), MetricKind::Number), Value::Number(1.0));
    }
}
