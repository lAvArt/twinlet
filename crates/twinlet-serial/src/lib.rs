// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT

//! Twinlet's serial side (work package 3): the port broker behind every `serial.*` control-API method, the
//! data-driven board catalogue, the bridge for boards that only print, and the [`PortLease`] that lends a port
//! to the uploader.
//!
//! Interface the rest of the runtime relies on (`09-implementation-notes.md`):
//! * `service(env)` returns one [`SerialService`] that is both the `Service` for every `serial.*` method and
//!   the `PortLease` given to `twinlet_forge::service`;
//! * `main(args)` handles `twinlet serial call <method> [params-json]` and `twinlet serial doctor`.
//!
//! Hardware safety: listing ports never opens one (sysfs, `/dev/serial/by-id`, `access(2)` and `/proc` only).
//! A port is opened only by `serial.open`/`serial.adopt`, quietly (no DTR/RTS pulse) unless `reset` is asked.

#![warn(missing_docs)]

pub mod access;
pub mod bridge;
pub mod broker;
pub mod catalog;
pub mod lines;
pub mod modem;
pub mod ring;
pub mod sysfs;
pub mod tty;

use std::collections::{BTreeSet, HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::process::ExitCode;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, RwLock, Weak};
use std::time::{Duration, Instant};

use serde_json::{Value, json};
use tokio::sync::{broadcast, mpsc, oneshot};
use twinlet_proto::api::{
    Notification, SERIAL_SERVICE_METHODS, SerialAdoptParams, SerialAdoptResult, SerialAdoptResultMode,
    SerialCloseParams, SerialCloseResult, SerialLineNotification, SerialOpenParams, SerialOpenParamsLineEnding,
    SerialOpenResult, SerialPortsChangedNotification, SerialPortsParams, SerialPortsResult, SerialPortsResultAccess,
    SerialReadParams, SerialReadResult, SerialReadResultState, SerialRequestAccessDone, SerialRequestAccessDoneAccess,
    SerialRequestAccessParams, SerialRequestAccessParamsMethod, SerialSetBoardParams, SerialSetBoardResult,
    SerialWriteDone, SerialWriteParams, method,
};
use twinlet_proto::model::{
    Bridge, CommandDecl, Device, DeviceKind, DeviceStatus, Firmware, MetricDecl, MetricKind, SerialLineDir, SerialPort,
    SerialPortAccess, SerialPortCandidatesItem, SerialPortState, Transport, TransportSerial, UsbId,
};
use twinlet_proto::service::{NOTIFICATION_CAPACITY, typed};
use twinlet_proto::{
    ApiError, Approvable, CallCtx, CancellationToken, Env, ErrorCode, JobSink, Lease, LinkHub, NullLinkHub, PortLease,
    Service, async_trait,
};

pub use access::{CommandRunner, SystemRunner};
pub use broker::{LINK_MARKER, LineEnding, LinkState, Mode, NO_ANSWER, PState, PortShared, ProbeSchedule, link_marker};
pub use catalog::{ArduinoMatch, Candidate, Catalog, CatalogInfo};
pub use modem::OpenLines;
pub use sysfs::{Identity, RawPort, SysRoot};

use broker::{Cmd, Ctx, now_ms, open_tty, reported_state};

/// The fix shown when no port is present (`05-ux.md` § Error copy).
pub const FIX_NO_PORTS: &str = "No board found yet. Plug one in and it will show up here. Some cables only charge: \
     try another. A board in its boot loader (RP2040 BOOTSEL, ESP32 download mode) may need its reset button.";
/// The fix shown when a port is not accessible (as in the contract example).
pub const FIX_DENIED: &str = "Twinlet may not use USB ports yet. Call serial_request_access, or press \"Allow USB \
     access\" in the Twinlet panel; the user confirms once with their password.";

/// Tunables; [`Options::system`] in production, shortened timeouts in tests.
#[derive(Clone)]
pub struct Options {
    /// Where sysfs, /dev and /proc are.
    pub root: SysRoot,
    /// Runs the one privileged command.
    pub runner: Arc<dyn CommandRunner>,
    /// How long a vanished board may stay away (`serial.reenumeration_wait_s`).
    pub reenumeration_wait: Duration,
    /// Plug/unplug polling period.
    pub poll: Duration,
    /// Polling period while waiting for a board to come back.
    pub away_poll: Duration,
    /// How long adoption waits for the host's `welcome` (and, without a bridge, for a `hello`).
    pub adopt_wait: Duration,
    /// Ring capacity per port.
    pub ring_lines: usize,
    /// How long `board_identify` with `probe: reset` listens for a ROM banner.
    pub banner_wait: Duration,
    /// How the protocol's challenge is repeated on a port until the board answers.
    pub probe: ProbeSchedule,
    /// First gap after a refused automatic open (doubled after each further refusal).
    pub auto_retry_base: Duration,
}

impl Options {
    /// Production values from `project.json`.
    pub fn system() -> Options {
        let p = &twinlet_proto::contracts::project()["serial"];
        Options {
            root: SysRoot::from_env(),
            runner: Arc::new(SystemRunner),
            reenumeration_wait: Duration::from_secs(p["reenumeration_wait_s"].as_u64().unwrap_or(10)),
            poll: Duration::from_secs(1),
            away_poll: Duration::from_millis(250),
            adopt_wait: Duration::from_secs(3),
            ring_lines: p["ring_lines"].as_u64().unwrap_or(5000) as usize,
            banner_wait: Duration::from_secs(4),
            probe: ProbeSchedule::STANDARD,
            auto_retry_base: Duration::from_secs(2),
        }
    }
}

/// A registered board the broker opens by itself when its adapter is plugged in (`02-protocols.md`: the serial
/// transport is opened "when a registered serial device's adapter is plugged in"). The daemon lists them from its
/// registry and `config.toml` ([`SerialService::set_auto_targets`]).
#[derive(Debug, Clone, PartialEq)]
pub struct AutoTarget {
    /// The device's id.
    pub device_id: String,
    /// Its name.
    pub name: String,
    /// The port it was last seen on.
    pub port: String,
    /// The adapter's USB identity, when known.
    pub usb: Option<UsbId>,
    /// Speed (default when absent).
    pub baud: Option<u32>,
    /// A board that only prints: the bridge it was adopted with.
    pub bridge: Option<Bridge>,
    /// Open it when plugged in (`[serial.devices.<id>] auto_open`, default true).
    pub auto_open: bool,
    /// Its DTR/RTS policy after opening (`[serial.devices.<id>] lines`; `None` = the adapter's default).
    pub lines: Option<OpenLines>,
}

impl AutoTarget {
    /// A target with the defaults (opened automatically, the adapter's line policy).
    pub fn new(device_id: &str, name: &str, port: &str, usb: Option<UsbId>) -> AutoTarget {
        AutoTarget {
            device_id: device_id.into(),
            name: name.into(),
            port: port.into(),
            usb,
            baud: None,
            bridge: None,
            auto_open: true,
            lines: None,
        }
    }

    /// Is `raw` this board's adapter? With a USB serial number on record: same vendor, product and serial number
    /// (any node name). Else the same `/dev/serial/by-id` name. Else (only vendor and product, or nothing on
    /// record) the same node path, and the same vendor and product when both are known.
    pub fn matches(&self, raw: &RawPort) -> bool {
        let same_ids = |t: &UsbId, r: &UsbId| t.vid.eq_ignore_ascii_case(&r.vid) && t.pid.eq_ignore_ascii_case(&r.pid);
        match (&self.usb, &raw.usb) {
            (Some(t), Some(r)) if t.serial.as_deref().is_some_and(|s| !s.is_empty()) => {
                same_ids(t, r) && t.serial == r.serial
            }
            (Some(t), Some(r)) if t.by_id.is_some() => t.by_id == r.by_id,
            (Some(t), _) if t.serial.as_deref().is_some_and(|s| !s.is_empty()) || t.by_id.is_some() => false,
            (Some(t), Some(r)) => same_ids(t, r) && raw.path == self.port,
            _ => raw.path == self.port,
        }
    }
}

/// Lists the boards to open automatically (the daemon's registry).
pub type AutoTargets = Arc<dyn Fn() -> Vec<AutoTarget> + Send + Sync>;

/// `<config>/serial-state.json`: the adapters a person closed deliberately (whether boards are opened
/// automatically at all is `config.toml` `[serial] auto_open`, read by the daemon).
#[derive(Debug, Clone, Default, PartialEq, serde::Serialize, serde::Deserialize)]
pub struct SerialState {
    /// Adapter keys a person closed deliberately: not opened again until a person opens them.
    #[serde(default)]
    pub closed: BTreeSet<String>,
}

/// Failed automatic opens of one adapter.
#[derive(Debug, Clone)]
struct Backoff {
    attempts: u32,
    next: Option<Instant>,
    last_error: String,
}

/// Automatic tries per plug-in: after this many refused opens (busy, no permission) the broker waits until the
/// adapter is plugged in again, USB access is granted, or a person opens the port.
pub const AUTO_OPEN_TRIES: u32 = 6;

