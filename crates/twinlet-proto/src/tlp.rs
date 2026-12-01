// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT

//! TLP v1, the Twinlet Line Protocol (`02-protocols.md`, `contracts/protocol/tlp.schema.json`):
//! message types, the line codec with the schema's checks, and the pairing-key proofs.
//!
//! Receivers ignore unknown top-level fields and unknown message types: [`decode_line`] returns
//! [`Message::Unknown`] for a well-formed object with an unknown `t`, which callers simply skip and
//! must not count as a bad line.

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};
use serde_json::Value as Json;

use crate::model::{ArgType, LogLevel, MetricKind, Value};
use crate::serde_util::{ConstInt, JsonObject};

/// Protocol version carried in `challenge.v`, `hello.v`, `welcome.v`.
pub const VERSION: i64 = 1;
/// Longest line a device may send (bytes, without the newline).
pub const MAX_LINE_HOST: usize = 65_536;
/// `hello.max_line` when the device does not say: the longest line the host may send.
pub const MAX_LINE_DEFAULT: usize = 1024;
/// Smallest `hello.max_line` a device may announce.
pub const MAX_LINE_MIN: usize = 128;
/// On serial, longer lines are split for the monitor and ignored by the protocol.
pub const MAX_LINE_SERIAL: usize = 4096;
/// Default TCP port of the TLP listener.
pub const DEFAULT_TCP_PORT: u16 = 4810;

/// `v: 1`.
pub type V1 = ConstInt<1>;

/// host -> device. First line on every connection.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Challenge {
    /// Always 1.
    pub v: V1,
    /// 16 random bytes, lowercase hex (see [`auth::new_nonce`]).
    pub nonce: String,
    /// Host name, informational, at most 40 characters.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub host: Option<String>,
}

/// Firmware identity in `hello`.
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Fw {
    /// At most 40 characters.
    pub name: String,
    /// At most 24 characters.
    pub ver: String,
    /// Source hash Twinlet baked in at flash time, at most 16 characters.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub build: Option<String>,
}

/// A metric declared in `hello`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct HelloMetric {
    /// Metric key (`^[a-z][a-z0-9_]{0,23}$`).
    pub k: String,
    /// Unit, at most 12 characters.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub u: Option<String>,
    /// Value kind.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub kind: Option<MetricKind>,
    /// Label, at most 40 characters.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
}

/// A command declared in `hello`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct HelloCmd {
    /// Command name (`^[a-z][a-z0-9_]{0,23}$`).
    pub n: String,
    /// Label, at most 40 characters.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    /// Argument name to type.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub args: Option<BTreeMap<String, ArgType>>,
}

/// device -> host. Identity, firmware, capabilities, proof. Must be the device's first line.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Hello {
    /// Always 1.
    pub v: V1,
    /// Stable hardware id (`^[A-Za-z0-9_.:-]{1,40}$`).
    pub uid: String,
    /// Registry id this device was provisioned as.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub id: Option<String>,
    /// Display name, at most 60 characters.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    /// Firmware identity.
    pub fw: Fw,
    /// FQBN or free text, at most 60 characters.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub board: Option<String>,
    /// HMAC proof (see [`auth::hello_mac`]); absent when unpaired or on a trusted transport.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mac: Option<String>,
    /// Device nonce; when present and paired, the host proves itself in `welcome.mac`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cn: Option<String>,
    /// Declared metrics (at most 32).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub metrics: Option<Vec<HelloMetric>>,
    /// Declared commands (at most 32).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cmds: Option<Vec<HelloCmd>>,
    /// Longest line the device can receive (bytes, at least 128; default 1024).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_line: Option<i64>,
}

impl Hello {
    /// The longest line the host may send to this device.
    pub fn max_line(&self) -> usize {
        self.max_line
            .map(|n| n.max(MAX_LINE_MIN as i64) as usize)
            .unwrap_or(MAX_LINE_DEFAULT)
    }
}

/// `welcome.state`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum WelcomeState {
    /// The device is registered and may send data and receive commands.
    Approved,
    /// Connected but waiting for a person to approve it.
    Pending,
}

/// host -> device. Answer to hello.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Welcome {
    /// Always 1.
    pub v: V1,
    /// Registry id.
    pub id: String,
    /// Unix time in milliseconds, UTC.
    pub time: i64,
    /// Telemetry interval the host asks for (at least 100).
    pub interval_ms: i64,
    /// Approved or pending.
    pub state: WelcomeState,
    /// Host proof (see [`auth::host_mac`]), when hello carried `cn` and a valid `mac`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mac: Option<String>,
    /// Pairing key (base64url, 32 bytes), sent once right after approval of an unpaired device.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub key: Option<String>,
}

