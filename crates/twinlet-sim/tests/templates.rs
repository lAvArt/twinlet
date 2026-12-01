// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT

//! Every template manifest matches `$defs/Template`, its id is its folder, its main file exists, and
//! the metrics/commands it declares are the ones the sketch declares.

use std::path::Path;

const ALL: &[&str] = &[
    "blink-report",
    "print-values",
    "dht-climate",
    "button-door",
    "analog-light",
    "relay-switch",
    "pi-cpu-temp",
    "pi-gpio-led",
    "blank",
];

#[test]
fn template_manifests_are_valid_and_match_their_sketches() {
    let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../templates");
    let mut found: Vec<String> = std::fs::read_dir(&root)
        .unwrap()
        .filter_map(|e| e.ok())
        .filter(|e| e.path().join("template.json").exists())
        .map(|e| e.file_name().to_string_lossy().into_owned())
        .collect();
    found.sort();
    let mut want: Vec<String> = ALL.iter().map(|s| s.to_string()).collect();
    want.sort();
    assert_eq!(found, want);
    for id in ALL {
        let dir = root.join(id);
        let v: serde_json::Value =
            serde_json::from_str(&std::fs::read_to_string(dir.join("template.json")).unwrap()).unwrap();
        twinlet_proto::schema::validate_def("Template", &v).unwrap_or_else(|e| panic!("{id}: {e}"));
        assert_eq!(v["id"], *id);
        let python = v["kind"] == "python";
        let main = if python {
            dir.join("agent.py")
        } else {
            dir.join(format!("{id}.ino"))
        };
        let src =
            std::fs::read_to_string(&main).unwrap_or_else(|_| panic!("{id}: main file {} missing", main.display()));
        for m in v["metrics"].as_array().into_iter().flatten() {
            let k = m["key"].as_str().unwrap();
            // print-values prints `key=value` text instead of declaring metrics.
            let needle = if *id == "print-values" {
                format!("{k}=")
            } else {
                format!("\"{k}\"")
            };
            assert!(src.contains(&needle), "{id}: metric {k} not in the sketch");
        }
        for c in v["commands"].as_array().into_iter().flatten() {
            let n = c["name"].as_str().unwrap();
            if *id != "print-values" {
                assert!(src.contains(&format!("\"{n}\"")), "{id}: command {n} not in the sketch");
            }
        }
        if !python && *id != "print-values" {
            assert!(src.contains("#include <Twinlet.h>"), "{id}");
        }
    }
}
