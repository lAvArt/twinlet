// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT

//! The in-process interface between the daemon and the capability crates (`07-work-packages.md`
//! § Shared Rust interface): [`Service`], [`CallCtx`], [`JobSink`], [`LinkHub`] and [`PortLease`].

use std::sync::Arc;

use async_trait::async_trait;
use serde_json::Value;
use tokio::sync::{broadcast, mpsc};
use tokio_util::sync::CancellationToken;

use crate::api::{JobKind, JobProgressNotification, Notification};
use crate::env::Env;
use crate::error::ApiError;
use crate::model::{Bridge, Transport};

/// Capacity of the broadcast channels services use for notifications.
pub const NOTIFICATION_CAPACITY: usize = 1024;

/// Everything a service call may use besides its params.
#[derive(Clone)]
pub struct CallCtx {
    /// Paths, network switch, version.
    pub env: Arc<Env>,
    /// Where long calls report `job.progress`.
    pub jobs: JobSink,
    /// Cancelled when the caller goes away or the daemon shuts down.
    pub cancel: CancellationToken,
    /// The daemon's TLP host, for transports that carry devices (serial, bridge).
    pub link: Arc<dyn LinkHub>,
}

impl CallCtx {
    /// A context for unit tests: progress is discarded and the link hub refuses every session.
    pub fn for_test(env: Env) -> CallCtx {
        CallCtx {
            env: Arc::new(env),
            jobs: JobSink::discard(),
            cancel: CancellationToken::new(),
            link: Arc::new(NullLinkHub),
        }
    }
}

/// A capability crate seen from the daemon. The daemon routes every method in [`Service::methods`]
/// to [`Service::call`] with the request's params unchanged and forwards [`Service::notifications`]
/// to subscribed connections.
#[async_trait]
pub trait Service: Send + Sync {
    /// Control-API methods this crate implements (see `crate::api::*_SERVICE_METHODS`).
    fn methods(&self) -> &'static [&'static str];

    /// Run one method. Params arrive as sent by the client (the daemon has already validated them
    /// against the contract); the result must validate against the method's result schema.
    async fn call(&self, method: &str, params: Value, ctx: &CallCtx) -> Result<Value, ApiError>;

    /// Background work started once with the daemon (e.g. port polling).
    async fn start(&self, _ctx: &CallCtx) -> Result<(), ApiError> {
        Ok(())
    }

    /// Notifications this service emits (e.g. `serial.line`).
    fn notifications(&self) -> broadcast::Receiver<Notification>;
}

/// Run a typed method body: decode params, encode the result. Handy inside `Service::call`:
///
/// ```ignore
/// "serial.ports" => typed::<method::SerialPorts, _, _>(params, |p| self.ports(p)).await,
/// ```
pub async fn typed<M, F, Fut>(params: Value, f: F) -> Result<Value, ApiError>
where
    M: crate::api_support::Method,
    F: FnOnce(M::Params) -> Fut,
    Fut: std::future::Future<Output = Result<M::Result, ApiError>>,
{
    let p: M::Params = serde_json::from_value(params).map_err(|e| ApiError::invalid_params(e.to_string()))?;
    let r = f(p).await?;
    serde_json::to_value(r).map_err(|e| ApiError::internal(format!("{}: result does not serialise: {e}", M::NAME)))
}

// ---- jobs ------------------------------------------------------------------------------------------------

/// Sends `job.progress` notifications. Cheap to clone.
#[derive(Clone, Debug)]
pub struct JobSink {
    tx: Option<broadcast::Sender<Notification>>,
}

impl JobSink {
    /// Progress goes to `tx` (the daemon forwards it to subscribers of the `jobs` topic).
    pub fn new(tx: broadcast::Sender<Notification>) -> JobSink {
        JobSink { tx: Some(tx) }
    }

    /// Progress is dropped.
    pub fn discard() -> JobSink {
        JobSink { tx: None }
    }

    /// Start a job with a fresh id (`job_` + 12 characters).
    pub fn start(&self, kind: JobKind) -> Job {
        let id = format!("job_{}", &crate::tlp::auth::new_nonce()[..12]);
        Job {
            id,
            kind,
            sink: self.clone(),
            done: false,
        }
    }

