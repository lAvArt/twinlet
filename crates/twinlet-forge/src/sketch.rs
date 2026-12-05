// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT

//! Sketches on disk (`<data>/sketches/<id>/`): `<id>.ino` or `agent.py`, extra files, and `sketch.json` with the
//! default board, template and last build. Writes are atomic; `if_sha256` protects the user's own edits; the
//! generated `twinlet_config.h` (which can hold secrets) is never written into a sketch folder.

use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use twinlet_proto::model::{Sketch, SketchFile, SketchKind, SketchLastBuild};
use twinlet_proto::{ApiError, ErrorCode, Paths};

/// Files Twinlet manages itself; callers may not write them.
pub const RESERVED: &[&str] = &["sketch.json", "twinlet_config.h", "config.json"];

/// `sketch.json`.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct Meta {
    /// Id (the folder name).
    pub id: String,
    /// `arduino` or `python`.
    pub kind: String,
    /// Default FQBN.
    #[serde(default)]
    pub board: Option<String>,
    /// Template it came from.
    #[serde(default)]
    pub template: Option<String>,
    /// Last build.
    #[serde(default)]
    pub last_build: Option<SketchLastBuild>,
}

/// SHA-256 hex.
pub fn sha256(data: &[u8]) -> String {
    twinlet_serial::catalog::sha256_hex(data)
}

/// Lowercase slug id (`$defs/Id`).
pub fn valid_id(id: &str) -> bool {
    twinlet_proto::tlp::is_slug_id(id)
}

/// Names a sketch may never hold because other parts of Twinlet read them as their own data: a folder with a
/// `workspace.json` is a workspace to `workspace.import`, so a sketch write must not be able to plant one.
pub const FOREIGN: &[&str] = &["workspace.json"];

/// `$defs/SketchFile.path`: one plain file name, no folders, and none of [`FOREIGN`] (in any letter case).
pub fn valid_file(path: &str) -> bool {
    let b = path.as_bytes();
    !FOREIGN.iter().any(|f| path.eq_ignore_ascii_case(f))
        && !b.is_empty()
        && b.len() <= 64
        && (b[0].is_ascii_alphanumeric() || b[0] == b'_')
        && b.iter()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'_' | b'.' | b'-'))
}

/// Write beside, then rename.
pub fn write_atomic(path: &Path, data: &[u8]) -> std::io::Result<()> {
    let dir = path.parent().ok_or_else(|| std::io::Error::other("no parent folder"))?;
    std::fs::create_dir_all(dir)?;
    let tmp = dir.join(format!(
        ".{}.tmp",
        path.file_name().map(|n| n.to_string_lossy()).unwrap_or_default()
    ));
    std::fs::write(&tmp, data)?;
    std::fs::rename(&tmp, path)
}

/// The sketch store.
pub struct Store {
    paths: Paths,
}

fn kind_of(s: &str) -> SketchKind {
    if s == "python" {
        SketchKind::Python
    } else {
        SketchKind::Arduino
    }
}

impl Store {
    /// The store of this environment.
    pub fn new(paths: &Paths) -> Store {
        Store { paths: paths.clone() }
    }

    /// Folder of a sketch (id already validated).
    pub fn dir(&self, id: &str) -> PathBuf {
        self.paths.sketch_dir(id)
    }

    fn check_id(id: &str) -> Result<(), ApiError> {
        if valid_id(id) {
            Ok(())
        } else {
            Err(ApiError::invalid_params(format!(
                "sketch id {id:?} must be a lowercase slug (a-z, 0-9, -)"
            )))
        }
    }

    fn meta(&self, id: &str) -> Result<Meta, ApiError> {
        Self::check_id(id)?;
        let dir = self.dir(id);
        if !dir.is_dir() {
            return Err(ApiError::not_found("sketch", id));
        }
        let m = std::fs::read(dir.join("sketch.json"))
            .ok()
            .and_then(|b| serde_json::from_slice::<Meta>(&b).ok())
            .unwrap_or_else(|| Meta {
                id: id.to_string(),
                kind: if dir.join("agent.py").exists() || dir.join("main.py").exists() {
                    "python".into()
                } else {
                    "arduino".into()
                },
                ..Default::default()
            });
        Ok(m)
    }

