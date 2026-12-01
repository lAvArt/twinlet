// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT

//! The loopback studio server (token, Host/Origin, CSP, /data, /rpc), the theme watcher, map
//! snapshots and studio.open, all with fake programs on the daemon's PATH (nothing is opened on the
//! desktop).

mod common;

use std::os::unix::fs::PermissionsExt;
use std::time::Duration;

use common::*;
use serde_json::json;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use twinlet_proto::api::Topic;

struct Http {
    status: u16,
    head: String,
    body: String,
}

async fn get(port: u16, path: &str, host: &str, extra: &[(&str, &str)]) -> Http {
    let mut s = tokio::net::TcpStream::connect(("127.0.0.1", port)).await.unwrap();
    let mut req = format!("GET {path} HTTP/1.1\r\nHost: {host}\r\nConnection: close\r\n");
    for (k, v) in extra {
        req.push_str(&format!("{k}: {v}\r\n"));
    }
    req.push_str("\r\n");
    s.write_all(req.as_bytes()).await.unwrap();
    let mut buf = Vec::new();
    tokio::time::timeout(Duration::from_secs(5), s.read_to_end(&mut buf))
        .await
        .unwrap()
        .unwrap();
    let text = String::from_utf8_lossy(&buf).to_string();
    let (head, body) = text.split_once("\r\n\r\n").unwrap_or((&text, ""));
    let status = head.split_whitespace().nth(1).unwrap().parse().unwrap();
    Http {
        status,
        head: head.to_lowercase(),
        body: body.to_string(),
    }
}

fn script(dir: &std::path::Path, name: &str, body: &str) {
    std::fs::create_dir_all(dir).unwrap();
    let p = dir.join(name);
    std::fs::write(&p, format!("#!/bin/sh\n{body}\n")).unwrap();
    std::fs::set_permissions(&p, std::fs::Permissions::from_mode(0o755)).unwrap();
}

const FAKE_CHROMIUM: &str = r#"printf '%s\n' "$@" > "$(dirname "$0")/chromium.args"
for a in "$@"; do case "$a" in --screenshot=*) printf '\211PNG\r\n\032\nfake' > "${a#--screenshot=}";; esac; done"#;

#[tokio::test]
async fn http_token_host_origin_csp_and_rpc() {
    let t = start("", |_| {}).await;
    let info = t.daemon.studio().unwrap();
    let host = format!("127.0.0.1:{}", info.port);
    // studio.json is private and names the port and token.
    let sj = t.env().paths.studio_session();
    assert_eq!(std::fs::metadata(&sj).unwrap().permissions().mode() & 0o777, 0o600);
    let v: serde_json::Value = serde_json::from_slice(&std::fs::read(&sj).unwrap()).unwrap();
    assert_eq!(v["port"], info.port);

    let r = get(info.port, "/", &host, &[]).await;
    assert_eq!(r.status, 401, "no token");
    assert!(
        r.head
            .contains("content-security-policy: default-src 'self'; connect-src 'self'")
    );
    let r = get(info.port, "/?s=wrong", &host, &[]).await;
    assert_eq!(r.status, 401);
    let tok = format!("/?s={}", info.token);
    let r = get(info.port, &tok, "evil.example:80", &[]).await;
    assert_eq!(r.status, 403, "wrong Host");
    let r = get(info.port, &tok, &host, &[("Origin", "http://evil.example")]).await;
    assert_eq!(r.status, 403, "wrong Origin");
    let r = get(
        info.port,
        &tok,
        &host,
        &[("Origin", &format!("http://localhost:{}", info.port))],
    )
    .await;
    assert_eq!(r.status, 200);
    let r = get(info.port, &tok, &format!("localhost:{}", info.port), &[]).await;
    assert_eq!(r.status, 200, "localhost is accepted too");
    assert!(
        r.head
            .contains("content-security-policy: default-src 'self'; connect-src 'self'"),
        "{}",
        r.head
    );
    assert!(r.head.contains("set-cookie: twinlet_session="), "{}", r.head);
    assert!(r.head.contains("httponly") && r.head.contains("samesite=strict"));
    assert!(r.body.to_lowercase().contains("<html"));
    // Then the cookie is enough.
    let cookie = format!("twinlet_session={}", info.token);
    let r = get(info.port, "/", &host, &[("Cookie", &cookie)]).await;
    assert_eq!(r.status, 200);
    // /data: fixed names only, no way out of the data folder.
    let area = t.env().paths.area_dir("demo");
    std::fs::create_dir_all(&area).unwrap();
    std::fs::write(
        area.join("buildings.geojson"),
        r#"{"type":"FeatureCollection","features":[]}"#,
    )
    .unwrap();
    let r = get(
        info.port,
        "/data/areas/demo/buildings.geojson",
        &host,
        &[("Cookie", &cookie)],
    )
    .await;
    assert_eq!(r.status, 200);
    assert!(r.head.contains("application/geo+json"));
    for bad in [
        "/data/areas/../secrets.json",
        "/data/areas/demo/meta.json",
        "/data/x",
        "/../../etc/passwd",
    ] {
        assert_eq!(
            get(info.port, bad, &host, &[("Cookie", &cookie)]).await.status,
            404,
            "{bad}"
        );
    }
    // /rpc without the token is refused; with it, it speaks the control API.
    let r = get(info.port, "/rpc", &host, &[("Upgrade", "websocket")]).await;
    assert_eq!(r.status, 401);
    let mut studio = Studio::connect(&t).await;
    let s = studio.call("system.status", json!({})).await;
    valid("system.status", &s["result"]);
    assert_eq!(s["result"]["studio_open"], true);
    let e = studio.call("no.such", json!({})).await;
    assert_eq!(e["error"]["code"], -32601);
    let e = studio.call("device.show", json!({})).await;
    assert_eq!(e["error"]["code"], -32602);
    assert_eq!(e["error"]["data"]["code"], "INVALID_PARAMS");
    t.daemon.shutdown().await;
}

