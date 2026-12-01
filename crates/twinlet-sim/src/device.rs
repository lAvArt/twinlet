// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT

//! The simulated device: a TLP client driven by a `SimSpec`.
//!
//! It answers `challenge` with `hello`, sends `tel` at the interval the host asks for, applies
//! commands to its state variables and acknowledges them when they have finished, answers `cfg`,
//! `ping` and `bye`, keeps the link alive (ping after 15 s of silence, reconnect after 45 s on TCP),
//! and reconnects with exponential back-off (1, 2, 4 ... 30 s, with jitter). Faults from the spec and
//! from `inject` (latency, periodic drops, skipped ticks, failing commands, disconnect, freeze,
//! garbage) make it misbehave on purpose.

use std::collections::BTreeMap;
use std::future::Future;
use std::path::Path;
use std::sync::Arc;
use std::time::Duration;

use serde_json::{Map, Value as Json};
use tokio::sync::mpsc;
use tokio::time::Instant;
use twinlet_proto::model::{LogLevel, MetricKind, SimCommand, SimSpec, Value};
use twinlet_proto::tlp::{self, Ack, Bye, ByeReason, Fw, Hello, Log, Message, Tel, WelcomeState, auth};

use crate::link::Lines;
use crate::signal::{Generator, Rng};
use crate::spec;

/// How the device behaves beyond what the spec says.
#[derive(Clone)]
pub struct DeviceOptions {
    /// Pairing key. With a key, `hello` carries `mac` and `cn`, and `welcome.mac` is verified.
    pub key: Option<[u8; 32]>,
    /// Fixed device nonce (tests); random per connection otherwise.
    pub cn: Option<String>,
    /// `hello.board`.
    pub board: Option<String>,
    /// `hello.max_line`.
    pub max_line: Option<i64>,
    /// Send `log{info, "<name> ready"}` right after the first `tel` of a session.
    pub ready_log: bool,
    /// Serial link: never closed for silence (a cable has no connection to lose).
    pub serial: bool,
    /// Send `ping` after this much silence from the host.
    pub heartbeat: Duration,
    /// Close and reconnect after this much silence (TCP only).
    pub silence_close: Duration,
    /// Directory relative replay files are resolved against.
    pub base_dir: Option<std::path::PathBuf>,
    /// Receives what happens, for `--events` output and tests.
    pub events: Option<Arc<dyn Fn(SimEvent) + Send + Sync>>,
}

impl Default for DeviceOptions {
    fn default() -> Self {
        DeviceOptions {
            key: None,
            cn: None,
            board: None,
            max_line: None,
            ready_log: true,
            serial: false,
            heartbeat: Duration::from_secs(15),
            silence_close: Duration::from_secs(45),
            base_dir: None,
            events: None,
        }
    }
}

/// Something the device did, reported to the supervisor.
#[derive(Debug, Clone, PartialEq)]
pub enum SimEvent {
    /// A link is open.
    Connected {
        /// Peer description.
        peer: String,
    },
    /// The host answered `hello`.
    Welcome {
        /// Registry id the host assigned.
        id: String,
        /// `approved` or `pending`.
        state: String,
    },
    /// The host sent a pairing key (path 2); the device uses it from now on. The key itself is never reported.
    Paired,
    /// The link ended.
    Disconnected {
        /// Why, in words.
        reason: String,
    },
    /// Waiting before the next attempt.
    Retry {
        /// Seconds until the next attempt.
        in_s: f64,
    },
}

impl SimEvent {
    /// As one JSON object (the `--events` line format).
    pub fn to_json(&self) -> Json {
        match self {
            SimEvent::Connected { peer } => serde_json::json!({"event": "connected", "peer": peer}),
            SimEvent::Welcome { id, state } => serde_json::json!({"event": "welcome", "id": id, "state": state}),
            SimEvent::Paired => serde_json::json!({"event": "paired"}),
            SimEvent::Disconnected { reason } => serde_json::json!({"event": "disconnected", "reason": reason}),
            SimEvent::Retry { in_s } => serde_json::json!({"event": "retry", "in_s": in_s}),
        }
    }
}

/// `sim.inject` faults.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Fault {
    /// Say `bye{reboot}` and stay away for the duration.
    Disconnect,
    /// Stop answering and sending anything for the duration (the host should time the link out).
    Freeze,
    /// Send a line that is not TLP with every telemetry tick for the duration.
    Garbage,
}

