// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT

//! Checks of the bundled demo (`demo/`): contract validity, the replay files the simulators read,
//! geometry that puts every device in a context, the marketplace scanner's file-size limit, and the
//! labelling that says the data is recorded, replayed and credited (change request CR3).

use std::path::{Path, PathBuf};

use serde_json::Value;
use twinlet_geo::obj;
use twinlet_geo::osm::point_in_ring;
use twinlet_proto::schema;

fn demo() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../../demo")
}

fn json(p: &Path) -> Value {
    serde_json::from_slice(&std::fs::read(p).unwrap_or_else(|e| panic!("{}: {e}", p.display())))
        .unwrap_or_else(|e| panic!("{}: {e}", p.display()))
}

fn workspace() -> Value {
    json(&demo().join("workspace.json"))
}

#[test]
fn workspace_area_and_model_are_contract_valid() {
    let ws = workspace();
    schema::validate_def("Workspace", &ws).unwrap();
    for a in ws["areas"].as_array().unwrap() {
        let id = a["id"].as_str().unwrap();
        let meta = json(&demo().join("areas").join(id).join("meta.json"));
        schema::validate_def("Area", &meta).unwrap();
        assert_eq!(&meta, a, "workspace area metadata must equal areas/{id}/meta.json");
        let layers: Value = serde_json::from_str(twinlet_proto::contracts::VIEWER_LAYERS_SCHEMA_JSON).unwrap();
        for layer in meta["layers"].as_array().unwrap() {
            let layer = layer.as_str().unwrap();
            let v = schema::validator(&format!("demo-layers:{layer}"), &layers["$defs"][layer]).unwrap();
            let fc = json(&demo().join("areas").join(id).join(format!("{layer}.geojson")));
            let feats = fc["features"].as_array().unwrap();
            assert_eq!(feats.len() as i64, meta["counts"][layer].as_i64().unwrap());
            for f in feats {
                let errs: Vec<String> = v.iter_errors(f).map(|e| e.to_string()).collect();
                assert!(errs.is_empty(), "{layer} {}: {errs:?}", f["properties"]["id"]);
            }
        }
    }
    for m in ws["models"].as_array().unwrap() {
        let id = m["id"].as_str().unwrap();
        let dir = demo().join("models").join(id);
        let meta = json(&dir.join("meta.json"));
        schema::validate_def("ModelAsset", &meta).unwrap();
        assert_eq!(&meta, m);
        let text = std::fs::read_to_string(dir.join("model.obj")).unwrap();
        let mtl = std::fs::read_to_string(dir.join("model.mtl")).ok();
        let parsed = obj::parse(&text, obj::UpAxis::Z, 1.0, |_| mtl.clone()).unwrap();
        assert_eq!(parsed.triangles() as i64, meta["triangles"].as_i64().unwrap());
    }
    for inst in ws["model_instances"].as_array().unwrap() {
        assert!(
            ws["models"]
                .as_array()
                .unwrap()
                .iter()
                .any(|m| m["id"] == inst["model_id"])
        );
    }
}

#[test]
fn every_simulator_replays_a_recorded_file() {
    let ws = workspace();
    let devices = ws["devices"].as_array().unwrap();
    let sims = ws["sims"].as_array().unwrap();
    assert!(sims.len() >= 3, "a few Observatory sensors");
    for sim in sims {
        let id = sim["id"].as_str().unwrap();
        let dev = devices
            .iter()
            .find(|d| d["id"] == id)
            .unwrap_or_else(|| panic!("no device for sim {id}"));
        assert_eq!(dev["simulated"], true);
        assert_eq!(dev["kind"], "sim");
        for m in sim["metrics"].as_array().unwrap() {
            let sig = &m["signal"];
            assert_eq!(sig["kind"], "replay");
            let file = demo().join(sig["file"].as_str().unwrap());
            let text = std::fs::read_to_string(&file).unwrap_or_else(|e| panic!("{}: {e}", file.display()));
            let mut lines = text.lines();
            let header: Vec<&str> = lines.next().unwrap().split(',').collect();
            assert_eq!(header[0], "ts");
            let col = header
                .iter()
                .position(|h| *h == sig["column"].as_str().unwrap())
                .unwrap_or_else(|| panic!("{} has no column {}", file.display(), sig["column"]));
            let rows: Vec<&str> = lines.collect();
            assert_eq!(rows.len(), 96, "one recorded day in 15-minute steps");
            for r in rows {
                let cells: Vec<&str> = r.split(',').collect();
                assert!(cells[0].starts_with("2026-11-30T") && cells[0].ends_with('Z'));
                let v: f64 = cells[col].parse().unwrap();
                assert!(v.is_finite() && v > -50.0 && v < 2000.0, "{r}");
            }
            // The device declares the same metric.
            assert!(dev["metrics"].as_array().unwrap().iter().any(|d| d["key"] == m["key"]));
        }
    }
}

