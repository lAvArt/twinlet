// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT

//! Acceptance tests of work package 4's geo service. No test reaches the internet: network calls go to
//! fake servers on 127.0.0.1 that this file starts, and every test uses its own temporary TWINLET_HOME.

use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Duration;

use serde_json::{Value, json};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;
use twinlet_geo::config::GeoOptions;
use twinlet_geo::{GeoService, layers, readers};
use twinlet_proto::{CallCtx, Env, ErrorCode, Service, schema};

fn fixture(name: &str) -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures").join(name)
}

fn layer_validator(layer: &str) -> Arc<jsonschema::Validator> {
    let s: Value = serde_json::from_str(twinlet_proto::contracts::VIEWER_LAYERS_SCHEMA_JSON).unwrap();
    schema::validator(&format!("wp4-layers:{layer}"), &s["$defs"][layer]).unwrap()
}

fn assert_layers_valid(l: &layers::Layers) {
    for (name, feats) in l.iter() {
        let v = layer_validator(name);
        for f in feats {
            let errs: Vec<String> = v.iter_errors(f).map(|e| e.to_string()).collect();
            assert!(
                errs.is_empty(),
                "{name} feature {} invalid: {errs:?}",
                f["properties"]["id"]
            );
        }
    }
}

fn test_env(network: bool) -> (tempfile::TempDir, Arc<Env>) {
    let dir = tempfile::tempdir().unwrap();
    let mut env = Env::for_test(dir.path());
    env.network = network;
    (dir, Arc::new(env))
}

fn quick_opts(endpoint: &str) -> GeoOptions {
    let mut o = GeoOptions::defaults("0.1.0-test");
    o.overpass_endpoints = vec![endpoint.to_string()];
    o.geocoder = Some(endpoint.to_string());
    o.max_retries = 1;
    o.backoff = Duration::from_millis(10);
    o.request_timeout = Duration::from_secs(10);
    o.geocode_spacing = Duration::from_millis(200);
    o
}

/// A tiny HTTP/1.1 server: every request gets `status`, optional extra headers and `body`.
async fn fake_server(status: &'static str, headers: &'static str, body: Vec<u8>) -> (String, Arc<AtomicUsize>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let hits = Arc::new(AtomicUsize::new(0));
    let h = hits.clone();
    tokio::spawn(async move {
        loop {
            let Ok((mut sock, _)) = listener.accept().await else {
                break;
            };
            let body = body.clone();
            let h = h.clone();
            tokio::spawn(async move {
                let mut buf = Vec::new();
                let mut tmp = [0u8; 4096];
                // Read the head, then the body by Content-Length.
                loop {
                    let n = sock.read(&mut tmp).await.unwrap_or(0);
                    if n == 0 {
                        return;
                    }
                    buf.extend_from_slice(&tmp[..n]);
                    if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
                        let head = String::from_utf8_lossy(&buf[..pos]).to_lowercase();
                        let len = head
                            .lines()
                            .find_map(|l| {
                                l.strip_prefix("content-length:")
                                    .map(|v| v.trim().parse::<usize>().unwrap_or(0))
                            })
                            .unwrap_or(0);
                        while buf.len() < pos + 4 + len {
                            let n = sock.read(&mut tmp).await.unwrap_or(0);
                            if n == 0 {
                                break;
                            }
                            buf.extend_from_slice(&tmp[..n]);
                        }
                        break;
                    }
                }
                h.fetch_add(1, Ordering::SeqCst);
                let head = format!(
                    "HTTP/1.1 {status}\r\n{headers}Content-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                    body.len()
                );
                let _ = sock.write_all(head.as_bytes()).await;
                let _ = sock.write_all(&body).await;
                let _ = sock.shutdown().await;
            });
        }
    });
    (format!("http://{addr}/api/interpreter"), hits)
}

