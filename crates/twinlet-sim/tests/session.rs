// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT

//! Simulator against mock host: the contract sessions, the auth vector, faults and reconnects.
//! In-memory links run on Tokio's paused clock, so every timing below is exact and instant.

use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde_json::{Value as Json, json};
use tokio::sync::mpsc;
use twinlet_proto::model::SimSpec;
use twinlet_sim::device::{Control, DeviceOptions, Fault, SessionEnd, SimDevice, SimEvent};
use twinlet_sim::host::{self, Dir, HostOptions};
use twinlet_sim::link;
use twinlet_sim::script::Script;

const CONTRACTS: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/../../contracts");

fn contract(path: &str) -> String {
    std::fs::read_to_string(format!("{CONTRACTS}/{path}")).unwrap()
}

fn vector() -> Json {
    serde_json::from_str(&contract("protocol/examples/auth-vector.json")).unwrap()
}

fn key() -> [u8; 32] {
    twinlet_proto::tlp::auth::decode_key(vector()["key_base64url"].as_str().unwrap()).unwrap()
}

/// The device of session-basic.jsonl as a SimSpec.
fn desk_sensor(faults: Json) -> SimSpec {
    serde_json::from_value(json!({
        "id": "desk-sensor", "name": "Desk sensor", "uid": "esp32-a1b2c3",
        "firmware": {"name": "blink-report", "ver": "0.1.0", "build": "9f2c1a7e"},
        "metrics": [
            {"key": "temp", "unit": "C", "kind": "number", "signal": {"kind": "const", "value": 21.4}},
            {"key": "led", "kind": "boolean", "signal": {"kind": "state", "key": "led"}}
        ],
        "state": {"led": false},
        "commands": [
            {"name": "led", "args": {"on": "bool"}, "set": {"led": "$args.on"}},
            {"name": "identify", "delay_ms": 300}
        ],
        "faults": faults
    }))
    .unwrap()
}

type Sink = Arc<dyn Fn(SimEvent) + Send + Sync>;

fn events() -> (Arc<Mutex<Vec<SimEvent>>>, Sink) {
    let log = Arc::new(Mutex::new(Vec::new()));
    let l = log.clone();
    (log, Arc::new(move |e| l.lock().unwrap().push(e)))
}

#[tokio::test(start_paused = true)]
async fn host_and_run_mode_reproduce_session_basic() {
    let v = vector();
    let (dev_end, host_end) = link::pair();
    let (log, ev) = events();
    let opts = DeviceOptions {
        key: Some(key()),
        cn: Some(v["cn"].as_str().unwrap().into()),
        board: Some("esp32:esp32:esp32".into()),
        max_line: Some(1024),
        events: Some(ev),
        ..DeviceOptions::default()
    };
    let mut dev = SimDevice::new(desk_sensor(json!({"drop_every_s": 5.5, "reconnect_after_s": 5})), opts);
    let (_ctl_tx, mut ctl_rx) = mpsc::channel(4);
    let device = tokio::spawn(async move { dev.session(dev_end, &mut ctl_rx).await });

    let script = Script::parse("session-basic.script", include_str!("session-basic.script")).unwrap();
    let ho = HostOptions {
        key: Some(key()),
        nonce: Some(v["nonce"].as_str().unwrap().into()),
        host_name: Some("omarchy".into()),
        ..HostOptions::default()
    };
    let report = host::session(host_end, &ho, Some(&script), None).await;
    assert!(report.passed(), "{:?}\n{:#?}", report.failures, report.transcript);
    assert!(report.device_bye);
    assert_eq!(device.await.unwrap(), SessionEnd::Away(Duration::from_secs(5)));

    // Same message order as the contract session.
    let expected: Vec<String> = contract("protocol/examples/session-basic.jsonl")
        .lines()
        .map(|l| {
            let v: Json = serde_json::from_str(l).unwrap();
            format!(
                "{} {}",
                if v["dir"] == "h2d" { "H" } else { "D" },
                v["msg"]["t"].as_str().unwrap()
            )
        })
        .collect();
    assert_eq!(report.order(), expected);

    // The proofs are the ones in the contract (auth vector), and the host lines are byte-identical
    // for challenge and welcome.
    let lines: Vec<Json> = report
        .transcript
        .iter()
        .map(|(_, l)| serde_json::from_str(l).unwrap())
        .collect();
    let basic: Vec<Json> = contract("protocol/examples/session-basic.jsonl")
        .lines()
        .map(|l| serde_json::from_str::<Json>(l).unwrap()["msg"].clone())
        .collect();
    assert_eq!(lines[0], basic[0], "challenge");
    assert_eq!(lines[1]["mac"], v["mac"]);
    assert_eq!(lines[1]["cn"], v["cn"]);
    for k in ["uid", "id", "fw", "board", "metrics", "cmds", "max_line"] {
        assert_eq!(lines[1][k], basic[1][k], "hello.{k}");
    }
    assert_eq!(lines[2], basic[2], "welcome");
    assert_eq!(lines[3]["ts"], json!(1796140800000i64));
    assert_eq!(lines[6], basic[6], "ack");
    assert_eq!(
        lines[7]["m"],
        basic[7]["m"]
            .as_object()
            .map(|m| {
                let mut m = m.clone();
                m.insert("temp".into(), json!(21.4));
                Json::Object(m)
            })
            .unwrap()
    );
    assert_eq!(lines[7]["ts"], json!(1796140805000i64), "second tel one interval later");
    assert_eq!(lines[12], basic[12], "bye");
    for l in &lines {
        twinlet_proto::schema::validate_tlp(l).unwrap();
    }
    let ev = log.lock().unwrap().clone();
    assert!(
        ev.contains(&SimEvent::Welcome {
            id: "desk-sensor".into(),
            state: "approved".into()
        }),
        "{ev:?}"
    );
}

