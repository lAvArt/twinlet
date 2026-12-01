// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT

//! Real sockets and pseudo-terminals: the conformance suite against the mock host, the command line
//! of `run` and `host`, and serial mode over a socat pty pair. Real time (a few seconds in total).

use std::path::Path;
use std::sync::Arc;
use std::time::Duration;

use tokio::net::TcpListener;
use twinlet_sim::conformance::{self, Status};
use twinlet_sim::host::{self, HostOptions};
use twinlet_sim::script::Script;

const BASIC: &str = include_str!("basic.script");

async fn mock_host(o: HostOptions, script: Option<&str>, max: usize) -> (String, tokio::task::JoinHandle<bool>) {
    let l = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = l.local_addr().unwrap().to_string();
    let sc = script.map(|s| Arc::new(Script::parse("basic.script", s).unwrap()));
    let h = tokio::spawn(host::serve_tcp(l, o, sc, max, std::future::pending()));
    (addr, h)
}

fn args(words: &[&str]) -> Vec<String> {
    std::iter::once("twinlet")
        .chain(words.iter().copied())
        .map(String::from)
        .collect()
}

#[tokio::test(flavor = "multi_thread")]
async fn conformance_suite_passes_against_the_mock_host() {
    let (addr, _h) = mock_host(HostOptions::default(), None, 0).await;
    let o = conformance::Options {
        host: addr.clone(),
        key: None,
        uid: None,
        expect_auth: false,
        slow: false,
        socket: None,
        only: vec![],
    };
    let res = conformance::run(&o).await;
    let j = conformance::to_json(&res);
    let fails: Vec<_> = res.iter().filter(|r| r.status == Status::Fail).collect();
    assert!(fails.is_empty(), "{j:#}");
    assert_eq!(j["passed"], 8, "{j:#}");
    assert_eq!(j["skipped"], 4, "{j:#}");

    // Authentication cases against a host that enforces the key (the LAN table).
    let vector: serde_json::Value =
        serde_json::from_str(include_str!("../../../contracts/protocol/examples/auth-vector.json")).unwrap();
    let key = twinlet_proto::tlp::auth::decode_key(vector["key_base64url"].as_str().unwrap()).unwrap();
    let (addr, _h) = mock_host(
        HostOptions {
            key: Some(key),
            ..HostOptions::default()
        },
        None,
        0,
    )
    .await;
    let o = conformance::Options {
        host: addr,
        key: Some(key),
        uid: Some("esp32-a1b2c3".into()),
        expect_auth: true,
        slow: false,
        socket: None,
        only: vec!["auth-valid-mac".into(), "auth-wrong-mac".into()],
    };
    let res = conformance::run(&o).await;
    assert_eq!(res.len(), 2);
    assert!(
        res.iter().all(|r| r.status == Status::Ok),
        "{:#}",
        conformance::to_json(&res)
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn sim_run_cli_passes_the_basic_script_over_tcp() {
    let (addr, h) = mock_host(HostOptions::default(), Some(BASIC), 1).await;
    let code = twinlet_sim::main(args(&["sim", "run", "--preset", "climate", "--host", &addr, "--once"])).await;
    assert_eq!(format!("{code:?}"), format!("{:?}", std::process::ExitCode::SUCCESS));
    assert!(
        tokio::time::timeout(Duration::from_secs(10), h).await.unwrap().unwrap(),
        "host script passed"
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn sim_cli_rejects_bad_input() {
    let fail = format!("{:?}", std::process::ExitCode::FAILURE);
    let dir = tempfile::tempdir().unwrap();
    let bad = dir.path().join("bad.json");
    std::fs::write(
        &bad,
        r#"{"id":"x","name":"x","metrics":[{"key":"t","signal":{"kind":"sine"}}]}"#,
    )
    .unwrap();
    let code = twinlet_sim::main(args(&["sim", "run", bad.to_str().unwrap(), "--check"])).await;
    assert_eq!(format!("{code:?}"), fail);
    let code = twinlet_sim::main(args(&["sim", "run", "--preset", "nope", "--check"])).await;
    assert_eq!(format!("{code:?}"), fail);
    let good = dir.path().join("good.json");
    std::fs::write(&good, include_str!("../../../contracts/examples/sim-climate.json")).unwrap();
    let code = twinlet_sim::main(args(&["sim", "run", good.to_str().unwrap(), "--check"])).await;
    assert_eq!(format!("{code:?}"), format!("{:?}", std::process::ExitCode::SUCCESS));
    let code = twinlet_sim::main(args(&["sim", "conformance", "--case", "nope"])).await;
    assert_eq!(format!("{code:?}"), fail);
}

fn socat_pair(dir: &Path) -> Option<std::process::Child> {
    let a = dir.join("a");
    let b = dir.join("b");
    let child = std::process::Command::new("socat")
        .arg("-d")
        .arg(format!("pty,raw,echo=0,link={}", a.display()))
        .arg(format!("pty,raw,echo=0,link={}", b.display()))
        .stderr(std::process::Stdio::null())
        .spawn()
        .ok()?;
    for _ in 0..50 {
        if a.exists() && b.exists() {
            return Some(child);
        }
        std::thread::sleep(Duration::from_millis(20));
    }
    None
}

#[tokio::test(flavor = "multi_thread")]
async fn serial_mode_over_a_pty_pair() {
    let dir = tempfile::tempdir().unwrap();
    let Some(mut socat) = socat_pair(dir.path()) else {
        eprintln!("socat not available: skipping the pty test");
        return;
    };
    let script_path = dir.path().join("basic.script");
    std::fs::write(&script_path, BASIC).unwrap();
    let a = dir.path().join("a");
    let b = dir.path().join("b");
    let host = tokio::spawn(twinlet_sim::main(args(&[
        "sim",
        "host",
        "--serial",
        a.to_str().unwrap(),
        "--script",
        script_path.to_str().unwrap(),
        "--once",
        "--quiet",
    ])));
    let dev = tokio::spawn(twinlet_sim::main(args(&[
        "sim",
        "run",
        "--preset",
        "blink",
        "--serial",
        b.to_str().unwrap(),
        "--duration",
        "8",
    ])));
    let code = tokio::time::timeout(Duration::from_secs(15), host)
        .await
        .expect("host finished")
        .unwrap();
    let _ = socat.kill();
    let _ = socat.wait();
    dev.abort();
    assert_eq!(format!("{code:?}"), format!("{:?}", std::process::ExitCode::SUCCESS));
}