/// One port's connection state ([`SerialService::connections`]).
#[derive(Debug, Clone, PartialEq, serde::Serialize)]
pub struct Connection {
    /// The node.
    pub port: String,
    /// `plugged_in`, `connecting`, `online`, `printing`, `silent`, `busy`, `no_access`, `restarting` or
    /// `flashing` (a port that is not present is `unplugged`: it is simply not listed).
    pub state: &'static str,
    /// The device on it, once known.
    pub device_id: Option<String>,
    /// When the last line arrived (ms).
    pub last_rx_ts: Option<i64>,
    /// Challenges written in the current run.
    pub probes: u32,
    /// When it was opened (or came back).
    pub opened_at: Option<i64>,
    /// Refused automatic opens since it was plugged in.
    pub auto_open_failures: u32,
    /// Why the last automatic open failed.
    pub last_error: Option<String>,
}

/// Gap before the next automatic try after `attempts` failures: `base` doubled each time (2, 4, 8, 16, 32 s with
/// the standard 2 s), then none: wait for the next plug-in.
pub fn auto_retry_delay(base: Duration, attempts: u32) -> Option<Duration> {
    (attempts < AUTO_OPEN_TRIES).then(|| base * 2u32.pow(attempts.clamp(1, 5) - 1))
}

/// Who opens a port (the ring's marker says which).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum How {
    /// A person or an agent (`serial.open`, `serial.adopt`), or Twinlet on their behalf (identify, flashing).
    Asked,
    /// The broker, because a registered board was plugged in.
    Auto,
}

/// The default baud (`serial.default_baud`).
pub fn default_baud() -> u32 {
    twinlet_proto::contracts::project()["serial"]["default_baud"]
        .as_u64()
        .unwrap_or(115_200) as u32
}

/// The serial service and port lease.
pub struct SerialService {
    env: Arc<Env>,
    opts: Options,
    catalog: Arc<RwLock<Arc<Catalog>>>,
    catalog_info: Mutex<CatalogInfo>,
    ports: Mutex<Vec<Arc<PortShared>>>,
    tx: broadcast::Sender<Notification>,
    link: Arc<Mutex<Arc<dyn LinkHub>>>,
    poller: AtomicBool,
    auto_open: AtomicBool,
    last_emitted: Mutex<Option<Value>>,
    me: Mutex<Weak<SerialService>>,
    targets: Mutex<Option<AutoTargets>>,
    state: Mutex<SerialState>,
    backoff: Mutex<HashMap<String, Backoff>>,
    opening: Mutex<HashSet<String>>,
}

static REGISTRY: Mutex<Vec<(usize, Weak<SerialService>)>> = Mutex::new(Vec::new());

/// Create the serial service and port lease (production options).
pub fn service(env: Arc<Env>) -> Arc<SerialService> {
    SerialService::with_options(env, Options::system())
}

/// The broker behind a `PortLease` handed to another crate, if it is this crate's [`SerialService`].
/// `twinlet-forge` uses it for ROM banners, reset probes and waiting for a flashed board's `hello`.
pub fn broker_of(ports: &Arc<dyn PortLease>) -> Option<Arc<SerialService>> {
    let addr = Arc::as_ptr(ports) as *const () as usize;
    let mut reg = REGISTRY.lock().unwrap_or_else(|e| e.into_inner());
    reg.retain(|(_, w)| w.strong_count() > 0);
    reg.iter().find(|(a, _)| *a == addr).and_then(|(_, w)| w.upgrade())
}

/// What `board_identify` learns about a port.
#[derive(Debug, Clone, PartialEq)]
pub struct Identification {
    /// The port path.
    pub port: String,
    /// USB identity.
    pub usb: Option<twinlet_proto::model::UsbId>,
    /// Adapter family.
    pub adapter: Option<String>,
    /// Plain-language family.
    pub board_guess: Option<String>,
    /// Chip named by a ROM banner.
    pub chip: Option<String>,
    /// Candidates, best first (already narrowed by the banner when there is one).
    pub candidates: Vec<Candidate>,
    /// Human-readable evidence.
    pub evidence: Vec<String>,
}

/// The key auto-open state (back-off, a person's close) is kept under: the board key, else the node path.
fn auto_key(raw: &RawPort) -> String {
    board_key(raw).unwrap_or_else(|| raw.path.clone())
}

/// The key a board choice is kept under: vid:pid plus the USB serial number, or the physical USB position
/// when the adapter has no serial number. `None` for a tty without a USB ancestor.
fn board_key(raw: &RawPort) -> Option<String> {
    let id = sysfs::Identity::of(raw)?;
    Some(match (&id.serial, &id.usb_path) {
        (Some(s), _) => format!("{}:{}:{}", id.vid, id.pid, s),
        (None, Some(p)) => format!("{}:{}@{}", id.vid, id.pid, p),
        (None, None) => format!("{}:{}", id.vid, id.pid),
    })
}

fn port_err(code: ErrorCode, port: &str) -> ApiError {
    ApiError::new(code).with("port", port)
}

impl SerialService {
    /// Create with explicit options (tests inject a fake sysfs tree and a recording runner).
    pub fn with_options(env: Arc<Env>, opts: Options) -> Arc<SerialService> {
        let (cat, info) = Catalog::load(&env.paths);
        let (tx, _) = broadcast::channel(NOTIFICATION_CAPACITY);
        let state = std::fs::read(env.paths.config_dir.join("serial-state.json"))
            .ok()
            .and_then(|b| serde_json::from_slice(&b).ok())
            .unwrap_or_default();
        let s = Arc::new(SerialService {
            env,
            opts,
            catalog: Arc::new(RwLock::new(Arc::new(cat))),
            catalog_info: Mutex::new(info),
            ports: Mutex::new(Vec::new()),
            tx,
            link: Arc::new(Mutex::new(Arc::new(NullLinkHub) as Arc<dyn LinkHub>)),
            poller: AtomicBool::new(false),
            auto_open: AtomicBool::new(true),
            last_emitted: Mutex::new(None),
            me: Mutex::new(Weak::new()),
            targets: Mutex::new(None),
            state: Mutex::new(state),
            backoff: Mutex::new(HashMap::new()),
            opening: Mutex::new(HashSet::new()),
        });
        *s.me.lock().unwrap_or_else(|e| e.into_inner()) = Arc::downgrade(&s);
        let addr = Arc::as_ptr(&s) as *const () as usize;
        let mut reg = REGISTRY.lock().unwrap_or_else(|e| e.into_inner());
        reg.retain(|(_, w)| w.strong_count() > 0);
        reg.push((addr, Arc::downgrade(&s)));
        s
    }

    fn arc(&self) -> Option<Arc<SerialService>> {
        self.me.lock().unwrap_or_else(|e| e.into_inner()).upgrade()
    }

    /// The environment.
    pub fn env(&self) -> &Arc<Env> {
        &self.env
    }

    /// The options in use.
    pub fn options(&self) -> &Options {
        &self.opts
    }

    /// The board catalogue in use.
    pub fn catalog(&self) -> Arc<Catalog> {
        self.catalog.read().unwrap_or_else(|e| e.into_inner()).clone()
    }

    /// Where the catalogue came from.
    pub fn catalog_info(&self) -> CatalogInfo {
        self.catalog_info.lock().unwrap_or_else(|e| e.into_inner()).clone()
    }

    /// Re-read the catalogue layers (after `twinlet forge catalog update` or an edit of boards.local.json).
    pub fn reload_catalog(&self) -> CatalogInfo {
        let (cat, info) = Catalog::load(&self.env.paths);
        *self.catalog.write().unwrap_or_else(|e| e.into_inner()) = Arc::new(cat);
        *self.catalog_info.lock().unwrap_or_else(|e| e.into_inner()) = info.clone();
        info
    }

    fn set_link(&self, link: &Arc<dyn LinkHub>) {
        *self.link.lock().unwrap_or_else(|e| e.into_inner()) = link.clone();
    }

    fn ctx(&self) -> Arc<Ctx> {
        let me = self.me.lock().unwrap_or_else(|e| e.into_inner()).clone();
        Arc::new(Ctx {
            root: self.opts.root.clone(),
            link: self.link.clone(),
            tx: self.tx.clone(),
            catalog: self.catalog.clone(),
            reenumeration_wait: self.opts.reenumeration_wait,
            away_poll: self.opts.away_poll,
            on_change: Arc::new(move || {
                if let Some(s) = me.upgrade() {
                    s.emit_ports_changed();
                }
            }),
            probe: self.opts.probe,
        })
    }

    /// A port name as the caller wrote it -> the node path (`ttyACM0`, `/dev/ttyACM0`, a by-id link).
    pub fn resolve(&self, port: &str) -> String {
        let p = port.trim();
        if !p.contains('/') {
            return self.opts.root.dev_path(p);
        }
        let path = Path::new(p);
        if path.parent().is_some_and(|d| d.ends_with("serial/by-id"))
            && let Ok(t) = std::fs::read_link(path)
            && let Some(name) = t.file_name()
        {
            return self.opts.root.dev_path(&name.to_string_lossy());
        }
        p.to_string()
    }

    /// The entry for a port path, if Twinlet knows it.
    pub fn entry(&self, port: &str) -> Option<Arc<PortShared>> {
        let path = self.resolve(port);
        let ports = self.ports.lock().unwrap_or_else(|e| e.into_inner());
        ports.iter().find(|p| p.answers_to(&path)).cloned()
    }

    fn entry_for(&self, raw: &RawPort) -> Option<Arc<PortShared>> {
        let ports = self.ports.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(p) = ports.iter().find(|p| p.answers_to(&raw.path)) {
            return Some(p.clone());
        }
        let id = Identity::of(raw)?;
        ports
            .iter()
            .find(|p| p.lock().identity.as_ref().is_some_and(|i| i.same_as(&id)))
            .cloned()
    }