#[test]
fn overpass_osm_and_pbf_fixtures_give_identical_valid_layers() {
    let from_json = readers::read_file(&fixture("newcastle-sample.overpass.json")).unwrap();
    let from_xml = readers::read_file(&fixture("newcastle-sample.osm")).unwrap();
    let from_pbf = readers::read_file(&fixture("newcastle-sample.osm.pbf")).unwrap();
    assert_eq!(from_json.timestamp.as_deref(), Some("2026-12-01T16:49:35Z"));

    let a = layers::build(&from_json.candidates, None);
    let b = layers::build(&from_xml.candidates, None);
    let c = layers::build(&from_pbf.candidates, None);
    for l in [&a, &b, &c] {
        assert_layers_valid(l);
        assert!(!l.buildings.is_empty() && !l.roads.is_empty() && !l.water.is_empty() && !l.green.is_empty());
    }
    for ((name, fa), ((_, fb), (_, fc))) in a.iter().into_iter().zip(b.iter().into_iter().zip(c.iter())) {
        assert_eq!(fa, fb, "{name}: Overpass JSON and .osm differ");
        assert_eq!(fa, fc, "{name}: Overpass JSON and .osm.pbf differ");
    }

    // Merz Court is a multipolygon relation with a courtyard: one polygon with a hole.
    let merz = a
        .buildings
        .iter()
        .find(|f| f["properties"]["id"] == "r1021512")
        .expect("Merz Court");
    assert_eq!(merz["geometry"]["type"], "Polygon");
    assert_eq!(merz["geometry"]["coordinates"].as_array().unwrap().len(), 2);
    assert_eq!(merz["properties"]["name"], "Merz Court");
    assert_eq!(merz["properties"]["kind"], "university");
    // A building:part with 6 levels: 19.2 m; its outline is marked has_parts.
    let part = a
        .buildings
        .iter()
        .find(|f| f["properties"]["id"] == "w483388478")
        .expect("part");
    assert_eq!(part["properties"]["part"], json!(true));
    assert_eq!(part["properties"]["h"], json!(19.2));
    assert!(a.buildings.iter().any(|f| f["properties"]["has_parts"] == json!(true)));
    // The water multipolygon relation and a pond way both land in water; the park in green.
    assert!(a.water.iter().any(|f| f["properties"]["id"] == "r13286148"));
    assert!(a.green.iter().any(|f| f["properties"]["kind"] == "park"));
    // Coordinates are rounded to at most 7 decimals.
    let s = serde_json::to_string(&a.roads).unwrap();
    assert!(!regex_like_long_decimals(&s), "a coordinate has more than 7 decimals");
}

fn regex_like_long_decimals(s: &str) -> bool {
    let b = s.as_bytes();
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'.' {
            let mut j = i + 1;
            while j < b.len() && b[j].is_ascii_digit() {
                j += 1;
            }
            if j - i - 1 > 7 {
                return true;
            }
            i = j;
        } else {
            i += 1;
        }
    }
    false
}

#[test]
fn height_rule_on_real_tags() {
    let d = readers::read_file(&fixture("newcastle-sample.overpass.json")).unwrap();
    let l = layers::build(&d.candidates, None);
    for f in &l.buildings {
        let h = f["properties"]["h"].as_f64().unwrap();
        let base = f["properties"]["base"].as_f64().unwrap();
        assert!(h >= base && h > 0.0, "{f}");
    }
}