#[tokio::test(start_paused = true)]
async fn pairing_session_stores_the_key_and_proves_it_next_time() {
    // session-pairing.jsonl: unknown device, no key -> pending; approval sends the key.
    let (dev_end, host_end) = link::pair();
    let (log, ev) = events();
    let mut spec = desk_sensor(json!({}));
    spec.uid = Some("esp8266-77aa01".into());
    let mut dev = SimDevice::new(
        spec,
        DeviceOptions {
            events: Some(ev),
            ..DeviceOptions::default()
        },
    );
    let (_ctl_tx, mut ctl_rx) = mpsc::channel(4);
    let k = vector()["key_base64url"].as_str().unwrap().to_string();
    let script = Script::parse(
        "pairing",
        &format!(
            "handshake state=pending id=esp8266-77aa01 time=1796140800000\nexpect tel\n\
             send {{\"t\":\"welcome\",\"v\":1,\"id\":\"window-light\",\"time\":1796140842000,\"interval_ms\":5000,\"state\":\"approved\",\"key\":\"{k}\"}}\n\
             expect tel {{\"ts\":1796140847000}} within 6000\n"
        ),
    )
    .unwrap();
    let host_task =
        tokio::spawn(async move { host::session(host_end, &HostOptions::default(), Some(&script), None).await });
    let device = tokio::spawn(async move {
        let end = dev.session(dev_end, &mut ctl_rx).await;
        (dev, end)
    });
    let report = host_task.await.unwrap();
    assert!(report.passed(), "{:?}\n{:#?}", report.failures, report.transcript);
    assert!(
        report.hello.as_ref().unwrap().mac.is_none(),
        "unpaired hello has no mac"
    );
    let (mut dev, end) = device.await.unwrap();
    assert!(matches!(end, SessionEnd::Closed(_)), "{end:?}");
    assert!(log.lock().unwrap().contains(&SimEvent::Paired));

    // Next connection: the host now requires the key, and the device proves it.
    let (dev_end, host_end) = link::pair();
    let (_ctl_tx, mut ctl_rx) = mpsc::channel(4);
    let ho = HostOptions {
        key: Some(key()),
        ..HostOptions::default()
    };
    let script = Script::parse("again", "expect tel\n").unwrap();
    let host_task = tokio::spawn(async move { host::session(host_end, &ho, Some(&script), None).await });
    let device = tokio::spawn(async move { dev.session(dev_end, &mut ctl_rx).await });
    let report = host_task.await.unwrap();
    assert!(report.passed(), "{:?}", report.failures);
    let hello = report.hello.unwrap();
    assert!(hello.mac.is_some() && hello.cn.is_some());
    let welcome: Json = serde_json::from_str(
        &report
            .transcript
            .iter()
            .find(|(d, l)| *d == Dir::ToDevice && l.contains("welcome"))
            .unwrap()
            .1,
    )
    .unwrap();
    assert!(welcome["mac"].is_string(), "host proves itself when hello had cn");
    device.await.unwrap();
}

