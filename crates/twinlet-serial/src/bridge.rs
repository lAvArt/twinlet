// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT

//! The serial bridge (`02-protocols.md` § Bridge): a board that only prints text becomes a device. Each line is
//! parsed (`json`, `kv`, `csv`, or `auto`) and TLP is synthesised on the board's behalf: a `hello` answering the
//! host's `challenge`, `tel` for parsed lines, `log` for the rest, `pong` for `ping`, and an unconfirmed `ack`
//! after writing a command's text template to the port.

use std::collections::BTreeMap;

use regex::Regex;
use serde_json::json;
use twinlet_proto::model::{ArgType, Bridge, BridgeFormat, MetricKind, UsbId, Value};
use twinlet_proto::tlp::{self, Ack, Fw, Hello, HelloCmd, HelloMetric, Log, Message, Tel};

/// Longest string metric value TLP accepts.
const MAX_STR: usize = 64;
/// Most metrics per `tel`.
const MAX_METRICS: usize = 32;
/// Lines in a row one format must parse before `auto` settles on it.
const AUTO_LOCK: usize = 3;

/// Parsed metrics of one line, in the order they appeared.
pub type Metrics = Vec<(String, Value)>;

/// Lower-case, slugged metric key (`Temp` -> `temp`, `Air temp` -> `air_temp`); `None` if nothing is left.
pub fn slug_key(s: &str) -> Option<String> {
    let mut out = String::new();
    for c in s.trim().chars() {
        let c = c.to_ascii_lowercase();
        if c.is_ascii_alphanumeric() {
            out.push(c);
        } else if !out.ends_with('_') && !out.is_empty() {
            out.push('_');
        }
    }
    let mut out = out.trim_end_matches('_').to_string();
    if out.is_empty() {
        return None;
    }
    if !out.starts_with(|c: char| c.is_ascii_lowercase()) {
        out.insert_str(0, "m_");
    }
    out.truncate(24);
    let out = out.trim_end_matches('_').to_string();
    tlp::is_key(&out).then_some(out)
}

/// The leading number of `s` and whether the rest is only a unit (`21.4`, `21.4C`, `40%`, `3.3V`).
fn number_prefix(s: &str) -> Option<(f64, &str)> {
    let b = s.as_bytes();
    let mut i = 0;
    if i < b.len() && (b[i] == b'-' || b[i] == b'+') {
        i += 1;
    }
    let digits_start = i;
    while i < b.len() && b[i].is_ascii_digit() {
        i += 1;
    }
    if i < b.len() && b[i] == b'.' {
        i += 1;
        while i < b.len() && b[i].is_ascii_digit() {
            i += 1;
        }
    }
    if i == digits_start || (i == digits_start + 1 && b[digits_start] == b'.') {
        return None;
    }
    if i < b.len() && (b[i] == b'e' || b[i] == b'E') {
        let mut j = i + 1;
        if j < b.len() && (b[j] == b'-' || b[j] == b'+') {
            j += 1;
        }
        let k = j;
        while j < b.len() && b[j].is_ascii_digit() {
            j += 1;
        }
        if j > k {
            i = j;
        }
    }
    let n: f64 = s[..i].parse().ok()?;
    n.is_finite().then_some((n, &s[i..]))
}

fn unit_like(s: &str) -> bool {
    let s = s.trim();
    !s.is_empty() && s.chars().count() <= 6 && s.chars().all(|c| c.is_alphabetic() || "%°/µ²³".contains(c))
}

/// A text value as a metric value: numbers (a trailing unit is dropped), `true/false/on/off`, else a short
/// string.
pub fn parse_value(s: &str) -> Option<Value> {
    let s = s.trim().trim_matches('"');
    if s.is_empty() {
        return None;
    }
    match s.to_ascii_lowercase().as_str() {
        "true" | "on" => return Some(Value::Bool(true)),
        "false" | "off" => return Some(Value::Bool(false)),
        _ => {}
    }
    if let Some((n, rest)) = number_prefix(s)
        && (rest.is_empty() || unit_like(rest))
    {
        return Some(Value::Number(n));
    }
    let mut v: String = s.chars().take(MAX_STR).collect();
    while v.len() > MAX_STR {
        v.pop();
    }
    Some(Value::String(v))
}

