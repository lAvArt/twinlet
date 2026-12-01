// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT

//! Test harness: WP1's mock-control answering logic on a temporary Unix socket, recording every request
//! and letting a test override chosen answers; and a raw line-based MCP client over an in-memory pipe,
//! so the tests see exactly what goes over the wire.

#![allow(dead_code)]

use std::collections::VecDeque;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::net::UnixListener;
use twinlet_cli::conn::ConnectConfig;
use twinlet_cli::mcp::{self, McpOptions};
use twinlet_proto::mock::{Conn, Mock};
use twinlet_proto::rpc::{self, ClientKind, Incoming, Request};

/// Returns the lines to send for a request instead of the mock's answer (notifications may come first,
/// the response must carry the request's id), or `None` to let the mock answer. The second argument
/// counts earlier requests of the same method.
pub type Override = Arc<dyn Fn(&Request, usize) -> Option<Vec<Value>> + Send + Sync>;

/// A running recording mock.
pub struct MockServer {
    pub dir: tempfile::TempDir,
    pub socket: PathBuf,
    pub requests: Arc<Mutex<Vec<(String, Value)>>>,
    task: tokio::task::JoinHandle<()>,
}

impl Drop for MockServer {
    fn drop(&mut self) {
        self.task.abort();
    }
}

impl MockServer {
    pub async fn start(over: Option<Override>) -> MockServer {
        let dir = tempfile::tempdir().unwrap();
        let socket = dir.path().join("run").join("control.sock");
        std::fs::create_dir_all(socket.parent().unwrap()).unwrap();
        let listener = UnixListener::bind(&socket).unwrap();
        let requests = Arc::new(Mutex::new(Vec::new()));
        let rec = requests.clone();
        let mock = Arc::new(Mock::new());
        let task = tokio::spawn(async move {
            loop {
                let Ok((stream, _)) = listener.accept().await else {
                    continue;
                };
                let (mock, rec, over) = (mock.clone(), rec.clone(), over.clone());
                tokio::spawn(async move {
                    let (read, mut write) = stream.into_split();
                    let mut lines = BufReader::new(read).lines();
                    let mut conn = Conn::default();
                    while let Ok(Some(line)) = lines.next_line().await {
                        let mut out: Vec<String> = Vec::new();
                        if let Ok(Incoming::Request(req)) = rpc::parse_incoming(&line) {
                            let seen = {
                                let mut r = rec.lock().unwrap();
                                let n = r.iter().filter(|(m, _)| *m == req.method).count();
                                if req.method != "hello" {
                                    r.push((req.method.clone(), req.params.clone()));
                                }
                                n
                            };
                            if req.method != "hello"
                                && let Some(o) = &over
                                && let Some(vals) = o(&req, seen)
                            {
                                out = vals.iter().map(rpc::line).collect();
                            }
                        }
                        if out.is_empty() {
                            out = mock.handle_text(&mut conn, &line);
                        }
                        for o in out {
                            if write.write_all(o.as_bytes()).await.is_err() {
                                return;
                            }
                        }
                    }
                });
            }
        });
        MockServer {
            dir,
            socket,
            requests,
            task,
        }
    }

    pub fn config(&self, client: ClientKind) -> ConnectConfig {
        let mut c = ConnectConfig::socket(&self.socket, client);
        c.env = twinlet_proto::Env::for_test(self.dir.path());
        c
    }

    /// Requests received so far (without `hello`), excluding `events.subscribe`.
    pub fn calls(&self) -> Vec<(String, Value)> {
        self.requests
            .lock()
            .unwrap()
            .iter()
            .filter(|(m, _)| m != "events.subscribe")
            .cloned()
            .collect()
    }

    pub fn clear(&self) {
        self.requests.lock().unwrap().clear();
    }
}

/// A JSON-RPC response line for an override.
pub fn ok(req: &Request, result: Value) -> Value {
    json!({"jsonrpc": "2.0", "id": req.id, "result": result})
}

/// A notification line for an override.
pub fn note(method: &str, params: Value) -> Value {
    json!({"jsonrpc": "2.0", "method": method, "params": params})
}

/// Answers server-to-client requests (elicitation). `None` answers with an error.
pub type ClientHandler = Arc<dyn Fn(&Value) -> Option<Value> + Send + Sync>;

