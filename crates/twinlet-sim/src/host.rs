// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT

//! The mock host: the host side of TLP, strict about what the device sends.
//!
//! Without a script it serves like a small daemon: challenge, hello, welcome, then pong to pings,
//! ping after silence, three bad lines within 60 s close the link with `bye{protocol}`, no hello within
//! 5 s closes it, and a newer session for the same `uid` replaces the old one (`bye{replaced}`). With a
//! key, a device must prove itself with `hello.mac` (as on the LAN) and gets `welcome.mac` back when it
//! sent `cn`. With a script ([`crate::script`]) it drives the device step by step and reports
//! PASS/FAIL, both on stdout and to the device in a final `bye`.

use std::collections::{HashMap, VecDeque};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde_json::{Value as Json, json};
use tokio::sync::oneshot;
use tokio::time::Instant;
use twinlet_proto::tlp::{self, Hello, Message, WelcomeState, auth};

use crate::link::Lines;
use crate::script::{self, Script, Step};

/// Settings of the mock host.
#[derive(Debug, Clone)]
pub struct HostOptions {
    /// Pairing key the device must prove (`hello.mac`); `None` trusts every device (loopback, cable).
    pub key: Option<[u8; 32]>,
    /// Fixed challenge nonce (tests); random per session otherwise.
    pub nonce: Option<String>,
    /// `welcome.time`; the wall clock otherwise.
    pub time: Option<i64>,
    /// `welcome.interval_ms`.
    pub interval_ms: i64,
    /// Serial link: repeat the challenge (every 2 s for 10 s, then every 30 s) and treat lines that do
    /// not start with `{` as monitor text instead of bad lines.
    pub serial: bool,
    /// Close when no hello arrives within this time.
    pub hello_timeout: Duration,
    /// Ping the device after this much silence.
    pub heartbeat: Duration,
    /// Close when the device does not answer a ping within this time.
    pub ping_timeout: Duration,
    /// `challenge.host`.
    pub host_name: Option<String>,
    /// Print the transcript on stdout (`>` host to device, `<` device to host, `~` monitor text).
    pub print: bool,
    /// Prefix for printed lines (several sessions at once).
    pub tag: String,
}

impl Default for HostOptions {
    fn default() -> Self {
        HostOptions {
            key: None,
            nonce: None,
            time: None,
            interval_ms: 5000,
            serial: false,
            hello_timeout: Duration::from_secs(5),
            heartbeat: Duration::from_secs(15),
            ping_timeout: Duration::from_secs(5),
            host_name: Some("twinlet-sim".into()),
            print: false,
            tag: String::new(),
        }
    }
}

/// Direction of a transcript line.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Dir {
    /// Host to device.
    ToDevice,
    /// Device to host (TLP or a line that failed to parse).
    FromDevice,
    /// Non-TLP text on a serial link (boot noise, `Serial.println`).
    Text,
}

/// What happened in one session.
#[derive(Debug, Clone, Default)]
pub struct Report {
    /// Every line in order.
    pub transcript: Vec<(Dir, String)>,
    /// Failed checks, in words. Empty = passed.
    pub failures: Vec<String>,
    /// Checks that passed.
    pub checks: usize,
    /// The device's hello.
    pub hello: Option<Hello>,
    /// Whether the device said bye.
    pub device_bye: bool,
}

impl Report {
    /// True when nothing failed.
    pub fn passed(&self) -> bool {
        self.failures.is_empty()
    }

    /// The `t` of each TLP line in order, with `H`/`D` for the direction (monitor text left out).
    pub fn order(&self) -> Vec<String> {
        self.transcript
            .iter()
            .filter(|(d, _)| *d != Dir::Text)
            .filter_map(|(d, l)| {
                let v: Json = serde_json::from_str(l).ok()?;
                let t = v.get("t")?.as_str()?.to_string();
                Some(format!("{} {t}", if *d == Dir::ToDevice { "H" } else { "D" }))
            })
            .collect()
    }
}

/// Live sessions by device uid, so that a newer session replaces an older one.
#[derive(Default, Clone)]
pub struct Registry(Arc<Mutex<HashMap<String, Live>>>);

