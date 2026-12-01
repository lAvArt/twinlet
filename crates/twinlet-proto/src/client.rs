// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT

//! [`ControlClient`]: async JSON-RPC client for the control socket. Performs the `hello` handshake,
//! multiplexes concurrent calls, delivers notifications, and starts the daemon when it is absent.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::net::UnixStream;
use tokio::net::unix::OwnedWriteHalf;
use tokio::sync::{broadcast, oneshot};

use crate::api::{Notification, Topic};
use crate::api_support::Method;
use crate::env::{CONTRACTS_VERSION, Env, VERSION};
use crate::error::ApiError;
use crate::rpc::{self, ClientKind, HELLO, HelloParams, HelloResult, Incoming, Response};

/// A notification as received. [`RawNotification::typed`] parses it into [`Notification`]; keeping
/// the raw form means a newer daemon's unknown notifications do not break older clients.
#[derive(Debug, Clone, PartialEq)]
pub struct RawNotification {
    /// JSON-RPC method, e.g. `serial.line`.
    pub method: String,
    /// Params object.
    pub params: Value,
}

impl RawNotification {
    /// Parse into the typed enum.
    pub fn typed(&self) -> Result<Notification, serde_json::Error> {
        serde_json::from_value(json!({"method": self.method, "params": self.params}))
    }
}

/// How to connect.
#[derive(Debug, Clone)]
pub struct ConnectOptions {
    /// Sent in `hello`.
    pub client: ClientKind,
    /// Socket path; default: [`crate::Paths::control_socket`] of the environment.
    pub socket: Option<PathBuf>,
    /// Start the daemon when nothing listens on the socket.
    pub autostart: bool,
    /// Binary to start as `<exe> daemon`. Default: the current executable, but only when its file
    /// name is exactly `twinlet` (so a test binary never re-executes itself by accident).
    pub daemon_exe: Option<PathBuf>,
    /// How long to wait for a started daemon to accept connections.
    pub start_timeout: Duration,
}

impl ConnectOptions {
    /// Defaults for `client`: default socket, autostart on, 5 s start timeout.
    pub fn new(client: ClientKind) -> ConnectOptions {
        ConnectOptions {
            client,
            socket: None,
            autostart: true,
            daemon_exe: None,
            start_timeout: Duration::from_secs(5),
        }
    }
}

/// Calls waiting for their answer. `None` once the connection has closed, so a call made after that
/// fails at once instead of waiting forever.
type Pending = Arc<Mutex<Option<HashMap<u64, oneshot::Sender<Response>>>>>;

/// A connected, handshaken control-API client. Cheap to share behind an `Arc`; calls may run
/// concurrently.
pub struct ControlClient {
    writer: tokio::sync::Mutex<OwnedWriteHalf>,
    pending: Pending,
    next_id: AtomicU64,
    notifications: broadcast::Sender<RawNotification>,
    hello: HelloResult,
    reader: tokio::task::JoinHandle<()>,
}

impl ControlClient {
    /// Connect to the environment's daemon, starting it if needed.
    pub async fn connect(env: &Env, client: ClientKind) -> Result<ControlClient, ApiError> {
        ControlClient::connect_with(env, ConnectOptions::new(client)).await
    }

    /// Connect to a specific socket without starting anything (tests, mock-control).
    pub async fn connect_socket(path: impl AsRef<Path>, client: ClientKind) -> Result<ControlClient, ApiError> {
        let stream = UnixStream::connect(path.as_ref())
            .await
            .map_err(|e| ApiError::daemon_unavailable(format!("{}: {e}", path.as_ref().display())))?;
        ControlClient::handshake(stream, client).await
    }

    /// Connect with explicit options.
    pub async fn connect_with(env: &Env, opts: ConnectOptions) -> Result<ControlClient, ApiError> {
        let socket = opts.socket.clone().unwrap_or_else(|| env.paths.control_socket());
        match UnixStream::connect(&socket).await {
            Ok(stream) => return ControlClient::handshake(stream, opts.client).await,
            Err(e) if !opts.autostart => {
                return Err(ApiError::daemon_unavailable(format!("{}: {e}", socket.display())));
            }
            Err(_) => {}
        }
        let exe = match opts.daemon_exe.clone() {
            Some(p) => p,
            None => default_daemon_exe().ok_or_else(|| {
                ApiError::daemon_unavailable("the daemon is not running and this program cannot start it")
            })?,
        };
        start_daemon(&exe)?;
        let deadline = tokio::time::Instant::now() + opts.start_timeout;
        loop {
            match UnixStream::connect(&socket).await {
                Ok(stream) => return ControlClient::handshake(stream, opts.client).await,
                Err(e) if tokio::time::Instant::now() >= deadline => {
                    return Err(ApiError::daemon_unavailable(format!(
                        "started {} daemon but {} did not accept connections: {e}",
                        exe.display(),
                        socket.display()
                    )));
                }
                Err(_) => tokio::time::sleep(Duration::from_millis(100)).await,
            }
        }
    }

