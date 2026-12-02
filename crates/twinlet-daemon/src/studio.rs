// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT

//! The loopback studio server (`contracts/project.json` `studio`): 127.0.0.1 on a random port,
//! session token (first `?s=`, then an HttpOnly SameSite=Strict cookie), strict `Host` and `Origin`
//! checks, `Content-Security-Policy: default-src 'self'; connect-src 'self'`, the static studio,
//! read-only `/data` files and the `/rpc` WebSocket. Also `studio.open` (the browser window) and
//! `map.snapshot` (headless browser).

use std::path::{Component, Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use axum::body::Body;
use axum::extract::ws::{Message as WsMessage, WebSocket, WebSocketUpgrade};
use axum::extract::{FromRequestParts, State};
use axum::http::{HeaderMap, HeaderValue, Request, Response, StatusCode, header};
use futures_util::{SinkExt, StreamExt};
use include_dir::{Dir, include_dir};
use serde_json::{Value as Json, json};
use tokio::sync::mpsc;
use twinlet_proto::api::{
    MapSnapshotParams, MapSnapshotResult, StudioOpenParams, StudioOpenResult, SystemOpenUrlParams, SystemOpenUrlResult,
};
use twinlet_proto::model::Camera;
use twinlet_proto::{ApiError, ErrorCode};

use crate::core::{Core, StudioInfo};

/// The studio as staged by `build.rs` (developer-only files left out), or the placeholder page.
static STUDIO: Dir<'static> = include_dir!("$OUT_DIR/studio");

/// Whether the real studio (not the placeholder) is embedded.
pub const STUDIO_EMBEDDED: bool = cfg!(twinlet_studio);

/// The exact Content-Security-Policy of the contract.
pub const CSP: &str = "default-src 'self'; connect-src 'self'";
const COOKIE: &str = "twinlet_session";

/// Start the server, write `studio.json`, and return its port.
pub async fn start(core: &Arc<Core>) -> Result<u16, String> {
    let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
        .await
        .map_err(|e| format!("cannot start the studio server: {e}"))?;
    let port = listener.local_addr().map_err(|e| e.to_string())?.port();
    let token = core.entropy().token(32);
    *core.studio.write().unwrap() = Some(StudioInfo {
        port,
        token: token.clone(),
    });
    let file = serde_json::to_vec(&json!({"port": port, "token": token})).expect("json");
    crate::util::write_atomic(&core.env.paths.studio_session(), &file, Some(0o600)).map_err(|e| e.to_string())?;
    let app = axum::Router::new().fallback(handle).with_state(core.clone());
    let cancel = core.cancel.clone();
    tokio::spawn(async move {
        let _ = axum::serve(listener, app)
            .with_graceful_shutdown(async move { cancel.cancelled().await })
            .await;
    });
    Ok(port)
}

fn plain(status: StatusCode, text: &str) -> Response<Body> {
    let mut r = Response::new(Body::from(text.to_string()));
    *r.status_mut() = status;
    r.headers_mut().insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("text/plain; charset=utf-8"),
    );
    r
}

fn query_param(q: Option<&str>, key: &str) -> Option<String> {
    q?.split('&').find_map(|kv| {
        let (k, v) = kv.split_once('=')?;
        (k == key).then(|| percent_decode(v))
    })
}

fn percent_decode(s: &str) -> String {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        match b[i] {
            b'%' if i + 2 < b.len() => {
                match u8::from_str_radix(std::str::from_utf8(&b[i + 1..i + 3]).unwrap_or("zz"), 16) {
                    Ok(v) => {
                        out.push(v);
                        i += 3;
                        continue;
                    }
                    Err(_) => out.push(b'%'),
                }
            }
            b'+' => out.push(b' '),
            c => out.push(c),
        }
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// Percent-encode everything except unreserved characters.
pub fn percent_encode(s: &str) -> String {
    s.bytes()
        .map(|b| match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => (b as char).to_string(),
            _ => format!("%{b:02X}"),
        })
        .collect()
}

