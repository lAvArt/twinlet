// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT

//! `twinlet mock-control`: a stand-in daemon for developing the CLI/MCP (WP5), the shell plugin
//! (WP7) and the studio (WP8) before the real daemon exists.
//!
//! It speaks the control API over the Unix socket and, optionally, a WebSocket, and answers:
//! 1. `hello` (required first on every connection, as the real daemon does);
//! 2. requests that exactly match one in `contracts/examples/control-calls.json` (method and params)
//!    with that example's response, result or error;
//! 3. other requests for a method that has an example with the first example's result;
//! 4. every other method with a canned, schema-valid result built from its result schema.
//!
//! Params are validated against the method's schema first (-32602 on violation, -32601 for unknown
//! methods). `events.subscribe` then pushes one notification per notification type of each
//! subscribed topic: the example where one exists, otherwise a canned one.

use std::collections::HashSet;
use std::path::PathBuf;
use std::sync::Arc;

use futures_util::{SinkExt, StreamExt};
use serde_json::{Map, Value, json};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::net::{TcpListener, UnixListener};

use crate::api_support::method_info;
use crate::contracts;
use crate::env::{CONTRACTS_VERSION, Paths};
use crate::error::ApiError;
use crate::rpc::{self, HELLO, HelloParams, Incoming, Request, Response, RpcError};
use crate::schema;

// ---- canned values ---------------------------------------------------------------------------------------

/// A small value that validates against `schema` (contract `$ref`s are resolved). Uses the schema's
/// `default`, `const` or first `enum` value where present, only required properties, the first
/// alternative of a union, and the fewest array items allowed.
pub fn example_value(schema: &Value) -> Value {
    gen_value(schema, 0)
}

fn gen_value(s: &Value, depth: usize) -> Value {
    if depth > 32 {
        return Value::Null;
    }
    let Some(o) = s.as_object() else { return json!({}) };
    if let Some(r) = o.get("$ref").and_then(Value::as_str) {
        let name = r.rsplit('/').next().unwrap_or_default();
        return contracts::def(name)
            .map(|d| gen_value(d, depth + 1))
            .unwrap_or(Value::Null);
    }
    if let Some(d) = o.get("default") {
        return d.clone();
    }
    // A schema's own example (JSON Schema `examples`) beats a made-up value, e.g. for patterned strings.
    if let Some(e) = o.get("examples").and_then(Value::as_array).and_then(|a| a.first()) {
        return e.clone();
    }
    if let Some(c) = o.get("const") {
        return c.clone();
    }
    if let Some(e) = o.get("enum").and_then(Value::as_array).and_then(|a| a.first()) {
        return e.clone();
    }
    for kw in ["anyOf", "oneOf"] {
        if let Some(alts) = o.get(kw).and_then(Value::as_array) {
            let pick = alts
                .iter()
                .find(|a| a.get("type") != Some(&json!("null")))
                .or(alts.first());
            return pick.map(|a| gen_value(a, depth + 1)).unwrap_or(Value::Null);
        }
    }
    match o.get("type").and_then(Value::as_str) {
        Some("object") | None if o.contains_key("properties") || o.get("type").is_some() => {
            let mut out = Map::new();
            let props = o.get("properties").and_then(Value::as_object);
            for req in o.get("required").and_then(Value::as_array).into_iter().flatten() {
                let k = req.as_str().unwrap_or_default();
                let ps = props.and_then(|p| p.get(k)).cloned().unwrap_or(json!({}));
                out.insert(k.to_string(), gen_value(&ps, depth + 1));
            }
            Value::Object(out)
        }
        Some("array") => {
            if let Some(items) = o.get("prefixItems").and_then(Value::as_array) {
                return Value::Array(items.iter().map(|i| gen_value(i, depth + 1)).collect());
            }
            let n = o.get("minItems").and_then(Value::as_u64).unwrap_or(0) as usize;
            let item = o.get("items").cloned().unwrap_or(json!({}));
            Value::Array((0..n).map(|_| gen_value(&item, depth + 1)).collect())
        }
        Some("string") => {
            let s = match o.get("pattern").and_then(Value::as_str) {
                Some(p) => pattern_example(p).to_string(),
                None => "example".to_string(),
            };
            let min = o.get("minLength").and_then(Value::as_u64).unwrap_or(0) as usize;
            let max = o
                .get("maxLength")
                .and_then(Value::as_u64)
                .map(|m| m as usize)
                .unwrap_or(usize::MAX);
            let mut s: String = s.chars().take(max).collect();
            while s.chars().count() < min {
                s.push('x');
            }
            Value::String(s)
        }
        Some("integer") => Value::from(number_in(o).round() as i64),
        Some("number") => json!(number_in(o)),
        Some("boolean") => Value::Bool(false),
        Some("null") => Value::Null,
        _ => json!({}),
    }
}

