// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT

//! The port broker (`01-architecture.md` § Serial): the single owner of every serial port Twinlet uses.
//!
//! Each open port is one tokio task (the *actor*) that owns the file descriptor, the line splitter and, when the
//! board takes part in the protocol, the [`LinkEnd`] of its TLP session. Everything else talks to the actor
//! through [`Cmd`] messages and reads the shared [`PortData`] (ring, state) under a short-lived lock.
//!
//! Port life cycle: `Closed -> Open -> (Away -> Open | Closed) -> Flashing -> Open | Closed`.
//! *Away* is a board that vanished from the bus (native USB restarts, re-plugging): the history is kept, the
//! session is suspended, and the broker waits `reenumeration_wait` for the same USB identity to come back,
//! possibly under another node name. *Flashing* is a port lent to the uploader through a [`Lease`].

use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use tokio::sync::{mpsc, oneshot, watch};
use twinlet_proto::api::{Notification, SerialLineNotification};
use twinlet_proto::model::{SerialLine, SerialLineDir, Transport, TransportSerial, UsbId};
use twinlet_proto::tlp::{self, Bye, ByeReason, Hello, Log, Message};
use twinlet_proto::{ApiError, ErrorCode, LinkEnd, LinkHub, TransportKind, TransportMeta};

use crate::bridge::{self, BridgeSession, Metrics};
use crate::catalog::Catalog;
use crate::lines::{LineSplitter, to_text};
use crate::ring::Ring;
use crate::sysfs::{self, Identity, RawPort, SysRoot};
use crate::tty::{OpenError, Tty};

/// How often the serial-line notifications of one port are flushed (at most 20 per second).
const BATCH: Duration = Duration::from_millis(50);
/// How the broker repeats the protocol's `challenge` on a serial port until a `hello` arrives. The broker is the
/// only one that repeats on serial (the hub sends one challenge per session), so the board never gets doubles.
///
/// A run starts when the port is opened, comes back or is reset. The first `fast_tries` tries come `fast` apart
/// (3 within 3 s), then one every `mid` until `mid_for` has passed, then one every `slow` until `stop_after`; then
/// the broker stops asking and only listens. A board that prints after `quiet` of silence (its reset button, a
/// restart) starts a new run.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ProbeSchedule {
    /// Gap after each of the first `fast_tries` tries.
    pub fast: Duration,
    /// How many tries are fast.
    pub fast_tries: u32,
    /// Gap after the fast tries, until `mid_for` since the run started.
    pub mid: Duration,
    /// How long the `mid` gap is used.
    pub mid_for: Duration,
    /// Gap after that, until `stop_after`.
    pub slow: Duration,
    /// No more tries after this long without an answer (the port stays open and is read).
    pub stop_after: Duration,
    /// Received silence after which the port counts as silent, and after which a printed line counts as the
    /// board waking up.
    pub quiet: Duration,
}

impl ProbeSchedule {
    /// Production values.
    pub const STANDARD: ProbeSchedule = ProbeSchedule {
        fast: Duration::from_secs(1),
        fast_tries: 3,
        mid: Duration::from_secs(10),
        mid_for: Duration::from_secs(60),
        slow: Duration::from_secs(30),
        stop_after: Duration::from_secs(300),
        quiet: Duration::from_secs(10),
    };

    /// The gap before the next try, after `sent` tries (1-based) and `elapsed` since the run started; `None` =
    /// stop asking.
    pub fn delay_after(&self, sent: u32, elapsed: Duration) -> Option<Duration> {
        let gap = if sent < self.fast_tries {
            self.fast
        } else if elapsed < self.mid_for {
            self.mid
        } else {
            self.slow
        };
        (elapsed + gap <= self.stop_after).then_some(gap)
    }

    /// When each try goes out, from the start of a run, for a board that never answers.
    pub fn times(&self) -> Vec<Duration> {
        let mut out = vec![Duration::ZERO];
        let mut t = Duration::ZERO;
        while let Some(g) = self.delay_after(out.len() as u32, t) {
            t += g;
            out.push(t);
        }
        out
    }
}

impl Default for ProbeSchedule {
    fn default() -> Self {
        ProbeSchedule::STANDARD
    }
}

/// Words the "silent" marker contains (older clients key on it).
pub const NO_ANSWER: &str = "no answer from the board";

/// The connection state of an open port, as the broker sees it (`02-protocols.md` § Serial transport).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LinkState {
    /// Open, asking for the hello, nothing received yet (or less than `quiet` ago).
    Connecting,
    /// The board said hello (a bridge board: its lines are being translated).
    Online,
    /// The board prints, but has not said hello.
    Printing,
    /// Nothing received for `quiet`.
    Silent,
}

impl LinkState {
    /// Its name in markers and in `serial ports`.
    pub fn as_str(self) -> &'static str {
        match self {
            LinkState::Connecting => "connecting",
            LinkState::Online => "online",
            LinkState::Printing => "printing",
            LinkState::Silent => "silent",
        }
    }
}

/// How every link marker begins: `link <state>: ...` (the studio and the panel parse it).
pub const LINK_MARKER: &str = "link ";