fn cookie_token(h: &HeaderMap) -> Option<String> {
    h.get_all(header::COOKIE).iter().find_map(|v| {
        v.to_str().ok()?.split(';').find_map(|c| {
            let (k, v) = c.trim().split_once('=')?;
            (k == COOKIE).then(|| v.to_string())
        })
    })
}

/// Constant-time string comparison (tokens).
fn same(a: &str, b: &str) -> bool {
    a.len() == b.len() && a.bytes().zip(b.bytes()).fold(0u8, |acc, (x, y)| acc | (x ^ y)) == 0
}

async fn handle(State(core): State<Arc<Core>>, req: Request<Body>) -> Response<Body> {
    let Some(info) = core.studio.read().unwrap().clone() else {
        return plain(StatusCode::SERVICE_UNAVAILABLE, "starting");
    };
    let mut resp = route(&core, &info, req).await;
    let h = resp.headers_mut();
    h.insert("content-security-policy", HeaderValue::from_static(CSP));
    h.insert("x-content-type-options", HeaderValue::from_static("nosniff"));
    h.insert("referrer-policy", HeaderValue::from_static("no-referrer"));
    h.insert("x-frame-options", HeaderValue::from_static("DENY"));
    h.insert("cache-control", HeaderValue::from_static("no-store"));
    resp
}

async fn route(core: &Arc<Core>, info: &StudioInfo, req: Request<Body>) -> Response<Body> {
    let host_ok = req
        .headers()
        .get(header::HOST)
        .and_then(|v| v.to_str().ok())
        .is_some_and(|h| h == format!("127.0.0.1:{}", info.port) || h == format!("localhost:{}", info.port));
    if !host_ok {
        return plain(StatusCode::FORBIDDEN, "wrong Host");
    }
    if let Some(o) = req.headers().get(header::ORIGIN) {
        let o = o.to_str().unwrap_or("");
        if o != format!("http://127.0.0.1:{}", info.port) && o != format!("http://localhost:{}", info.port) {
            return plain(StatusCode::FORBIDDEN, "wrong Origin");
        }
    }
    let q_token = query_param(req.uri().query(), "s");
    let via_query = q_token.as_deref().is_some_and(|t| same(t, &info.token));
    let via_cookie = cookie_token(req.headers()).is_some_and(|t| same(&t, &info.token));
    if !via_query && !via_cookie {
        return plain(
            StatusCode::UNAUTHORIZED,
            "This page needs the session link from Twinlet.",
        );
    }
    let path = req.uri().path().to_string();
    let mut resp = if path == "/rpc" {
        let (mut parts, _body) = req.into_parts();
        match WebSocketUpgrade::from_request_parts(&mut parts, &()).await {
            Ok(ws) => {
                let core = core.clone();
                axum::response::IntoResponse::into_response(ws.on_upgrade(move |socket| ws_conn(core, socket)))
            }
            Err(_) => plain(StatusCode::BAD_REQUEST, "/rpc speaks WebSocket"),
        }
    } else if req.method() != axum::http::Method::GET && req.method() != axum::http::Method::HEAD {
        plain(StatusCode::METHOD_NOT_ALLOWED, "read-only")
    } else if let Some(rest) = path.strip_prefix("/data/") {
        data_file(core, rest)
    } else {
        static_file(core, &path)
    };
    if via_query {
        let c = format!("{COOKIE}={}; HttpOnly; SameSite=Strict; Path=/", info.token);
        if let Ok(v) = HeaderValue::from_str(&c) {
            resp.headers_mut().append(header::SET_COOKIE, v);
        }
    }
    resp
}

fn content_type(path: &str) -> &'static str {
    match path.rsplit('.').next().unwrap_or("") {
        "html" => "text/html; charset=utf-8",
        "js" | "mjs" => "text/javascript; charset=utf-8",
        "css" => "text/css; charset=utf-8",
        "json" => "application/json",
        "geojson" => "application/geo+json",
        "svg" => "image/svg+xml",
        "png" => "image/png",
        "woff2" => "font/woff2",
        "woff" => "font/woff",
        "obj" | "mtl" | "txt" | "md" => "text/plain; charset=utf-8",
        "wasm" => "application/wasm",
        _ => "application/octet-stream",
    }
}

