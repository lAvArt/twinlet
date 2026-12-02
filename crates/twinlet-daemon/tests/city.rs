// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT

//! The optional city demo (`workspace.import {"path": "demo-city"}`) against a local fake Urban Observatory API.
//! Never the live API: the daemon's download options point at a loopback server that answers like the real one
//! (shapes copied from real answers), counts requests and can be slow or busy on purpose.

use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde_json::{Value, json};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;
use twinlet_daemon::{Daemon, DaemonOptions};
use twinlet_geo::city;
use twinlet_proto::api::Topic;
use twinlet_proto::rpc::ClientKind;
use twinlet_proto::{ControlClient, Env, ErrorCode};

#[derive(Default)]
struct Fake {
    requests: AtomicUsize,
    data_requests: AtomicUsize,
    /// Answer the first data request with 502 (the real API's "at capacity" answer from a busy upstream).
    busy_once: std::sync::atomic::AtomicBool,
    /// Delay every data answer by this many ms.
    slow_ms: AtomicUsize,
    agents: Mutex<Vec<String>>,
}

fn sensor(name: &str, broker: &str, lat: f64, lon: f64) -> Value {
    json!({"Sensor_Name": name, "Location_WKT": format!("POINT({lon} {lat})"), "Sensor_Centroid_Longitude": lon,
           "Ground_Height_Above_Sea_Level": 50.0, "Sensor_Centroid_Latitude": lat, "Sensor_Height_Above_Ground": 2.0,
           "Broker_Name": broker, "Raw_ID": "1"})
}

fn sensors() -> Vec<Value> {
    vec![
        sensor("PER_AIRMON_MESH1968150", "aq_mesh_api", 54.97149, -1.614848), // Bigg Market (the demo's id)
        sensor("PER_AIRMON_MESH1922150", "aq_mesh_api", 54.991308, -1.609327), // Jesmond
        sensor("PER_AIRMON_MESH1000000", "aq_mesh_api", 54.98, -1.60),        // silent all day
        sensor("PER_PEOPLE_COUNT_1", "People Counting API", 54.973, -1.613),
        sensor("PER_WUNDERGROUND_X", "Wunderground API", 54.975, -1.62),
    ]
}

/// Readings for a slice starting at `h0`: every 5 minutes, NO2 and temperature for the two live monitors, a
/// people count (left out by broker), a Wunderground temperature (third party), and one flagged NO2 spike.
fn readings(h0: u32) -> Vec<Value> {
    let mut v = Vec::new();
    for m in (0..city::SLICE_H * 60).step_by(5) {
        let (h, mm) = (h0 + m / 60, m % 60);
        let ts = format!("{}T{h:02}:{mm:02}:07", city::DAY);
        let x = (h as f64) + mm as f64 / 60.0;
        let r = |s: &str, var: &str, val: f64, flagged: bool| json!({"Sensor_Name": s, "Variable": var, "Value": val, "Timestamp": ts, "Flagged": flagged});
        // The Bigg Market monitor crosses 40 ug/m3 in the evening.
        v.push(r(
            "PER_AIRMON_MESH1968150",
            "NO2",
            20.0 + 30.0 * ((x - 6.0) / 24.0 * std::f64::consts::TAU).sin().max(0.0),
            false,
        ));
        v.push(r("PER_AIRMON_MESH1968150", "Temperature", 5.0 + x / 4.0, false));
        v.push(r("PER_AIRMON_MESH1922150", "NO2", 15.0 + x, false));
        v.push(r("PER_AIRMON_MESH1922150", "Humidity", 0.0, false)); // stuck channel: left out
        v.push(r("PER_PEOPLE_COUNT_1", "People Count", 40.0, false));
        v.push(r("PER_WUNDERGROUND_X", "Temperature", 7.0, false));
        if m == 0 {
            v.push(r("PER_AIRMON_MESH1922150", "NO2", 900.0, true));
        }
    }
    v
}