/// The marker for a state change. `probes`: challenges written in this run; `last_rx`: how long ago the last line
/// arrived (`None` = nothing since the port was opened or came back).
pub fn link_marker(state: LinkState, probes: u32, last_rx: Option<Duration>, device: Option<&str>) -> String {
    let tries = match probes {
        0 => "no challenge sent yet".to_string(),
        1 => "1 challenge sent".to_string(),
        n => format!("{n} challenges sent"),
    };
    let rx = match last_rx {
        Some(d) => format!("last byte {} s ago", d.as_secs()),
        None => "nothing received since the port opened".to_string(),
    };
    match state {
        LinkState::Online => match device {
            Some(id) => format!("link online: the board answered as {id}"),
            None => "link online: the board answered".to_string(),
        },
        LinkState::Printing => {
            format!("link printing: the board prints but has not answered the Twinlet handshake ({tries})")
        }
        LinkState::Connecting => format!("link connecting: asking the board for the Twinlet handshake ({tries})"),
        LinkState::Silent => format!(
            "link silent: {NO_ANSWER} ({tries}; {rx}); still listening. Boards with built-in USB (ESP32-S3/C3/C6) \
             only print here when the sketch writes to the USB port; it may also be in its boot loader or hung: \
             try its reset button"
        ),
    }
}

/// Milliseconds since the Unix epoch.
pub fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// What `serial_write` appends.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LineEnding {
    /// `\n`.
    Lf,
    /// `\r\n`.
    Crlf,
    /// `\r`.
    Cr,
    /// Nothing.
    None,
}

impl LineEnding {
    /// The bytes.
    pub fn bytes(self) -> &'static [u8] {
        match self {
            LineEnding::Lf => b"\n",
            LineEnding::Crlf => b"\r\n",
            LineEnding::Cr => b"\r",
            LineEnding::None => b"",
        }
    }
}

/// Where a port is in its life cycle.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PState {
    /// Not open (history may remain).
    Closed,
    /// Open.
    Open,
    /// Vanished; waiting for it to come back.
    Away,
    /// Lent to the uploader.
    Flashing,
}

/// What the port carries.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Mode {
    /// Plain monitor (no session).
    Monitor,
    /// TLP session (the board runs the Twinlet library, or might).
    Tlp,
    /// Bridge session (synthesised TLP).
    Bridge,
}

/// Everything shared about one port. Never locked across an `.await`.
#[derive(Debug)]
pub struct PortData {
    /// Current node path.
    pub path: String,
    /// Earlier node paths of the same adapter (callers may still use them).
    pub aliases: Vec<String>,
    /// Stable identity.
    pub identity: Option<Identity>,
    /// Latest enumeration record.
    pub raw: Option<RawPort>,
    /// Native-USB board (affects the wording of markers only; every adapter is followed).
    pub native_usb: bool,
    /// History.
    pub ring: Ring,
    /// Life-cycle state.
    pub state: PState,
    /// What it carries.
    pub mode: Mode,
    /// Speed.
    pub baud: u32,
    /// For `serial_write`.
    pub line_ending: LineEnding,
    /// Register the board if it speaks TLP.
    pub adopt: bool,
    /// Device on this port (from `hello`/`welcome`).
    pub device_id: Option<String>,
    /// Last TLP `hello` seen on this port.
    pub hello: Option<Hello>,
    /// The host answered with `welcome`.
    pub welcomed: bool,
    /// Chip and the banner line that named it.
    pub chip: Option<(String, String)>,
    /// Software resets performed (for tests and the monitor).
    pub resets: u32,
    /// Bridge in use.
    pub bridge: Option<twinlet_proto::model::Bridge>,
    /// Latest bridge sample.
    pub bridge_sample: Option<Metrics>,
    /// Metrics the bridge has seen.
    pub bridge_metrics: Vec<tlp::HelloMetric>,
    /// Time of the last received line.
    pub last_rx: Option<i64>,
    /// The connection state while open (`None` when closed, away or lent to an upload).
    pub link: Option<LinkState>,
    /// Challenges written since the port was opened, came back or the board woke up.
    pub probes: u32,
    /// When the port was last opened (or came back).
    pub opened_at: Option<i64>,
    /// What is done with DTR/RTS after opening (`modem.rs`).
    pub open_lines: crate::modem::OpenLines,
}

/// One port as the broker keeps it.
#[derive(Debug)]
pub struct PortShared {
    /// Shared state.
    pub data: Mutex<PortData>,
    /// Newest sequence number, for `serial_read` waits.
    pub seq: watch::Sender<i64>,
    /// The actor's mailbox, while one runs.
    pub cmd: Mutex<Option<mpsc::UnboundedSender<Cmd>>>,
}

impl PortShared {
    /// A fresh entry.
    pub fn new(path: String, raw: Option<RawPort>, native_usb: bool, ring_lines: usize, baud: u32) -> Arc<PortShared> {
        let (seq, _) = watch::channel(0);
        Arc::new(PortShared {
            data: Mutex::new(PortData {
                path,
                aliases: Vec::new(),
                identity: raw.as_ref().and_then(Identity::of),
                raw,
                native_usb,
                ring: Ring::new(ring_lines),
                state: PState::Closed,
                mode: Mode::Monitor,
                baud,
                line_ending: LineEnding::Lf,
                adopt: true,
                device_id: None,
                hello: None,
                welcomed: false,
                chip: None,
                resets: 0,
                bridge: None,
                bridge_sample: None,
                bridge_metrics: Vec::new(),
                last_rx: None,
                link: None,
                probes: 0,
                opened_at: None,
                open_lines: crate::modem::OpenLines::Keep,
            }),
            seq,
            cmd: Mutex::new(None),
        })
    }