fn safe_rel(path: &str) -> Option<PathBuf> {
    let p = Path::new(path.trim_start_matches('/'));
    if p.components().all(|c| matches!(c, Component::Normal(_))) {
        Some(p.to_path_buf())
    } else {
        None
    }
}

fn bytes(status: StatusCode, ct: &str, data: Vec<u8>) -> Response<Body> {
    let mut r = Response::new(Body::from(data));
    *r.status_mut() = status;
    if let Ok(v) = HeaderValue::from_str(ct) {
        r.headers_mut().insert(header::CONTENT_TYPE, v);
    }
    r
}

fn static_file(core: &Core, path: &str) -> Response<Body> {
    let rel = if path == "/" || path.is_empty() {
        "index.html".to_string()
    } else {
        path.trim_start_matches('/').to_string()
    };
    let Some(rel) = safe_rel(&rel) else {
        return plain(StatusCode::NOT_FOUND, "not found");
    };
    let name = rel.to_string_lossy().to_string();
    if let Some(dir) = &core.opts.studio_dir {
        return match std::fs::read(dir.join(&rel)) {
            Ok(b) => bytes(StatusCode::OK, content_type(&name), b),
            Err(_) => plain(StatusCode::NOT_FOUND, "not found"),
        };
    }
    match STUDIO.get_file(&rel) {
        Some(f) => bytes(StatusCode::OK, content_type(&name), f.contents().to_vec()),
        None => plain(StatusCode::NOT_FOUND, "not found"),
    }
}

/// `/data/areas/<area_id>/<layer>.geojson` and `/data/models/<model_id>/model.obj|model.mtl`, read-only.
fn data_file(core: &Core, rest: &str) -> Response<Body> {
    let parts: Vec<&str> = rest.split('/').collect();
    let path = match parts.as_slice() {
        ["areas", id, file]
            if twinlet_proto::tlp::is_slug_id(id)
                && matches!(
                    *file,
                    "buildings.geojson" | "roads.geojson" | "water.geojson" | "green.geojson"
                ) =>
        {
            core.env.paths.area_dir(id).join(file)
        }
        ["models", id, file] if twinlet_proto::tlp::is_slug_id(id) && matches!(*file, "model.obj" | "model.mtl") => {
            core.env.paths.model_dir(id).join(file)
        }
        _ => return plain(StatusCode::NOT_FOUND, "not found"),
    };
    match std::fs::read(&path) {
        Ok(b) => bytes(StatusCode::OK, content_type(&path.to_string_lossy()), b),
        Err(_) => plain(StatusCode::NOT_FOUND, "not found"),
    }
}

async fn ws_conn(core: Arc<Core>, socket: WebSocket) {
    let (mut sink, mut stream) = socket.split();
    let (in_tx, in_rx) = mpsc::channel::<String>(64);
    let (out_tx, mut out_rx) = mpsc::channel::<String>(256);
    let writer = tokio::spawn(async move {
        while let Some(text) = out_rx.recv().await {
            if sink.send(WsMessage::Text(text.into())).await.is_err() {
                break;
            }
        }
        let _ = sink.close().await;
    });
    let reader = tokio::spawn(async move {
        while let Some(Ok(msg)) = stream.next().await {
            match msg {
                WsMessage::Text(t) => {
                    if in_tx.send(t.to_string()).await.is_err() {
                        break;
                    }
                }
                WsMessage::Close(_) => break,
                _ => {}
            }
        }
    });
    crate::control::serve(core, crate::control::Origin::Studio, in_rx, out_tx).await;
    reader.abort();
    let _ = writer.await;
}

// ---- browser ---------------------------------------------------------------------------------------------

