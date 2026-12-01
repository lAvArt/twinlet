// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT

//! WP3 acceptance for the toolchain side, with a fake arduino-cli (selected through `config.toml`, the same
//! lookup the runtime uses) and the serial broker on a fake sysfs tree with a pseudo-terminal. Nothing touches a
//! real port, and nothing reaches the internet (downloads go to a local server).

#[path = "../../twinlet-serial/tests/common/mod.rs"]
mod common;

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use common::*;
use serde_json::{Value, json};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::sync::broadcast;
use twinlet_forge::fetch;
use twinlet_proto::api::Notification;
use twinlet_proto::{ApiError, CallCtx, CancellationToken, Env, ErrorCode, JobSink, NullLinkHub, PortLease, Service};
use twinlet_serial::SerialService;

const T: Duration = Duration::from_secs(10);

struct Rig {
    _home: tempfile::TempDir,
    tools: tempfile::TempDir,
    env: Arc<Env>,
    forge: twinlet_forge::ForgeService,
    serial: Arc<SerialService>,
    jobs: broadcast::Sender<Notification>,
    _sys: Option<FakeSys>,
}

fn write_fake_cli(dir: &Path) -> PathBuf {
    use std::os::unix::fs::PermissionsExt;
    let p = dir.join("arduino-cli");
    std::fs::write(&p, include_str!("fixtures/fake-arduino-cli.sh")).unwrap();
    std::fs::set_permissions(&p, std::fs::Permissions::from_mode(0o755)).unwrap();
    p
}

fn rig_with(sys: Option<FakeSys>, network: bool) -> Rig {
    let home = tempfile::tempdir().unwrap();
    let tools = tempfile::tempdir().unwrap();
    let cli = write_fake_cli(tools.path());
    let mut env = Env::for_test(home.path());
    env.network = network;
    env.paths.ensure_dirs().unwrap();
    std::fs::write(
        env.paths.config_file(),
        format!("[toolchain]\narduino_cli = \"{}\"\n", cli.display()),
    )
    .unwrap();
    let env = Arc::new(env);
    let serial = match &sys {
        Some(s) => SerialService::with_options(env.clone(), options(s, Arc::new(RecordingRunner::default()))),
        None => {
            let empty = FakeSys::new();
            let s = SerialService::with_options(env.clone(), options(&empty, Arc::new(RecordingRunner::default())));
            std::mem::forget(empty);
            s
        }
    };
    let ports: Arc<dyn PortLease> = serial.clone();
    let forge = twinlet_forge::service(env.clone(), ports);
    let (jobs, _) = broadcast::channel(4096);
    Rig {
        _home: home,
        tools,
        env,
        forge,
        serial,
        jobs,
        _sys: sys,
    }
}

fn rig() -> Rig {
    rig_with(None, false)
}

impl Rig {
    fn ctx(&self) -> CallCtx {
        CallCtx {
            env: self.env.clone(),
            jobs: JobSink::new(self.jobs.clone()),
            cancel: CancellationToken::new(),
            link: Arc::new(NullLinkHub),
        }
    }

    async fn call(&self, method: &str, params: Value) -> Result<Value, ApiError> {
        let r = self.forge.call(method, params, &self.ctx()).await;
        if let Ok(v) = &r {
            twinlet_proto::schema::validate_result(method, v).unwrap_or_else(|e| panic!("{method}: {e}\n{v:#}"));
        }
        r
    }

    fn calls(&self) -> String {
        std::fs::read_to_string(self.tools.path().join("calls.log")).unwrap_or_default()
    }

    fn tool_file(&self, name: &str) -> PathBuf {
        self.tools.path().join(name)
    }
}

// ---- templates and sketches -------------------------------------------------------------------------------