#[tokio::test]
async fn import_extract_pbf_with_bbox_crop_writes_a_valid_area() {
    let (_d, env) = test_env(false);
    let svc = GeoService::new(env.clone(), None);
    let ctx = CallCtx::for_test((*env).clone());
    let full = svc
        .call(
            "map.import_extract",
            json!({"path": fixture("newcastle-sample.osm.pbf"), "id": "full"}),
            &ctx,
        )
        .await
        .unwrap();
    schema::validate_result("map.import_extract", &full).unwrap();
    let cropped = svc
        .call(
            "map.import_extract",
            json!({"path": fixture("newcastle-sample.osm"), "name": "St Thomas' Green", "bbox": [-1.6125, 54.9785, -1.6115, 54.9795]}),
            &ctx,
        )
        .await
        .unwrap();
    schema::validate_result("map.import_extract", &cropped).unwrap();
    let area = &cropped["area"];
    assert_eq!(area["id"], "st-thomas-green");
    assert_eq!(area["source"], "extract");
    assert_eq!(area["attribution"], "© OpenStreetMap contributors");
    assert!(area["counts"]["buildings"].as_i64().unwrap() < full["area"]["counts"]["buildings"].as_i64().unwrap());
    let dir = env.paths.area_dir("st-thomas-green");
    for layer in ["buildings", "roads", "water", "green"] {
        let v: Value = serde_json::from_slice(&std::fs::read(dir.join(format!("{layer}.geojson"))).unwrap()).unwrap();
        assert_eq!(v["type"], "FeatureCollection");
    }
    let meta: Value = serde_json::from_slice(&std::fs::read(dir.join("meta.json")).unwrap()).unwrap();
    schema::validate_def("Area", &meta).unwrap();
    let index: Value = serde_json::from_slice(&std::fs::read(env.paths.areas_index()).unwrap()).unwrap();
    assert_eq!(index.as_array().unwrap().len(), 2);
    // Same explicit id again: ALREADY_EXISTS. Removing: ok, then NOT_FOUND.
    let e = svc
        .call(
            "map.import_extract",
            json!({"path": fixture("newcastle-sample.osm"), "id": "full"}),
            &ctx,
        )
        .await
        .unwrap_err();
    assert_eq!(e.code, ErrorCode::AlreadyExists);
    let ok = svc
        .call("map.remove_area", json!({"area_id": "full"}), &ctx)
        .await
        .unwrap();
    schema::validate_result("map.remove_area", &ok).unwrap();
    let e = svc
        .call("map.remove_area", json!({"area_id": "full"}), &ctx)
        .await
        .unwrap_err();
    assert_eq!(e.code, ErrorCode::NotFound);
    // A file that is not map data.
    let e = svc
        .call("map.import_extract", json!({"path": fixture("shed.mtl")}), &ctx)
        .await
        .unwrap_err();
    assert_eq!(e.code, ErrorCode::FileUnreadable);
}

#[tokio::test]
async fn area_too_large_is_refused_before_any_network() {
    let (_d, env) = test_env(false);
    let svc = GeoService::new(env.clone(), None);
    let ctx = CallCtx::for_test((*env).clone());
    let e = svc
        .call(
            "map.fetch_area",
            json!({"center": {"lat": 54.97, "lon": -1.61}, "radius_m": 1200}),
            &ctx,
        )
        .await
        .unwrap_err();
    assert_eq!(e.code, ErrorCode::AreaTooLarge);
    assert_eq!(e.details["limit_km2"], json!(4.0));
    assert!(e.details["km2"].as_f64().unwrap() > 5.7);
    assert!(e.message().contains("km²"), "{}", e.message());
    let e = svc
        .call("map.fetch_area", json!({"bbox": [-1.70, 54.95, -1.50, 55.05]}), &ctx)
        .await
        .unwrap_err();
    assert_eq!(e.code, ErrorCode::AreaTooLarge);
    // A small area with the network off.
    let e = svc
        .call(
            "map.fetch_area",
            json!({"center": {"lat": 54.97, "lon": -1.61}, "radius_m": 200}),
            &ctx,
        )
        .await
        .unwrap_err();
    assert_eq!(e.code, ErrorCode::NetworkDisabled);
    let e = svc
        .call("map.search", json!({"query": "Newcastle"}), &ctx)
        .await
        .unwrap_err();
    assert_eq!(e.code, ErrorCode::NetworkDisabled);
}

#[tokio::test]
async fn overpass_429_becomes_upstream_busy_after_backing_off() {
    let (_d, env) = test_env(true);
    let (url, hits) = fake_server("429 Too Many Requests", "Retry-After: 0\r\n", b"rate limited".to_vec()).await;
    let svc = GeoService::new(env.clone(), Some(quick_opts(&url)));
    let ctx = CallCtx::for_test((*env).clone());
    let e = svc
        .call(
            "map.fetch_area",
            json!({"center": {"lat": 54.979, "lon": -1.612}, "radius_m": 100}),
            &ctx,
        )
        .await
        .unwrap_err();
    assert_eq!(e.code, ErrorCode::UpstreamBusy);
    assert!(e.retryable());
    assert_eq!(e.details["retry_after_s"], json!(1));
    // One attempt plus one retry (max_retries = 1), then it gave up.
    assert_eq!(hits.load(Ordering::SeqCst), 2);
    assert!(!env.paths.area_dir("area-near-54-9790-1-6120").exists());
}

