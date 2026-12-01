// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT

//! The command line against WP1's mock-control.

mod common;

use std::sync::Arc;

use common::{MockServer, ok};
use serde_json::{Value, json};
use twinlet_cli::cli::{self, Io, exit};
use twinlet_proto::contracts;
use twinlet_proto::rpc::ClientKind;

struct Run {
    code: i32,
    out: String,
    err: String,
}

async fn run_with(mock: &MockServer, words: &[&str], home: Option<&std::path::Path>) -> Run {
    let mut args = vec!["twinlet".to_string()];
    args.extend(words.iter().map(|s| s.to_string()));
    let (mut out, mut err) = (Vec::new(), Vec::new());
    let mut io = Io {
        out: &mut out,
        err: &mut err,
        tty: None,
        home: home.map(Into::into),
    };
    let code = cli::run(&args, mock.config(ClientKind::Cli), &mut io).await;
    Run {
        code,
        out: String::from_utf8(out).unwrap(),
        err: String::from_utf8(err).unwrap(),
    }
}

async fn run(mock: &MockServer, words: &[&str]) -> Run {
    run_with(mock, words, None).await
}

fn example_result(method: &str) -> Value {
    contracts::control_calls()["calls"]
        .as_array()
        .unwrap()
        .iter()
        .find(|c| c["request"]["method"] == method)
        .map(|c| c["response"]["result"].clone())
        .unwrap()
}

#[tokio::test]
async fn serial_ports_json_prints_the_example_result() {
    let mock = MockServer::start(None).await;
    let r = run(&mock, &["serial", "ports", "--json"]).await;
    assert_eq!(r.code, exit::OK, "{}", r.err);
    let printed: Value = serde_json::from_str(&r.out).unwrap();
    assert_eq!(printed, example_result("serial.ports"));
    assert_eq!(mock.calls(), vec![("serial.ports".to_string(), json!({}))]);
}

#[tokio::test]
async fn text_output_marks_device_text() {
    let mock = MockServer::start(None).await;
    let r = run(&mock, &["device", "show", "desk-sensor"]).await;
    assert_eq!(r.code, exit::OK);
    assert!(r.out.contains("name: [device text] Desk sensor"), "{}", r.out);
    let r = run(
        &mock,
        &["serial", "read", "/dev/ttyUSB0", "--since-seq", "41", "--wait-s", "2"],
    )
    .await;
    assert!(r.out.contains("[device text] temp=21.4 hum=40"), "{}", r.out);
    assert_eq!(
        mock.calls().last().unwrap().1,
        json!({"port": "/dev/ttyUSB0", "since_seq": 41, "wait_s": 2})
    );
}

#[tokio::test]
async fn errors_and_usage() {
    let mock = MockServer::start(None).await;
    let r = run(
        &mock,
        &[
            "command",
            "send",
            "garden-pi",
            "pump",
            "--args",
            r#"{"on":true}"#,
            "--approval",
            "ap_aaaaaaaaaaaa",
        ],
    )
    .await;
    assert_eq!(r.code, exit::FAILED);
    assert!(
        r.err
            .starts_with("Device is offline: \"Garden Pi\" was last seen 3 hours ago."),
        "{}",
        r.err
    );
    let r = run(
        &mock,
        &[
            "command",
            "send",
            "garden-pi",
            "pump",
            "--args",
            r#"{"on":true}"#,
            "--approval",
            "ap_aaaaaaaaaaaa",
            "--json",
        ],
    )
    .await;
    let v: Value = serde_json::from_str(&r.out).unwrap();
    assert_eq!(v["error"]["code"], "DEVICE_OFFLINE");

    mock.clear();
    let r = run(&mock, &["device", "show", "--nope", "x"]).await;
    assert_eq!(r.code, exit::USAGE);
    let r = run(&mock, &["device", "show", "Not A Slug"]).await;
    assert_eq!(r.code, exit::FAILED);
    assert!(r.err.starts_with("That request is not valid:"), "{}", r.err);
    let r = run(&mock, &["no-such", "thing"]).await;
    assert_eq!(r.code, exit::USAGE);
    assert!(mock.calls().is_empty(), "invalid input never reaches the daemon");

    let r = run(&mock, &["approval", "decide"]).await;
    assert_eq!(r.code, exit::USAGE);
    assert!(r.err.contains("decided by a person"));
    let r = run(&mock, &["wifi", "add", "home"]).await;
    assert_eq!(r.code, exit::USAGE, "no terminal: refused");
    assert!(r.err.contains("agents never handle"));
    assert!(mock.calls().is_empty());
}