#[tokio::test]
async fn templates_and_sketch_lifecycle_with_if_sha256() {
    let r = rig();
    let t = r.call("template.list", json!({})).await.unwrap();
    assert!(
        t["templates"]
            .as_array()
            .unwrap()
            .iter()
            .any(|t| t["id"] == "blink-report")
    );
    let t = r
        .call(
            "template.list",
            json!({"board": "esp32:esp32:esp32s3", "kind": "arduino"}),
        )
        .await
        .unwrap();
    assert!(!t["templates"].as_array().unwrap().is_empty());

    let s = r.call("sketch.create", json!({"id": "blink"})).await.unwrap();
    assert_eq!(s["sketch"]["kind"], "arduino");
    assert_eq!(s["sketch"]["template"], "blink-report");
    assert!(
        s["sketch"]["files"]
            .as_array()
            .unwrap()
            .iter()
            .any(|f| f["path"] == "blink.ino")
    );
    assert_eq!(
        r.call("sketch.create", json!({"id": "blink"})).await.unwrap_err().code,
        ErrorCode::AlreadyExists
    );
    assert_eq!(
        r.call("sketch.create", json!({"id": "x", "template": "nope"}))
            .await
            .unwrap_err()
            .code,
        ErrorCode::NotFound
    );

    let read = r.call("sketch.read", json!({"sketch_id": "blink"})).await.unwrap();
    assert_eq!(read["path"], "blink.ino");
    let sha = read["sha256"].as_str().unwrap().to_string();
    let w = r
        .call(
            "sketch.write",
            json!({"sketch_id": "blink", "content": "void setup(){}\nvoid loop(){}\n", "if_sha256": sha}),
        )
        .await
        .unwrap();
    assert_eq!(w["bytes"], 29);
    // The user edited it in the meantime: the stale hash protects that edit.
    let e = r
        .call(
            "sketch.write",
            json!({"sketch_id": "blink", "content": "lost", "if_sha256": sha}),
        )
        .await
        .unwrap_err();
    assert_eq!(e.code, ErrorCode::InvalidParams);
    assert_eq!(e.details["current_sha256"], w["sha256"]);
    let now = r.call("sketch.read", json!({"sketch_id": "blink"})).await.unwrap();
    assert_eq!(now["content"], "void setup(){}\nvoid loop(){}\n");
    // Generated and metadata files are never written by callers.
    let e = r
        .call(
            "sketch.write",
            json!({"sketch_id": "blink", "path": "twinlet_config.h", "content": "x"}),
        )
        .await
        .unwrap_err();
    assert_eq!(e.code, ErrorCode::InvalidParams);
    assert_eq!(
        r.call(
            "sketch.write",
            json!({"sketch_id": "blink", "path": "../x", "content": "x"})
        )
        .await
        .unwrap_err()
        .code,
        ErrorCode::InvalidParams
    );
    r.call(
        "sketch.write",
        json!({"sketch_id": "blink", "path": "helpers.h", "content": "#pragma once\n"}),
    )
    .await
    .unwrap();
    let l = r.call("sketch.list", json!({})).await.unwrap();
    assert_eq!(l["sketches"][0]["files"].as_array().unwrap().len(), 2);
    r.call("sketch.remove", json!({"sketch_id": "blink"})).await.unwrap();
    assert_eq!(
        r.call("sketch.read", json!({"sketch_id": "blink"}))
            .await
            .unwrap_err()
            .code,
        ErrorCode::NotFound
    );
}

// ---- compile ---------------------------------------------------------------------------------------------

#[tokio::test]
async fn compile_arguments_isolation_json_parsing_and_generated_header() {
    let r = rig();
    r.call("sketch.create", json!({"id": "blink"})).await.unwrap();
    let c = r
        .call(
            "sketch.compile",
            json!({"sketch_id": "blink", "board": "esp32:esp32:esp32s3"}),
        )
        .await
        .unwrap();
    assert_eq!(c["ok"], true);
    assert_eq!(c["size_bytes"], 269004);
    assert_eq!(c["max_bytes"], 1310720);
    assert_eq!(c["diagnostics"], json!([]));
    let build = c["build"].as_str().unwrap();
    assert_eq!(build.len(), 12);
    let log = r.calls();
    let compile_line = log.lines().find(|l| l.starts_with("ARGS [compile]")).unwrap();
    assert!(
        compile_line.contains("[--fqbn] [esp32:esp32:esp32s3]"),
        "{compile_line}"
    );
    assert!(compile_line.contains("[--json]"));
    let build_dir = r.env.paths.build_dir("blink");
    assert!(compile_line.contains(&format!("[--build-path] [{}]", build_dir.join("out").display())));
    assert!(compile_line.ends_with(&format!("[{}]", build_dir.join("src/blink").display())));
    // Isolation: Twinlet's own sketchbook, no update check; only the allowed subcommands ever run.
    assert!(log.contains(&format!(
        "ARDUINO_DIRECTORIES_USER={}",
        r.env.paths.data_dir.join("arduino/user").display()
    )));
    assert!(log.contains("ARDUINO_UPDATER_ENABLE_NOTIFICATION=false"));
    for l in log.lines().filter(|l| l.starts_with("ARGS")) {
        let sub = l.split(' ').nth(1).unwrap();
        assert!(
            ["[version]", "[core]", "[board]", "[lib]", "[compile]", "[upload]"].contains(&sub),
            "{l}"
        );
        assert!(!l.contains("config") && !l.contains("login"), "{l}");
    }
    // The generated header: exactly the contract defines, USB-only values, 0600, gone after the build.
    let h = std::fs::read_to_string(r.tool_file("last-header.h")).unwrap();
    assert!(h.contains("#define TWINLET_WIFI_SSID \"\""));
    assert!(h.contains("#define TWINLET_KEY_B64 \"\""));
    assert!(h.contains(&format!("#define TWINLET_FW_BUILD \"{build}\"")));
    assert!(h.contains("#define TWINLET_FW_NAME \"blink\""));
    assert_eq!(
        std::fs::read_to_string(r.tool_file("last-header.mode")).unwrap().trim(),
        "600"
    );
    assert!(!build_dir.join("src/blink/twinlet_config.h").exists());
    assert!(!r.env.paths.sketch_dir("blink").join("twinlet_config.h").exists());
    let s = r.call("sketch.list", json!({})).await.unwrap();
    assert_eq!(s["sketches"][0]["last_build"]["build"], build);
}