/// device -> host. Telemetry.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Tel {
    /// Unix ms, only if the device knows the time; otherwise the host stamps arrival.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ts: Option<i64>,
    /// 1 to 32 metric values.
    pub m: BTreeMap<String, Value>,
}

/// host -> device. Do something.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Cmd {
    /// Unique per host run (`^[A-Za-z0-9_-]{1,24}$`).
    pub id: String,
    /// Command name.
    pub name: String,
    /// Arguments.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub args: Option<JsonObject>,
    /// Drop the command if it cannot start within this time (default 10000, at least 100).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ttl_ms: Option<i64>,
}

/// device -> host. Exactly one per cmd or cfg.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Ack {
    /// The cmd/cfg id.
    pub id: String,
    /// Whether it finished successfully.
    pub ok: bool,
    /// Result values.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub result: Option<JsonObject>,
    /// Short reason when ok=false (at most 120 characters).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub err: Option<String>,
}

/// host -> device. Change runtime settings.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Cfg {
    /// Id answered by the ack.
    pub id: String,
    /// New telemetry interval (at least 100).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub interval_ms: Option<i64>,
}

/// device -> host. A log line.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Log {
    /// Unix ms, if known.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ts: Option<i64>,
    /// Level.
    pub lvl: LogLevel,
    /// Message, at most 500 characters. Untrusted text.
    pub msg: String,
}

/// `bye.reason`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ByeReason {
    /// Restarting.
    Reboot,
    /// Firmware update.
    Update,
    /// Going to sleep.
    Sleep,
    /// Powering off.
    Shutdown,
    /// A newer session for the same device replaced this one.
    Replaced,
    /// Authentication failed.
    Auth,
    /// Too many bad lines.
    Protocol,
    /// Anything else.
    Other,
}

/// Either direction, last line before closing.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Bye {
    /// Why.
    pub reason: ByeReason,
    /// Expected return in seconds.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub back_in_s: Option<i64>,
    /// At most 120 characters.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub msg: Option<String>,
}

/// One TLP message.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "t", rename_all = "lowercase")]
pub enum Message {
    /// host -> device.
    Challenge(Challenge),
    /// device -> host.
    Hello(Hello),
    /// host -> device.
    Welcome(Welcome),
    /// device -> host.
    Tel(Tel),
    /// host -> device.
    Cmd(Cmd),
    /// device -> host.
    Ack(Ack),
    /// host -> device.
    Cfg(Cfg),
    /// device -> host.
    Log(Log),
    /// Either direction.
    Ping,
    /// Answer to ping.
    Pong,
    /// Either direction.
    Bye(Bye),
    /// A well-formed message of a type this version does not know. Ignore it. Never sent.
    #[serde(skip)]
    Unknown(String),
}

/// Message types this version knows, in schema order.
pub const KNOWN_TYPES: &[&str] = &[
    "challenge",
    "hello",
    "welcome",
    "tel",
    "cmd",
    "ack",
    "cfg",
    "log",
    "ping",
    "pong",
    "bye",
];

/// Why a line was rejected. Every variant except `TooLong` on send counts as a bad line.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum TlpError {
    /// Longer than allowed.
    #[error("line is {len} bytes, more than {max}")]
    TooLong {
        /// Actual length.
        len: usize,
        /// Limit.
        max: usize,
    },
    /// Not JSON.
    #[error("not valid JSON: {0}")]
    NotJson(String),
    /// JSON but not an object.
    #[error("a TLP message must be a JSON object")]
    NotObject,
    /// No string `t`.
    #[error("missing string field \"t\"")]
    MissingType,
    /// A known type that violates the schema.
    #[error("invalid \"{t}\" message: {reason}")]
    Invalid {
        /// The message type.
        t: String,
        /// What is wrong.
        reason: String,
    },
    /// [`Message::Unknown`] cannot be encoded.
    #[error("cannot encode a message of unknown type \"{0}\"")]
    CannotEncode(String),
    /// A pairing key that is not 32 bytes of base64url.
    #[error("pairing key is not 32 bytes of base64url")]
    BadKey,
}