/// A live session: its number and how to tell it that it was replaced.
type Live = (u64, oneshot::Sender<()>);

static NEXT_SESSION: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);

// Short-lived, one at a time: boxing the message would only complicate the matches.
#[allow(clippy::large_enum_variant)]
enum Ev {
    Msg(Message, Json),
    Text,
    Bad(String),
    TooManyBad,
    Timeout,
    Closed,
    Replaced,
}

struct Sess<'a> {
    link: Lines,
    o: &'a HostOptions,
    r: Report,
    bad: VecDeque<Instant>,
    last_rx: Instant,
    replaced: Option<oneshot::Receiver<()>>,
    session_no: u64,
}

impl<'a> Sess<'a> {
    fn print(&self, prefix: &str, line: &str) {
        if self.o.print {
            println!("{}{prefix} {line}", self.o.tag);
        }
    }

    async fn send(&mut self, v: &Json) -> bool {
        let line = v.to_string();
        self.print(">", &line);
        self.r.transcript.push((Dir::ToDevice, line.clone()));
        self.link.tx.send(line).await.is_ok()
    }

    async fn bye(&mut self, reason: &str, msg: Option<String>) {
        let mut v = json!({"t": "bye", "reason": reason});
        if let Some(m) = msg {
            v["msg"] = Json::String(m.chars().take(120).collect());
        }
        let _ = self.send(&v).await;
    }

    fn fail(&mut self, what: String) {
        self.print("!", &format!("FAIL {what}"));
        self.r.failures.push(what);
    }

    /// Next event before `deadline`.
    async fn next(&mut self, deadline: Instant) -> Ev {
        enum Got {
            Line(Option<String>),
            Timeout,
            Replaced,
        }
        let got = {
            let rx = &mut self.link.rx;
            let rep = &mut self.replaced;
            tokio::select! {
                l = rx.recv() => Got::Line(l),
                _ = tokio::time::sleep_until(deadline) => Got::Timeout,
                _ = async {
                    match rep {
                        Some(r) => { let _ = r.await; }
                        None => std::future::pending::<()>().await,
                    }
                } => Got::Replaced,
            }
        };
        let line = match got {
            Got::Line(l) => l,
            Got::Timeout => return Ev::Timeout,
            Got::Replaced => {
                self.replaced = None;
                return Ev::Replaced;
            }
        };
        let Some(line) = line else { return Ev::Closed };
        self.last_rx = Instant::now();
        if self.o.serial && !line.trim_start().starts_with('{') {
            self.print("~", &line);
            self.r.transcript.push((Dir::Text, line));
            return Ev::Text;
        }
        self.print("<", &line);
        self.r.transcript.push((Dir::FromDevice, line.clone()));
        let max = if self.o.serial {
            tlp::MAX_LINE_SERIAL
        } else {
            tlp::MAX_LINE_HOST
        };
        let res = if line.len() > max {
            Err(format!("line longer than {max} bytes"))
        } else {
            tlp::decode_line(&line).map_err(|e| e.to_string())
        };
        match res {
            Ok(Message::Unknown(_)) => Ev::Text,
            Ok(m) => {
                let v = serde_json::from_str(&line).unwrap_or(Json::Null);
                Ev::Msg(m, v)
            }
            Err(e) => {
                let now = Instant::now();
                self.bad.push_back(now);
                while self
                    .bad
                    .front()
                    .is_some_and(|t| now.duration_since(*t) > Duration::from_secs(60))
                {
                    self.bad.pop_front();
                }
                if self.bad.len() >= 3 {
                    Ev::TooManyBad
                } else {
                    Ev::Bad(e)
                }
            }
        }
    }

