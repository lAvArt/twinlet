// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT

//! `config.toml` (shape: `$defs/Config`). Hand-editable. The daemon reads it at start and rewrites
//! only the keys a person changed through it (LAN listening, "always allow"), editing the document
//! in place so the user's comments and order survive.

use std::path::{Path, PathBuf};

use twinlet_proto::model::{ApprovalModeSetting, Config, ConfigSafetyAutoApproveItem, MapHome};

/// The parsed configuration plus where it lives.
#[derive(Debug, Clone)]
pub struct Settings {
    path: PathBuf,
    /// The parsed file (all keys optional).
    pub cfg: Config,
    /// `[serial]` keys the contract's `$defs/Config` does not have yet (`10-requests-SERIAL.md` S2, S3).
    pub serial_ext: SerialExt,
}

/// `[serial] auto_open` and the `[serial.devices.<id>]` tables. The contract's `Config.serial` is closed
/// (`additionalProperties: false`), so these keys are taken out of the document before the typed parse and kept
/// here; everything else is parsed exactly as before.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct SerialExt {
    /// `[serial] auto_open` (default true): open registered boards when they are plugged in.
    pub auto_open: Option<bool>,
    /// `[serial.devices.<id>]`: per-device choices.
    pub devices: std::collections::BTreeMap<String, SerialDeviceExt>,
}

/// `[serial.devices.<id>]`.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct SerialDeviceExt {
    /// `auto_open`: open this board when plugged in (default: the global `auto_open`).
    pub auto_open: Option<bool>,
    /// `lines`: DTR/RTS after opening: `auto` (default), `keep`, `assert` or `release`.
    pub lines: Option<twinlet_serial::OpenLines>,
}

impl Settings {
    /// Read `path`. A missing file is the default configuration; an unreadable one is an error the
    /// daemon reports at start instead of guessing.
    pub fn load(path: &Path) -> Result<Settings, String> {
        let (cfg, serial_ext) = match std::fs::read_to_string(path) {
            Ok(text) => parse_all(&text).map_err(|e| format!("{}: {e}", path.display()))?,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => (Config::default(), SerialExt::default()),
            Err(e) => return Err(format!("{}: {e}", path.display())),
        };
        Ok(Settings {
            path: path.to_path_buf(),
            cfg,
            serial_ext,
        })
    }

    /// `link.lan` (default false).
    pub fn lan(&self) -> bool {
        self.cfg.link.as_ref().and_then(|l| l.lan).unwrap_or(false)
    }
    /// `link.port` (default 4810).
    pub fn tcp_port(&self) -> u16 {
        self.cfg
            .link
            .as_ref()
            .and_then(|l| l.port)
            .and_then(|p| u16::try_from(p).ok())
            .unwrap_or(twinlet_proto::tlp::DEFAULT_TCP_PORT)
    }
    /// `link.mdns` (default true).
    pub fn mdns(&self) -> bool {
        self.cfg.link.as_ref().and_then(|l| l.mdns).unwrap_or(true)
    }
    /// `link.allow_loopback_unauthenticated` (default true).
    pub fn allow_loopback_unauthenticated(&self) -> bool {
        self.cfg
            .link
            .as_ref()
            .and_then(|l| l.allow_loopback_unauthenticated)
            .unwrap_or(true)
    }
    /// `link.heartbeat_s` (default 15).
    pub fn heartbeat_s(&self) -> i64 {
        self.cfg.link.as_ref().and_then(|l| l.heartbeat_s).unwrap_or(15).max(1)
    }
    /// `link.offline_after_s` (default 45).
    pub fn offline_after_s(&self) -> i64 {
        self.cfg
            .link
            .as_ref()
            .and_then(|l| l.offline_after_s)
            .unwrap_or(45)
            .max(1)
    }
    /// `safety.approval` (default desktop).
    pub fn approval_mode(&self) -> ApprovalModeSetting {
        self.cfg
            .safety
            .as_ref()
            .and_then(|s| s.approval)
            .unwrap_or(ApprovalModeSetting::Desktop)
    }
    /// `safety.approval_timeout_s` (default 120).
    pub fn approval_timeout_s(&self) -> i64 {
        self.cfg
            .safety
            .as_ref()
            .and_then(|s| s.approval_timeout_s)
            .unwrap_or(120)
            .max(1)
    }
    /// `safety.auto_approve`.
    pub fn auto_approve(&self) -> Vec<ConfigSafetyAutoApproveItem> {
        self.cfg
            .safety
            .as_ref()
            .and_then(|s| s.auto_approve.clone())
            .unwrap_or_default()
    }
    /// True when the user marked `command` on `device_id` "always allow".
    pub fn always_allowed(&self, device_id: &str, command: &str) -> bool {
        self.auto_approve()
            .iter()
            .any(|a| a.device_id == device_id && a.command == command)
    }
    /// `storage.retention_days` (default 30).
    pub fn retention_days(&self) -> i64 {
        self.cfg
            .storage
            .as_ref()
            .and_then(|s| s.retention_days)
            .unwrap_or(30)
            .max(1)
    }
    /// `storage.max_db_mb` (default 512).
    pub fn max_db_mb(&self) -> i64 {
        self.cfg
            .storage
            .as_ref()
            .and_then(|s| s.max_db_mb)
            .unwrap_or(512)
            .max(1)
    }
    /// `map.network` (default true).
    pub fn map_network(&self) -> bool {
        self.cfg.map.as_ref().and_then(|m| m.network).unwrap_or(true)
    }
    /// `map.home` from the file (the daemon keeps later changes in its database).
    pub fn map_home(&self) -> Option<MapHome> {
        self.cfg.map.as_ref().and_then(|m| m.home.clone())
    }
    /// `serial.auto_adopt` (default true).
    pub fn serial_auto_adopt(&self) -> bool {
        self.cfg.serial.as_ref().and_then(|s| s.auto_adopt).unwrap_or(true)
    }
    /// `serial.default_baud` (default 115200).
    pub fn default_baud(&self) -> i64 {
        self.cfg.serial.as_ref().and_then(|s| s.default_baud).unwrap_or(115_200)
    }

