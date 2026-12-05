// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT

//! The TLP host (`02-protocols.md`): the [`LinkHub`] every transport attaches to, one protocol
//! session per stream (challenge, hello, welcome, telemetry, commands, heartbeats), the LAN
//! authentication table, pending devices, the TCP listener with mDNS, and the SSH transport.

use std::collections::{BTreeMap, HashMap};
use std::net::{IpAddr, SocketAddr};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, Weak};
use std::time::Duration;

use futures_util::StreamExt;
use serde_json::json;
use tokio::io::AsyncWriteExt;
use tokio::sync::{mpsc, oneshot};
use tokio::time::Instant;
use tokio_util::codec::{FramedRead, LinesCodec, LinesCodecError};
use tokio_util::sync::CancellationToken;
use twinlet_proto::model::{
    CommandDecl, Device, DeviceKind, DeviceStatus, EventType, Firmware, LogEntrySource, LogLevel, MetricDecl,
    MetricKind, Transport, TransportSsh, TransportTcp, Value,
};
use twinlet_proto::serde_util::JsonObject;
use twinlet_proto::tlp::{self, Ack, Bye, ByeReason, Cfg, Challenge, Cmd, Hello, Message, Welcome, WelcomeState};
use twinlet_proto::{ApiError, ErrorCode, LinkEnd, LinkHub, TransportKind, TransportMeta};

use crate::core::Core;
use crate::store::{CommandRec, DeviceRec};

/// At most this many pending (unapproved) devices at once.
pub const MAX_PENDING: usize = 8;
/// Failed authentications per address per minute before connections are closed without answer.
pub const MAX_FAILURES_PER_MIN: usize = 10;
/// Penalty after one failed authentication.
pub const AUTH_PENALTY_MS: i64 = 5_000;
/// Lines per second a device may send before lines are dropped.
pub const MAX_LINES_PER_S: usize = 20;

/// What the hub tells a running session.
#[derive(Debug)]
pub enum Ctl {
    /// Write a message.
    Send(Box<Message>),
    /// A person approved this pending device: send `welcome{approved}` (with the key when it is new).
    Approve { device_id: String, key: Option<String> },
    /// Say bye and close.
    Close(ByeReason),
}

/// An approved, open session.
#[derive(Debug, Clone)]
struct SessionHandle {
    sid: u64,
    out: mpsc::UnboundedSender<Ctl>,
    last_line: Arc<Mutex<Instant>>,
    max_line: usize,
    /// Peer address for TCP sessions (to drop LAN sessions when LAN listening is switched off).
    peer: Option<IpAddr>,
}

/// A connected device waiting for a person's approval. Its values live only here.
#[derive(Debug, Clone)]
struct PendingDev {
    sid: u64,
    out: mpsc::UnboundedSender<Ctl>,
    hello: Hello,
    transport: Transport,
    first_seen: i64,
    last_seen: i64,
    latest: BTreeMap<String, (i64, Value)>,
    /// An existing (keyless) record this connection belongs to.
    existing: bool,
}

/// The waiter of one command or cfg acknowledgement.
type AckWaiter = oneshot::Sender<Ack>;

/// Sessions, pending devices, command acknowledgements, LAN penalties, the TCP listener.
#[derive(Default)]
pub struct LinkState {
    sessions: Mutex<HashMap<String, SessionHandle>>,
    pending: Mutex<HashMap<String, PendingDev>>,
    acks: Mutex<HashMap<String, AckWaiter>>,
    cmd_counter: AtomicU64,
    next_sid: AtomicU64,
    penalties: Mutex<HashMap<IpAddr, i64>>,
    failures: Mutex<HashMap<IpAddr, Vec<i64>>>,
    tcp: Mutex<Option<TcpRunning>>,
    ssh: Mutex<HashMap<String, CancellationToken>>,
}

struct TcpRunning {
    port: u16,
    lan: bool,
    cancel: CancellationToken,
    mdns: Option<mdns_sd::ServiceDaemon>,
}

impl LinkState {
    /// True while an approved session is open and a line arrived within `offline_after_s`.
    pub fn is_online(&self, device_id: &str, offline_after_s: i64) -> bool {
        self.sessions
            .lock()
            .unwrap()
            .get(device_id)
            .map(|s| s.last_line.lock().unwrap().elapsed() < Duration::from_secs(offline_after_s as u64))
            .unwrap_or(false)
    }

    /// True when `id` names a pending connection.
    pub fn is_pending(&self, id: &str) -> bool {
        self.pending.lock().unwrap().contains_key(id)
    }

    /// Ids of pending connections.
    pub fn pending_ids(&self) -> Vec<String> {
        let mut v: Vec<String> = self.pending.lock().unwrap().keys().cloned().collect();
        v.sort();
        v
    }

    /// Number of open approved sessions.
    pub fn online_count(&self) -> usize {
        self.sessions.lock().unwrap().len()
    }

    /// Pending connections as `Device`s (status `pending`; nothing stored).
    pub fn pending_devices(&self, now: i64) -> Vec<Device> {
        let _ = now;
        self.pending
            .lock()
            .unwrap()
            .iter()
            .filter(|(_, p)| !p.existing)
            .map(|(id, p)| Device {
                id: id.clone(),
                name: p.hello.name.clone().unwrap_or_else(|| id.clone()),
                kind: DeviceKind::Other,
                simulated: false,
                uid: Some(p.hello.uid.clone()),
                board: p.hello.board.clone(),
                transport: p.transport.clone(),
                status: DeviceStatus::Pending,
                last_seen: Some(p.last_seen),
                firmware: Some(Firmware {
                    name: p.hello.fw.name.clone(),
                    ver: p.hello.fw.ver.clone(),
                    build: p.hello.fw.build.clone(),
                    sketch_id: None,
                }),
                metrics: metrics_from_hello(&p.hello),
                commands: commands_from_hello(&p.hello),
                position: None,
                bridge: None,
                interval_ms: Some(5000),
                tags: Some(vec![]),
                notes: Some(String::new()),
                created_at: p.first_seen,
            })
            .collect()
    }

    /// Latest in-memory values of a pending device.
    pub fn pending_latest(&self, id: &str) -> Vec<(String, i64, Value)> {
        self.pending
            .lock()
            .unwrap()
            .get(id)
            .map(|p| {
                p.latest
                    .iter()
                    .map(|(k, (ts, v))| (k.clone(), *ts, v.clone()))
                    .collect()
            })
            .unwrap_or_default()
    }

