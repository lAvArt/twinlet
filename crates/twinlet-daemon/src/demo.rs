// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT

//! The bundled demo workspace (`demo/`: Newcastle upon Tyne, recorded Urban Observatory sensors replayed by
//! simulators). `workspace.import {"path": "demo"}` imports it: the embedded files are written once into
//! `<data>/demo/<version>/` (the plugin folder is read-only) and imported from there like any workspace folder.

use std::path::PathBuf;

use include_dir::{Dir, include_dir};
use twinlet_proto::Env;

static DEMO: Dir<'static> = include_dir!("$OUT_DIR/demo");

/// The name that selects the bundled demo in `workspace.import`.
pub const ALIAS: &str = "demo";

/// Write the embedded demo to the data directory (again if a file is missing or different) and return its folder.
pub fn materialise(env: &Env) -> std::io::Result<PathBuf> {
    let dir = env.paths.data_dir.join("demo").join(env.version);
    write_dir(&DEMO, &dir)?;
    Ok(dir)
}

fn write_dir(d: &Dir<'_>, base: &std::path::Path) -> std::io::Result<()> {
    for f in d.files() {
        let dest = base.join(f.path());
        if std::fs::read(&dest).ok().as_deref() == Some(f.contents()) {
            continue;
        }
        if let Some(parent) = dest.parent() {
            std::fs::create_dir_all(parent)?;
        }
        let tmp = dest.with_extension("tmp-demo");
        std::fs::write(&tmp, f.contents())?;
        std::fs::rename(&tmp, &dest)?;
    }
    for sub in d.dirs() {
        write_dir(sub, base)?;
    }
    Ok(())
}

/// Whether the embedded demo has a workspace file (false only in a broken build).
pub fn available() -> bool {
    DEMO.get_file("workspace.json").is_some()
}