    fn send(&self, n: JobProgressNotification) {
        if let Some(tx) = &self.tx {
            // No subscriber is not an error.
            let _ = tx.send(Notification::JobProgress(n));
        }
    }
}

/// One long-running piece of work. Dropping it without [`Job::finish`] reports it as failed.
#[derive(Debug)]
pub struct Job {
    id: String,
    kind: JobKind,
    sink: JobSink,
    done: bool,
}

impl Job {
    /// The job id (also returned in results such as `toolchain.install_core`).
    pub fn id(&self) -> &str {
        &self.id
    }

    fn base(&self) -> JobProgressNotification {
        JobProgressNotification {
            job_id: self.id.clone(),
            kind: self.kind,
            phase: None,
            percent: None,
            line: None,
            done: false,
            ok: None,
        }
    }

    /// A new phase, with a percentage when one is known.
    pub fn phase(&self, phase: &str, percent: Option<f64>) {
        self.sink.send(JobProgressNotification {
            phase: Some(phase.into()),
            percent,
            ..self.base()
        });
    }

    /// One line of tool output.
    pub fn line(&self, line: &str) {
        self.sink.send(JobProgressNotification {
            line: Some(line.into()),
            ..self.base()
        });
    }

    /// Report the end.
    pub fn finish(mut self, ok: bool) {
        self.done = true;
        self.sink.send(JobProgressNotification {
            done: true,
            ok: Some(ok),
            ..self.base()
        });
    }
}

impl Drop for Job {
    fn drop(&mut self) {
        if !self.done {
            self.sink.send(JobProgressNotification {
                done: true,
                ok: Some(false),
                ..self.base()
            });
        }
    }
}

// ---- link hub --------------------------------------------------------------------------------------------

/// How a byte stream reaches the host.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum TransportKind {
    /// TCP (loopback simulators, or LAN devices).
    Tcp,
    /// A serial port speaking TLP.
    Serial,
    /// The stdin/stdout of an ssh session.
    Ssh,
    /// A serial port whose plain text the bridge turns into synthesised TLP.
    Bridge,
}

/// What a transport tells the hub about a new stream.
#[derive(Debug, Clone, PartialEq)]
pub struct TransportMeta {
    /// Transport family.
    pub kind: TransportKind,
    /// True when the channel itself proves the device (serial cable, ssh, trusted loopback):
    /// no pairing key is needed.
    pub trusted: bool,
    /// What is stored on the device record (`$defs/Transport`).
    pub transport: Transport,
    /// Present for [`TransportKind::Bridge`]: how lines are parsed.
    pub bridge: Option<Bridge>,
}

/// The transport's two ends of one TLP session. Lines carry no trailing newline.
#[derive(Debug)]
pub struct LinkEnd {
    /// Lines received from the device, for the hub. Dropping it tells the hub the stream ended.
    pub to_host: mpsc::Sender<String>,
    /// Lines the hub wants written to the device. `None` from `recv` means the hub closed the session.
    pub from_host: mpsc::Receiver<String>,
}

/// Implemented by the daemon. A transport hands it a stream of TLP lines; the daemon runs the
/// protocol session (challenge, hello, welcome, ...).
pub trait LinkHub: Send + Sync {
    /// Start a session for a new stream.
    fn attach(&self, meta: TransportMeta) -> LinkEnd;
}

/// A hub that accepts nothing: the returned session is already closed. For tests and stubs.
#[derive(Debug, Default, Clone, Copy)]
pub struct NullLinkHub;

impl LinkHub for NullLinkHub {
    fn attach(&self, _meta: TransportMeta) -> LinkEnd {
        let (to_host, _rx) = mpsc::channel(1);
        let (_tx, from_host) = mpsc::channel(1);
        LinkEnd { to_host, from_host }
    }
}

// ---- port lease ------------------------------------------------------------------------------------------