    async fn handshake(
        &mut self,
        interval_ms: Option<i64>,
        time: Option<i64>,
        state: WelcomeState,
        id: Option<String>,
        registry: Option<&Registry>,
    ) -> Result<(), String> {
        let nonce = self.o.nonce.clone().unwrap_or_else(auth::new_nonce);
        let mut ch = json!({"t": "challenge", "v": 1, "nonce": nonce});
        if let Some(h) = &self.o.host_name {
            ch["host"] = Json::String(h.chars().take(40).collect());
        }
        if !self.send(&ch).await {
            return Err("the link closed before the challenge".into());
        }
        let started = Instant::now();
        let mut next_repeat = started + Duration::from_secs(2);
        let give_up = started + self.o.hello_timeout;
        let hello = loop {
            let deadline = if self.o.serial {
                next_repeat.min(give_up)
            } else {
                give_up
            };
            match self.next(deadline).await {
                Ev::Msg(Message::Hello(h), _) => break h,
                Ev::Msg(m, _) => {
                    return Err(format!(
                        "expected hello as the device's first message, got {}",
                        m.type_name()
                    ));
                }
                Ev::Text => continue,
                Ev::Bad(e) => {
                    if !self.o.serial {
                        self.fail(format!("bad line before hello: {e}"));
                    }
                }
                Ev::TooManyBad => {
                    self.bye("protocol", None).await;
                    return Err("three bad lines within 60 s".into());
                }
                Ev::Timeout if Instant::now() >= give_up => {
                    return Err(format!("no hello within {} s", self.o.hello_timeout.as_secs()));
                }
                Ev::Timeout => {
                    // Serial: the board may have been booting; ask again.
                    let every = if Instant::now() < started + Duration::from_secs(10) {
                        2
                    } else {
                        30
                    };
                    next_repeat = Instant::now() + Duration::from_secs(every);
                    if !self.send(&ch).await {
                        return Err("the link closed".into());
                    }
                }
                Ev::Closed => return Err("the device closed the link before hello".into()),
                Ev::Replaced => return Err("replaced".into()),
            }
        };
        self.r.checks += 1;
        let mut welcome_mac = None;
        if let Some(key) = &self.o.key {
            match &hello.mac {
                Some(mac) if auth::verify_hello_mac(key, &nonce, &hello.uid, mac) => {
                    self.r.checks += 1;
                    welcome_mac = hello.cn.as_ref().map(|cn| auth::host_mac(key, cn, &nonce));
                }
                Some(_) => {
                    self.bye("auth", None).await;
                    return Err("hello.mac does not verify with the pairing key".into());
                }
                None => {
                    self.bye("auth", None).await;
                    return Err("hello has no mac, but this host requires the pairing key".into());
                }
            }
        }
        if let Some(reg) = registry {
            let (tx, rx) = oneshot::channel();
            let old = reg
                .0
                .lock()
                .map(|mut m| m.insert(hello.uid.clone(), (self.session_no, tx)))
                .unwrap_or(None);
            if let Some((_, old_tx)) = old {
                let _ = old_tx.send(());
            }
            self.replaced = Some(rx);
        }
        let id = id.or_else(|| hello.id.clone()).unwrap_or_else(|| slug(&hello.uid));
        let mut w = json!({
            "t": "welcome", "v": 1, "id": id,
            "time": time.or(self.o.time).unwrap_or_else(now_ms),
            "interval_ms": interval_ms.unwrap_or(self.o.interval_ms),
            "state": if state == WelcomeState::Approved { "approved" } else { "pending" },
        });
        if let Some(m) = welcome_mac {
            w["mac"] = Json::String(m);
        }
        self.r.hello = Some(hello);
        if !self.send(&w).await {
            return Err("the link closed before welcome".into());
        }
        Ok(())
    }