    /// Port the TCP listener is bound to.
    pub fn tcp_port(&self) -> Option<u16> {
        self.tcp.lock().unwrap().as_ref().map(|t| t.port)
    }

    /// Whether the listener accepts the LAN.
    pub fn tcp_lan(&self) -> bool {
        self.tcp.lock().unwrap().as_ref().map(|t| t.lan).unwrap_or(false)
    }

    /// Whether mDNS is advertising.
    pub fn mdns_running(&self) -> bool {
        self.tcp
            .lock()
            .unwrap()
            .as_ref()
            .map(|t| t.mdns.is_some())
            .unwrap_or(false)
    }

    fn next_msg_id(&self) -> String {
        format!("c_{:04}", self.cmd_counter.fetch_add(1, Ordering::SeqCst) + 1)
    }

    fn session(&self, device_id: &str) -> Option<SessionHandle> {
        self.sessions.lock().unwrap().get(device_id).cloned()
    }

    /// Close a device's session (bye with `reason`).
    pub fn close(&self, device_id: &str, reason: ByeReason) {
        if let Some(s) = self.session(device_id) {
            let _ = s.out.send(Ctl::Close(reason));
        }
        if let Some(p) = self.pending.lock().unwrap().get(device_id) {
            let _ = p.out.send(Ctl::Close(reason));
        }
    }

    /// Stop the listener and every SSH supervisor.
    pub fn shutdown(&self) {
        if let Some(t) = self.tcp.lock().unwrap().take() {
            t.cancel.cancel();
            if let Some(m) = t.mdns {
                let _ = m.shutdown();
            }
        }
        for (_, c) in self.ssh.lock().unwrap().drain() {
            c.cancel();
        }
    }

    fn penalised(&self, ip: IpAddr, now: i64) -> bool {
        if self
            .penalties
            .lock()
            .unwrap()
            .get(&ip)
            .is_some_and(|until| *until > now)
        {
            return true;
        }
        let mut f = self.failures.lock().unwrap();
        let list = f.entry(ip).or_default();
        list.retain(|t| now - t < 60_000);
        list.len() >= MAX_FAILURES_PER_MIN
    }

    fn record_failure(&self, ip: IpAddr, now: i64) {
        self.penalties.lock().unwrap().insert(ip, now + AUTH_PENALTY_MS);
        self.failures.lock().unwrap().entry(ip).or_default().push(now);
    }
}

fn metrics_from_hello(h: &Hello) -> Vec<MetricDecl> {
    h.metrics
        .as_ref()
        .map(|ms| {
            ms.iter()
                .map(|m| MetricDecl {
                    key: m.k.clone(),
                    unit: m.u.clone(),
                    kind: m.kind.unwrap_or(MetricKind::Number),
                    label: m.label.clone(),
                })
                .collect()
        })
        .unwrap_or_default()
}

fn commands_from_hello(h: &Hello) -> Vec<CommandDecl> {
    h.cmds
        .as_ref()
        .map(|cs| {
            cs.iter()
                .map(|c| CommandDecl {
                    name: c.n.clone(),
                    label: c.label.clone(),
                    args: c.args.clone(),
                })
                .collect()
        })
        .unwrap_or_default()
}

// ---- the hub ---------------------------------------------------------------------------------------------

/// The daemon's [`LinkHub`].
pub struct Hub {
    core: Weak<Core>,
    rt: tokio::runtime::Handle,
}

impl Hub {
    /// A hub for `core`, spawning sessions on the current runtime.
    pub fn new(core: &Arc<Core>) -> Hub {
        Hub {
            core: Arc::downgrade(core),
            rt: tokio::runtime::Handle::current(),
        }
    }
}

impl LinkHub for Hub {
    fn attach(&self, meta: TransportMeta) -> LinkEnd {
        let (to_host, from_device) = mpsc::channel::<String>(256);
        let (to_device, from_host) = mpsc::channel::<String>(256);
        if let Some(core) = self.core.upgrade() {
            self.rt.spawn(run_session(core, meta, from_device, to_device));
        }
        LinkEnd { to_host, from_host }
    }
}

// ---- one session -----------------------------------------------------------------------------------------

enum Decision {
    Approved {
        device_id: String,
        welcome_mac: Option<String>,
    },
    Pending {
        id: String,
        existing: bool,
    },
    Reject {
        bye: Option<ByeReason>,
    },
}

enum State {
    Approved(String),
    Pending(String),
}

struct Wire {
    tx: mpsc::Sender<String>,
    max_line: usize,
}

impl Wire {
    async fn send(&self, m: &Message) -> bool {
        match tlp::encode_line_max(m, self.max_line) {
            Ok(mut line) => {
                line.pop();
                self.tx.send(line).await.is_ok()
            }
            Err(e) => {
                tracing::warn!("not sending {}: {e}", m.type_name());
                true
            }
        }
    }
}

fn peer_ip(t: &Transport) -> Option<IpAddr> {
    match t {
        Transport::Tcp(TransportTcp { peer: Some(p) }) => p.parse::<SocketAddr>().ok().map(|a| a.ip()),
        _ => None,
    }
}

fn peer_text(t: &Transport) -> String {
    match t {
        Transport::Tcp(t) => t.peer.clone().unwrap_or_else(|| "an unknown address".into()),
        Transport::Serial(s) => s.port.clone(),
        Transport::Ssh(s) => s.target.clone(),
    }
}

