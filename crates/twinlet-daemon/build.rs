// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT

//! Embeds the studio (`studio/` at the repository root) when it exists; otherwise the daemon embeds
//! a one-page placeholder, so the crate builds on its own (the studio is another work package).

fn main() {
    println!("cargo:rustc-check-cfg=cfg(twinlet_studio)");
    println!("cargo:rerun-if-changed=build.rs");
    println!("cargo:rerun-if-changed=../../studio");
    println!("cargo:rerun-if-changed=../../studio/index.html");
    let studio = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../studio/index.html");
    if studio.is_file() {
        println!("cargo:rustc-cfg=twinlet_studio");
    }
}
