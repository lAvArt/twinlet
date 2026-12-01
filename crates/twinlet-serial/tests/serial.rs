// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT

//! WP3 acceptance for the serial side, against a fake sysfs tree and pseudo-terminals. No real port is touched.

mod common;

use std::sync::Arc;
use std::time::Duration;

use common::*;
use serde_json::{Value, json};
use twinlet_proto::{ApiError, CallCtx, CancellationToken, Env, ErrorCode, JobSink, LinkHub, PortLease, Service};
use twinlet_serial::bridge::{BridgeSession, parse_kv};
use twinlet_serial::{ArduinoMatch, Catalog, SerialService};

const T: Duration = Duration::from_secs(10);

fn ctx(hub: Arc<dyn LinkHub>) -> CallCtx {
    CallCtx {
        env: Arc::new(Env::for_test(std::env::temp_dir().join("twinlet-serial-test-unused"))),
        jobs: JobSink::discard(),
        cancel: CancellationToken::new(),
        link: hub,
    }
}

async fn call(svc: &SerialService, hub: &Arc<FakeHub>, method: &str, params: Value) -> Result<Value, ApiError> {
    let r = svc.call(method, params, &ctx(hub.clone())).await;
    if let Ok(v) = &r {
        twinlet_proto::schema::validate_result(method, v)
            .unwrap_or_else(|e| panic!("{method} result invalid: {e}\n{v:#}"));
    }
    r
}

fn texts(v: &Value) -> Vec<String> {
    v["lines"]
        .as_array()
        .unwrap()
        .iter()
        .map(|l| l["text"].as_str().unwrap().to_string())
        .collect()
}

async fn ring_has(svc: &SerialService, port: &str, needle: &str) -> bool {
    let svc_ref = svc;
    until(T, || {
        svc_ref
            .entry(port)
            .is_some_and(|e| e.lock().ring.iter().any(|l| l.text.contains(needle)))
    })
    .await
}

// ---- catalogue and enumeration ----------------------------------------------------------------------------

#[test]
fn every_contract_chip_row_is_recognised_by_the_catalogue() {
    let cat = Catalog::embedded();
    let chips = twinlet_proto::contracts::project()["serial"]["chips"]
        .as_array()
        .unwrap();
    for row in chips {
        for id in row["ids"].as_array().unwrap() {
            let id = id.as_str().unwrap().replace('*', "beef");
            let (vid, pid) = id.split_once(':').unwrap();
            let a = cat.adapter(vid, pid).unwrap_or_else(|| panic!("{id} not recognised"));
            assert_eq!(a.name, row["name"].as_str().unwrap(), "{id}");
            assert_eq!(a.native_usb, row["native_usb"].as_bool().unwrap_or(false), "{id}");
            if let Some(d) = row["driver"].as_str() {
                assert_eq!(a.driver.as_deref(), Some(d), "{id}");
            }
            for c in row["candidates"].as_array().into_iter().flatten() {
                assert!(
                    a.candidates.iter().any(|x| x == c.as_str().unwrap()),
                    "{id} lacks candidate {c}"
                );
            }
        }
    }
    for (banner, fqbn) in twinlet_proto::contracts::project()["serial"]["rom_banners"]
        .as_object()
        .unwrap()
    {
        let b = cat
            .rom_banner(banner)
            .unwrap_or_else(|| panic!("banner {banner} not known"));
        assert_eq!(
            cat.chip(&b.chip).unwrap().default_fqbn,
            fqbn.as_str().unwrap(),
            "{banner}"
        );
    }
}

#[test]
fn catalogue_covers_the_owner_decision_variants() {
    let cat = Catalog::embedded();
    for chip in [
        "esp32",
        "esp32s2",
        "esp32s3",
        "esp32c2",
        "esp32c3",
        "esp32c5",
        "esp32c6",
        "esp32h2",
        "esp32p4",
        "esp8266",
        "atmega328p",
        "atmega2560",
        "rp2040",
        "rp2350",
    ] {
        let c = cat.chip(chip).unwrap_or_else(|| panic!("chip {chip} missing"));
        assert!(cat.board(&c.default_fqbn).is_some(), "default board of {chip} missing");
    }
    for fqbn in [
        "arduino:avr:uno",
        "arduino:avr:nano",
        "arduino:avr:mega",
        "esp8266:esp8266:nodemcuv2",
        "rp2040:rp2040:rpipico",
        "rp2040:rp2040:rpipico2",
        "esp32:esp32:esp32s3",
        "esp32:esp32:esp32c6",
    ] {
        assert!(cat.board(fqbn).is_some(), "{fqbn} missing");
    }
    // Uno's USB id identifies it exactly.
    let (_, c) = cat.candidates_for_usb("2341", "0043");
    assert_eq!(
        c.iter().map(|c| c.fqbn.as_str()).collect::<Vec<_>>(),
        vec!["arduino:avr:uno"]
    );
}

