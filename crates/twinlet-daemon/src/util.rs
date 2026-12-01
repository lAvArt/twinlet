// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT

//! Small pieces every module uses: the injectable clock and source of randomness, slugs, plain
//! "3 hours ago" wording, atomic file writes and executable lookup.

use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::sync::atomic::{AtomicI64, Ordering};

/// Where "now" comes from. The daemon reads the time only through this, so tests can move it
/// (retention, rule hold timers, the exact `welcome.time` of the recorded sessions).
pub trait Clock: Send + Sync {
    /// Unix time in milliseconds.
    fn now_ms(&self) -> i64;
}

/// The wall clock.
#[derive(Debug, Default)]
pub struct SystemClock;

impl Clock for SystemClock {
    fn now_ms(&self) -> i64 {
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_millis() as i64)
            .unwrap_or(0)
    }
}

/// A clock that only moves when told to. For tests.
#[derive(Debug)]
pub struct ManualClock(AtomicI64);

impl ManualClock {
    /// Start at `ms`.
    pub fn new(ms: i64) -> ManualClock {
        ManualClock(AtomicI64::new(ms))
    }
    /// Jump to `ms`.
    pub fn set(&self, ms: i64) {
        self.0.store(ms, Ordering::SeqCst);
    }
    /// Move forward by `ms`.
    pub fn advance(&self, ms: i64) {
        self.0.fetch_add(ms, Ordering::SeqCst);
    }
}

impl Clock for ManualClock {
    fn now_ms(&self) -> i64 {
        self.0.load(Ordering::SeqCst)
    }
}

/// Where nonces, pairing keys, tokens and ids come from. Random in production; tests supply fixed
/// values so the recorded protocol sessions can be replayed byte for byte.
pub trait Entropy: Send + Sync {
    /// 16 random bytes as 32 lowercase hex digits (challenge nonce).
    fn nonce(&self) -> String;
    /// A new 32-byte pairing key.
    fn key(&self) -> [u8; 32];
    /// `n` characters from `[a-z0-9]` (approval ids, session tokens).
    fn token(&self, n: usize) -> String;
}

/// Operating-system randomness.
#[derive(Debug, Default)]
pub struct OsEntropy;

impl Entropy for OsEntropy {
    fn nonce(&self) -> String {
        twinlet_proto::tlp::auth::new_nonce()
    }
    fn key(&self) -> [u8; 32] {
        twinlet_proto::tlp::auth::new_key()
    }
    fn token(&self, n: usize) -> String {
        random_token(n)
    }
}

/// `n` random characters from `[a-z0-9]`.
pub fn random_token(n: usize) -> String {
    const ALPHABET: &[u8] = b"abcdefghijklmnopqrstuvwxyz0123456789";
    (0..n)
        .map(|_| ALPHABET[(rand::random::<u32>() as usize) % ALPHABET.len()] as char)
        .collect()
}

/// Entropy that hands out queued values first, then falls back to real randomness. For tests.
#[derive(Debug, Default)]
pub struct FixedEntropy {
    nonces: Mutex<Vec<String>>,
    keys: Mutex<Vec<[u8; 32]>>,
}

impl FixedEntropy {
    /// Nonces and keys are used in the order given.
    pub fn new(nonces: Vec<String>, keys: Vec<[u8; 32]>) -> FixedEntropy {
        let mut n = nonces;
        n.reverse();
        let mut k = keys;
        k.reverse();
        FixedEntropy {
            nonces: Mutex::new(n),
            keys: Mutex::new(k),
        }
    }
}

impl Entropy for FixedEntropy {
    fn nonce(&self) -> String {
        self.nonces
            .lock()
            .unwrap()
            .pop()
            .unwrap_or_else(twinlet_proto::tlp::auth::new_nonce)
    }
    fn key(&self) -> [u8; 32] {
        self.keys
            .lock()
            .unwrap()
            .pop()
            .unwrap_or_else(twinlet_proto::tlp::auth::new_key)
    }
    fn token(&self, n: usize) -> String {
        random_token(n)
    }
}

/// Turn any text into an id (`^[a-z0-9][a-z0-9-]{0,39}$`): lowercase, runs of other characters become
/// one `-`, trimmed, at most 40 characters. Empty input gives `device`.
pub fn slug(s: &str) -> String {
    let mut out = String::new();
    let mut dash = false;
    for c in s.chars() {
        let c = c.to_ascii_lowercase();
        if c.is_ascii_lowercase() || c.is_ascii_digit() {
            out.push(c);
            dash = false;
        } else if !out.is_empty() && !dash {
            out.push('-');
            dash = true;
        }
        if out.len() >= 40 {
            break;
        }
    }
    let out = out.trim_end_matches('-').to_string();
    if out.is_empty() { "device".into() } else { out }
}