async fn serve(fake: Arc<Fake>) -> String {
    let l = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = l.local_addr().unwrap();
    tokio::spawn(async move {
        loop {
            let Ok((mut s, _)) = l.accept().await else { break };
            let fake = fake.clone();
            tokio::spawn(async move {
                let mut buf = Vec::new();
                let mut b = [0u8; 4096];
                while !buf.windows(4).any(|w| w == b"\r\n\r\n") {
                    let Ok(n) = s.read(&mut b).await else { return };
                    if n == 0 {
                        return;
                    }
                    buf.extend_from_slice(&b[..n]);
                }
                let head = String::from_utf8_lossy(&buf).to_string();
                let target = head.split_whitespace().nth(1).unwrap_or("/").to_string();
                if let Some(ua) = head.lines().find_map(|l| {
                    l.strip_prefix("user-agent: ")
                        .or_else(|| l.strip_prefix("User-Agent: "))
                }) {
                    fake.agents.lock().unwrap().push(ua.to_string());
                }
                fake.requests.fetch_add(1, Ordering::SeqCst);
                let (status, body) = if target.starts_with("/sensors/json") {
                    (
                        200,
                        json!({"Sensors": sensors(), "Pagination": {"Total": 5}}).to_string(),
                    )
                } else if target.starts_with("/sensors/data/json") {
                    fake.data_requests.fetch_add(1, Ordering::SeqCst);
                    let slow = fake.slow_ms.load(Ordering::SeqCst);
                    if slow > 0 {
                        tokio::time::sleep(Duration::from_millis(slow as u64)).await;
                    }
                    if fake.busy_once.swap(false, Ordering::SeqCst) {
                        (502, "<html>502 Bad Gateway</html>".to_string())
                    } else {
                        let start = target.split("start=").nth(1).unwrap_or("");
                        let h0: u32 = start.get(11..13).and_then(|h| h.parse().ok()).unwrap_or(0);
                        let sens: serde_json::Map<String, Value> = sensors()
                            .into_iter()
                            .map(|s| (s["Sensor_Name"].as_str().unwrap().to_string(), s))
                            .collect();
                        (
                            200,
                            json!({"Readings": readings(h0), "Sensors": sens, "Pagination": {}}).to_string(),
                        )
                    }
                } else {
                    (404, "{}".to_string())
                };
                let resp = format!(
                    "HTTP/1.1 {status} X\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}",
                    body.len()
                );
                let _ = s.write_all(resp.as_bytes()).await;
                let _ = s.shutdown().await;
            });
        }
    });
    format!("http://{addr}")
}

struct T {
    dir: tempfile::TempDir,
    daemon: Daemon,
    fake: Arc<Fake>,
}

impl T {
    fn env(&self) -> Env {
        let mut e = Env::for_test(self.dir.path());
        e.network = true;
        e
    }
    async fn cli(&self) -> ControlClient {
        ControlClient::connect_socket(self.env().paths.control_socket(), ClientKind::Cli)
            .await
            .unwrap()
    }
}

async fn start(config: &str, network: bool) -> T {
    let fake = Arc::new(Fake::default());
    let api = serve(fake.clone()).await;
    let dir = tempfile::tempdir().unwrap();
    let mut env = Env::for_test(dir.path());
    env.network = network;
    std::fs::create_dir_all(&env.paths.config_dir).unwrap();
    std::fs::write(env.paths.config_file(), config).unwrap();
    let mut fetch = city::FetchOptions::new("0.0.0-test");
    fetch.api = api;
    fetch.pause = Duration::from_millis(5);
    fetch.backoff = Duration::from_millis(20);
    fetch.timeout = Duration::from_secs(20);
    let opts = DaemonOptions {
        tcp_port: Some(0),
        theme_file: Some(dir.path().join("no-theme/colors.toml")),
        exec_path: Some(dir.path().join("bin").display().to_string()),
        background: false,
        approval_wait: Duration::from_secs(2),
        city_fetch: Some(fetch),
        ..Default::default()
    };
    let daemon = Daemon::start(env, opts).await.expect("daemon starts");
    T { dir, daemon, fake }
}