/// Instructions from the supervisor while running.
#[derive(Debug, Clone, PartialEq)]
pub enum Control {
    /// `sim.inject`: force metric values and/or cause a fault for `for_s` seconds.
    Inject {
        /// Metric key to forced value.
        set: BTreeMap<String, Value>,
        /// Fault to cause.
        fault: Option<Fault>,
        /// Duration in seconds.
        for_s: f64,
    },
    /// Say `bye{shutdown}` and stop.
    Stop,
}

impl Control {
    /// Parse one control line: the params of `sim.inject` (`sim_id` is ignored), or `{"stop":true}`.
    pub fn parse(line: &str) -> Result<Control, String> {
        let v: Json = serde_json::from_str(line).map_err(|e| format!("not JSON: {e}"))?;
        let o = v.as_object().ok_or("a control line must be a JSON object")?;
        if o.get("stop").and_then(Json::as_bool) == Some(true) {
            return Ok(Control::Stop);
        }
        let o = o.get("inject").and_then(Json::as_object).unwrap_or(o);
        let mut set = BTreeMap::new();
        if let Some(s) = o.get("set") {
            let s = s.as_object().ok_or("set must be an object")?;
            for (k, v) in s {
                let val: Value = serde_json::from_value(v.clone())
                    .map_err(|_| format!("set.{k} must be a number, boolean or short string"))?;
                set.insert(k.clone(), val);
            }
        }
        let fault = match o.get("fault").and_then(Json::as_str) {
            None => None,
            Some("disconnect") => Some(Fault::Disconnect),
            Some("freeze") => Some(Fault::Freeze),
            Some("garbage") => Some(Fault::Garbage),
            Some(other) => return Err(format!("unknown fault {other:?}")),
        };
        let for_s = o.get("for_s").and_then(Json::as_f64).unwrap_or(30.0);
        if !(0.0..=3600.0).contains(&for_s) {
            return Err("for_s must be between 0 and 3600".into());
        }
        if set.is_empty() && fault.is_none() {
            return Err("nothing to do: give set, fault or stop".into());
        }
        Ok(Control::Inject { set, fault, for_s })
    }
}

/// How a session ended.
#[derive(Debug, Clone, PartialEq)]
pub enum SessionEnd {
    /// The link closed or timed out; reconnect with back-off.
    Closed(String),
    /// Deliberately away (fault or periodic drop); reconnect after exactly this long.
    Away(Duration),
    /// The host replaced this session with a newer one for the same device; do not fight it.
    Replaced,
    /// Stop was requested.
    Stopped,
}

enum Phase {
    AwaitChallenge,
    AwaitWelcome { nonce: String, cn: Option<String> },
    Online,
}

struct Pending {
    at: Instant,
    msg: Message,
    /// State changes to apply when the message is sent (a command finishing).
    apply: Option<BTreeMap<String, Value>>,
}

/// The device and everything that survives a reconnect.
pub struct SimDevice {
    spec: SimSpec,
    opts: DeviceOptions,
    uid: String,
    metrics: Vec<(String, MetricKind, Generator)>,
    state: BTreeMap<String, Value>,
    overrides: BTreeMap<String, (Value, Instant)>,
    freeze_until: Option<Instant>,
    garbage_until: Option<Instant>,
    away_until: Option<Instant>,
    rng: Rng,
    start: Instant,
    time_scale: f64,
    key: Option<[u8; 32]>,
}

impl SimDevice {
    /// A device for a validated spec.
    pub fn new(spec: SimSpec, opts: DeviceOptions) -> SimDevice {
        let seed = spec.seed.unwrap_or(1);
        let base = opts.base_dir.clone();
        let metrics = spec
            .metrics
            .iter()
            .enumerate()
            .map(|(i, m)| {
                (
                    m.key.clone(),
                    spec::metric_kind(m),
                    Generator::new(
                        &m.signal,
                        seed,
                        &format!("metrics[{i}]"),
                        base.as_deref().map(Path::new),
                    ),
                )
            })
            .collect();
        SimDevice {
            uid: spec::uid(&spec),
            state: spec.state.clone().unwrap_or_default(),
            time_scale: spec.time_scale.filter(|t| *t > 0.0).unwrap_or(1.0),
            rng: Rng::derived(seed, "faults"),
            key: opts.key,
            metrics,
            overrides: BTreeMap::new(),
            freeze_until: None,
            garbage_until: None,
            away_until: None,
            start: Instant::now(),
            spec,
            opts,
        }
    }

