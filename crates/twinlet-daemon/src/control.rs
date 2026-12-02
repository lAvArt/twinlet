// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT

//! The control API transport (`contracts/control-api/methods.json` `transport`, `handshake`): one
//! JSON-RPC message per line on the Unix socket, one per text frame on the studio WebSocket. Both
//! feed [`serve`], which does the handshake, runs requests concurrently, and forwards the
//! notifications of subscribed topics (telemetry batched to at most ten per second).

use std::collections::HashSet;
use std::path::Path;
use std::sync::atomic::Ordering;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde_json::Value;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::net::{UnixListener, UnixStream};
use tokio::sync::{broadcast, mpsc};
use twinlet_proto::api::{EventsSubscribeParams, Notification, TelemetrySampleNotification, Topic};
use twinlet_proto::rpc::{self, ClientKind, HELLO, HelloParams, HelloResult, Incoming, Response, RpcError};
use twinlet_proto::{ApiError, CONTRACTS_VERSION, CancellationToken, VERSION};

use crate::core::Core;

/// Where a connection comes from.
#[derive(Debug, Clone)]
pub enum Origin {
    /// The Unix socket; `exe` is the peer's executable file name (from `SO_PEERCRED`).
    Unix { exe: Option<String> },
    /// The studio WebSocket, already authenticated by the session token.
    Studio,
}

/// What a method implementation may know about its caller.
#[derive(Debug, Clone)]
pub struct Caller {
    /// Declared in `hello`.
    pub client: ClientKind,
    /// A person: the verified shell plugin or a studio session. Only they may decide approvals.
    pub person: bool,
    /// Cancelled when the caller has gone: its socket can no longer be written to, its studio WebSocket closed, or
    /// the daemon is stopping. Long calls (the city demo download) stop when it fires.
    pub cancel: CancellationToken,
}

#[derive(Debug, Default, Clone)]
struct Subs {
    topics: HashSet<Topic>,
    device_ids: Option<HashSet<String>>,
    ports: Option<HashSet<String>>,
}

#[derive(Debug, Default)]
struct ConnState {
    caller: Option<Caller>,
    subs: Subs,
    counted: Option<&'static str>,
}

/// Run one connection until `incoming` ends. `out` receives the lines/frames to send (no newline).
pub async fn serve(core: Arc<Core>, origin: Origin, mut incoming: mpsc::Receiver<String>, out: mpsc::Sender<String>) {
    let state = Arc::new(Mutex::new(ConnState::default()));
    let notif = tokio::spawn(forward_notifications(core.clone(), state.clone(), out.clone()));
    // The caller has gone when nothing can be sent to it any more (the writer stopped on a write error).
    let gone = core.cancel.child_token();
    {
        let (out, gone) = (out.clone(), gone.clone());
        tokio::spawn(async move {
            tokio::select! {
                _ = out.closed() => gone.cancel(),
                _ = gone.cancelled() => {}
            }
        });
    }
    let mut tasks = tokio::task::JoinSet::new();
    while let Some(text) = incoming.recv().await {
        let req = match rpc::parse_incoming(&text) {
            Ok(Incoming::Request(r)) => r,
            Ok(_) => continue, // notifications and responses from clients are ignored
            Err(e) => {
                let _ = out.send(line(&Response::err(Value::Null, e))).await;
                continue;
            }
        };
        let caller = state.lock().unwrap().caller.clone();
        if req.method == HELLO {
            let resp = hello(&core, &origin, &state, &req.params, &gone);
            let _ = out
                .send(line(&match resp {
                    Ok(v) => Response::ok(req.id, v),
                    Err(e) => Response::err(req.id, RpcError::from_api(&e)),
                }))
                .await;
            continue;
        }
        let Some(caller) = caller else {
            let _ = out
                .send(line(&Response::err(
                    req.id,
                    RpcError::invalid_request("The first request on a connection must be \"hello\"."),
                )))
                .await;
            continue;
        };
        if req.method == "events.subscribe" {
            let resp = subscribe(&state, &req.params);
            let _ = out
                .send(line(&match resp {
                    Ok(v) => Response::ok(req.id, v),
                    Err(e) => Response::err(req.id, RpcError::from_api(&e)),
                }))
                .await;
            continue;
        }
        let core = core.clone();
        let out = out.clone();
        tasks.spawn(async move {
            let resp = crate::methods::handle(&core, &caller, &req.method, req.params).await;
            let r = match resp {
                Ok(v) => Response::ok(req.id, v),
                Err(Reply::Rpc(e)) => Response::err(req.id, e),
                Err(Reply::Api(e)) => Response::err(req.id, RpcError::from_api(&e)),
            };
            let _ = out.send(line(&r)).await;
        });
        while tasks.try_join_next().is_some() {}
    }
    // A studio WebSocket that ends is closed for good; a Unix socket client may only have half-closed, so its
    // calls in flight are still answered (they stop only if writing to it fails).
    if matches!(origin, Origin::Studio) {
        gone.cancel();
    }
    // The client stopped sending (it may only have half-closed): answer what is in flight first.
    while tasks.join_next().await.is_some() {}
    gone.cancel();
    notif.abort();
    let counted = state.lock().unwrap().counted.take();
    match counted {
        Some("plugin") => {
            core.presence.plugins.fetch_sub(1, Ordering::SeqCst);
        }
        Some("studio") => {
            core.presence.studios.fetch_sub(1, Ordering::SeqCst);
        }
        _ => {}
    }
}

