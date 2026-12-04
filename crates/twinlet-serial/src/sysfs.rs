// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT

//! Port enumeration from sysfs and `/dev/serial/by-id` (`project.json` `serial.enumeration`): no libudev, no
//! `lsusb`, and **no port is ever opened** to enumerate it. The roots are injectable so tests run against a fake
//! tree.

use std::collections::HashMap;
use std::path::{Path, PathBuf};

use twinlet_proto::model::UsbId;

/// Where the kernel's views live. [`SysRoot::system`] in production; a temp tree in tests.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SysRoot {
    /// `/sys`.
    pub sys: PathBuf,
    /// `/dev` (port paths are `<dev>/<name>`; by-id links are in `<dev>/serial/by-id`).
    pub dev: PathBuf,
    /// `/proc` (holder detection).
    pub proc_: PathBuf,
}

impl SysRoot {
    /// The real system.
    pub fn system() -> SysRoot {
        SysRoot {
            sys: "/sys".into(),
            dev: "/dev".into(),
            proc_: "/proc".into(),
        }
    }

    /// The tree the daemon looks at: the real system, unless `TWINLET_SERIAL_ROOT` names a folder.
    ///
    /// `TWINLET_SERIAL_ROOT=DIR` makes Twinlet see `DIR/sys`, `DIR/dev` and `DIR/proc` (or the real `/proc` when
    /// `DIR/proc` does not exist) instead of the system's: the layout of the serial tests' fake tree, whose port
    /// nodes are links to pseudo-terminals. Sandboxed end-to-end and screenshot runs of the real daemon set it so
    /// they only ever see pretend boards and never a real port such as `/dev/ttyACM0`. Production never sets it.
    pub fn from_env() -> SysRoot {
        SysRoot::from_env_value(std::env::var_os("TWINLET_SERIAL_ROOT"))
    }

    /// [`SysRoot::from_env`] for a given value of `TWINLET_SERIAL_ROOT` (empty or absent = the real system).
    pub fn from_env_value(value: Option<std::ffi::OsString>) -> SysRoot {
        match value.filter(|v| !v.is_empty()) {
            None => SysRoot::system(),
            Some(v) => {
                let dir = PathBuf::from(v);
                let proc_ = dir.join("proc");
                SysRoot {
                    sys: dir.join("sys"),
                    dev: dir.join("dev"),
                    proc_: if proc_.is_dir() { proc_ } else { PathBuf::from("/proc") },
                }
            }
        }
    }

    /// The device path of a node name (`ttyACM0` -> `/dev/ttyACM0`).
    pub fn dev_path(&self, name: &str) -> String {
        self.dev.join(name).display().to_string()
    }
}

/// A USB serial port as the kernel describes it.
#[derive(Debug, Clone, PartialEq)]
pub struct RawPort {
    /// Node name, e.g. `ttyACM0`.
    pub name: String,
    /// Device path, e.g. `/dev/ttyACM0`.
    pub path: String,
    /// USB identity (absent for a tty without a USB ancestor).
    pub usb: Option<UsbId>,
    /// USB product string (untrusted).
    pub product: Option<String>,
    /// USB manufacturer string (untrusted).
    pub manufacturer: Option<String>,
    /// Kernel driver bound to the USB interface.
    pub driver: Option<String>,
    /// sysfs name of the USB device (`3-1`): its physical position, used when there is no serial number.
    pub usb_path: Option<String>,
}

/// The stable identity of an adapter: survives a new `/dev` name.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Identity {
    /// Vendor id.
    pub vid: String,
    /// Product id.
    pub pid: String,
    /// USB serial number.
    pub serial: Option<String>,
    /// Physical USB position.
    pub usb_path: Option<String>,
}

impl Identity {
    /// Identity of an enumerated port.
    pub fn of(p: &RawPort) -> Option<Identity> {
        p.usb.as_ref().map(|u| Identity {
            vid: u.vid.clone(),
            pid: u.pid.clone(),
            serial: u.serial.clone(),
            usb_path: p.usb_path.clone(),
        })
    }

    /// Same adapter? With a serial number the vendor and serial must agree (the product id may change, e.g. an
    /// ESP32-S2/S3 in ROM download mode); without one, the same vendor, product and physical position.
    pub fn same_as(&self, other: &Identity) -> bool {
        if self.vid != other.vid {
            return false;
        }
        match (&self.serial, &other.serial) {
            (Some(a), Some(b)) => a == b,
            (None, None) => self.pid == other.pid && self.usb_path.is_some() && self.usb_path == other.usb_path,
            _ => false,
        }
    }
}

fn read_trim(p: &Path) -> Option<String> {
    let s = std::fs::read_to_string(p).ok()?;
    let s = s.trim();
    (!s.is_empty()).then(|| s.to_string())
}

fn link_name(p: &Path) -> Option<String> {
    std::fs::read_link(p)
        .ok()
        .and_then(|t| t.file_name().map(|n| n.to_string_lossy().into_owned()))
}

/// Node name -> by-id link name (basename, as in the contract example).
pub fn by_id_map(root: &SysRoot) -> HashMap<String, String> {
    let mut m = HashMap::new();
    if let Ok(rd) = std::fs::read_dir(root.dev.join("serial").join("by-id")) {
        for e in rd.flatten() {
            if let Some(target) = link_name(&e.path()) {
                m.insert(target, e.file_name().to_string_lossy().into_owned());
            }
        }
    }
    m
}