/// Chromium-family executables, in order of preference.
const CHROMIUM_FAMILY: &[&str] = &[
    "chromium",
    "chromium-browser",
    "google-chrome-stable",
    "google-chrome",
    "brave",
    "brave-browser",
    "microsoft-edge-stable",
    "vivaldi-stable",
    "vivaldi",
    "opera",
    "helium-browser",
];

/// The Chromium-based browser `omarchy-launch-webapp` would use: the default browser when it is
/// Chromium-based, else Chromium. Only executables found on the daemon's `PATH` are used.
pub fn find_browser(core: &Core) -> Option<PathBuf> {
    let path = core.exec_path();
    let default_desktop = crate::util::find_exe("xdg-settings", &path).and_then(|x| {
        let out = std::process::Command::new(x)
            .args(["get", "default-web-browser"])
            .stderr(std::process::Stdio::null())
            .output()
            .ok()?;
        Some(String::from_utf8_lossy(&out.stdout).trim().to_string())
    });
    let chromium_like = |d: &str| {
        [
            "google-chrome",
            "brave-browser",
            "microsoft-edge",
            "opera",
            "vivaldi",
            "helium-browser",
            "chromium",
        ]
        .iter()
        .any(|p| d.starts_with(p))
    };
    let desktop = default_desktop
        .filter(|d| chromium_like(d))
        .unwrap_or_else(|| "chromium.desktop".into());
    // The Exec= of the desktop file, looked up by name on PATH only.
    let mut dirs: Vec<PathBuf> = Vec::new();
    if let Some(h) = std::env::var_os("HOME") {
        dirs.push(PathBuf::from(&h).join(".local/share/applications"));
        dirs.push(PathBuf::from(&h).join(".nix-profile/share/applications"));
    }
    dirs.push(PathBuf::from("/usr/share/applications"));
    for d in dirs {
        if let Ok(text) = std::fs::read_to_string(d.join(&desktop))
            && let Some(exec) = text.lines().find_map(|l| l.strip_prefix("Exec="))
            && let Some(bin) = exec.split_whitespace().next()
            && let Some(name) = Path::new(bin).file_name().and_then(|n| n.to_str())
            && let Some(p) = crate::util::find_exe(name, &path)
        {
            return Some(p);
        }
    }
    CHROMIUM_FAMILY.iter().find_map(|n| crate::util::find_exe(n, &path))
}

/// The command `studio.open` runs for `url`.
pub fn launch_command(core: &Core, url: &str) -> Result<(PathBuf, Vec<String>), ApiError> {
    let path = core.exec_path();
    let omarchy = crate::util::find_exe("omarchy-launch-webapp", &path).is_some();
    if omarchy {
        let browser = find_browser(core).ok_or_else(|| ApiError::new(ErrorCode::BrowserMissing))?;
        let profile = core.env.paths.browser_profile();
        let mut args = vec![
            format!("--app={url}"),
            format!("--user-data-dir={}", profile.display()),
            "--class=twinlet-studio".into(),
            "--no-first-run".into(),
            "--no-default-browser-check".into(),
        ];
        // `studio.rendering = "software"`: CPU rendering for machines where the default path misbehaves.
        // Nothing here ever selects a GPU.
        if core.cfg().software_rendering() {
            args.push("--use-angle=swiftshader".into());
        }
        return Ok((browser, args));
    }
    // Plain Linux (CR1): the default browser.
    if let Some(x) = crate::util::find_exe("xdg-open", &path) {
        return Ok((x, vec![url.to_string()]));
    }
    Err(ApiError::new(ErrorCode::BrowserMissing))
}

fn spawn_detached(exe: &Path, args: &[String]) -> Result<(), ApiError> {
    let mut cmd = tokio::process::Command::new(exe);
    cmd.args(args)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .process_group(0);
    let mut child = cmd
        .spawn()
        .map_err(|e| ApiError::internal(format!("cannot start {}: {e}", exe.display())))?;
    tokio::spawn(async move {
        let _ = child.wait().await;
    });
    Ok(())
}

