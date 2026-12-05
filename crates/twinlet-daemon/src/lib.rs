// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT

//! `twinlet daemon` (work package 2): the control API on the Unix socket and the studio's `/rpc`
//! WebSocket, the TLP host ([`twinlet_proto::LinkHub`]) with the TCP listener, SSH transport and
//! serial/bridge sessions, the registry and SQLite store, contexts, rules and events, approvals,
//! simulator supervision, workspaces, the theme, and the loopback studio server.
//!
//! Capability crates (serial, forge, geo) are passed in as [`twinlet_proto::Service`]s through
//! [`DaemonOptions::services`]; the daemon routes their methods, applies approvals first, and
//! forwards their notifications.

pub mod approval;
pub mod config;
pub mod control;
pub mod core;
pub mod demo;
pub mod link;
pub mod methods;
pub mod methods_space;
pub mod notify;
pub mod rules;
pub mod secrets;
pub mod sims;
pub mod space;
pub mod store;
pub mod studio;
pub mod theme;
pub mod util;

use std::io::Write;
use std::path::PathBuf;
use std::process::ExitCode;
use std::sync::Arc;
use std::time::Duration;

use twinlet_proto::model::Transport;
use twinlet_proto::{Env, LinkHub};

pub use crate::core::{Core, Options as DaemonOptions};
pub use crate::util::{Clock, Entropy, FixedEntropy, ManualClock, SystemClock};

/// A running daemon.
pub struct Daemon {
    /// Shared state (tests reach into it).
    pub core: Arc<Core>,
    _lock: Option<nix::fcntl::Flock<std::fs::File>>,
}

impl Daemon {
    /// Start everything. Fails when another daemon of this user runs, or a folder, the database or
    /// a listener cannot be set up.
    pub async fn start(env: Env, opts: DaemonOptions) -> Result<Daemon, String> {
        let env = Arc::new(env);
        env.paths
            .ensure_dirs()
            .map_err(|e| format!("cannot create Twinlet's folders: {e}"))?;
        let lock = if opts.lock { Some(take_lock(&env)?) } else { None };
        let core = Core::new(env.clone(), opts)?;
        let hub: Arc<dyn LinkHub> = Arc::new(link::Hub::new(&core));
        let _ = core.hub.set(hub);

        // Service notifications are forwarded to subscribers like the daemon's own.
        for s in core.services.clone() {
            let mut rx = s.notifications();
            let c = core.clone();
            tokio::spawn(async move {
                loop {
                    tokio::select! {
                        n = rx.recv() => match n {
                            Ok(n) => {
                                methods::track_serial_grants(&c, &n);
                                c.emit(n);
                            }
                            Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => continue,
                            Err(_) => break,
                        },
                        _ = c.cancel.cancelled() => break,
                    }
                }
            });
        }
        for s in core.services.clone() {
            if let Err(e) = s.start(&core.call_ctx()).await {
                tracing::warn!("a service did not start: {}", e.message());
            }
        }

        let lan = core.cfg().lan();
        link::start_tcp(&core, lan).await?;
        if core.opts.control_socket {
            control::listen_unix(&core, &env.paths.control_socket()).await?;
        }
        if core.opts.studio_server {
            studio::start(&core).await?;
        }
        theme::spawn_watcher(&core);
        core.notifier.probe().await;

        for d in core.store.device_list().unwrap_or_default() {
            if let Transport::Ssh(t) = &d.transport {
                link::start_ssh(&core, &d.id, t);
            }
        }
        for s in sims::list_specs(&core) {
            if let Err(e) = sims::start(&core, &s.id) {
                tracing::info!("simulator {} not started: {}", s.id, e.message());
            }
        }
        if core.opts.background {
            spawn_background(&core);
        }
        Ok(Daemon { core, _lock: lock })
    }

    /// Port of the TLP listener.
    pub fn tcp_port(&self) -> u16 {
        self.core.link.tcp_port().unwrap_or(0)
    }

    /// Port and token of the studio server.
    pub fn studio(&self) -> Option<core::StudioInfo> {
        self.core.studio.read().unwrap().clone()
    }

    /// The link hub transports attach to.
    pub fn hub(&self) -> Arc<dyn LinkHub> {
        self.core.hub.get().cloned().expect("hub")
    }

    /// Stop everything and remove the socket and the studio session file.
    pub async fn shutdown(self) {
        self.core.cancel.cancel();
        self.core.link.shutdown();
        self.core.sims.stop_all();
        tokio::time::sleep(Duration::from_millis(50)).await;
        let p = &self.core.env.paths;
        let _ = std::fs::remove_file(p.control_socket());
        let _ = std::fs::remove_file(p.studio_session());
    }
}

fn take_lock(env: &Env) -> Result<nix::fcntl::Flock<std::fs::File>, String> {
    let path = env.paths.daemon_lock();
    let f = std::fs::OpenOptions::new()
        .create(true)
        .truncate(false)
        .read(true)
        .write(true)
        .open(&path)
        .map_err(|e| format!("{}: {e}", path.display()))?;
    let mut lock = nix::fcntl::Flock::lock(f, nix::fcntl::FlockArg::LockExclusiveNonblock)
        .map_err(|_| "another Twinlet daemon is already running for this user".to_string())?;
    let _ = lock.set_len(0);
    let _ = writeln!(&mut *lock, "{}", std::process::id());
    Ok(lock)
}

