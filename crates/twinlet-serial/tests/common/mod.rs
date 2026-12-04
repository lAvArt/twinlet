// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT

//! Test helpers: a fake sysfs + /dev tree whose port nodes are pseudo-terminals, a recording command runner and
//! a fake link hub. Nothing here touches a real serial device.

#![allow(dead_code)]

use std::os::fd::{AsRawFd, OwnedFd};
use std::os::unix::fs::symlink;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use nix::fcntl::{FcntlArg, FdFlag, OFlag, fcntl};
use tokio::io::Interest;
use tokio::io::unix::AsyncFd;
use tokio::sync::mpsc;
use twinlet_proto::{Env, LinkEnd, LinkHub, TransportMeta};
use twinlet_serial::{CommandRunner, Options, SerialService, SysRoot};

/// How a fake port is wired in sysfs.
#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Kind {
    /// `cdc_acm`: the tty sits directly under the USB interface.
    Acm,
    /// usb-serial (`ch341`, `cp210x`, ...): interface -> port device -> tty.
    UsbSerial,
}

/// A fake system tree.
pub struct FakeSys {
    pub dir: tempfile::TempDir,
    pub root: SysRoot,
}

/// One fake adapter.
pub struct PortSpec<'a> {
    pub name: &'a str,
    pub vid: &'a str,
    pub pid: &'a str,
    pub serial: Option<&'a str>,
    pub product: &'a str,
    pub driver: &'a str,
    pub kind: Kind,
    pub by_id: Option<&'a str>,
    pub usb_path: &'a str,
}

impl FakeSys {
    pub fn new() -> FakeSys {
        let dir = tempfile::tempdir().unwrap();
        let root = SysRoot {
            sys: dir.path().join("sys"),
            dev: dir.path().join("dev"),
            proc_: PathBuf::from("/proc"),
        };
        std::fs::create_dir_all(root.sys.join("class/tty")).unwrap();
        std::fs::create_dir_all(root.dev.join("serial/by-id")).unwrap();
        FakeSys { dir, root }
    }

    /// Add a port whose node links to `node` (a pty slave, or any file).
    pub fn add(&self, s: &PortSpec, node: &Path) -> String {
        let usb = self.root.sys.join("devices/pci0000:00/usb1").join(s.usb_path);
        let iface = usb.join(format!("{}:1.0", s.usb_path));
        std::fs::create_dir_all(&iface).unwrap();
        for (f, v) in [
            ("idVendor", s.vid),
            ("idProduct", s.pid),
            ("product", s.product),
            ("manufacturer", "Test"),
        ] {
            std::fs::write(usb.join(f), format!("{v}\n")).unwrap();
        }
        if let Some(sn) = s.serial {
            std::fs::write(usb.join("serial"), format!("{sn}\n")).unwrap();
        }
        std::fs::write(iface.join("bInterfaceNumber"), "00\n").unwrap();
        let drv = self.root.sys.join("bus/usb/drivers").join(s.driver);
        std::fs::create_dir_all(&drv).unwrap();
        let _ = symlink(&drv, iface.join("driver"));
        let tty_dir = match s.kind {
            Kind::Acm => {
                let t = iface.join("tty").join(s.name);
                std::fs::create_dir_all(&t).unwrap();
                symlink(&iface, t.join("device")).unwrap();
                t
            }
            Kind::UsbSerial => {
                let port_dev = iface.join(s.name);
                std::fs::create_dir_all(&port_dev).unwrap();
                let sdrv = self
                    .root
                    .sys
                    .join("bus/usb-serial/drivers")
                    .join(format!("{}-uart", s.driver));
                std::fs::create_dir_all(&sdrv).unwrap();
                let _ = symlink(&sdrv, port_dev.join("driver"));
                let t = port_dev.join("tty").join(s.name);
                std::fs::create_dir_all(&t).unwrap();
                symlink(&port_dev, t.join("device")).unwrap();
                t
            }
        };
        symlink(&tty_dir, self.root.sys.join("class/tty").join(s.name)).unwrap();
        symlink(node, self.root.dev.join(s.name)).unwrap();
        if let Some(b) = s.by_id {
            symlink(format!("../../{}", s.name), self.root.dev.join("serial/by-id").join(b)).unwrap();
        }
        self.root.dev.join(s.name).display().to_string()
    }