fn number_in(o: &Map<String, Value>) -> f64 {
    let f = |k: &str| o.get(k).and_then(Value::as_f64);
    let mut n = f("minimum").or(f("exclusiveMinimum").map(|m| m + 1.0)).unwrap_or(0.0);
    if let Some(max) = f("maximum") {
        n = n.min(max);
    }
    if let Some(max) = f("exclusiveMaximum")
        && n >= max
    {
        n = max - 1.0;
    }
    n
}

/// A string matching each pattern used in the contracts.
fn pattern_example(p: &str) -> &'static str {
    match p {
        "^[a-z0-9][a-z0-9-]{0,39}$" => "example",
        "^[a-z][a-z0-9_]{0,23}$" => "temp",
        "^[0-9a-f]{4}$" => "303a",
        "^[A-Za-z0-9_][A-Za-z0-9_.-]{0,63}$" => "main.ino",
        "^ap_[a-z0-9]{12}$" => "ap_000000000000",
        "^[0-9a-f]{32}$" => "000102030405060708090a0b0c0d0e0f",
        "^[0-9a-f]{64}$" => "0000000000000000000000000000000000000000000000000000000000000000",
        "^[A-Za-z0-9_.:-]{1,40}$" => "example",
        "^[A-Za-z0-9_-]{1,24}$" => "c_0001",
        _ => "example",
    }
}

/// The canned result for a method with no example: [`example_value`] of its result schema.
pub fn canned_result(method: &str) -> Option<Value> {
    contracts::method(method).map(|m| example_value(&m["result"]))
}

/// The canned params of a notification with no example.
pub fn canned_notification(method: &str) -> Option<Value> {
    contracts::notification(method).map(|n| example_value(&n["params"]))
}

// ---- replay ----------------------------------------------------------------------------------------------

/// One request/response pair from `control-calls.json`.
#[derive(Debug, Clone)]
struct Example {
    method: String,
    params: Value,
    /// The response minus `jsonrpc` and `id`: `{"result": ...}` or `{"error": ...}`.
    outcome: Value,
}

/// The answering logic, independent of the transport.
#[derive(Debug, Clone)]
pub struct Mock {
    examples: Vec<Example>,
    notifications: Vec<(String, Value)>,
}

impl Default for Mock {
    fn default() -> Self {
        Mock::new()
    }
}

/// Per-connection state.
#[derive(Debug, Default)]
pub struct Conn {
    greeted: bool,
    topics: HashSet<String>,
}

impl Mock {
    /// Load the embedded examples.
    pub fn new() -> Mock {
        let calls = contracts::control_calls()["calls"]
            .as_array()
            .cloned()
            .unwrap_or_default();
        let mut examples = Vec::new();
        let mut notifications = Vec::new();
        for c in calls {
            if let Some(req) = c.get("request") {
                let mut outcome = c["response"].clone();
                if let Some(o) = outcome.as_object_mut() {
                    o.remove("jsonrpc");
                    o.remove("id");
                }
                examples.push(Example {
                    method: req["method"].as_str().unwrap_or_default().to_string(),
                    params: req.get("params").cloned().unwrap_or(json!({})),
                    outcome,
                });
            } else if let Some(n) = c.get("notification") {
                notifications.push((
                    n["method"].as_str().unwrap_or_default().to_string(),
                    n["params"].clone(),
                ));
            }
        }
        Mock {
            examples,
            notifications,
        }
    }