/// The one-second rule ticker and the hourly retention pass.
fn spawn_background(core: &Arc<Core>) {
    let c = core.clone();
    tokio::spawn(async move {
        let mut tick = tokio::time::interval(Duration::from_secs(1));
        let mut since_maint = Duration::from_secs(3600);
        loop {
            tokio::select! {
                _ = tick.tick() => {}
                _ = c.cancel.cancelled() => break,
            }
            rules::evaluate_now(&c).await;
            since_maint += Duration::from_secs(1);
            if since_maint >= Duration::from_secs(3600) {
                since_maint = Duration::ZERO;
                maintain(&c);
            }
        }
    });
}

/// Retention, thinning and the size cap (`04-data-model.md` § Retention and size). Returns the
/// number of samples pruned and thinned.
pub fn maintain(core: &Core) -> (usize, usize) {
    let now = core.now();
    let retention = core.cfg().retention_days() * 86_400_000;
    let r = core.store.maintain(now - retention, now - 86_400_000).unwrap_or((0, 0));
    let max = core.cfg().max_db_mb() * 1024 * 1024;
    if core.store.size_bytes().unwrap_or(0) > max {
        let _ = core.store.prune_oldest(0.1);
        core.attention_add("The database reached its size limit, so the oldest readings were deleted.");
    }
    r
}

// ---- logging ---------------------------------------------------------------------------------------------

/// `daemon.log`, rotated at 5 MB, 3 files kept.
struct RotatingLog {
    path: PathBuf,
    file: Option<std::fs::File>,
    written: u64,
}

impl RotatingLog {
    const MAX: u64 = 5 * 1024 * 1024;

    fn new(path: PathBuf) -> RotatingLog {
        let mut l = RotatingLog {
            path,
            file: None,
            written: 0,
        };
        l.open();
        l
    }

    fn open(&mut self) {
        if let Some(d) = self.path.parent() {
            let _ = std::fs::create_dir_all(d);
        }
        use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
        // Owner-only: the log names devices, ports and addresses.
        self.file = std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .mode(0o600)
            .open(&self.path)
            .ok();
        let _ = std::fs::set_permissions(&self.path, std::fs::Permissions::from_mode(0o600));
        self.written = std::fs::metadata(&self.path).map(|m| m.len()).unwrap_or(0);
    }

    fn rotate(&mut self) {
        self.file = None;
        let n = |i: u32| PathBuf::from(format!("{}.{i}", self.path.display()));
        let _ = std::fs::remove_file(n(2));
        let _ = std::fs::rename(n(1), n(2));
        let _ = std::fs::rename(&self.path, n(1));
        self.open();
    }
}

impl Write for RotatingLog {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        if self.written + buf.len() as u64 > Self::MAX {
            self.rotate();
        }
        self.written += buf.len() as u64;
        match &mut self.file {
            Some(f) => f.write(buf),
            None => Ok(buf.len()),
        }
    }
    fn flush(&mut self) -> std::io::Result<()> {
        match &mut self.file {
            Some(f) => f.flush(),
            None => Ok(()),
        }
    }
}

// ---- entry point -----------------------------------------------------------------------------------------

const USAGE: &str = "Usage: twinlet daemon [--stop]

Runs the Twinlet daemon in the foreground (one per user). The shell plugin, `twinlet mcp` and the
command line start it when needed.

  --stop   Ask the running daemon to stop and exit.";