#[tokio::test]
async fn approval_in_json_mode_and_waiting_on_the_desktop() {
    let mock = MockServer::start(None).await;
    let r = run(
        &mock,
        &[
            "command",
            "send",
            "desk-sensor",
            "led",
            "--args",
            r#"{"on":true}"#,
            "--json",
        ],
    )
    .await;
    assert_eq!(r.code, exit::APPROVAL);
    let v: Value = serde_json::from_str(&r.out).unwrap();
    assert_eq!(v["status"], "approval_required");

    // Text mode in desktop mode waits for the person, then shows the result of the confirming call.
    mock.clear();
    let r = run(
        &mock,
        &["command", "send", "desk-sensor", "led", "--args", r#"{"on":true}"#],
    )
    .await;
    assert_eq!(r.code, exit::OK, "{} {}", r.out, r.err);
    assert!(r.err.contains("Waiting for approval on the desktop"));
    assert!(r.out.contains("ok: true"), "{}", r.out);
    let calls = mock.calls();
    assert_eq!(calls.len(), 2);
    assert_eq!(calls[1].1["approval"], "ap_k3m9x2p7q1zt");

    // Agent mode without a terminal: nothing is confirmed on the person's behalf.
    let over: common::Override = Arc::new(|req, _| {
        (req.method == "sketch.remove").then(|| {
            vec![ok(req, json!({"status": "approval_required",
                "approval": {"id": "ap_aaaabbbbcccc", "mode": "agent", "summary": "Delete sketch blink", "effects": ["The files are deleted"], "expires_at": 1796140930000i64, "state": "pending"},
                "next": "Call sketch_remove again with approval."}))]
        })
    });
    let mock = MockServer::start(Some(over)).await;
    let r = run(&mock, &["sketch", "remove", "blink"]).await;
    assert_eq!(r.code, exit::APPROVAL);
    assert!(r.err.contains("--approval ap_aaaabbbbcccc"), "{}", r.err);
    assert_eq!(mock.calls().len(), 1);
}

#[tokio::test]
async fn version_and_doctor_end_with_the_brand_line() {
    let mock = MockServer::start(None).await;
    let r = run(&mock, &["--version"]).await;
    let lines: Vec<&str> = r.out.lines().collect();
    assert_eq!(lines[0], format!("twinlet {} (contracts 1)", twinlet_proto::VERSION));
    assert_eq!(
        *lines.last().unwrap(),
        "Powered by Twinise · https://twinise.com/?utm_source=twinlet&utm_medium=oss&utm_campaign=powered-by&utm_content=cli"
    );
    let r = run(&mock, &["doctor"]).await;
    assert!(r.out.starts_with("Twinlet doctor\n"), "{}", r.out);
    assert!(r.out.contains("ok   The Twinlet service is running"), "{}", r.out);
    assert!(
        r.out.contains("Omarchy"),
        "the desktop check names Omarchy or plain Linux: {}",
        r.out
    );
    assert!(r.out.trim_end().ends_with("utm_content=cli"));
    assert!(mock.calls().contains(&("system.doctor".to_string(), json!({}))));
    let r = run(&mock, &["doctor", "--json"]).await;
    let v: Value = serde_json::from_str(&r.out).unwrap();
    assert!(v["checks"].as_array().unwrap().iter().any(|c| c["id"] == "desktop"));
    assert!(!r.out.contains("Twinise"), "the JSON form carries no brand");

    // Without a daemon the doctor still answers and says what is wrong.
    let dir = tempfile::tempdir().unwrap();
    let (mut out, mut err) = (Vec::new(), Vec::new());
    let mut io = Io {
        out: &mut out,
        err: &mut err,
        tty: None,
        home: None,
    };
    let cfg = twinlet_cli::conn::ConnectConfig::socket(dir.path().join("none.sock"), ClientKind::Cli);
    let code = cli::run(&["twinlet".into(), "doctor".into()], cfg, &mut io).await;
    let out = String::from_utf8(out).unwrap();
    assert_eq!(code, exit::FAILED);
    assert!(out.contains("FAIL The Twinlet service is not running"), "{out}");
}

#[tokio::test]
async fn studio_open_and_print_url() {
    let mock = MockServer::start(None).await;
    let r = run(&mock, &["studio", "--view", "serial"]).await;
    assert_eq!(r.code, exit::OK, "{}", r.err);
    assert_eq!(
        mock.calls(),
        vec![("studio.open".to_string(), json!({"view": "serial"}))]
    );
    // The studio's address, from the session file the daemon writes, for any browser (CR1).
    let session = twinlet_proto::Env::for_test(mock.dir.path()).paths.studio_session();
    std::fs::create_dir_all(session.parent().unwrap()).unwrap();
    std::fs::write(&session, r#"{"port": 41234, "token": "abc"}"#).unwrap();
    let r = run(&mock, &["studio", "--print-url"]).await;
    assert_eq!(r.out.trim(), "http://127.0.0.1:41234/?s=abc");
}

#[tokio::test]
async fn skill_install_writes_once() {
    let mock = MockServer::start(None).await;
    let home = tempfile::tempdir().unwrap();
    let r = run_with(&mock, &["skill", "install"], Some(home.path())).await;
    assert_eq!(r.code, exit::OK, "{}", r.err);
    let file = home.path().join(".claude/skills/twinlet/SKILL.md");
    assert_eq!(std::fs::read_to_string(&file).unwrap(), cli::SKILL_MD);
    assert!(cli::SKILL_MD.contains("name: twinlet") && cli::SKILL_MD.contains("twinlet://guide"));
    let r = run_with(&mock, &["skill", "install"], Some(home.path())).await;
    assert!(r.out.contains("already installed"));
    std::fs::write(&file, "changed").unwrap();
    let r = run_with(&mock, &["skill", "install"], Some(home.path())).await;
    assert_eq!(
        r.code,
        exit::FAILED,
        "a changed file is not overwritten without --force"
    );
    let r = run_with(&mock, &["skill", "install", "--force"], Some(home.path())).await;
    assert_eq!(r.code, exit::OK);
    assert!(mock.calls().is_empty());
}

#[tokio::test]
async fn events_subscribe_streams_notifications() {
    let mock = MockServer::start(None).await;
    let r = run(
        &mock,
        &["events", "subscribe", "--topics", "serial", "--count", "2", "--json"],
    )
    .await;
    assert_eq!(r.code, exit::OK, "{}", r.err);
    let methods: Vec<String> = r
        .out
        .lines()
        .map(|l| {
            serde_json::from_str::<Value>(l).unwrap()["method"]
                .as_str()
                .unwrap()
                .to_string()
        })
        .collect();
    assert_eq!(methods, ["serial.line", "serial.ports_changed"]);
}

#[tokio::test]
async fn help_is_generated_from_the_contracts() {
    let mock = MockServer::start(None).await;
    let r = run(&mock, &["--help"]).await;
    for noun in ["device", "serial", "sketch", "map", "context", "rule", "workspace"] {
        assert!(r.out.contains(&format!("  {noun} ")), "{noun} listed");
    }
    let r = run(&mock, &["serial", "--help"]).await;
    assert!(r.out.contains("request-access"));
    let r = run(&mock, &["serial", "read", "--help"]).await;
    assert!(
        r.out.contains("--since-seq") && r.out.contains("MCP tool: serial_read"),
        "{}",
        r.out
    );
    let r = run(&mock, &["mcp", "--help"]).await;
    assert!(r.out.contains("claude mcp add twinlet -- twinlet mcp"));
    let r = run(&mock, &["guide", "real-hardware"]).await;
    assert!(r.out.contains("Recipe: a board on USB"));
    assert!(mock.calls().is_empty());
}
