// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT

//! Embeds the two firmware library references served as MCP resources (`twinlet://library/arduino`,
//! `twinlet://library/python`). They belong to work package 6 and may not exist yet in a given checkout,
//! so a missing file becomes a short placeholder instead of a build failure (`include_str!` would fail).

use std::path::Path;

fn main() {
    let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("../..");
    let out = std::env::var("OUT_DIR").expect("cargo sets OUT_DIR");
    for (src, dst, what) in [
        (
            "firmware/arduino/Twinlet/README.md",
            "library-arduino.md",
            "Arduino library",
        ),
        (
            "firmware/python/README.md",
            "library-python.md",
            "Python device library",
        ),
    ] {
        let path = root.join(src);
        println!("cargo:rerun-if-changed={}", path.display());
        let text = std::fs::read_to_string(&path).unwrap_or_else(|_| {
            format!(
                "# {what} reference\n\nThis build of Twinlet was made without `{src}`, so the reference is not \
                 bundled. Read `twinlet://guide` (section \"Writing firmware\") for the essentials.\n"
            )
        });
        std::fs::write(Path::new(&out).join(dst), text).expect("write to OUT_DIR");
    }
}