async fn run_session(core: Arc<Core>, meta: TransportMeta, mut rx: mpsc::Receiver<String>, tx: mpsc::Sender<String>) {
    let sid = core.link.next_sid.fetch_add(1, Ordering::SeqCst) + 1;
    let mut wire = Wire {
        tx,
        max_line: tlp::MAX_LINE_DEFAULT,
    };
    let nonce = core.entropy().nonce();
    let challenge = Message::Challenge(Challenge {
        v: Default::default(),
        nonce: nonce.clone(),
        host: core.opts.challenge_host.clone(),
    });
    if !wire.send(&challenge).await {
        return;
    }
    // Serial: one challenge per session; the port broker repeats it on its own schedule (it knows when the board
    // prints, restarts or comes back) and the session has no hello deadline.
    let serial = matches!(meta.kind, TransportKind::Serial);
    let started = Instant::now();
    let mut bad = BadLines::default();

    // Phase 1: wait for hello.
    let hello = loop {
        let deadline = started + core.opts.hello_timeout;
        tokio::select! {
            line = rx.recv() => {
                let Some(line) = line else { return };
                match tlp::decode_line(&line) {
                    Ok(Message::Hello(h)) => break h,
                    Ok(Message::Bye(_)) => return,
                    Ok(_) => {}
                    Err(e) => {
                        if serial && !line.trim_start().starts_with('{') {
                            continue; // boot noise: monitor text only
                        }
                        tracing::debug!("bad line before hello: {e}");
                        if bad.hit() {
                            let _ = wire.send(&bye(ByeReason::Protocol)).await;
                            return;
                        }
                    }
                }
            }
            _ = tokio::time::sleep_until(deadline), if !serial => {
                tracing::debug!("no hello within {:?}", core.opts.hello_timeout);
                return;
            }
            _ = core.cancel.cancelled() => return,
        }
    };
    wire.max_line = hello.max_line();

    let (ctl_tx, mut ctl_rx) = mpsc::unbounded_channel::<Ctl>();
    let last_line = Arc::new(Mutex::new(Instant::now()));
    let mut state = match authorize(&core, &meta, &hello, &nonce) {
        Decision::Reject { bye: b } => {
            if let Some(r) = b {
                let _ = wire.send(&bye(r)).await;
            }
            return;
        }
        Decision::Pending { id, existing } => {
            let now = core.now();
            let welcome = Message::Welcome(Welcome {
                v: Default::default(),
                id: id.clone(),
                time: now,
                interval_ms: 5000,
                state: WelcomeState::Pending,
                mac: None,
                key: None,
            });
            if !wire.send(&welcome).await {
                return;
            }
            core.link.pending.lock().unwrap().insert(
                id.clone(),
                PendingDev {
                    sid,
                    out: ctl_tx.clone(),
                    hello: hello.clone(),
                    transport: meta.transport.clone(),
                    first_seen: now,
                    last_seen: now,
                    latest: BTreeMap::new(),
                    existing,
                },
            );
            core.event(
                EventType::DevicePending,
                Some(&id),
                None,
                None,
                &format!("A new device ({}) is waiting to be approved.", hello.uid),
                json_obj(json!({"uid": hello.uid, "peer": peer_text(&meta.transport)})),
            );
            core.device_changed(&id);
            State::Pending(id)
        }
        Decision::Approved { device_id, welcome_mac } => {
            let interval = core
                .store
                .device_get(&device_id)
                .ok()
                .flatten()
                .map(|d| d.interval_ms)
                .unwrap_or(5000);
            let welcome = Message::Welcome(Welcome {
                v: Default::default(),
                id: device_id.clone(),
                time: core.now(),
                interval_ms: interval,
                state: WelcomeState::Approved,
                mac: welcome_mac,
                key: None,
            });
            if !wire.send(&welcome).await {
                return;
            }
            go_online(
                &core,
                &device_id,
                sid,
                &ctl_tx,
                &last_line,
                wire.max_line,
                peer_ip(&meta.transport),
            );
            State::Approved(device_id)
        }
    };

    // Phase 2: the session.
    let heartbeat = Duration::from_secs(core.cfg().heartbeat_s() as u64);
    let mut tick = tokio::time::interval(Duration::from_millis(250));
    let mut ping_sent: Option<Instant> = None;
    let mut rate = RateLimit::default();
    let mut end_reason: Option<ByeReason> = None;
    loop {
        tokio::select! {
            line = rx.recv() => {
                let Some(line) = line else { break };
                *last_line.lock().unwrap() = Instant::now();
                ping_sent = None;
                if !rate.allow() {
                    if rate.should_warn() && let State::Approved(id) = &state {
                        core.log(id, LogEntrySource::Link, LogLevel::Warn,
                            "More than 20 lines per second: extra lines are dropped.", None);
                    }
                    continue;
                }
                match tlp::decode_line(&line) {
                    Ok(msg) => {
                        if let Some(reason) = handle_message(&core, &mut state, msg, &wire).await {
                            end_reason = Some(reason);
                            break;
                        }
                    }
                    Err(e) => {
                        let plain = !line.trim_start().starts_with('{');
                        if plain && serial {
                            // Plain Serial.println output from a device: also its log.
                            if let State::Approved(id) = &state {
                                core.log(id, LogEntrySource::Device, LogLevel::Info, &line, None);
                            }
                            continue;
                        }
                        if let State::Approved(id) = &state {
                            core.log(id, LogEntrySource::Link, LogLevel::Warn,
                                &format!("Dropped a line that is not valid TLP: {e}"), None);
                        }
                        if bad.hit() {
                            let _ = wire.send(&bye(ByeReason::Protocol)).await;
                            end_reason = Some(ByeReason::Protocol);
                            break;
                        }
                    }
                }
            }
            ctl = ctl_rx.recv() => {
                match ctl {
                    Some(Ctl::Send(m)) => { if !wire.send(&m).await { break; } }
                    Some(Ctl::Approve { device_id, key }) => {
                        let interval = core.store.device_get(&device_id).ok().flatten().map(|d| d.interval_ms).unwrap_or(5000);
                        let w = Message::Welcome(Welcome {
                            v: Default::default(),
                            id: device_id.clone(),
                            time: core.now(),
                            interval_ms: interval,
                            state: WelcomeState::Approved,
                            mac: None,
                            key,
                        });
                        if let State::Pending(pid) = &state {
                            core.link.pending.lock().unwrap().remove(pid);
                            if pid != &device_id {
                                core.emit(twinlet_proto::api::Notification::DeviceRemoved(
                                    twinlet_proto::api::DeviceRemovedNotification { device_id: pid.clone() }));
                            }
                        }
                        if !wire.send(&w).await { break; }
                        update_record_from_hello(&core, &device_id, &hello, &meta);
                        go_online(&core, &device_id, sid, &ctl_tx, &last_line, wire.max_line, peer_ip(&meta.transport));
                        state = State::Approved(device_id);
                    }
                    Some(Ctl::Close(r)) => {
                        let _ = wire.send(&bye(r)).await;
                        end_reason = Some(r);
                        break;
                    }
                    None => break,
                }
            }
            _ = tick.tick() => {
                let silent = last_line.lock().unwrap().elapsed();
                match ping_sent {
                    None if silent >= heartbeat => {
                        if !wire.send(&Message::Ping).await { break; }
                        ping_sent = Some(Instant::now());
                    }
                    Some(at) if at.elapsed() >= core.opts.pong_timeout => {
                        tracing::debug!("no answer to ping: closing");
                        break;
                    }
                    _ => {}
                }
            }
            _ = core.cancel.cancelled() => {
                let _ = wire.send(&bye(ByeReason::Shutdown)).await;
                break;
            }
        }
    }

    // Cleanup.
    match state {
        State::Pending(id) => {
            let removed = {
                let mut p = core.link.pending.lock().unwrap();
                if p.get(&id).is_some_and(|d| d.sid == sid) {
                    p.remove(&id)
                } else {
                    None
                }
            };
            if let Some(d) = removed
                && !d.existing
            {
                core.emit(twinlet_proto::api::Notification::DeviceRemoved(
                    twinlet_proto::api::DeviceRemovedNotification { device_id: id },
                ));
            }
        }
        State::Approved(id) => {
            let mine = {
                let mut s = core.link.sessions.lock().unwrap();
                if s.get(&id).is_some_and(|h| h.sid == sid) {
                    s.remove(&id);
                    true
                } else {
                    false
                }
            };
            if mine && end_reason != Some(ByeReason::Replaced) {
                let why = match end_reason {
                    Some(r) => format!(
                        " (said bye: {})",
                        serde_json::to_value(r)
                            .ok()
                            .and_then(|v| v.as_str().map(str::to_string))
                            .unwrap_or_default()
                    ),
                    None => String::new(),
                };
                core.event(
                    EventType::DeviceOffline,
                    Some(&id),
                    None,
                    None,
                    &format!("{} went offline{why}.", display_name(&core, &id)),
                    JsonObject::new(),
                );
                core.device_changed(&id);
            }
        }
    }
}