    fn native_usb(&self, raw: &RawPort) -> bool {
        let cat = self.catalog();
        raw.usb
            .as_ref()
            .map(|u| {
                let a = cat.adapter(&u.vid, &u.pid).is_some_and(|a| a.native_usb);
                let b = cat
                    .boards
                    .iter()
                    .any(|b| b.native_usb && b.usb.iter().any(|i| *i == format!("{}:{}", u.vid, u.pid)));
                a || b
            })
            .unwrap_or(false)
    }

    /// Describe one port (no holder scan unless `scan_holders`).
    fn describe(&self, raw: &RawPort, scan_holders: bool) -> SerialPort {
        let cat = self.catalog();
        let entry = self.entry_for(raw);
        let (adapter, mut cands) = match &raw.usb {
            Some(u) => {
                let (a, c) = cat.candidates_for_usb(&u.vid, &u.pid);
                (a.cloned(), c)
            }
            None => (None, Vec::new()),
        };
        let mut st = SerialPortState::Closed;
        let mut baud = None;
        let mut device_id = None;
        let mut holder = None;
        if let Some(e) = &entry {
            let d = e.lock();
            if let Some((chip, line)) = &d.chip {
                let why = format!("ROM banner \"{}\"", bridge::truncate_chars(line.trim(), 48));
                cands = cat.narrow_by_chip(&cands, chip, &why);
            }
            st = match reported_state(&d) {
                "monitor" => SerialPortState::Monitor,
                "device" => SerialPortState::Device,
                "flashing" => SerialPortState::Flashing,
                _ => SerialPortState::Closed,
            };
            if d.state != PState::Closed {
                baud = Some(d.baud as i64);
                device_id = d.device_id.clone();
            }
            if d.state == PState::Flashing {
                holder = Some("a Twinlet upload".to_string());
            }
        }
        if st == SerialPortState::Closed
            && scan_holders
            && let Some(h) = access::holders(&self.opts.root.proc_, Path::new(&raw.path)).first()
        {
            st = SerialPortState::External;
            holder = Some(h.name.clone());
        }
        let native = self.native_usb(raw);
        SerialPort {
            port: raw.path.clone(),
            usb: raw.usb.clone(),
            chip: adapter.as_ref().map(|a| a.name.clone()),
            product: raw.product.clone(),
            driver: raw.driver.clone(),
            board_guess: adapter.as_ref().and_then(|a| a.board_guess.clone()),
            candidates: Some(
                cands
                    .into_iter()
                    .map(|c| SerialPortCandidatesItem {
                        fqbn: c.fqbn,
                        name: c.name,
                        why: c.why,
                    })
                    .collect(),
            ),
            native_usb: Some(native),
            access: if access::access_ok(Path::new(&raw.path)) {
                SerialPortAccess::Ok
            } else {
                SerialPortAccess::Denied
            },
            state: st,
            holder,
            baud,
            device_id,
            board: board_key(raw).and_then(|k| self.board_choices().get(&k).cloned()),
        }
    }

    fn board_choices_path(&self) -> std::path::PathBuf {
        self.env.paths.config_dir.join("serial-boards.json")
    }

    /// Boards a person chose per adapter (`serial.set_board`), keyed by [`board_key`].
    fn board_choices(&self) -> std::collections::BTreeMap<String, String> {
        std::fs::read(self.board_choices_path())
            .ok()
            .and_then(|b| serde_json::from_slice(&b).ok())
            .unwrap_or_default()
    }

    /// `serial.set_board`: remember (or forget) the board a person named for the adapter on a port.
    pub fn set_board(&self, p: SerialSetBoardParams) -> Result<SerialSetBoardResult, ApiError> {
        let raws = sysfs::enumerate(&self.opts.root);
        let raw = raws
            .iter()
            .find(|r| r.path == p.port || r.name == p.port.trim_start_matches("/dev/"))
            .ok_or_else(|| port_err(ErrorCode::PortNotFound, &p.port))?;
        let key = board_key(raw).ok_or_else(|| {
            ApiError::invalid_params(format!(
                "{} is not a USB adapter, so there is nothing to remember the board by",
                p.port
            ))
        })?;
        let mut all = self.board_choices();
        match &p.fqbn {
            Some(f) => {
                all.insert(key, f.clone());
            }
            None => {
                all.remove(&key);
            }
        }
        let path = self.board_choices_path();
        if let Some(d) = path.parent() {
            let _ = std::fs::create_dir_all(d);
        }
        let tmp = path.with_extension("json.tmp");
        std::fs::write(&tmp, serde_json::to_vec_pretty(&all).unwrap_or_default())
            .and_then(|_| std::fs::rename(&tmp, &path))
            .map_err(|e| ApiError::internal(format!("cannot save the board choice: {e}")))?;
        let port = self.describe(raw, true);
        self.emit_ports_changed();
        Ok(SerialSetBoardResult { port })
    }

    /// Every port now, plus ports Twinlet holds that are momentarily off the bus (restarting or flashing).
    pub fn port_list(&self, scan_holders: bool) -> Vec<SerialPort> {
        let raws = sysfs::enumerate(&self.opts.root);
        let mut out: Vec<SerialPort> = raws.iter().map(|r| self.describe(r, scan_holders)).collect();
        let entries: Vec<Arc<PortShared>> = self.ports.lock().unwrap_or_else(|e| e.into_inner()).clone();
        for e in entries {
            let (path, raw, state) = {
                let d = e.lock();
                (d.path.clone(), d.raw.clone(), d.state)
            };
            if matches!(state, PState::Away | PState::Flashing)
                && !out.iter().any(|p| p.port == path)
                && let Some(raw) = raw
            {
                let mut p = self.describe(&raw, false);
                p.port = path;
                out.push(p);
            }
        }
        out
    }

    /// `serial.ports`.
    pub fn ports(&self) -> SerialPortsResult {
        let ports = self.port_list(true);
        let (access, fix) = if ports.is_empty() {
            (SerialPortsResultAccess::NoPorts, Some(FIX_NO_PORTS.to_string()))
        } else if ports.iter().any(|p| p.access == SerialPortAccess::Denied) {
            (SerialPortsResultAccess::Denied, Some(FIX_DENIED.to_string()))
        } else {
            (SerialPortsResultAccess::Ok, None)
        };
        SerialPortsResult { ports, access, fix }
    }

    /// True when no present port is refused to this user.
    pub fn access_all_ok(&self) -> bool {
        sysfs::enumerate(&self.opts.root)
            .iter()
            .all(|r| access::access_ok(Path::new(&r.path)))
    }

    /// Broadcast `serial.ports_changed` when the list differs from the last one sent.
    pub fn emit_ports_changed(&self) {
        let ports = self.port_list(false);
        let v = serde_json::to_value(&ports).unwrap_or(Value::Null);
        let mut last = self.last_emitted.lock().unwrap_or_else(|e| e.into_inner());
        if last.as_ref() != Some(&v) {
            *last = Some(v);
            let _ = self
                .tx
                .send(Notification::SerialPortsChanged(SerialPortsChangedNotification {
                    ports,
                }));
        }
    }

    fn ensure_poller(&self) {
        if self.poller.swap(true, Ordering::SeqCst) {
            return;
        }
        let Some(me) = self.arc() else { return };
        let weak = Arc::downgrade(&me);
        let poll = self.opts.poll;
        tokio::spawn(async move {
            loop {
                tokio::time::sleep(poll).await;
                let Some(s) = weak.upgrade() else { break };
                s.poll_once();
                s.auto_scan();
            }
        });
    }

    /// One poll: notify plug/unplug, and tell actors whose node vanished without an I/O error.
    pub fn poll_once(&self) {
        let raws = sysfs::enumerate(&self.opts.root);
        let entries: Vec<Arc<PortShared>> = self.ports.lock().unwrap_or_else(|e| e.into_inner()).clone();
        for e in entries {
            let (path, state) = {
                let d = e.lock();
                (d.path.clone(), d.state)
            };
            if state == PState::Open && !raws.iter().any(|r| r.path == path) {
                e.send(Cmd::Vanished);
            }
        }
        self.emit_ports_changed();
    }

    fn line_ending(le: Option<SerialOpenParamsLineEnding>) -> LineEnding {
        match le {
            Some(SerialOpenParamsLineEnding::Crlf) => LineEnding::Crlf,
            Some(SerialOpenParamsLineEnding::Cr) => LineEnding::Cr,
            Some(SerialOpenParamsLineEnding::None) => LineEnding::None,
            _ => LineEnding::Lf,
        }
    }

    /// `serial.open`.
    pub async fn open(&self, p: SerialOpenParams) -> Result<SerialOpenResult, ApiError> {
        self.open_how(p, How::Asked).await
    }