    /// The hardware id in `hello`.
    pub fn uid(&self) -> &str {
        &self.uid
    }

    /// Current state variables.
    pub fn state(&self) -> &BTreeMap<String, Value> {
        &self.state
    }

    fn emit(&self, e: SimEvent) {
        if let Some(f) = &self.opts.events {
            f(e);
        }
    }

    /// One telemetry sample at the current simulated time.
    pub fn sample(&mut self) -> BTreeMap<String, Value> {
        let now = Instant::now();
        let t = now.duration_since(self.start).as_secs_f64() * self.time_scale;
        self.overrides.retain(|_, (_, until)| *until > now);
        let mut m = BTreeMap::new();
        for (key, kind, g) in &mut self.metrics {
            let v = g.eval(t, &self.state);
            let v = match self.overrides.get(key.as_str()) {
                Some((forced, _)) => forced.clone(),
                None => spec::coerce(v, *kind),
            };
            if let Value::Number(n) = v
                && !n.is_finite()
            {
                continue;
            }
            m.insert(key.clone(), v);
        }
        m
    }

    /// Apply a control instruction that does not need the link. Returns true for Stop.
    fn control(&mut self, c: &Control) -> Option<SessionEnd> {
        match c {
            Control::Stop => Some(SessionEnd::Stopped),
            Control::Inject { set, fault, for_s } => {
                let until = Instant::now() + Duration::from_secs_f64(*for_s);
                for (k, v) in set {
                    self.overrides.insert(k.clone(), (v.clone(), until));
                }
                match fault {
                    Some(Fault::Freeze) => self.freeze_until = Some(until),
                    Some(Fault::Garbage) => self.garbage_until = Some(until),
                    Some(Fault::Disconnect) => {
                        self.away_until = Some(until);
                        return Some(SessionEnd::Away(Duration::from_secs_f64(*for_s)));
                    }
                    None => {}
                }
                None
            }
        }
    }

    fn hello(&self, nonce: &str, cn: &Option<String>) -> Message {
        let fw = self.spec.firmware.as_ref();
        Message::Hello(Hello {
            v: Default::default(),
            uid: self.uid.clone(),
            id: Some(self.spec.id.clone()),
            name: Some(self.spec.name.chars().take(60).collect()),
            fw: Fw {
                name: fw.map(|f| f.name.clone()).unwrap_or_else(|| "twinlet-sim".into()),
                ver: fw
                    .map(|f| f.ver.clone())
                    .unwrap_or_else(|| twinlet_proto::VERSION.into()),
                build: fw.and_then(|f| f.build.clone()),
            },
            board: self.opts.board.clone(),
            mac: self.key.map(|k| auth::hello_mac(&k, nonce, &self.uid)),
            cn: cn.clone(),
            metrics: Some(spec::hello_metrics(&self.spec)),
            cmds: Some(spec::hello_cmds(&self.spec)),
            max_line: self.opts.max_line,
        })
    }