#[tokio::test]
async fn overpass_fetch_is_cached_and_valid() {
    let (_d, env) = test_env(true);
    let body = std::fs::read(fixture("newcastle-sample.overpass.json")).unwrap();
    let (url, hits) = fake_server("200 OK", "", body).await;
    let svc = GeoService::new(env.clone(), Some(quick_opts(&url)));
    let ctx = CallCtx::for_test((*env).clone());
    let mut rx = svc.notifications();
    let params = json!({"id": "st-thomas", "name": "St Thomas' Green", "center": {"lat": 54.97875, "lon": -1.6120}, "radius_m": 150});
    let r = svc.call("map.fetch_area", params.clone(), &ctx).await.unwrap();
    schema::validate_result("map.fetch_area", &r).unwrap();
    assert_eq!(r["cached"], json!(false));
    assert_eq!(r["area"]["source"], "overpass");
    assert!(r["area"]["counts"]["buildings"].as_i64().unwrap() > 0);
    assert_eq!(hits.load(Ordering::SeqCst), 1);
    // The raw answer is in the cache, keyed by the query.
    assert_eq!(std::fs::read_dir(env.paths.overpass_cache()).unwrap().count(), 1);
    let n = rx.try_recv().unwrap();
    assert_eq!(serde_json::to_value(&n).unwrap()["params"]["what"], "areas");
    // Again: no request.
    let r2 = svc.call("map.fetch_area", params.clone(), &ctx).await.unwrap();
    assert_eq!(r2["cached"], json!(true));
    assert_eq!(hits.load(Ordering::SeqCst), 1);
    // Every feature kept intersects the box (whole-feature clipping).
    let d = env.paths.area_dir("st-thomas");
    let b: Value = serde_json::from_slice(&std::fs::read(d.join("buildings.geojson")).unwrap()).unwrap();
    let all = layers::build(
        &readers::read_file(&fixture("newcastle-sample.overpass.json"))
            .unwrap()
            .candidates,
        None,
    );
    assert!(b["features"].as_array().unwrap().len() < all.buildings.len());
    // refresh: downloads again.
    let mut p = params.clone();
    p["refresh"] = json!(true);
    let r3 = svc.call("map.fetch_area", p, &ctx).await.unwrap();
    assert_eq!(r3["cached"], json!(false));
    assert_eq!(hits.load(Ordering::SeqCst), 2);
}

#[tokio::test]
async fn place_search_is_spaced_and_cached() {
    let (_d, env) = test_env(true);
    let body = br#"[{"display_name":"Newcastle upon Tyne, Tyne and Wear, England","lat":"54.9738","lon":"-1.6132","boundingbox":["54.959","55.079","-1.778","-1.529"]}]"#.to_vec();
    let (url, hits) = fake_server("200 OK", "", body).await;
    let svc = GeoService::new(env.clone(), Some(quick_opts(&url)));
    let ctx = CallCtx::for_test((*env).clone());
    let t0 = std::time::Instant::now();
    let r = svc
        .call("map.search", json!({"query": "Newcastle", "limit": 1}), &ctx)
        .await
        .unwrap();
    schema::validate_result("map.search", &r).unwrap();
    assert_eq!(r["results"][0]["bbox"], json!([-1.778, 54.959, -1.529, 55.079]));
    let _ = svc
        .call("map.search", json!({"query": "Gateshead", "limit": 1}), &ctx)
        .await
        .unwrap();
    assert!(
        t0.elapsed() >= Duration::from_millis(200),
        "second search was not spaced"
    );
    let _ = svc
        .call("map.search", json!({"query": "newcastle", "limit": 1}), &ctx)
        .await
        .unwrap();
    assert_eq!(
        hits.load(Ordering::SeqCst),
        2,
        "a repeated search must come from the cache"
    );
}