    async fn open_how(&self, p: SerialOpenParams, how: How) -> Result<SerialOpenResult, ApiError> {
        let path = self.resolve(&p.port);
        let baud = p.baud.unwrap_or(default_baud() as i64);
        if !(300..=4_000_000).contains(&baud) {
            return Err(ApiError::invalid_params(format!("baud {baud} is outside 300..4000000")));
        }
        let baud = baud as u32;
        if let Some(e) = self.entry(&path) {
            let (state, cur_baud) = {
                let d = e.lock();
                (d.state, d.baud)
            };
            match state {
                PState::Flashing => {
                    return Err(port_err(ErrorCode::PortBusy, &path).with("holder", "a Twinlet upload"));
                }
                PState::Open | PState::Away if e.has_actor() => {
                    {
                        let mut d = e.lock();
                        if let Some(le) = p.line_ending {
                            d.line_ending = Self::line_ending(Some(le));
                        }
                    }
                    if cur_baud != baud {
                        e.send(Cmd::SetBaud(baud));
                    }
                    if p.reset.unwrap_or(false) {
                        let (tx, rx) = oneshot::channel();
                        e.send(Cmd::Reset(tx));
                        let _ = rx.await;
                    }
                    if p.adopt.unwrap_or(true) && e.lock().mode == Mode::Monitor {
                        e.send(Cmd::StartTlp);
                    }
                    let raw = e.lock().raw.clone();
                    let port = match raw {
                        Some(r) => self.describe(&r, false),
                        None => return Err(port_err(ErrorCode::PortNotFound, &path)),
                    };
                    let seq = e.lock().ring.next_seq();
                    return Ok(SerialOpenResult { port, seq });
                }
                _ => {}
            }
        }
        let raw = sysfs::enumerate(&self.opts.root).into_iter().find(|r| r.path == path);
        if raw.is_none() && !Path::new(&path).exists() {
            return Err(port_err(ErrorCode::PortNotFound, &path));
        }
        if !access::access_ok(Path::new(&path)) {
            return Err(port_err(ErrorCode::PortPermission, &path));
        }
        if let Some(h) = access::holders(&self.opts.root.proc_, Path::new(&path)).first() {
            return Err(port_err(ErrorCode::PortBusy, &path).with("holder", h.name.clone()));
        }
        let tty = open_tty(&self.opts.root, &path, baud)?;
        let lines = self.line_policy(raw.as_ref());
        if let Some(set) = tty.apply_lines(lines) {
            tracing::debug!("serial: {path}: DTR {} RTS {} ({})", set.dtr, set.rts, lines.as_str());
        }
        let raw = raw.unwrap_or(RawPort {
            name: path.rsplit('/').next().unwrap_or(&path).to_string(),
            path: path.clone(),
            usb: None,
            product: None,
            manufacturer: None,
            driver: None,
            usb_path: None,
        });
        let native = self.native_usb(&raw);
        let shared = match self.entry_for(&raw) {
            Some(e) => e,
            None => {
                let e = PortShared::new(path.clone(), Some(raw.clone()), native, self.opts.ring_lines, baud);
                self.ports.lock().unwrap_or_else(|e| e.into_inner()).push(e.clone());
                e
            }
        };
        {
            let mut d = shared.lock();
            if d.path != path {
                let old = std::mem::replace(&mut d.path, path.clone());
                if !d.aliases.contains(&old) {
                    d.aliases.push(old);
                }
            }
            d.identity = Identity::of(&raw);
            d.raw = Some(raw.clone());
            d.native_usb = native;
            d.state = PState::Open;
            d.mode = Mode::Monitor;
            d.baud = baud;
            d.line_ending = Self::line_ending(p.line_ending);
            d.adopt = p.adopt.unwrap_or(true);
            d.hello = None;
            d.welcomed = false;
            d.device_id = None;
            d.open_lines = lines;
        }
        // The ring's marker of a new run (the studio and the panel start their connection state here).
        self.push_info(
            &shared,
            &match how {
                How::Asked => format!("opened at {baud} baud"),
                How::Auto => format!("opened automatically at {baud} baud"),
            },
        );
        let seq = shared.lock().ring.next_seq();
        let (tx, rx) = mpsc::unbounded_channel();
        *shared.cmd.lock().unwrap_or_else(|e| e.into_inner()) = Some(tx);
        tokio::spawn(broker::run(self.ctx(), shared.clone(), tty, rx));
        if p.reset.unwrap_or(false) {
            let (tx, rx) = oneshot::channel();
            shared.send(Cmd::Reset(tx));
            let _ = rx.await;
        }
        self.ensure_poller();
        self.emit_ports_changed();
        Ok(SerialOpenResult {
            port: self.describe(&raw, false),
            seq,
        })
    }

    /// The DTR/RTS policy for a port: the registered device's choice in `config.toml`, else the adapter's default
    /// (`modem.rs`).
    fn line_policy(&self, raw: Option<&RawPort>) -> OpenLines {
        let chosen = raw.and_then(|r| {
            let f = self.targets.lock().unwrap_or_else(|e| e.into_inner()).clone()?;
            f().into_iter().find(|t| t.matches(r)).and_then(|t| t.lines)
        });
        if let Some(l) = chosen {
            return l;
        }
        OpenLines::default_for(raw.and_then(|r| r.usb.as_ref()).map(|u| u.vid.as_str()))
    }

    /// The connection state of every port Twinlet can see, plus last-received time and challenge count: what
    /// `serial ports` shows and what the studio infers from the ring's `link ...` markers (the contract's
    /// `SerialPort` has no field for it yet: `10-requests-SERIAL.md` S1).
    pub fn connections(&self) -> Vec<Connection> {
        let raws = sysfs::enumerate(&self.opts.root);
        let mut out = Vec::new();
        for raw in &raws {
            let e = self.entry_for(raw);
            let access_ok = access::access_ok(Path::new(&raw.path));
            let (pstate, link, last_rx, probes, opened_at, device_id) = match &e {
                Some(e) => {
                    let d = e.lock();
                    (d.state, d.link, d.last_rx, d.probes, d.opened_at, d.device_id.clone())
                }
                None => (PState::Closed, None, None, 0, None, None),
            };
            let busy =
                pstate == PState::Closed && !access::holders(&self.opts.root.proc_, Path::new(&raw.path)).is_empty();
            let (refused, last_error) = self
                .backoff
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .get(&auto_key(raw))
                .map(|b| (b.attempts, Some(b.last_error.clone())))
                .unwrap_or((0, None));
            let state = match pstate {
                PState::Flashing => "flashing",
                PState::Away => "restarting",
                PState::Open => link.map_or("connecting", |l| l.as_str()),
                PState::Closed if !access_ok => "no_access",
                PState::Closed if busy => "busy",
                PState::Closed => "plugged_in",
            };
            out.push(Connection {
                port: raw.path.clone(),
                state,
                device_id,
                last_rx_ts: last_rx,
                probes,
                opened_at: if pstate == PState::Closed { None } else { opened_at },
                auto_open_failures: refused,
                last_error,
            });
        }
        // Ports Twinlet follows while they are away (a board restarting) are not in the enumeration.
        for e in self.ports.lock().unwrap_or_else(|e| e.into_inner()).iter() {
            let d = e.lock();
            if d.state == PState::Away && !out.iter().any(|c| c.port == d.path) {
                out.push(Connection {
                    port: d.path.clone(),
                    state: "restarting",
                    device_id: d.device_id.clone(),
                    last_rx_ts: d.last_rx,
                    probes: d.probes,
                    opened_at: d.opened_at,
                    auto_open_failures: 0,
                    last_error: None,
                });
            }
        }
        out
    }

    /// Plain-language items for `system_status.attention`: open boards that stay silent, and registered boards
    /// that could not be opened automatically.
    pub fn attention(&self) -> Vec<String> {
        let mut out = Vec::new();
        for c in self.connections() {
            let name = c.device_id.clone().unwrap_or_else(|| c.port.clone());
            match c.state {
                "silent" => out.push(format!(
                    "{name} ({}) is open but the board sends nothing: it may not print on its USB port, be in its \
                     boot loader, or be hung (serial_read shows what it printed; try its reset button).",
                    c.port
                )),
                _ if c.auto_open_failures >= AUTO_OPEN_TRIES => out.push(format!(
                    "{} could not be opened automatically ({}); open it with serial_open once the cause is fixed.",
                    c.port,
                    c.last_error.unwrap_or_default()
                )),
                _ => {}
            }
        }
        out
    }

    /// Push an Info line into a port's ring and tell subscribers (outside the actor).
    fn push_info(&self, e: &Arc<PortShared>, text: &str) {
        let (line, port) = {
            let mut d = e.lock();
            (
                d.ring.push(SerialLineDir::Info, text.to_string(), now_ms()),
                d.path.clone(),
            )
        };
        e.seq.send_replace(line.seq);
        let _ = self.tx.send(Notification::SerialLine(SerialLineNotification {
            port,
            lines: vec![line],
        }));
    }

    /// The boards to open by themselves when plugged in (the daemon's registry). Ports with a remembered board
    /// choice (`serial.set_board`) are opened too.
    pub fn set_auto_targets(&self, f: AutoTargets) {
        *self.targets.lock().unwrap_or_else(|e| e.into_inner()) = Some(f);
    }

    fn state_path(&self) -> PathBuf {
        self.env.paths.config_dir.join("serial-state.json")
    }

    /// The persisted auto-open state.
    pub fn serial_state(&self) -> SerialState {
        self.state.lock().unwrap_or_else(|e| e.into_inner()).clone()
    }

    fn save_state(&self, st: &SerialState) {
        let path = self.state_path();
        if let Some(d) = path.parent() {
            let _ = std::fs::create_dir_all(d);
        }
        let tmp = path.with_extension("json.tmp");
        if let Err(e) = std::fs::write(&tmp, serde_json::to_vec_pretty(st).unwrap_or_default())
            .and_then(|_| std::fs::rename(&tmp, &path))
        {
            tracing::warn!("serial: cannot save {}: {e}", path.display());
        }
    }