/// Is this tty name one Twinlet manages (USB serial)?
pub fn is_usb_tty_name(name: &str) -> bool {
    let num = |rest: &str| !rest.is_empty() && rest.bytes().all(|b| b.is_ascii_digit());
    name.strip_prefix("ttyUSB").is_some_and(num) || name.strip_prefix("ttyACM").is_some_and(num)
}

/// Every `ttyUSB*`/`ttyACM*` present, sorted by name (numerically).
pub fn enumerate(root: &SysRoot) -> Vec<RawPort> {
    let by_id = by_id_map(root);
    let mut out = Vec::new();
    let Ok(rd) = std::fs::read_dir(root.sys.join("class").join("tty")) else {
        return out;
    };
    for e in rd.flatten() {
        let name = e.file_name().to_string_lossy().into_owned();
        if !is_usb_tty_name(&name) {
            continue;
        }
        out.push(describe(root, &name, &by_id));
    }
    out.sort_by_key(|a| natural_key(&a.name));
    out
}

fn natural_key(name: &str) -> (String, u64) {
    let split = name.find(|c: char| c.is_ascii_digit()).unwrap_or(name.len());
    (name[..split].to_string(), name[split..].parse().unwrap_or(0))
}

fn describe(root: &SysRoot, name: &str, by_id: &HashMap<String, String>) -> RawPort {
    let class = root.sys.join("class").join("tty").join(name);
    let mut port = RawPort {
        name: name.to_string(),
        path: root.dev_path(name),
        usb: None,
        product: None,
        manufacturer: None,
        driver: None,
        usb_path: None,
    };
    let Ok(dev) = std::fs::canonicalize(class.join("device")) else {
        return port;
    };
    // Walk up from the tty's device: the first directory with `bInterfaceNumber` is the USB interface (its
    // driver is cdc_acm, ch341, cp210x, ...); the first with `idVendor` is the USB device.
    let mut dir: Option<&Path> = Some(dev.as_path());
    let mut interface: Option<PathBuf> = None;
    let mut usb_dev: Option<PathBuf> = None;
    let stop = std::fs::canonicalize(&root.sys).unwrap_or_else(|_| root.sys.clone());
    while let Some(d) = dir {
        if !d.starts_with(&stop) || d == stop {
            break;
        }
        if interface.is_none() && d.join("bInterfaceNumber").exists() {
            interface = Some(d.to_path_buf());
        }
        if d.join("idVendor").exists() {
            usb_dev = Some(d.to_path_buf());
            break;
        }
        dir = d.parent();
    }
    port.driver = interface
        .as_deref()
        .and_then(|i| link_name(&i.join("driver")))
        .or_else(|| link_name(&dev.join("driver")));
    if let Some(u) = usb_dev {
        let vid = read_trim(&u.join("idVendor")).map(|s| s.to_ascii_lowercase());
        let pid = read_trim(&u.join("idProduct")).map(|s| s.to_ascii_lowercase());
        if let (Some(vid), Some(pid)) = (vid, pid) {
            port.usb = Some(UsbId {
                vid,
                pid,
                serial: read_trim(&u.join("serial")),
                by_id: by_id.get(name).cloned(),
            });
        }
        port.product = read_trim(&u.join("product"));
        port.manufacturer = read_trim(&u.join("manufacturer"));
        port.usb_path = u.file_name().map(|n| n.to_string_lossy().into_owned());
    }
    port
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn serial_root_override() {
        assert_eq!(SysRoot::from_env_value(None), SysRoot::system());
        assert_eq!(SysRoot::from_env_value(Some("".into())), SysRoot::system());
        let d = tempfile::tempdir().unwrap();
        let r = SysRoot::from_env_value(Some(d.path().as_os_str().to_owned()));
        assert_eq!(r.sys, d.path().join("sys"));
        assert_eq!(r.dev, d.path().join("dev"));
        assert_eq!(r.proc_, PathBuf::from("/proc"), "no fake proc: the real one");
        assert_eq!(
            r.dev_path("ttyACM0"),
            d.path().join("dev/ttyACM0").display().to_string()
        );
        std::fs::create_dir_all(d.path().join("proc")).unwrap();
        let r = SysRoot::from_env_value(Some(d.path().as_os_str().to_owned()));
        assert_eq!(r.proc_, d.path().join("proc"));
    }

    #[test]
    fn names() {
        assert!(is_usb_tty_name("ttyACM0"));
        assert!(is_usb_tty_name("ttyUSB12"));
        assert!(!is_usb_tty_name("ttyS0"));
        assert!(!is_usb_tty_name("ttyACM"));
    }

    #[test]
    fn identity_rules() {
        let a = Identity {
            vid: "303a".into(),
            pid: "1001".into(),
            serial: Some("X".into()),
            usb_path: Some("3-1".into()),
        };
        let mut b = a.clone();
        b.pid = "0002".into();
        b.usb_path = Some("3-2".into());
        assert!(a.same_as(&b));
        let c = Identity {
            serial: None,
            ..a.clone()
        };
        assert!(!a.same_as(&c));
        assert!(c.same_as(&c.clone()));
    }
}