#[tokio::test(start_paused = true)]
async fn wrong_key_is_refused_with_bye_auth() {
    let (dev_end, host_end) = link::pair();
    let mut dev = SimDevice::new(
        desk_sensor(json!({})),
        DeviceOptions {
            key: Some([9u8; 32]),
            ..DeviceOptions::default()
        },
    );
    let (_c, mut ctl_rx) = mpsc::channel(4);
    let device = tokio::spawn(async move { dev.session(dev_end, &mut ctl_rx).await });
    let report = host::session(
        host_end,
        &HostOptions {
            key: Some(key()),
            ..HostOptions::default()
        },
        None,
        None,
    )
    .await;
    assert!(!report.passed());
    assert!(report.transcript.last().unwrap().1.contains("\"reason\":\"auth\""));
    device.await.unwrap();
}

#[tokio::test(start_paused = true)]
async fn the_basic_script_passes_against_every_preset_with_an_led() {
    let script = Script::parse("basic.script", include_str!("basic.script")).unwrap();
    for name in ["blink", "climate"] {
        let (dev_end, host_end) = link::pair();
        let mut dev = SimDevice::new(twinlet_sim::preset(name).unwrap(), DeviceOptions::default());
        let (_c, mut ctl_rx) = mpsc::channel(4);
        let device = tokio::spawn(async move { dev.session(dev_end, &mut ctl_rx).await });
        let report = host::session(host_end, &HostOptions::default(), Some(&script), None).await;
        assert!(
            report.passed(),
            "{name}: {:?}\n{:#?}",
            report.failures,
            report.transcript
        );
        let last: Json = serde_json::from_str(&report.transcript.last().unwrap().1).unwrap();
        assert!(last["msg"].as_str().unwrap().starts_with("PASS basic.script"), "{last}");
        assert!(matches!(device.await.unwrap(), SessionEnd::Closed(_)));
    }
}

async fn run_script(spec: SimSpec, script: &str, controls: Vec<(u64, Control)>) -> (host::Report, SessionEnd) {
    let (dev_end, host_end) = link::pair();
    let mut dev = SimDevice::new(spec, DeviceOptions::default());
    let (ctl_tx, mut ctl_rx) = mpsc::channel(4);
    tokio::spawn(async move {
        for (ms, c) in controls {
            tokio::time::sleep(Duration::from_millis(ms)).await;
            let _ = ctl_tx.send(c).await;
        }
        std::future::pending::<()>().await;
    });
    let device = tokio::spawn(async move { dev.session(dev_end, &mut ctl_rx).await });
    let script = Script::parse("t", script).unwrap();
    let report = host::session(host_end, &HostOptions::default(), Some(&script), None).await;
    (report, device.await.unwrap())
}

#[tokio::test(start_paused = true)]
async fn command_faults_and_argument_checks() {
    let spec: SimSpec = serde_json::from_value(json!({
        "id": "f", "name": "f",
        "metrics": [{"key": "x", "signal": {"kind": "const", "value": 1}}],
        "commands": [
            {"name": "flaky", "fail_rate": 1},
            {"name": "slow", "delay_ms": 2000},
            {"name": "set", "args": {"n": "int"}, "set": {"n": "$args.n"}}
        ],
        "faults": {"latency_ms": 200}
    }))
    .unwrap();
    let (r, _) = run_script(
        spec,
        "send {\"t\":\"cmd\",\"id\":\"a\",\"name\":\"flaky\"}\nexpect ack {\"id\":\"a\",\"ok\":false,\"err\":\"simulated failure (fail_rate)\"}\n\
         send {\"t\":\"cmd\",\"id\":\"b\",\"name\":\"set\",\"args\":{\"n\":\"x\"}}\nexpect ack {\"id\":\"b\",\"ok\":false}\n\
         send {\"t\":\"cmd\",\"id\":\"c\",\"name\":\"set\",\"args\":{\"n\":4}}\nexpect ack {\"id\":\"c\",\"ok\":true,\"result\":{\"n\":4}}\n\
         send {\"t\":\"cmd\",\"id\":\"d\",\"name\":\"slow\",\"ttl_ms\":100}\nexpect ack {\"id\":\"d\",\"ok\":false}\n\
         send {\"t\":\"cmd\",\"id\":\"e\",\"name\":\"slow\"}\nexpect ack {\"id\":\"e\",\"ok\":true} within 1000\n",
        vec![],
    )
    .await;
    // The slow command takes 2.2 s, so a 1 s limit must fail on the last step.
    assert_eq!(r.failures.len(), 1, "{:?}", r.failures);
    assert!(r.failures[0].contains("no ack within 1000 ms"), "{:?}", r.failures);
}