#[tokio::test]
async fn city_demo_downloads_once_with_approval_progress_and_rules() {
    let t = start("[safety]\napproval = \"agent\"\n", true).await;
    t.fake.busy_once.store(true, Ordering::SeqCst);
    let cli = t.cli().await;
    cli.subscribe(&[Topic::Jobs]).await.unwrap();
    let mut notes = cli.notifications();
    let args = json!({"path": "demo-city", "mode": "merge"});
    // An agent is asked to get approval before anything is downloaded.
    let r = cli.call("workspace.import", args.clone()).await.unwrap();
    assert_eq!(r["status"], "approval_required", "{r}");
    assert!(r["approval"]["summary"].as_str().unwrap().contains("Urban Observatory"));
    assert_eq!(
        t.fake.requests.load(Ordering::SeqCst),
        0,
        "nothing is downloaded before approval"
    );
    let mut with = args.clone();
    with["approval"] = r["approval"]["id"].clone();
    let done = cli.call("workspace.import", with).await.unwrap();
    assert_eq!(done["added"]["sims"], 2, "{done}");
    assert_eq!(done["added"]["contexts"], 2, "{done}");
    assert_eq!(done["added"]["rules"], 2, "{done}");
    assert_eq!(done["skipped"].as_array().unwrap().len(), 0, "{done}");
    // Sensor list + 8 slices, plus one retry after the 502.
    assert_eq!(t.fake.requests.load(Ordering::SeqCst), 1 + 8 + 1);
    assert!(
        t.fake
            .agents
            .lock()
            .unwrap()
            .iter()
            .all(|a| a.starts_with("twinlet/") && a.contains("github.com/lAvArt/twinlet"))
    );
    // Progress arrived as job.progress (kind import) and ended ok.
    let mut lines = Vec::new();
    let mut finished = None;
    while let Ok(n) = notes.try_recv() {
        if n.method == "job.progress" {
            assert_eq!(n.params["kind"], "import");
            if let Some(l) = n.params["line"].as_str() {
                lines.push(l.to_string());
            }
            if n.params["done"] == true {
                finished = n.params["ok"].as_bool();
            }
        }
    }
    assert_eq!(finished, Some(true), "{lines:?}");
    assert!(lines.iter().any(|l| l.contains("busy (HTTP 502)")), "{lines:?}");
    assert!(lines.iter().any(|l| l.contains("Not live")), "{lines:?}");
    // The devices: ids, names, labels, positions, kinds; people counting and third-party sensors are not there.
    let list = cli.call("device.list", json!({})).await.unwrap();
    let ids: Vec<&str> = list["devices"]
        .as_array()
        .unwrap()
        .iter()
        .map(|d| d["id"].as_str().unwrap())
        .collect();
    assert_eq!(ids.len(), 2, "{ids:?}");
    assert!(
        ids.contains(&"uo-bigg-market") && ids.contains(&"uo-mesh1922150"),
        "{ids:?}"
    );
    let d = cli
        .call("device.show", json!({"device_id": "uo-mesh1922150"}))
        .await
        .unwrap();
    let dev = &d["device"];
    assert_eq!(dev["name"], "Air monitor · Jesmond");
    assert!(dev["notes"].as_str().unwrap().contains(city::CHIP));
    assert!(dev["notes"].as_str().unwrap().contains("CC BY 4.0"));
    assert!(dev["tags"].as_array().unwrap().iter().any(|t| t == "air"));
    let keys: Vec<&str> = dev["metrics"]
        .as_array()
        .unwrap()
        .iter()
        .map(|m| m["key"].as_str().unwrap())
        .collect();
    assert_eq!(keys, vec!["no2"], "the stuck humidity channel is left out");
    // Contexts by neighbourhood, NO2 rules on them.
    let ctx = cli.call("context.list", json!({})).await.unwrap();
    let cids: Vec<&str> = ctx["contexts"]
        .as_array()
        .unwrap()
        .iter()
        .map(|c| c["id"].as_str().unwrap())
        .collect();
    assert_eq!(cids, vec!["city-city-centre", "city-jesmond"]);
    let rules = cli.call("rule.list", json!({})).await.unwrap();
    assert!(rules["rules"].as_array().unwrap().iter().all(|r| r["metric"] == "no2"));
    // The replay file: 96 steps, the flagged spike dropped.
    let csv = std::fs::read_to_string(
        t.env()
            .paths
            .data_dir
            .join("city")
            .join(city::DAY)
            .join("replay/uo-mesh1922150.csv"),
    )
    .unwrap();
    assert_eq!(csv.lines().count(), 97);
    assert!(
        csv.lines()
            .nth(1)
            .unwrap()
            .starts_with(&format!("{}T00:00:00Z,15.", city::DAY)),
        "{csv}"
    );

    // Again: no network, no approval, nothing added twice.
    let again = cli.call("workspace.import", args.clone()).await.unwrap();
    assert_eq!(again["added"]["sims"], 0, "{again}");
    assert!(again["skipped"].as_array().unwrap().len() >= 6, "{again}");
    assert_eq!(t.fake.requests.load(Ordering::SeqCst), 10);
    t.daemon.shutdown().await;
}