    fn save_meta(&self, m: &Meta) -> Result<(), ApiError> {
        let text = serde_json::to_vec_pretty(m).map_err(|e| ApiError::internal(e.to_string()))?;
        write_atomic(&self.dir(&m.id).join("sketch.json"), &text).map_err(|e| ApiError::internal(e.to_string()))
    }

    /// The main file name.
    pub fn main_file(id: &str, kind: SketchKind) -> String {
        match kind {
            // The SSH transport's default command runs `~/.twinlet/agent.py`, and the Python templates use that name.
            SketchKind::Python => "agent.py".into(),
            SketchKind::Arduino => format!("{id}.ino"),
        }
    }

    /// One sketch.
    pub fn get(&self, id: &str) -> Result<Sketch, ApiError> {
        let m = self.meta(id)?;
        let dir = self.dir(id);
        let mut files: Vec<SketchFile> = std::fs::read_dir(&dir)
            .map_err(|e| {
                ApiError::new(ErrorCode::FileUnreadable)
                    .with("path", dir.display().to_string())
                    .with("detail", e.to_string())
            })?
            .flatten()
            .filter(|e| e.path().is_file())
            .filter_map(|e| {
                let name = e.file_name().to_string_lossy().into_owned();
                (valid_file(&name) && name != "sketch.json").then(|| SketchFile {
                    bytes: e.metadata().map(|m| m.len() as i64).unwrap_or(0),
                    path: name,
                })
            })
            .collect();
        files.sort_by(|a, b| a.path.cmp(&b.path));
        Ok(Sketch {
            id: m.id.clone(),
            kind: kind_of(&m.kind),
            board: m.board.clone(),
            template: m.template.clone(),
            files,
            dir: dir.display().to_string(),
            last_build: m.last_build.clone(),
        })
    }

    /// Every sketch, sorted by id.
    pub fn list(&self) -> Vec<Sketch> {
        let mut out: Vec<Sketch> = std::fs::read_dir(self.paths.sketches_dir())
            .into_iter()
            .flatten()
            .flatten()
            .filter(|e| e.path().is_dir())
            .filter_map(|e| self.get(&e.file_name().to_string_lossy()).ok())
            .collect();
        out.sort_by(|a, b| a.id.cmp(&b.id));
        out
    }

    /// New sketch from an embedded template (or an empty one for `blank` when no such template exists).
    pub fn create(
        &self,
        id: &str,
        template: &str,
        kind: Option<SketchKind>,
        board: Option<String>,
    ) -> Result<Sketch, ApiError> {
        Self::check_id(id)?;
        let dir = self.dir(id);
        if dir.exists() {
            return Err(ApiError::already_exists("sketch", id));
        }
        let tpl = crate::embedded::templates().into_iter().find(|t| t.id == template);
        let (files, tkind): (Vec<(PathBuf, Vec<u8>)>, SketchKind) = match &tpl {
            Some(t) => {
                let k = match t.kind {
                    twinlet_proto::model::TemplateKind::Python => SketchKind::Python,
                    _ => SketchKind::Arduino,
                };
                let files = crate::embedded::template_files(template)
                    .unwrap_or_default()
                    .into_iter()
                    .map(|(p, c)| (p, c.to_vec()))
                    .collect();
                (files, k)
            }
            None if template == "blank" => {
                let k = kind.unwrap_or(SketchKind::Arduino);
                let body = match k {
                    SketchKind::Python => b"# A blank Twinlet device script.\n".to_vec(),
                    SketchKind::Arduino => b"void setup() {\n  Serial.begin(115200);\n}\n\nvoid loop() {\n}\n".to_vec(),
                };
                (vec![(PathBuf::from(Self::main_file(id, k)), body)], k)
            }
            None => return Err(ApiError::not_found("template", template)),
        };
        if let Some(k) = kind
            && k != tkind
        {
            return Err(ApiError::invalid_params(format!(
                "template {template} is a {} sketch, not {}",
                tkind.as_str(),
                k.as_str()
            )));
        }
        std::fs::create_dir_all(&dir).map_err(|e| ApiError::internal(e.to_string()))?;
        let tpl_main = format!("{template}.ino");
        for (rel, content) in files {
            // Arduino needs the main .ino named like its folder.
            let rel = if tkind == SketchKind::Arduino && rel == Path::new(&tpl_main) {
                PathBuf::from(Self::main_file(id, tkind))
            } else {
                rel
            };
            let name = rel.to_string_lossy();
            if RESERVED.contains(&name.as_ref()) {
                continue;
            }
            write_atomic(&dir.join(&rel), &content).map_err(|e| ApiError::internal(e.to_string()))?;
        }
        if !dir.join(Self::main_file(id, tkind)).exists() {
            // A template whose main file has another name: keep it, but make sure the folder compiles.
            if let Some(ino) = std::fs::read_dir(&dir).ok().and_then(|rd| {
                rd.flatten()
                    .map(|e| e.path())
                    .find(|p| p.extension().is_some_and(|x| x == "ino"))
            }) {
                let _ = std::fs::rename(&ino, dir.join(Self::main_file(id, tkind)));
            }
        }
        self.save_meta(&Meta {
            id: id.to_string(),
            kind: tkind.as_str().to_string(),
            board,
            template: tpl.map(|t| t.id),
            last_build: None,
        })?;
        self.get(id)
    }