#[tokio::test(start_paused = true)]
async fn inject_overrides_values_and_disconnects() {
    let (r, end) = run_script(
        twinlet_sim::preset("climate").unwrap(),
        "handshake interval=1000\nexpect tel {\"m\":{\"temp\":99}} within 3000\nexpect bye {\"reason\":\"reboot\",\"back_in_s\":7} within 10000\n",
        vec![
            (500, Control::Inject { set: [("temp".to_string(), twinlet_proto::model::Value::Number(99.0))].into(), fault: None, for_s: 30.0 }),
            (4000, Control::Inject { set: Default::default(), fault: Some(Fault::Disconnect), for_s: 7.0 }),
        ],
    )
    .await;
    assert!(r.passed(), "{:?}", r.failures);
    assert_eq!(end, SessionEnd::Away(Duration::from_secs(7)));
}

#[tokio::test(start_paused = true)]
async fn garbage_makes_the_host_close_with_bye_protocol() {
    let (dev_end, host_end) = link::pair();
    let mut spec = twinlet_sim::preset("climate").unwrap();
    spec.interval_ms = Some(100);
    let mut dev = SimDevice::new(spec, DeviceOptions::default());
    let (ctl_tx, mut ctl_rx) = mpsc::channel(4);
    ctl_tx
        .send(Control::Inject {
            set: Default::default(),
            fault: Some(Fault::Garbage),
            for_s: 60.0,
        })
        .await
        .unwrap();
    let device = tokio::spawn(async move { dev.session(dev_end, &mut ctl_rx).await });
    let report = host::session(
        host_end,
        &HostOptions {
            interval_ms: 200,
            ..HostOptions::default()
        },
        None,
        None,
    )
    .await;
    assert!(
        report.transcript.last().unwrap().1.contains("\"reason\":\"protocol\""),
        "{:#?}",
        report.transcript
    );
    assert!(matches!(device.await.unwrap(), SessionEnd::Closed(_)));
}

#[tokio::test(start_paused = true)]
async fn freeze_makes_the_host_time_the_link_out() {
    let (dev_end, host_end) = link::pair();
    let mut dev = SimDevice::new(twinlet_sim::preset("door").unwrap(), DeviceOptions::default());
    let (ctl_tx, mut ctl_rx) = mpsc::channel(4);
    let device = tokio::spawn(async move { dev.session(dev_end, &mut ctl_rx).await });
    tokio::spawn(async move {
        tokio::time::sleep(Duration::from_secs(1)).await;
        ctl_tx
            .send(Control::Inject {
                set: Default::default(),
                fault: Some(Fault::Freeze),
                for_s: 120.0,
            })
            .await
            .unwrap();
        std::future::pending::<()>().await;
    });
    let started = tokio::time::Instant::now();
    let report = host::session(host_end, &HostOptions::default(), None, None).await;
    let took = started.elapsed().as_secs_f64();
    // Silence for 15 s -> ping, no pong for 5 s -> closed: about 21 s.
    assert!((19.0..=23.0).contains(&took), "took {took}");
    assert!(
        report
            .transcript
            .iter()
            .any(|(d, l)| *d == Dir::ToDevice && l == "{\"t\":\"ping\"}")
    );
    drop(report);
    let _ = tokio::time::timeout(Duration::from_secs(200), device).await;
}

