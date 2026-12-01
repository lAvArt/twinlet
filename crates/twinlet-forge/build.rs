// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT

//! Collects what the runtime embeds for the toolchain (`04-data-model.md`: templates and firmware libraries are
//! embedded, read-only) into `$OUT_DIR/embed`, which `src/embedded.rs` includes with `include_dir!`:
//!
//! * `templates/` from the repository (work package 6), else this crate's `fixtures/templates/`;
//! * `firmware/arduino/Twinlet/` and `firmware/python/twinlet_device.py` when present.
//!
//! Caches and hidden files (`__pycache__`, `*.pyc`, `.*`) are skipped.

use std::path::{Path, PathBuf};

fn skip(name: &str) -> bool {
    name.starts_with('.') || name == "__pycache__" || name.ends_with(".pyc") || name == "tests"
}

fn copy_tree(from: &Path, to: &Path) {
    let Ok(rd) = std::fs::read_dir(from) else { return };
    std::fs::create_dir_all(to).unwrap();
    for e in rd.flatten() {
        let name = e.file_name().to_string_lossy().into_owned();
        if skip(&name) {
            continue;
        }
        let p = e.path();
        if p.is_dir() {
            copy_tree(&p, &to.join(&name));
        } else if p.is_file() {
            std::fs::copy(&p, to.join(&name)).unwrap();
        }
    }
}

fn has_template(dir: &Path) -> bool {
    std::fs::read_dir(dir)
        .map(|rd| rd.flatten().any(|e| e.path().join("template.json").is_file()))
        .unwrap_or(false)
}

fn main() {
    let manifest = PathBuf::from(std::env::var("CARGO_MANIFEST_DIR").unwrap());
    let repo = manifest.join("../..");
    let out = PathBuf::from(std::env::var("OUT_DIR").unwrap()).join("embed");
    let _ = std::fs::remove_dir_all(&out);
    std::fs::create_dir_all(&out).unwrap();

    let repo_templates = repo.join("templates");
    let fixture_templates = manifest.join("fixtures/templates");
    println!("cargo:rerun-if-changed={}", repo_templates.display());
    println!("cargo:rerun-if-changed={}", fixture_templates.display());
    let templates = if has_template(&repo_templates) {
        repo_templates
    } else {
        fixture_templates
    };
    copy_tree(&templates, &out.join("templates"));

    let lib = repo.join("firmware/arduino/Twinlet");
    println!("cargo:rerun-if-changed={}", lib.display());
    copy_tree(&lib, &out.join("firmware/arduino/Twinlet"));

    let py = repo.join("firmware/python/twinlet_device.py");
    println!("cargo:rerun-if-changed={}", py.display());
    std::fs::create_dir_all(out.join("firmware/python")).unwrap();
    if py.is_file() {
        std::fs::copy(&py, out.join("firmware/python/twinlet_device.py")).unwrap();
    }
    println!("cargo:rustc-env=TWINLET_FORGE_EMBED={}", out.display());
}