    /// Answer one request. Returns the response and the notifications to send after it.
    pub fn handle(&self, conn: &mut Conn, req: &Request) -> (Response, Vec<Value>) {
        let id = req.id.clone();
        if req.method == HELLO {
            return (self.hello(conn, req), vec![]);
        }
        if !conn.greeted {
            return (
                Response::err(
                    id,
                    RpcError::invalid_request("The first request on a connection must be hello."),
                ),
                vec![],
            );
        }
        if method_info(&req.method).is_none() {
            return (Response::err(id, RpcError::method_not_found(&req.method)), vec![]);
        }
        if let Err(e) = schema::validate_params(&req.method, &req.params) {
            return (Response::err(id, RpcError::from_api(&e)), vec![]);
        }
        let mut after = Vec::new();
        if req.method == "events.subscribe"
            && let Some(ts) = req.params["topics"].as_array()
        {
            for t in ts.iter().filter_map(Value::as_str) {
                if conn.topics.insert(t.to_string()) {
                    after.extend(self.notifications_for(t));
                }
            }
        }
        (self.replay(id, &req.method, &req.params), after)
    }

    fn hello(&self, conn: &mut Conn, req: &Request) -> Response {
        let id = req.id.clone();
        let p: HelloParams = match serde_json::from_value(req.params.clone()) {
            Ok(p) => p,
            Err(e) => return Response::err(id, RpcError::from_api(&ApiError::invalid_params(format!("hello: {e}")))),
        };
        if p.contracts_version != CONTRACTS_VERSION {
            let e = ApiError::unsupported(format!(
                "This Twinlet service speaks contracts version {CONTRACTS_VERSION}, the client speaks {}.",
                p.contracts_version
            ));
            return Response::err(id, RpcError::from_api(&e));
        }
        conn.greeted = true;
        self.replay(id, HELLO, &req.params)
    }

    fn replay(&self, id: Value, method: &str, params: &Value) -> Response {
        let same_method = || self.examples.iter().filter(|e| e.method == method);
        let chosen = same_method()
            .find(|e| &e.params == params)
            .or_else(|| same_method().find(|e| e.outcome.get("result").is_some()));
        match chosen {
            Some(e) => match (e.outcome.get("result"), e.outcome.get("error")) {
                (Some(r), _) => Response::ok(id, r.clone()),
                (None, Some(err)) => Response::err(
                    id,
                    serde_json::from_value(err.clone()).unwrap_or_else(|_| RpcError::invalid_request("bad example")),
                ),
                _ => Response::err(id, RpcError::invalid_request("example without result or error")),
            },
            None => Response::ok(id, canned_result(method).unwrap_or(json!({}))),
        }
    }

    fn notifications_for(&self, topic: &str) -> Vec<Value> {
        let mut out = Vec::new();
        for n in contracts::methods()["notifications"].as_array().into_iter().flatten() {
            if n["topic"] != topic {
                continue;
            }
            let method = n["method"].as_str().unwrap_or_default();
            let params = self
                .notifications
                .iter()
                .find(|(m, _)| m == method)
                .map(|(_, p)| p.clone())
                .unwrap_or_else(|| canned_notification(method).unwrap_or(json!({})));
            out.push(json!({"jsonrpc": "2.0", "method": method, "params": params}));
        }
        out
    }

    /// Answer one raw message (line or WebSocket frame). Returns the messages to send back, in order.
    pub fn handle_text(&self, conn: &mut Conn, text: &str) -> Vec<String> {
        match rpc::parse_incoming(text) {
            Ok(Incoming::Request(req)) => {
                let (resp, after) = self.handle(conn, &req);
                let mut out = vec![rpc::response_line(&resp)];
                out.extend(after.iter().map(rpc::line));
                out
            }
            // Notifications and responses from a client need no answer.
            Ok(_) => vec![],
            Err(e) => vec![rpc::response_line(&Response::err(Value::Null, e))],
        }
    }
}

// ---- servers ---------------------------------------------------------------------------------------------

/// Serve the mock on an already bound Unix listener until the task is dropped.
pub async fn serve_unix(listener: UnixListener, mock: Arc<Mock>) {
    loop {
        let Ok((stream, _)) = listener.accept().await else {
            continue;
        };
        let mock = mock.clone();
        tokio::spawn(async move {
            let (read, mut write) = stream.into_split();
            let mut lines = BufReader::new(read).lines();
            let mut conn = Conn::default();
            while let Ok(Some(line)) = lines.next_line().await {
                if line.trim().is_empty() {
                    continue;
                }
                for out in mock.handle_text(&mut conn, &line) {
                    if write.write_all(out.as_bytes()).await.is_err() {
                        return;
                    }
                }
            }
        });
    }
}