/// Whether `url` is one of Twinlet's own links (`project.json` `urls.open_allowed`, by prefix). Only plain
/// https addresses without credentials or odd characters pass, so nothing else can be handed to a browser.
pub fn url_allowed(url: &str) -> bool {
    if !url.starts_with("https://")
        || url.contains('@')
        || url.chars().any(|c| c.is_whitespace() || c.is_control() || c == '\\')
    {
        return false;
    }
    twinlet_proto::contracts::project()["urls"]["open_allowed"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|v| v.as_str())
        .any(|p| {
            url.starts_with(p)
                && (p.ends_with('/') || url.len() == p.len() || matches!(url.as_bytes()[p.len()], b'/' | b'?' | b'#'))
        })
}

/// `system.open_url`: one of Twinlet's own links in the user's default browser (not the studio's profile).
pub async fn open_url(core: &Arc<Core>, q: SystemOpenUrlParams) -> Result<Json, ApiError> {
    if !url_allowed(&q.url) {
        return Err(ApiError::invalid_params(
            "Twinlet only opens its own links (the project, its credits and licences).",
        ));
    }
    let path = core.exec_path();
    let exe = crate::util::find_exe("xdg-open", &path).ok_or_else(|| ApiError::new(ErrorCode::BrowserMissing))?;
    spawn_detached(&exe, std::slice::from_ref(&q.url))?;
    crate::methods::ok(SystemOpenUrlResult { opened: true })
}

/// `studio.open`.
pub async fn open(core: &Arc<Core>, q: StudioOpenParams) -> Result<Json, ApiError> {
    // An open studio is reused, except when a view is asked for (no notification can switch the page to it).
    if core.presence.studios.load(std::sync::atomic::Ordering::SeqCst) > 0 && q.view.is_none() {
        if q.device_id.is_some() || q.context_id.is_some() {
            core.emit(twinlet_proto::api::Notification::MapFocus(
                twinlet_proto::api::MapFocusNotification {
                    camera: None,
                    device_id: q.device_id.clone(),
                    context_id: q.context_id.clone(),
                },
            ));
        }
        return crate::methods::ok(StudioOpenResult {
            opened: true,
            already_open: Some(true),
        });
    }
    let info = core
        .studio
        .read()
        .unwrap()
        .clone()
        .ok_or_else(|| ApiError::internal("the studio server is not running"))?;
    let mut url = format!("http://127.0.0.1:{}/?s={}", info.port, info.token);
    if let Some(v) = q.view {
        url.push_str(&format!("&view={}", v.as_str()));
    }
    if let Some(d) = &q.device_id {
        url.push_str(&format!("&device={}", percent_encode(d)));
    }
    if let Some(c) = &q.context_id {
        url.push_str(&format!("&context={}", percent_encode(c)));
    }
    let (exe, args) = launch_command(core, &url)?;
    spawn_detached(&exe, &args)?;
    crate::methods::ok(StudioOpenResult {
        opened: true,
        already_open: Some(false),
    })
}

/// The command line of a headless snapshot browser (separate so tests can check it exactly). The page is driven
/// over the DevTools protocol on a loopback port the browser picks, so the picture is taken when the map view says
/// it has loaded everything and painted (`window.__twinletSnapshot`), not after a guessed delay.
pub fn snapshot_command(browser: &Path, profile: &Path, width: i64, height: i64) -> Vec<String> {
    let _ = browser;
    vec![
        "--headless=new".into(),
        "--no-first-run".into(),
        "--no-default-browser-check".into(),
        "--disable-extensions".into(),
        "--hide-scrollbars".into(),
        "--mute-audio".into(),
        format!("--user-data-dir={}", profile.display()),
        format!("--window-size={width},{height}"),
        // Software WebGL: no GPU is used or selected, and the result does not depend on the machine's driver.
        "--use-angle=swiftshader".into(),
        "--enable-unsafe-swiftshader".into(),
        // Nothing but the loopback studio can be reached from the page, and the browser itself calls no service.
        "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1".into(),
        "--disable-background-networking".into(),
        "--disable-component-update".into(),
        "--disable-sync".into(),
        "--remote-debugging-address=127.0.0.1".into(),
        "--remote-debugging-port=0".into(),
        "about:blank".into(),
    ]
}