/// `{"temp":21.4,"hum":40}`: one flat object; nested values are skipped.
pub fn parse_json(line: &str) -> Option<Metrics> {
    let v: serde_json::Value = serde_json::from_str(line.trim()).ok()?;
    let o = v.as_object()?;
    if o.contains_key("t") && o.get("t").is_some_and(|t| t.is_string()) && tlp::decode_value(v.clone()).is_ok() {
        // A TLP message is not telemetry.
        return None;
    }
    let mut out = Metrics::new();
    for (k, v) in o {
        let Some(key) = slug_key(k) else { continue };
        let val = match v {
            serde_json::Value::Number(n) => n.as_f64().map(Value::Number),
            serde_json::Value::Bool(b) => Some(Value::Bool(*b)),
            serde_json::Value::String(s) => parse_value(s),
            _ => None,
        };
        if let Some(val) = val
            && !out.iter().any(|(k, _)| *k == key)
        {
            out.push((key, val));
        }
    }
    (!out.is_empty() && out.len() <= MAX_METRICS).then_some(out)
}

/// `temp=21.4 hum=40`, `Temp: 21.4, Hum: 40 %`, `Air temp = 21.4 C; door: open`.
pub fn parse_kv(line: &str) -> Option<Metrics> {
    let mut out = Metrics::new();
    for segment in line.split([',', ';', '|']) {
        let toks: Vec<&str> = segment.split_whitespace().collect();
        let mut words: Vec<&str> = Vec::new();
        let mut i = 0;
        let mut after_value = false;
        while i < toks.len() {
            let t = toks[i];
            // Where does the key end and the value start?
            // The word right before `=`/`:` must start with a letter ("12:21:46" is a time, not a pair).
            let split = t
                .find(['=', ':'])
                .filter(|&p| p == 0 || t.starts_with(|c: char| c.is_alphabetic()));
            let split = split.filter(|&p| p > 0 || !words.is_empty());
            let (key_part, value): (Option<&str>, Option<String>) = if let Some(p) = split {
                let (k, v) = (&t[..p], &t[p + 1..]);
                if v.is_empty() {
                    i += 1;
                    (Some(k), toks.get(i).map(|s| s.to_string()))
                } else {
                    (Some(k), Some(v.to_string()))
                }
            } else if matches!(toks.get(i + 1), Some(n) if n.starts_with(['=', ':'])) {
                let next = toks[i + 1];
                i += 1;
                let v = &next[1..];
                if v.is_empty() {
                    i += 1;
                    (Some(t), toks.get(i).map(|s| s.to_string()))
                } else {
                    (Some(t), Some(v.to_string()))
                }
            } else {
                if after_value && unit_like(t) {
                    // A unit after the previous value ("40 %"): dropped.
                    after_value = false;
                } else {
                    words.push(t);
                    after_value = false;
                }
                i += 1;
                continue;
            };
            let mut key_words = std::mem::take(&mut words);
            // At most three words make a key ("Air temp", "Sensor 2 temp"); earlier ones are prose.
            if key_words.len() > 3 {
                key_words.drain(..key_words.len() - 3);
            }
            if let Some(k) = key_part
                && !k.is_empty()
            {
                key_words.push(k);
            }
            let joined = key_words.join(" ");
            // A key starts with a letter: "12:21:46" is a time, not `12 = 21:46`.
            let key = if joined.trim_start().starts_with(|c: char| c.is_alphabetic()) {
                slug_key(&joined)
            } else {
                None
            };
            if let (Some(key), Some(value)) = (key, value)
                && let Some(v) = parse_value(&value)
                && !out.iter().any(|(k, _)| *k == key)
            {
                out.push((key, v));
            }
            after_value = true;
            i += 1;
        }
    }
    (!out.is_empty() && out.len() <= MAX_METRICS).then_some(out)
}