#[tokio::test]
async fn compile_errors_come_back_as_explained_diagnostics() {
    let r = rig();
    r.call("sketch.create", json!({"id": "broken", "template": "blank"}))
        .await
        .unwrap();
    r.call("sketch.write", json!({"sketch_id": "broken", "content": "// ERROR_ME\nvoid setup() {\n  Serial.begin(115200)\n  undeclared_thing = 3;\n}\n"})).await.unwrap();
    let c = r
        .call(
            "sketch.compile",
            json!({"sketch_id": "broken", "board": "esp32:esp32:esp32"}),
        )
        .await
        .unwrap();
    assert_eq!(c["ok"], false);
    let d = c["diagnostics"].as_array().unwrap();
    assert_eq!(d.len(), 2);
    assert_eq!(d[0]["file"], "broken.ino");
    assert_eq!(d[0]["line"], 3);
    assert_eq!(d[0]["column"], 23);
    assert!(d[0]["explain"].as_str().unwrap().contains("`;` is missing"));
    assert!(d[1]["explain"].as_str().unwrap().contains("`undeclared_thing`"));
}

#[tokio::test]
async fn no_exact_board_is_board_ambiguous_and_missing_core_is_core_missing() {
    let r = rig();
    r.call("sketch.create", json!({"id": "blink"})).await.unwrap();
    let e = r
        .call("sketch.compile", json!({"sketch_id": "blink"}))
        .await
        .unwrap_err();
    assert_eq!(e.code, ErrorCode::BoardAmbiguous);
    let e = r
        .call(
            "sketch.compile",
            json!({"sketch_id": "blink", "board": "esp32:esp32:esp32_family"}),
        )
        .await
        .unwrap_err();
    assert_eq!(e.code, ErrorCode::BoardAmbiguous);
    let c: Vec<&str> = e.details["candidates"]
        .as_array()
        .unwrap()
        .iter()
        .map(|v| v.as_str().unwrap())
        .collect();
    assert!(c.contains(&"esp32:esp32:esp32s3") && c.contains(&"esp32:esp32:esp32c6"));
    assert!(e.message().contains("esp32:esp32:esp32s3, esp32:esp32:esp32c3"));
    assert!(
        !r.calls().contains("[compile]"),
        "nothing is built for a guessed target"
    );
    let e = r
        .call(
            "sketch.compile",
            json!({"sketch_id": "blink", "board": "arduino:avr:uno"}),
        )
        .await
        .unwrap_err();
    assert_eq!(e.code, ErrorCode::CoreMissing);
    assert_eq!(e.details["platform"], "arduino:avr");
    assert_eq!(e.details["size_mb"], 150);
}

// ---- flash -----------------------------------------------------------------------------------------------

fn flash_rig() -> (Rig, Board, String) {
    let sys = FakeSys::new();
    let board = Board::new();
    let by_id = "usb-Espressif_USB_JTAG_serial_debug_unit_AA:BB:CC:DD:EE:FF-if00";
    let port = sys.add(
        &PortSpec {
            by_id: Some(by_id),
            ..esp_spec("ttyACM0", "AA:BB:CC:DD:EE:FF", "3-1")
        },
        &board.slave_path,
    );
    (rig_with(Some(sys), false), board, port)
}