/// Drive the headless browser: open `url` at `width`×`height`, wait for the studio's snapshot flag, write a PNG.
/// Returns the camera the page ended up with (`window.__twinletSnapshotCamera`), when it said.
async fn cdp_snapshot(
    browser: &Path,
    args: &[String],
    url: &str,
    width: i64,
    height: i64,
    out: &Path,
) -> Result<Option<Camera>, String> {
    use base64::Engine;
    use tokio::io::AsyncBufReadExt;
    use tokio_tungstenite::tungstenite::Message as TMsg;

    let mut child = tokio::process::Command::new(browser)
        .args(args)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .map_err(|e| format!("cannot start {}: {e}", browser.display()))?;
    let stderr = child.stderr.take().ok_or("no stderr")?;
    let mut lines = tokio::io::BufReader::new(stderr).lines();
    let ws_url = tokio::time::timeout(Duration::from_secs(20), async {
        while let Ok(Some(l)) = lines.next_line().await {
            if let Some(i) = l.find("ws://127.0.0.1:") {
                return Some(l[i..].trim().to_string());
            }
        }
        None
    })
    .await
    .ok()
    .flatten()
    .ok_or("the headless browser did not start (no DevTools address)")?;
    // Keep draining stderr so the browser never blocks on a full pipe.
    tokio::spawn(async move { while let Ok(Some(_)) = lines.next_line().await {} });
    let (mut ws, _) = tokio_tungstenite::connect_async(ws_url.as_str())
        .await
        .map_err(|e| format!("cannot reach the headless browser: {e}"))?;
    let mut next = 0u64;
    let mut call = async |ws: &mut _, method: &str, params: Json, session: Option<&str>| -> Result<Json, String> {
        let ws: &mut tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>> = ws;
        next += 1;
        let id = next;
        let mut msg = json!({"id": id, "method": method, "params": params});
        if let Some(s) = session {
            msg["sessionId"] = json!(s);
        }
        ws.send(TMsg::Text(msg.to_string().into()))
            .await
            .map_err(|e| e.to_string())?;
        loop {
            let m = tokio::time::timeout(Duration::from_secs(30), ws.next())
                .await
                .map_err(|_| format!("{method}: no answer"))?
                .ok_or("the browser closed the connection")?
                .map_err(|e| e.to_string())?;
            if let TMsg::Text(t) = m
                && let Ok(v) = serde_json::from_str::<Json>(&t)
                && v["id"] == id
            {
                if let Some(e) = v.get("error") {
                    return Err(format!("{method}: {e}"));
                }
                return Ok(v["result"].clone());
            }
        }
    };
    let target = call(&mut ws, "Target.createTarget", json!({"url": "about:blank"}), None).await?;
    let tid = target["targetId"].as_str().ok_or("no target")?.to_string();
    let att = call(
        &mut ws,
        "Target.attachToTarget",
        json!({"targetId": tid, "flatten": true}),
        None,
    )
    .await?;
    let sid = att["sessionId"].as_str().ok_or("no session")?.to_string();
    let s = Some(sid.as_str());
    call(
        &mut ws,
        "Emulation.setDeviceMetricsOverride",
        json!({"width": width, "height": height, "deviceScaleFactor": 1, "mobile": false}),
        s,
    )
    .await?;
    call(&mut ws, "Page.navigate", json!({"url": url}), s).await?;
    let deadline = tokio::time::Instant::now() + Duration::from_secs(45);
    loop {
        let r = call(
            &mut ws,
            "Runtime.evaluate",
            json!({"expression": "window.__twinletSnapshot === 'ready'", "returnByValue": true}),
            s,
        )
        .await?;
        if r["result"]["value"] == json!(true) {
            break;
        }
        if tokio::time::Instant::now() > deadline {
            return Err("the map did not finish drawing within 45 s".into());
        }
        tokio::time::sleep(Duration::from_millis(250)).await;
    }
    let shot = call(&mut ws, "Page.captureScreenshot", json!({"format": "png"}), s).await?;
    let framed = call(
        &mut ws,
        "Runtime.evaluate",
        json!({"expression": "window.__twinletSnapshotCamera || null", "returnByValue": true}),
        s,
    )
    .await
    .ok()
    .and_then(|r| serde_json::from_value::<Camera>(r["result"]["value"].clone()).ok());
    let png = base64::engine::general_purpose::STANDARD
        .decode(shot["data"].as_str().ok_or("no picture")?)
        .map_err(|e| e.to_string())?;
    std::fs::write(out, png).map_err(|e| e.to_string())?;
    let _ = call(&mut ws, "Browser.close", json!({}), None).await;
    let _ = tokio::time::timeout(Duration::from_secs(5), child.wait()).await;
    let _ = child.start_kill();
    Ok(framed)
}