/// A method failure as sent.
pub enum Reply {
    /// A protocol-level error (unknown method).
    Rpc(RpcError),
    /// A contract error.
    Api(ApiError),
}

impl From<ApiError> for Reply {
    fn from(e: ApiError) -> Self {
        Reply::Api(e)
    }
}

fn line(r: &Response) -> String {
    let mut s = rpc::response_line(r);
    s.pop();
    s
}

fn hello(
    core: &Core,
    origin: &Origin,
    state: &Mutex<ConnState>,
    params: &Value,
    gone: &CancellationToken,
) -> Result<Value, ApiError> {
    let p: HelloParams = serde_json::from_value(params.clone()).map_err(|e| ApiError::invalid_params(e.to_string()))?;
    if p.contracts_version != CONTRACTS_VERSION {
        return Err(ApiError::unsupported(format!(
            "This Twinlet speaks contracts version {CONTRACTS_VERSION}; the client speaks {}. Update both to the same release.",
            p.contracts_version
        )));
    }
    let person = match origin {
        Origin::Studio => p.client == ClientKind::Studio,
        Origin::Unix { exe } => {
            p.client == ClientKind::Plugin
                && exe
                    .as_ref()
                    .is_some_and(|e| core.opts.plugin_exe_names.iter().any(|n| n == e))
        }
    };
    let mut st = state.lock().unwrap();
    if st.counted.is_none() && person {
        match origin {
            Origin::Studio => {
                core.presence.studios.fetch_add(1, Ordering::SeqCst);
                st.counted = Some("studio");
            }
            Origin::Unix { .. } => {
                core.presence.plugins.fetch_add(1, Ordering::SeqCst);
                st.counted = Some("plugin");
            }
        }
    }
    st.caller = Some(Caller {
        client: p.client,
        person,
        cancel: gone.clone(),
    });
    Ok(serde_json::to_value(HelloResult {
        daemon_version: VERSION.to_string(),
        contracts_version: CONTRACTS_VERSION,
    })
    .expect("hello result serialises"))
}

fn subscribe(state: &Mutex<ConnState>, params: &Value) -> Result<Value, ApiError> {
    twinlet_proto::schema::validate_params("events.subscribe", params)?;
    let p: EventsSubscribeParams = serde_json::from_value(params.clone())?;
    let mut st = state.lock().unwrap();
    st.subs.topics.extend(p.topics.iter().copied());
    if let Some(d) = p.device_ids {
        st.subs.device_ids = Some(d.into_iter().collect());
    }
    if let Some(ports) = p.ports {
        st.subs.ports = Some(ports.into_iter().collect());
    }
    Ok(serde_json::json!({"ok": true}))
}

