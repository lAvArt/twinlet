// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT

//! Where Twinlet keeps things ([`Paths`], `04-data-model.md` § On disk) and the process
//! environment every crate receives ([`Env`]).

use std::path::{Path, PathBuf};

/// `TWINLET_HOME`: relocates config, data, cache, state and runtime directories under one directory.
pub const ENV_HOME: &str = "TWINLET_HOME";
/// `TWINLET_NO_NETWORK=1`: every internet-reaching feature fails with NETWORK_DISABLED.
pub const ENV_NO_NETWORK: &str = "TWINLET_NO_NETWORK";
/// `TWINLET_ARDUINO_CLI`: absolute path to arduino-cli, overriding auto-detection.
pub const ENV_ARDUINO_CLI: &str = "TWINLET_ARDUINO_CLI";

/// The runtime version (workspace version, equal to `project.json` `version`).
pub const VERSION: &str = env!("CARGO_PKG_VERSION");
/// `contracts_version` spoken in the control-API handshake.
pub const CONTRACTS_VERSION: i64 = 1;

/// The five base directories and every well-known file under them. All paths are absolute.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Paths {
    /// `$XDG_CONFIG_HOME/twinlet` or `$TWINLET_HOME/config`.
    pub config_dir: PathBuf,
    /// `$XDG_DATA_HOME/twinlet` or `$TWINLET_HOME/data`.
    pub data_dir: PathBuf,
    /// `$XDG_CACHE_HOME/twinlet` or `$TWINLET_HOME/cache`. Safe to delete at any time.
    pub cache_dir: PathBuf,
    /// `$XDG_STATE_HOME/twinlet` or `$TWINLET_HOME/state`.
    pub state_dir: PathBuf,
    /// `$XDG_RUNTIME_DIR/twinlet` or `$TWINLET_HOME/run`.
    pub runtime_dir: PathBuf,
}

impl Paths {
    /// Resolve from the process environment: `TWINLET_HOME` if set and non-empty, else XDG.
    pub fn from_env() -> Paths {
        Paths::resolve(|k| std::env::var_os(k).filter(|v| !v.is_empty()).map(PathBuf::from))
    }

    /// Everything under one directory, as `TWINLET_HOME` does. Used by tests.
    pub fn under(home: impl AsRef<Path>) -> Paths {
        let h = home.as_ref();
        Paths {
            config_dir: h.join("config"),
            data_dir: h.join("data"),
            cache_dir: h.join("cache"),
            state_dir: h.join("state"),
            runtime_dir: h.join("run"),
        }
    }

    /// Resolve with an injectable variable lookup (for tests of the XDG rules).
    ///
    /// XDG fallbacks follow the base-directory specification. When `XDG_RUNTIME_DIR` is unset (no
    /// logind session, e.g. some containers) the runtime directory falls back to
    /// `<state_dir>/run`, which is private to the user like the real runtime directory.
    pub fn resolve(var: impl Fn(&str) -> Option<PathBuf>) -> Paths {
        if let Some(home) = var(ENV_HOME) {
            return Paths::under(absolute(home));
        }
        let user_home = var("HOME").unwrap_or_else(|| PathBuf::from("/"));
        let xdg = |name: &str, default: &str| -> PathBuf {
            var(name)
                .filter(|p| p.is_absolute())
                .unwrap_or_else(|| user_home.join(default))
                .join("twinlet")
        };
        let state_dir = xdg("XDG_STATE_HOME", ".local/state");
        let runtime_dir = var("XDG_RUNTIME_DIR")
            .filter(|p| p.is_absolute())
            .map(|p| p.join("twinlet"))
            .unwrap_or_else(|| state_dir.join("run"));
        Paths {
            config_dir: xdg("XDG_CONFIG_HOME", ".config"),
            data_dir: xdg("XDG_DATA_HOME", ".local/share"),
            cache_dir: xdg("XDG_CACHE_HOME", ".cache"),
            state_dir,
            runtime_dir,
        }
    }

    /// Create the five base directories (data and runtime directories with mode 0700, also when they
    /// existed already with a wider mode).
    pub fn ensure_dirs(&self) -> std::io::Result<()> {
        use std::os::unix::fs::PermissionsExt;
        for d in [&self.config_dir, &self.data_dir, &self.cache_dir, &self.state_dir] {
            std::fs::create_dir_all(d)?;
        }
        std::fs::create_dir_all(&self.runtime_dir)?;
        for d in [&self.data_dir, &self.runtime_dir] {
            std::fs::set_permissions(d, std::fs::Permissions::from_mode(0o700))?;
        }
        Ok(())
    }