fn bye(reason: ByeReason) -> Message {
    Message::Bye(Bye {
        reason,
        back_in_s: None,
        msg: None,
    })
}

fn json_obj(v: serde_json::Value) -> JsonObject {
    v.as_object().cloned().unwrap_or_default()
}

fn display_name(core: &Core, id: &str) -> String {
    core.store
        .device_get(id)
        .ok()
        .flatten()
        .map(|d| d.name)
        .unwrap_or_else(|| id.to_string())
}

/// Register an approved session (replacing an older one for the same device) and announce it.
fn go_online(
    core: &Arc<Core>,
    device_id: &str,
    sid: u64,
    out: &mpsc::UnboundedSender<Ctl>,
    last_line: &Arc<Mutex<Instant>>,
    max_line: usize,
    peer: Option<IpAddr>,
) {
    let old = core.link.sessions.lock().unwrap().insert(
        device_id.to_string(),
        SessionHandle {
            sid,
            out: out.clone(),
            last_line: last_line.clone(),
            max_line,
            peer,
        },
    );
    if let Some(old) = old {
        let _ = old.out.send(Ctl::Close(ByeReason::Replaced));
    }
    let now = core.now();
    let _ = core.store.device_touch(device_id, now);
    core.event(
        EventType::DeviceOnline,
        Some(device_id),
        None,
        None,
        &format!("{} is online.", display_name(core, device_id)),
        JsonObject::new(),
    );
    core.device_changed(device_id);
}

/// The LAN authentication table and auto-registration (`02-protocols.md` § Authentication, § Serial).
fn authorize(core: &Arc<Core>, meta: &TransportMeta, hello: &Hello, nonce: &str) -> Decision {
    let now = core.now();
    let existing = match core.store.device_by_uid(&hello.uid) {
        Ok(Some(r)) => Some(r),
        _ => hello
            .id
            .as_ref()
            .and_then(|id| core.store.device_get(id).ok().flatten())
            .filter(|r| r.uid.is_none() || r.uid.as_deref() == Some(hello.uid.as_str())),
    };
    // A transport that names its device: the SSH target, or the USB adapter's stable identity.
    let existing = existing.or_else(|| {
        core.store.device_list().ok()?.into_iter().find(|r| {
            (r.uid.is_none() || r.uid.as_deref() == Some(hello.uid.as_str()))
                && same_endpoint(&r.transport, &meta.transport)
        })
    });
    let serialish = matches!(meta.kind, TransportKind::Serial | TransportKind::Bridge);
    match existing {
        Some(rec) => {
            let key = core.secrets.lock().unwrap().key(&rec.id);
            let mac_ok = match (&key, &hello.mac) {
                (Some(k), Some(m)) if !serialish => tlp::auth::verify_hello_mac(k, nonce, &hello.uid, m),
                _ => false,
            };
            let welcome_mac = match (&key, &hello.cn) {
                (Some(k), Some(cn)) if mac_ok => Some(tlp::auth::host_mac(k, cn, nonce)),
                _ => None,
            };
            // A device that holds a pairing key proves it on every network link, loopback included:
            // any local process can reach the loopback listener, so "trusted" there only adopts or
            // admits devices that have no key yet.
            let needs_mac = key.is_some() && matches!(meta.kind, TransportKind::Tcp);
            if (meta.trusted && !needs_mac) || mac_ok {
                update_record_from_hello(core, &rec.id, hello, meta);
                return Decision::Approved {
                    device_id: rec.id,
                    welcome_mac,
                };
            }
            if key.is_none() {
                return pending_or_reject(core, rec.id, true);
            }
            // Known device, wrong or missing proof.
            if let Some(ip) = peer_ip(&meta.transport) {
                core.link.record_failure(ip, now);
            }
            let err = ApiError::new(ErrorCode::AuthFailed).with("peer", peer_text(&meta.transport));
            core.log(&rec.id, LogEntrySource::Link, LogLevel::Warn, &err.message(), None);
            core.event(
                EventType::AuthFailed,
                Some(&rec.id),
                None,
                None,
                &err.message(),
                json_obj(json!({"peer": peer_text(&meta.transport)})),
            );
            tracing::warn!("{}", err.message());
            Decision::Reject {
                bye: Some(ByeReason::Auth),
            }
        }
        None => {
            let auto = meta.trusted && (!serialish || core.cfg().serial_auto_adopt());
            if auto {
                let base = hello
                    .id
                    .clone()
                    .filter(|id| tlp::is_slug_id(id))
                    .unwrap_or_else(|| crate::util::slug(&hello.uid));
                let id = core.free_device_id(&base);
                let kind = match meta.kind {
                    TransportKind::Bridge | TransportKind::Tcp => "other",
                    TransportKind::Serial => "arduino",
                    TransportKind::Ssh => "linux",
                };
                let rec = DeviceRec {
                    id: id.clone(),
                    name: hello.name.clone().unwrap_or_else(|| id.clone()),
                    kind: kind.into(),
                    simulated: false,
                    uid: Some(hello.uid.clone()),
                    board: hello.board.clone(),
                    transport: meta.transport.clone(),
                    approved: true,
                    last_seen: Some(now),
                    firmware: None,
                    sketch_id: None,
                    metrics: vec![],
                    commands: vec![],
                    position: None,
                    bridge: meta.bridge.clone(),
                    interval_ms: 5000,
                    tags: vec![],
                    notes: String::new(),
                    created_at: now,
                };
                if let Err(e) = core.store.device_insert(&rec) {
                    tracing::warn!("cannot register {}: {e}", hello.uid);
                    return Decision::Reject { bye: None };
                }
                update_record_from_hello(core, &id, hello, meta);
                Decision::Approved {
                    device_id: id,
                    welcome_mac: None,
                }
            } else {
                let base = crate::util::slug(&hello.uid);
                let id = if core.link.is_pending(&base) {
                    base
                } else {
                    core.free_device_id(&base)
                };
                pending_or_reject(core, id, false)
            }
        }
    }
}