/// `21.4,40,1` (separators `,` `;` tab, or spaces when no other is present). Every field must be a number or a
/// boolean; columns name them (`_` skips), unnamed ones are `col1`, `col2`, ...
pub fn parse_csv(line: &str, columns: &[String]) -> Option<Metrics> {
    let line = line.trim();
    if line.is_empty() {
        return None;
    }
    let fields: Vec<&str> = if line.contains([',', ';', '\t']) {
        line.split([',', ';', '\t']).map(str::trim).collect()
    } else {
        line.split_whitespace().collect()
    };
    let mut out = Metrics::new();
    for (i, f) in fields.iter().enumerate() {
        let v = parse_value(f)?;
        if matches!(v, Value::String(_)) {
            return None;
        }
        let name = match columns.get(i) {
            Some(c) if c == "_" => continue,
            Some(c) => slug_key(c)?,
            None => format!("col{}", i + 1),
        };
        out.push((name, v));
    }
    (!out.is_empty() && out.len() <= MAX_METRICS).then_some(out)
}

/// What a printed line turned into.
#[derive(Debug, Clone, PartialEq)]
pub enum Parsed {
    /// Telemetry.
    Tel(Metrics, i64),
    /// Kept as a log line.
    Log(String, i64),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Fmt {
    Json,
    Kv,
    Csv,
}

/// Line parser with `auto` detection and the `ignore` pattern.
#[derive(Debug)]
pub struct BridgeParser {
    columns: Vec<String>,
    ignore: Option<Regex>,
    locked: Option<Fmt>,
    streak: Vec<(Fmt, String, i64)>,
}

impl BridgeParser {
    /// A parser for `bridge`. Fails when `ignore` is not a valid regular expression.
    pub fn new(bridge: &Bridge) -> Result<BridgeParser, String> {
        let ignore = match bridge.ignore.as_deref().filter(|s| !s.is_empty()) {
            Some(p) => Some(Regex::new(p).map_err(|e| format!("`ignore` is not a valid pattern: {e}"))?),
            None => None,
        };
        Ok(BridgeParser {
            columns: bridge.columns.clone().unwrap_or_default(),
            ignore,
            locked: match bridge.format {
                BridgeFormat::Json => Some(Fmt::Json),
                BridgeFormat::Kv => Some(Fmt::Kv),
                BridgeFormat::Csv => Some(Fmt::Csv),
                BridgeFormat::Auto => None,
            },
            streak: Vec::new(),
        })
    }

    fn try_fmt(&self, f: Fmt, line: &str) -> Option<Metrics> {
        match f {
            Fmt::Json => parse_json(line),
            Fmt::Kv => parse_kv(line),
            Fmt::Csv => parse_csv(line, &self.columns),
        }
    }

    /// Parse without changing the detection state (for previews).
    pub fn peek(&self, line: &str) -> Option<Metrics> {
        if self.ignore.as_ref().is_some_and(|r| r.is_match(line)) {
            return None;
        }
        match self.locked {
            Some(f) => self.try_fmt(f, line),
            None => [Fmt::Json, Fmt::Kv, Fmt::Csv]
                .into_iter()
                .find_map(|f| self.try_fmt(f, line)),
        }
    }