#[tokio::test]
async fn fake_sysfs_rows_and_by_id_identity() {
    let sys = FakeSys::new();
    let n1 = sys.file_node("a", 0o666);
    let n2 = sys.file_node("b", 0o666);
    sys.add(
        &PortSpec {
            name: "ttyUSB0",
            vid: "1a86",
            pid: "7523",
            serial: None,
            product: "USB Serial",
            driver: "ch341",
            kind: Kind::UsbSerial,
            by_id: Some("usb-1a86_USB_Serial-if00-port0"),
            usb_path: "1-2",
        },
        &n1,
    );
    sys.add(
        &PortSpec {
            by_id: Some("usb-Espressif_USB_JTAG_serial_debug_unit_AA:BB:CC:DD:EE:FF-if00"),
            ..esp_spec("ttyACM0", "AA:BB:CC:DD:EE:FF", "3-1")
        },
        &n2,
    );
    let hub = Arc::new(FakeHub::default());
    let (svc, _h) = service(&sys, Arc::new(RecordingRunner::default()));
    let v = call(&svc, &hub, "serial.ports", json!({})).await.unwrap();
    let ports = v["ports"].as_array().unwrap();
    assert_eq!(ports.len(), 2);
    let ch = &ports[1];
    assert_eq!(ch["port"], json!(sys.root.dev_path("ttyUSB0")));
    assert_eq!(ch["chip"], "CH340/CH341");
    assert_eq!(ch["driver"], "ch341");
    assert_eq!(
        ch["usb"],
        json!({"vid":"1a86","pid":"7523","serial":null,"by_id":"usb-1a86_USB_Serial-if00-port0"})
    );
    assert_eq!(ch["native_usb"], false);
    let esp = &ports[0];
    assert_eq!(
        esp["chip"],
        "Espressif built-in USB (USB-Serial/JTAG: ESP32-S3/C3/C6/H2)"
    );
    assert_eq!(esp["driver"], "cdc_acm");
    assert_eq!(esp["native_usb"], true);
    assert_eq!(esp["usb"]["serial"], "AA:BB:CC:DD:EE:FF");
    assert_eq!(
        esp["usb"]["by_id"],
        "usb-Espressif_USB_JTAG_serial_debug_unit_AA:BB:CC:DD:EE:FF-if00"
    );
    assert_eq!(esp["state"], "closed");
    assert_eq!(v["access"], "ok");
    assert_eq!(v["fix"], Value::Null);
    // Every contract chip row as a fake port.
    let sys2 = FakeSys::new();
    let mut n = 0;
    for row in twinlet_proto::contracts::project()["serial"]["chips"]
        .as_array()
        .unwrap()
    {
        for id in row["ids"].as_array().unwrap() {
            let id = id.as_str().unwrap().replace('*', "0042");
            let (vid, pid) = id.split_once(':').unwrap();
            let node = sys2.file_node(&format!("n{n}"), 0o666);
            let name = format!("ttyACM{n}");
            let usb_path = format!("1-{n}");
            sys2.add(
                &PortSpec {
                    name: &name,
                    vid,
                    pid,
                    serial: Some("S"),
                    product: "p",
                    driver: row["driver"].as_str().unwrap(),
                    kind: Kind::Acm,
                    by_id: None,
                    usb_path: &usb_path,
                },
                &node,
            );
            n += 1;
        }
    }
    let (svc2, _h2) = service(&sys2, Arc::new(RecordingRunner::default()));
    let v = call(&svc2, &hub, "serial.ports", json!({})).await.unwrap();
    let mut i = 0;
    for row in twinlet_proto::contracts::project()["serial"]["chips"]
        .as_array()
        .unwrap()
    {
        for _ in row["ids"].as_array().unwrap() {
            let p = v["ports"]
                .as_array()
                .unwrap()
                .iter()
                .find(|p| p["port"] == json!(sys2.root.dev_path(&format!("ttyACM{i}"))))
                .unwrap();
            assert_eq!(p["chip"], row["name"], "row {}", row["name"]);
            i += 1;
        }
    }
}

#[tokio::test]
async fn espressif_builtin_usb_candidates_and_arduino_cli_do_not_give_one_fqbn() {
    let sys = FakeSys::new();
    let node = sys.file_node("e", 0o666);
    sys.add(&esp_spec("ttyACM0", "AA:BB:CC:DD:EE:FF", "3-1"), &node);
    let hub = Arc::new(FakeHub::default());
    let (svc, _h) = service(&sys, Arc::new(RecordingRunner::default()));
    let v = call(&svc, &hub, "serial.ports", json!({})).await.unwrap();
    let p = &v["ports"][0];
    assert_eq!(p["native_usb"], true);
    let fq: Vec<&str> = p["candidates"]
        .as_array()
        .unwrap()
        .iter()
        .map(|c| c["fqbn"].as_str().unwrap())
        .collect();
    for want in ["esp32:esp32:esp32s3", "esp32:esp32:esp32c3", "esp32:esp32:esp32c6"] {
        assert!(fq.contains(&want), "{want} missing from {fq:?}");
    }
    assert_eq!(p["board_guess"], "ESP32-S3/C3/C6 (built-in USB)");
    // arduino-cli's answer for this id, recorded on the target machine (serial number anonymised).
    let list: Value = serde_json::from_str(include_str!("fixtures/arduino-board-list-303a1001.json")).unwrap();
    let matches: Vec<ArduinoMatch> = list["detected_ports"][0]["matching_boards"]
        .as_array()
        .unwrap()
        .iter()
        .map(|m| ArduinoMatch {
            fqbn: m["fqbn"].as_str().unwrap().into(),
            name: m["name"].as_str().unwrap().into(),
        })
        .collect();
    let cat = svc.catalog();
    let (_, cands) = cat.candidates_for_usb("303a", "1001");
    let merged = cat.merge_arduino_matches(&cands, &matches);
    assert!(merged.len() > 1, "a single board must not be picked: {merged:?}");
    assert!(
        !merged.iter().any(|c| c.fqbn == "esp32:esp32:esp32_family"),
        "the family pseudo board is expanded"
    );
    assert_eq!(
        merged.last().unwrap().fqbn,
        "esp32:esp32:ozobot_drvkit",
        "the unrelated match is ranked last"
    );
    assert_eq!(merged[0].fqbn, "esp32:esp32:esp32s3");
}