    /// Lock the data.
    pub fn lock(&self) -> std::sync::MutexGuard<'_, PortData> {
        self.data.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// Send a command to the actor, if one runs.
    pub fn send(&self, c: Cmd) -> bool {
        let g = self.cmd.lock().unwrap_or_else(|e| e.into_inner());
        g.as_ref().is_some_and(|tx| tx.send(c).is_ok())
    }

    /// Is an actor running?
    pub fn has_actor(&self) -> bool {
        self.cmd
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .as_ref()
            .is_some_and(|tx| !tx.is_closed())
    }

    /// Does this entry answer to `path`?
    pub fn answers_to(&self, path: &str) -> bool {
        let d = self.lock();
        d.path == path || d.aliases.iter().any(|a| a == path)
    }

    /// The state `serial_read`/`SerialPort` report.
    pub fn reported_state(&self) -> &'static str {
        let d = self.lock();
        reported_state(&d)
    }
}

/// `monitor`, `device`, `flashing` or `closed`.
pub fn reported_state(d: &PortData) -> &'static str {
    match d.state {
        PState::Closed => "closed",
        PState::Flashing => "flashing",
        PState::Open | PState::Away => match d.mode {
            Mode::Bridge => "device",
            Mode::Tlp if d.hello.is_some() => "device",
            _ => "monitor",
        },
    }
}

/// Messages to a port actor.
pub enum Cmd {
    /// Write bytes; answers the sequence number of the `tx` line.
    Write(Vec<u8>, String, oneshot::Sender<Result<i64, ApiError>>),
    /// Close the port.
    Close(oneshot::Sender<()>),
    /// Lend the port to the uploader.
    Release(oneshot::Sender<Result<(), ApiError>>),
    /// The lease ended: reopen.
    Return,
    /// Pulse DTR/RTS.
    Reset(oneshot::Sender<Result<(), String>>),
    /// Change speed.
    SetBaud(u32),
    /// Start a TLP session now (adoption).
    StartTlp,
    /// Switch to a bridge session.
    StartBridge(Box<BridgeSession>),
    /// The poller saw the node disappear.
    Vanished,
}

/// What an actor needs from the service.
pub struct Ctx {
    /// Roots for enumeration.
    pub root: SysRoot,
    /// The TLP host.
    pub link: Arc<Mutex<Arc<dyn LinkHub>>>,
    /// Notifications.
    pub tx: tokio::sync::broadcast::Sender<Notification>,
    /// Board knowledge.
    pub catalog: Arc<std::sync::RwLock<Arc<Catalog>>>,
    /// How long a vanished board may stay away.
    pub reenumeration_wait: Duration,
    /// Poll period while waiting for it.
    pub away_poll: Duration,
    /// Called on any state change (ports_changed).
    pub on_change: Arc<dyn Fn() + Send + Sync>,
    /// Challenge repetition.
    pub probe: ProbeSchedule,
}

enum Session {
    Tlp {
        end: LinkEnd,
        last_challenge: Option<String>,
    },
    Bridge {
        end: LinkEnd,
        bs: Box<BridgeSession>,
    },
}

impl Session {
    fn end_mut(&mut self) -> &mut LinkEnd {
        match self {
            Session::Tlp { end, .. } | Session::Bridge { end, .. } => end,
        }
    }
}

async fn recv_host(s: &mut Option<Session>) -> Option<String> {
    match s {
        Some(s) => s.end_mut().from_host.recv().await,
        None => std::future::pending().await,
    }
}

async fn read_tty(t: &Option<Tty>, buf: &mut [u8]) -> std::io::Result<usize> {
    match t {
        Some(t) => t.read(buf).await,
        None => std::future::pending().await,
    }
}

/// The challenge timer of one port.
struct Schedule {
    probe: ProbeSchedule,
    next: Option<Instant>,
    /// When this run started.
    started: Instant,
    /// Challenges written in this run.
    sent: u32,
    /// The broker stopped asking in this run (it still listens).
    stopped: bool,
}

impl Schedule {
    fn new(probe: ProbeSchedule) -> Schedule {
        Schedule {
            probe,
            next: None,
            started: Instant::now(),
            sent: 0,
            stopped: false,
        }
    }
    /// A fresh run: the first try comes from the hub (or this timer after `fast`).
    fn start(&mut self, now: Instant) {
        self.started = now;
        self.sent = 0;
        self.stopped = false;
        self.next = Some(now + self.probe.fast);
    }
    fn stop(&mut self) {
        self.sent = 0;
        self.stopped = false;
        self.next = None;
    }
    /// A challenge was written. Returns true when that was the last try of this run.
    fn sent_one(&mut self, now: Instant) -> bool {
        self.sent += 1;
        match self.probe.delay_after(self.sent, now.duration_since(self.started)) {
            Some(gap) => {
                self.next = Some(now + gap);
                false
            }
            None => {
                self.next = None;
                self.stopped = true;
                true
            }
        }
    }
    /// The board woke up: a new run, the next try shortly.
    fn rearm(&mut self, now: Instant) {
        self.started = now;
        self.sent = 0;
        self.stopped = false;
        self.next = Some(now + self.probe.fast / 2);
    }
    /// Time for the timer's action? (The action sets the next time; by default look again after `fast`.)
    fn due(&mut self, now: Instant) -> bool {
        match self.next {
            Some(n) if n <= now => {
                self.next = Some(now + self.probe.fast);
                true
            }
            _ => false,
        }
    }
}