    /// Remove a port (it vanished from the bus).
    pub fn remove(&self, name: &str, usb_path: &str) {
        let _ = std::fs::remove_file(self.root.sys.join("class/tty").join(name));
        let _ = std::fs::remove_file(self.root.dev.join(name));
        if let Ok(rd) = std::fs::read_dir(self.root.dev.join("serial/by-id")) {
            for e in rd.flatten() {
                if std::fs::read_link(e.path()).is_ok_and(|t| t.ends_with(name)) {
                    let _ = std::fs::remove_file(e.path());
                }
            }
        }
        let _ = std::fs::remove_dir_all(self.root.sys.join("devices/pci0000:00/usb1").join(usb_path));
    }

    /// A regular file standing in for a node (enumeration and access tests only).
    pub fn file_node(&self, name: &str, mode: u32) -> PathBuf {
        use std::os::unix::fs::PermissionsExt;
        let p = self.dir.path().join("nodes").join(name);
        std::fs::create_dir_all(p.parent().unwrap()).unwrap();
        std::fs::write(&p, b"").unwrap();
        std::fs::set_permissions(&p, std::fs::Permissions::from_mode(mode)).unwrap();
        p
    }
}

/// The controlling side of a pseudo-terminal: the test plays the board through it.
pub struct Board {
    pub master: AsyncFd<OwnedFd>,
    pub slave_path: PathBuf,
    buf: Vec<u8>,
}

impl Board {
    pub fn new() -> Board {
        let pty = nix::pty::openpty(None, None).unwrap();
        // openpty does not set close-on-exec: without it a child another test spawns (the `sleep` that holds a
        // port in the busy tests) inherits this board's fds and shows up as the holder of this test's port.
        for fd in [&pty.master, &pty.slave] {
            fcntl(fd, FcntlArg::F_SETFD(FdFlag::FD_CLOEXEC)).unwrap();
        }
        let slave_path = nix::unistd::ttyname(&pty.slave).unwrap();
        // Raw on the slave so nothing is echoed or translated before the broker configures it.
        let mut t = nix::sys::termios::tcgetattr(&pty.slave).unwrap();
        nix::sys::termios::cfmakeraw(&mut t);
        nix::sys::termios::tcsetattr(&pty.slave, nix::sys::termios::SetArg::TCSANOW, &t).unwrap();
        drop(pty.slave);
        let fl = fcntl(&pty.master, FcntlArg::F_GETFL).unwrap();
        fcntl(
            &pty.master,
            FcntlArg::F_SETFL(OFlag::from_bits_truncate(fl) | OFlag::O_NONBLOCK),
        )
        .unwrap();
        // SAFETY: we own the master fd and hand it to AsyncFd for its whole life.
        let master = unsafe { AsyncFd::register_with_interest(pty.master, Interest::READABLE | Interest::WRITABLE) }
            .map_err(|e| e.to_string())
            .unwrap();
        Board {
            master,
            slave_path,
            buf: Vec::new(),
        }
    }

    /// Print text as the board.
    pub fn print(&self, text: &str) {
        let mut data = text.as_bytes();
        while !data.is_empty() {
            match nix::unistd::write(self.master.get_ref(), data) {
                Ok(n) => data = &data[n..],
                Err(nix::errno::Errno::EAGAIN) => std::thread::sleep(Duration::from_millis(5)),
                Err(e) => panic!("pty write: {e}"),
            }
        }
    }

    pub fn print_bytes(&self, data: &[u8]) {
        nix::unistd::write(self.master.get_ref(), data).unwrap();
    }

    /// Next line the host wrote, within `timeout`.
    pub async fn read_line(&mut self, timeout: Duration) -> Option<String> {
        let deadline = tokio::time::Instant::now() + timeout;
        loop {
            if let Some(p) = self.buf.iter().position(|b| *b == b'\n') {
                let line: Vec<u8> = self.buf.drain(..=p).collect();
                return Some(
                    String::from_utf8_lossy(&line[..line.len() - 1])
                        .trim_end_matches('\r')
                        .to_string(),
                );
            }
            let mut tmp = [0u8; 1024];
            let r = tokio::time::timeout_at(deadline, self.master.readable()).await;
            let Ok(Ok(mut g)) = r else { return None };
            match g.try_io(|m| nix::unistd::read(m.get_ref(), &mut tmp).map_err(std::io::Error::from)) {
                Ok(Ok(n)) if n > 0 => self.buf.extend_from_slice(&tmp[..n]),
                Ok(_) => {
                    // EIO while nobody has the slave open: wait a little.
                    g.clear_ready();
                    tokio::time::sleep(Duration::from_millis(20)).await;
                }
                Err(_) => {}
            }
        }
    }