/// A raw MCP client talking to an in-process `twinlet mcp`.
pub struct McpClient {
    write: tokio::io::WriteHalf<tokio::io::DuplexStream>,
    incoming: tokio::sync::mpsc::UnboundedReceiver<Value>,
    pub notifications: Arc<Mutex<VecDeque<Value>>>,
    pub server_requests: Arc<Mutex<Vec<Value>>>,
    handler: ClientHandler,
    next_id: i64,
    server: tokio::task::JoinHandle<()>,
}

impl Drop for McpClient {
    fn drop(&mut self) {
        self.server.abort();
    }
}

impl McpClient {
    /// Start a server with `enabled` tools against `cfg`, and initialize with `capabilities`.
    pub async fn start(
        cfg: ConnectConfig,
        toolsets: &str,
        capabilities: Value,
        handler: ClientHandler,
    ) -> (McpClient, Value) {
        let (client_side, server_side) = tokio::io::duplex(1 << 20);
        let (sr, sw) = tokio::io::split(server_side);
        let opts = McpOptions {
            conn: cfg,
            enabled: twinlet_cli::catalog::parse_toolsets(toolsets).unwrap(),
        };
        let server = tokio::spawn(async move {
            let _ = mcp::serve(opts, sr, sw).await;
        });
        let (cr, cw) = tokio::io::split(client_side);
        let (tx, rx) = tokio::sync::mpsc::unbounded_channel();
        tokio::spawn(async move {
            let mut lines = BufReader::new(cr).lines();
            while let Ok(Some(l)) = lines.next_line().await {
                if let Ok(v) = serde_json::from_str::<Value>(&l) {
                    let _ = tx.send(v);
                }
            }
        });
        let mut c = McpClient {
            write: cw,
            incoming: rx,
            notifications: Arc::new(Mutex::new(VecDeque::new())),
            server_requests: Arc::new(Mutex::new(Vec::new())),
            handler,
            next_id: 0,
            server,
        };
        let init = c
            .request(
                "initialize",
                json!({"protocolVersion": "2025-06-18", "capabilities": capabilities, "clientInfo": {"name": "t", "version": "0"}}),
            )
            .await;
        c.send(json!({"jsonrpc": "2.0", "method": "notifications/initialized"}))
            .await;
        (c, init)
    }

    pub async fn send(&mut self, v: Value) {
        let mut s = v.to_string();
        s.push('\n');
        self.write.write_all(s.as_bytes()).await.unwrap();
        self.write.flush().await.unwrap();
    }

    /// Send a request and wait for its response (the whole response object), answering server requests
    /// and collecting notifications meanwhile.
    pub async fn request(&mut self, method: &str, params: Value) -> Value {
        self.next_id += 1;
        let id = self.next_id;
        self.send(json!({"jsonrpc": "2.0", "id": id, "method": method, "params": params}))
            .await;
        loop {
            let v = tokio::time::timeout(Duration::from_secs(20), self.incoming.recv())
                .await
                .unwrap_or_else(|_| panic!("no answer to {method}"))
                .expect("server closed");
            if v.get("method").is_some() && v.get("id").is_some() {
                self.server_requests.lock().unwrap().push(v.clone());
                let reply = match (self.handler)(&v) {
                    Some(r) => json!({"jsonrpc": "2.0", "id": v["id"], "result": r}),
                    None => json!({"jsonrpc": "2.0", "id": v["id"], "error": {"code": -32601, "message": "no"}}),
                };
                self.send(reply).await;
            } else if v.get("method").is_some() {
                self.notifications.lock().unwrap().push_back(v);
            } else if v["id"] == id {
                return v;
            }
        }
    }

    /// Wait until a notification matching `pred` arrives (or time out).
    pub async fn wait_notification(&mut self, pred: impl Fn(&Value) -> bool) -> Option<Value> {
        let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
        loop {
            if let Some(n) = self.notifications.lock().unwrap().iter().find(|n| pred(n)).cloned() {
                return Some(n);
            }
            match tokio::time::timeout_at(deadline, self.incoming.recv()).await {
                Ok(Some(v)) if v.get("method").is_some() && v.get("id").is_none() => {
                    self.notifications.lock().unwrap().push_back(v)
                }
                Ok(Some(_)) => {}
                _ => return None,
            }
        }
    }

    pub async fn call_tool(&mut self, name: &str, args: Value) -> Value {
        self.request("tools/call", json!({"name": name, "arguments": args}))
            .await
    }
}

/// A client handler for clients without server-request support.
pub fn no_handler() -> ClientHandler {
    Arc::new(|_| None)
}
