// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT

//! Real compile with the installed arduino-cli (ignored by default; it needs the ESP32 core). Run:
//!
//! ```text
//! TWINLET_ARDUINO_CLI=~/.local/share/mise/installs/arduino-cli/1.6.0/arduino-cli \
//!   cargo test -p twinlet-forge -- --ignored real_compile
//! ```
//!
//! Compiling only: nothing is uploaded and no port is touched. Twinlet's own sketchbook and build cache are under
//! a temporary TWINLET_HOME; the board support comes from the user's existing arduino-cli data folder (read).

use std::sync::Arc;

use serde_json::json;
use twinlet_proto::model::Provision;
use twinlet_proto::{CallCtx, CancellationToken, Env, PortLease, Service};

#[tokio::test]
#[ignore = "needs arduino-cli and the esp32:esp32 core (set TWINLET_ARDUINO_CLI)"]
async fn real_compile_of_the_fixture_sketch_for_esp32() {
    let home = tempfile::tempdir().unwrap();
    let env = Arc::new(Env::for_test(home.path()));
    let serial = twinlet_serial::service(env.clone());
    let ports: Arc<dyn PortLease> = serial;
    let forge = twinlet_forge::service(env.clone(), ports);
    let ctx = CallCtx::for_test(Env::for_test(home.path()));
    forge
        .call(
            "sketch.create",
            json!({"id": "sketch-fixture", "template": "blank"}),
            &ctx,
        )
        .await
        .unwrap();
    forge
        .call("sketch.write", json!({"sketch_id": "sketch-fixture", "content": include_str!("fixtures/sketch-fixture/sketch-fixture.ino")}), &ctx)
        .await
        .unwrap();
    let r = forge
        .call(
            "sketch.compile",
            json!({"sketch_id": "sketch-fixture", "board": "esp32:esp32:esp32"}),
            &ctx,
        )
        .await
        .unwrap();
    twinlet_proto::schema::validate_result("sketch.compile", &r).unwrap();
    println!("{}", serde_json::to_string_pretty(&r).unwrap());
    assert_eq!(r["ok"], true, "{r:#}");
    assert!(r["size_bytes"].as_i64().unwrap() > 100_000);
    assert_eq!(r["diagnostics"], json!([]));

    // With a provision (fake key and Wi-Fi), through the same build path: secrets are baked into the build but
    // never appear in the output, and the generated header does not outlive the build.
    let store = twinlet_forge::sketch::Store::new(&env.paths);
    let cli = forge.cli().expect("arduino-cli");
    let prov = Provision {
        device_id: "fixture".into(),
        host: Some("".into()),
        port: 4810,
        token: "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8".into(),
        wifi_ssid: Some("lab".into()),
        wifi_pass: Some("not-a-real-password".into()),
    };
    let cat = twinlet_serial::Catalog::embedded();
    let built = twinlet_forge::compile::compile(
        &store,
        &cli,
        &cat,
        &env.paths.cache_dir,
        "sketch-fixture",
        "esp32:esp32:esp32",
        Some(&prov),
        None,
        &CancellationToken::new(),
        &[],
    )
    .await
    .unwrap();
    assert!(built.result.ok);
    let text = serde_json::to_string(&built.result).unwrap();
    assert!(!text.contains("not-a-real-password") && !text.contains(&prov.token));
    assert!(!built.src_dir.join("twinlet_config.h").exists());
    assert!(built.out_dir.join("sketch-fixture.ino.bin").exists());
}

#[tokio::test]
#[ignore = "needs arduino-cli and the esp32:esp32 core (set TWINLET_ARDUINO_CLI)"]
async fn real_compile_of_the_blink_report_template_for_esp32s3() {
    let home = tempfile::tempdir().unwrap();
    let env = Arc::new(Env::for_test(home.path()));
    let serial = twinlet_serial::service(env.clone());
    let ports: Arc<dyn PortLease> = serial;
    let forge = twinlet_forge::service(env.clone(), ports);
    let ctx = CallCtx::for_test(Env::for_test(home.path()));
    let s = forge
        .call(
            "sketch.create",
            json!({"id": "blink", "template": "blink-report"}),
            &ctx,
        )
        .await
        .unwrap();
    println!("files: {}", s["sketch"]["files"]);
    let r = forge
        .call(
            "sketch.compile",
            json!({"sketch_id": "blink", "board": "esp32:esp32:esp32s3"}),
            &ctx,
        )
        .await
        .unwrap();
    println!("{}", serde_json::to_string_pretty(&r).unwrap());
    twinlet_proto::schema::validate_result("sketch.compile", &r).unwrap();
    assert_eq!(r["ok"], true, "{r:#}");
}
