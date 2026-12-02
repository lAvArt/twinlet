// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT

//! [`Core`]: the daemon's shared state (store, settings, secrets, sessions, approvals, services) and
//! the operations several modules need: building `Device` views with their derived status, events,
//! logs, telemetry ingestion, notifications.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::PathBuf;
use std::sync::atomic::AtomicUsize;
use std::sync::{Arc, Mutex, OnceLock, RwLock};
use std::time::Duration;

use serde_json::Value as Json;
use tokio::sync::broadcast;
use tokio_util::sync::CancellationToken;
use twinlet_proto::api::{
    DeviceChangedNotification, EventNewNotification, LogEntryNotification, Notification, TelemetrySampleNotification,
};
use twinlet_proto::model::{
    Device, DeviceKind, DeviceStatus, EventType, LogEntry, LogEntrySource, LogLevel, MetricDecl, MetricKind, Sample,
    Theme, Value,
};
use twinlet_proto::serde_util::JsonObject;
use twinlet_proto::{ApiError, CallCtx, Env, JobSink, LinkHub, Service};

use crate::approval::Approvals;
use crate::config::Settings;
use crate::link::LinkState;
use crate::notify::Notifier;
use crate::rules::RuleRuntime;
use crate::secrets::Secrets;
use crate::sims::SimState;
use crate::store::{DeviceRec, RawSample, Store};
use crate::util::{Clock, Entropy};

/// Knobs for running the daemon. `Default` is what tests want (nothing touches the desktop or the
/// local network); `twinlet daemon` turns the desktop features on.
#[derive(Clone)]
pub struct Options {
    /// Override `link.port` (0 = any free port; tests).
    pub tcp_port: Option<u16>,
    /// Listen on the control socket.
    pub control_socket: bool,
    /// Serve the loopback studio (HTTP + `/rpc`).
    pub studio_server: bool,
    /// `challenge.host`: the host name devices see (`None` = leave the field out).
    pub challenge_host: Option<String>,
    /// Time source.
    pub clock: Arc<dyn Clock>,
    /// Nonces, keys, tokens.
    pub entropy: Arc<dyn Entropy>,
    /// Desktop notifications over D-Bus (approvals with Approve/Deny, rule alerts). Off in tests.
    pub desktop_notifications: bool,
    /// mDNS advertising and browsing on the local network. Off in tests.
    pub mdns: bool,
    /// `PATH` used to find external programs (browser, ssh, `omarchy-launch-webapp`, `hyprctl`).
    pub exec_path: Option<String>,
    /// The Omarchy theme file (default `~/.local/state/omarchy/current/theme/colors.toml`).
    pub theme_file: Option<PathBuf>,
    /// The Omarchy language file (default `$XDG_CONFIG_HOME/omarchy/language`, or `OMARCHY_LANGUAGE_FILE`).
    pub language_file: Option<PathBuf>,
    /// Ask the desktop for rounding and fonts (`hyprctl`, `fc-match`). Off in tests.
    pub desktop_queries: bool,
    /// File names of executables accepted as the shell plugin for `approval.decide`.
    pub plugin_exe_names: Vec<String>,
    /// How long the second call of an approval waits for a decision (contract: 60 s).
    pub approval_wait: Duration,
    /// A device must send `hello` within this time on TCP/SSH.
    pub hello_timeout: Duration,
    /// A ping must be answered within this time.
    pub pong_timeout: Duration,
    /// Binary started as `<exe> sim run ...` for simulators (default: this executable when it is
    /// called `twinlet`).
    pub sim_exe: Option<PathBuf>,
    /// Serve the studio from this directory instead of the embedded copy (`TWINLET_STUDIO_DIR`).
    pub studio_dir: Option<PathBuf>,
    /// Capability crates (serial, forge, geo). Their methods are routed to them.
    pub services: Vec<Arc<dyn Service>>,
    /// Extra `system.doctor` checks from the services (the serial crate's ports, access, udev rule and catalogue),
    /// each a `{id, ok, title, detail?, fix?}` object.
    pub doctor_checks: Option<Arc<dyn Fn() -> Vec<serde_json::Value> + Send + Sync>>,
    /// Run the one-second rule/status ticker and the hourly maintenance in the background.
    pub background: bool,
    /// How the city demo downloads (`None`: the public Urban Observatory API with polite pauses). Tests point it
    /// at a local fake server with short pauses.
    pub city_fetch: Option<twinlet_geo::city::FetchOptions>,
    /// Take the one-daemon-per-user lock.
    pub lock: bool,
}