    /// `studio.rendering` (default auto).
    pub fn software_rendering(&self) -> bool {
        self.cfg
            .studio
            .as_ref()
            .and_then(|s| s.rendering)
            .is_some_and(|r| r == twinlet_proto::model::ConfigStudioRendering::Software)
    }
    /// `serial.auto_open` (default true).
    pub fn serial_auto_open(&self) -> bool {
        self.serial_ext.auto_open.unwrap_or(true)
    }
    /// `[serial.devices.<id>]`.
    pub fn serial_device(&self, id: &str) -> SerialDeviceExt {
        self.serial_ext.devices.get(id).cloned().unwrap_or_default()
    }
    /// `serial.reset_on_open` (default false).
    pub fn serial_reset_on_open(&self) -> bool {
        self.cfg.serial.as_ref().and_then(|s| s.reset_on_open).unwrap_or(false)
    }

    /// Set `safety.approval` and write the file.
    pub fn set_approval_mode(&mut self, mode: ApprovalModeSetting) -> Result<(), String> {
        self.edit(|doc| {
            doc["safety"]["approval"] = toml_edit::value(mode.as_str());
        })
    }

    /// Set `map.network` and write the file.
    pub fn set_map_network(&mut self, on: bool) -> Result<(), String> {
        self.edit(|doc| {
            doc["map"]["network"] = toml_edit::value(on);
        })
    }

    /// Set `studio.rendering` and write the file.
    pub fn set_rendering(&mut self, software: bool) -> Result<(), String> {
        self.edit(|doc| {
            doc["studio"]["rendering"] = toml_edit::value(if software { "software" } else { "auto" });
        })
    }

    /// Set `link.lan` and write the file.
    pub fn set_lan(&mut self, on: bool) -> Result<(), String> {
        self.edit(|doc| {
            doc["link"]["lan"] = toml_edit::value(on);
        })
    }

    /// Add one "always allow" entry and write the file.
    pub fn add_auto_approve(&mut self, device_id: &str, command: &str) -> Result<(), String> {
        if self.always_allowed(device_id, command) {
            return Ok(());
        }
        self.edit(|doc| {
            if !doc.contains_key("safety") {
                doc["safety"] = toml_edit::table();
            }
            let safety = doc["safety"].as_table_mut().expect("safety is a table");
            if !safety.contains_key("auto_approve") {
                safety.insert("auto_approve", toml_edit::Item::ArrayOfTables(Default::default()));
            }
            if let Some(arr) = safety["auto_approve"].as_array_of_tables_mut() {
                let mut t = toml_edit::Table::new();
                t["device_id"] = toml_edit::value(device_id);
                t["command"] = toml_edit::value(command);
                arr.push(t);
            }
        })
    }

    /// Apply `f` to the document, write it atomically and re-read it so `cfg` matches the file.
    fn edit(&mut self, f: impl FnOnce(&mut toml_edit::DocumentMut)) -> Result<(), String> {
        let text = std::fs::read_to_string(&self.path).unwrap_or_default();
        let mut doc: toml_edit::DocumentMut = text.parse().map_err(|e| format!("{}: {e}", self.path.display()))?;
        if text.is_empty() {
            doc.decor_mut()
                .set_prefix("# Twinlet settings. Every key is optional; see the README for what each does.\n");
        }
        f(&mut doc);
        let out = doc.to_string();
        let (cfg, ext) = parse_all(&out)?;
        crate::util::write_atomic(&self.path, out.as_bytes(), Some(0o600)).map_err(|e| e.to_string())?;
        self.cfg = cfg;
        self.serial_ext = ext;
        Ok(())
    }
}