impl Message {
    /// The `t` value.
    pub fn type_name(&self) -> &str {
        match self {
            Message::Challenge(_) => "challenge",
            Message::Hello(_) => "hello",
            Message::Welcome(_) => "welcome",
            Message::Tel(_) => "tel",
            Message::Cmd(_) => "cmd",
            Message::Ack(_) => "ack",
            Message::Cfg(_) => "cfg",
            Message::Log(_) => "log",
            Message::Ping => "ping",
            Message::Pong => "pong",
            Message::Bye(_) => "bye",
            Message::Unknown(t) => t,
        }
    }

    /// Check every constraint of `tlp.schema.json` that serde's types do not already enforce
    /// (patterns, lengths, ranges, counts).
    pub fn validate(&self) -> Result<(), TlpError> {
        let t = self.type_name().to_string();
        let bad = |reason: String| TlpError::Invalid { t: t.clone(), reason };
        let r: Result<(), String> = (|| {
            match self {
                Message::Challenge(c) => {
                    hex(&c.nonce, 32, "nonce")?;
                    opt_len(&c.host, 40, "host")?;
                }
                Message::Hello(h) => {
                    if h.uid.is_empty()
                        || h.uid.chars().count() > 40
                        || !h.uid.chars().all(|c| c.is_ascii_alphanumeric() || "_.:-".contains(c))
                    {
                        return Err("uid must match ^[A-Za-z0-9_.:-]{1,40}$".into());
                    }
                    if let Some(id) = &h.id {
                        slug_id(id, "id")?;
                    }
                    opt_len(&h.name, 60, "name")?;
                    len(&h.fw.name, 40, "fw.name")?;
                    len(&h.fw.ver, 24, "fw.ver")?;
                    opt_len(&h.fw.build, 16, "fw.build")?;
                    opt_len(&h.board, 60, "board")?;
                    if let Some(m) = &h.mac {
                        hex(m, 64, "mac")?;
                    }
                    if let Some(cn) = &h.cn {
                        hex(cn, 32, "cn")?;
                    }
                    if let Some(ms) = &h.metrics {
                        if ms.len() > 32 {
                            return Err("at most 32 metrics".into());
                        }
                        for m in ms {
                            key(&m.k, "metrics[].k")?;
                            opt_len(&m.u, 12, "metrics[].u")?;
                            opt_len(&m.label, 40, "metrics[].label")?;
                        }
                    }
                    if let Some(cs) = &h.cmds {
                        if cs.len() > 32 {
                            return Err("at most 32 commands".into());
                        }
                        for c in cs {
                            key(&c.n, "cmds[].n")?;
                            opt_len(&c.label, 40, "cmds[].label")?;
                        }
                    }
                    if let Some(n) = h.max_line
                        && n < MAX_LINE_MIN as i64
                    {
                        return Err(format!("max_line must be at least {MAX_LINE_MIN}"));
                    }
                }
                Message::Welcome(w) => {
                    if w.time < 0 {
                        return Err("time must not be negative".into());
                    }
                    if w.interval_ms < 100 {
                        return Err("interval_ms must be at least 100".into());
                    }
                    if let Some(m) = &w.mac {
                        hex(m, 64, "mac")?;
                    }
                }
                Message::Tel(tel) => {
                    if let Some(ts) = tel.ts
                        && ts < 0
                    {
                        return Err("ts must not be negative".into());
                    }
                    if tel.m.is_empty() || tel.m.len() > 32 {
                        return Err("m must hold 1 to 32 values".into());
                    }
                    for (k, v) in &tel.m {
                        key(k, "m key")?;
                        if let Value::String(s) = v {
                            len(s, 64, "m string value")?;
                        }
                    }
                }
                Message::Cmd(c) => {
                    msg_id(&c.id)?;
                    key(&c.name, "name")?;
                    if let Some(ttl) = c.ttl_ms
                        && ttl < 100
                    {
                        return Err("ttl_ms must be at least 100".into());
                    }
                }
                Message::Ack(a) => {
                    msg_id(&a.id)?;
                    opt_len(&a.err, 120, "err")?;
                }
                Message::Cfg(c) => {
                    msg_id(&c.id)?;
                    if let Some(i) = c.interval_ms
                        && i < 100
                    {
                        return Err("interval_ms must be at least 100".into());
                    }
                }
                Message::Log(l) => {
                    if let Some(ts) = l.ts
                        && ts < 0
                    {
                        return Err("ts must not be negative".into());
                    }
                    len(&l.msg, 500, "msg")?;
                }
                Message::Ping | Message::Pong | Message::Unknown(_) => {}
                Message::Bye(b) => {
                    if let Some(n) = b.back_in_s
                        && n < 0
                    {
                        return Err("back_in_s must not be negative".into());
                    }
                    opt_len(&b.msg, 120, "msg")?;
                }
            }
            Ok(())
        })();
        r.map_err(bad)
    }
}