    fn command(&mut self, cmd: &tlp::Cmd) -> (Duration, Ack, Option<BTreeMap<String, Value>>) {
        let latency = Duration::from_millis(self.latency_ms());
        let fail = |id: &str, why: String| Ack {
            id: id.to_string(),
            ok: false,
            result: None,
            err: Some(why.chars().take(120).collect()),
        };
        let Some(def): Option<SimCommand> = self
            .spec
            .commands
            .iter()
            .flatten()
            .find(|c| c.name == cmd.name)
            .cloned()
        else {
            return (latency, fail(&cmd.id, format!("unknown command {}", cmd.name)), None);
        };
        if let Err(why) = spec::check_args(def.args.as_ref(), cmd.args.as_ref()) {
            return (latency, fail(&cmd.id, why), None);
        }
        let ttl = Duration::from_millis(cmd.ttl_ms.unwrap_or(10_000).max(100) as u64);
        if latency > ttl {
            return (
                ttl,
                fail(&cmd.id, "could not start the command within ttl_ms".into()),
                None,
            );
        }
        let took = latency + Duration::from_millis(def.delay_ms.unwrap_or(0).max(0) as u64);
        if self.rng.chance(def.fail_rate.unwrap_or(0.0)) {
            return (took, fail(&cmd.id, "simulated failure (fail_rate)".into()), None);
        }
        let mut changes = BTreeMap::new();
        for (k, v) in def.set.iter().flatten() {
            let val = match v.as_str().and_then(|s| s.strip_prefix("$args.")) {
                Some(arg) => cmd
                    .args
                    .as_ref()
                    .and_then(|a| a.get(arg))
                    .cloned()
                    .unwrap_or(Json::Null),
                None => v.clone(),
            };
            if let Ok(val) = serde_json::from_value::<Value>(val) {
                changes.insert(k.clone(), val);
            }
        }
        let result = if changes.is_empty() {
            None
        } else {
            let mut r = Map::new();
            for (k, v) in &changes {
                r.insert(k.clone(), serde_json::to_value(v).unwrap_or(Json::Null));
            }
            Some(r)
        };
        (
            took,
            Ack {
                id: cmd.id.clone(),
                ok: true,
                result,
                err: None,
            },
            Some(changes),
        )
    }

    fn latency_ms(&self) -> u64 {
        self.spec.faults.as_ref().and_then(|f| f.latency_ms).unwrap_or(0).max(0) as u64
    }