fn pending_or_reject(core: &Core, id: String, existing: bool) -> Decision {
    let n = core.link.pending.lock().unwrap().len();
    if n >= MAX_PENDING && !core.link.is_pending(&id) {
        return Decision::Reject { bye: None };
    }
    if let Some(old) = core.link.pending.lock().unwrap().get(&id) {
        let _ = old.out.send(Ctl::Close(ByeReason::Replaced));
    }
    Decision::Pending { id, existing }
}

/// What a fresh hello says about an approved device: firmware, capabilities, transport.
fn update_record_from_hello(core: &Arc<Core>, device_id: &str, hello: &Hello, meta: &TransportMeta) {
    let Ok(Some(mut rec)) = core.store.device_get(device_id) else {
        return;
    };
    let now = core.now();
    if rec.uid.is_none() {
        rec.uid = Some(hello.uid.clone());
    }
    let fw_old = rec.firmware.clone();
    let fw_new = Firmware {
        name: hello.fw.name.clone(),
        ver: hello.fw.ver.clone(),
        build: hello.fw.build.clone(),
        sketch_id: rec.sketch_id.clone(),
    };
    let changed = fw_old
        .as_ref()
        .is_some_and(|o| o.name != fw_new.name || o.ver != fw_new.ver || o.build != fw_new.build);
    rec.firmware = Some(fw_new.clone());
    // Declared metrics first, then keys seen earlier that the hello does not declare.
    let mut metrics = metrics_from_hello(hello);
    for m in &rec.metrics {
        if !metrics.iter().any(|x| x.key == m.key) {
            metrics.push(m.clone());
        }
    }
    rec.metrics = metrics;
    let cmds = commands_from_hello(hello);
    if !cmds.is_empty() || hello.cmds.is_some() {
        rec.commands = cmds;
    }
    if rec.board.is_none() {
        rec.board = hello.board.clone();
    }
    rec.transport = merge_transport(&rec.transport, &meta.transport);
    if matches!(meta.kind, TransportKind::Bridge) && meta.bridge.is_some() {
        rec.bridge = meta.bridge.clone();
    }
    rec.last_seen = Some(now);
    let _ = core.store.device_put(&rec);
    if changed {
        core.event(
            EventType::FirmwareChanged,
            Some(device_id),
            None,
            None,
            &format!("{} now runs {} {}.", rec.name, fw_new.name, fw_new.ver),
            json_obj(json!({"from": fw_old, "to": fw_new})),
        );
    }
}

/// The same SSH target, or the same USB adapter (serial number or by-id name) on a serial port.
fn same_endpoint(stored: &Transport, now: &Transport) -> bool {
    match (stored, now) {
        (Transport::Ssh(a), Transport::Ssh(b)) => a.target == b.target,
        (Transport::Serial(a), Transport::Serial(b)) => match (&a.usb, &b.usb) {
            (Some(x), Some(y)) => {
                x.vid == y.vid
                    && x.pid == y.pid
                    && ((x.serial.is_some() && x.serial == y.serial) || (x.by_id.is_some() && x.by_id == y.by_id))
            }
            _ => false,
        },
        _ => false,
    }
}

/// Keep the stored USB identity when a transport reports less.
fn merge_transport(old: &Transport, new: &Transport) -> Transport {
    match (old, new) {
        (Transport::Serial(o), Transport::Serial(n)) => {
            let mut n = n.clone();
            if n.usb.is_none() {
                n.usb = o.usb.clone();
            }
            if n.baud.is_none() {
                n.baud = o.baud;
            }
            Transport::Serial(n)
        }
        (Transport::Ssh(o), Transport::Tcp(_)) => Transport::Ssh(o.clone()),
        _ => new.clone(),
    }
}

/// One received message after hello. Returns `Some(reason)` when the session ends.
async fn handle_message(core: &Arc<Core>, state: &mut State, msg: Message, wire: &Wire) -> Option<ByeReason> {
    match msg {
        Message::Tel(t) => match state {
            State::Approved(id) => {
                let _ = core.store.device_touch(id, core.now());
                core.ingest_tel(id, t.ts, &t.m);
            }
            State::Pending(id) => {
                let now = core.now();
                if let Some(p) = core.link.pending.lock().unwrap().get_mut(id) {
                    p.last_seen = now;
                    for (k, v) in t.m {
                        p.latest.insert(k, (t.ts.unwrap_or(now), v));
                    }
                }
            }
        },
        Message::Log(l) => {
            if let State::Approved(id) = state {
                core.log(id, LogEntrySource::Device, l.lvl, &l.msg, l.ts);
            }
        }
        Message::Ack(a) => {
            let waiter = core.link.acks.lock().unwrap().remove(&a.id);
            if let Some(w) = waiter {
                let _ = w.send(a);
            }
        }
        Message::Ping => {
            let _ = wire.send(&Message::Pong).await;
        }
        Message::Pong => {}
        Message::Bye(b) => return Some(b.reason),
        // Host-to-device types, a repeated hello, unknown types: ignored.
        _ => {}
    }
    if let State::Approved(id) = state {
        let _ = core.store.device_touch(id, core.now());
    }
    None
}

#[derive(Default)]
struct BadLines(Vec<Instant>);

impl BadLines {
    /// Count one bad line; true when three arrived within 60 s.
    fn hit(&mut self) -> bool {
        let now = Instant::now();
        self.0.retain(|t| now.duration_since(*t) < Duration::from_secs(60));
        self.0.push(now);
        self.0.len() >= 3
    }
}

#[derive(Default)]
struct RateLimit {
    window: Option<Instant>,
    count: usize,
    warned: Option<Instant>,
}