fn len(s: &str, max: usize, what: &str) -> Result<(), String> {
    if s.chars().count() > max {
        Err(format!("{what} is longer than {max} characters"))
    } else {
        Ok(())
    }
}

fn opt_len(s: &Option<String>, max: usize, what: &str) -> Result<(), String> {
    s.as_deref().map_or(Ok(()), |s| len(s, max, what))
}

fn hex(s: &str, n: usize, what: &str) -> Result<(), String> {
    if s.len() == n && s.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b)) {
        Ok(())
    } else {
        Err(format!("{what} must be {n} lowercase hex digits"))
    }
}

/// `^[a-z][a-z0-9_]{0,23}$` (metric keys and command names).
pub fn is_key(s: &str) -> bool {
    let b = s.as_bytes();
    !b.is_empty()
        && b.len() <= 24
        && b[0].is_ascii_lowercase()
        && b.iter()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || *c == b'_')
}

/// `^[a-z0-9][a-z0-9-]{0,39}$` (registry ids).
pub fn is_slug_id(s: &str) -> bool {
    let b = s.as_bytes();
    !b.is_empty()
        && b.len() <= 40
        && (b[0].is_ascii_lowercase() || b[0].is_ascii_digit())
        && b.iter()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || *c == b'-')
}

fn key(s: &str, what: &str) -> Result<(), String> {
    if is_key(s) {
        Ok(())
    } else {
        Err(format!("{what} must match ^[a-z][a-z0-9_]{{0,23}}$, got {s:?}"))
    }
}

fn slug_id(s: &str, what: &str) -> Result<(), String> {
    if is_slug_id(s) {
        Ok(())
    } else {
        Err(format!("{what} must match ^[a-z0-9][a-z0-9-]{{0,39}}$"))
    }
}

fn msg_id(s: &str) -> Result<(), String> {
    let ok = !s.is_empty() && s.len() <= 24 && s.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'_' || c == b'-');
    if ok {
        Ok(())
    } else {
        Err("id must match ^[A-Za-z0-9_-]{1,24}$".into())
    }
}

/// Parse and check one received line (a trailing `\r` and/or `\n` is tolerated). Unknown types give
/// `Ok(Message::Unknown)`. Unknown fields are ignored.
pub fn decode_line(line: &str) -> Result<Message, TlpError> {
    let line = line.strip_suffix('\n').unwrap_or(line);
    let line = line.strip_suffix('\r').unwrap_or(line);
    if line.len() > MAX_LINE_HOST {
        return Err(TlpError::TooLong {
            len: line.len(),
            max: MAX_LINE_HOST,
        });
    }
    let v: Json = serde_json::from_str(line).map_err(|e| TlpError::NotJson(e.to_string()))?;
    decode_value(v)
}

/// Like [`decode_line`] for an already parsed JSON value.
pub fn decode_value(v: Json) -> Result<Message, TlpError> {
    let obj = v.as_object().ok_or(TlpError::NotObject)?;
    let t = obj
        .get("t")
        .and_then(Json::as_str)
        .ok_or(TlpError::MissingType)?
        .to_string();
    if !KNOWN_TYPES.contains(&t.as_str()) {
        return Ok(Message::Unknown(t));
    }
    let msg: Message = serde_json::from_value(v).map_err(|e| TlpError::Invalid {
        t: t.clone(),
        reason: e.to_string(),
    })?;
    msg.validate()?;
    Ok(msg)
}

/// Serialise one message as a line with the trailing `\n`.
pub fn encode_line(msg: &Message) -> Result<String, TlpError> {
    if let Message::Unknown(t) = msg {
        return Err(TlpError::CannotEncode(t.clone()));
    }
    let mut s = serde_json::to_string(msg).map_err(|e| TlpError::Invalid {
        t: msg.type_name().into(),
        reason: e.to_string(),
    })?;
    s.push('\n');
    Ok(s)
}

/// [`encode_line`], refusing lines longer than the device's `max_line` (counted without the newline).
pub fn encode_line_max(msg: &Message, max_line: usize) -> Result<String, TlpError> {
    let s = encode_line(msg)?;
    let len = s.len() - 1;
    if len > max_line {
        Err(TlpError::TooLong { len, max: max_line })
    } else {
        Ok(s)
    }
}

/// Pairing keys and the HMAC-SHA256 proofs (`02-protocols.md` § Authentication).
pub mod auth {
    use base64::Engine as _;
    use hmac::{KeyInit, Mac};

