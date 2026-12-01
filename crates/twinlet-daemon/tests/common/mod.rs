// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT

//! Test helpers: a daemon in a temporary TWINLET_HOME (nothing on the desktop, no local-network
//! traffic), a control client, and a fake device speaking TLP over TCP.

#![allow(dead_code)]

use std::sync::Arc;
use std::time::Duration;

use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::net::{TcpSocket, TcpStream};
use tokio_tungstenite::tungstenite::Message as Ws;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use twinlet_daemon::{Daemon, DaemonOptions, ManualClock};
use twinlet_proto::rpc::ClientKind;
use twinlet_proto::{ControlClient, Env};

pub struct T {
    pub dir: tempfile::TempDir,
    pub daemon: Daemon,
    pub clock: Option<Arc<ManualClock>>,
}

impl T {
    pub fn env(&self) -> Env {
        Env::for_test(self.dir.path())
    }
    pub fn socket(&self) -> std::path::PathBuf {
        self.env().paths.control_socket()
    }
    pub async fn client(&self, kind: ClientKind) -> ControlClient {
        ControlClient::connect_socket(self.socket(), kind)
            .await
            .expect("connect")
    }
    pub async fn cli(&self) -> ControlClient {
        self.client(ClientKind::Cli).await
    }
    pub fn port(&self) -> u16 {
        self.daemon.tcp_port()
    }
    pub fn clock(&self) -> &ManualClock {
        self.clock.as_ref().expect("manual clock")
    }
}

/// Start a daemon. `config` is written to config.toml first; `f` adjusts the options.
pub async fn start(config: &str, f: impl FnOnce(&mut DaemonOptions)) -> T {
    start_clock(config, None, f).await
}

pub async fn start_clock(config: &str, clock_ms: Option<i64>, f: impl FnOnce(&mut DaemonOptions)) -> T {
    let dir = tempfile::tempdir().unwrap();
    let env = Env::for_test(dir.path());
    std::fs::create_dir_all(&env.paths.config_dir).unwrap();
    std::fs::write(env.paths.config_file(), config).unwrap();
    let mut opts = DaemonOptions {
        tcp_port: Some(0),
        // Never look at the user's real theme or programs.
        theme_file: Some(dir.path().join("no-theme/colors.toml")),
        exec_path: Some(dir.path().join("bin").display().to_string()),
        background: false,
        approval_wait: Duration::from_secs(2),
        ..Default::default()
    };
    let clock = clock_ms.map(|ms| Arc::new(ManualClock::new(ms)));
    if let Some(c) = &clock {
        opts.clock = c.clone();
    }
    f(&mut opts);
    let daemon = Daemon::start(env, opts).await.expect("daemon starts");
    T { dir, daemon, clock }
}

/// A device on the other end of a TCP connection.
pub struct Dev {
    r: BufReader<tokio::net::tcp::OwnedReadHalf>,
    w: tokio::net::tcp::OwnedWriteHalf,
}

impl Dev {
    pub async fn connect(port: u16) -> Dev {
        let s = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
        Dev::from(s)
    }
    /// Connect from 127.0.0.2 (stands in for a LAN peer).
    pub async fn connect_from(src: [u8; 4], port: u16) -> Dev {
        let sock = TcpSocket::new_v4().unwrap();
        sock.bind((std::net::Ipv4Addr::from(src), 0).into()).unwrap();
        let s = sock.connect(([127, 0, 0, 1], port).into()).await.unwrap();
        Dev::from(s)
    }
    fn from(s: TcpStream) -> Dev {
        let (r, w) = s.into_split();
        Dev {
            r: BufReader::new(r),
            w,
        }
    }
    pub async fn line(&mut self) -> Option<String> {
        let mut l = String::new();
        match tokio::time::timeout(Duration::from_secs(5), self.r.read_line(&mut l)).await {
            Ok(Ok(0)) | Err(_) | Ok(Err(_)) => None,
            Ok(Ok(_)) => Some(l.trim_end_matches('\n').to_string()),
        }
    }
    pub async fn json(&mut self) -> Value {
        let l = self.line().await.expect("a line from the host");
        serde_json::from_str(&l).unwrap()
    }
    pub async fn send(&mut self, v: &Value) {
        self.send_raw(&serde_json::to_string(v).unwrap()).await;
    }
    pub async fn send_raw(&mut self, s: &str) {
        self.w.write_all(format!("{s}\n").as_bytes()).await.unwrap();
    }
    /// Next line, or `None` if the host closed the connection.
    pub async fn closed_or_line(&mut self) -> Option<String> {
        self.line().await
    }
}

/// A trusted loopback device that answers the challenge with a minimal hello.
pub async fn online_device(port: u16, uid: &str, cmds: Value) -> Dev {
    let mut d = Dev::connect(port).await;
    let c = d.json().await;
    assert_eq!(c["t"], "challenge");
    d.send(&json!({"t":"hello","v":1,"uid":uid,"fw":{"name":"test","ver":"1"},
        "metrics":[{"k":"temp","u":"C","kind":"number"},{"k":"led","kind":"boolean"}],"cmds":cmds}))
        .await;
    let w = d.json().await;
    assert_eq!(w["t"], "welcome", "{w}");
    assert_eq!(w["state"], "approved", "{w}");
    d
}

/// Poll `f` until it returns true (at most 5 s).
pub async fn eventually<F: FnMut() -> bool>(mut f: F) {
    for _ in 0..200 {
        if f() {
            return;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    panic!("condition not reached in time");
}

/// Assert a result is schema-valid for its method.
pub fn valid(method: &str, v: &Value) {
    if let Err(e) = twinlet_proto::schema::validate_result(method, v) {
        panic!("{method}: {e}\n{v}");
    }
}

type WsStream = tokio_tungstenite::WebSocketStream<tokio::net::TcpStream>;

/// A studio session: WebSocket with the session token.
pub struct Studio {
    ws: WsStream,
    next: i64,
}

impl Studio {
    pub async fn connect(t: &T) -> Studio {
        let info = t.daemon.studio().unwrap();
        let req = format!("ws://127.0.0.1:{}/rpc?s={}", info.port, info.token)
            .into_client_request()
            .unwrap();
        let tcp = tokio::net::TcpStream::connect(("127.0.0.1", info.port)).await.unwrap();
        let (ws, _) = tokio_tungstenite::client_async(req, tcp).await.unwrap();
        let mut s = Studio { ws, next: 1 };
        let r = s
            .call(
                "hello",
                json!({"client": "studio", "version": "0", "contracts_version": 1}),
            )
            .await;
        assert_eq!(r["result"]["contracts_version"], 1, "{r}");
        s
    }

    pub async fn call(&mut self, method: &str, params: Value) -> Value {
        let id = self.next;
        self.next += 1;
        let msg = json!({"jsonrpc": "2.0", "id": id, "method": method, "params": params});
        self.ws.send(Ws::Text(msg.to_string().into())).await.unwrap();
        loop {
            let m = tokio::time::timeout(Duration::from_secs(10), self.ws.next())
                .await
                .expect("answer")
                .unwrap()
                .unwrap();
            if let Ws::Text(t) = m {
                let v: Value = serde_json::from_str(&t).unwrap();
                if v["id"] == id {
                    return v;
                }
            }
        }
    }
}