#[tokio::test(start_paused = true)]
async fn reconnects_with_backoff_and_resets_after_a_good_session() {
    let attempts = Arc::new(Mutex::new(Vec::<tokio::time::Instant>::new()));
    let a = attempts.clone();
    let (_ctl_tx, mut ctl_rx) = mpsc::channel::<Control>(4);
    let mut dev = SimDevice::new(twinlet_sim::preset("blink").unwrap(), DeviceOptions::default());
    let run = tokio::spawn(async move {
        dev.run(
            move || {
                let a = a.clone();
                async move {
                    let mut v = a.lock().unwrap();
                    v.push(tokio::time::Instant::now());
                    if v.len() < 5 {
                        Err(std::io::Error::new(std::io::ErrorKind::ConnectionRefused, "refused"))
                    } else {
                        let (dev_end, host_end) = link::pair();
                        // A host that answers the handshake and then closes after 1 s.
                        tokio::spawn(async move {
                            let o = HostOptions::default();
                            let sc = Script::parse("x", "sleep 1000\n").unwrap();
                            host::session(host_end, &o, Some(&sc), None).await
                        });
                        Ok(dev_end)
                    }
                }
            },
            &mut ctl_rx,
            false,
        )
        .await
    });
    tokio::time::sleep(Duration::from_secs(40)).await;
    run.abort();
    let v = attempts.lock().unwrap().clone();
    let gaps: Vec<f64> = v.windows(2).map(|w| (w[1] - w[0]).as_secs_f64()).collect();
    // 1, 2, 4, 8 s each with +-20% jitter.
    for (g, want) in gaps.iter().zip([1.0, 2.0, 4.0, 8.0]) {
        assert!(*g >= want * 0.79 && *g <= want * 1.21, "gaps {gaps:?}");
    }
    assert!(
        v.len() >= 6,
        "keeps reconnecting after the host closes: {} attempts",
        v.len()
    );
}

#[tokio::test(start_paused = true)]
async fn serial_host_repeats_the_challenge_and_skips_boot_noise() {
    let (mut dev_end, host_end) = link::pair();
    let o = HostOptions {
        serial: true,
        hello_timeout: Duration::from_secs(60),
        ..HostOptions::default()
    };
    let script = Script::parse("s", "expect tel\n").unwrap();
    let host = tokio::spawn(async move { host::session(host_end, &o, Some(&script), None).await });
    // The board is still booting: it misses the first challenges and prints noise.
    dev_end.tx.send("ets Jun  8 2016 00:22:57".into()).await.unwrap();
    dev_end
        .tx
        .send("rst:0x1 (POWERON_RESET),boot:0x13 (SPI_FAST_FLASH_BOOT)".into())
        .await
        .unwrap();
    let mut challenges = 0;
    let started = tokio::time::Instant::now();
    while let Some(l) = dev_end.rx.recv().await {
        if l.contains("\"challenge\"") {
            challenges += 1;
            if challenges == 3 {
                break;
            }
        }
    }
    assert!((3.9..=4.1).contains(&started.elapsed().as_secs_f64()), "every 2 s");
    let mut dev = SimDevice::new(
        twinlet_sim::preset("blink").unwrap(),
        DeviceOptions {
            serial: true,
            ..DeviceOptions::default()
        },
    );
    let (_c, mut ctl_rx) = mpsc::channel(4);
    // Re-inject the third challenge so the device sees it (the loop above consumed it).
    let (tx_in, rx_in) = mpsc::channel(16);
    let nonce_line = host_challenge_line();
    tx_in.send(nonce_line).await.unwrap();
    let forward_rx = dev_end.rx;
    tokio::spawn(async move {
        let mut r = forward_rx;
        while let Some(l) = r.recv().await {
            if tx_in.send(l).await.is_err() {
                break;
            }
        }
    });
    let device = tokio::spawn(async move {
        dev.session(
            link::Lines {
                rx: rx_in,
                tx: dev_end.tx,
                peer: "x".into(),
            },
            &mut ctl_rx,
        )
        .await
    });
    let report = host.await.unwrap();
    assert!(report.passed(), "{:?}\n{:#?}", report.failures, report.transcript);
    assert_eq!(
        report.transcript.iter().filter(|(d, _)| *d == Dir::Text).count(),
        2,
        "noise is monitor text, not bad lines"
    );
    device.abort();
}

fn host_challenge_line() -> String {
    // Any valid challenge works on a trusted (key-less) serial link.
    json!({"t": "challenge", "v": 1, "nonce": "00112233445566778899aabbccddeeff"}).to_string()
}