/// Lets the uploader borrow a serial port from the broker (`01-architecture.md` § Coexistence with
/// flashing). Implemented by `twinlet-serial`; `twinlet-forge` receives it as `Arc<dyn PortLease>`.
#[async_trait]
pub trait PortLease: Send + Sync {
    /// Close the broker's handle on `port` and hand it over. Fails with PORT_BUSY when another
    /// program holds it, PORT_NOT_FOUND when it is gone.
    async fn release(&self, port: &str) -> Result<Lease, ApiError>;
}

/// A borrowed serial port. Dropping it gives the port back: the broker follows the adapter's USB
/// identity (it may return under a new node name) and reopens it with the previous settings.
pub struct Lease {
    port: String,
    upload_path: String,
    on_drop: Option<Box<dyn FnOnce() + Send>>,
}

impl Lease {
    /// `port` is the node as the caller named it; `upload_path` is what the uploader should open
    /// (the `/dev/serial/by-id/...` path when one exists, because native-USB boards re-enumerate);
    /// `on_drop` runs once when the lease ends.
    pub fn new(
        port: impl Into<String>,
        upload_path: impl Into<String>,
        on_drop: impl FnOnce() + Send + 'static,
    ) -> Lease {
        Lease {
            port: port.into(),
            upload_path: upload_path.into(),
            on_drop: Some(Box::new(on_drop)),
        }
    }

    /// The port as named in the request.
    pub fn port(&self) -> &str {
        &self.port
    }

    /// The path to pass to the uploader.
    pub fn upload_path(&self) -> &str {
        &self.upload_path
    }
}

impl std::fmt::Debug for Lease {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Lease")
            .field("port", &self.port)
            .field("upload_path", &self.upload_path)
            .finish()
    }
}

impl Drop for Lease {
    fn drop(&mut self) {
        if let Some(f) = self.on_drop.take() {
            f();
        }
    }
}

// ---- stub ------------------------------------------------------------------------------------------------

/// A service that lists its methods but answers every call with UNSUPPORTED. The WP1 stubs use it
/// so the daemon can be wired before the real crates land.
pub struct StubService {
    methods: &'static [&'static str],
    owner: &'static str,
    tx: broadcast::Sender<Notification>,
}

impl StubService {
    /// `owner` names the work package that replaces the stub, for the error text.
    pub fn new(methods: &'static [&'static str], owner: &'static str) -> StubService {
        let (tx, _) = broadcast::channel(NOTIFICATION_CAPACITY);
        StubService { methods, owner, tx }
    }
}

#[async_trait]
impl Service for StubService {
    fn methods(&self) -> &'static [&'static str] {
        self.methods
    }

    async fn call(&self, method: &str, _params: Value, _ctx: &CallCtx) -> Result<Value, ApiError> {
        Err(ApiError::unsupported(format!(
            "{method} is not implemented yet ({}).",
            self.owner
        )))
    }

    fn notifications(&self) -> broadcast::Receiver<Notification> {
        self.tx.subscribe()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn job_reports_progress_and_failure_on_drop() {
        let (tx, mut rx) = broadcast::channel(16);
        let sink = JobSink::new(tx);
        let job = sink.start(JobKind::Compile);
        job.phase("compiling", Some(10.0));
        drop(job);
        let first = rx.try_recv().unwrap();
        let last = rx.try_recv().unwrap();
        match (first, last) {
            (Notification::JobProgress(a), Notification::JobProgress(b)) => {
                assert_eq!(a.phase.as_deref(), Some("compiling"));
                assert!(b.done);
                assert_eq!(b.ok, Some(false));
                assert!(a.job_id.starts_with("job_"));
            }
            other => panic!("unexpected {other:?}"),
        }
    }

    #[test]
    fn lease_runs_its_drop_hook_once() {
        let flag = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let f = flag.clone();
        let lease = Lease::new("/dev/ttyACM0", "/dev/serial/by-id/x", move || {
            f.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        });
        assert_eq!(lease.upload_path(), "/dev/serial/by-id/x");
        drop(lease);
        assert_eq!(flag.load(std::sync::atomic::Ordering::SeqCst), 1);
    }
}