    pub fn raw_fd(&self) -> i32 {
        self.master.get_ref().as_raw_fd()
    }
}

/// Records privileged commands instead of running them.
#[derive(Default)]
pub struct RecordingRunner {
    pub calls: Mutex<Vec<Vec<String>>>,
    pub exit: Mutex<Option<i32>>,
}

impl CommandRunner for RecordingRunner {
    fn run(&self, argv: &[String]) -> std::io::Result<Option<i32>> {
        self.calls.lock().unwrap().push(argv.to_vec());
        Ok(*self.exit.lock().unwrap())
    }
}

/// The hub side of one attached session.
pub struct HubSide {
    pub meta: TransportMeta,
    pub from_device: mpsc::Receiver<String>,
    pub to_device: mpsc::Sender<String>,
}

/// A link hub the test drives by hand.
#[derive(Default)]
pub struct FakeHub {
    pub sessions: Mutex<Vec<HubSide>>,
    pub attaches: Mutex<usize>,
}

impl LinkHub for FakeHub {
    fn attach(&self, meta: TransportMeta) -> LinkEnd {
        let (to_host, from_device) = mpsc::channel(256);
        let (to_device, from_host) = mpsc::channel(256);
        self.sessions.lock().unwrap().push(HubSide {
            meta,
            from_device,
            to_device,
        });
        *self.attaches.lock().unwrap() += 1;
        LinkEnd { to_host, from_host }
    }
}

impl FakeHub {
    /// Wait for the `n`-th attach (1-based) and take its hub side.
    pub async fn session(&self, n: usize, timeout: Duration) -> HubSide {
        let deadline = tokio::time::Instant::now() + timeout;
        loop {
            {
                let mut s = self.sessions.lock().unwrap();
                if *self.attaches.lock().unwrap() >= n && !s.is_empty() {
                    return s.remove(0);
                }
            }
            assert!(
                tokio::time::Instant::now() < deadline,
                "no session attached within {timeout:?}"
            );
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    }
}

/// Options for tests: fake tree, recording runner, short timeouts.
pub fn options(sys: &FakeSys, runner: Arc<dyn CommandRunner>) -> Options {
    Options {
        root: sys.root.clone(),
        runner,
        reenumeration_wait: Duration::from_secs(10),
        poll: Duration::from_millis(100),
        away_poll: Duration::from_millis(50),
        adopt_wait: Duration::from_millis(1500),
        ring_lines: 5000,
        banner_wait: Duration::from_millis(500),
        probe: twinlet_serial::ProbeSchedule::STANDARD,
        auto_retry_base: Duration::from_millis(200),
    }
}

pub fn service(sys: &FakeSys, runner: Arc<dyn CommandRunner>) -> (Arc<SerialService>, tempfile::TempDir) {
    let home = tempfile::tempdir().unwrap();
    let env = Arc::new(Env::for_test(home.path()));
    (SerialService::with_options(env, options(sys, runner)), home)
}

pub fn service_with(sys: &FakeSys, opts: Options) -> (Arc<SerialService>, tempfile::TempDir) {
    let _ = sys;
    let home = tempfile::tempdir().unwrap();
    let env = Arc::new(Env::for_test(home.path()));
    (SerialService::with_options(env, opts), home)
}

/// Poll `f` until it returns true.
pub async fn until(timeout: Duration, mut f: impl FnMut() -> bool) -> bool {
    let deadline = tokio::time::Instant::now() + timeout;
    while tokio::time::Instant::now() < deadline {
        if f() {
            return true;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    f()
}

pub fn esp_spec<'a>(name: &'a str, serial: &'a str, usb_path: &'a str) -> PortSpec<'a> {
    PortSpec {
        name,
        vid: "303a",
        pid: "1001",
        serial: Some(serial),
        product: "USB JTAG/serial debug unit",
        driver: "cdc_acm",
        kind: Kind::Acm,
        by_id: None,
        usb_path,
    }
}