// ---- monitor over a pty -----------------------------------------------------------------------------------

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn pty_open_read_cursor_dropped_write_no_reset_and_non_utf8() {
    let sys = FakeSys::new();
    let mut board = Board::new();
    let port = sys.add(&esp_spec("ttyACM0", "AA:BB:CC:DD:EE:FF", "3-1"), &board.slave_path);
    let hub = Arc::new(FakeHub::default());
    let mut opts = options(&sys, Arc::new(RecordingRunner::default()));
    opts.ring_lines = 5;
    let (svc, _h) = service_with(&sys, opts);
    let v = call(&svc, &hub, "serial.open", json!({"port": port, "adopt": false}))
        .await
        .unwrap();
    assert_eq!(v["seq"], 1);
    assert_eq!(v["port"]["state"], "monitor");
    assert_eq!(v["port"]["baud"], 115200);
    assert_eq!(svc.resets(&port), 0, "opening must not reset the board");
    board.print("line one\r\nline two\n");
    board.print_bytes(b"temp=\xff21\n");
    let r = call(
        &svc,
        &hub,
        "serial.read",
        json!({"port": port, "since_seq": 0, "wait_s": 3}),
    )
    .await
    .unwrap();
    let mut got = texts(&r);
    if got.len() < 3 {
        let r2 = call(
            &svc,
            &hub,
            "serial.read",
            json!({"port": port, "since_seq": r["next_seq"], "wait_s": 3}),
        )
        .await
        .unwrap();
        got.extend(texts(&r2));
    }
    assert!(ring_has(&svc, &port, "temp=\\xFF21").await);
    let r = call(&svc, &hub, "serial.read", json!({"port": port, "since_seq": 0}))
        .await
        .unwrap();
    assert_eq!(texts(&r), vec!["line one", "line two", "temp=\\xFF21"]);
    assert_eq!(r["next_seq"], 3);
    assert_eq!(r["dropped"], 0);
    assert_eq!(r["state"], "monitor");
    // A prompt without newline shows after 200 ms of silence.
    board.print("> ");
    assert!(ring_has(&svc, &port, "> ").await);
    // Wrap the 5-line ring: lines 1..=3 are lost for a reader at seq 0.
    for i in 0..4 {
        board.print(&format!("x{i}\n"));
    }
    assert!(ring_has(&svc, &port, "x3").await);
    let r = call(
        &svc,
        &hub,
        "serial.read",
        json!({"port": port, "since_seq": 0, "max_lines": 500}),
    )
    .await
    .unwrap();
    assert_eq!(r["dropped"], 3);
    assert_eq!(r["lines"][0]["seq"], 4);
    // Write: data plus the line ending reaches the board.
    let w = call(&svc, &hub, "serial.write", json!({"port": port, "data": "LED 1"}))
        .await
        .unwrap();
    assert_eq!(w["written"], 6);
    assert_eq!(board.read_line(T).await.as_deref(), Some("LED 1"));
    let r = call(
        &svc,
        &hub,
        "serial.read",
        json!({"port": port, "since_seq": w["seq"].as_i64().unwrap() - 1}),
    )
    .await
    .unwrap();
    assert_eq!(r["lines"][0]["dir"], "tx");
    assert_eq!(svc.resets(&port), 0, "nothing so far may reset the board");
    // Reset only when asked (a pty has no modem lines: the attempt is recorded and explained).
    call(
        &svc,
        &hub,
        "serial.open",
        json!({"port": port, "reset": true, "adopt": false}),
    )
    .await
    .unwrap();
    assert_eq!(svc.resets(&port), 1);
    assert!(ring_has(&svc, &port, "reset not possible").await);
    call(&svc, &hub, "serial.close", json!({"port": port})).await.unwrap();
    let r = call(&svc, &hub, "serial.read", json!({"port": port})).await.unwrap();
    assert_eq!(r["state"], "closed");
    let e = call(&svc, &hub, "serial.write", json!({"port": port, "data": "x"}))
        .await
        .unwrap_err();
    assert_eq!(e.code, ErrorCode::SerialNotOpen);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn tlp_hello_on_the_pty_reaches_the_link_hub() {
    let sys = FakeSys::new();
    let mut board = Board::new();
    let port = sys.add(&esp_spec("ttyACM0", "AA:BB:CC:DD:EE:FF", "3-1"), &board.slave_path);
    let hub = Arc::new(FakeHub::default());
    let (svc, _h) = service(&sys, Arc::new(RecordingRunner::default()));
    call(&svc, &hub, "serial.open", json!({"port": port})).await.unwrap();
    let mut s = hub.session(1, T).await;
    assert_eq!(s.meta.kind, twinlet_proto::TransportKind::Serial);
    assert!(s.meta.trusted);
    let ch = r#"{"t":"challenge","v":1,"nonce":"000102030405060708090a0b0c0d0e0f"}"#;
    s.to_device.send(ch.into()).await.unwrap();
    assert_eq!(board.read_line(T).await.as_deref(), Some(ch));
    // Boot noise first, then the hello: only the hello goes to the hub.
    board.print("ets Jul 29 2019 12:21:46\nrst:0x1 (POWERON_RESET)\n");
    let hello = r#"{"t":"hello","v":1,"uid":"esp32-a1b2c3","id":"desk-sensor","fw":{"name":"blink-report","ver":"0.1.0","build":"abc123"},"metrics":[{"k":"temp","u":"C","kind":"number"}],"cmds":[{"n":"led","args":{"on":"bool"}}]}"#;
    board.print(&format!("{hello}\n"));
    let got = tokio::time::timeout(T, s.from_device.recv()).await.unwrap().unwrap();
    assert_eq!(got, hello);
    assert!(
        until(T, || svc.ports().ports[0].state
            == twinlet_proto::model::SerialPortState::Device)
        .await
    );
    assert_eq!(svc.ports().ports[0].device_id.as_deref(), Some("desk-sensor"));
    // Host lines go to the board; plain prints after the hello become device log lines.
    s.to_device
        .send(
            r#"{"t":"welcome","v":1,"id":"desk-sensor","time":1796140800000,"interval_ms":5000,"state":"approved"}"#
                .into(),
        )
        .await
        .unwrap();
    assert!(board.read_line(T).await.unwrap().contains("welcome"));
    board.print("debug: sensor warming up\n");
    let log = tokio::time::timeout(T, s.from_device.recv()).await.unwrap().unwrap();
    let v: Value = serde_json::from_str(&log).unwrap();
    assert_eq!(v["t"], "log");
    assert_eq!(v["msg"], "debug: sensor warming up");
    twinlet_proto::schema::validate_tlp(&v).unwrap();
    // The ROM banner of a classic ESP32 was seen passively.
    let id = svc.identify(&port, false).await.unwrap();
    assert_eq!(id.chip.as_deref(), Some("esp32"));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn challenge_is_repeated_until_hello() {
    let sys = FakeSys::new();
    let mut board = Board::new();
    let port = sys.add(&esp_spec("ttyACM0", "AA:BB:CC:DD:EE:FF", "3-1"), &board.slave_path);
    let hub = Arc::new(FakeHub::default());
    let (svc, _h) = service(&sys, Arc::new(RecordingRunner::default()));
    call(&svc, &hub, "serial.open", json!({"port": port})).await.unwrap();
    let s = hub.session(1, T).await;
    let ch = r#"{"t":"challenge","v":1,"nonce":"0f0102030405060708090a0b0c0d0e0f"}"#;
    s.to_device.send(ch.into()).await.unwrap();
    assert_eq!(board.read_line(T).await.as_deref(), Some(ch));
    // Repeated about 2 s later.
    assert_eq!(board.read_line(Duration::from_secs(4)).await.as_deref(), Some(ch));
}

#[tokio::test]
async fn esp32s3_rom_banner_identifies_the_board_passively() {
    let sys = FakeSys::new();
    let board = Board::new();
    let port = sys.add(&esp_spec("ttyACM0", "AA:BB:CC:DD:EE:FF", "3-1"), &board.slave_path);
    let hub = Arc::new(FakeHub::default());
    let (svc, _h) = service(&sys, Arc::new(RecordingRunner::default()));
    call(&svc, &hub, "serial.open", json!({"port": port, "adopt": false}))
        .await
        .unwrap();
    board.print(include_str!("fixtures/esp32s3-boot.txt"));
    assert!(ring_has(&svc, &port, "hello from the sketch").await);
    let v = call(&svc, &hub, "serial.ports", json!({})).await.unwrap();
    let c = v["ports"][0]["candidates"].as_array().unwrap();
    assert_eq!(c.len(), 1, "{c:?}");
    assert_eq!(c[0]["fqbn"], "esp32:esp32:esp32s3");
    assert!(c[0]["why"].as_str().unwrap().contains("ESP-ROM:esp32s3-20210327"));
    let id = svc.identify(&port, false).await.unwrap();
    assert_eq!(id.chip.as_deref(), Some("esp32s3"));
    assert_eq!(id.candidates.len(), 1);
}

// ---- bridge ----------------------------------------------------------------------------------------------

fn bridge(v: Value) -> twinlet_proto::model::Bridge {
    serde_json::from_value(v).unwrap()
}

fn run_fixture(b: twinlet_proto::model::Bridge, text: &str) -> (Vec<Value>, BridgeSession) {
    let mut bs = BridgeSession::new(
        b,
        "usb-1a86-7523".into(),
        Some("bench-board".into()),
        Some("Bench".into()),
        None,
    )
    .unwrap();
    let (hello, _) = bs.on_host_line(r#"{"t":"challenge","v":1,"nonce":"000102030405060708090a0b0c0d0e0f"}"#);
    let mut out: Vec<Value> = hello.iter().map(|l| serde_json::from_str(l).unwrap()).collect();
    bs.on_host_line(r#"{"t":"welcome","v":1,"id":"bench-board","time":1,"interval_ms":5000,"state":"approved"}"#);
    for (i, line) in text.lines().enumerate() {
        for l in bs.on_port_line(line, 1_796_140_800_000 + i as i64) {
            out.push(serde_json::from_str(&l).unwrap());
        }
    }
    for m in &out {
        twinlet_proto::schema::validate_tlp(m).unwrap_or_else(|e| panic!("{m} invalid: {e}"));
    }
    (out, bs)
}

fn tels(out: &[Value]) -> Vec<Value> {
    out.iter().filter(|m| m["t"] == "tel").map(|m| m["m"].clone()).collect()
}

#[test]
fn bridge_formats_on_recorded_fixtures() {
    let (out, _) = run_fixture(bridge(json!({"format": "kv"})), include_str!("fixtures/kv.txt"));
    assert_eq!(out[0]["t"], "hello");
    assert_eq!(out[0]["uid"], "usb-1a86-7523");
    assert_eq!(out[0]["fw"], json!({"name": "serial-bridge", "ver": "0"}));
    assert_eq!(tels(&out).len(), 4);
    assert_eq!(tels(&out)[0], json!({"hum": 40.0, "temp": 21.4}));
    assert!(out.iter().any(|m| m["t"] == "log" && m["msg"] == "sensor read error"));

    let (out, _) = run_fixture(
        bridge(json!({"format": "kv", "units": {"temp": "C"}})),
        include_str!("fixtures/kv-units.txt"),
    );
    assert_eq!(tels(&out)[2], json!({"hum": 41.0, "temp": 21.5}));

    let (out, bs) = run_fixture(
        bridge(json!({"format": "csv", "columns": ["temp", "_", "door"]})),
        include_str!("fixtures/csv.txt"),
    );
    assert_eq!(
        tels(&out),
        vec![
            json!({"door": 1.0, "temp": 21.4}),
            json!({"door": 0.0, "temp": 21.5}),
            json!({"door": 1.0, "temp": 21.5})
        ]
    );
    assert!(out.iter().any(|m| m["t"] == "log" && m["msg"] == "# header comment"));
    assert_eq!(
        bs.metrics.iter().map(|m| m.k.as_str()).collect::<Vec<_>>(),
        vec!["temp", "door"]
    );

    let (out, bs) = run_fixture(bridge(json!({"format": "json"})), include_str!("fixtures/json.txt"));
    assert_eq!(tels(&out).len(), 3);
    assert_eq!(tels(&out)[2]["led"], true);
    assert_eq!(tels(&out)[0]["door"], "closed");
    assert!(bs.metrics.iter().any(|m| m.k == "led"));
    // The hello sent after learning carries the metrics seen so far.
    let h = serde_json::to_value(twinlet_proto::tlp::Message::Hello(bs.hello())).unwrap();
    twinlet_proto::schema::validate_tlp(&h).unwrap();
    assert_eq!(h["metrics"].as_array().unwrap().len(), 4);

    // auto: boot noise is not mistaken for telemetry; the kv lines that follow are.
    let (out, _) = run_fixture(
        bridge(json!({"format": "auto"})),
        include_str!("fixtures/boot-then-kv.txt"),
    );
    let t = tels(&out);
    assert_eq!(t.len(), 4, "{t:?}");
    assert!(
        t.iter()
            .all(|m| m.as_object().unwrap().keys().all(|k| k == "temp" || k == "hum"))
    );
    let (out, _) = run_fixture(bridge(json!({"format": "auto"})), include_str!("fixtures/csv.txt"));
    assert_eq!(tels(&out).len(), 3);
    let (out, _) = run_fixture(bridge(json!({"format": "auto"})), include_str!("fixtures/json.txt"));
    assert_eq!(tels(&out).len(), 3);
    // ignore pattern
    let (out, _) = run_fixture(
        bridge(json!({"format": "kv", "ignore": "^temp=21\\.5"})),
        include_str!("fixtures/kv.txt"),
    );
    assert_eq!(tels(&out).len(), 2);
    assert!(parse_kv("no pairs here").is_none());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn bridge_adopt_end_to_end_and_command_writes_the_template_unconfirmed() {
    let sys = FakeSys::new();
    let mut board = Board::new();
    let port = sys.add(
        &PortSpec {
            name: "ttyUSB0",
            vid: "1a86",
            pid: "7523",
            serial: None,
            product: "USB Serial",
            driver: "ch341",
            kind: Kind::UsbSerial,
            by_id: Some("usb-1a86_USB_Serial-if00-port0"),
            usb_path: "1-2",
        },
        &board.slave_path,
    );
    let hub = Arc::new(FakeHub::default());
    let (svc, _h) = service(&sys, Arc::new(RecordingRunner::default()));
    call(&svc, &hub, "serial.open", json!({"port": port, "adopt": false}))
        .await
        .unwrap();
    board.print("temp=21.4 hum=40\n");
    assert!(ring_has(&svc, &port, "temp=21.4").await);
    let svc2 = svc.clone();
    let hub2 = hub.clone();
    let port2 = port.clone();
    let adopt = tokio::spawn(async move {
        call(
            &svc2,
            &hub2,
            "serial.adopt",
            json!({
                "port": port2, "id": "bench-board", "name": "Bench board",
                "bridge": {"format": "kv", "units": {"temp": "C", "hum": "%"},
                           "commands": [{"name": "led", "args": {"on": "bool"}, "send": "LED {on}"}]}
            }),
        )
        .await
    });
    let mut s = hub.session(1, T).await;
    assert_eq!(s.meta.kind, twinlet_proto::TransportKind::Bridge);
    assert!(s.meta.bridge.is_some());
    s.to_device
        .send(r#"{"t":"challenge","v":1,"nonce":"000102030405060708090a0b0c0d0e0f"}"#.into())
        .await
        .unwrap();
    let hello: Value =
        serde_json::from_str(&tokio::time::timeout(T, s.from_device.recv()).await.unwrap().unwrap()).unwrap();
    twinlet_proto::schema::validate_tlp(&hello).unwrap();
    assert_eq!(hello["t"], "hello");
    assert_eq!(hello["id"], "bench-board");
    assert_eq!(hello["uid"], "usb-1a86-7523");
    assert_eq!(
        hello["metrics"],
        json!([{"k":"temp","u":"C","kind":"number"},{"k":"hum","u":"%","kind":"number"}])
    );
    assert_eq!(hello["cmds"], json!([{"n":"led","args":{"on":"bool"}}]));
    s.to_device
        .send(
            r#"{"t":"welcome","v":1,"id":"bench-board","time":1796140800000,"interval_ms":5000,"state":"approved"}"#
                .into(),
        )
        .await
        .unwrap();
    let r = adopt.await.unwrap().unwrap();
    assert_eq!(r["mode"], "bridge");
    assert_eq!(r["device"]["id"], "bench-board");
    assert_eq!(r["device"]["status"], "online");
    assert_eq!(r["device"]["kind"], "other");
    assert_eq!(r["sample"], json!({"temp": 21.4, "hum": 40.0}));
    twinlet_proto::schema::validate_def("Device", &r["device"]).unwrap();
    // Telemetry from new prints.
    board.print("temp=22.0 hum=41\n");
    let tel: Value =
        serde_json::from_str(&tokio::time::timeout(T, s.from_device.recv()).await.unwrap().unwrap()).unwrap();
    assert_eq!(tel["t"], "tel");
    assert_eq!(tel["m"], json!({"hum": 41.0, "temp": 22.0}));
    twinlet_proto::schema::validate_tlp(&tel).unwrap();
    // A command: the template is written to the port and acknowledged as unconfirmed.
    s.to_device
        .send(r#"{"t":"cmd","id":"c_0001","name":"led","args":{"on":true}}"#.into())
        .await
        .unwrap();
    assert_eq!(board.read_line(T).await.as_deref(), Some("LED 1"));
    let ack: Value =
        serde_json::from_str(&tokio::time::timeout(T, s.from_device.recv()).await.unwrap().unwrap()).unwrap();
    assert_eq!(
        ack,
        json!({"t":"ack","id":"c_0001","ok":true,"result":{"unconfirmed":true}})
    );
    let v = call(&svc, &hub, "serial.ports", json!({})).await.unwrap();
    assert_eq!(v["ports"][0]["state"], "device");
    assert_eq!(v["ports"][0]["device_id"], "bench-board");
}

// ---- lease, busy, re-enumeration --------------------------------------------------------------------------

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn lease_releases_writes_info_and_reopens_on_the_same_identity_under_a_new_name() {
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
    let hub = Arc::new(FakeHub::default());
    let (svc, _h) = service(&sys, Arc::new(RecordingRunner::default()));
    call(
        &svc,
        &hub,
        "serial.open",
        json!({"port": port, "adopt": false, "baud": 9600}),
    )
    .await
    .unwrap();
    board.print("before upload\n");
    assert!(ring_has(&svc, &port, "before upload").await);
    let lease_api: Arc<dyn PortLease> = svc.clone();
    let lease = lease_api.release(&port).await.unwrap();
    assert_eq!(
        lease.upload_path(),
        sys.root.dev.join("serial/by-id").join(by_id).display().to_string()
    );
    assert!(ring_has(&svc, &port, "released for upload").await);
    let r = call(&svc, &hub, "serial.read", json!({"port": port})).await.unwrap();
    assert_eq!(r["state"], "flashing");
    let e = call(&svc, &hub, "serial.open", json!({"port": port}))
        .await
        .unwrap_err();
    assert_eq!(e.code, ErrorCode::PortBusy);
    let e = lease_api.release(&port).await.unwrap_err();
    assert_eq!(e.code, ErrorCode::PortBusy);
    // The upload makes the native-USB board re-enumerate under another node name.
    drop(board);
    sys.remove("ttyACM0", "3-1");
    let board2 = Board::new();
    let port2 = sys.add(
        &PortSpec {
            by_id: Some(by_id),
            ..esp_spec("ttyACM1", "AA:BB:CC:DD:EE:FF", "3-2")
        },
        &board2.slave_path,
    );
    drop(lease);
    assert!(ring_has(&svc, &port2, "reopened as").await);
    board2.print("after upload\n");
    assert!(
        ring_has(&svc, &port, "after upload").await,
        "the old name still reaches the same monitor"
    );
    let r = call(
        &svc,
        &hub,
        "serial.read",
        json!({"port": port2, "since_seq": 0, "max_lines": 500}),
    )
    .await
    .unwrap();
    let t = texts(&r);
    assert!(t.contains(&"before upload".to_string()), "history kept: {t:?}");
    assert_eq!(r["state"], "monitor");
    let v = call(&svc, &hub, "serial.ports", json!({})).await.unwrap();
    assert_eq!(v["ports"][0]["port"], json!(port2));
    assert_eq!(v["ports"][0]["baud"], 9600, "reopened with the previous settings");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn second_opener_gets_port_busy_naming_the_holder() {
    let sys = FakeSys::new();
    let board = Board::new();
    let port = sys.add(&esp_spec("ttyACM0", "AA:BB:CC:DD:EE:FF", "3-1"), &board.slave_path);
    let hub = Arc::new(FakeHub::default());
    let (svc, _h) = service(&sys, Arc::new(RecordingRunner::default()));
    // Another program holds the node.
    let f = std::fs::OpenOptions::new()
        .read(true)
        .write(true)
        .open(&board.slave_path)
        .unwrap();
    let mut child = std::process::Command::new("sleep").arg("30").stdin(f).spawn().unwrap();
    let e = call(&svc, &hub, "serial.open", json!({"port": port}))
        .await
        .unwrap_err();
    assert_eq!(e.code, ErrorCode::PortBusy);
    assert_eq!(e.details["holder"], "sleep");
    assert!(e.message().contains("sleep"));
    let lease_api: Arc<dyn PortLease> = svc.clone();
    assert_eq!(lease_api.release(&port).await.unwrap_err().code, ErrorCode::PortBusy);
    let v = call(&svc, &hub, "serial.ports", json!({})).await.unwrap();
    assert_eq!(v["ports"][0]["state"], "external");
    assert_eq!(v["ports"][0]["holder"], "sleep");
    child.kill().unwrap();
    child.wait().unwrap();
    // Once Twinlet holds it, the port is exclusive: another open fails.
    call(&svc, &hub, "serial.open", json!({"port": port, "adopt": false}))
        .await
        .unwrap();
    let again = std::fs::OpenOptions::new()
        .read(true)
        .write(true)
        .open(&board.slave_path);
    assert_eq!(again.unwrap_err().raw_os_error(), Some(nix::libc::EBUSY));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn node_vanishes_and_returns_under_a_new_name_history_kept_and_session_resumes() {
    let sys = FakeSys::new();
    let mut board = Board::new();
    let port = sys.add(&esp_spec("ttyACM0", "AA:BB:CC:DD:EE:FF", "3-1"), &board.slave_path);
    let hub = Arc::new(FakeHub::default());
    let (svc, _h) = service(&sys, Arc::new(RecordingRunner::default()));
    call(&svc, &hub, "serial.open", json!({"port": port})).await.unwrap();
    let mut s1 = hub.session(1, T).await;
    let ch = r#"{"t":"challenge","v":1,"nonce":"000102030405060708090a0b0c0d0e0f"}"#;
    s1.to_device.send(ch.into()).await.unwrap();
    assert_eq!(board.read_line(T).await.as_deref(), Some(ch));
    let hello = r#"{"t":"hello","v":1,"uid":"esp32-a1b2c3","fw":{"name":"x","ver":"1"}}"#;
    board.print(&format!("{hello}\n"));
    assert_eq!(
        tokio::time::timeout(T, s1.from_device.recv()).await.unwrap().as_deref(),
        Some(hello)
    );
    // The board restarts: its node vanishes.
    drop(board);
    sys.remove("ttyACM0", "3-1");
    assert!(ring_has(&svc, &port, "board restarted, waiting for it to come back").await);
    // ... and returns as ttyACM1 with the same serial number.
    let mut board2 = Board::new();
    let port2 = sys.add(&esp_spec("ttyACM1", "AA:BB:CC:DD:EE:FF", "3-1"), &board2.slave_path);
    assert!(ring_has(&svc, &port2, "board is back as").await);
    let mut s2 = hub.session(2, T).await;
    s2.to_device.send(ch.into()).await.unwrap();
    assert_eq!(board2.read_line(T).await.as_deref(), Some(ch));
    board2.print(&format!("{hello}\n"));
    assert_eq!(
        tokio::time::timeout(T, s2.from_device.recv()).await.unwrap().as_deref(),
        Some(hello)
    );
    let r = call(
        &svc,
        &hub,
        "serial.read",
        json!({"port": port2, "since_seq": 0, "max_lines": 500}),
    )
    .await
    .unwrap();
    assert!(
        texts(&r).iter().any(|t| t == hello),
        "history from before the restart is kept"
    );
    assert_eq!(r["state"], "device");
    // The first session was dropped when the new one started.
    assert!(tokio::time::timeout(T, s1.from_device.recv()).await.unwrap().is_none());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn no_return_within_the_wait_means_closed_and_session_ended() {
    let sys = FakeSys::new();
    let board = Board::new();
    let port = sys.add(&esp_spec("ttyACM0", "AA:BB:CC:DD:EE:FF", "3-1"), &board.slave_path);
    let hub = Arc::new(FakeHub::default());
    let (svc, _h) = service(&sys, Arc::new(RecordingRunner::default()));
    assert_eq!(svc.options().reenumeration_wait, Duration::from_secs(10));
    call(&svc, &hub, "serial.open", json!({"port": port})).await.unwrap();
    let mut s = hub.session(1, T).await;
    let started = std::time::Instant::now();
    drop(board);
    sys.remove("ttyACM0", "3-1");
    assert!(ring_has(&svc, &port, "waiting for it to come back").await);
    let r = call(&svc, &hub, "serial.read", json!({"port": port})).await.unwrap();
    assert_ne!(r["state"], "closed", "still waiting");
    assert!(
        until(Duration::from_secs(14), || svc.entry(&port).unwrap().reported_state()
            == "closed")
        .await
    );
    assert!(
        started.elapsed() >= Duration::from_secs(9),
        "waited {:?}",
        started.elapsed()
    );
    assert!(ring_has(&svc, &port, "has not come back").await);
    // The hub sees the session end (the device goes offline).
    let end = tokio::time::timeout(T, async {
        loop {
            if s.from_device.recv().await.is_none() {
                break;
            }
        }
    })
    .await;
    assert!(end.is_ok());
}

// ---- permissions -----------------------------------------------------------------------------------------

#[tokio::test]
async fn usable_nodes_need_no_access_request() {
    for mode in [0o666, 0o660] {
        let sys = FakeSys::new();
        let node = sys.file_node("n", mode);
        sys.add(&esp_spec("ttyACM0", "AA:BB:CC:DD:EE:FF", "3-1"), &node);
        let runner = Arc::new(RecordingRunner::default());
        let hub = Arc::new(FakeHub::default());
        let (svc, _h) = service(&sys, runner.clone());
        let v = call(&svc, &hub, "serial.ports", json!({})).await.unwrap();
        assert_eq!(v["access"], "ok");
        assert_eq!(v["fix"], Value::Null);
        assert_eq!(v["ports"][0]["access"], "ok");
        let r = call(&svc, &hub, "serial.request_access", json!({})).await.unwrap();
        assert_eq!(r["access"], "ok");
        assert!(
            runner.calls.lock().unwrap().is_empty(),
            "nothing privileged runs when access is fine"
        );
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn denied_access_gives_port_permission_and_request_access_runs_exactly_the_contract_command() {
    use std::os::unix::fs::PermissionsExt;
    if nix::unistd::geteuid().is_root() {
        eprintln!("skipped: root ignores file modes");
        return;
    }
    let sys = FakeSys::new();
    let board = Board::new();
    std::fs::set_permissions(&board.slave_path, std::fs::Permissions::from_mode(0o000)).unwrap();
    let port = sys.add(&esp_spec("ttyACM0", "AA:BB:CC:DD:EE:FF", "3-1"), &board.slave_path);
    let runner = Arc::new(RecordingRunner::default());
    *runner.exit.lock().unwrap() = Some(0);
    let hub = Arc::new(FakeHub::default());
    let (svc, home) = service(&sys, runner.clone());
    let v = call(&svc, &hub, "serial.ports", json!({})).await.unwrap();
    assert_eq!(v["access"], "denied");
    assert_eq!(v["ports"][0]["access"], "denied");
    assert!(v["fix"].as_str().unwrap().contains("serial_request_access"));
    let e = call(&svc, &hub, "serial.open", json!({"port": port}))
        .await
        .unwrap_err();
    assert_eq!(e.code, ErrorCode::PortPermission);
    assert!(e.message().contains(&port));
    assert!(e.hint().contains("serial_request_access"));
    let r = call(&svc, &hub, "serial.request_access", json!({})).await.unwrap();
    assert_eq!(
        r["access"], "denied",
        "the fake runner changes nothing, so the port stays refused"
    );
    let calls = runner.calls.lock().unwrap().clone();
    assert_eq!(calls.len(), 1);
    let rule_file = Env::for_test(home.path()).paths.udev_rule_file();
    let want = twinlet_proto::contracts::project()["serial"]["grant_command"]
        .as_str()
        .unwrap()
        .replace("<rule-file-from-data-dir>", &rule_file.display().to_string());
    let c = &calls[0];
    assert_eq!(format!("{} {} {} '{}'", c[0], c[1], c[2], c[3]), want);
    assert_eq!(c.len(), 4);
    assert_eq!(
        std::fs::read_to_string(&rule_file).unwrap(),
        twinlet_proto::contracts::project()["serial"]["udev_rule"]
            .as_str()
            .unwrap()
    );
    // A dismissed password prompt changes nothing and says so.
    *runner.exit.lock().unwrap() = Some(126);
    let r = call(&svc, &hub, "serial.request_access", json!({})).await.unwrap();
    assert_eq!(r["access"], "denied");
    assert!(r["note"].as_str().unwrap().contains("nothing was changed"));
    // The group method never runs anything privileged.
    let r = call(&svc, &hub, "serial.request_access", json!({"method": "group"}))
        .await
        .unwrap();
    assert_eq!(r["method"], "group");
    assert_eq!(runner.calls.lock().unwrap().len(), 2);
    std::fs::set_permissions(&board.slave_path, std::fs::Permissions::from_mode(0o620)).unwrap();
}

#[tokio::test]
async fn no_ports_says_what_that_usually_means() {
    let sys = FakeSys::new();
    let hub = Arc::new(FakeHub::default());
    let (svc, _h) = service(&sys, Arc::new(RecordingRunner::default()));
    let v = call(&svc, &hub, "serial.ports", json!({})).await.unwrap();
    assert_eq!(v["access"], "no_ports");
    assert!(v["fix"].as_str().unwrap().contains("Some cables only charge"));
    let checks = svc.doctor_checks();
    for c in &checks {
        assert!(c["id"].is_string() && c["ok"].is_boolean() && c["title"].is_string());
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn notifications_are_contract_shaped() {
    let sys = FakeSys::new();
    let board = Board::new();
    let port = sys.add(&esp_spec("ttyACM0", "AA:BB:CC:DD:EE:FF", "3-1"), &board.slave_path);
    let hub = Arc::new(FakeHub::default());
    let (svc, _h) = service(&sys, Arc::new(RecordingRunner::default()));
    let mut rx = svc.notifications();
    call(&svc, &hub, "serial.open", json!({"port": port, "adopt": false}))
        .await
        .unwrap();
    board.print("a\nb\n");
    let mut saw_line = false;
    let mut saw_ports = false;
    let deadline = tokio::time::Instant::now() + T;
    while !(saw_line && saw_ports) && tokio::time::Instant::now() < deadline {
        let Ok(Ok(n)) = tokio::time::timeout(Duration::from_secs(1), rx.recv()).await else {
            continue;
        };
        let v = serde_json::to_value(&n).unwrap();
        let (method, params) = (n.method(), v.get("params").cloned().unwrap_or(v.clone()));
        twinlet_proto::schema::validate_notification(method, &params)
            .unwrap_or_else(|e| panic!("{method}: {e} {params}"));
        saw_line |= method == "serial.line";
        saw_ports |= method == "serial.ports_changed";
    }
    assert!(saw_line && saw_ports);
}
