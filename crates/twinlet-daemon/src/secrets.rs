// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT

//! `secrets.json` (mode 0600): pairing keys and Wi-Fi networks. Nothing here ever leaves the daemon
//! except a device's own key inside its generated build config (handed to twinlet-forge) and the one
//! `welcome.key` sent when a person approves an unpaired device.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

/// One device's pairing key.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct DeviceSecret {
    /// base64url, 32 bytes.
    pub key: String,
}

/// One saved Wi-Fi network.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct WifiNetwork {
    pub ssid: String,
    pub password: String,
    #[serde(default)]
    pub default: bool,
}

/// The file's content.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct SecretsFile {
    #[serde(default)]
    pub devices: BTreeMap<String, DeviceSecret>,
    #[serde(default)]
    pub wifi: Vec<WifiNetwork>,
}

/// The loaded secrets plus their path.
#[derive(Debug)]
pub struct Secrets {
    path: PathBuf,
    data: SecretsFile,
}

impl Secrets {
    /// Read the file (missing = empty).
    pub fn load(path: &Path) -> Result<Secrets, String> {
        let data = match std::fs::read(path) {
            Ok(bytes) => serde_json::from_slice(&bytes).map_err(|e| format!("{}: {e}", path.display()))?,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => SecretsFile::default(),
            Err(e) => return Err(format!("{}: {e}", path.display())),
        };
        Ok(Secrets {
            path: path.to_path_buf(),
            data,
        })
    }

    fn save(&self) -> Result<(), String> {
        let bytes = serde_json::to_vec_pretty(&self.data).map_err(|e| e.to_string())?;
        crate::util::write_atomic(&self.path, &bytes, Some(0o600)).map_err(|e| format!("{}: {e}", self.path.display()))
    }

    /// The pairing key of a device, decoded.
    pub fn key(&self, device_id: &str) -> Option<[u8; 32]> {
        self.data
            .devices
            .get(device_id)
            .and_then(|s| twinlet_proto::tlp::auth::decode_key(&s.key).ok())
    }

    /// The pairing key as stored (base64url).
    pub fn key_b64(&self, device_id: &str) -> Option<String> {
        self.data.devices.get(device_id).map(|s| s.key.clone())
    }

    /// Store a device key.
    pub fn set_key(&mut self, device_id: &str, key: &[u8; 32]) -> Result<(), String> {
        self.data.devices.insert(
            device_id.to_string(),
            DeviceSecret {
                key: twinlet_proto::tlp::auth::encode_key(key),
            },
        );
        self.save()
    }

    /// Forget a device key.
    pub fn remove_key(&mut self, device_id: &str) -> Result<(), String> {
        if self.data.devices.remove(device_id).is_some() {
            self.save()?;
        }
        Ok(())
    }

    /// Saved networks (with passwords: callers must not expose them).
    pub fn wifi(&self) -> &[WifiNetwork] {
        &self.data.wifi
    }

    /// The default network, else the first one.
    pub fn default_wifi(&self) -> Option<&WifiNetwork> {
        self.data
            .wifi
            .iter()
            .find(|w| w.default)
            .or_else(|| self.data.wifi.first())
    }

    /// Add, replace (`password: Some`) or delete (`None`) a network.
    pub fn set_wifi(&mut self, ssid: &str, password: Option<String>, default: bool) -> Result<(), String> {
        self.data.wifi.retain(|w| w.ssid != ssid);
        if let Some(password) = password {
            if default {
                for w in &mut self.data.wifi {
                    w.default = false;
                }
            }
            let is_default = default || self.data.wifi.is_empty();
            self.data.wifi.push(WifiNetwork {
                ssid: ssid.to_string(),
                password,
                default: is_default,
            });
        }
        self.save()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::PermissionsExt;

    #[test]
    fn file_is_private_and_round_trips() {
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path().join("data/secrets.json");
        let mut s = Secrets::load(&p).unwrap();
        s.set_key("desk", &[7u8; 32]).unwrap();
        s.set_wifi("home", Some("pw".into()), true).unwrap();
        let mode = std::fs::metadata(&p).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o600);
        let s = Secrets::load(&p).unwrap();
        assert_eq!(s.key("desk"), Some([7u8; 32]));
        assert_eq!(s.default_wifi().unwrap().ssid, "home");
    }
}