impl RateLimit {
    fn allow(&mut self) -> bool {
        let now = Instant::now();
        match self.window {
            Some(w) if now.duration_since(w) < Duration::from_secs(1) => {
                self.count += 1;
                self.count <= MAX_LINES_PER_S
            }
            _ => {
                self.window = Some(now);
                self.count = 1;
                true
            }
        }
    }
    fn should_warn(&mut self) -> bool {
        let now = Instant::now();
        if self
            .warned
            .is_none_or(|w| now.duration_since(w) >= Duration::from_secs(60))
        {
            self.warned = Some(now);
            true
        } else {
            false
        }
    }
}

// ---- commands --------------------------------------------------------------------------------------------

/// Outcome of a command that reached the device.
pub struct CommandOutcome {
    pub command_id: String,
    pub result: Option<JsonObject>,
    pub elapsed_ms: i64,
}

/// Send a command and wait for its acknowledgement (`02-protocols.md` § Commands). Errors:
/// DEVICE_PENDING, COMMAND_UNKNOWN, DEVICE_OFFLINE, COMMAND_REJECTED, COMMAND_TIMEOUT.
pub async fn send_command(
    core: &Arc<Core>,
    device_id: &str,
    name: &str,
    args: Option<JsonObject>,
    timeout_s: f64,
    origin: &str,
) -> Result<CommandOutcome, ApiError> {
    if core.link.is_pending(device_id) && core.store.device_get(device_id).ok().flatten().is_none() {
        return Err(ApiError::new(ErrorCode::DevicePending).with("device", device_id));
    }
    let rec = core.device_rec(device_id)?;
    let declared = rec.commands.iter().any(|c| c.name == name)
        || rec
            .bridge
            .as_ref()
            .and_then(|b| b.commands.as_ref())
            .is_some_and(|cs| cs.iter().any(|c| c.name == name));
    if !declared {
        return Err(ApiError::new(ErrorCode::CommandUnknown)
            .with("device", rec.name.clone())
            .with("name", name));
    }
    let offline = || {
        ApiError::new(ErrorCode::DeviceOffline)
            .with("device", rec.name.clone())
            .with("ago", crate::util::ago(core.now(), rec.last_seen))
    };
    if !core.link.is_online(device_id, core.cfg().offline_after_s()) {
        return Err(offline());
    }
    let session = core.link.session(device_id).ok_or_else(offline)?;
    let id = core.link.next_msg_id();
    let (wtx, wrx) = oneshot::channel();
    core.link.acks.lock().unwrap().insert(id.clone(), wtx);
    let ttl_ms = ((timeout_s * 1000.0).round() as i64).max(100);
    let cmd = Message::Cmd(Cmd {
        id: id.clone(),
        name: name.to_string(),
        args: args.clone(),
        ttl_ms: Some(ttl_ms),
    });
    if tlp::encode_line_max(&cmd, session.max_line).is_err() {
        core.link.acks.lock().unwrap().remove(&id);
        return Err(ApiError::invalid_params(format!(
            "The command is longer than {} bytes, the most this device accepts in one line.",
            session.max_line
        )));
    }
    let sent_at = core.now();
    let started = Instant::now();
    let mut rec_cmd = CommandRec {
        id: id.clone(),
        device_id: device_id.to_string(),
        name: name.to_string(),
        args: args.clone().unwrap_or_default(),
        state: "sent".into(),
        sent_at,
        acked_at: None,
        result: None,
        err: None,
        origin: origin.to_string(),
    };
    let _ = core.store.command_insert(&rec_cmd);
    if session.out.send(Ctl::Send(Box::new(cmd))).is_err() {
        core.link.acks.lock().unwrap().remove(&id);
        return Err(offline());
    }
    let args_text = args
        .as_ref()
        .map(|a| serde_json::to_string(a).unwrap_or_default())
        .unwrap_or_default();
    core.event(
        EventType::CommandSent,
        Some(device_id),
        None,
        None,
        &format!("Sent \"{name}\" {args_text} to {}.", rec.name).replace("  ", " "),
        json_obj(json!({"command_id": id, "name": name, "origin": origin})),
    );
    let outcome = tokio::time::timeout(Duration::from_secs_f64(timeout_s.max(0.1)), wrx).await;
    let elapsed_ms = started.elapsed().as_millis() as i64;
    match outcome {
        Ok(Ok(ack)) if ack.ok => {
            rec_cmd.state = "acked".into();
            rec_cmd.acked_at = Some(core.now());
            rec_cmd.result = ack.result.clone();
            let _ = core.store.command_insert(&rec_cmd);
            core.event(
                EventType::CommandAcked,
                Some(device_id),
                None,
                None,
                &format!("{} acknowledged \"{name}\".", rec.name),
                json_obj(json!({"command_id": id, "result": ack.result})),
            );
            Ok(CommandOutcome {
                command_id: id,
                result: ack.result,
                elapsed_ms,
            })
        }
        Ok(Ok(ack)) => {
            let why = ack.err.clone().unwrap_or_else(|| "it could not do it".into());
            rec_cmd.state = "rejected".into();
            rec_cmd.acked_at = Some(core.now());
            rec_cmd.err = Some(why.clone());
            let _ = core.store.command_insert(&rec_cmd);
            core.event(
                EventType::CommandFailed,
                Some(device_id),
                None,
                None,
                &format!("{} refused \"{name}\": {why}", rec.name),
                json_obj(json!({"command_id": id, "err": why})),
            );
            Err(ApiError::new(ErrorCode::CommandRejected)
                .with("device", rec.name.clone())
                .with("device_message", why)
                .with("command_id", id))
        }
        _ => {
            core.link.acks.lock().unwrap().remove(&id);
            rec_cmd.state = "timeout".into();
            rec_cmd.err = Some("no acknowledgement".into());
            let _ = core.store.command_insert(&rec_cmd);
            core.event(
                EventType::CommandFailed,
                Some(device_id),
                None,
                None,
                &format!("{} did not acknowledge \"{name}\" in time.", rec.name),
                json_obj(json!({"command_id": id, "err": "timeout"})),
            );
            Err(ApiError::new(ErrorCode::CommandTimeout)
                .with("device", rec.name.clone())
                .with("name", name)
                .with("timeout_s", trim_num(timeout_s))
                .with("command_id", id))
        }
    }
}

fn trim_num(f: f64) -> serde_json::Value {
    if f.fract() == 0.0 { json!(f as i64) } else { json!(f) }
}

/// Send `cfg{interval_ms}` to an online device (the ack is not waited for).
pub fn send_interval(core: &Core, device_id: &str, interval_ms: i64) -> bool {
    let Some(s) = core.link.session(device_id) else {
        return false;
    };
    let id = core.link.next_msg_id();
    s.out
        .send(Ctl::Send(Box::new(Message::Cfg(Cfg {
            id,
            interval_ms: Some(interval_ms),
        }))))
        .is_ok()
}