    // ---- config ------------------------------------------------------------------------------------------
    /// `config.toml` (shape: `$defs/Config`).
    pub fn config_file(&self) -> PathBuf {
        self.config_dir.join("config.toml")
    }

    // ---- data --------------------------------------------------------------------------------------------
    /// SQLite database (owner: the daemon).
    pub fn db(&self) -> PathBuf {
        self.data_dir.join("twinlet.db")
    }
    /// Pairing keys and Wi-Fi (mode 0600).
    pub fn secrets(&self) -> PathBuf {
        self.data_dir.join("secrets.json")
    }
    /// All sketches.
    pub fn sketches_dir(&self) -> PathBuf {
        self.data_dir.join("sketches")
    }
    /// One sketch directory.
    pub fn sketch_dir(&self, sketch_id: &str) -> PathBuf {
        self.sketches_dir().join(sketch_id)
    }
    /// All cached map areas.
    pub fn areas_dir(&self) -> PathBuf {
        self.data_dir.join("areas")
    }
    /// One area directory (`meta.json` + layer files).
    pub fn area_dir(&self, area_id: &str) -> PathBuf {
        self.areas_dir().join(area_id)
    }
    /// `areas/index.json`.
    pub fn areas_index(&self) -> PathBuf {
        self.areas_dir().join("index.json")
    }
    /// All imported models.
    pub fn models_dir(&self) -> PathBuf {
        self.data_dir.join("models")
    }
    /// One model directory.
    pub fn model_dir(&self, model_id: &str) -> PathBuf {
        self.models_dir().join(model_id)
    }
    /// `models/index.json`.
    pub fn models_index(&self) -> PathBuf {
        self.models_dir().join("index.json")
    }
    /// Simulator specs.
    pub fn sims_dir(&self) -> PathBuf {
        self.data_dir.join("sims")
    }
    /// One simulator spec file.
    pub fn sim_file(&self, sim_id: &str) -> PathBuf {
        self.sims_dir().join(format!("{sim_id}.json"))
    }
    /// Workspace exports (`exports/<timestamp>/`).
    pub fn exports_dir(&self) -> PathBuf {
        self.data_dir.join("exports")
    }
    /// Fetched runtime binaries (`runtime/<version>/twinlet`).
    pub fn runtime_install_dir(&self, version: &str) -> PathBuf {
        self.data_dir.join("runtime").join(version)
    }
    /// `runtime/current`: text file naming the active version.
    pub fn runtime_current(&self) -> PathBuf {
        self.data_dir.join("runtime").join("current")
    }
    /// arduino-cli fetched by Twinlet itself.
    pub fn arduino_cli_dir(&self, version: &str) -> PathBuf {
        self.data_dir.join("runtime").join("arduino-cli").join(version)
    }
    /// The studio's own Chromium profile.
    pub fn browser_profile(&self) -> PathBuf {
        self.data_dir.join("browser")
    }
    /// The udev rule text the privileged step copies.
    pub fn udev_rule_file(&self) -> PathBuf {
        self.data_dir.join("udev").join("70-twinlet-serial.rules")
    }

    // ---- cache -------------------------------------------------------------------------------------------
    /// Build directory for one sketch (copied sketch + generated `twinlet_config.h`).
    pub fn build_dir(&self, sketch_id: &str) -> PathBuf {
        self.cache_dir.join("build").join(sketch_id)
    }
    /// Raw Overpass responses.
    pub fn overpass_cache(&self) -> PathBuf {
        self.cache_dir.join("overpass")
    }
    /// Place-search responses.
    pub fn geocode_cache(&self) -> PathBuf {
        self.cache_dir.join("geocode")
    }
    /// Map snapshots.
    pub fn snapshots_dir(&self) -> PathBuf {
        self.cache_dir.join("snapshots")
    }

    // ---- state -------------------------------------------------------------------------------------------
    /// `daemon.log`.
    pub fn log_file(&self) -> PathBuf {
        self.state_dir.join("daemon.log")
    }