    fn file_path(&self, id: &str, path: Option<&str>) -> Result<(String, PathBuf), ApiError> {
        let m = self.meta(id)?;
        let name = match path {
            Some(p) => p.to_string(),
            None => Self::main_file(id, kind_of(&m.kind)),
        };
        if !valid_file(&name) {
            return Err(ApiError::invalid_params(format!(
                "{name:?} is not a plain file name inside the sketch"
            )));
        }
        Ok((name.clone(), self.dir(id).join(name)))
    }

    /// `sketch.read`.
    pub fn read(&self, id: &str, path: Option<&str>) -> Result<(String, String, String), ApiError> {
        let (name, p) = self.file_path(id, path)?;
        let bytes = std::fs::read(&p).map_err(|_| ApiError::not_found("file", &name))?;
        let text = String::from_utf8(bytes.clone()).map_err(|_| {
            ApiError::new(ErrorCode::FileUnreadable)
                .with("path", name.clone())
                .with("detail", "not UTF-8 text")
        })?;
        Ok((name, text, sha256(&bytes)))
    }

    /// `sketch.write`.
    pub fn write(
        &self,
        id: &str,
        path: Option<&str>,
        content: &str,
        if_sha256: Option<&str>,
    ) -> Result<(String, String, i64), ApiError> {
        let (name, p) = self.file_path(id, path)?;
        if RESERVED.contains(&name.as_str()) {
            return Err(ApiError::invalid_params(format!(
                "{name} is managed by Twinlet and cannot be written (twinlet_config.h is generated at build time)"
            )));
        }
        if let Some(want) = if_sha256 {
            let current = std::fs::read(&p).map(|b| sha256(&b)).unwrap_or_default();
            if !current.eq_ignore_ascii_case(want) {
                return Err(ApiError::new(ErrorCode::Conflict)
                    .with("path", name.to_string())
                    .with("current_sha256", current));
            }
        }
        write_atomic(&p, content.as_bytes()).map_err(|e| ApiError::internal(e.to_string()))?;
        Ok((name, sha256(content.as_bytes()), content.len() as i64))
    }

    /// `sketch.remove`.
    pub fn remove(&self, id: &str) -> Result<(), ApiError> {
        self.meta(id)?;
        std::fs::remove_dir_all(self.dir(id)).map_err(|e| ApiError::internal(e.to_string()))
    }

    /// Record the last build.
    pub fn set_last_build(&self, id: &str, b: SketchLastBuild) -> Result<(), ApiError> {
        let mut m = self.meta(id)?;
        m.last_build = Some(b);
        self.save_meta(&m)
    }

    /// The source files to build: (name, bytes), sorted.
    pub fn sources(&self, id: &str) -> Result<Vec<(String, Vec<u8>)>, ApiError> {
        let s = self.get(id)?;
        let mut out = Vec::new();
        for f in &s.files {
            if RESERVED.contains(&f.path.as_str()) {
                continue;
            }
            let b = std::fs::read(self.dir(id).join(&f.path)).map_err(|e| {
                ApiError::new(ErrorCode::FileUnreadable)
                    .with("path", f.path.clone())
                    .with("detail", e.to_string())
            })?;
            out.push((f.path.clone(), b));
        }
        Ok(out)
    }
}

/// A C string literal (octal escapes, so a following hex digit can never be swallowed).
pub fn c_string(s: &str) -> String {
    let mut out = String::from("\"");
    for b in s.bytes() {
        match b {
            b'"' => out.push_str("\\\""),
            b'\\' => out.push_str("\\\\"),
            0x20..=0x7e => out.push(b as char),
            _ => out.push_str(&format!("\\{b:03o}")),
        }
    }
    out.push('"');
    out
}

