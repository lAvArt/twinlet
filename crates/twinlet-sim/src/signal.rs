// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT

//! Scriptable signal generators (`$defs/Signal`).
//!
//! A signal is evaluated once per telemetry tick at the simulated time `t` (seconds since the
//! simulator started, multiplied by `time_scale`). Pure functions of `t` (sine, ramp, square, steps)
//! are reproducible from `t` alone. Stateful ones (walk, noise, replay) advance once per evaluation
//! and draw from their own pseudo-random stream, seeded from the spec's `seed` and the signal's
//! position in the spec, so the same spec and the same tick sequence always give the same values,
//! and adding a metric does not change the values of the others.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

use twinlet_proto::model::{Signal, SignalKind, SignalOf, Value};

/// A small, fast, portable pseudo-random generator (SplitMix64). Chosen over an external crate so
/// that the sequence is fixed by this file alone and can never change under a dependency update.
#[derive(Debug, Clone)]
pub struct Rng(u64);

impl Rng {
    /// A generator seeded from a number.
    pub fn new(seed: u64) -> Rng {
        Rng(seed)
    }

    /// A generator seeded from the spec seed and a path string (FNV-1a mixed with the seed).
    pub fn derived(seed: i64, path: &str) -> Rng {
        let mut h: u64 = 0xcbf2_9ce4_8422_2325 ^ (seed as u64);
        for b in path.bytes() {
            h ^= b as u64;
            h = h.wrapping_mul(0x0100_0000_01b3);
        }
        Rng(h)
    }

    /// Next 64 random bits.
    pub fn next_u64(&mut self) -> u64 {
        self.0 = self.0.wrapping_add(0x9e37_79b9_7f4a_7c15);
        let mut z = self.0;
        z = (z ^ (z >> 30)).wrapping_mul(0xbf58_476d_1ce4_e5b9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94d0_49bb_1331_11eb);
        z ^ (z >> 31)
    }

    /// Uniform in [0, 1).
    pub fn unit(&mut self) -> f64 {
        (self.next_u64() >> 11) as f64 / (1u64 << 53) as f64
    }

    /// Standard normal (Box-Muller).
    pub fn normal(&mut self) -> f64 {
        let u1 = self.unit().max(f64::MIN_POSITIVE);
        let u2 = self.unit();
        (-2.0 * u1.ln()).sqrt() * (std::f64::consts::TAU * u2).cos()
    }

    /// True with probability `p`.
    pub fn chance(&mut self, p: f64) -> bool {
        p > 0.0 && self.unit() < p
    }
}

/// What is wrong with a signal, with its path in the spec.
pub type Problems = Vec<String>;