/// Open the node, mapping failures to contract errors.
pub fn open_tty(root: &SysRoot, path: &str, baud: u32) -> Result<Tty, ApiError> {
    Tty::open(std::path::Path::new(path), baud).map_err(|e| match e {
        OpenError::Permission => ApiError::new(ErrorCode::PortPermission).with("port", path),
        OpenError::Busy => {
            let who = crate::access::holders(&root.proc_, std::path::Path::new(path))
                .first()
                .map(|h| h.name.clone())
                .unwrap_or_else(|| "another program".into());
            ApiError::new(ErrorCode::PortBusy)
                .with("port", path)
                .with("holder", who)
        }
        OpenError::NotFound => ApiError::new(ErrorCode::PortNotFound).with("port", path),
        OpenError::Other(d) => ApiError::internal(format!("{path}: {d}")),
    })
}

/// The actor of one port. Runs until the port is closed for good.
pub async fn run(ctx: Arc<Ctx>, shared: Arc<PortShared>, tty: Tty, mut rx: mpsc::UnboundedReceiver<Cmd>) {
    let probe = ctx.probe;
    let mut a = Actor {
        ctx,
        shared,
        tty: Some(tty),
        splitter: LineSplitter::new(),
        session: None,
        sched: Schedule::new(probe),
        last_rx: None,
        silent_at: None,
        batch: Vec::new(),
        batch_due: None,
        parked: None,
    };
    a.begin_run();
    let adopt = a.shared.lock().adopt;
    if adopt {
        a.attach_tlp();
    }
    let mut buf = vec![0u8; 4096];
    loop {
        let state = a.shared.lock().state;
        match state {
            PState::Open => {
                let deadline = [a.splitter.idle_deadline(), a.batch_due, a.sched.next, a.silent_at]
                    .into_iter()
                    .flatten()
                    .min()
                    .unwrap_or_else(|| Instant::now() + Duration::from_secs(3600));
                tokio::select! {
                    r = read_tty(&a.tty, &mut buf) => match r {
                        Ok(n) if n > 0 => a.on_bytes(&buf[..n]).await,
                        _ => a.go_away().await,
                    },
                    c = rx.recv() => match c {
                        Some(c) => { if a.on_cmd(c).await { break; } }
                        None => { a.close("closed").await; break; }
                    },
                    l = recv_host(&mut a.session) => match l {
                        Some(l) => a.on_host(l).await,
                        None => a.host_closed(),
                    },
                    _ = tokio::time::sleep_until(deadline.into()) => a.on_timer().await,
                }
            }
            PState::Away => {
                if !a.wait_back(&mut rx, false).await {
                    break;
                }
            }
            PState::Flashing => match rx.recv().await {
                Some(Cmd::Return) => {
                    if !a.wait_back(&mut rx, true).await {
                        break;
                    }
                }
                Some(Cmd::Close(r)) => {
                    a.close("closed").await;
                    let _ = r.send(());
                    break;
                }
                Some(Cmd::Write(_, _, r)) => {
                    let p = a.shared.lock().path.clone();
                    let _ = r.send(Err(ApiError::new(ErrorCode::PortBusy)
                        .with("port", p)
                        .with("holder", "a Twinlet upload")));
                }
                Some(Cmd::Release(r)) => {
                    let _ = r.send(Ok(()));
                }
                Some(Cmd::Reset(r)) => {
                    let _ = r.send(Err("the port is lent to an upload".into()));
                }
                Some(_) => {}
                None => break,
            },
            PState::Closed => break,
        }
    }
    a.flush_batch();
    *a.shared.cmd.lock().unwrap_or_else(|e| e.into_inner()) = None;
    (a.ctx.on_change)();
}

struct Actor {
    ctx: Arc<Ctx>,
    shared: Arc<PortShared>,
    tty: Option<Tty>,
    splitter: LineSplitter,
    session: Option<Session>,
    sched: Schedule,
    batch: Vec<SerialLine>,
    batch_due: Option<Instant>,
    /// A bridge whose hub session ended; re-attached on the next schedule tick (never in a tight loop).
    parked: Option<Box<BridgeSession>>,
    /// When the last line arrived (since the port was opened or came back).
    last_rx: Option<Instant>,
    /// When the port counts as silent if nothing arrives before.
    silent_at: Option<Instant>,
}

impl Actor {
    fn meta(&self, kind: TransportKind, bridge: Option<twinlet_proto::model::Bridge>) -> TransportMeta {
        let d = self.shared.lock();
        TransportMeta {
            kind,
            trusted: true,
            transport: Transport::Serial(TransportSerial {
                port: d.path.clone(),
                baud: Some(d.baud as i64),
                usb: d.raw.as_ref().and_then(|r| r.usb.clone()),
            }),
            bridge,
        }
    }

    fn hub(&self) -> Arc<dyn LinkHub> {
        self.ctx.link.lock().unwrap_or_else(|e| e.into_inner()).clone()
    }

