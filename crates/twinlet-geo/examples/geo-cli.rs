// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT

//! `cargo run -p twinlet-geo --example geo-cli -- <args>` runs `twinlet geo <args>` without building
//! the whole runtime. The demo build script (`demo/tools/build-demo.sh`) uses it.

#[tokio::main(flavor = "current_thread")]
async fn main() -> std::process::ExitCode {
    let mut args: Vec<String> = std::env::args().collect();
    args.insert(1, "geo".into());
    twinlet_geo::main(args).await
}