    /// Run one session over an open link until it ends.
    pub async fn session(&mut self, link: Lines, ctl: &mut mpsc::Receiver<Control>) -> SessionEnd {
        let Lines { mut rx, tx, peer } = link;
        self.emit(SimEvent::Connected { peer });
        let send = |m: &Message| {
            let line = tlp::encode_line(m).map(|mut s| {
                s.pop();
                s
            });
            let tx = tx.clone();
            async move {
                match line {
                    Ok(l) => tx.send(l).await.is_ok(),
                    Err(_) => true,
                }
            }
        };

        let mut phase = Phase::AwaitChallenge;
        let mut queue: Vec<Pending> = Vec::new();
        let mut interval = Duration::from_millis(self.spec.interval_ms.unwrap_or(2000).max(100) as u64);
        let mut next_tel: Option<Instant> = None;
        let mut time_base: Option<(i64, Instant)> = None;
        let mut last_rx = Instant::now();
        let mut ping_sent = false;
        let mut said_ready = false;
        let faults = self.spec.faults.clone().unwrap_or_default();
        let drop_every = faults.drop_every_s.filter(|s| *s > 0.0).map(Duration::from_secs_f64);
        let reconnect_after = Duration::from_secs_f64(faults.reconnect_after_s.unwrap_or(3.0).max(0.0));
        let mut next_drop: Option<Instant> = None;
        let mut ctl_open = true;

        let end = loop {
            let now = Instant::now();
            let frozen = self.freeze_until.is_some_and(|u| u > now);
            let mut wake = now + Duration::from_secs(3600);
            for at in [
                next_tel,
                next_drop,
                queue.iter().map(|p| p.at).min(),
                self.freeze_until.filter(|u| *u > now),
            ]
            .into_iter()
            .flatten()
            {
                wake = wake.min(at);
            }
            if !frozen {
                wake = wake.min(
                    last_rx
                        + if ping_sent {
                            self.opts.silence_close
                        } else {
                            self.opts.heartbeat
                        },
                );
            }

            tokio::select! {
                line = rx.recv() => {
                    let Some(line) = line else { break SessionEnd::Closed("the host closed the link".into()) };
                    if self.freeze_until.is_some_and(|u| u > Instant::now()) {
                        continue;
                    }
                    last_rx = Instant::now();
                    ping_sent = false;
                    let msg = match tlp::decode_line(&line) {
                        Ok(m) => m,
                        Err(_) => continue, // Not TLP: ignore, as the protocol says.
                    };
                    match msg {
                        Message::Challenge(c) => {
                            // A new challenge (also while online) restarts the handshake: the host
                            // reopened the port or lost the session.
                            let cn = self.key.map(|_| self.opts.cn.clone().unwrap_or_else(auth::new_nonce));
                            let hello = self.hello(&c.nonce, &cn);
                            queue.push(Pending { at: Instant::now() + Duration::from_millis(self.latency_ms()), msg: hello, apply: None });
                            phase = Phase::AwaitWelcome { nonce: c.nonce, cn };
                            next_tel = None;
                        }
                        Message::Welcome(w) => {
                            if let Phase::AwaitWelcome { nonce, cn: Some(cn) } = &phase
                                && let (Some(key), Some(mac)) = (self.key, &w.mac)
                                && !auth::verify_host_mac(&key, cn, nonce, mac)
                            {
                                let _ = send(&Message::Bye(Bye { reason: ByeReason::Auth, back_in_s: None, msg: Some("host proof did not verify".into()) })).await;
                                break SessionEnd::Closed("the host's welcome.mac did not verify".into());
                            }
                            if matches!(phase, Phase::AwaitChallenge) {
                                continue;
                            }
                            if let Some(k) = &w.key {
                                match auth::decode_key(k) {
                                    Ok(k) => {
                                        self.key = Some(k);
                                        self.emit(SimEvent::Paired);
                                    }
                                    Err(_) => tracing::warn!("ignoring a welcome.key that is not 32 bytes of base64url"),
                                }
                            }
                            interval = Duration::from_millis(w.interval_ms.max(100) as u64);
                            time_base = Some((w.time, Instant::now()));
                            let state = match w.state { WelcomeState::Approved => "approved", WelcomeState::Pending => "pending" };
                            self.emit(SimEvent::Welcome { id: w.id.clone(), state: state.into() });
                            if !matches!(phase, Phase::Online) {
                                phase = Phase::Online;
                                next_tel = Some(Instant::now());
                                if next_drop.is_none() {
                                    next_drop = drop_every.map(|d| Instant::now() + d);
                                }
                            }
                        }
                        Message::Cmd(c) if matches!(phase, Phase::Online) => {
                            let (took, ack, changes) = self.command(&c);
                            queue.push(Pending { at: Instant::now() + took, msg: Message::Ack(ack), apply: changes });
                        }
                        Message::Cfg(c) if matches!(phase, Phase::Online) => {
                            if let Some(ms) = c.interval_ms {
                                interval = Duration::from_millis(ms.max(100) as u64);
                                next_tel = Some(Instant::now() + interval);
                            }
                            let ack = Ack { id: c.id, ok: true, result: None, err: None };
                            queue.push(Pending { at: Instant::now() + Duration::from_millis(self.latency_ms()), msg: Message::Ack(ack), apply: None });
                        }
                        Message::Ping => {
                            queue.push(Pending { at: Instant::now() + Duration::from_millis(self.latency_ms()), msg: Message::Pong, apply: None });
                        }
                        Message::Bye(b) => {
                            if b.reason == ByeReason::Replaced {
                                break SessionEnd::Replaced;
                            }
                            break SessionEnd::Closed(format!("the host said bye ({})", bye_reason(b.reason)));
                        }
                        _ => {} // Anything else before welcome, or unknown: ignore.
                    }
                }
                c = ctl.recv(), if ctl_open => {
                    match c {
                        None => ctl_open = false,
                        Some(c) => {
                            if let Some(end) = self.control(&c) {
                                let bye = match &end {
                                    SessionEnd::Away(d) => Bye { reason: ByeReason::Reboot, back_in_s: Some(d.as_secs_f64().ceil() as i64), msg: None },
                                    _ => Bye { reason: ByeReason::Shutdown, back_in_s: None, msg: None },
                                };
                                let _ = send(&Message::Bye(bye)).await;
                                break end;
                            }
                        }
                    }
                }
                _ = tokio::time::sleep_until(wake) => {
                    let now = Instant::now();
                    if self.freeze_until.is_some_and(|u| u > now) {
                        // Frozen: nothing goes out, timers slide.
                        for p in &mut queue { if p.at < now { p.at = self.freeze_until.unwrap_or(now); } }
                        if let Some(t) = next_tel && t <= now { next_tel = self.freeze_until; }
                        last_rx = now;
                        continue;
                    }
                    // Due responses, oldest first.
                    queue.sort_by_key(|p| p.at);
                    while queue.first().is_some_and(|p| p.at <= now) {
                        let p = queue.remove(0);
                        if let Some(ch) = p.apply {
                            self.state.extend(ch);
                        }
                        if !send(&p.msg).await {
                            return self.end(SessionEnd::Closed("the link closed while sending".into()));
                        }
                    }
                    if let Some(t) = next_drop && t <= now {
                        let _ = send(&Message::Bye(Bye { reason: ByeReason::Reboot, back_in_s: Some(reconnect_after.as_secs_f64().ceil() as i64), msg: None })).await;
                        break SessionEnd::Away(reconnect_after);
                    }
                    if let Some(t) = next_tel && t <= now {
                        next_tel = Some(t + interval).filter(|n| *n > now).or(Some(now + interval));
                        let skip = self.rng.chance(faults.skip_rate.unwrap_or(0.0));
                        let m = self.sample();
                        if !skip && !m.is_empty() {
                            let ts = time_base.map(|(base, at)| base + now.duration_since(at).as_millis() as i64);
                            if !send(&Message::Tel(Tel { ts, m })).await {
                                break SessionEnd::Closed("the link closed while sending".into());
                            }
                        }
                        if self.garbage_until.is_some_and(|u| u > now) {
                            let _ = tx.send("\u{1}garbage {not tlp".to_string()).await;
                        }
                        if self.opts.ready_log && !said_ready {
                            said_ready = true;
                            let log = Message::Log(Log { ts: None, lvl: LogLevel::Info, msg: format!("{} ready", self.spec.name).chars().take(500).collect() });
                            let _ = send(&log).await;
                        }
                    }
                    if now.duration_since(last_rx) >= self.opts.silence_close && ping_sent && !self.opts.serial {
                        break SessionEnd::Closed("no line from the host for 45 s".into());
                    }
                    if now.duration_since(last_rx) >= self.opts.heartbeat && !ping_sent {
                        ping_sent = true;
                        if !send(&Message::Ping).await {
                            break SessionEnd::Closed("the link closed while sending".into());
                        }
                    }
                }
            }
        };
        self.end(end)
    }