    fn attach_tlp(&mut self) {
        let end = self.hub().attach(self.meta(TransportKind::Serial, None));
        self.session = Some(Session::Tlp {
            end,
            last_challenge: None,
        });
        {
            let mut d = self.shared.lock();
            d.mode = Mode::Tlp;
            d.welcomed = false;
        }
        self.sched.start(Instant::now());
    }

    fn attach_bridge(&mut self, mut bs: Box<BridgeSession>) {
        bs.welcomed = None;
        let end = self
            .hub()
            .attach(self.meta(TransportKind::Bridge, Some(bs.bridge().clone())));
        {
            let mut d = self.shared.lock();
            d.mode = Mode::Bridge;
            d.welcomed = false;
            d.bridge = Some(bs.bridge().clone());
            d.bridge_metrics = bs.metrics.clone();
            d.bridge_sample = bs.last_sample.clone();
        }
        self.sched.stop();
        self.session = Some(Session::Bridge { end, bs });
    }

    /// Re-attach whatever the port carried, after a reopen.
    fn resume_session(&mut self) {
        if let Some(bs) = self.parked.take() {
            self.session = None;
            self.attach_bridge(bs);
            return;
        }
        match self.session.take() {
            Some(Session::Bridge { bs, .. }) => self.attach_bridge(bs),
            Some(Session::Tlp { .. }) => {
                self.shared.lock().hello = None;
                self.attach_tlp();
            }
            None => {
                let adopt = self.shared.lock().adopt;
                if adopt {
                    self.attach_tlp();
                }
            }
        }
    }

    /// The port is open again (opened, came back, reopened after an upload): connecting, nothing received yet.
    fn begin_run(&mut self) {
        self.last_rx = None;
        self.silent_at = Some(Instant::now() + self.ctx.probe.quiet);
        let mut d = self.shared.lock();
        d.link = Some(LinkState::Connecting);
        d.probes = 0;
        d.opened_at = Some(now_ms());
    }

    /// Move to `state`; a change writes its marker (only on a port that carries or asks for a session: a plain
    /// monitor is not cluttered with them) and tells subscribers.
    fn set_link(&mut self, state: LinkState) {
        let (changed, device) = {
            let mut d = self.shared.lock();
            let changed = d.link != Some(state);
            d.link = Some(state);
            (changed, d.device_id.clone())
        };
        if changed && (self.session.is_some() || self.parked.is_some()) {
            let ago = self.last_rx.map(|t| t.elapsed());
            let text = link_marker(state, self.sched.sent, ago, device.as_deref());
            self.info(&text);
            (self.ctx.on_change)();
        }
    }

    fn push_line(&mut self, dir: SerialLineDir, text: String) -> i64 {
        let line = {
            let mut d = self.shared.lock();
            let l = d.ring.push(dir, text, now_ms());
            if dir == SerialLineDir::Rx {
                d.last_rx = Some(l.ts);
            }
            l
        };
        let seq = line.seq;
        self.shared.seq.send_replace(seq);
        self.batch.push(line);
        if self.batch_due.is_none() {
            self.batch_due = Some(Instant::now() + BATCH);
        }
        seq
    }

    fn info(&mut self, text: &str) {
        self.push_line(SerialLineDir::Info, text.to_string());
    }

    fn flush_batch(&mut self) {
        self.batch_due = None;
        if self.batch.is_empty() {
            return;
        }
        let port = self.shared.lock().path.clone();
        let lines = std::mem::take(&mut self.batch);
        let _ = self
            .ctx
            .tx
            .send(Notification::SerialLine(SerialLineNotification { port, lines }));
    }

    fn send_host(&mut self, line: String) {
        if let Some(s) = &mut self.session
            && s.end_mut().to_host.try_send(line).is_err()
        {
            tracing::warn!("serial: link hub is not keeping up; a protocol line was dropped");
        }
    }

    async fn write_port(&mut self, bytes: &[u8], shown: String) -> Result<i64, ApiError> {
        let Some(t) = &self.tty else {
            let p = self.shared.lock().path.clone();
            return Err(ApiError::new(ErrorCode::SerialNotOpen).with("port", p));
        };
        if let Err(e) = t.write_all(bytes).await {
            let p = self.shared.lock().path.clone();
            return Err(ApiError::internal(format!("writing to {p} failed: {e}")));
        }
        Ok(self.push_line(SerialLineDir::Tx, shown))
    }

    async fn on_bytes(&mut self, bytes: &[u8]) {
        let lines = self.splitter.push(bytes, Instant::now());
        for raw in lines {
            self.on_rx_line(to_text(&raw)).await;
        }
    }