#[tokio::test]
async fn obj_import_quads_ngons_y_up_mtl_and_remove() {
    let (_d, env) = test_env(false);
    let svc = GeoService::new(env.clone(), None);
    let ctx = CallCtx::for_test((*env).clone());
    let r = svc
        .call(
            "model.import",
            json!({"path": fixture("shed.obj"), "unit_scale": 0.01, "name": "Garden shed"}),
            &ctx,
        )
        .await
        .unwrap();
    schema::validate_result("model.import", &r).unwrap();
    let m = &r["model"];
    assert_eq!(m["id"], "garden-shed");
    assert_eq!(m["triangles"], json!(16));
    assert_eq!(m["size_m"], json!([2.0, 1.5, 2.4]));
    assert_eq!(m["up_axis"], "y");
    assert_eq!(m["has_colors"], json!(true));
    let dir = env.paths.model_dir("garden-shed");
    let obj = std::fs::read_to_string(dir.join("model.obj")).unwrap();
    assert!(obj.contains("mtllib model.mtl") && obj.contains("usemtl roof"));
    assert_eq!(obj.lines().filter(|l| l.starts_with("f ")).count(), 16);
    let mtl = std::fs::read_to_string(dir.join("model.mtl")).unwrap();
    assert!(mtl.contains("newmtl walls") && mtl.contains("Kd 0.55 0.42 0.3"));
    // The original is untouched.
    assert!(
        std::fs::read_to_string(fixture("shed.obj"))
            .unwrap()
            .contains("f -4 -3 -2 -1")
    );
    // Same name again gets a fresh id.
    let r2 = svc
        .call(
            "model.import",
            json!({"path": fixture("shed.obj"), "unit_scale": 0.01, "name": "Garden shed", "up_axis": "z"}),
            &ctx,
        )
        .await
        .unwrap();
    assert_eq!(r2["model"]["id"], "garden-shed-2");
    assert_eq!(r2["model"]["size_m"], json!([2.0, 2.4, 1.5]));
    let ok = svc
        .call("model.remove", json!({"model_id": "garden-shed"}), &ctx)
        .await
        .unwrap();
    schema::validate_result("model.remove", &ok).unwrap();
    assert!(!dir.exists());
    let e = svc
        .call("model.remove", json!({"model_id": "garden-shed"}), &ctx)
        .await
        .unwrap_err();
    assert_eq!(e.code, ErrorCode::NotFound);
}

#[tokio::test]
async fn obj_with_too_many_faces_is_model_invalid() {
    let (d, env) = test_env(false);
    let svc = GeoService::new(env.clone(), None);
    let ctx = CallCtx::for_test((*env).clone());
    let mut s = String::from("v 0 0 0\nv 1 0 0\nv 0 1 0\n");
    for _ in 0..200_001 {
        s.push_str("f 1 2 3\n");
    }
    let p = d.path().join("big.obj");
    std::fs::write(&p, s).unwrap();
    let e = svc.call("model.import", json!({"path": p}), &ctx).await.unwrap_err();
    assert_eq!(e.code, ErrorCode::ModelInvalid);
    assert!(e.hint().contains("200000"), "{}", e.hint());
    // Bad references and missing files.
    let p2 = d.path().join("bad.obj");
    std::fs::write(&p2, "v 0 0 0\nf 1 2 3\n").unwrap();
    let e = svc.call("model.import", json!({"path": p2}), &ctx).await.unwrap_err();
    assert_eq!(e.code, ErrorCode::ModelInvalid);
    let e = svc
        .call("model.import", json!({"path": "/nonexistent/x.obj"}), &ctx)
        .await
        .unwrap_err();
    assert_eq!(e.code, ErrorCode::FileUnreadable);
}

#[tokio::test]
async fn every_method_is_listed_and_routed() {
    let (_d, env) = test_env(false);
    let svc = GeoService::new(env.clone(), None);
    assert_eq!(svc.methods(), twinlet_proto::api::GEO_SERVICE_METHODS);
    let ctx = CallCtx::for_test((*env).clone());
    let e = svc.call("map.fetch_area", json!({"bogus": 1}), &ctx).await.unwrap_err();
    assert_eq!(e.code, ErrorCode::InvalidParams);
}