/// A person approved a pending device: create its record (with a pairing key) and send the second
/// `welcome`. Returns the new device id.
pub fn approve_pending(
    core: &Arc<Core>,
    pending_id: &str,
    new_id: Option<&str>,
    name: Option<&str>,
) -> Result<String, ApiError> {
    let p = core
        .link
        .pending
        .lock()
        .unwrap()
        .get(pending_id)
        .cloned()
        .ok_or_else(|| ApiError::not_found("pending device", pending_id))?;
    let now = core.now();
    let device_id = if p.existing {
        pending_id.to_string()
    } else {
        let id = new_id.unwrap_or(pending_id).to_string();
        if core.store.device_get(&id).map_err(ApiError::internal)?.is_some() {
            return Err(ApiError::already_exists("device", &id));
        }
        let rec = DeviceRec {
            id: id.clone(),
            name: name
                .map(str::to_string)
                .or_else(|| p.hello.name.clone())
                .unwrap_or_else(|| id.clone()),
            kind: "arduino".into(),
            simulated: false,
            uid: Some(p.hello.uid.clone()),
            board: p.hello.board.clone(),
            transport: p.transport.clone(),
            approved: true,
            last_seen: Some(now),
            firmware: None,
            sketch_id: None,
            metrics: vec![],
            commands: vec![],
            position: None,
            bridge: None,
            interval_ms: 5000,
            tags: vec![],
            notes: String::new(),
            created_at: now,
        };
        core.store.device_insert(&rec).map_err(ApiError::internal)?;
        id
    };
    if let (true, Some(n)) = (p.existing, name)
        && let Ok(Some(mut rec)) = core.store.device_get(&device_id)
    {
        rec.name = n.to_string();
        let _ = core.store.device_put(&rec);
    }
    let key = core.entropy().key();
    core.secrets
        .lock()
        .unwrap()
        .set_key(&device_id, &key)
        .map_err(ApiError::internal)?;
    let _ = p.out.send(Ctl::Approve {
        device_id: device_id.clone(),
        key: Some(tlp::auth::encode_key(&key)),
    });
    Ok(device_id)
}

// ---- TCP listener and mDNS -------------------------------------------------------------------------------

/// Bind the TLP listener: 127.0.0.1 when `lan` is off, every interface when on (and advertise it).
pub async fn start_tcp(core: &Arc<Core>, lan: bool) -> Result<u16, String> {
    let port = core.opts.tcp_port.unwrap_or_else(|| core.cfg().tcp_port());
    let addr: SocketAddr = if lan {
        SocketAddr::from(([0, 0, 0, 0], port))
    } else {
        SocketAddr::from(([127, 0, 0, 1], port))
    };
    // Stop the previous listener first: the new one may need the same port.
    if let Some(old) = core.link.tcp.lock().unwrap().take() {
        old.cancel.cancel();
        if let Some(m) = old.mdns {
            let _ = m.shutdown();
        }
    }
    if !lan {
        // Switching LAN listening off ends the sessions of devices on the local network.
        let lan_sessions: Vec<String> = core
            .link
            .sessions
            .lock()
            .unwrap()
            .iter()
            .filter(|(_, s)| s.peer.is_some_and(|ip| !ip.is_loopback()))
            .map(|(id, _)| id.clone())
            .collect();
        for id in lan_sessions {
            core.link.close(&id, ByeReason::Other);
        }
    }
    let mut tries = 0;
    let listener = loop {
        match tokio::net::TcpListener::bind(addr).await {
            Ok(l) => break l,
            Err(e) if tries < 20 && e.kind() == std::io::ErrorKind::AddrInUse => {
                tries += 1;
                tokio::time::sleep(Duration::from_millis(50)).await;
            }
            // The port stays taken (another user's Twinlet on this machine, or another program): simulators and
            // USB devices do not care which port the loopback listener has, so take a free one rather than not
            // starting at all, and say so (LAN devices and the firmware's default expect the configured port).
            Err(e) if e.kind() == std::io::ErrorKind::AddrInUse && port != 0 => {
                let any = SocketAddr::new(addr.ip(), 0);
                match tokio::net::TcpListener::bind(any).await {
                    Ok(l) => {
                        let got = l.local_addr().map(|a| a.port()).unwrap_or(0);
                        tracing::warn!("port {port} is in use; devices connect on port {got} instead");
                        core.attention_add(&format!(
                            "TCP port {port} is used by another program, so Twinlet listens on port {got}. \
                             Simulators and USB boards are not affected; boards on the network need port {got}."
                        ));
                        break l;
                    }
                    Err(e2) => {
                        return Err(format!(
                            "cannot listen for devices on {addr}: {e}; no free port either: {e2}"
                        ));
                    }
                }
            }
            Err(e) => return Err(format!("cannot listen for devices on {addr}: {e}")),
        }
    };
    let bound = listener.local_addr().map_err(|e| e.to_string())?.port();
    let cancel = core.cancel.child_token();
    let mdns = if lan && core.cfg().mdns() && core.opts.mdns {
        advertise(bound)
    } else {
        None
    };
    *core.link.tcp.lock().unwrap() = Some(TcpRunning {
        port: bound,
        lan,
        cancel: cancel.clone(),
        mdns,
    });
    let c = core.clone();
    tokio::spawn(async move {
        loop {
            tokio::select! {
                acc = listener.accept() => match acc {
                    Ok((stream, peer)) => {
                        if c.link.penalised(peer.ip(), c.now()) {
                            drop(stream); // closed without answer
                            continue;
                        }
                        let trusted = c.cfg().allow_loopback_unauthenticated() && peer.ip().is_loopback();
                        let meta = TransportMeta {
                            kind: TransportKind::Tcp,
                            trusted,
                            transport: Transport::Tcp(TransportTcp { peer: Some(peer.to_string()) }),
                            bridge: None,
                        };
                        let end = c.hub.get().expect("hub").attach(meta);
                        tokio::spawn(pump_tcp(stream, end, c.cancel.child_token()));
                    }
                    Err(e) => {
                        tracing::warn!("accept: {e}");
                        tokio::time::sleep(Duration::from_millis(100)).await;
                    }
                },
                _ = cancel.cancelled() => break,
            }
        }
    });
    Ok(bound)
}