    /// Feed one received line.
    pub fn feed(&mut self, line: &str, ts: i64) -> Vec<Parsed> {
        if self.ignore.as_ref().is_some_and(|r| r.is_match(line)) {
            return vec![Parsed::Log(line.to_string(), ts)];
        }
        if let Some(f) = self.locked {
            return vec![match self.try_fmt(f, line) {
                Some(m) => Parsed::Tel(m, ts),
                None => Parsed::Log(line.to_string(), ts),
            }];
        }
        // auto: the first format that parses AUTO_LOCK lines in a row is kept.
        let fmt = [Fmt::Json, Fmt::Kv, Fmt::Csv]
            .into_iter()
            .find(|f| self.try_fmt(*f, line).is_some());
        let Some(fmt) = fmt else {
            let mut out: Vec<Parsed> = self.streak.drain(..).map(|(_, l, t)| Parsed::Log(l, t)).collect();
            out.push(Parsed::Log(line.to_string(), ts));
            return out;
        };
        let mut out = Vec::new();
        let keys = |l: &str| -> Vec<String> {
            let mut k: Vec<String> = self
                .try_fmt(fmt, l)
                .unwrap_or_default()
                .into_iter()
                .map(|(k, _)| k)
                .collect();
            k.sort();
            k
        };
        // Periodic kv/csv telemetry repeats the same keys; boot noise that happens to parse does not. JSON lines
        // may carry optional keys, so only the format has to agree there.
        let differs = self
            .streak
            .first()
            .is_some_and(|(f, l, _)| *f != fmt || (fmt != Fmt::Json && keys(l) != keys(line)));
        if differs {
            out.extend(self.streak.drain(..).map(|(_, l, t)| Parsed::Log(l, t)));
        }
        self.streak.push((fmt, line.to_string(), ts));
        if self.streak.len() >= AUTO_LOCK {
            self.locked = Some(fmt);
            for (_, l, t) in std::mem::take(&mut self.streak) {
                if let Some(m) = self.try_fmt(fmt, &l) {
                    out.push(Parsed::Tel(m, t));
                }
            }
        }
        out
    }

    /// The format in use (`auto` until detection settles).
    pub fn format_in_use(&self) -> &'static str {
        match self.locked {
            Some(Fmt::Json) => "json",
            Some(Fmt::Kv) => "kv",
            Some(Fmt::Csv) => "csv",
            None => "auto",
        }
    }
}

/// `usb-<vid>-<pid>[-<serial>]`, limited to the characters and length TLP allows.
pub fn bridge_uid(usb: Option<&UsbId>, port: &str) -> String {
    let raw = match usb {
        Some(u) => match &u.serial {
            Some(s) => format!("usb-{}-{}-{}", u.vid, u.pid, s),
            None => format!("usb-{}-{}", u.vid, u.pid),
        },
        None => format!("tty-{}", port.rsplit('/').next().unwrap_or(port)),
    };
    let mut uid: String = raw
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || "_.:-".contains(c) {
                c
            } else {
                '-'
            }
        })
        .collect();
    uid.truncate(40);
    uid
}

/// A registry id derived from a uid (`usb-303a-1001-10:51:...` -> `usb-303a-1001-10-51-...`).
pub fn slug_id(s: &str) -> String {
    let mut out = String::new();
    for c in s.chars() {
        let c = c.to_ascii_lowercase();
        if c.is_ascii_alphanumeric() {
            out.push(c);
        } else if !out.ends_with('-') && !out.is_empty() {
            out.push('-');
        }
    }
    let mut out = out.trim_matches('-').to_string();
    out.truncate(40);
    let out = out.trim_end_matches('-').to_string();
    if out.is_empty() { "serial-board".into() } else { out }
}

fn kind_of(v: &Value) -> MetricKind {
    match v {
        Value::Number(_) => MetricKind::Number,
        Value::Bool(_) => MetricKind::Boolean,
        Value::String(_) => MetricKind::String,
    }
}

/// The board's side of a TLP session, played by the broker.
#[derive(Debug)]
pub struct BridgeSession {
    bridge: Bridge,
    /// Line parser.
    pub parser: BridgeParser,
    uid: String,
    id: Option<String>,
    name: Option<String>,
    board: Option<String>,
    /// Metrics seen so far, first-seen order.
    pub metrics: Vec<HelloMetric>,
    /// Latest parsed values (preview).
    pub last_sample: Option<Metrics>,
    hello_sent: bool,
    /// Id the host gave in `welcome`.
    pub welcomed: Option<String>,
}

fn line(msg: &Message) -> Option<String> {
    tlp::encode_line(msg).ok().map(|s| s.trim_end_matches('\n').to_string())
}

impl BridgeSession {
    /// A bridge for a port.
    pub fn new(
        bridge: Bridge,
        uid: String,
        id: Option<String>,
        name: Option<String>,
        board: Option<String>,
    ) -> Result<BridgeSession, String> {
        let parser = BridgeParser::new(&bridge)?;
        Ok(BridgeSession {
            bridge,
            parser,
            uid,
            id,
            name,
            board,
            metrics: Vec::new(),
            last_sample: None,
            hello_sent: false,
            welcomed: None,
        })
    }