/// Serve the mock as a WebSocket (any path, one JSON-RPC message per text frame).
pub async fn serve_ws(listener: TcpListener, mock: Arc<Mock>) {
    use tokio_tungstenite::tungstenite::Message as Ws;
    loop {
        let Ok((stream, _)) = listener.accept().await else {
            continue;
        };
        let mock = mock.clone();
        tokio::spawn(async move {
            let Ok(ws) = tokio_tungstenite::accept_async(stream).await else {
                return;
            };
            let (mut tx, mut rx) = ws.split();
            let mut conn = Conn::default();
            while let Some(Ok(msg)) = rx.next().await {
                let text = match msg {
                    Ws::Text(t) => t.to_string(),
                    Ws::Close(_) => break,
                    _ => continue,
                };
                for out in mock.handle_text(&mut conn, &text) {
                    if tx.send(Ws::text(out.trim_end().to_string())).await.is_err() {
                        return;
                    }
                }
            }
        });
    }
}

/// `twinlet mock-control [--socket PATH] [--ws HOST:PORT]`. `args` is the full argv
/// (`twinlet mock-control ...`). Prints one JSON line with the bound addresses, then serves until
/// interrupted.
pub async fn main(args: Vec<String>) -> std::process::ExitCode {
    use clap::Parser;
    #[derive(Parser)]
    #[command(
        name = "twinlet mock-control",
        about = "Stand-in control API answering from the contract examples"
    )]
    struct Args {
        /// Unix socket to listen on (default: the control socket of TWINLET_HOME / XDG_RUNTIME_DIR).
        #[arg(long)]
        socket: Option<PathBuf>,
        /// Also serve the control API over a WebSocket on this address (e.g. 127.0.0.1:0).
        #[arg(long)]
        ws: Option<String>,
    }
    let a = match Args::try_parse_from(args.iter().skip(1)) {
        Ok(a) => a,
        Err(e) => {
            let _ = e.print();
            return if e.use_stderr() {
                std::process::ExitCode::from(2)
            } else {
                std::process::ExitCode::SUCCESS
            };
        }
    };
    match run(a.socket, a.ws).await {
        Ok(()) => std::process::ExitCode::SUCCESS,
        Err(e) => {
            eprintln!("twinlet mock-control: {e}");
            std::process::ExitCode::FAILURE
        }
    }
}

async fn run(socket: Option<PathBuf>, ws: Option<String>) -> Result<(), String> {
    let socket = socket.unwrap_or_else(|| Paths::from_env().control_socket());
    if let Some(dir) = socket.parent() {
        std::fs::create_dir_all(dir).map_err(|e| format!("{}: {e}", dir.display()))?;
    }
    // A stale socket file from an earlier run would make bind fail; refuse to steal a live one.
    if socket.exists() {
        if tokio::net::UnixStream::connect(&socket).await.is_ok() {
            return Err(format!("{} is already in use", socket.display()));
        }
        let _ = std::fs::remove_file(&socket);
    }
    let unix = UnixListener::bind(&socket).map_err(|e| format!("{}: {e}", socket.display()))?;
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&socket, std::fs::Permissions::from_mode(0o600));
    }
    let mock = Arc::new(Mock::new());
    let mut ready = json!({"ready": true, "socket": socket.display().to_string(), "ws": null});
    let ws_task = match ws {
        Some(addr) => {
            let l = TcpListener::bind(&addr).await.map_err(|e| format!("{addr}: {e}"))?;
            let local = l.local_addr().map_err(|e| e.to_string())?;
            ready["ws"] = json!(format!("ws://{local}/rpc"));
            Some(tokio::spawn(serve_ws(l, mock.clone())))
        }
        None => None,
    };
    println!("{ready}");
    let unix_task = tokio::spawn(serve_unix(unix, mock));
    let mut term =
        tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate()).map_err(|e| e.to_string())?;
    tokio::select! {
        _ = tokio::signal::ctrl_c() => {}
        _ = term.recv() => {}
    }
    unix_task.abort();
    if let Some(t) = ws_task {
        t.abort();
    }
    let _ = std::fs::remove_file(&socket);
    Ok(())
}