async fn pump_tcp(stream: tokio::net::TcpStream, end: LinkEnd, cancel: CancellationToken) {
    let (r, mut w) = stream.into_split();
    let LinkEnd { to_host, mut from_host } = end;
    let mut lines = FramedRead::new(r, LinesCodec::new_with_max_length(tlp::MAX_LINE_HOST));
    let reader = tokio::spawn(async move {
        while let Some(item) = lines.next().await {
            match item {
                Ok(line) => {
                    if to_host.send(line).await.is_err() {
                        break;
                    }
                }
                Err(LinesCodecError::MaxLineLengthExceeded) => continue,
                Err(_) => break,
            }
        }
    });
    loop {
        tokio::select! {
            out = from_host.recv() => match out {
                Some(mut line) => {
                    line.push('\n');
                    if w.write_all(line.as_bytes()).await.is_err() { break; }
                }
                None => break,
            },
            _ = cancel.cancelled() => break,
        }
    }
    let _ = w.shutdown().await;
    reader.abort();
}

fn advertise(port: u16) -> Option<mdns_sd::ServiceDaemon> {
    let host = hostname();
    let d = mdns_sd::ServiceDaemon::new().ok()?;
    let props = [("v", "1"), ("host", host.as_str())];
    let info = mdns_sd::ServiceInfo::new(
        "_twinlet._tcp.local.",
        &host,
        &format!("{host}.local."),
        "",
        port,
        &props[..],
    )
    .ok()?
    .enable_addr_auto();
    d.register(info).ok()?;
    Some(d)
}

/// This machine's host name (at most 40 characters, for `challenge.host`).
pub fn hostname() -> String {
    std::fs::read_to_string("/proc/sys/kernel/hostname")
        .map(|s| s.trim().chars().take(40).collect())
        .ok()
        .filter(|s: &String| !s.is_empty())
        .unwrap_or_else(|| "twinlet".into())
}

/// Browse `_arduino._tcp` for boards that accept over-the-air upload.
pub async fn browse_arduino(timeout: Duration) -> Vec<(String, String, Option<String>)> {
    let Ok(d) = mdns_sd::ServiceDaemon::new() else {
        return vec![];
    };
    let Ok(rx) = d.browse("_arduino._tcp.local.") else {
        return vec![];
    };
    let mut out = Vec::new();
    let deadline = Instant::now() + timeout;
    while let Ok(Ok(ev)) = tokio::time::timeout_at(deadline, rx.recv_async()).await {
        if let mdns_sd::ServiceEvent::ServiceResolved(info) = ev {
            let addr = info
                .get_addresses()
                .iter()
                .next()
                .map(|a| a.to_string())
                .unwrap_or_default();
            let board = info.get_property_val_str("board").map(str::to_string);
            out.push((info.get_fullname().to_string(), addr, board));
        }
    }
    let _ = d.shutdown();
    out
}

// ---- SSH transport ---------------------------------------------------------------------------------------

/// Keep an SSH session to `device_id` running (reconnecting with back-off) until cancelled.
pub fn start_ssh(core: &Arc<Core>, device_id: &str, t: &TransportSsh) {
    let cancel = core.cancel.child_token();
    if let Some(old) = core
        .link
        .ssh
        .lock()
        .unwrap()
        .insert(device_id.to_string(), cancel.clone())
    {
        old.cancel();
    }
    let core = core.clone();
    let id = device_id.to_string();
    let t = t.clone();
    tokio::spawn(async move {
        let mut backoff = 1u64;
        loop {
            let started = Instant::now();
            if let Err(e) = ssh_once(&core, &id, &t, &cancel).await {
                core.log(&id, LogEntrySource::Link, LogLevel::Warn, &e, None);
            }
            if cancel.is_cancelled() {
                break;
            }
            if started.elapsed() > Duration::from_secs(60) {
                backoff = 1;
            }
            tokio::select! {
                _ = tokio::time::sleep(Duration::from_secs(backoff)) => {}
                _ = cancel.cancelled() => break,
            }
            backoff = (backoff * 2).min(30);
        }
    });
}

/// Stop the SSH supervisor of a device.
pub fn stop_ssh(core: &Core, device_id: &str) {
    if let Some(c) = core.link.ssh.lock().unwrap().remove(device_id) {
        c.cancel();
    }
}

async fn ssh_once(core: &Arc<Core>, id: &str, t: &TransportSsh, cancel: &CancellationToken) -> Result<(), String> {
    use tokio::io::AsyncBufReadExt;
    let ssh = crate::util::find_exe("ssh", &core.exec_path()).ok_or("ssh is not installed")?;
    let command = t
        .command
        .clone()
        .unwrap_or_else(|| "python3 ~/.twinlet/agent.py --stdio".into());
    let mut child = tokio::process::Command::new(ssh)
        .args([
            "-T",
            "-o",
            "BatchMode=yes",
            "-o",
            "ServerAliveInterval=15",
            &t.target,
            &command,
        ])
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .map_err(|e| format!("ssh to {} failed: {e}", t.target))?;
    let mut stdin = child.stdin.take().ok_or("no stdin")?;
    let stdout = child.stdout.take().ok_or("no stdout")?;
    let stderr = child.stderr.take().ok_or("no stderr")?;
    let meta = TransportMeta {
        kind: TransportKind::Ssh,
        trusted: true,
        transport: Transport::Ssh(t.clone()),
        bridge: None,
    };
    let LinkEnd { to_host, mut from_host } = core.hub.get().expect("hub").attach(meta);
    let c2 = core.clone();
    let id2 = id.to_string();
    let errs = tokio::spawn(async move {
        let mut lines = tokio::io::BufReader::new(stderr).lines();
        while let Ok(Some(l)) = lines.next_line().await {
            c2.log(&id2, LogEntrySource::Link, LogLevel::Info, &l, None);
        }
    });
    let reader = tokio::spawn(async move {
        let mut lines = FramedRead::new(stdout, LinesCodec::new_with_max_length(tlp::MAX_LINE_HOST));
        while let Some(Ok(l)) = lines.next().await {
            if to_host.send(l).await.is_err() {
                break;
            }
        }
    });
    loop {
        tokio::select! {
            out = from_host.recv() => match out {
                Some(mut l) => { l.push('\n'); if stdin.write_all(l.as_bytes()).await.is_err() { break; } }
                None => break,
            },
            st = child.wait() => {
                let _ = st;
                break;
            }
            _ = cancel.cancelled() => break,
        }
    }
    let _ = child.start_kill();
    reader.abort();
    errs.abort();
    Ok(())
}

impl Core {
    /// The entropy source.
    pub fn entropy(&self) -> &dyn crate::util::Entropy {
        self.opts.entropy.as_ref()
    }
}