fn wanted(subs: &Subs, n: &Notification) -> bool {
    if !subs.topics.contains(&n.topic()) {
        return false;
    }
    match n {
        Notification::LogEntry(l) => subs.device_ids.as_ref().is_none_or(|d| d.contains(&l.entry.device_id)),
        Notification::SerialLine(s) => subs.ports.as_ref().is_none_or(|p| p.contains(&s.port)),
        _ => true,
    }
}

async fn forward_notifications(core: Arc<Core>, state: Arc<Mutex<ConnState>>, out: mpsc::Sender<String>) {
    let mut rx = core.tx.subscribe();
    let mut batch: Vec<twinlet_proto::model::Sample> = Vec::new();
    let mut flush = tokio::time::interval(Duration::from_millis(100));
    loop {
        tokio::select! {
            n = rx.recv() => {
                let n = match n {
                    Ok(n) => n,
                    Err(broadcast::error::RecvError::Lagged(_)) => continue,
                    Err(broadcast::error::RecvError::Closed) => break,
                };
                let subs = state.lock().unwrap().subs.clone();
                if !wanted(&subs, &n) {
                    continue;
                }
                if let Notification::TelemetrySample(t) = n {
                    batch.extend(t.samples.into_iter().filter(|s| subs.device_ids.as_ref().is_none_or(|d| d.contains(&s.device_id))));
                    continue;
                }
                if out.send(notification_line(&n)).await.is_err() { break; }
            }
            _ = flush.tick() => {
                if !batch.is_empty() {
                    let n = Notification::TelemetrySample(TelemetrySampleNotification { samples: std::mem::take(&mut batch) });
                    if out.send(notification_line(&n)).await.is_err() { break; }
                }
            }
        }
    }
}

fn notification_line(n: &Notification) -> String {
    let v = serde_json::to_value(n).expect("notifications serialise");
    let mut s = rpc::notification_line(n.method(), v["params"].clone());
    s.pop();
    s
}

// ---- the Unix socket -------------------------------------------------------------------------------------

/// Listen on the control socket (mode 0600) and serve every connection.
pub async fn listen_unix(core: &Arc<Core>, path: &Path) -> Result<(), String> {
    use std::os::unix::fs::PermissionsExt;
    let _ = std::fs::remove_file(path);
    let listener = UnixListener::bind(path).map_err(|e| format!("cannot listen on {}: {e}", path.display()))?;
    std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600)).map_err(|e| e.to_string())?;
    let core = core.clone();
    tokio::spawn(async move {
        loop {
            tokio::select! {
                acc = listener.accept() => match acc {
                    Ok((stream, _)) => { tokio::spawn(unix_conn(core.clone(), stream)); }
                    Err(e) => { tracing::warn!("control socket: {e}"); tokio::time::sleep(Duration::from_millis(100)).await; }
                },
                _ = core.cancel.cancelled() => break,
            }
        }
    });
    Ok(())
}

/// File name of the executable of the socket's peer.
fn peer_exe(stream: &UnixStream) -> Option<String> {
    let pid = stream.peer_cred().ok()?.pid()?;
    let exe = std::fs::read_link(format!("/proc/{pid}/exe")).ok()?;
    let name = exe.file_name()?.to_string_lossy().to_string();
    // A replaced binary reads as "name (deleted)".
    Some(name.trim_end_matches(" (deleted)").to_string())
}

async fn unix_conn(core: Arc<Core>, stream: UnixStream) {
    let origin = Origin::Unix { exe: peer_exe(&stream) };
    let (r, mut w) = stream.into_split();
    let (in_tx, in_rx) = mpsc::channel::<String>(64);
    let (out_tx, mut out_rx) = mpsc::channel::<String>(256);
    let writer = tokio::spawn(async move {
        while let Some(mut l) = out_rx.recv().await {
            l.push('\n');
            if w.write_all(l.as_bytes()).await.is_err() {
                break;
            }
        }
    });
    let reader = tokio::spawn(async move {
        let mut lines = BufReader::new(r).lines();
        while let Ok(Some(l)) = lines.next_line().await {
            if l.trim().is_empty() {
                continue;
            }
            if in_tx.send(l).await.is_err() {
                break;
            }
        }
    });
    serve(core, origin, in_rx, out_tx).await;
    reader.abort();
    let _ = writer.await;
}