#[test]
fn devices_sit_in_the_area_and_every_context_has_devices() {
    let ws = workspace();
    let bbox = ws["areas"][0]["bbox"]
        .as_array()
        .unwrap()
        .iter()
        .map(|x| x.as_f64().unwrap())
        .collect::<Vec<_>>();
    let devices = ws["devices"].as_array().unwrap();
    for d in devices {
        let (lat, lon) = (
            d["position"]["lat"].as_f64().unwrap(),
            d["position"]["lon"].as_f64().unwrap(),
        );
        assert!(
            lon > bbox[0] && lon < bbox[2] && lat > bbox[1] && lat < bbox[3],
            "{} outside the area",
            d["id"]
        );
    }
    for c in ws["contexts"].as_array().unwrap() {
        let ring: Vec<[f64; 2]> = c["footprint"]["coordinates"][0]
            .as_array()
            .unwrap()
            .iter()
            .map(|p| [p[0].as_f64().unwrap(), p[1].as_f64().unwrap()])
            .collect();
        let inside = devices
            .iter()
            .filter(|d| {
                point_in_ring(
                    [
                        d["position"]["lon"].as_f64().unwrap(),
                        d["position"]["lat"].as_f64().unwrap(),
                    ],
                    &ring,
                )
            })
            .count();
        assert!(inside >= 1, "context {} has no device inside", c["id"]);
    }
    let ctx_ids: Vec<&Value> = ws["contexts"].as_array().unwrap().iter().map(|c| &c["id"]).collect();
    for r in ws["rules"].as_array().unwrap() {
        let scope = &r["scope"];
        if let Some(c) = scope.get("context_id") {
            assert!(ctx_ids.contains(&c), "rule {} names an unknown context", r["id"]);
        } else {
            assert!(
                devices.iter().any(|d| d["id"] == scope["device_id"]),
                "rule {} names an unknown device",
                r["id"]
            );
        }
    }
    let home = &ws["home"];
    let (lat, lon) = (home["lat"].as_f64().unwrap(), home["lon"].as_f64().unwrap());
    assert!(lon > bbox[0] && lon < bbox[2] && lat > bbox[1] && lat < bbox[3]);
}

#[test]
fn demo_is_labelled_and_credited() {
    let ws = workspace();
    let attribution = ws["areas"][0]["attribution"].as_str().unwrap();
    for needle in [
        "© OpenStreetMap contributors",
        "Urban Observatory",
        "Newcastle University",
        "CC BY 4.0",
        "recorded",
        "not live",
    ] {
        assert!(attribution.contains(needle), "area attribution lacks {needle:?}");
    }
    for d in ws["devices"].as_array().unwrap() {
        let notes = d["notes"].as_str().unwrap();
        assert!(
            notes.contains("Demo: recorded public data, replayed. Not live."),
            "{}",
            d["id"]
        );
        assert!(
            notes.contains("CC BY 4.0") && notes.contains("not affiliated"),
            "{}",
            d["id"]
        );
    }
    let notice = std::fs::read_to_string(demo().join("NOTICE")).unwrap();
    for needle in [
        "CC BY 4.0",
        "Urban Observatory",
        "Newcastle University",
        "not affiliated",
        "ODbL",
        "10.17634/154300-19",
    ] {
        assert!(notice.contains(needle), "NOTICE lacks {needle:?}");
    }
    let meta = json(&demo().join("demo.json"));
    assert_eq!(meta["chip"], "Demo: recorded public data, replayed. Not live.");
    assert_eq!(meta["recorded"]["date"], "2026-11-30");
    let obs = json(&demo().join("sources/observatory.json"));
    assert_eq!(obs["licence"], "CC BY 4.0");
    for s in obs["sensors"].as_array().unwrap() {
        assert!(
            s["source_url"]
                .as_str()
                .unwrap()
                .starts_with("https://api.v2.urbanobservatory.ac.uk/sensors/")
        );
    }
}

#[test]
fn every_demo_file_fits_the_marketplace_scanner() {
    let mut total = 0u64;
    let mut stack = vec![demo()];
    while let Some(d) = stack.pop() {
        for e in std::fs::read_dir(&d).unwrap().flatten() {
            let p = e.path();
            let md = std::fs::symlink_metadata(&p).unwrap();
            assert!(!md.file_type().is_symlink(), "{} is a symlink", p.display());
            if md.is_dir() {
                stack.push(p);
            } else {
                assert!(
                    md.len() <= 512 * 1024,
                    "{} is {} bytes (limit 512 KiB)",
                    p.display(),
                    md.len()
                );
                total += md.len();
            }
        }
    }
    assert!(total < 2 * 1024 * 1024, "demo/ is {total} bytes");
}