    use super::TlpError;

    type HmacSha256 = hmac::Hmac<sha2::Sha256>;

    fn mac_hex(key: &[u8], msg: &str) -> String {
        let mut m = HmacSha256::new_from_slice(key).expect("HMAC accepts keys of any length");
        m.update(msg.as_bytes());
        hex::encode(m.finalize().into_bytes())
    }

    fn verify(key: &[u8], msg: &str, mac: &str) -> bool {
        let Ok(expected) = hex::decode(mac) else { return false };
        let mut m = HmacSha256::new_from_slice(key).expect("HMAC accepts keys of any length");
        m.update(msg.as_bytes());
        // Constant-time comparison.
        m.verify_slice(&expected).is_ok()
    }

    /// `hello.mac` = hex(HMAC-SHA256(key, nonce + ":" + uid)).
    pub fn hello_mac(key: &[u8], nonce: &str, uid: &str) -> String {
        mac_hex(key, &format!("{nonce}:{uid}"))
    }

    /// Check a `hello.mac` in constant time.
    pub fn verify_hello_mac(key: &[u8], nonce: &str, uid: &str, mac: &str) -> bool {
        verify(key, &format!("{nonce}:{uid}"), mac)
    }

    /// `welcome.mac` = hex(HMAC-SHA256(key, cn + ":" + nonce + ":host")).
    pub fn host_mac(key: &[u8], cn: &str, nonce: &str) -> String {
        mac_hex(key, &format!("{cn}:{nonce}:host"))
    }

    /// Check a `welcome.mac` in constant time (device side, simulator, tests).
    pub fn verify_host_mac(key: &[u8], cn: &str, nonce: &str, mac: &str) -> bool {
        verify(key, &format!("{cn}:{nonce}:host"), mac)
    }

    /// Over-the-air upload password: first 16 hex characters of HMAC(key, "ota").
    pub fn ota_password(key: &[u8]) -> String {
        mac_hex(key, "ota")[..16].to_string()
    }

    /// 32 random bytes.
    pub fn new_key() -> [u8; 32] {
        rand::random()
    }

    /// 16 random bytes as 32 lowercase hex digits (challenge nonce, device nonce).
    pub fn new_nonce() -> String {
        hex::encode(rand::random::<[u8; 16]>())
    }

    /// Key as base64url without padding (the form in `secrets.json` and `welcome.key`).
    pub fn encode_key(key: &[u8; 32]) -> String {
        base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(key)
    }

    /// Parse a base64url key (padding optional).
    pub fn decode_key(s: &str) -> Result<[u8; 32], TlpError> {
        let bytes = base64::engine::general_purpose::URL_SAFE_NO_PAD
            .decode(s.trim_end_matches('='))
            .map_err(|_| TlpError::BadKey)?;
        bytes.try_into().map_err(|_| TlpError::BadKey)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn unknown_type_and_fields_are_ignored() {
        assert_eq!(
            decode_line(r#"{"t":"future","x":1}"#).unwrap(),
            Message::Unknown("future".into())
        );
        let m = decode_line("{\"t\":\"ping\",\"extra\":true}\r\n").unwrap();
        assert_eq!(m, Message::Ping);
        assert_eq!(encode_line(&Message::Pong).unwrap(), "{\"t\":\"pong\"}\n");
    }

    #[test]
    fn rejects_schema_violations() {
        assert!(decode_line(r#"{"t":"tel","m":{"Temp":1}}"#).is_err());
        assert!(decode_line(r#"{"t":"tel","m":{}}"#).is_err());
        assert!(decode_line(r#"{"t":"hello","v":2,"uid":"x","fw":{"name":"a","ver":"b"}}"#).is_err());
        assert!(decode_line(r#"{"t":"cmd","id":"has space","name":"led"}"#).is_err());
        assert!(decode_line(r#"{"m":{"temp":1}}"#).is_err());
    }

    #[test]
    fn max_line_is_enforced_on_send() {
        let m = Message::Log(Log {
            ts: None,
            lvl: LogLevel::Info,
            msg: "x".repeat(200),
        });
        assert!(matches!(encode_line_max(&m, 128), Err(TlpError::TooLong { .. })));
        assert!(encode_line_max(&m, 1024).is_ok());
    }

    #[test]
    fn keys_round_trip() {
        let k = auth::new_key();
        assert_eq!(auth::decode_key(&auth::encode_key(&k)).unwrap(), k);
        assert_eq!(auth::new_nonce().len(), 32);
    }
}
