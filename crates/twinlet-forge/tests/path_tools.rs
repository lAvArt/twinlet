// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT

//! A fake `arduino-cli` and a fake `ssh` found on `PATH`, the way a user's machine provides them. This file is its
//! own test process because it changes `PATH`.

use std::sync::Arc;

use serde_json::json;
use twinlet_proto::{CallCtx, Env, ErrorCode, PortLease, Service};

fn exe(dir: &std::path::Path, name: &str, body: &str) {
    use std::os::unix::fs::PermissionsExt;
    let p = dir.join(name);
    std::fs::write(&p, body).unwrap();
    std::fs::set_permissions(&p, std::fs::Permissions::from_mode(0o755)).unwrap();
}

#[tokio::test]
async fn tools_on_path_status_and_ssh_check() {
    let bin = tempfile::tempdir().unwrap();
    exe(bin.path(), "arduino-cli", include_str!("fixtures/fake-arduino-cli.sh"));
    // ssh: `pi@garden.local` answers with Python and the architecture; `down.local` fails like ssh does.
    exe(
        bin.path(),
        "ssh",
        "#!/usr/bin/env bash\necho \"$@\" >> \"$(dirname \"$0\")/ssh.log\"\ncase \"$*\" in\n  *down.local*) echo 'ssh: connect to host down.local port 22: No route to host' >&2; exit 255;;\n  *nopy.local*) echo; echo armv7l;;\n  *) echo 3.11.2; echo aarch64;;\nesac\n",
    );
    let old = std::env::var_os("PATH").unwrap_or_default();
    let mut paths = vec![bin.path().to_path_buf()];
    paths.extend(std::env::split_paths(&old));
    // SAFETY: this test binary has a single test, so no other thread reads the environment concurrently.
    unsafe {
        std::env::set_var("PATH", std::env::join_paths(paths).unwrap());
        std::env::remove_var("TWINLET_ARDUINO_CLI");
    }
    let home = tempfile::tempdir().unwrap();
    let env = Arc::new(Env::for_test(home.path()));
    let serial = twinlet_serial::service(env.clone());
    let ports: Arc<dyn PortLease> = serial;
    let forge = twinlet_forge::service(env.clone(), ports);
    let ctx = CallCtx::for_test(Env::for_test(home.path()));
    let s = forge.call("toolchain.status", json!({}), &ctx).await.unwrap();
    twinlet_proto::schema::validate_result("toolchain.status", &s).unwrap();
    assert_eq!(
        s["arduino_cli"]["path"],
        json!(bin.path().join("arduino-cli").display().to_string())
    );
    assert_eq!(s["arduino_cli"]["version"], "1.6.0");
    assert_eq!(s["ssh_available"], true);

    let ok = forge
        .call("ssh.check", json!({"target": "pi@garden.local"}), &ctx)
        .await
        .unwrap();
    twinlet_proto::schema::validate_result("ssh.check", &ok).unwrap();
    assert_eq!(ok["ok"], true);
    assert_eq!(ok["python"], "3.11.2");
    assert_eq!(ok["arch"], "aarch64");
    let log = std::fs::read_to_string(bin.path().join("ssh.log")).unwrap();
    assert!(log.starts_with("-T -o BatchMode=yes"), "never interactive: {log}");
    let nopy = forge
        .call("ssh.check", json!({"target": "nopy.local"}), &ctx)
        .await
        .unwrap();
    assert_eq!(nopy["ok"], false);
    assert_eq!(nopy["arch"], "armv7l");
    let down = forge
        .call("ssh.check", json!({"target": "down.local"}), &ctx)
        .await
        .unwrap();
    assert_eq!(down["ok"], false);
    assert!(down["detail"].as_str().unwrap().contains("No route to host"));
    let bad = forge
        .call("ssh.check", json!({"target": "-oProxyCommand=evil"}), &ctx)
        .await
        .unwrap_err();
    assert_eq!(bad.code, ErrorCode::InvalidParams);
}