/// Lowercase metric key (`^[a-z][a-z0-9_]{0,23}$`) from free text, or `None` when nothing usable is left.
pub fn metric_key(s: &str) -> Option<String> {
    let mut out = String::new();
    for c in s.chars() {
        let c = c.to_ascii_lowercase();
        if c.is_ascii_lowercase() || c.is_ascii_digit() {
            out.push(c);
        } else if !out.is_empty() && !out.ends_with('_') {
            out.push('_');
        }
    }
    let out: String = out.trim_matches('_').chars().take(24).collect();
    let out = out.trim_end_matches('_').to_string();
    if twinlet_proto::tlp::is_key(&out) {
        Some(out)
    } else {
        None
    }
}

/// "3 hours ago", "12 s ago", "never": how long since `ts`, for error messages.
pub fn ago(now: i64, ts: Option<i64>) -> String {
    let Some(ts) = ts else { return "never".into() };
    let s = ((now - ts).max(0)) / 1000;
    let unit = |n: i64, one: &str, many: &str| format!("{n} {} ago", if n == 1 { one } else { many });
    if s < 60 {
        format!("{s} s ago")
    } else if s < 3600 {
        unit(s / 60, "minute", "minutes")
    } else if s < 86_400 {
        unit(s / 3600, "hour", "hours")
    } else {
        unit(s / 86_400, "day", "days")
    }
}

/// Write `bytes` to `path` atomically (write beside, then rename), creating parent directories.
/// `mode` sets the permission bits of the new file (e.g. 0o600 for secrets).
pub fn write_atomic(path: &Path, bytes: &[u8], mode: Option<u32>) -> std::io::Result<()> {
    use std::io::Write;
    use std::os::unix::fs::OpenOptionsExt;
    let dir = path.parent().unwrap_or_else(|| Path::new("."));
    std::fs::create_dir_all(dir)?;
    let tmp = dir.join(format!(
        ".{}.{}.tmp",
        path.file_name().and_then(|n| n.to_str()).unwrap_or("file"),
        random_token(8)
    ));
    let mut opts = std::fs::OpenOptions::new();
    opts.write(true).create_new(true);
    if let Some(m) = mode {
        opts.mode(m);
    }
    let mut f = opts.open(&tmp)?;
    f.write_all(bytes)?;
    f.sync_all()?;
    drop(f);
    std::fs::rename(&tmp, path)
}

/// Find an executable by name on `path_var` (a `PATH`-style list). Names containing `/` are
/// returned as they are when executable.
pub fn find_exe(name: &str, path_var: &str) -> Option<PathBuf> {
    use std::os::unix::fs::PermissionsExt;
    let is_exec = |p: &Path| {
        std::fs::metadata(p)
            .map(|m| m.is_file() && m.permissions().mode() & 0o111 != 0)
            .unwrap_or(false)
    };
    if name.contains('/') {
        let p = PathBuf::from(name);
        return is_exec(&p).then_some(p);
    }
    std::env::split_paths(path_var)
        .map(|d| d.join(name))
        .find(|p| is_exec(p))
}

/// Canonical JSON text (object keys sorted, compact), used to bind approvals to exact arguments.
pub fn canonical_json(v: &serde_json::Value) -> String {
    fn walk(v: &serde_json::Value) -> serde_json::Value {
        match v {
            serde_json::Value::Object(m) => {
                let mut keys: Vec<&String> = m.keys().collect();
                keys.sort();
                let mut out = serde_json::Map::new();
                for k in keys {
                    out.insert(k.clone(), walk(&m[k]));
                }
                serde_json::Value::Object(out)
            }
            serde_json::Value::Array(a) => serde_json::Value::Array(a.iter().map(walk).collect()),
            other => other.clone(),
        }
    }
    serde_json::to_string(&walk(v)).unwrap_or_default()
}

/// Lowercase hex SHA-256 of `bytes`.
pub fn sha256_hex(bytes: &[u8]) -> String {
    use sha2::Digest;
    hex::encode(sha2::Sha256::digest(bytes))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn slugs_and_keys() {
        assert_eq!(slug("Desk Sensor #2"), "desk-sensor-2");
        assert_eq!(slug("esp8266-77aa01"), "esp8266-77aa01");
        assert_eq!(slug("usb-1a86:7523"), "usb-1a86-7523");
        assert_eq!(slug("!!!"), "device");
        assert_eq!(metric_key("Temp"), Some("temp".into()));
        assert_eq!(metric_key("Air quality (PM2.5)"), Some("air_quality_pm2_5".into()));
        assert_eq!(metric_key("12"), None);
    }

    #[test]
    fn ago_reads_well() {
        assert_eq!(ago(10_800_000, Some(0)), "3 hours ago");
        assert_eq!(ago(5_000, Some(0)), "5 s ago");
        assert_eq!(ago(0, None), "never");
    }

    #[test]
    fn canonical_json_sorts_keys() {
        let a = serde_json::json!({"b": 1, "a": {"y": 2, "x": [1, {"d": 1, "c": 2}]}});
        assert_eq!(canonical_json(&a), r#"{"a":{"x":[1,{"c":2,"d":1}],"y":2},"b":1}"#);
    }
}