    fn edit_state(&self, f: impl FnOnce(&mut SerialState) -> bool) {
        let mut st = self.state.lock().unwrap_or_else(|e| e.into_inner());
        if f(&mut st) {
            let copy = st.clone();
            drop(st);
            self.save_state(&copy);
        }
    }

    /// Turn automatic opening on or off (`config.toml` `[serial] auto_open`, which the daemon reads at start).
    pub fn set_auto_open(&self, on: bool) {
        self.auto_open.store(on, Ordering::SeqCst);
    }

    /// Does the broker open registered boards by itself?
    pub fn auto_open_enabled(&self) -> bool {
        self.auto_open.load(Ordering::SeqCst)
    }

    /// The adapter key of a port as a caller names it (present now, or known to the broker).
    fn key_of_port(&self, port: &str) -> Option<String> {
        let path = self.resolve(port);
        sysfs::enumerate(&self.opts.root)
            .into_iter()
            .find(|r| r.path == path)
            .or_else(|| self.entry(&path).and_then(|e| e.lock().raw.clone()))
            .map(|r| auto_key(&r))
    }

    /// A person (or agent) closed the port: do not open it again by ourselves.
    fn mark_closed(&self, port: &str, closed: bool) {
        if let Some(k) = self.key_of_port(port) {
            if !closed {
                self.backoff.lock().unwrap_or_else(|e| e.into_inner()).remove(&k);
            }
            self.edit_state(|s| {
                if closed {
                    s.closed.insert(k)
                } else {
                    s.closed.remove(&k)
                }
            });
        }
    }

    /// Was this port closed deliberately?
    pub fn closed_by_person(&self, port: &str) -> bool {
        self.key_of_port(port)
            .is_some_and(|k| self.state.lock().unwrap_or_else(|e| e.into_inner()).closed.contains(&k))
    }

    /// Failed automatic opens of a port so far and the last error (0 and `None` when none).
    pub fn auto_attempts(&self, port: &str) -> (u32, Option<String>) {
        self.key_of_port(port)
            .and_then(|k| self.backoff.lock().unwrap_or_else(|e| e.into_inner()).get(&k).cloned())
            .map(|b| (b.attempts, Some(b.last_error)))
            .unwrap_or((0, None))
    }

    /// One pass of automatic opening (the poller runs it every second): every present port whose adapter belongs
    /// to a registered board (or has a remembered board choice) and that is not open, not closed by a person and
    /// not waiting after a failure is opened quietly (never reset), as a protocol session or with its bridge.
    pub fn auto_scan(&self) {
        let targets_fn = self.targets.lock().unwrap_or_else(|e| e.into_inner()).clone();
        let raws = sysfs::enumerate(&self.opts.root);
        {
            let present: HashSet<String> = raws.iter().map(auto_key).collect();
            self.backoff
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .retain(|k, _| present.contains(k));
        }
        if !self.auto_open_enabled() || raws.is_empty() {
            return;
        }
        let targets = targets_fn.map(|f| f()).unwrap_or_default();
        let choices = self.board_choices();
        if targets.is_empty() && choices.is_empty() {
            return;
        }
        let Some(me) = self.arc() else { return };
        let closed = self.serial_state().closed;
        for raw in raws {
            let key = auto_key(&raw);
            let target = targets.iter().find(|t| t.matches(&raw)).cloned();
            let chosen = board_key(&raw).is_some_and(|k| choices.contains_key(&k));
            let wanted = match &target {
                Some(t) => t.auto_open,
                None => chosen,
            };
            if !wanted || closed.contains(&key) {
                continue;
            }
            if let Some(e) = self.entry_for(&raw)
                && (e.has_actor() || e.lock().state != PState::Closed)
            {
                continue;
            }
            if self
                .backoff
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .get(&key)
                .is_some_and(|b| b.next.is_none_or(|n| Instant::now() < n))
            {
                continue;
            }
            if !self
                .opening
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .insert(key.clone())
            {
                continue;
            }
            let me = me.clone();
            tokio::spawn(async move {
                let r = me.auto_open_one(&raw, target).await;
                me.opening.lock().unwrap_or_else(|e| e.into_inner()).remove(&key);
                let mut b = me.backoff.lock().unwrap_or_else(|e| e.into_inner());
                match r {
                    Ok(()) => {
                        b.remove(&key);
                    }
                    Err(e) => {
                        let attempts = b.get(&key).map_or(0, |x| x.attempts) + 1;
                        let wait = auto_retry_delay(me.opts.auto_retry_base, attempts);
                        match wait {
                            Some(w) => tracing::info!(
                                "serial: could not open {} by itself ({}); trying again in {} s",
                                raw.path,
                                e.message(),
                                w.as_secs()
                            ),
                            None => tracing::info!(
                                "serial: could not open {} by itself ({}); {attempts} tries, waiting until it is \
                                 plugged in again or opened by a person",
                                raw.path,
                                e.message()
                            ),
                        }
                        b.insert(
                            key,
                            Backoff {
                                attempts,
                                next: wait.map(|w| Instant::now() + w),
                                last_error: e.message().to_string(),
                            },
                        );
                    }
                }
            });
        }
    }

    async fn auto_open_one(&self, raw: &RawPort, target: Option<AutoTarget>) -> Result<(), ApiError> {
        match target {
            Some(AutoTarget {
                device_id,
                name,
                bridge: Some(b),
                ..
            }) => self
                .adopt_how(
                    SerialAdoptParams {
                        port: raw.path.clone(),
                        id: Some(device_id),
                        name: Some(name),
                        bridge: Some(b),
                        board: None,
                    },
                    How::Auto,
                )
                .await
                .map(|_| ()),
            t => self
                .open_how(
                    SerialOpenParams {
                        port: raw.path.clone(),
                        baud: t.and_then(|t| t.baud).map(i64::from),
                        adopt: Some(true),
                        reset: Some(false),
                        ..Default::default()
                    },
                    How::Auto,
                )
                .await
                .map(|_| ()),
        }
    }

    /// `serial.close`.
    pub async fn close(&self, p: SerialCloseParams) -> Result<SerialCloseResult, ApiError> {
        let path = self.resolve(&p.port);
        let e = self
            .entry(&path)
            .filter(|e| e.lock().state != PState::Closed)
            .ok_or_else(|| port_err(ErrorCode::SerialNotOpen, &path))?;
        let (tx, rx) = oneshot::channel();
        if e.send(Cmd::Close(tx)) {
            let _ = rx.await;
        } else {
            e.lock().state = PState::Closed;
        }
        self.emit_ports_changed();
        Ok(SerialCloseResult { ok: Default::default() })
    }

    /// `serial.read`.
    pub async fn read(&self, p: SerialReadParams) -> Result<SerialReadResult, ApiError> {
        let path = self.resolve(&p.port);
        let e = self
            .entry(&path)
            .ok_or_else(|| port_err(ErrorCode::SerialNotOpen, &path))?;
        let max = p.max_lines.unwrap_or(100).clamp(1, 500) as usize;
        let wait = p.wait_s.unwrap_or(0.0).clamp(0.0, 30.0);
        let pattern = p.r#match.clone();
        let since = p.since_seq;
        let mut page = e.lock().ring.read(since, max, pattern.as_deref());
        if page.lines.is_empty() && wait > 0.0 {
            let mut rx = e.seq.subscribe();
            let deadline = tokio::time::Instant::now() + Duration::from_secs_f64(wait);
            let mut cursor = page.next_seq.max(since.unwrap_or(0));
            loop {
                let r = tokio::time::timeout_at(deadline, rx.wait_for(|s| *s > cursor)).await;
                if !matches!(r, Ok(Ok(_))) {
                    break;
                }
                let more = e.lock().ring.read(Some(cursor), max, pattern.as_deref());
                cursor = more.next_seq;
                let dropped = page.dropped + more.dropped;
                if !more.lines.is_empty() {
                    page = more;
                    page.dropped = dropped;
                    break;
                }
                page.next_seq = more.next_seq;
            }
        }
        let state = match e.reported_state() {
            "monitor" => SerialReadResultState::Monitor,
            "device" => SerialReadResultState::Device,
            "flashing" => SerialReadResultState::Flashing,
            _ => SerialReadResultState::Closed,
        };
        Ok(SerialReadResult {
            lines: page.lines,
            next_seq: page.next_seq,
            dropped: page.dropped,
            state,
        })
    }

    /// `serial.write` (the daemon has already obtained the approval).
    pub async fn write(&self, p: SerialWriteParams) -> Result<SerialWriteDone, ApiError> {
        let path = self.resolve(&p.port);
        let e = self
            .entry(&path)
            .ok_or_else(|| port_err(ErrorCode::SerialNotOpen, &path))?;
        let ending = {
            let d = e.lock();
            match d.state {
                PState::Flashing => {
                    return Err(port_err(ErrorCode::PortBusy, &path).with("holder", "a Twinlet upload"));
                }
                PState::Closed => return Err(port_err(ErrorCode::SerialNotOpen, &path)),
                _ => d.line_ending,
            }
        };
        let mut bytes = p.data.clone().into_bytes();
        if p.newline.unwrap_or(true) {
            bytes.extend_from_slice(ending.bytes());
        }
        let written = bytes.len() as i64;
        let (tx, rx) = oneshot::channel();
        if !e.send(Cmd::Write(bytes, p.data.clone(), tx)) {
            return Err(port_err(ErrorCode::SerialNotOpen, &path));
        }
        let seq = rx.await.map_err(|_| port_err(ErrorCode::SerialNotOpen, &path))??;
        Ok(SerialWriteDone { written, seq })
    }