/// Check a signal's parameters (`path` is used in messages, e.g. `metrics[0].signal`).
pub fn check(sig: &Signal, path: &str, base_dir: Option<&Path>, out: &mut Problems) {
    let need = |out: &mut Problems, have: bool, what: &str| {
        if !have {
            out.push(format!("{path}: a {} signal needs {what}", sig.kind.as_str()));
        }
    };
    let positive = |out: &mut Problems, v: Option<f64>, what: &str| {
        if let Some(v) = v
            && v <= 0.0
        {
            out.push(format!("{path}: {what} must be more than 0"));
        }
    };
    match sig.kind {
        SignalKind::Const => need(out, sig.value.is_some(), "value"),
        SignalKind::Sine => {
            need(
                out,
                sig.min.is_some() && sig.max.is_some() && sig.period_s.is_some(),
                "min, max and period_s",
            );
            positive(out, sig.period_s, "period_s");
        }
        SignalKind::Ramp => {
            need(
                out,
                sig.from.is_some() && sig.to.is_some() && sig.period_s.is_some(),
                "from, to and period_s",
            );
            positive(out, sig.period_s, "period_s");
        }
        SignalKind::Square => {
            need(
                out,
                sig.low.is_some() && sig.high.is_some() && sig.period_s.is_some(),
                "low, high and period_s",
            );
            positive(out, sig.period_s, "period_s");
            if let Some(d) = sig.duty
                && !(0.0..=1.0).contains(&d)
            {
                out.push(format!("{path}: duty must be between 0 and 1"));
            }
        }
        SignalKind::Walk => {
            need(out, sig.start.is_some() && sig.step.is_some(), "start and step");
            if let (Some(a), Some(b)) = (sig.min, sig.max)
                && a > b
            {
                out.push(format!("{path}: min is larger than max"));
            }
        }
        SignalKind::Noise => {
            need(out, sig.sd.is_some(), "sd");
            if let Some(sd) = sig.sd
                && sd < 0.0
            {
                out.push(format!("{path}: sd must not be negative"));
            }
        }
        SignalKind::Steps => {
            need(
                out,
                sig.values.as_ref().is_some_and(|v| !v.is_empty()),
                "values (at least one)",
            );
            need(out, sig.dwell_s.is_some(), "dwell_s");
            positive(out, sig.dwell_s, "dwell_s");
        }
        SignalKind::Replay => {
            need(out, sig.file.is_some() && sig.column.is_some(), "file and column");
            if let (Some(file), Some(column)) = (&sig.file, &sig.column) {
                match load_csv_column(&resolve(base_dir, file), column) {
                    Ok(v) if v.is_empty() => out.push(format!("{path}: {file} has no rows in column {column:?}")),
                    Ok(_) => {}
                    Err(e) => out.push(format!("{path}: {e}")),
                }
            }
        }
        SignalKind::State => need(out, sig.key.as_deref().is_some_and(|k| !k.is_empty()), "key"),
        SignalKind::Sum => match &sig.of {
            Some(SignalOf::List(list)) => {
                for (i, s) in list.iter().enumerate() {
                    check(s, &format!("{path}.of[{i}]"), base_dir, out);
                }
            }
            Some(SignalOf::Signal(s)) => check(s, &format!("{path}.of"), base_dir, out),
            None => need(out, false, "of (a list of signals)"),
        },
        SignalKind::Clamp => {
            match &sig.of {
                Some(SignalOf::Signal(s)) => check(s, &format!("{path}.of"), base_dir, out),
                Some(SignalOf::List(list)) if list.len() == 1 => {
                    check(&list[0], &format!("{path}.of[0]"), base_dir, out)
                }
                Some(SignalOf::List(_)) => out.push(format!("{path}: clamp takes one signal in of, not a list")),
                None => need(out, false, "of (one signal)"),
            }
            need(out, sig.min.is_some() || sig.max.is_some(), "min or max");
        }
    }
}

/// Resolve a replay file against the spec's directory.
pub fn resolve(base_dir: Option<&Path>, file: &str) -> PathBuf {
    let p = PathBuf::from(file);
    match base_dir {
        Some(d) if p.is_relative() => d.join(p),
        _ => p,
    }
}

/// Read one column of a CSV file with a header row. Numbers parse as numbers, `true/false/on/off`
/// as booleans, anything else as a short string. Quoted fields with commas are supported.
pub fn load_csv_column(path: &Path, column: &str) -> Result<Vec<Value>, String> {
    let text = std::fs::read_to_string(path).map_err(|e| format!("cannot read {}: {e}", path.display()))?;
    let mut lines = text.lines().filter(|l| !l.trim().is_empty());
    let header = lines.next().ok_or_else(|| format!("{} is empty", path.display()))?;
    let cols = split_csv(header);
    let idx = cols.iter().position(|c| c.trim() == column).ok_or_else(|| {
        format!(
            "{} has no column {column:?} (columns: {})",
            path.display(),
            cols.join(", ")
        )
    })?;
    Ok(lines
        .map(|l| {
            split_csv(l)
                .get(idx)
                .map(|s| parse_scalar(s.trim()))
                .unwrap_or(Value::String(String::new()))
        })
        .collect())
}

fn split_csv(line: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut cur = String::new();
    let mut quoted = false;
    let mut chars = line.chars().peekable();
    while let Some(c) = chars.next() {
        match c {
            '"' if quoted && chars.peek() == Some(&'"') => {
                cur.push('"');
                chars.next();
            }
            '"' => quoted = !quoted,
            ',' if !quoted => out.push(std::mem::take(&mut cur)),
            _ => cur.push(c),
        }
    }
    out.push(cur);
    out
}

/// Parse a text value the way the bridge does: number, boolean, else short string.
pub fn parse_scalar(s: &str) -> Value {
    if let Ok(n) = s.parse::<f64>()
        && n.is_finite()
    {
        return Value::Number(n);
    }
    match s.to_ascii_lowercase().as_str() {
        "true" | "on" => Value::Bool(true),
        "false" | "off" => Value::Bool(false),
        _ => Value::String(s.chars().take(64).collect()),
    }
}