    /// The bridge description.
    pub fn bridge(&self) -> &Bridge {
        &self.bridge
    }

    fn learn(&mut self, m: &Metrics) {
        for (k, v) in m {
            if self.metrics.len() < MAX_METRICS && !self.metrics.iter().any(|x| x.k == *k) {
                let unit = self
                    .bridge
                    .units
                    .as_ref()
                    .and_then(|u| u.get(k))
                    .map(|u| u.chars().take(12).collect());
                self.metrics.push(HelloMetric {
                    k: k.clone(),
                    u: unit,
                    kind: Some(kind_of(v)),
                    label: None,
                });
            }
        }
        self.last_sample = Some(m.clone());
    }

    /// The synthesised hello.
    pub fn hello(&self) -> Hello {
        let cmds: Vec<HelloCmd> = self
            .bridge
            .commands
            .iter()
            .flatten()
            .map(|c| HelloCmd {
                n: c.name.clone(),
                label: None,
                args: c.args.clone(),
            })
            .collect();
        Hello {
            v: Default::default(),
            uid: self.uid.clone(),
            id: self.id.clone(),
            name: self.name.as_ref().map(|n| n.chars().take(60).collect()),
            fw: Fw {
                name: "serial-bridge".into(),
                ver: "0".into(),
                build: None,
            },
            board: self.board.as_ref().map(|b| b.chars().take(60).collect()),
            mac: None,
            cn: None,
            metrics: Some(self.metrics.clone()),
            cmds: Some(cmds),
            max_line: None,
        }
    }

    /// A line from the host. Returns (lines to the host, text to write to the port).
    pub fn on_host_line(&mut self, text: &str) -> (Vec<String>, Vec<String>) {
        let mut to_host = Vec::new();
        let mut to_port = Vec::new();
        match tlp::decode_line(text) {
            Ok(Message::Challenge(_)) => {
                to_host.extend(line(&Message::Hello(self.hello())));
                self.hello_sent = true;
            }
            Ok(Message::Welcome(w)) => {
                self.welcomed = Some(w.id);
            }
            Ok(Message::Ping) => to_host.extend(line(&Message::Pong)),
            Ok(Message::Cmd(c)) => {
                let tpl = self.bridge.commands.iter().flatten().find(|b| b.name == c.name);
                let ack = match tpl {
                    Some(t) => {
                        to_port.push(fill_template(&t.send, c.args.as_ref(), t.args.as_ref()));
                        let mut r = serde_json::Map::new();
                        r.insert("unconfirmed".into(), json!(true));
                        Ack {
                            id: c.id,
                            ok: true,
                            result: Some(r),
                            err: None,
                        }
                    }
                    None => Ack {
                        id: c.id,
                        ok: false,
                        result: None,
                        err: Some(
                            format!("the bridge has no command {}", c.name)
                                .chars()
                                .take(120)
                                .collect(),
                        ),
                    },
                };
                to_host.extend(line(&Message::Ack(ack)));
            }
            Ok(Message::Cfg(c)) => {
                // A printing board has no interval to change; acknowledge so the host does not wait.
                to_host.extend(line(&Message::Ack(Ack {
                    id: c.id,
                    ok: true,
                    result: None,
                    err: None,
                })));
            }
            _ => {}
        }
        (to_host, to_port)
    }

    /// A line the board printed. Returns lines for the host (nothing before the host has welcomed us).
    pub fn on_port_line(&mut self, text: &str, ts: i64) -> Vec<String> {
        let parsed = self.parser.feed(text, ts);
        let mut out = Vec::new();
        for p in parsed {
            match p {
                Parsed::Tel(m, ts) => {
                    self.learn(&m);
                    if self.welcomed.is_some() {
                        let map: BTreeMap<String, Value> = m.into_iter().collect();
                        out.extend(line(&Message::Tel(Tel { ts: Some(ts), m: map })));
                    }
                }
                Parsed::Log(text, ts) => {
                    if self.welcomed.is_some() && !text.is_empty() {
                        out.extend(line(&Message::Log(Log {
                            ts: Some(ts),
                            lvl: twinlet_proto::model::LogLevel::Info,
                            msg: truncate_chars(&text, 500),
                        })));
                    }
                }
            }
        }
        out
    }
}