    async fn on_rx_line(&mut self, text: String) {
        let ts = now_ms();
        let now = Instant::now();
        let woke = self
            .last_rx
            .is_none_or(|t| now.duration_since(t) >= self.ctx.probe.quiet);
        self.last_rx = Some(now);
        if woke
            && matches!(self.session, Some(Session::Tlp { .. }))
            && (self.sched.stopped || self.sched.sent >= self.ctx.probe.fast_tries)
            && self.shared.lock().hello.is_none()
        {
            // The board printed after a silence (its reset button, a restart): ask again soon and fast.
            self.sched.rearm(now);
            self.shared.lock().probes = 0;
        }
        self.push_line(SerialLineDir::Rx, text.clone());
        // Anything received: not silent (for `quiet` from now). A hello below makes it online.
        let (online, bridge_welcomed) = {
            let d = self.shared.lock();
            (d.link == Some(LinkState::Online), d.mode == Mode::Bridge && d.welcomed)
        };
        if !online {
            self.silent_at = Some(now + self.ctx.probe.quiet);
            let hello = text.starts_with('{') && matches!(tlp::decode_line(&text), Ok(Message::Hello(_)));
            if !hello {
                self.set_link(if bridge_welcomed {
                    LinkState::Online
                } else {
                    LinkState::Printing
                });
            }
        }
        let banner = {
            let cat = self.ctx.catalog.read().unwrap_or_else(|e| e.into_inner()).clone();
            cat.rom_banner(&text).map(|b| b.chip.clone())
        };
        if let Some(chip) = banner {
            let changed = {
                let mut d = self.shared.lock();
                let changed = d.chip.as_ref().map(|c| &c.0) != Some(&chip);
                d.chip = Some((chip, text.clone()));
                changed
            };
            if changed {
                (self.ctx.on_change)();
            }
        }
        match &mut self.session {
            Some(Session::Tlp { .. }) => {
                let tlp_msg = if text.starts_with('{') {
                    tlp::decode_line(&text).ok()
                } else {
                    None
                };
                match tlp_msg {
                    Some(msg) => {
                        if let Message::Hello(h) = &msg {
                            {
                                let mut d = self.shared.lock();
                                d.device_id = Some(h.id.clone().unwrap_or_else(|| bridge::slug_id(&h.uid)));
                                d.hello = Some(h.clone());
                            }
                            self.sched.stop();
                            self.silent_at = None;
                            self.set_link(LinkState::Online);
                            (self.ctx.on_change)();
                        }
                        self.send_host(text);
                    }
                    None => {
                        // Plain prints of a protocol device become its log (`02-protocols.md` § Line routing).
                        let carrying = self.shared.lock().hello.is_some();
                        if carrying && !text.is_empty() {
                            let log = Message::Log(Log {
                                ts: Some(ts),
                                lvl: twinlet_proto::model::LogLevel::Info,
                                msg: bridge::truncate_chars(&text, 500),
                            });
                            if let Ok(l) = tlp::encode_line(&log) {
                                self.send_host(l.trim_end().to_string());
                            }
                        }
                    }
                }
            }
            Some(Session::Bridge { bs, .. }) => {
                let out = bs.on_port_line(&text, ts);
                let (metrics, sample) = (bs.metrics.clone(), bs.last_sample.clone());
                {
                    let mut d = self.shared.lock();
                    d.bridge_metrics = metrics;
                    if sample.is_some() {
                        d.bridge_sample = sample;
                    }
                }
                for l in out {
                    self.send_host(l);
                }
            }
            None => {}
        }
    }

    async fn on_host(&mut self, line: String) {
        match &mut self.session {
            Some(Session::Tlp { last_challenge, .. }) => {
                let mut challenge = false;
                match tlp::decode_line(&line) {
                    Ok(Message::Challenge(_)) => {
                        *last_challenge = Some(line.clone());
                        challenge = true;
                    }
                    Ok(Message::Welcome(w)) => {
                        let mut d = self.shared.lock();
                        d.welcomed = true;
                        d.device_id = Some(w.id);
                    }
                    _ => {}
                }
                let mut bytes = line.clone().into_bytes();
                bytes.push(b'\n');
                let _ = self.write_port(&bytes, line).await;
                if challenge && self.shared.lock().hello.is_none() {
                    self.challenge_sent();
                }
            }
            Some(Session::Bridge { bs, .. }) => {
                let (to_host, to_port) = bs.on_host_line(&line);
                let welcomed_now = if let Some(id) = bs.welcomed.clone() {
                    let mut d = self.shared.lock();
                    let first = !d.welcomed;
                    d.welcomed = true;
                    d.device_id = Some(id);
                    first
                } else {
                    false
                };
                for l in to_host {
                    self.send_host(l);
                }
                if welcomed_now && self.last_rx.is_some() {
                    self.silent_at = None;
                    self.set_link(LinkState::Online);
                }
                for text in to_port {
                    let mut bytes = text.clone().into_bytes();
                    bytes.push(b'\n');
                    let _ = self.write_port(&bytes, text).await;
                }
            }
            None => {}
        }
    }

    /// The hub ended the session (timeout, replaced, protocol). Start over on the challenge schedule so a board
    /// that restarted by itself and waits for a challenge is picked up again.
    fn host_closed(&mut self) {
        match self.session.take() {
            Some(Session::Tlp { .. }) => {
                {
                    let mut d = self.shared.lock();
                    d.hello = None;
                    d.welcomed = false;
                }
                self.sched.start(Instant::now());
                self.shared.lock().probes = 0;
                self.silent_at = Some(Instant::now() + self.ctx.probe.quiet);
                self.set_link(LinkState::Connecting);
                (self.ctx.on_change)();
            }
            Some(Session::Bridge { bs, .. }) => {
                // Keep translating: attach again on the schedule (the hub sends a fresh challenge).
                self.shared.lock().welcomed = false;
                self.parked = Some(bs);
                self.sched.start(Instant::now());
            }
            None => {}
        }
    }