#[tokio::test]
async fn city_demo_respects_the_internet_setting() {
    // TWINLET_NO_NETWORK (Env::network false).
    let t = start("[safety]\napproval = \"off\"\n", false).await;
    let e = t
        .cli()
        .await
        .call("workspace.import", json!({"path": "demo-city"}))
        .await
        .unwrap_err();
    assert_eq!(e.code, ErrorCode::NetworkDisabled);
    assert_eq!(t.fake.requests.load(Ordering::SeqCst), 0);
    t.daemon.shutdown().await;
    // The person's "internet features" switch.
    let t = start("[safety]\napproval = \"off\"\n[map]\nnetwork = false\n", true).await;
    let e = t
        .cli()
        .await
        .call("workspace.import", json!({"path": "demo-city"}))
        .await
        .unwrap_err();
    assert_eq!(e.code, ErrorCode::NetworkDisabled);
    assert_eq!(t.fake.requests.load(Ordering::SeqCst), 0);
    t.daemon.shutdown().await;
}

#[tokio::test]
async fn city_demo_stops_when_the_caller_goes_and_continues_later() {
    let t = start("[safety]\napproval = \"off\"\n", true).await;
    t.fake.slow_ms.store(300, Ordering::SeqCst);
    let cli = t.cli().await;
    cli.subscribe(&[Topic::Jobs]).await.unwrap();
    let call = tokio::spawn(async move {
        let r = cli.call("workspace.import", json!({"path": "demo-city"})).await;
        drop(cli);
        r
    });
    // Let it get into the data slices, then go away (as Ctrl+C or closing the studio's connection does).
    for _ in 0..100 {
        if t.fake.data_requests.load(Ordering::SeqCst) >= 2 {
            break;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    call.abort();
    let _ = call.await;
    tokio::time::sleep(Duration::from_millis(900)).await;
    let after_cancel = t.fake.data_requests.load(Ordering::SeqCst);
    tokio::time::sleep(Duration::from_millis(900)).await;
    assert_eq!(
        t.fake.data_requests.load(Ordering::SeqCst),
        after_cancel,
        "no requests after the caller went"
    );
    assert!(after_cancel < 8, "stopped early ({after_cancel} data requests)");
    let (dir, raw) = city::runtime_dirs(&t.env().paths);
    assert!(!city::prepared(&dir));
    assert!(!city::raw_complete(&raw));
    // A new run asks only for what is missing and finishes.
    t.fake.slow_ms.store(0, Ordering::SeqCst);
    let before = t.fake.data_requests.load(Ordering::SeqCst);
    let saved = std::fs::read_dir(&raw)
        .unwrap()
        .filter(|e| e.as_ref().unwrap().file_name().to_string_lossy().starts_with("data-"))
        .count();
    let done = t
        .cli()
        .await
        .call("workspace.import", json!({"path": "demo-city"}))
        .await
        .unwrap();
    assert_eq!(done["added"]["sims"], 2, "{done}");
    assert_eq!(t.fake.data_requests.load(Ordering::SeqCst) - before, 8 - saved);
    t.daemon.shutdown().await;
}