    // ---- runtime -----------------------------------------------------------------------------------------
    /// The control socket (mode 0600).
    pub fn control_socket(&self) -> PathBuf {
        self.runtime_dir.join("control.sock")
    }
    /// One-daemon-per-user lock file.
    pub fn daemon_lock(&self) -> PathBuf {
        self.runtime_dir.join("daemon.lock")
    }
    /// `studio.json` (mode 0600): `{port, token}` of the loopback studio server.
    pub fn studio_session(&self) -> PathBuf {
        self.runtime_dir.join("studio.json")
    }
}

fn absolute(p: PathBuf) -> PathBuf {
    if p.is_absolute() {
        p
    } else {
        std::env::current_dir().map(|d| d.join(&p)).unwrap_or(p)
    }
}

/// What every crate gets from the process: paths, whether the network may be used, the version.
#[derive(Debug, Clone)]
pub struct Env {
    /// Directories and files.
    pub paths: Paths,
    /// False when `TWINLET_NO_NETWORK=1`. The daemon additionally honours `map.network` from config.
    pub network: bool,
    /// Runtime version.
    pub version: &'static str,
}

impl Env {
    /// From the process environment (`TWINLET_HOME`, XDG, `TWINLET_NO_NETWORK`).
    pub fn from_env() -> Env {
        Env {
            paths: Paths::from_env(),
            network: std::env::var(ENV_NO_NETWORK).map(|v| v != "1").unwrap_or(true),
            version: VERSION,
        }
    }

    /// Everything under `home`, network off. For tests.
    pub fn for_test(home: impl AsRef<Path>) -> Env {
        Env {
            paths: Paths::under(home),
            network: false,
            version: VERSION,
        }
    }

    /// `Err(NETWORK_DISABLED)` when the network is off; call before any internet request.
    pub fn require_network(&self) -> Result<(), crate::ApiError> {
        if self.network {
            Ok(())
        } else {
            Err(crate::ApiError::network_disabled())
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;

    fn lookup(vars: &[(&str, &str)]) -> impl Fn(&str) -> Option<PathBuf> {
        let m: HashMap<String, PathBuf> = vars.iter().map(|(k, v)| (k.to_string(), PathBuf::from(v))).collect();
        move |k| m.get(k).cloned()
    }

    #[test]
    fn twinlet_home_wins() {
        let p = Paths::resolve(lookup(&[("TWINLET_HOME", "/tmp/th"), ("XDG_DATA_HOME", "/x")]));
        assert_eq!(p.db(), PathBuf::from("/tmp/th/data/twinlet.db"));
        assert_eq!(p.control_socket(), PathBuf::from("/tmp/th/run/control.sock"));
        assert_eq!(p.config_file(), PathBuf::from("/tmp/th/config/config.toml"));
    }

    #[test]
    fn ensure_dirs_makes_the_data_folder_private() {
        use std::os::unix::fs::PermissionsExt;
        let t = tempfile::tempdir().unwrap();
        let p = Paths::under(t.path());
        std::fs::create_dir_all(&p.data_dir).unwrap();
        std::fs::set_permissions(&p.data_dir, std::fs::Permissions::from_mode(0o755)).unwrap();
        p.ensure_dirs().unwrap();
        let mode = |d: &Path| std::fs::metadata(d).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode(&p.data_dir), 0o700);
        assert_eq!(mode(&p.runtime_dir), 0o700);
    }

    #[test]
    fn xdg_defaults() {
        let p = Paths::resolve(lookup(&[("HOME", "/home/u"), ("XDG_RUNTIME_DIR", "/run/user/1000")]));
        assert_eq!(p.data_dir, PathBuf::from("/home/u/.local/share/twinlet"));
        assert_eq!(p.cache_dir, PathBuf::from("/home/u/.cache/twinlet"));
        assert_eq!(p.state_dir, PathBuf::from("/home/u/.local/state/twinlet"));
        assert_eq!(p.config_dir, PathBuf::from("/home/u/.config/twinlet"));
        assert_eq!(p.control_socket(), PathBuf::from("/run/user/1000/twinlet/control.sock"));
        let p = Paths::resolve(lookup(&[("HOME", "/home/u")]));
        assert_eq!(p.runtime_dir, PathBuf::from("/home/u/.local/state/twinlet/run"));
    }
}
