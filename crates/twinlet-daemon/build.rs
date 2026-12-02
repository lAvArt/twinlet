// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT

//! Stages what the daemon embeds into `$OUT_DIR`, which `src/studio.rs` and `src/demo.rs` include with
//! `include_dir!`:
//!
//! * `studio/` from the repository without what only developers use (`test/`, `tools/`, `HANDOFF.md`, the map's
//!   `test/`, `fixtures/`, `dev.*` and `fetch-vendor.sh`). The map's vendored libraries (`studio/map/vendor/`,
//!   fetched and checksum-verified by `studio/map/fetch-vendor.sh`, never committed) are embedded when present;
//!   without them the studio falls back to its plan view and the build says so. Without `studio/index.html` the
//!   one-page placeholder in `assets/fallback/` is embedded, so the crate builds on its own.
//! * `demo/` (the bundled Newcastle upon Tyne workspace) without `tools/`, `sources/` and `city/` (the optional city
//!   demo's notes: its data is downloaded on request, never bundled).

use std::path::{Path, PathBuf};

fn skip_common(name: &str) -> bool {
    name.starts_with('.') || name == "__pycache__" || name.ends_with(".pyc")
}

fn copy_tree(from: &Path, to: &Path, skip: &dyn Fn(&Path, &str) -> bool) {
    let Ok(rd) = std::fs::read_dir(from) else { return };
    std::fs::create_dir_all(to).unwrap();
    let mut entries: Vec<_> = rd.flatten().collect();
    entries.sort_by_key(|e| e.file_name());
    for e in entries {
        let name = e.file_name().to_string_lossy().into_owned();
        let p = e.path();
        if skip_common(&name) || skip(&p, &name) {
            continue;
        }
        if p.is_dir() {
            copy_tree(&p, &to.join(&name), skip);
        } else if p.is_file() {
            std::fs::copy(&p, to.join(&name)).unwrap();
        }
    }
}

fn main() {
    println!("cargo:rustc-check-cfg=cfg(twinlet_studio)");
    println!("cargo:rerun-if-changed=build.rs");
    let manifest = PathBuf::from(std::env::var("CARGO_MANIFEST_DIR").unwrap());
    let repo = manifest.join("../..");
    let out = PathBuf::from(std::env::var("OUT_DIR").unwrap());

    let studio = repo.join("studio");
    println!("cargo:rerun-if-changed={}", studio.display());
    let staged = out.join("studio");
    let _ = std::fs::remove_dir_all(&staged);
    if studio.join("index.html").is_file() {
        let root = studio.clone();
        let map = studio.join("map");
        copy_tree(&studio, &staged, &|p, name| {
            let parent = p.parent().unwrap_or(Path::new(""));
            (parent == root && matches!(name, "test" | "tools" | "HANDOFF.md"))
                || (parent == map
                    && (matches!(name, "test" | "fixtures" | "fetch-vendor.sh" | ".gitignore")
                        || name.starts_with("dev.")))
        });
        println!("cargo:rustc-cfg=twinlet_studio");
        if !staged.join("map/vendor/maplibre-gl.mjs").is_file() {
            println!(
                "cargo:warning=studio/map/vendor/ is missing: run studio/map/fetch-vendor.sh before a release build \
                 (without it the studio shows the plan view instead of the 3D map)"
            );
        }
    } else {
        copy_tree(&manifest.join("assets/fallback"), &staged, &|_, _| false);
    }

    let demo = repo.join("demo");
    println!("cargo:rerun-if-changed={}", demo.display());
    let staged = out.join("demo");
    let _ = std::fs::remove_dir_all(&staged);
    std::fs::create_dir_all(&staged).unwrap();
    let root = demo.clone();
    copy_tree(&demo, &staged, &|p, name| {
        p.parent() == Some(root.as_path()) && matches!(name, "tools" | "sources" | "city")
    });
}