impl Default for Options {
    fn default() -> Self {
        Options {
            tcp_port: None,
            control_socket: true,
            studio_server: true,
            challenge_host: None,
            clock: Arc::new(crate::util::SystemClock),
            entropy: Arc::new(crate::util::OsEntropy),
            desktop_notifications: false,
            mdns: false,
            exec_path: None,
            theme_file: None,
            language_file: None,
            desktop_queries: false,
            plugin_exe_names: vec!["quickshell".into()],
            approval_wait: Duration::from_secs(60),
            hello_timeout: Duration::from_secs(5),
            pong_timeout: Duration::from_secs(5),
            sim_exe: None,
            studio_dir: None,
            services: Vec::new(),
            doctor_checks: None,
            background: true,
            city_fetch: None,
            lock: true,
        }
    }
}

/// Simulator override set by `sim.inject`.
#[derive(Debug, Clone, Default)]
pub struct Injection {
    /// Forced metric values until `until`.
    pub set: BTreeMap<String, Value>,
    /// Drop the simulator's telemetry until `until`.
    pub freeze: bool,
    /// End of the injection (clock ms).
    pub until: i64,
}

/// Counters of connected people (verified shell plugins, studio sessions).
#[derive(Debug, Default)]
pub struct Presence {
    pub plugins: AtomicUsize,
    pub studios: AtomicUsize,
}

/// Port and token of the loopback studio server.
#[derive(Debug, Clone, PartialEq)]
pub struct StudioInfo {
    pub port: u16,
    pub token: String,
}

/// The daemon's shared state.
pub struct Core {
    pub env: Arc<Env>,
    pub opts: Options,
    pub settings: RwLock<Settings>,
    pub store: Store,
    pub secrets: Mutex<Secrets>,
    pub tx: broadcast::Sender<Notification>,
    pub link: LinkState,
    pub hub: OnceLock<Arc<dyn LinkHub>>,
    pub approvals: Approvals,
    pub rules: RuleRuntime,
    pub sims: SimState,
    pub services: Vec<Arc<dyn Service>>,
    pub routes: HashMap<&'static str, Arc<dyn Service>>,
    pub theme: RwLock<Theme>,
    pub studio: RwLock<Option<StudioInfo>>,
    pub presence: Presence,
    pub started_at: i64,
    pub inject: Mutex<HashMap<String, Injection>>,
    pub notifier: Notifier,
    pub cancel: CancellationToken,
    pub serial_grants: Mutex<HashSet<String>>,
    pub attention: Mutex<Vec<String>>,
}

impl Core {
    /// Build the state (opens the database, reads config and secrets). Nothing is started yet.
    pub fn new(env: Arc<Env>, opts: Options) -> Result<Arc<Core>, String> {
        env.paths
            .ensure_dirs()
            .map_err(|e| format!("cannot create Twinlet's folders: {e}"))?;
        let settings = Settings::load(&env.paths.config_file())?;
        let store = Store::open(&env.paths.db())?;
        let secrets = Secrets::load(&env.paths.secrets())?;
        let (tx, _) = broadcast::channel(twinlet_proto::service::NOTIFICATION_CAPACITY * 4);
        let mut routes: HashMap<&'static str, Arc<dyn Service>> = HashMap::new();
        for s in &opts.services {
            for m in s.methods() {
                routes.insert(m, s.clone());
            }
        }
        let theme = crate::theme::current(&opts);
        let now = opts.clock.now_ms();
        let notifier = Notifier::new(opts.desktop_notifications);
        Ok(Arc::new(Core {
            env,
            settings: RwLock::new(settings),
            store,
            secrets: Mutex::new(secrets),
            tx,
            link: LinkState::default(),
            hub: OnceLock::new(),
            approvals: Approvals::default(),
            rules: RuleRuntime::default(),
            sims: SimState::default(),
            services: opts.services.clone(),
            routes,
            theme: RwLock::new(theme),
            studio: RwLock::new(None),
            presence: Presence::default(),
            started_at: now,
            inject: Mutex::new(HashMap::new()),
            notifier,
            cancel: CancellationToken::new(),
            serial_grants: Mutex::new(HashSet::new()),
            attention: Mutex::new(Vec::new()),
            opts,
        }))
    }

