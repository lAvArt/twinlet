// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT

//! Templates and firmware libraries embedded in the binary (collected by `build.rs`).

use std::path::{Path, PathBuf};

use include_dir::{Dir, include_dir};
use twinlet_proto::model::Template;

static EMBED: Dir<'static> = include_dir!("$TWINLET_FORGE_EMBED");

/// Every valid template manifest (`templates/<id>/template.json`), sorted by id. Invalid ones are skipped with
/// a log line rather than breaking the list.
pub fn templates() -> Vec<Template> {
    let mut out = Vec::new();
    let Some(dir) = EMBED.get_dir("templates") else {
        return out;
    };
    for d in dir.dirs() {
        let Some(f) = d.get_file(d.path().join("template.json")) else {
            continue;
        };
        let parsed = serde_json::from_slice::<serde_json::Value>(f.contents())
            .map_err(|e| e.to_string())
            .and_then(|mut v| {
                clamp_labels(&mut v);
                twinlet_proto::schema::validate_def("Template", &v)?;
                serde_json::from_value::<Template>(v).map_err(|e| e.to_string())
            });
        match parsed {
            Ok(t) if Some(t.id.as_str()) == d.path().file_name().and_then(|n| n.to_str()) => out.push(t),
            Ok(t) => tracing::warn!("template {} is in a folder of another name; skipped", t.id),
            Err(e) => tracing::warn!("{}: {e}; skipped", f.path().display()),
        }
    }
    out.sort_by(|a, b| a.id.cmp(&b.id));
    out
}

/// Labels are limited to 40 characters by the contract (`MetricDecl`, `CommandDecl`); a longer one in a manifest
/// is shortened for the listing rather than hiding the whole template.
fn clamp_labels(v: &mut serde_json::Value) {
    for list in ["metrics", "commands"] {
        for item in v.get_mut(list).and_then(|l| l.as_array_mut()).into_iter().flatten() {
            if let Some(l) = item.get_mut("label")
                && let Some(s) = l.as_str()
                && s.chars().count() > 40
            {
                let short: String = s.chars().take(39).collect::<String>().trim_end().to_string() + "…";
                tracing::warn!("template label {s:?} is longer than 40 characters; shortened");
                *l = serde_json::Value::String(short);
            }
        }
    }
}

/// The files of one template (path relative to the template folder, contents), without its manifest.
pub fn template_files(id: &str) -> Option<Vec<(PathBuf, &'static [u8])>> {
    let dir = EMBED.get_dir(Path::new("templates").join(id))?;
    let mut out = Vec::new();
    collect(dir, dir.path(), &mut out);
    out.retain(|(p, _)| p != Path::new("template.json"));
    Some(out)
}

fn collect(dir: &'static Dir<'static>, base: &Path, out: &mut Vec<(PathBuf, &'static [u8])>) {
    for f in dir.files() {
        out.push((
            f.path().strip_prefix(base).unwrap_or(f.path()).to_path_buf(),
            f.contents(),
        ));
    }
    for d in dir.dirs() {
        collect(d, base, out);
    }
}

/// Does `fqbn` match a template's board glob (`esp32:esp32:*`)?
pub fn glob_match(glob: &str, fqbn: &str) -> bool {
    let parts: Vec<&str> = glob.split('*').collect();
    if parts.len() == 1 {
        return glob == fqbn;
    }
    let mut rest = fqbn;
    for (i, p) in parts.iter().enumerate() {
        if i == 0 {
            match rest.strip_prefix(p) {
                Some(r) => rest = r,
                None => return false,
            }
        } else if i == parts.len() - 1 {
            return rest.ends_with(p);
        } else {
            match rest.find(p) {
                Some(k) => rest = &rest[k + p.len()..],
                None => return false,
            }
        }
    }
    true
}

/// Write the embedded Arduino library to `<cache>/firmware/<hash>/Twinlet` (once per content) and return that
/// folder, or `None` when this build has no library embedded.
pub fn arduino_library(cache_dir: &Path) -> Option<PathBuf> {
    let dir = EMBED.get_dir("firmware/arduino/Twinlet")?;
    let mut files = Vec::new();
    collect(dir, dir.path(), &mut files);
    if files.is_empty() {
        return None;
    }
    files.sort_by(|a, b| a.0.cmp(&b.0));
    let mut h = Vec::new();
    for (p, c) in &files {
        h.extend_from_slice(p.to_string_lossy().as_bytes());
        h.push(0);
        h.extend_from_slice(c);
    }
    let hash = &twinlet_serial::catalog::sha256_hex(&h)[..12];
    let root = cache_dir.join("firmware").join(hash).join("Twinlet");
    if !root.join(".complete").exists() {
        for (p, c) in &files {
            let dest = root.join(p);
            std::fs::create_dir_all(dest.parent()?).ok()?;
            std::fs::write(&dest, c).ok()?;
        }
        std::fs::write(root.join(".complete"), b"").ok()?;
    }
    Some(root)
}

/// The Python device library, if embedded.
pub fn python_library() -> Option<&'static [u8]> {
    EMBED
        .get_file("firmware/python/twinlet_device.py")
        .map(|f| f.contents())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn globs() {
        assert!(glob_match("esp32:esp32:*", "esp32:esp32:esp32s3"));
        assert!(!glob_match("esp32:esp32:*", "arduino:avr:uno"));
        assert!(glob_match("arduino:avr:uno", "arduino:avr:uno"));
        assert!(glob_match("*:*:*", "a:b:c"));
    }

    #[test]
    fn some_template_is_embedded() {
        assert!(!templates().is_empty());
    }
}