/// Values baked into a build.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct BuildConfig {
    /// TWINLET_DEVICE_ID.
    pub device_id: String,
    /// TWINLET_HOST.
    pub host: String,
    /// TWINLET_PORT.
    pub port: i64,
    /// TWINLET_KEY_B64.
    pub key_b64: String,
    /// TWINLET_WIFI_SSID.
    pub wifi_ssid: String,
    /// TWINLET_WIFI_PASS.
    pub wifi_pass: String,
    /// TWINLET_FW_NAME.
    pub fw_name: String,
    /// TWINLET_FW_VERSION.
    pub fw_version: String,
    /// TWINLET_FW_BUILD.
    pub fw_build: String,
}

impl BuildConfig {
    /// The generated header: exactly the nine defines of the WP3 contract.
    pub fn header(&self) -> String {
        format!(
            "// Generated by Twinlet for one build. It may hold a pairing key and Wi-Fi details: never commit it,\n\
             // never copy it into a sketch folder.\n#pragma once\n\
             #define TWINLET_DEVICE_ID {}\n#define TWINLET_HOST {}\n#define TWINLET_PORT {}\n#define TWINLET_KEY_B64 {}\n\
             #define TWINLET_WIFI_SSID {}\n#define TWINLET_WIFI_PASS {}\n#define TWINLET_FW_NAME {}\n\
             #define TWINLET_FW_VERSION {}\n#define TWINLET_FW_BUILD {}\n",
            c_string(&self.device_id),
            c_string(&self.host),
            self.port,
            c_string(&self.key_b64),
            c_string(&self.wifi_ssid),
            c_string(&self.wifi_pass),
            c_string(&self.fw_name),
            c_string(&self.fw_version),
            c_string(&self.fw_build),
        )
    }

    /// `config.json` for Linux devices: the same keys, lower case, without the prefix.
    pub fn json(&self) -> serde_json::Value {
        serde_json::json!({
            "device_id": self.device_id, "host": self.host, "port": self.port, "key_b64": self.key_b64,
            "wifi_ssid": self.wifi_ssid, "wifi_pass": self.wifi_pass, "fw_name": self.fw_name,
            "fw_version": self.fw_version, "fw_build": self.fw_build,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn header_has_exactly_the_contract_defines() {
        let h = BuildConfig {
            port: 4810,
            fw_name: "a\"b".into(),
            ..Default::default()
        }
        .header();
        let defines: Vec<&str> = h
            .lines()
            .filter_map(|l| l.strip_prefix("#define "))
            .map(|l| l.split(' ').next().unwrap())
            .collect();
        assert_eq!(
            defines,
            vec![
                "TWINLET_DEVICE_ID",
                "TWINLET_HOST",
                "TWINLET_PORT",
                "TWINLET_KEY_B64",
                "TWINLET_WIFI_SSID",
                "TWINLET_WIFI_PASS",
                "TWINLET_FW_NAME",
                "TWINLET_FW_VERSION",
                "TWINLET_FW_BUILD"
            ]
        );
        assert!(h.contains("#define TWINLET_FW_NAME \"a\\\"b\""));
        assert_eq!(c_string("é1"), "\"\\303\\2511\"");
    }

    #[test]
    fn file_names() {
        assert!(valid_file("blink.ino"));
        assert!(!valid_file("../x"));
        assert!(!valid_file("a/b"));
        assert!(!valid_file(".hidden"));
        // workspace.import reads a folder's workspace.json: a sketch must not be able to plant one.
        assert!(!valid_file("workspace.json"));
        assert!(!valid_file("Workspace.JSON"));
        assert!(valid_file("workspace.json.txt"));
    }

    #[test]
    fn sketch_write_cannot_plant_a_workspace() {
        let dir = tempfile::tempdir().unwrap();
        let paths = twinlet_proto::Paths::under(dir.path());
        let store = Store::new(&paths);
        store.create("ws", "blank", Some(SketchKind::Arduino), None).unwrap();
        let e = store
            .write("ws", Some("workspace.json"), "{\"devices\":[]}", None)
            .unwrap_err();
        assert_eq!(e.code, ErrorCode::InvalidParams);
        assert!(!store.dir("ws").join("workspace.json").exists());
    }
}