/// `map.snapshot`: headless browser against `/?snapshot=...`; no window, no focus change.
pub async fn snapshot(core: &Arc<Core>, q: MapSnapshotParams) -> Result<Json, ApiError> {
    let info = core
        .studio
        .read()
        .unwrap()
        .clone()
        .ok_or_else(|| ApiError::internal("the studio server is not running"))?;
    let browser = CHROMIUM_FAMILY
        .iter()
        .find_map(|n| crate::util::find_exe(n, &core.exec_path()))
        .ok_or_else(|| ApiError::new(ErrorCode::BrowserMissing))?;
    let width = q.width.unwrap_or(1024);
    let height = q.height.unwrap_or(640);
    // A device or a context is framed by the studio's own `fit` (the framing of Fly to selection: the whole
    // outline, its members and their labels, at the snapshot tilt), so only an explicit camera or the home view is
    // decided here. The ids are checked first so a wrong one is a clear error, not a picture of somewhere else.
    let camera = match (&q.camera, &q.device_id, &q.context_id) {
        (Some(c), _, _) => Some(c.clone()),
        (None, Some(d), _) => {
            core.device_rec(d)?;
            None
        }
        (None, None, Some(c)) => {
            core.store
                .context_get(c)
                .map_err(ApiError::internal)?
                .ok_or_else(|| ApiError::not_found("context", c))?;
            None
        }
        _ => crate::methods_space::map_home(core).map(|h| Camera {
            lat: h.lat,
            lon: h.lon,
            zoom: h.zoom.or(Some(16.0)),
            pitch: Some(50.0),
            bearing: Some(0.0),
        }),
    };
    let spec = json!({
        "camera": camera, "device_id": q.device_id, "context_id": q.context_id,
        "width": width, "height": height, "labels": q.labels.unwrap_or(true)
    });
    let url = format!(
        "http://127.0.0.1:{}/?s={}&snapshot={}",
        info.port,
        info.token,
        percent_encode(&spec.to_string())
    );
    let dir = core.env.paths.snapshots_dir();
    std::fs::create_dir_all(&dir).map_err(|e| ApiError::internal(e.to_string()))?;
    let out = dir.join(format!("{}.png", core.now()));
    let profile = core.env.paths.cache_dir.join("snapshot-profile");
    let args = snapshot_command(&browser, &profile, width, height);
    let framed = cdp_snapshot(&browser, &args, &url, width, height, &out)
        .await
        .map_err(ApiError::internal)?;
    let size = std::fs::metadata(&out).map(|m| m.len()).unwrap_or(0);
    if size == 0 {
        return Err(ApiError::internal("the headless browser wrote no picture"));
    }
    crate::methods::ok(MapSnapshotResult {
        path: out.display().to_string(),
        width,
        height,
        camera: framed.or(camera),
    })
}