#[tokio::test]
async fn unix_socket_handshake_rules() {
    let t = start("", |_| {}).await;
    use tokio::io::{AsyncBufReadExt, BufReader};
    let s = tokio::net::UnixStream::connect(t.socket()).await.unwrap();
    let mode = std::fs::metadata(t.socket()).unwrap().permissions().mode() & 0o777;
    assert_eq!(mode, 0o600);
    let (r, mut w) = s.into_split();
    let mut lines = BufReader::new(r).lines();
    w.write_all(b"{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"system.status\",\"params\":{}}\n")
        .await
        .unwrap();
    let l: serde_json::Value = serde_json::from_str(&lines.next_line().await.unwrap().unwrap()).unwrap();
    assert_eq!(l["error"]["code"], -32600, "hello must come first");
    w.write_all(b"{\"jsonrpc\":\"2.0\",\"id\":2,\"method\":\"hello\",\"params\":{\"client\":\"test\",\"version\":\"0\",\"contracts_version\":2}}\n").await.unwrap();
    let l: serde_json::Value = serde_json::from_str(&lines.next_line().await.unwrap().unwrap()).unwrap();
    assert_eq!(l["error"]["data"]["code"], "UNSUPPORTED");
    w.write_all(b"not json\n").await.unwrap();
    let l: serde_json::Value = serde_json::from_str(&lines.next_line().await.unwrap().unwrap()).unwrap();
    assert_eq!(l["error"]["code"], -32700);
    t.daemon.shutdown().await;
}

#[tokio::test]
async fn theme_from_file_and_live_replacement() {
    let dir = tempfile::tempdir().unwrap();
    let theme = dir.path().join("current/theme/colors.toml");
    std::fs::create_dir_all(theme.parent().unwrap()).unwrap();
    let fixtures = format!("{}/../../tests/fixtures/omarchy", env!("CARGO_MANIFEST_DIR"));
    std::fs::copy(format!("{fixtures}/colors-standard.toml"), &theme).unwrap();
    let tf = theme.clone();
    let t = start("", move |o| o.theme_file = Some(tf)).await;
    let cli = t.cli().await;
    let r = cli.call("theme.show", json!({})).await.unwrap();
    valid("theme.show", &r);
    assert_eq!(r["theme"]["background"], "#1a1b26");
    cli.subscribe(&[Topic::Theme]).await.unwrap();
    let mut rx = cli.notifications();
    // A theme switch replaces the file (write beside, rename over).
    let tmp = theme.with_extension("new");
    std::fs::copy(format!("{fixtures}/colors-amber-green.toml"), &tmp).unwrap();
    std::fs::rename(&tmp, &theme).unwrap();
    let n = tokio::time::timeout(Duration::from_secs(5), rx.recv())
        .await
        .expect("theme.changed")
        .unwrap();
    assert_eq!(n.method, "theme.changed");
    twinlet_proto::schema::validate_notification("theme.changed", &n.params).unwrap();
    assert_eq!(n.params["theme"]["background"], "#121212");
    assert_eq!(n.params["theme"]["ok"], "#bebebe", "green (amber) is not used for ok");
    t.daemon.shutdown().await;
}