    /// Clock ms.
    pub fn now(&self) -> i64 {
        self.opts.clock.now_ms()
    }

    /// Read access to the settings.
    pub fn cfg(&self) -> std::sync::RwLockReadGuard<'_, Settings> {
        self.settings.read().expect("settings lock")
    }

    /// The `PATH` for external programs.
    pub fn exec_path(&self) -> String {
        self.opts
            .exec_path
            .clone()
            .unwrap_or_else(|| std::env::var("PATH").unwrap_or_default())
    }

    /// A context for service calls.
    pub fn call_ctx(&self) -> CallCtx {
        CallCtx {
            env: self.env.clone(),
            jobs: JobSink::new(self.tx.clone()),
            cancel: self.cancel.child_token(),
            link: self.hub.get().cloned().expect("link hub installed at start"),
        }
    }

    /// Push a notification to subscribers (no subscriber is fine).
    pub fn emit(&self, n: Notification) {
        let _ = self.tx.send(n);
    }

    // ---- devices ---------------------------------------------------------------------------------------

    /// One device record or NOT_FOUND.
    pub fn device_rec(&self, id: &str) -> Result<DeviceRec, ApiError> {
        self.store
            .device_get(id)
            .map_err(ApiError::internal)?
            .ok_or_else(|| ApiError::not_found("device", id))
    }

    /// Derived status (`04-data-model.md`: never stored as truth).
    pub fn status_of(&self, rec: &DeviceRec) -> DeviceStatus {
        if self.link.is_online(&rec.id, self.cfg().offline_after_s()) {
            DeviceStatus::Online
        } else if self.link.is_pending(&rec.id) {
            DeviceStatus::Pending
        } else if rec.last_seen.is_none() {
            DeviceStatus::NeverSeen
        } else {
            DeviceStatus::Offline
        }
    }

    /// The contract view of a record.
    pub fn device_view(&self, rec: &DeviceRec) -> Device {
        Device {
            id: rec.id.clone(),
            name: rec.name.clone(),
            kind: kind_from_str(&rec.kind),
            simulated: rec.simulated,
            uid: rec.uid.clone(),
            board: rec.board.clone(),
            transport: rec.transport.clone(),
            status: self.status_of(rec),
            last_seen: rec.last_seen,
            firmware: rec.firmware.clone(),
            metrics: rec.metrics.clone(),
            commands: rec.commands.clone(),
            position: rec.position.clone(),
            bridge: rec.bridge.clone(),
            interval_ms: Some(rec.interval_ms),
            tags: Some(rec.tags.clone()),
            notes: Some(rec.notes.clone()),
            created_at: rec.created_at,
        }
    }

    /// Every device the user can see: stored ones plus pending (unapproved) connections.
    pub fn all_devices(&self) -> Result<Vec<Device>, ApiError> {
        let mut v: Vec<Device> = self
            .store
            .device_list()
            .map_err(ApiError::internal)?
            .iter()
            .map(|r| self.device_view(r))
            .collect();
        let known: HashSet<String> = v.iter().map(|d| d.id.clone()).collect();
        for p in self.link.pending_devices(self.now()) {
            if !known.contains(&p.id) {
                v.push(p);
            }
        }
        v.sort_by(|a, b| a.id.cmp(&b.id));
        Ok(v)
    }

    /// Announce a device change.
    pub fn device_changed(&self, id: &str) {
        if let Ok(Some(rec)) = self.store.device_get(id) {
            self.emit(Notification::DeviceChanged(DeviceChangedNotification {
                device: self.device_view(&rec),
            }));
        } else if let Some(d) = self.link.pending_devices(self.now()).into_iter().find(|d| d.id == id) {
            self.emit(Notification::DeviceChanged(DeviceChangedNotification { device: d }));
        }
    }

    /// A free device id derived from `base`.
    pub fn free_device_id(&self, base: &str) -> String {
        let base = crate::util::slug(base);
        let taken = |id: &str| self.store.device_get(id).ok().flatten().is_some() || self.link.is_pending(id);
        if !taken(&base) {
            return base;
        }
        for n in 2.. {
            let suffix = format!("-{n}");
            let mut b = base.clone();
            b.truncate(40 - suffix.len());
            let cand = format!("{}{}", b.trim_end_matches('-'), suffix);
            if !taken(&cand) {
                return cand;
            }
        }
        unreachable!()
    }

    // ---- events and logs -------------------------------------------------------------------------------

    /// Record an event and push `event.new`.
    pub fn event(
        &self,
        ty: EventType,
        device_id: Option<&str>,
        context_id: Option<&str>,
        rule_id: Option<&str>,
        message: &str,
        data: JsonObject,
    ) {
        match self
            .store
            .event_insert(self.now(), ty, device_id, context_id, rule_id, message, data)
        {
            Ok(ev) => self.emit(Notification::EventNew(EventNewNotification { event: ev })),
            Err(e) => tracing::warn!("cannot record event: {e}"),
        }
    }

    /// Record a log line of a registered device and push `log.entry`.
    pub fn log(&self, device_id: &str, source: LogEntrySource, level: LogLevel, msg: &str, ts: Option<i64>) {
        let msg: String = msg.chars().take(500).collect();
        let entry = LogEntry {
            ts: ts.unwrap_or_else(|| self.now()),
            device_id: device_id.to_string(),
            source,
            level,
            msg,
        };
        if self.store.device_get(device_id).ok().flatten().is_some()
            && let Err(e) = self.store.log_insert(&entry)
        {
            tracing::warn!("cannot store log line: {e}");
        }
        self.emit(Notification::LogEntry(LogEntryNotification { entry }));
    }

    // ---- telemetry -------------------------------------------------------------------------------------

    /// Store one `tel` of an approved device: undeclared keys are added to its metrics, samples are
    /// written, subscribers notified and rules evaluated.
    pub fn ingest_tel(self: &Arc<Self>, device_id: &str, ts: Option<i64>, values: &BTreeMap<String, Value>) {
        let now = self.now();
        let ts = ts.unwrap_or(now);
        let mut values = values.clone();
        // sim.inject: forced values and frozen output.
        {
            let mut inj = self.inject.lock().unwrap();
            if let Some(i) = inj.get(device_id) {
                if i.until <= now {
                    inj.remove(device_id);
                } else if i.freeze {
                    return;
                } else {
                    for (k, v) in &i.set {
                        if values.contains_key(k) {
                            values.insert(k.clone(), v.clone());
                        }
                    }
                }
            }
        }
        self.store_samples(device_id, ts, &values);
    }

    /// Write samples (also used by `sim.inject` to force a value at once).
    pub fn store_samples(self: &Arc<Self>, device_id: &str, ts: i64, values: &BTreeMap<String, Value>) {
        let Ok(Some(mut rec)) = self.store.device_get(device_id) else {
            return;
        };
        let mut changed = false;
        for (k, v) in values {
            if !rec.metrics.iter().any(|m| &m.key == k) {
                rec.metrics.push(MetricDecl {
                    key: k.clone(),
                    unit: None,
                    kind: v.kind(),
                    label: None,
                });
                changed = true;
            }
        }
        if changed {
            let _ = self.store.device_put(&rec);
        }
        let rows: Vec<RawSample> = values.iter().map(|(k, v)| to_raw(device_id, k, ts, v)).collect();
        if let Err(e) = self.store.samples_insert(&rows) {
            tracing::warn!("cannot store samples: {e}");
            return;
        }
        let samples: Vec<Sample> = values
            .iter()
            .map(|(k, v)| Sample {
                device_id: device_id.to_string(),
                metric: k.clone(),
                ts,
                value: v.clone(),
            })
            .collect();
        self.emit(Notification::TelemetrySample(TelemetrySampleNotification { samples }));
        if changed {
            self.device_changed(device_id);
        }
        crate::rules::evaluate_all(self);
    }

    /// Stored samples back to contract values, using the device's metric kinds.
    pub fn samples_from_raw(&self, raw: &[RawSample]) -> Vec<Sample> {
        let mut kinds: HashMap<String, HashMap<String, MetricKind>> = HashMap::new();
        raw.iter()
            .map(|r| {
                let k = kinds.entry(r.device_id.clone()).or_insert_with(|| {
                    self.store
                        .device_get(&r.device_id)
                        .ok()
                        .flatten()
                        .map(|d| d.metrics.iter().map(|m| (m.key.clone(), m.kind)).collect())
                        .unwrap_or_default()
                });
                Sample {
                    device_id: r.device_id.clone(),
                    metric: r.metric.clone(),
                    ts: r.ts,
                    value: from_raw(r, k.get(&r.metric).copied()),
                }
            })
            .collect()
    }

    /// Latest samples of a device as contract values.
    pub fn latest(&self, device_id: &str) -> Vec<Sample> {
        self.store
            .samples_latest(device_id)
            .map(|raw| self.samples_from_raw(&raw))
            .unwrap_or_default()
    }

    /// The approval mode a new request gets, plus attention text.
    pub fn attention_add(&self, text: &str) {
        let mut a = self.attention.lock().unwrap();
        if !a.iter().any(|t| t == text) {
            a.push(text.to_string());
        }
    }

    /// Route a method to the service that implements it, if any.
    pub fn service_for(&self, method: &str) -> Option<Arc<dyn Service>> {
        self.routes.get(method).cloned()
    }

    /// Call a capability service (params passed on unchanged).
    pub async fn call_service(&self, method: &str, params: Json) -> Result<Json, ApiError> {
        match self.service_for(method) {
            Some(s) => s.call(method, params, &self.call_ctx()).await,
            None => Err(ApiError::unsupported(format!(
                "{method} is provided by a part of Twinlet that is not installed in this build."
            ))),
        }
    }
}

/// `DeviceKind` from its stored spelling.
pub fn kind_from_str(s: &str) -> DeviceKind {
    match s {
        "arduino" => DeviceKind::Arduino,
        "linux" => DeviceKind::Linux,
        "sim" => DeviceKind::Sim,
        _ => DeviceKind::Other,
    }
}

/// A value as stored columns.
pub fn to_raw(device_id: &str, metric: &str, ts: i64, v: &Value) -> RawSample {
    let (num, txt) = match v {
        Value::Number(n) => (Some(*n), None),
        Value::Bool(b) => (Some(if *b { 1.0 } else { 0.0 }), None),
        Value::String(s) => (None, Some(s.clone())),
    };
    RawSample {
        device_id: device_id.to_string(),
        metric: metric.to_string(),
        ts,
        num,
        txt,
    }
}

/// Stored columns as a value of the given kind.
pub fn from_raw(r: &RawSample, kind: Option<MetricKind>) -> Value {
    match (&r.txt, r.num, kind) {
        (Some(t), _, _) => Value::String(t.clone()),
        (None, Some(n), Some(MetricKind::Boolean)) => Value::Bool(n != 0.0),
        (None, Some(n), _) => Value::Number(n),
        (None, None, _) => Value::Number(0.0),
    }
}