    /// Wait for a message of type `t` matching `want`. Background messages are allowed in between.
    async fn expect(&mut self, t: &str, want: Option<&Json>, within: Duration) -> Result<(), String> {
        let deadline = Instant::now() + within;
        loop {
            match self.next(deadline).await {
                Ev::Msg(m, v) if m.type_name() == t => {
                    if let Some(w) = want
                        && !script::subset(w, &v)
                    {
                        // A background message that does not match yet (e.g. a tel sent before the
                        // state changed) is skipped; any other mismatch fails at once.
                        if matches!(m, Message::Tel(_) | Message::Log(_) | Message::Pong) {
                            continue;
                        }
                        return Err(format!("{t} does not contain {w}: {v}"));
                    }
                    if let Message::Bye(_) = m {
                        self.r.device_bye = true;
                    }
                    return Ok(());
                }
                Ev::Msg(Message::Ping, _) => {
                    let _ = self.send(&json!({"t": "pong"})).await;
                }
                Ev::Msg(Message::Tel(_) | Message::Log(_) | Message::Pong, _) | Ev::Text => {}
                Ev::Msg(Message::Bye(_), v) => {
                    self.r.device_bye = true;
                    return Err(format!("the device said bye while waiting for {t}: {v}"));
                }
                Ev::Msg(m, v) => return Err(format!("expected {t}, got {}: {v}", m.type_name())),
                Ev::Bad(e) => return Err(format!("bad line while waiting for {t}: {e}")),
                Ev::TooManyBad => {
                    self.bye("protocol", None).await;
                    return Err("three bad lines within 60 s".into());
                }
                Ev::Timeout => return Err(format!("no {t} within {} ms", within.as_millis())),
                Ev::Closed => return Err(format!("the device closed the link while waiting for {t}")),
                Ev::Replaced => return Err("replaced by a newer session".into()),
            }
        }
    }

    async fn sleep(&mut self, d: Duration) -> Result<(), String> {
        let deadline = Instant::now() + d;
        loop {
            match self.next(deadline).await {
                Ev::Timeout => return Ok(()),
                Ev::Msg(Message::Ping, _) => {
                    let _ = self.send(&json!({"t": "pong"})).await;
                }
                Ev::Msg(Message::Bye(_), _) => {
                    self.r.device_bye = true;
                    return Err("the device said bye".into());
                }
                Ev::Msg(..) | Ev::Text => {}
                Ev::Bad(e) => return Err(format!("bad line: {e}")),
                Ev::TooManyBad => {
                    self.bye("protocol", None).await;
                    return Err("three bad lines within 60 s".into());
                }
                Ev::Closed => return Err("the device closed the link".into()),
                Ev::Replaced => return Err("replaced by a newer session".into()),
            }
        }
    }

    /// No script: serve until the link ends.
    async fn serve(&mut self) {
        let mut ping_at: Option<Instant> = None;
        loop {
            let deadline = match ping_at {
                Some(t) => t + self.o.ping_timeout,
                None => self.last_rx + self.o.heartbeat,
            };
            match self.next(deadline).await {
                Ev::Msg(m, _) => {
                    ping_at = None;
                    match m {
                        Message::Ping => {
                            let _ = self.send(&json!({"t": "pong"})).await;
                        }
                        Message::Bye(_) => {
                            self.r.device_bye = true;
                            return;
                        }
                        Message::Hello(_) => self.fail("a second hello in one session".into()),
                        _ => {}
                    }
                }
                Ev::Text => ping_at = None,
                Ev::Bad(_) => {}
                Ev::TooManyBad => {
                    self.bye("protocol", None).await;
                    return;
                }
                Ev::Timeout => {
                    if ping_at.is_some() {
                        // Silence after a ping: the link is dead.
                        return;
                    }
                    ping_at = Some(Instant::now());
                    if !self.send(&json!({"t": "ping"})).await {
                        return;
                    }
                }
                Ev::Closed => return,
                Ev::Replaced => {
                    self.bye("replaced", None).await;
                    return;
                }
            }
        }
    }
}