const TOKEN: &str = "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8";
const WIFI_PASS: &str = "correct-horse-battery";

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn flash_takes_and_returns_the_lease_reports_online_and_never_shows_secrets() {
    let (r, board, port) = flash_rig();
    let mut jobs = r.jobs.subscribe();
    r.serial
        .call("serial.open", json!({"port": port, "adopt": false}), &r.ctx())
        .await
        .unwrap();
    board.print("old firmware says hi\n");
    r.call("sketch.create", json!({"id": "blink"})).await.unwrap();
    let r = Arc::new(r);
    let r2 = r.clone();
    let port2 = port.clone();
    let flash = tokio::spawn(async move {
        r2.call("sketch.flash", json!({
            "sketch_id": "blink",
            "target": {"via": "serial", "port": port2, "board": "esp32:esp32:esp32s3"},
            "provision": {"device_id": "desk-sensor", "port": 4810, "token": TOKEN, "wifi_ssid": "home", "wifi_pass": WIFI_PASS},
            "wait_online_s": 8
        }))
        .await
    });
    // The port is handed back after the upload; the new firmware then says hello with its build.
    let svc = r.serial.clone();
    let p = port.clone();
    let reopened = until(T, || {
        svc.entry(&p)
            .is_some_and(|e| e.lock().ring.iter().any(|l| l.text == "reopened"))
    })
    .await;
    if !reopened {
        let texts: Vec<String> = svc
            .entry(&p)
            .unwrap()
            .lock()
            .ring
            .iter()
            .map(|l| l.text.clone())
            .collect();
        panic!(
            "not reopened: ring {texts:?}\ncalls {}\nflash {:?}",
            r.calls(),
            tokio::time::timeout(Duration::from_secs(3), flash).await
        );
    }
    let h = std::fs::read_to_string(r.tool_file("last-header.h")).unwrap();
    let build = h
        .lines()
        .find_map(|l| l.strip_prefix("#define TWINLET_FW_BUILD "))
        .unwrap()
        .trim_matches('"')
        .to_string();
    assert!(
        h.contains(&format!("#define TWINLET_KEY_B64 \"{TOKEN}\"")),
        "the build got the provision"
    );
    board.print(&format!("{{\"t\":\"hello\",\"v\":1,\"uid\":\"esp32-a1\",\"fw\":{{\"name\":\"blink\",\"ver\":\"0.1.0\",\"build\":\"{build}\"}}}}\n"));
    let done = flash.await.unwrap().unwrap();
    assert_eq!(done["ok"], true);
    assert_eq!(done["via"], "serial");
    assert_eq!(done["build"], build);
    assert_eq!(done["online"], true);
    // The uploader got the stable by-id path and found the port free.
    let log = r.calls();
    let up = log.lines().find(|l| l.starts_with("ARGS [upload]")).unwrap();
    assert!(up.contains("[--port] ["), "{up}");
    assert!(up.contains("serial/by-id/usb-Espressif"), "{up}");
    assert!(log.contains("port-was-free"));
    let texts: Vec<String> = r
        .serial
        .entry(&port)
        .unwrap()
        .lock()
        .ring
        .iter()
        .map(|l| l.text.clone())
        .collect();
    let rel = texts.iter().position(|t| t == "released for upload").unwrap();
    let reo = texts.iter().position(|t| t == "reopened").unwrap();
    assert!(texts.iter().position(|t| t == "old firmware says hi").unwrap() < rel && rel < reo);
    // Secrets: not in the result, not in any progress line, not in errors.
    let key = twinlet_proto::tlp::auth::decode_key(TOKEN).unwrap();
    let ota = twinlet_proto::tlp::auth::ota_password(&key);
    let mut everything = done.to_string();
    while let Ok(n) = jobs.try_recv() {
        everything.push_str(&serde_json::to_string(&n).unwrap());
    }
    assert!(
        everything.contains("[hidden]"),
        "the noisy fake printed the header; it must have been scrubbed"
    );
    for secret in [TOKEN, WIFI_PASS, ota.as_str()] {
        assert!(!everything.contains(secret), "secret leaked: {secret}");
    }
    assert!(!r.env.paths.sketch_dir("blink").join("twinlet_config.h").exists());
    assert!(
        !r.env
            .paths
            .build_dir("blink")
            .join("src/blink/twinlet_config.h")
            .exists()
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn failed_upload_is_explained_and_the_port_still_comes_back() {
    let (r, _board, port) = flash_rig();
    r.serial
        .call("serial.open", json!({"port": port, "adopt": false}), &r.ctx())
        .await
        .unwrap();
    r.call("sketch.create", json!({"id": "blink"})).await.unwrap();
    std::fs::write(
        r.tool_file("upload-fail"),
        format!("A fatal error occurred: Failed to connect to ESP32: No serial data received.\nkey was {TOKEN}\n"),
    )
    .unwrap();
    let e = r
        .call(
            "sketch.flash",
            json!({"sketch_id": "blink", "target": {"via": "serial", "port": port, "board": "esp32:esp32:esp32s3"},
            "provision": {"device_id": "d", "port": 4810, "token": TOKEN}}),
        )
        .await
        .unwrap_err();
    assert_eq!(e.code, ErrorCode::FlashFailed);
    assert!(e.message().contains("BOOT button"));
    assert!(!e.to_object().to_string().contains(TOKEN));
    let svc = r.serial.clone();
    assert!(
        until(T, || svc.entry(&port).is_some_and(|e| e
            .lock()
            .ring
            .iter()
            .any(|l| l.text == "reopened")))
        .await
    );
    // Without a target (a direct caller that skipped the daemon) nothing happens.
    let e = r.call("sketch.flash", json!({"sketch_id": "blink"})).await.unwrap_err();
    assert_eq!(e.code, ErrorCode::InvalidParams);
}

// ---- boards ----------------------------------------------------------------------------------------------

#[tokio::test]
async fn board_list_and_identify_merge_arduino_cli_without_guessing() {
    let sys = FakeSys::new();
    let node = sys.file_node("e", 0o666);
    let port = sys.add(&esp_spec("ttyACM0", "AA:BB:CC:DD:EE:FF", "3-1"), &node);
    let r = rig_with(Some(sys), false);
    let list = include_str!("../../twinlet-serial/tests/fixtures/arduino-board-list-303a1001.json")
        .replace("/dev/ttyACM0", &port);
    std::fs::write(r.tool_file("board-list.json"), list).unwrap();
    let b = r.call("board.list", json!({})).await.unwrap();
    let c = &b["connected"][0];
    assert_eq!(c["port"], json!(port));
    assert_eq!(c["fqbn"], Value::Null, "several boards fit: no single fqbn");
    assert_eq!(c["protocol"], "serial");
    assert_eq!(c["core_installed"], true);
    let cands = c["candidates"].as_array().unwrap();
    assert!(cands.len() > 1);
    assert_eq!(cands.last().unwrap()["fqbn"], "esp32:esp32:ozobot_drvkit");
    assert_eq!(b["platforms"][0]["id"], "esp32:esp32");
    let id = r.call("board.identify", json!({"port": port})).await.unwrap();
    assert_eq!(id["fqbn"], Value::Null);
    assert!(
        id["evidence"]
            .as_array()
            .unwrap()
            .iter()
            .any(|e| e.as_str().unwrap().contains("arduino-cli matched"))
    );
}

#[tokio::test]
async fn toolchain_status_and_install_core_with_progress() {
    let r = rig();
    let s = r.call("toolchain.status", json!({})).await.unwrap();
    assert_eq!(s["arduino_cli"]["version"], "1.6.0");
    assert_eq!(s["platforms"], json!([{"id": "esp32:esp32", "version": "3.3.12"}]));
    // Network off: refused before anything runs.
    let e = r
        .call("toolchain.install_core", json!({"platform": "esp8266:esp8266"}))
        .await
        .unwrap_err();
    assert_eq!(e.code, ErrorCode::NetworkDisabled);
    let r = rig_with(None, true);
    let mut jobs = r.jobs.subscribe();
    let d = r
        .call("toolchain.install_core", json!({"platform": "esp8266:esp8266"}))
        .await
        .unwrap();
    assert_eq!(d["platform"], "esp8266:esp8266");
    assert!(d["job_id"].as_str().unwrap().starts_with("job_"));
    let log = r.calls();
    let install = log.lines().find(|l| l.contains("[install]")).unwrap();
    assert!(
        install.contains("[--additional-urls] [https://arduino.esp8266.com/stable/package_esp8266com_index.json]"),
        "{install}"
    );
    let mut pcts = Vec::new();
    let mut done = None;
    while let Ok(Notification::JobProgress(p)) = jobs.try_recv() {
        if let Some(x) = p.percent {
            pcts.push(x);
        }
        if p.done {
            done = p.ok;
        }
    }
    assert!(pcts.contains(&50.0) && pcts.contains(&100.0), "{pcts:?}");
    assert_eq!(done, Some(true));
}

// ---- downloads (local server only) -----------------------------------------------------------------------

async fn serve(files: HashMap<String, Vec<u8>>) -> String {
    let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = l.local_addr().unwrap();
    let files = Arc::new(Mutex::new(files));
    tokio::spawn(async move {
        loop {
            let Ok((mut s, _)) = l.accept().await else { break };
            let files = files.clone();
            tokio::spawn(async move {
                let mut buf = vec![0u8; 4096];
                let n = s.read(&mut buf).await.unwrap_or(0);
                let req = String::from_utf8_lossy(&buf[..n]).to_string();
                let path = req.split_whitespace().nth(1).unwrap_or("/").to_string();
                let body = files.lock().unwrap().get(&path).cloned();
                let resp = match body {
                    Some(b) => {
                        let mut r = format!(
                            "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                            b.len()
                        )
                        .into_bytes();
                        r.extend_from_slice(&b);
                        r
                    }
                    None => b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".to_vec(),
                };
                let _ = s.write_all(&resp).await;
            });
        }
    });
    format!("http://{addr}")
}

fn tarball_with_fake_cli() -> Vec<u8> {
    let d = tempfile::tempdir().unwrap();
    write_fake_cli(d.path());
    let out = d.path().join("a.tar.gz");
    let st = std::process::Command::new("tar")
        .arg("-czf")
        .arg(&out)
        .arg("-C")
        .arg(d.path())
        .arg("arduino-cli")
        .status()
        .unwrap();
    assert!(st.success());
    std::fs::read(out).unwrap()
}

#[tokio::test]
async fn pinned_arduino_cli_fetch_rejects_a_wrong_checksum_and_installs_a_right_one() {
    let tar = tarball_with_fake_cli();
    let base = serve(HashMap::from([("/arduino-cli.tar.gz".to_string(), tar.clone())])).await;
    let home = tempfile::tempdir().unwrap();
    let mut env = Env::for_test(home.path());
    env.network = true;
    let bad = fetch::Pinned {
        version: "1.6.0".into(),
        url: format!("{base}/arduino-cli.tar.gz"),
        sha256: "1".repeat(64),
        bytes: Some(tar.len() as u64),
    };
    let e = fetch::install_pinned(&env, &bad, None).await.unwrap_err();
    assert!(
        e.message().contains("does not match its pinned SHA-256"),
        "{}",
        e.message()
    );
    assert!(
        !env.paths.arduino_cli_dir("1.6.0").exists(),
        "nothing unpacked after a bad checksum"
    );
    let wrong_size = fetch::Pinned {
        bytes: Some(1),
        sha256: twinlet_serial::catalog::sha256_hex(&tar),
        ..bad.clone()
    };
    assert!(fetch::install_pinned(&env, &wrong_size, None).await.is_err());
    let good = fetch::Pinned {
        bytes: Some(tar.len() as u64),
        sha256: twinlet_serial::catalog::sha256_hex(&tar),
        ..bad
    };
    let bin = fetch::install_pinned(&env, &good, None).await.unwrap();
    assert_eq!(bin, env.paths.arduino_cli_dir("1.6.0").join("arduino-cli"));
    let out = std::process::Command::new(&bin)
        .args(["version", "--json"])
        .output()
        .unwrap();
    assert!(String::from_utf8_lossy(&out.stdout).contains("1.6.0"));
    // The lock format WP7 writes, and its placeholders.
    let lock = json!({"version": "0.1.0", "artifacts": {}, "arduino_cli": {"version": "1.6.0", "artifacts": {
        fetch::arch(): {"url": "https://downloads.arduino.cc/arduino-cli/x.tar.gz", "sha256": "ab".repeat(32), "bytes": 5}}}});
    assert_eq!(
        fetch::pinned_arduino_cli(&lock.to_string()).unwrap().sha256,
        "ab".repeat(32)
    );
    let placeholder = lock.to_string().replace(&"ab".repeat(32), &"0".repeat(64));
    assert!(fetch::pinned_arduino_cli(&placeholder).is_err());
    // Network off: refused.
    let mut off = Env::for_test(home.path());
    off.network = false;
    assert_eq!(
        fetch::get(&off, &format!("{base}/x"), 10, None).await.unwrap_err().code,
        ErrorCode::NetworkDisabled
    );
}

#[tokio::test]
async fn catalogue_update_is_checksum_verified_and_only_moves_forward() {
    let current = twinlet_serial::Catalog::embedded();
    let mut newer: Value = serde_json::from_str(twinlet_serial::catalog::EMBEDDED).unwrap();
    newer["revision"] = json!(current.revision + 1);
    newer["boards"]
        .as_array_mut()
        .unwrap()
        .push(json!({"fqbn": "vendor:arch:new_board", "name": "New Board", "chip": "esp32s3", "usb": ["1234:5678"]}));
    let text = serde_json::to_string_pretty(&newer).unwrap();
    let sum = format!(
        "{}  boards.json\n",
        twinlet_serial::catalog::sha256_hex(text.as_bytes())
    );
    let base = serve(HashMap::from([
        ("/boards.json".to_string(), text.clone().into_bytes()),
        ("/boards.json.sha256".to_string(), sum.into_bytes()),
        ("/bad/boards.json".to_string(), text.clone().into_bytes()),
        (
            "/bad/boards.json.sha256".to_string(),
            format!("{}  boards.json\n", "e".repeat(64)).into_bytes(),
        ),
        (
            "/old/boards.json".to_string(),
            twinlet_serial::catalog::EMBEDDED.as_bytes().to_vec(),
        ),
        (
            "/old/boards.json.sha256".to_string(),
            twinlet_serial::catalog::EMBEDDED_SHA256_FILE.as_bytes().to_vec(),
        ),
    ]))
    .await;
    let home = tempfile::tempdir().unwrap();
    let mut env = Env::for_test(home.path());
    env.network = true;
    let e = fetch::catalog_update(&env, Some(&format!("{base}/bad/boards.json")), None)
        .await
        .unwrap_err();
    assert!(e.message().contains("does not match its checksum"));
    assert!(!twinlet_serial::catalog::downloaded_path(&env.paths).exists());
    let same = fetch::catalog_update(&env, Some(&format!("{base}/old/boards.json")), None)
        .await
        .unwrap();
    assert!(!same.updated);
    let up = fetch::catalog_update(&env, Some(&format!("{base}/boards.json")), None)
        .await
        .unwrap();
    assert!(up.updated, "{up:?}");
    assert_eq!(up.revision_fetched, current.revision + 1);
    let (cat, info) = twinlet_serial::Catalog::load(&env.paths);
    assert_eq!(info.source, "downloaded");
    assert!(cat.board("vendor:arch:new_board").is_some());
    let (_, c) = cat.candidates_for_usb("1234", "5678");
    assert_eq!(c[0].fqbn, "vendor:arch:new_board");
    // A pinned digest that does not match is refused too.
    let e = fetch::catalog_update(&env, Some(&format!("{base}/boards.json")), Some(&"a".repeat(64)))
        .await
        .unwrap_err();
    assert!(e.message().contains("checksum"));
    // A damaged download on disk is ignored, never half-used.
    std::fs::write(
        twinlet_serial::catalog::downloaded_path(&env.paths),
        b"{\"tampered\":true}",
    )
    .unwrap();
    let (cat, info) = twinlet_serial::Catalog::load(&env.paths);
    assert_eq!(info.source, "embedded");
    assert!(!info.warnings.is_empty());
    assert!(cat.board("vendor:arch:new_board").is_none());
    // The user's own additions (boards.local.json) win.
    std::fs::create_dir_all(&env.paths.config_dir).unwrap();
    std::fs::write(
        twinlet_serial::catalog::local_path(&env.paths),
        r#"{"boards":[{"fqbn":"my:own:board","name":"My board","chip":"esp32c6","usb":["abcd:0001"]}]}"#,
    )
    .unwrap();
    let (cat, info) = twinlet_serial::Catalog::load(&env.paths);
    assert!(info.local.is_some());
    assert_eq!(cat.candidates_for_usb("abcd", "0001").1[0].fqbn, "my:own:board");
    let mut off = env.clone();
    off.network = false;
    assert_eq!(
        fetch::catalog_update(&off, None, None).await.unwrap_err().code,
        ErrorCode::NetworkDisabled
    );
}