    /// Count a challenge written to the board; say so once when the broker stops asking.
    fn challenge_sent(&mut self) {
        let last = self.sched.sent_one(Instant::now());
        let state = {
            let mut d = self.shared.lock();
            d.probes = self.sched.sent;
            d.link.unwrap_or(LinkState::Connecting)
        };
        if last {
            let mins = self.ctx.probe.stop_after.as_secs().div_ceil(60).max(1);
            let text = format!(
                "{LINK_MARKER}{}: stopped asking after {} ({} challenges sent); still listening, and anything the \
                 board prints starts the handshake again",
                state.as_str(),
                if mins == 1 {
                    "1 minute".to_string()
                } else {
                    format!("{mins} minutes")
                },
                self.sched.sent
            );
            self.info(&text);
            (self.ctx.on_change)();
        }
    }

    async fn on_timer(&mut self) {
        let now = Instant::now();
        if let Some(raw) = self.splitter.flush_idle(now) {
            self.on_rx_line(to_text(&raw)).await;
        }
        if self.batch_due.is_some_and(|t| t <= now) {
            self.flush_batch();
        }
        if self.silent_at.is_some_and(|t| t <= now) {
            self.silent_at = None;
            let online = self.shared.lock().link == Some(LinkState::Online);
            if !online {
                self.set_link(LinkState::Silent);
                self.flush_batch();
            }
        }
        if self.sched.due(now) {
            match &self.session {
                Some(Session::Tlp {
                    last_challenge: Some(c),
                    ..
                }) => {
                    let c = c.clone();
                    let mut bytes = c.clone().into_bytes();
                    bytes.push(b'\n');
                    let _ = self.write_port(&bytes, c).await;
                    self.challenge_sent();
                }
                // The hub has not sent its challenge yet: look again shortly (`due` set the next time).
                Some(Session::Tlp { .. }) => {}
                Some(Session::Bridge { .. }) => self.sched.stop(),
                None if self.parked.is_some() => {
                    let bs = self.parked.take().expect("checked");
                    self.attach_bridge(bs);
                }
                None => {
                    let adopt = self.shared.lock().adopt;
                    if adopt {
                        // A fresh session: the hub sends a new challenge.
                        let end = self.hub().attach(self.meta(TransportKind::Serial, None));
                        self.session = Some(Session::Tlp {
                            end,
                            last_challenge: None,
                        });
                        self.shared.lock().mode = Mode::Tlp;
                    } else {
                        self.sched.stop();
                    }
                }
            }
        }
    }

    /// Returns true when the actor should stop.
    async fn on_cmd(&mut self, c: Cmd) -> bool {
        match c {
            Cmd::Write(bytes, shown, reply) => {
                let r = self.write_port(&bytes, shown).await;
                let _ = reply.send(r);
            }
            Cmd::Close(reply) => {
                self.close("closed").await;
                let _ = reply.send(());
                return true;
            }
            Cmd::Release(reply) => {
                self.release().await;
                let _ = reply.send(Ok(()));
            }
            Cmd::Return => {}
            Cmd::Reset(reply) => {
                let (vid, policy) = {
                    let d = self.shared.lock();
                    (usb_of(&d).map(|u| u.vid), d.open_lines)
                };
                let r = match &self.tty {
                    Some(t) => {
                        let r = t.pulse_reset(crate::modem::reset_sequence(vid.as_deref())).await;
                        if r.is_ok() {
                            t.apply_lines(policy);
                        }
                        r
                    }
                    None => Err("the port is not open".into()),
                };
                self.shared.lock().resets += 1;
                match &r {
                    Ok(()) => {
                        self.info("board reset by Twinlet");
                        // A restarted board is asked again from the start.
                        let now = Instant::now();
                        if matches!(self.session, Some(Session::Tlp { .. })) && self.shared.lock().hello.is_none() {
                            self.sched.rearm(now);
                            self.shared.lock().probes = 0;
                        }
                        if self.shared.lock().link != Some(LinkState::Online) {
                            self.silent_at = Some(now + self.ctx.probe.quiet);
                        }
                    }
                    Err(e) => self.info(&format!("reset not possible: {e}")),
                }
                let _ = reply.send(r);
            }
            Cmd::SetBaud(b) => {
                if let Some(t) = &self.tty
                    && t.set_baud(b).is_ok()
                {
                    self.shared.lock().baud = b;
                    self.splitter.clear();
                    (self.ctx.on_change)();
                }
            }
            Cmd::StartTlp => {
                self.shared.lock().adopt = true;
                match &self.session {
                    Some(Session::Tlp {
                        last_challenge: Some(c),
                        ..
                    }) => {
                        let c = c.clone();
                        let mut bytes = c.clone().into_bytes();
                        bytes.push(b'\n');
                        let _ = self.write_port(&bytes, c).await;
                        if self.shared.lock().hello.is_none() {
                            self.challenge_sent();
                        }
                    }
                    Some(Session::Tlp { .. }) => {}
                    _ => {
                        self.session = None;
                        self.parked = None;
                        self.attach_tlp();
                    }
                }
            }
            Cmd::StartBridge(bs) => {
                self.session = None;
                self.parked = None;
                self.attach_bridge(bs);
                (self.ctx.on_change)();
            }
            Cmd::Vanished => self.go_away().await,
        }
        false
    }

