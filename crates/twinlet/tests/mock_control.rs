// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT

//! WP1 acceptance for the shipped binary: `twinlet mock-control --socket <tmp> --ws 127.0.0.1:0`
//! answers hello, device.show and serial.ports exactly as the contract examples, over the Unix socket
//! and over the WebSocket. Also checks `--version` and the stubs' behaviour.

use std::io::{BufRead, BufReader};
use std::process::{Child, Command, Stdio};

use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt};

const BIN: &str = env!("CARGO_BIN_EXE_twinlet");

struct Running(Child);

impl Drop for Running {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

fn example(method: &str) -> (Value, Value) {
    let calls: Value = serde_json::from_str(twinlet_proto::contracts::CONTROL_CALLS_JSON).unwrap();
    let c = calls["calls"]
        .as_array()
        .unwrap()
        .iter()
        .find(|c| c["request"]["method"] == method)
        .unwrap()
        .clone();
    (c["request"].clone(), c["response"].clone())
}

fn start_mock(home: &std::path::Path) -> (Running, Value) {
    let sock = home.join("c.sock");
    let mut child = Command::new(BIN)
        .args([
            "mock-control",
            "--socket",
            sock.to_str().unwrap(),
            "--ws",
            "127.0.0.1:0",
        ])
        .env("TWINLET_HOME", home)
        .env("TWINLET_NO_NETWORK", "1")
        .stdout(Stdio::piped())
        .stderr(Stdio::inherit())
        .spawn()
        .unwrap();
    let mut line = String::new();
    BufReader::new(child.stdout.take().unwrap())
        .read_line(&mut line)
        .unwrap();
    let ready: Value = serde_json::from_str(&line).unwrap_or_else(|e| panic!("ready line {line:?}: {e}"));
    assert_eq!(ready["ready"], true);
    assert_eq!(ready["socket"], sock.to_str().unwrap());
    (Running(child), ready)
}

#[tokio::test]
async fn mock_control_over_unix_socket_and_websocket() {
    let dir = tempfile::tempdir().unwrap();
    let (_mock, ready) = start_mock(dir.path());
    let checks = ["hello", "device.show", "serial.ports"];

    // Unix socket, one JSON-RPC message per line.
    let stream = tokio::net::UnixStream::connect(ready["socket"].as_str().unwrap())
        .await
        .unwrap();
    let (read, mut write) = stream.into_split();
    let mut lines = tokio::io::BufReader::new(read).lines();
    for m in checks {
        let (req, resp) = example(m);
        write.write_all(format!("{req}\n").as_bytes()).await.unwrap();
        let got: Value = serde_json::from_str(&lines.next_line().await.unwrap().unwrap()).unwrap();
        assert_eq!(got, resp, "unix socket: {m}");
    }

    // WebSocket, one message per text frame.
    let url = ready["ws"].as_str().unwrap();
    assert!(url.starts_with("ws://127.0.0.1:") && url.ends_with("/rpc"));
    let (mut ws, _) = tokio_tungstenite::connect_async(url).await.unwrap();
    for m in checks {
        let (req, resp) = example(m);
        ws.send(tokio_tungstenite::tungstenite::Message::text(req.to_string()))
            .await
            .unwrap();
        let frame = ws.next().await.unwrap().unwrap();
        let got: Value = serde_json::from_str(frame.to_text().unwrap()).unwrap();
        assert_eq!(got, resp, "websocket: {m}");
    }

    // A method without an example still gets a schema-valid answer.
    write
        .write_all(
            format!(
                "{}\n",
                json!({"jsonrpc":"2.0","id":99,"method":"context.list","params":{}})
            )
            .as_bytes(),
        )
        .await
        .unwrap();
    let got: Value = serde_json::from_str(&lines.next_line().await.unwrap().unwrap()).unwrap();
    twinlet_proto::schema::validate_result("context.list", &got["result"]).unwrap();
}

#[test]
fn version_and_no_stubs_left() {
    let out = Command::new(BIN).arg("--version").output().unwrap();
    assert!(out.status.success());
    let text = String::from_utf8_lossy(&out.stdout);
    assert!(
        text.lines()
            .next()
            .unwrap()
            .starts_with(&format!("twinlet {}", twinlet_proto::VERSION)),
        "{text}"
    );
    // Every crate behind the dispatcher is real now (WP9): none answers "not implemented yet".
    for words in [
        &["daemon", "--help"][..],
        &["sim", "run", "/nonexistent.json"],
        &["serial", "call", "serial.write", "{}"],
        &["forge"],
        &["geo"],
    ] {
        let dir = tempfile::tempdir().unwrap();
        let out = Command::new(BIN)
            .args(words)
            .env("TWINLET_HOME", dir.path())
            .env("TWINLET_NO_NETWORK", "1")
            .output()
            .unwrap();
        let all = format!(
            "{}{}",
            String::from_utf8_lossy(&out.stdout),
            String::from_utf8_lossy(&out.stderr)
        );
        assert!(!all.contains("not implemented yet"), "{words:?}: {all}");
    }
}