    async fn handshake(stream: UnixStream, client: ClientKind) -> Result<ControlClient, ApiError> {
        let (read, write) = stream.into_split();
        let pending: Pending = Arc::new(Mutex::new(Some(HashMap::new())));
        let (ntx, _) = broadcast::channel(1024);
        let reader = tokio::spawn(read_loop(BufReader::new(read), pending.clone(), ntx.clone()));
        let mut c = ControlClient {
            writer: tokio::sync::Mutex::new(write),
            pending,
            next_id: AtomicU64::new(1),
            notifications: ntx,
            hello: HelloResult {
                daemon_version: String::new(),
                contracts_version: 0,
            },
            reader,
        };
        let params = HelloParams {
            client,
            version: VERSION.into(),
            contracts_version: CONTRACTS_VERSION,
        };
        let r = c
            .call(HELLO, serde_json::to_value(params).expect("hello params serialise"))
            .await?;
        c.hello = serde_json::from_value(r).map_err(|e| ApiError::internal(format!("bad hello result: {e}")))?;
        if c.hello.contracts_version != CONTRACTS_VERSION {
            return Err(ApiError::unsupported(format!(
                "The Twinlet service speaks contracts version {}, this program speaks {CONTRACTS_VERSION}.",
                c.hello.contracts_version
            )));
        }
        Ok(c)
    }

    /// The daemon's `hello` answer.
    pub fn hello(&self) -> &HelloResult {
        &self.hello
    }

    /// Call a method with raw JSON params.
    pub async fn call(&self, method: &str, params: Value) -> Result<Value, ApiError> {
        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        let (tx, rx) = oneshot::channel();
        match self.pending.lock().expect("pending map poisoned").as_mut() {
            Some(map) => map.insert(id, tx),
            None => {
                return Err(ApiError::daemon_unavailable(
                    "the connection to the Twinlet service has closed",
                ));
            }
        };
        let line = rpc::request_line(id, method, params);
        {
            let mut w = self.writer.lock().await;
            if let Err(e) = w.write_all(line.as_bytes()).await {
                if let Some(map) = self.pending.lock().expect("pending map poisoned").as_mut() {
                    map.remove(&id);
                }
                return Err(ApiError::daemon_unavailable(format!("write failed: {e}")));
            }
        }
        match rx.await {
            Ok(resp) => resp.into_result(),
            Err(_) => Err(ApiError::daemon_unavailable(
                "the connection closed before the answer arrived",
            )),
        }
    }

    /// Call a method with typed params and result.
    pub async fn call_typed<M: Method>(&self, params: M::Params) -> Result<M::Result, ApiError> {
        let p = serde_json::to_value(params).map_err(|e| ApiError::invalid_params(e.to_string()))?;
        let r = self.call(M::NAME, p).await?;
        serde_json::from_value(r).map_err(|e| ApiError::internal(format!("{}: unexpected result shape: {e}", M::NAME)))
    }

    /// `events.subscribe` for `topics`. Notifications then arrive on [`ControlClient::notifications`].
    pub async fn subscribe(&self, topics: &[Topic]) -> Result<(), ApiError> {
        self.call("events.subscribe", json!({"topics": topics}))
            .await
            .map(|_| ())
    }

    /// A receiver for notifications. Subscribe before calling `events.subscribe` so none are missed.
    pub fn notifications(&self) -> broadcast::Receiver<RawNotification> {
        self.notifications.subscribe()
    }
}

impl Drop for ControlClient {
    fn drop(&mut self) {
        self.reader.abort();
    }
}

async fn read_loop(
    mut read: BufReader<tokio::net::unix::OwnedReadHalf>,
    pending: Pending,
    notifications: broadcast::Sender<RawNotification>,
) {
    let mut line = String::new();
    loop {
        line.clear();
        match read.read_line(&mut line).await {
            Ok(0) | Err(_) => break,
            Ok(_) => {}
        }
        if line.trim().is_empty() {
            continue;
        }
        match rpc::parse_incoming(&line) {
            Ok(Incoming::Response(resp)) => {
                if let Some(id) = resp.id.as_u64()
                    && let Some(tx) = pending
                        .lock()
                        .expect("pending map poisoned")
                        .as_mut()
                        .and_then(|m| m.remove(&id))
                {
                    let _ = tx.send(resp);
                }
            }
            Ok(Incoming::Notification { method, params }) => {
                let _ = notifications.send(RawNotification { method, params });
            }
            // The daemon never sends requests to clients; ignore them and anything unreadable.
            Ok(Incoming::Request(_)) | Err(_) => {}
        }
    }
    // Wake every waiting call: their oneshot senders drop here.
    *pending.lock().expect("pending map poisoned") = None;
}

fn default_daemon_exe() -> Option<PathBuf> {
    let exe = std::env::current_exe().ok()?;
    (exe.file_name()? == "twinlet").then_some(exe)
}

/// Start `<exe> daemon` detached in its own process group with no terminal I/O. A thread reaps it
/// if it exits while we are still running.
fn start_daemon(exe: &Path) -> Result<(), ApiError> {
    use std::os::unix::process::CommandExt;
    let mut child = std::process::Command::new(exe)
        .arg("daemon")
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .process_group(0)
        .spawn()
        .map_err(|e| ApiError::daemon_unavailable(format!("could not start {} daemon: {e}", exe.display())))?;
    std::thread::spawn(move || {
        let _ = child.wait();
    });
    Ok(())
}