#[tokio::test]
async fn map_snapshot_command_line_with_fake_chromium() {
    let t = start("", |_| {}).await;
    let bin = t.dir.path().join("bin");
    script(&bin, "chromium", FAKE_CHROMIUM);
    let cli = t.cli().await;
    cli.call(
        "map.set_home",
        json!({"home": {"lat": 54.9783, "lon": -1.6178, "zoom": 16}}),
    )
    .await
    .unwrap();
    let r = cli
        .call("map.snapshot", json!({"width": 800, "height": 600}))
        .await
        .unwrap();
    valid("map.snapshot", &r);
    let png = std::path::PathBuf::from(r["path"].as_str().unwrap());
    assert!(png.starts_with(t.env().paths.snapshots_dir()));
    assert!(std::fs::read(&png).unwrap().starts_with(b"\x89PNG"));
    assert_eq!(r["camera"]["lat"], 54.9783);
    let args: Vec<String> = std::fs::read_to_string(bin.join("chromium.args"))
        .unwrap()
        .lines()
        .map(str::to_string)
        .collect();
    let info = t.daemon.studio().unwrap();
    let profile = t.env().paths.cache_dir.join("snapshot-profile");
    assert_eq!(
        args[..args.len() - 1].to_vec(),
        vec![
            "--headless=new".to_string(),
            "--no-first-run".into(),
            "--no-default-browser-check".into(),
            "--disable-extensions".into(),
            "--hide-scrollbars".into(),
            "--mute-audio".into(),
            format!("--user-data-dir={}", profile.display()),
            "--window-size=800,600".into(),
            "--virtual-time-budget=15000".into(),
            "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1".into(),
            format!("--screenshot={}", png.display()),
        ]
    );
    let url = args.last().unwrap();
    assert!(
        url.starts_with(&format!("http://127.0.0.1:{}/?s={}&snapshot=", info.port, info.token)),
        "{url}"
    );
    assert!(url.contains("%22width%22%3A800"), "{url}");
    assert!(!args.iter().any(|a| a.contains("gpu")), "no flag selects a GPU");
    t.daemon.shutdown().await;
}

#[tokio::test]
async fn studio_open_on_omarchy_and_on_plain_linux() {
    let t = start("", |_| {}).await;
    let bin = t.dir.path().join("bin");
    let cli = t.cli().await;
    // No browser at all.
    let e = cli.call("studio.open", json!({})).await.unwrap_err();
    assert_eq!(e.code, twinlet_proto::ErrorCode::BrowserMissing);
    // Omarchy: a Chromium app window with its own profile and class.
    script(&bin, "omarchy-launch-webapp", "exit 0");
    script(&bin, "chromium", FAKE_CHROMIUM);
    let r = cli.call("studio.open", json!({"view": "serial"})).await.unwrap();
    valid("studio.open", &r);
    assert_eq!(r["opened"], true);
    let argsf = bin.join("chromium.args");
    eventually(|| argsf.exists()).await;
    tokio::time::sleep(Duration::from_millis(100)).await;
    let args = std::fs::read_to_string(&argsf).unwrap();
    let info = t.daemon.studio().unwrap();
    assert!(
        args.contains(&format!(
            "--app=http://127.0.0.1:{}/?s={}&view=serial",
            info.port, info.token
        )),
        "{args}"
    );
    assert!(args.contains("--class=twinlet-studio"));
    assert!(args.contains(&format!(
        "--user-data-dir={}",
        t.env().paths.browser_profile().display()
    )));
    // Plain Linux (CR1): no omarchy-launch-webapp -> the default browser through xdg-open.
    std::fs::remove_file(bin.join("omarchy-launch-webapp")).unwrap();
    script(&bin, "xdg-open", r#"printf '%s\n' "$@" > "$(dirname "$0")/xdg.args""#);
    cli.call("studio.open", json!({})).await.unwrap();
    let xf = bin.join("xdg.args");
    eventually(|| xf.exists()).await;
    tokio::time::sleep(Duration::from_millis(100)).await;
    assert_eq!(
        std::fs::read_to_string(xf).unwrap().trim(),
        format!("http://127.0.0.1:{}/?s={}", info.port, info.token)
    );
    t.daemon.shutdown().await;
}