/// Run one session on an open link.
pub async fn session(link: Lines, o: &HostOptions, script: Option<&Script>, registry: Option<&Registry>) -> Report {
    let mut s = Sess {
        link,
        o,
        r: Report::default(),
        bad: VecDeque::new(),
        last_rx: Instant::now(),
        replaced: None,
        session_no: NEXT_SESSION.fetch_add(1, std::sync::atomic::Ordering::Relaxed),
    };
    match script {
        None => match s.handshake(None, None, WelcomeState::Approved, None, registry).await {
            Ok(()) => s.serve().await,
            Err(e) => s.fail(e),
        },
        Some(sc) => {
            let mut failed = None;
            for l in &sc.steps {
                let res = match &l.step {
                    Step::Handshake {
                        interval_ms,
                        time,
                        state,
                        id,
                    } => s.handshake(*interval_ms, *time, *state, id.clone(), registry).await,
                    Step::Expect { t, subset, within_ms } => {
                        s.expect(t, subset.as_ref(), Duration::from_millis(*within_ms)).await
                    }
                    Step::Send(v) => {
                        if s.send(v).await {
                            Ok(())
                        } else {
                            Err("the link closed".into())
                        }
                    }
                    Step::Sleep(ms) => s.sleep(Duration::from_millis(*ms)).await,
                };
                match res {
                    Ok(()) => s.r.checks += 1,
                    Err(e) => {
                        let what = if l.line == 0 {
                            format!("handshake: {e}")
                        } else {
                            format!("line {}: {e}", l.line)
                        };
                        s.fail(what.clone());
                        failed = Some(what);
                        break;
                    }
                }
            }
            if !s.r.device_bye {
                let msg = match &failed {
                    None => format!("PASS {}: {} checks", sc.name, s.r.checks),
                    Some(f) => format!("FAIL {}: {f}", sc.name),
                };
                s.bye("other", Some(msg)).await;
            }
            // Keep reading briefly so the device can see the bye before the link closes.
            if failed.is_none() && !s.r.device_bye {
                let _ = tokio::time::timeout(Duration::from_millis(300), s.link.rx.recv()).await;
            }
        }
    }
    if let Some(reg) = registry
        && let Some(h) = &s.r.hello
        && let Ok(mut m) = reg.0.lock()
        && m.get(&h.uid).is_some_and(|(n, _)| *n == s.session_no)
    {
        m.remove(&h.uid);
    }
    let summary = if s.r.passed() {
        format!("PASS {} checks", s.r.checks)
    } else {
        format!("FAIL {}", s.r.failures.join("; "))
    };
    s.print("=", &summary);
    s.r
}

/// Accept devices on a TCP listener and run a session for each, concurrently (newer sessions for
/// the same uid replace older ones). Stops after `max_sessions` sessions have finished (0 = never)
/// or when `stop` resolves; returns true when every finished session passed.
pub async fn serve_tcp(
    listener: tokio::net::TcpListener,
    o: HostOptions,
    script: Option<Arc<Script>>,
    max_sessions: usize,
    stop: impl std::future::Future<Output = ()>,
) -> bool {
    let registry = Registry::default();
    let (done_tx, mut done_rx) = tokio::sync::mpsc::channel::<bool>(64);
    let (mut started, mut finished, mut all_ok) = (0usize, 0usize, true);
    tokio::pin!(stop);
    loop {
        tokio::select! {
            acc = listener.accept(), if max_sessions == 0 || started < max_sessions => {
                let Ok((stream, _)) = acc else { continue };
                started += 1;
                let mut so = o.clone();
                if max_sessions != 1 {
                    so.tag = format!("[{started}] ");
                }
                let reg = registry.clone();
                let sc = script.clone();
                let tx = done_tx.clone();
                tokio::spawn(async move {
                    let l = crate::link::tcp(stream, tlp::MAX_LINE_HOST);
                    let r = session(l, &so, sc.as_deref(), Some(&reg)).await;
                    let _ = tx.send(r.passed()).await;
                });
            }
            Some(ok) = done_rx.recv() => {
                finished += 1;
                all_ok &= ok;
                if max_sessions != 0 && finished >= max_sessions {
                    break;
                }
            }
            _ = &mut stop => break,
        }
    }
    all_ok
}

/// A registry id from a uid: lowercase, other characters become `-`, at most 40 characters.
pub fn slug(uid: &str) -> String {
    let mut s: String = uid
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() {
                c.to_ascii_lowercase()
            } else {
                '-'
            }
        })
        .collect();
    while s.starts_with('-') {
        s.remove(0);
    }
    s.truncate(40);
    if s.is_empty() { "device".into() } else { s }
}

/// Unix milliseconds now.
pub fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn slugs() {
        assert_eq!(slug("ESP32-A1B2C3"), "esp32-a1b2c3");
        assert_eq!(slug("usb:303a.1001"), "usb-303a-1001");
        assert_eq!(slug("__x"), "x");
    }
}