    fn end(&self, end: SessionEnd) -> SessionEnd {
        let reason = match &end {
            SessionEnd::Closed(r) => r.clone(),
            SessionEnd::Away(d) => format!("away for {:.1} s", d.as_secs_f64()),
            SessionEnd::Replaced => "replaced by a newer session for the same device".into(),
            SessionEnd::Stopped => "stopped".into(),
        };
        self.emit(SimEvent::Disconnected { reason });
        end
    }

    /// Connect, run sessions and reconnect until stopped (or after one session with `once`).
    pub async fn run<F, Fut>(&mut self, mut connect: F, ctl: &mut mpsc::Receiver<Control>, once: bool) -> SessionEnd
    where
        F: FnMut() -> Fut,
        Fut: Future<Output = std::io::Result<Lines>>,
    {
        let mut backoff = 1.0f64;
        loop {
            let end = match connect().await {
                Ok(link) => {
                    let started = Instant::now();
                    let end = self.session(link, ctl).await;
                    if started.elapsed() > Duration::from_secs(10) {
                        backoff = 1.0;
                    }
                    end
                }
                Err(e) => SessionEnd::Closed(format!("cannot connect: {e}")),
            };
            if once || matches!(end, SessionEnd::Stopped | SessionEnd::Replaced) {
                return end;
            }
            let wait = match &end {
                SessionEnd::Away(d) => *d,
                _ => {
                    let jitter = 0.8 + 0.4 * self.rng.unit();
                    let w = Duration::from_secs_f64(backoff * jitter);
                    backoff = (backoff * 2.0).min(30.0);
                    w
                }
            };
            self.emit(SimEvent::Retry {
                in_s: (wait.as_secs_f64() * 10.0).round() / 10.0,
            });
            let deadline = Instant::now() + wait;
            loop {
                tokio::select! {
                    _ = tokio::time::sleep_until(deadline) => break,
                    c = ctl.recv() => match c {
                        None => { tokio::time::sleep_until(deadline).await; break; }
                        Some(Control::Stop) => return SessionEnd::Stopped,
                        Some(c) => { let _ = self.control(&c); }
                    }
                }
            }
        }
    }
}

fn bye_reason(r: ByeReason) -> &'static str {
    match r {
        ByeReason::Reboot => "reboot",
        ByeReason::Update => "update",
        ByeReason::Sleep => "sleep",
        ByeReason::Shutdown => "shutdown",
        ByeReason::Replaced => "replaced",
        ByeReason::Auth => "auth",
        ByeReason::Protocol => "protocol",
        ByeReason::Other => "other",
    }
}