/// A signal ready to evaluate, with the state of its stateful parts.
#[derive(Debug, Clone)]
pub struct Generator {
    sig: Signal,
    rng: Rng,
    walk: Option<f64>,
    replay: Vec<Value>,
    replay_pos: usize,
    children: Vec<Generator>,
}

impl Generator {
    /// Build a generator. `path` identifies the signal within the spec (it seeds the random stream).
    /// Replay files are read now; an unreadable file gives an empty series (validation reports it).
    pub fn new(sig: &Signal, seed: i64, path: &str, base_dir: Option<&Path>) -> Generator {
        let children = match &sig.of {
            Some(SignalOf::List(list)) => list
                .iter()
                .enumerate()
                .map(|(i, s)| Generator::new(s, seed, &format!("{path}.of[{i}]"), base_dir))
                .collect(),
            Some(SignalOf::Signal(s)) => vec![Generator::new(s, seed, &format!("{path}.of"), base_dir)],
            None => Vec::new(),
        };
        let replay = match (sig.kind, &sig.file, &sig.column) {
            (SignalKind::Replay, Some(f), Some(c)) => load_csv_column(&resolve(base_dir, f), c).unwrap_or_default(),
            _ => Vec::new(),
        };
        Generator {
            sig: sig.clone(),
            rng: Rng::derived(seed, path),
            walk: None,
            replay,
            replay_pos: 0,
            children,
        }
    }

    /// Value at simulated time `t` (seconds). `state` holds the simulator's state variables.
    pub fn eval(&mut self, t: f64, state: &BTreeMap<String, Value>) -> Value {
        let s = &self.sig;
        let num = |o: Option<f64>| o.unwrap_or(0.0);
        let v = match s.kind {
            SignalKind::Const => s.value.clone().unwrap_or(Value::Number(0.0)),
            SignalKind::Sine => {
                // `phase` is a fraction of one period (0.25 = a quarter period ahead).
                let (lo, hi, p) = (num(s.min), num(s.max), s.period_s.unwrap_or(1.0));
                let x = std::f64::consts::TAU * (t / p + num(s.phase));
                Value::Number(lo + (hi - lo) * (1.0 + x.sin()) / 2.0)
            }
            SignalKind::Ramp => {
                let (a, b, p) = (num(s.from), num(s.to), s.period_s.unwrap_or(1.0));
                let frac = (t / p).rem_euclid(1.0);
                Value::Number(a + (b - a) * frac)
            }
            SignalKind::Square => {
                let p = s.period_s.unwrap_or(1.0);
                let duty = s.duty.unwrap_or(0.5);
                let frac = (t / p).rem_euclid(1.0);
                Value::Number(if frac < duty { num(s.high) } else { num(s.low) })
            }
            SignalKind::Walk => {
                let step = num(s.step);
                let next = match self.walk {
                    None => num(s.start),
                    Some(cur) => cur + (self.rng.unit() * 2.0 - 1.0) * step,
                };
                let next = next
                    .max(s.min.unwrap_or(f64::NEG_INFINITY))
                    .min(s.max.unwrap_or(f64::INFINITY));
                self.walk = Some(next);
                Value::Number(next)
            }
            SignalKind::Noise => Value::Number(num(s.mean) + num(s.sd) * self.rng.normal()),
            SignalKind::Steps => {
                let values = s.values.as_deref().unwrap_or(&[]);
                if values.is_empty() {
                    Value::Number(0.0)
                } else {
                    let dwell = s.dwell_s.unwrap_or(1.0);
                    let i = ((t / dwell).floor().max(0.0) as usize) % values.len();
                    values[i].clone()
                }
            }
            SignalKind::Replay => {
                if self.replay.is_empty() {
                    Value::Number(0.0)
                } else {
                    let looping = s.r#loop.unwrap_or(true);
                    let i = if looping {
                        self.replay_pos % self.replay.len()
                    } else {
                        self.replay_pos.min(self.replay.len() - 1)
                    };
                    self.replay_pos = self.replay_pos.saturating_add(1);
                    self.replay[i].clone()
                }
            }
            SignalKind::State => s
                .key
                .as_ref()
                .and_then(|k| state.get(k))
                .cloned()
                .unwrap_or(Value::Number(0.0)),
            SignalKind::Sum => {
                let total: f64 = self.children.iter_mut().map(|c| as_number(&c.eval(t, state))).sum();
                Value::Number(total)
            }
            SignalKind::Clamp => {
                let inner = self
                    .children
                    .first_mut()
                    .map(|c| c.eval(t, state))
                    .unwrap_or(Value::Number(0.0));
                let n = as_number(&inner);
                Value::Number(
                    n.max(s.min.unwrap_or(f64::NEG_INFINITY))
                        .min(s.max.unwrap_or(f64::INFINITY)),
                )
            }
        };
        match (v, self.sig.round) {
            (Value::Number(n), Some(r)) => Value::Number(round_to(n, r)),
            (v, _) => v,
        }
    }