/// `twinlet daemon ...`. `args[0]` is the program.
pub async fn main(args: Vec<String>) -> ExitCode {
    let rest: Vec<&str> = args.iter().skip(2).map(String::as_str).collect();
    let env = Env::from_env();
    match rest.as_slice() {
        [] => {}
        ["--stop"] => return stop_running(&env),
        ["--help"] | ["-h"] => {
            println!("{USAGE}");
            return ExitCode::SUCCESS;
        }
        _ => {
            eprintln!("{USAGE}");
            return ExitCode::from(2);
        }
    }
    let log = std::sync::Mutex::new(RotatingLog::new(env.paths.log_file()));
    let _ = tracing_subscriber::fmt()
        .with_writer(log)
        .with_ansi(false)
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_env("TWINLET_LOG")
                .unwrap_or_else(|_| tracing_subscriber::EnvFilter::new("info")),
        )
        .try_init();
    // The capability services: the serial broker (also the port lease the toolchain takes to flash), the
    // toolchain, and the map data service.
    let shared = Arc::new(env.clone());
    let serial = twinlet_serial::service(shared.clone());
    let lease: Arc<dyn twinlet_proto::PortLease> = serial.clone();
    let forge: Arc<dyn twinlet_proto::Service> = Arc::new(twinlet_forge::service(shared.clone(), lease));
    let geo: Arc<dyn twinlet_proto::Service> = Arc::new(twinlet_geo::service(shared));
    let serial_doctor = serial.clone();
    let serial_attention = serial.clone();
    let opts = DaemonOptions {
        challenge_host: Some(link::hostname()),
        desktop_notifications: true,
        mdns: true,
        desktop_queries: true,
        studio_dir: std::env::var_os("TWINLET_STUDIO_DIR").map(PathBuf::from),
        services: vec![serial.clone() as Arc<dyn twinlet_proto::Service>, forge, geo],
        doctor_checks: Some(Arc::new(move || serial_doctor.doctor_checks())),
        serial_attention: Some(Arc::new(move || serial_attention.attention())),
        ..Default::default()
    };
    let daemon = match Daemon::start(env, opts).await {
        Ok(d) => d,
        Err(e) => {
            eprintln!("twinlet daemon: {e}");
            tracing::error!("{e}");
            return ExitCode::FAILURE;
        }
    };
    // Registered boards are opened by the broker as soon as their adapter is present (now, and whenever it is
    // plugged in), unless a person closed them or `config.toml` says `[serial] auto_open = false`.
    serial.set_auto_open(daemon.core.cfg().serial_auto_open());
    let weak = Arc::downgrade(&daemon.core);
    serial.set_auto_targets(Arc::new(move || {
        weak.upgrade().map(|c| serial_auto_targets(&c)).unwrap_or_default()
    }));
    tracing::info!(
        "twinlet daemon {} running (devices on port {})",
        twinlet_proto::VERSION,
        daemon.tcp_port()
    );
    let mut term = match tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate()) {
        Ok(s) => s,
        Err(e) => {
            eprintln!("twinlet daemon: {e}");
            return ExitCode::FAILURE;
        }
    };
    tokio::select! {
        _ = tokio::signal::ctrl_c() => {}
        _ = term.recv() => {}
    }
    tracing::info!("stopping");
    daemon.shutdown().await;
    ExitCode::SUCCESS
}

/// The registered, approved, real boards with a serial transport: what the port broker opens by itself when
/// their adapter is plugged in, with each one's `[serial.devices.<id>]` choices from `config.toml`.
pub fn serial_auto_targets(core: &Core) -> Vec<twinlet_serial::AutoTarget> {
    let cfg = core.cfg();
    let all = cfg.serial_auto_open();
    core.store
        .device_list()
        .unwrap_or_default()
        .into_iter()
        .filter(|d| !d.simulated && d.approved)
        .filter_map(|d| match d.transport {
            Transport::Serial(t) => {
                let ext = cfg.serial_device(&d.id);
                Some(twinlet_serial::AutoTarget {
                    auto_open: ext.auto_open.unwrap_or(all),
                    lines: ext.lines,
                    device_id: d.id,
                    name: d.name,
                    port: t.port,
                    usb: t.usb,
                    baud: t.baud.and_then(|b| u32::try_from(b).ok()),
                    bridge: d.bridge,
                })
            }
            _ => None,
        })
        .collect()
}

/// `twinlet daemon --stop`: SIGTERM to the pid in the lock file, if that daemon holds the lock.
fn stop_running(env: &Env) -> ExitCode {
    let path = env.paths.daemon_lock();
    let Ok(text) = std::fs::read_to_string(&path) else {
        println!("Twinlet is not running.");
        return ExitCode::SUCCESS;
    };
    // If the lock can be taken, nobody holds it: nothing to stop.
    if let Ok(f) = std::fs::OpenOptions::new().read(true).write(true).open(&path)
        && nix::fcntl::Flock::lock(f, nix::fcntl::FlockArg::LockExclusiveNonblock).is_ok()
    {
        println!("Twinlet is not running.");
        return ExitCode::SUCCESS;
    }
    match text.trim().parse::<i32>() {
        Ok(pid) => match nix::sys::signal::kill(nix::unistd::Pid::from_raw(pid), nix::sys::signal::Signal::SIGTERM) {
            Ok(()) => {
                println!("Asked Twinlet (pid {pid}) to stop.");
                ExitCode::SUCCESS
            }
            Err(e) => {
                eprintln!("twinlet daemon: cannot stop pid {pid}: {e}");
                ExitCode::FAILURE
            }
        },
        Err(_) => {
            eprintln!("twinlet daemon: the lock file holds no process id");
            ExitCode::FAILURE
        }
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn daemon_log_is_owner_only() {
        use std::os::unix::fs::PermissionsExt;
        let t = tempfile::tempdir().unwrap();
        let path = t.path().join("daemon.log");
        std::fs::write(&path, b"old\n").unwrap();
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o644)).unwrap();
        let _log = super::RotatingLog::new(path.clone());
        assert_eq!(std::fs::metadata(&path).unwrap().permissions().mode() & 0o777, 0o600);
        let fresh = t.path().join("fresh.log");
        let _log = super::RotatingLog::new(fresh.clone());
        assert_eq!(std::fs::metadata(&fresh).unwrap().permissions().mode() & 0o777, 0o600);
    }
}