/// At most `n` characters.
pub fn truncate_chars(s: &str, n: usize) -> String {
    s.chars().take(n).collect()
}

/// Replace `{arg}` placeholders with the command's argument values.
pub fn fill_template(
    tpl: &str,
    args: Option<&serde_json::Map<String, serde_json::Value>>,
    types: Option<&BTreeMap<String, ArgType>>,
) -> String {
    let mut out = tpl.to_string();
    if let Some(args) = args {
        for (k, v) in args {
            // Booleans are written as 1/0, which every Arduino sketch can parse with `toInt()`.
            let text = match v {
                serde_json::Value::String(s) => s.clone(),
                serde_json::Value::Bool(b) => if *b { "1" } else { "0" }.to_string(),
                other => other.to_string(),
            };
            let _ = types.and_then(|t| t.get(k));
            out = out.replace(&format!("{{{k}}}"), &text);
        }
    }
    // Never let a template smuggle extra lines into the port.
    out.replace(['\n', '\r'], " ")
}

#[cfg(test)]
mod tests {
    use super::*;

    fn m(v: &[(&str, Value)]) -> Metrics {
        v.iter().map(|(k, v)| (k.to_string(), v.clone())).collect()
    }

    #[test]
    fn kv_forms() {
        let n = Value::Number;
        assert_eq!(
            parse_kv("temp=21.4 hum=40").unwrap(),
            m(&[("temp", n(21.4)), ("hum", n(40.0))])
        );
        assert_eq!(
            parse_kv("Temp: 21.4, Hum: 40 %").unwrap(),
            m(&[("temp", n(21.4)), ("hum", n(40.0))])
        );
        assert_eq!(
            parse_kv("Air temp = 21.4 C; door: open; led=on").unwrap(),
            m(&[
                ("air_temp", n(21.4)),
                ("door", Value::String("open".into())),
                ("led", Value::Bool(true))
            ])
        );
        assert!(parse_kv("hello world").is_none());
        assert!(parse_kv("ets Jul 29 2019 12:21:46").is_none());
        assert_eq!(parse_kv("rst:0x1").unwrap(), m(&[("rst", Value::String("0x1".into()))]));
    }

    #[test]
    fn csv_and_json() {
        let cols = vec!["temp".to_string(), "_".to_string(), "door".to_string()];
        assert_eq!(
            parse_csv("21.4,40,1", &cols).unwrap(),
            m(&[("temp", Value::Number(21.4)), ("door", Value::Number(1.0))])
        );
        assert!(parse_csv("a,b", &[]).is_none());
        assert_eq!(
            parse_json(r#"{"temp":21.4,"x":{"y":1}}"#).unwrap(),
            m(&[("temp", Value::Number(21.4))])
        );
        assert!(parse_json(r#"{"t":"tel","m":{"a":1}}"#).is_none());
    }

    #[test]
    fn template() {
        let args = serde_json::from_str::<serde_json::Map<_, _>>(r#"{"on":true}"#).unwrap();
        let mut types = BTreeMap::new();
        types.insert("on".to_string(), ArgType::Bool);
        assert_eq!(fill_template("LED {on}", Some(&args), Some(&types)), "LED 1");
    }

    #[test]
    fn uid_and_slug() {
        let u = UsbId {
            vid: "303a".into(),
            pid: "1001".into(),
            serial: Some("10:51:DB:1B:F9:98".into()),
            by_id: None,
        };
        assert_eq!(bridge_uid(Some(&u), "/dev/ttyACM0"), "usb-303a-1001-10:51:DB:1B:F9:98");
        assert_eq!(
            slug_id("usb-303a-1001-10:51:DB:1B:F9:98"),
            "usb-303a-1001-10-51-db-1b-f9-98"
        );
    }
}