    /// `serial.adopt`.
    pub async fn adopt(&self, p: SerialAdoptParams) -> Result<SerialAdoptResult, ApiError> {
        self.adopt_how(p, How::Asked).await
    }

    async fn adopt_how(&self, p: SerialAdoptParams, how: How) -> Result<SerialAdoptResult, ApiError> {
        let path = self.resolve(&p.port);
        let need_open = self
            .entry(&path)
            .is_none_or(|e| e.lock().state == PState::Closed || !e.has_actor());
        if need_open {
            self.open_how(
                SerialOpenParams {
                    port: path.clone(),
                    adopt: Some(p.bridge.is_none()),
                    ..Default::default()
                },
                how,
            )
            .await?;
        }
        let e = self
            .entry(&path)
            .ok_or_else(|| port_err(ErrorCode::SerialNotOpen, &path))?;
        if e.lock().state == PState::Flashing {
            return Err(port_err(ErrorCode::PortBusy, &path).with("holder", "a Twinlet upload"));
        }
        let mut bridge_cfg = p.bridge.clone();
        if bridge_cfg.is_none() && e.lock().hello.is_none() {
            // No bridge asked for: give a protocol board the chance to answer a challenge first.
            e.send(Cmd::StartTlp);
            let deadline = tokio::time::Instant::now() + self.opts.adopt_wait;
            while tokio::time::Instant::now() < deadline && e.lock().hello.is_none() {
                tokio::time::sleep(Duration::from_millis(50)).await;
            }
            if e.lock().hello.is_none() {
                // It did not speak the protocol: read its prints instead (`auto` finds the format).
                bridge_cfg = Some(twinlet_proto::model::Bridge {
                    format: twinlet_proto::model::BridgeFormat::Auto,
                    columns: None,
                    units: None,
                    commands: None,
                    ignore: None,
                });
            }
        }
        let mode = if let Some(b) = bridge_cfg.clone() {
            let (usb, recent) = {
                let d = e.lock();
                let recent: Vec<(String, i64)> = d
                    .ring
                    .iter()
                    .filter(|l| l.dir == twinlet_proto::model::SerialLineDir::Rx)
                    .rev()
                    .take(20)
                    .map(|l| (l.text.clone(), l.ts))
                    .collect();
                (broker::usb_of(&d), recent)
            };
            let uid = bridge::bridge_uid(usb.as_ref(), &path);
            let mut bs = bridge::BridgeSession::new(b, uid, p.id.clone(), p.name.clone(), p.board.clone())
                .map_err(ApiError::invalid_params)?;
            // Learn the metrics (and settle `auto`) from what the board already printed: a live preview.
            for (text, ts) in recent.into_iter().rev() {
                bs.on_port_line(&text, ts);
            }
            e.send(Cmd::StartBridge(Box::new(bs)));
            SerialAdoptResultMode::Bridge
        } else {
            e.send(Cmd::StartTlp);
            SerialAdoptResultMode::Tlp
        };
        let deadline = tokio::time::Instant::now() + self.opts.adopt_wait;
        loop {
            let ready = {
                let d = e.lock();
                d.welcomed && (mode == SerialAdoptResultMode::Bridge) == (d.mode == Mode::Bridge)
            };
            if ready || tokio::time::Instant::now() >= deadline {
                break;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        Ok(self.adopt_result(&e, &p, mode))
    }

    fn adopt_result(
        &self,
        e: &Arc<PortShared>,
        p: &SerialAdoptParams,
        mode: SerialAdoptResultMode,
    ) -> SerialAdoptResult {
        let d = e.lock();
        let usb = broker::usb_of(&d);
        let uid = match (&d.hello, mode) {
            (Some(h), SerialAdoptResultMode::Tlp) => h.uid.clone(),
            _ => bridge::bridge_uid(usb.as_ref(), &d.path),
        };
        let hello = if mode == SerialAdoptResultMode::Tlp {
            d.hello.clone()
        } else {
            None
        };
        let id = d
            .device_id
            .clone()
            .filter(|_| d.welcomed)
            .or_else(|| p.id.clone())
            .or_else(|| hello.as_ref().and_then(|h| h.id.clone()))
            .unwrap_or_else(|| bridge::slug_id(&uid));
        let cat = self.catalog();
        let default_name = d
            .raw
            .as_ref()
            .and_then(|r| r.usb.as_ref())
            .and_then(|u| cat.adapter(&u.vid, &u.pid))
            .and_then(|a| a.board_guess.clone())
            .unwrap_or_else(|| "Serial board".into());
        let name: String = p
            .name
            .clone()
            .or_else(|| hello.as_ref().and_then(|h| h.name.clone()))
            .unwrap_or(default_name)
            .chars()
            .take(60)
            .collect();
        let (metrics, commands) = match &hello {
            Some(h) => (
                h.metrics
                    .iter()
                    .flatten()
                    .map(|m| MetricDecl {
                        key: m.k.clone(),
                        unit: m.u.clone(),
                        kind: m.kind.unwrap_or(MetricKind::Number),
                        label: m.label.clone(),
                    })
                    .collect(),
                h.cmds
                    .iter()
                    .flatten()
                    .map(|c| CommandDecl {
                        name: c.n.clone(),
                        label: c.label.clone(),
                        args: c.args.clone(),
                    })
                    .collect(),
            ),
            None => (
                d.bridge_metrics
                    .iter()
                    .map(|m| MetricDecl {
                        key: m.k.clone(),
                        unit: m.u.clone(),
                        kind: m.kind.unwrap_or(MetricKind::Number),
                        label: None,
                    })
                    .collect(),
                d.bridge
                    .iter()
                    .flat_map(|b| b.commands.iter().flatten())
                    .map(|c| CommandDecl {
                        name: c.name.clone(),
                        label: None,
                        args: c.args.clone(),
                    })
                    .collect(),
            ),
        };
        let sample = if mode == SerialAdoptResultMode::Bridge {
            d.bridge_sample.as_ref().map(|m| {
                let mut o = serde_json::Map::new();
                for (k, v) in m {
                    o.insert(k.clone(), serde_json::to_value(v).unwrap_or(Value::Null));
                }
                o
            })
        } else {
            None
        };
        let board = p.board.clone().or_else(|| {
            hello
                .as_ref()
                .and_then(|h| h.board.clone())
                .filter(|b| cat.is_exact(b) && cat.board(b).is_some())
        });
        let now = now_ms();
        SerialAdoptResult {
            device: Device {
                id,
                name,
                kind: if mode == SerialAdoptResultMode::Tlp {
                    DeviceKind::Arduino
                } else {
                    DeviceKind::Other
                },
                simulated: false,
                uid: Some(uid),
                board,
                transport: Transport::Serial(TransportSerial {
                    port: d.path.clone(),
                    baud: Some(d.baud as i64),
                    usb,
                }),
                status: if d.welcomed {
                    DeviceStatus::Online
                } else {
                    DeviceStatus::NeverSeen
                },
                last_seen: d.last_rx,
                firmware: hello.as_ref().map(|h| Firmware {
                    name: h.fw.name.clone(),
                    ver: h.fw.ver.clone(),
                    build: h.fw.build.clone(),
                    sketch_id: None,
                }),
                metrics,
                commands,
                position: None,
                bridge: if mode == SerialAdoptResultMode::Bridge {
                    d.bridge.clone()
                } else {
                    None
                },
                interval_ms: Some(5000),
                tags: Some(Vec::new()),
                notes: Some(String::new()),
                created_at: now,
            },
            mode,
            sample,
        }
    }

    /// `serial.request_access`: runs exactly `serial.grant_command` (through the injected runner) only when a
    /// present port is refused, or when no port is present and the user asks anyway.
    pub async fn request_access(&self, p: SerialRequestAccessParams) -> Result<SerialRequestAccessDone, ApiError> {
        let raws = sysfs::enumerate(&self.opts.root);
        let denied = raws.iter().any(|r| !access::access_ok(Path::new(&r.path)));
        if !raws.is_empty() && !denied {
            return Ok(SerialRequestAccessDone {
                access: SerialRequestAccessDoneAccess::Ok,
                method: None,
                note: Some("USB ports are already usable; nothing was changed.".into()),
            });
        }
        let group = port_group(raws.iter().map(|r| r.path.as_str()));
        if p.method == Some(SerialRequestAccessParamsMethod::Group) {
            let alt = twinlet_proto::contracts::project()["serial"]["alternative"]
                .as_str()
                .unwrap_or("sudo usermod -aG <group> $USER")
                .replace("<group>", &group);
            let alt = alt.split("  (").next().unwrap_or(&alt).trim();
            return Ok(SerialRequestAccessDone {
                access: SerialRequestAccessDoneAccess::Denied,
                method: Some("group".into()),
                note: Some(format!(
                    "Run this in a terminal yourself, then log out and back in: {alt} ({group} is the group that \
                     owns the USB port on this computer). Twinlet only runs the udev rule command through the \
                     system's password prompt."
                )),
            });
        }
        let rule_file = self.env.paths.udev_rule_file();
        write_rule_file(&rule_file).map_err(|e| ApiError::internal(format!("cannot write the rule file: {e}")))?;
        let argv = access::grant_argv(&rule_file).map_err(ApiError::internal)?;
        let runner = self.opts.runner.clone();
        let code = tokio::task::spawn_blocking(move || runner.run(&argv))
            .await
            .map_err(|e| ApiError::internal(e.to_string()))?
            .map_err(|e| ApiError::internal(format!("could not start pkexec: {e}")))?;
        if code != Some(0) {
            let note = match code {
                Some(126) | Some(127) => {
                    "The password prompt was closed or refused, so nothing was changed.".to_string()
                }
                Some(c) => format!("The system did not apply the rule (exit status {c}); nothing was changed."),
                None => "The password prompt was interrupted, so nothing was changed.".to_string(),
            };
            return Ok(SerialRequestAccessDone {
                access: SerialRequestAccessDoneAccess::Denied,
                method: Some("udev".into()),
                note: Some(note),
            });
        }
        // udev applies the ACL asynchronously after the trigger.
        let mut ok = false;
        for _ in 0..30 {
            if self.access_all_ok() {
                ok = true;
                break;
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        // Boards that could not be opened automatically for lack of access are tried again at once.
        self.backoff.lock().unwrap_or_else(|e| e.into_inner()).clear();
        self.emit_ports_changed();
        Ok(SerialRequestAccessDone {
            access: if ok {
                SerialRequestAccessDoneAccess::Ok
            } else {
                SerialRequestAccessDoneAccess::Denied
            },
            method: Some("udev".into()),
            note: Some(if ok {
                "USB access allowed. It works from now on, no log-out needed.".into()
            } else {
                format!(
                    "The rule is installed but the port is still refused. Unplug the board and plug it in again; if \
                     that does not help, use the group method (it adds you to the {group} group that owns the port) \
                     and log out and back in."
                )
            }),
        })
    }

    /// Identify the board on a port: USB id, catalogue, and any ROM banner seen; with `reset`, restart it first
    /// and listen for the banner (the port is opened quietly for this if it was closed, and closed again).
    pub async fn identify(&self, port: &str, reset: bool) -> Result<Identification, ApiError> {
        let path = self.resolve(port);
        let mut opened_here = false;
        if reset {
            let open = self
                .entry(&path)
                .is_some_and(|e| e.lock().state == PState::Open && e.has_actor());
            if !open {
                self.open(SerialOpenParams {
                    port: path.clone(),
                    adopt: Some(false),
                    ..Default::default()
                })
                .await?;
                opened_here = true;
            }
            let e = self
                .entry(&path)
                .ok_or_else(|| port_err(ErrorCode::SerialNotOpen, &path))?;
            let start_seq = e.lock().ring.last_seq();
            let (tx, rx) = oneshot::channel();
            e.send(Cmd::Reset(tx));
            let reset_result = rx.await.unwrap_or_else(|_| Err("the port closed".into()));
            if reset_result.is_ok() {
                let cat = self.catalog();
                let deadline = tokio::time::Instant::now() + self.opts.banner_wait + self.opts.reenumeration_wait;
                let mut seq_rx = e.seq.subscribe();
                loop {
                    let seen = e
                        .lock()
                        .ring
                        .iter()
                        .any(|l| l.seq > start_seq && cat.rom_banner(&l.text).is_some());
                    if seen {
                        break;
                    }
                    let quiet_for = self.opts.banner_wait;
                    let r = tokio::time::timeout(quiet_for, seq_rx.changed()).await;
                    if tokio::time::Instant::now() >= deadline || r.is_err() && e.lock().state != PState::Away {
                        break;
                    }
                }
            }
            if opened_here {
                let _ = self.close(SerialCloseParams { port: path.clone() }).await;
            }
        }
        let raw = sysfs::enumerate(&self.opts.root)
            .into_iter()
            .find(|r| r.path == path)
            .or_else(|| self.entry(&path).and_then(|e| e.lock().raw.clone()))
            .ok_or_else(|| port_err(ErrorCode::PortNotFound, &path))?;
        let cat = self.catalog();
        let mut evidence = Vec::new();
        let (adapter, mut cands) = match &raw.usb {
            Some(u) => {
                let (a, c) = cat.candidates_for_usb(&u.vid, &u.pid);
                evidence.push(match a {
                    Some(a) => format!("USB id {}:{} is {}", u.vid, u.pid, a.name),
                    None => format!("USB id {}:{} is not in the board catalogue", u.vid, u.pid),
                });
                (a.cloned(), c)
            }
            None => {
                evidence.push("no USB identity (not a USB serial port)".into());
                (None, Vec::new())
            }
        };
        let mut chip = None;
        if let Some(e) = self.entry(&path) {
            let d = e.lock();
            if let Some((c, line)) = &d.chip {
                let why = format!("ROM banner \"{}\"", bridge::truncate_chars(line.trim(), 48));
                evidence.push(format!(
                    "the board printed its start-up line: {}",
                    bridge::truncate_chars(line.trim(), 80)
                ));
                cands = cat.narrow_by_chip(&cands, c, &why);
                chip = Some(c.clone());
            }
        }
        if chip.is_none() {
            evidence.push(if reset {
                "no ROM start-up line was seen after the reset".into()
            } else {
                "no ROM start-up line seen yet (board_identify with probe: reset can read it)".into()
            });
        }
        Ok(Identification {
            port: path,
            usb: raw.usb.clone(),
            adapter: adapter.as_ref().map(|a| a.name.clone()),
            board_guess: adapter.as_ref().and_then(|a| a.board_guess.clone()),
            chip,
            candidates: cands,
            evidence,
        })
    }

    /// The newest sequence number on a port (a cursor for [`SerialService::wait_for_build`]).
    pub fn last_seq(&self, port: &str) -> Option<i64> {
        self.entry(port).map(|e| e.lock().ring.last_seq())
    }

    /// Wait until the board on `port` says `hello` with firmware build `build` in a line after `since` (after a
    /// flash; take `since` before the upload so a quick board is not missed).
    pub async fn wait_for_build(&self, port: &str, build: &str, since: Option<i64>, timeout: Duration) -> bool {
        let Some(e) = self.entry(port) else { return false };
        let mut rx = e.seq.subscribe();
        let start = since.unwrap_or_else(|| e.lock().ring.last_seq());
        let deadline = tokio::time::Instant::now() + timeout;
        loop {
            let found = e.lock().ring.iter().any(|l| {
                l.seq > start
                    && l.dir == twinlet_proto::model::SerialLineDir::Rx
                    && matches!(twinlet_proto::tlp::decode_line(&l.text),
                        Ok(twinlet_proto::tlp::Message::Hello(h)) if h.fw.build.as_deref() == Some(build))
            });
            if found {
                return true;
            }
            if tokio::time::timeout_at(deadline, rx.changed()).await.is_err() {
                return false;
            }
        }
    }

    /// Software resets performed on a port (tests check that opening does not reset).
    pub fn resets(&self, port: &str) -> u32 {
        self.entry(port).map(|e| e.lock().resets).unwrap_or(0)
    }

    /// `system.doctor` checks contributed by the serial side (shape of a `checks[]` item).
    pub fn doctor_checks(&self) -> Vec<Value> {
        let mut out = Vec::new();
        let ports = self.port_list(true);
        let denied: Vec<&SerialPort> = ports.iter().filter(|p| p.access == SerialPortAccess::Denied).collect();
        out.push(json!({
            "id": "serial.ports", "ok": true, "title": "USB serial ports",
            "detail": if ports.is_empty() { "No board is plugged in right now.".to_string() }
                      else { ports.iter().map(|p| format!("{} ({})", p.port, p.chip.clone().unwrap_or_else(|| "unknown adapter".into()))).collect::<Vec<_>>().join(", ") }
        }));
        let mut access = json!({"id": "serial.access", "ok": denied.is_empty(), "title": "Permission to use USB serial ports",
            "detail": if denied.is_empty() { "Every present port can be opened by this user.".to_string() }
                      else { format!("Refused: {}", denied.iter().map(|p| p.port.clone()).collect::<Vec<_>>().join(", ")) }});
        if !denied.is_empty() {
            access["fix"] = json!(FIX_DENIED);
        }
        out.push(access);
        let rule = Path::new(
            twinlet_proto::contracts::project()["serial"]["udev_rule_path"]
                .as_str()
                .unwrap_or(""),
        );
        let revoke = access::revoke_argv()
            .map(|a| format!("{} {} {} '{}'", a[0], a[1], a[2], a[3]))
            .unwrap_or_default();
        out.push(
            json!({"id": "serial.udev_rule", "ok": true, "title": "Twinlet USB access rule",
            "detail": if rule.exists() { format!("Installed at {}. To remove it: {revoke}", rule.display()) }
                      else { "Not installed (only needed when a port is refused).".to_string() }}),
        );
        let busy: Vec<String> = ["ModemManager", "brltty"]
            .iter()
            .filter(|n| process_running(&self.opts.root.proc_, n))
            .map(|s| s.to_string())
            .collect();
        let mut mm = json!({"id": "serial.probers", "ok": busy.is_empty(), "title": "Programs that grab serial boards",
            "detail": if busy.is_empty() { "None running.".to_string() } else { format!("Running: {}", busy.join(", ")) }});
        if !busy.is_empty() {
            mm["fix"] = json!(
                "These programs probe new serial ports and can reset or hold boards. Stop them while using boards, or install Twinlet's USB access rule (it marks ports to be ignored by ModemManager)."
            );
        }
        out.push(mm);
        let info = self.catalog_info();
        let mut cat = json!({"id": "serial.catalog", "ok": info.warnings.is_empty(), "title": "Board catalogue",
            "detail": format!("revision {} ({}){}", info.revision, info.source,
                info.local.as_ref().map(|l| format!(", plus your additions in {l}")).unwrap_or_default())});
        if !info.warnings.is_empty() {
            cat["fix"] = json!(info.warnings.join(" "));
        }
        out.push(cat);
        out
    }
}

fn process_running(proc_root: &Path, name: &str) -> bool {
    std::fs::read_dir(proc_root)
        .map(|rd| {
            rd.flatten()
                .any(|e| std::fs::read_to_string(e.path().join("comm")).is_ok_and(|c| c.trim() == name))
        })
        .unwrap_or(false)
}

fn write_rule_file(path: &PathBuf) -> std::io::Result<()> {
    use std::os::unix::fs::PermissionsExt;
    if let Some(d) = path.parent() {
        std::fs::create_dir_all(d)?;
    }
    let tmp = path.with_extension("rules.tmp");
    std::fs::write(&tmp, access::udev_rule())?;
    std::fs::set_permissions(&tmp, std::fs::Permissions::from_mode(0o644))?;
    std::fs::rename(&tmp, path)
}

#[async_trait]
impl Service for SerialService {
    fn methods(&self) -> &'static [&'static str] {
        SERIAL_SERVICE_METHODS
    }

    async fn call(&self, m: &str, params: Value, ctx: &CallCtx) -> Result<Value, ApiError> {
        self.set_link(&ctx.link);
        match m {
            "serial.ports" => {
                typed::<method::SerialPorts, _, _>(params, |_: SerialPortsParams| async { Ok(self.ports()) }).await
            }
            "serial.open" => {
                typed::<method::SerialOpen, _, _>(params, |p: SerialOpenParams| async move {
                    let port = p.port.clone();
                    let r = self.open(p).await;
                    if r.is_ok() {
                        self.mark_closed(&port, false);
                    }
                    r
                })
                .await
            }
            "serial.close" => {
                typed::<method::SerialClose, _, _>(params, |p: SerialCloseParams| async move {
                    let port = p.port.clone();
                    let r = self.close(p).await;
                    if r.is_ok() {
                        self.mark_closed(&port, true);
                    }
                    r
                })
                .await
            }
            "serial.read" => typed::<method::SerialRead, _, _>(params, |p| self.read(p)).await,
            "serial.write" => {
                typed::<method::SerialWrite, _, _>(params, |p| async { self.write(p).await.map(Approvable::Done) })
                    .await
            }
            "serial.adopt" => {
                typed::<method::SerialAdopt, _, _>(params, |p: SerialAdoptParams| async move {
                    let port = p.port.clone();
                    let r = self.adopt(p).await;
                    if r.is_ok() {
                        self.mark_closed(&port, false);
                    }
                    r
                })
                .await
            }
            "serial.set_board" => typed::<method::SerialSetBoard, _, _>(params, |p| async { self.set_board(p) }).await,
            "serial.request_access" => {
                typed::<method::SerialRequestAccess, _, _>(params, |p| async {
                    self.request_access(p).await.map(Approvable::Done)
                })
                .await
            }
            other => Err(ApiError::unsupported(format!("{other} is not a serial method"))),
        }
    }

    async fn start(&self, ctx: &CallCtx) -> Result<(), ApiError> {
        self.set_link(&ctx.link);
        self.ensure_poller();
        Ok(())
    }

    fn notifications(&self) -> broadcast::Receiver<Notification> {
        self.tx.subscribe()
    }
}

#[async_trait]
impl PortLease for SerialService {
    async fn release(&self, port: &str) -> Result<Lease, ApiError> {
        let path = self.resolve(port);
        let raw = sysfs::enumerate(&self.opts.root).into_iter().find(|r| r.path == path);
        let entry = self.entry(&path);
        let held_by_us = entry
            .as_ref()
            .is_some_and(|e| matches!(e.lock().state, PState::Open | PState::Away) && e.has_actor());
        if let Some(e) = &entry
            && e.lock().state == PState::Flashing
        {
            return Err(port_err(ErrorCode::PortBusy, &path).with("holder", "another Twinlet upload"));
        }
        if raw.is_none() && !held_by_us {
            return Err(port_err(ErrorCode::PortNotFound, &path));
        }
        if !held_by_us && let Some(h) = access::holders(&self.opts.root.proc_, Path::new(&path)).first() {
            return Err(port_err(ErrorCode::PortBusy, &path).with("holder", h.name.clone()));
        }
        let by_id = raw
            .as_ref()
            .and_then(|r| r.usb.as_ref())
            .and_then(|u| u.by_id.clone())
            .or_else(|| {
                entry
                    .as_ref()
                    .and_then(|e| broker::usb_of(&e.lock()).and_then(|u| u.by_id))
            });
        let upload_path = match by_id {
            Some(b) => self
                .opts
                .root
                .dev
                .join("serial")
                .join("by-id")
                .join(b)
                .display()
                .to_string(),
            None => path.clone(),
        };
        let shared = if held_by_us {
            let e = entry.expect("held");
            let (tx, rx) = oneshot::channel();
            if !e.send(Cmd::Release(tx)) {
                return Err(port_err(ErrorCode::SerialNotOpen, &path));
            }
            rx.await.map_err(|_| port_err(ErrorCode::SerialNotOpen, &path))??;
            e
        } else {
            // Not open in Twinlet: remember it as lent so the monitor cannot grab it mid-upload.
            let raw = raw.expect("present");
            let e = match self.entry_for(&raw) {
                Some(e) => e,
                None => {
                    let native = self.native_usb(&raw);
                    let e = PortShared::new(
                        path.clone(),
                        Some(raw.clone()),
                        native,
                        self.opts.ring_lines,
                        default_baud(),
                    );
                    self.ports.lock().unwrap_or_else(|e| e.into_inner()).push(e.clone());
                    e
                }
            };
            {
                let mut d = e.lock();
                d.state = PState::Flashing;
                d.raw = Some(raw);
                d.path = path.clone();
            }
            e
        };
        self.emit_ports_changed();
        let handle = tokio::runtime::Handle::current();
        let me = self.me.lock().unwrap_or_else(|e| e.into_inner()).clone();
        Ok(Lease::new(path, upload_path, move || {
            if !shared.send(Cmd::Return) {
                // Nobody had it open: just mark it closed again.
                let mut d = shared.lock();
                if d.state == PState::Flashing {
                    d.state = PState::Closed;
                }
            }
            if let Some(s) = me.upgrade() {
                handle.spawn(async move { s.emit_ports_changed() });
            }
        }))
    }
}

/// `twinlet serial call <method> [params-json]` and `twinlet serial doctor` (full argv; `args[0]` is the program).
pub async fn main(args: Vec<String>) -> ExitCode {
    let rest: Vec<&str> = args
        .iter()
        .skip_while(|a| a.as_str() != "serial")
        .skip(1)
        .map(String::as_str)
        .collect();
    let env = Arc::new(Env::from_env());
    let svc = service(env.clone());
    match rest.as_slice() {
        ["call", method, ..] if *method == "serial.write" => {
            eprintln!(
                "twinlet serial: serial.write changes what a real board receives, so it needs a person's approval. \
                 Use the Twinlet service (twinlet serial write or the MCP tool), which asks for it."
            );
            ExitCode::from(2)
        }
        ["call", method, more @ ..] => {
            let params: Value = match more.first() {
                Some(p) => match serde_json::from_str(p) {
                    Ok(v) => v,
                    Err(e) => {
                        eprintln!("twinlet serial: params are not valid JSON: {e}");
                        return ExitCode::from(2);
                    }
                },
                None => json!({}),
            };
            let ctx = CallCtx {
                env,
                jobs: JobSink::discard(),
                cancel: CancellationToken::new(),
                link: Arc::new(NullLinkHub),
            };
            match svc.call(method, params, &ctx).await {
                Ok(v) => {
                    println!("{}", serde_json::to_string_pretty(&v).unwrap_or_default());
                    ExitCode::SUCCESS
                }
                Err(e) => {
                    eprintln!("{}", serde_json::to_string_pretty(&e.to_object()).unwrap_or_default());
                    ExitCode::FAILURE
                }
            }
        }
        ["doctor"] => {
            println!(
                "{}",
                serde_json::to_string_pretty(&json!({"checks": svc.doctor_checks()})).unwrap_or_default()
            );
            ExitCode::SUCCESS
        }
        _ => {
            eprintln!(
                "usage: twinlet serial call <method> [params-json]   (methods: {})\n       twinlet serial doctor",
                SERIAL_SERVICE_METHODS.join(", ")
            );
            ExitCode::from(2)
        }
    }
}

/// The group that owns the USB serial nodes (`uucp` on Arch, `dialout` on Debian and Ubuntu), read from the first
/// port that can be inspected; `uucp` when none can, or when the node belongs to root's group.
pub fn port_group<'a>(paths: impl IntoIterator<Item = &'a str>) -> String {
    use std::os::unix::fs::MetadataExt;
    paths
        .into_iter()
        .find_map(|p| std::fs::metadata(p).ok())
        .map(|m| m.gid())
        .filter(|gid| *gid != 0)
        .and_then(|gid| {
            nix::unistd::Group::from_gid(nix::unistd::Gid::from_raw(gid))
                .ok()
                .flatten()
        })
        .map(|g| g.name)
        .filter(|n| !n.is_empty() && n.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-')))
        .unwrap_or_else(|| "uucp".to_string())
}