    /// The value kind this signal naturally produces (used when a metric does not declare one).
    pub fn natural_kind(sig: &Signal) -> twinlet_proto::model::MetricKind {
        use twinlet_proto::model::MetricKind;
        let of_value = |v: &Value| match v {
            Value::Bool(_) => MetricKind::Boolean,
            Value::String(_) => MetricKind::String,
            Value::Number(_) => MetricKind::Number,
        };
        match sig.kind {
            SignalKind::Const => sig.value.as_ref().map(of_value).unwrap_or(MetricKind::Number),
            SignalKind::Steps => sig
                .values
                .as_ref()
                .and_then(|v| v.first())
                .map(of_value)
                .unwrap_or(MetricKind::Number),
            _ => MetricKind::Number,
        }
    }
}

/// A value as a number: booleans are 1/0, strings that parse are numbers, other strings 0.
pub fn as_number(v: &Value) -> f64 {
    match v {
        Value::Number(n) => *n,
        Value::Bool(b) => f64::from(u8::from(*b)),
        Value::String(s) => s.trim().parse().unwrap_or(0.0),
    }
}

/// Round to `places` decimal places (0 to 6).
pub fn round_to(n: f64, places: i64) -> f64 {
    let f = 10f64.powi(places.clamp(0, 6) as i32);
    let r = (n * f).round() / f;
    if r == 0.0 { 0.0 } else { r }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sig(v: serde_json::Value) -> Signal {
        serde_json::from_value(v).unwrap()
    }

    fn run(s: &Signal, ts: &[f64]) -> Vec<Value> {
        let mut g = Generator::new(s, 7, "m", None);
        let st = BTreeMap::new();
        ts.iter().map(|t| g.eval(*t, &st)).collect()
    }

    #[test]
    fn rng_is_fixed() {
        // The sequence is part of the simulator's behaviour: changing it changes every recorded run.
        let mut r = Rng::new(1);
        assert_eq!(r.next_u64(), 0x910a2dec89025cc1);
        let a: Vec<u64> = (0..3).map(|_| Rng::derived(7, "metrics[0]").next_u64()).collect();
        assert!(a.windows(2).all(|w| w[0] == w[1]));
        assert_ne!(
            Rng::derived(7, "metrics[0]").next_u64(),
            Rng::derived(7, "metrics[1]").next_u64()
        );
    }

    #[test]
    fn sine_ramp_square_steps() {
        let s = sig(serde_json::json!({"kind":"sine","min":0,"max":10,"period_s":4}));
        assert_eq!(
            run(&s, &[0.0, 1.0, 2.0, 3.0])
                .iter()
                .map(|v| round_to(as_number(v), 6))
                .collect::<Vec<_>>(),
            vec![5.0, 10.0, 5.0, 0.0]
        );
        let s = sig(serde_json::json!({"kind":"sine","min":0,"max":10,"period_s":4,"phase":0.25}));
        assert_eq!(round_to(as_number(&run(&s, &[0.0])[0]), 6), 10.0);
        let s = sig(serde_json::json!({"kind":"ramp","from":0,"to":10,"period_s":10}));
        assert_eq!(
            run(&s, &[0.0, 5.0, 12.5]),
            vec![Value::Number(0.0), Value::Number(5.0), Value::Number(2.5)]
        );
        let s = sig(serde_json::json!({"kind":"square","low":0,"high":1,"period_s":10,"duty":0.3}));
        assert_eq!(
            run(&s, &[0.0, 2.9, 3.0, 10.5]),
            vec![
                Value::Number(1.0),
                Value::Number(1.0),
                Value::Number(0.0),
                Value::Number(1.0)
            ]
        );
        let s = sig(serde_json::json!({"kind":"steps","values":["a","b",true],"dwell_s":2}));
        assert_eq!(
            run(&s, &[0.0, 2.0, 4.5, 6.0]),
            vec![
                Value::String("a".into()),
                Value::String("b".into()),
                Value::Bool(true),
                Value::String("a".into())
            ]
        );
    }

    #[test]
    fn walk_and_noise_are_deterministic_and_bounded() {
        let s = sig(serde_json::json!({"kind":"walk","start":45,"step":5,"min":40,"max":50,"round":1}));
        let ts: Vec<f64> = (0..500).map(f64::from).collect();
        let a = run(&s, &ts);
        assert_eq!(a, run(&s, &ts));
        assert_eq!(a[0], Value::Number(45.0));
        assert!(a.iter().all(|v| (40.0..=50.0).contains(&as_number(v))));
        let n = sig(serde_json::json!({"kind":"noise","mean":10,"sd":2}));
        let v: Vec<f64> = run(&n, &ts).iter().map(as_number).collect();
        let mean = v.iter().sum::<f64>() / v.len() as f64;
        let sd = (v.iter().map(|x| (x - mean).powi(2)).sum::<f64>() / v.len() as f64).sqrt();
        assert!((mean - 10.0).abs() < 0.3, "mean {mean}");
        assert!((sd - 2.0).abs() < 0.3, "sd {sd}");
    }

    #[test]
    fn sum_clamp_state_round() {
        let s = sig(
            serde_json::json!({"kind":"clamp","of":{"kind":"sum","of":[{"kind":"const","value":3},{"kind":"ramp","from":0,"to":10,"period_s":10}]},"max":8,"round":0}),
        );
        assert_eq!(
            run(&s, &[0.0, 4.4, 9.0]),
            vec![Value::Number(3.0), Value::Number(7.0), Value::Number(8.0)]
        );
        let s = sig(serde_json::json!({"kind":"state","key":"led"}));
        let mut g = Generator::new(&s, 1, "m", None);
        let mut st = BTreeMap::new();
        st.insert("led".to_string(), Value::Bool(true));
        assert_eq!(g.eval(0.0, &st), Value::Bool(true));
    }

    #[test]
    fn replay_reads_csv() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("d.csv"), "time,\"temp, C\",door\n0,20.5,on\n1,21,off\n").unwrap();
        let s = sig(serde_json::json!({"kind":"replay","file":"d.csv","column":"temp, C","loop":false}));
        let mut p = Vec::new();
        check(&s, "m", Some(dir.path()), &mut p);
        assert!(p.is_empty(), "{p:?}");
        let mut g = Generator::new(&s, 1, "m", Some(dir.path()));
        let st = BTreeMap::new();
        let v: Vec<Value> = (0..3).map(|_| g.eval(0.0, &st)).collect();
        assert_eq!(v, vec![Value::Number(20.5), Value::Number(21.0), Value::Number(21.0)]);
        let d = sig(serde_json::json!({"kind":"replay","file":"d.csv","column":"door"}));
        let mut g = Generator::new(&d, 1, "m", Some(dir.path()));
        let v: Vec<Value> = (0..3).map(|_| g.eval(0.0, &st)).collect();
        assert_eq!(v, vec![Value::Bool(true), Value::Bool(false), Value::Bool(true)]);
    }

    #[test]
    fn check_reports_missing_parameters() {
        let mut p = Vec::new();
        check(
            &sig(serde_json::json!({"kind":"sine","min":0})),
            "metrics[0].signal",
            None,
            &mut p,
        );
        check(
            &sig(serde_json::json!({"kind":"sum"})),
            "metrics[1].signal",
            None,
            &mut p,
        );
        check(
            &sig(serde_json::json!({"kind":"replay","file":"/nonexistent.csv","column":"x"})),
            "metrics[2].signal",
            None,
            &mut p,
        );
        assert_eq!(p.len(), 3, "{p:?}");
        assert!(p[0].contains("metrics[0].signal") && p[0].contains("period_s"));
    }
}