/// Parse config text into `$defs/Config` (the `[serial]` extension keys are accepted and left out).
pub fn parse(text: &str) -> Result<Config, String> {
    parse_all(text).map(|(c, _)| c)
}

/// Parse config text into `$defs/Config` plus the `[serial]` extension keys.
pub fn parse_all(text: &str) -> Result<(Config, SerialExt), String> {
    let mut doc: toml_edit::DocumentMut = text.parse().map_err(|e: toml_edit::TomlError| e.to_string())?;
    let mut ext = SerialExt::default();
    if let Some(serial) = doc.get_mut("serial").and_then(|i| i.as_table_like_mut()) {
        if let Some(v) = serial.remove("auto_open") {
            ext.auto_open = Some(v.as_bool().ok_or("serial.auto_open must be true or false")?);
        }
        if let Some(devs) = serial.remove("devices") {
            let devs = devs
                .as_table_like()
                .ok_or("serial.devices must be a table of devices")?;
            for (id, item) in devs.iter() {
                let t = item
                    .as_table_like()
                    .ok_or_else(|| format!("serial.devices.{id} must be a table"))?;
                let mut d = SerialDeviceExt::default();
                for (k, v) in t.iter() {
                    match k {
                        "auto_open" => {
                            d.auto_open = Some(
                                v.as_bool()
                                    .ok_or_else(|| format!("serial.devices.{id}.auto_open must be true or false"))?,
                            )
                        }
                        "lines" => {
                            let s = v
                                .as_str()
                                .ok_or_else(|| format!("serial.devices.{id}.lines must be a string"))?;
                            d.lines = twinlet_serial::OpenLines::parse(s)
                                .map_err(|e| format!("serial.devices.{id}.lines: {e}"))?;
                        }
                        other => return Err(format!("unknown key serial.devices.{id}.{other}")),
                    }
                }
                ext.devices.insert(id.to_string(), d);
            }
        }
    }
    let cfg = toml_edit::de::from_str::<Config>(&doc.to_string()).map_err(|e| e.to_string())?;
    Ok((cfg, ext))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn defaults_and_edits_keep_comments() {
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path().join("config.toml");
        std::fs::write(&p, "# mine\n[link]\n# keep me\nheartbeat_s = 3\n").unwrap();
        let mut s = Settings::load(&p).unwrap();
        assert_eq!(s.heartbeat_s(), 3);
        assert!(!s.lan());
        assert_eq!(s.approval_mode(), ApprovalModeSetting::Desktop);
        s.set_lan(true).unwrap();
        s.add_auto_approve("desk", "led").unwrap();
        assert!(s.lan());
        assert!(s.always_allowed("desk", "led"));
        let text = std::fs::read_to_string(&p).unwrap();
        assert!(text.contains("# keep me"), "{text}");
        assert!(text.contains("lan = true"), "{text}");
        assert!(Settings::load(&p).unwrap().always_allowed("desk", "led"));
    }

    #[test]
    fn serial_extension_keys() {
        let (cfg, ext) = parse_all(
            "[serial]\nauto_adopt = false\nauto_open = false\n\n[serial.devices.bench-board]\nauto_open = true\n\
             lines = \"keep\"\n\n[serial.devices.uno]\nlines = \"auto\"\n",
        )
        .unwrap();
        assert_eq!(
            cfg.serial.and_then(|s| s.auto_adopt),
            Some(false),
            "contract keys still parsed"
        );
        assert_eq!(ext.auto_open, Some(false));
        assert_eq!(
            ext.devices["bench-board"],
            SerialDeviceExt {
                auto_open: Some(true),
                lines: Some(twinlet_serial::OpenLines::Keep)
            }
        );
        assert_eq!(ext.devices["uno"].lines, None);
        assert!(parse_all("[serial]\nauto_open = 1\n").is_err());
        assert!(parse_all("[serial.devices.x]\nlines = \"dtr\"\n").is_err());
        assert!(parse_all("[serial.devices.x]\nnope = 1\n").is_err());
        assert!(
            parse("[serial]\nnope = 1\n").is_err(),
            "other unknown keys are still errors"
        );
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path().join("config.toml");
        std::fs::write(&p, "[serial]\nauto_open = false\n").unwrap();
        let mut s = Settings::load(&p).unwrap();
        assert!(!s.serial_auto_open());
        s.set_lan(true).unwrap();
        assert!(!s.serial_auto_open(), "kept across an edit");
        assert!(std::fs::read_to_string(&p).unwrap().contains("auto_open = false"));
        assert!(
            Settings::load(&dir.path().join("none.toml"))
                .unwrap()
                .serial_auto_open()
        );
    }

    #[test]
    fn bad_keys_are_reported() {
        assert!(parse("[link]\nnope = 1\n").is_err());
        assert!(parse("[safety]\napproval = \"agent\"\n").is_ok());
    }
}