    async fn close(&mut self, marker: &str) {
        self.session = None;
        self.sched.stop();
        self.tty = None;
        {
            let mut d = self.shared.lock();
            d.state = PState::Closed;
            d.mode = Mode::Monitor;
            d.hello = None;
            d.welcomed = false;
            d.link = None;
        }
        self.silent_at = None;
        self.info(marker);
        self.flush_batch();
        (self.ctx.on_change)();
    }

    async fn release(&mut self) {
        // The session ends with a local bye{update}; it resumes on the next hello after the reopen.
        if matches!(self.session, Some(Session::Tlp { .. }))
            && self.shared.lock().hello.is_some()
            && let Ok(l) = tlp::encode_line(&Message::Bye(Bye {
                reason: ByeReason::Update,
                back_in_s: Some(30),
                msg: None,
            }))
        {
            self.send_host(l.trim_end().to_string());
        }
        if let Some(Session::Bridge { bs, .. }) = self.session.take() {
            self.parked = Some(bs);
        }
        self.sched.stop();
        self.tty = None;
        self.splitter.clear();
        {
            let mut d = self.shared.lock();
            d.state = PState::Flashing;
            d.hello = None;
            d.welcomed = false;
            d.link = None;
        }
        self.silent_at = None;
        self.info("released for upload");
        self.flush_batch();
        (self.ctx.on_change)();
    }

    async fn go_away(&mut self) {
        self.tty = None;
        self.splitter.clear();
        let (has_id, native) = {
            let d = self.shared.lock();
            (d.identity.is_some(), d.native_usb)
        };
        if !has_id {
            self.close("port disconnected").await;
            return;
        }
        {
            let mut d = self.shared.lock();
            d.state = PState::Away;
            d.link = None;
        }
        self.silent_at = None;
        self.info(if native {
            "board restarted, waiting for it to come back"
        } else {
            "port disconnected, waiting for it to come back"
        });
        self.flush_batch();
        (self.ctx.on_change)();
    }

    /// Wait for the adapter to reappear (after `go_away` or after an upload). Returns false when the actor
    /// should stop (it did not come back, or the port was closed meanwhile).
    async fn wait_back(&mut self, rx: &mut mpsc::UnboundedReceiver<Cmd>, after_upload: bool) -> bool {
        let deadline = Instant::now() + self.ctx.reenumeration_wait;
        let identity = self.shared.lock().identity.clone();
        let mut last_err: Option<ApiError> = None;
        loop {
            if let Some(id) = &identity {
                let found = sysfs::enumerate(&self.ctx.root)
                    .into_iter()
                    .find(|p| Identity::of(p).is_some_and(|i| i.same_as(id)));
                if let Some(p) = found {
                    let baud = self.shared.lock().baud;
                    match open_tty(&self.ctx.root, &p.path, baud) {
                        Ok(t) => {
                            let moved = {
                                let mut d = self.shared.lock();
                                let moved = d.path != p.path;
                                if moved {
                                    let old = std::mem::replace(&mut d.path, p.path.clone());
                                    if !d.aliases.contains(&old) {
                                        d.aliases.push(old);
                                    }
                                }
                                d.identity = Identity::of(&p);
                                d.raw = Some(p.clone());
                                d.state = PState::Open;
                                moved
                            };
                            let policy = self.shared.lock().open_lines;
                            t.apply_lines(policy);
                            self.tty = Some(t);
                            self.begin_run();
                            let marker = match (after_upload, moved) {
                                (true, false) => "reopened".to_string(),
                                (true, true) => format!("reopened as {}", p.path),
                                (false, false) => "board is back".to_string(),
                                (false, true) => format!("board is back as {}", p.path),
                            };
                            self.info(&marker);
                            self.resume_session();
                            self.flush_batch();
                            (self.ctx.on_change)();
                            return true;
                        }
                        // The node can appear before udev has set its permissions; keep trying until the deadline.
                        Err(e) => last_err = Some(e),
                    }
                }
            }
            if Instant::now() >= deadline {
                break;
            }
            tokio::select! {
                c = rx.recv() => match c {
                    Some(Cmd::Close(r)) => { self.close("closed").await; let _ = r.send(()); return false; }
                    Some(Cmd::Write(_, _, r)) => {
                        let p = self.shared.lock().path.clone();
                        let _ = r.send(Err(ApiError::new(ErrorCode::SerialNotOpen).with("port", p)));
                    }
                    Some(Cmd::Reset(r)) => { let _ = r.send(Err("the board is not connected right now".into())); }
                    Some(Cmd::Release(r)) => {
                        self.shared.lock().state = PState::Flashing;
                        self.info("released for upload");
                        self.flush_batch();
                        let _ = r.send(Ok(()));
                        return true;
                    }
                    Some(_) => {}
                    None => return false,
                },
                _ = tokio::time::sleep(self.ctx.away_poll) => {}
            }
        }
        if let Some(e) = last_err {
            tracing::info!("serial: port came back but could not be reopened: {e}");
        }
        self.close(if after_upload {
            "the board has not come back after the upload; press its reset button"
        } else {
            "the board has not come back; press its reset button, or unplug it and plug it in again"
        })
        .await;
        false
    }
}

/// The USB id of a port, for messages.
pub fn usb_of(d: &PortData) -> Option<UsbId> {
    d.raw.as_ref().and_then(|r| r.usb.clone())
}
