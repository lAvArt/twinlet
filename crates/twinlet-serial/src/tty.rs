// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT

//! Opening and configuring a serial node: exclusive (`TIOCEXCL`), raw 8N1 at any baud (`termios2`/`BOTHER`),
//! `HUPCL` cleared so closing does not drop DTR (which resets many boards), and modem lines left alone unless a
//! reset is asked for (the policy and its model: `modem.rs`). Reads and writes are non-blocking through tokio's `AsyncFd`.

use std::os::fd::{AsRawFd, OwnedFd};
use std::path::Path;
use std::time::Duration;

use nix::errno::Errno;
use nix::fcntl::{OFlag, open};
use nix::libc;
use nix::sys::stat::Mode;
use tokio::io::Interest;
use tokio::io::unix::AsyncFd;

/// An open port.
pub struct Tty {
    fd: AsyncFd<OwnedFd>,
}

/// Why opening failed, already mapped to what the user can do about it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum OpenError {
    /// EACCES / EPERM.
    Permission,
    /// EBUSY: someone holds it exclusively.
    Busy,
    /// ENOENT / ENXIO / ENODEV: gone.
    NotFound,
    /// Anything else.
    Other(String),
}

fn ioctl_err(r: libc::c_int) -> Result<(), Errno> {
    if r < 0 { Err(Errno::last()) } else { Ok(()) }
}

impl Tty {
    /// Open `path` quietly at `baud`.
    pub fn open(path: &Path, baud: u32) -> Result<Tty, OpenError> {
        let fd = open(
            path,
            OFlag::O_RDWR | OFlag::O_NOCTTY | OFlag::O_NONBLOCK | OFlag::O_CLOEXEC,
            Mode::empty(),
        )
        .map_err(|e| match e {
            Errno::EACCES | Errno::EPERM => OpenError::Permission,
            Errno::EBUSY => OpenError::Busy,
            Errno::ENOENT | Errno::ENXIO | Errno::ENODEV => OpenError::NotFound,
            e => OpenError::Other(e.desc().to_string()),
        })?;
        // Exclusive: further open(2) calls by other programs fail with EBUSY while we hold it.
        // SAFETY: plain ioctl on an fd we own, no argument.
        let _ = ioctl_err(unsafe { libc::ioctl(fd.as_raw_fd(), libc::TIOCEXCL as _) });
        configure(&fd, baud).map_err(|e| OpenError::Other(format!("cannot configure the port: {}", e.desc())))?;
        // SAFETY: `fd` is an OwnedFd we just opened; AsyncFd owns it from here and never replaces it.
        let fd = unsafe { AsyncFd::register_with_interest(fd, Interest::READABLE | Interest::WRITABLE) }
            .map_err(|e| OpenError::Other(e.to_string()))?;
        Ok(Tty { fd })
    }

    /// Change the speed of an open port.
    pub fn set_baud(&self, baud: u32) -> Result<(), String> {
        configure(self.fd.get_ref(), baud).map_err(|e| e.desc().to_string())
    }

    /// Read what is available (waits until something is). `Ok(0)` or an error means the port went away.
    pub async fn read(&self, buf: &mut [u8]) -> std::io::Result<usize> {
        loop {
            let mut guard = self.fd.readable().await?;
            match guard.try_io(|inner| nix::unistd::read(inner.get_ref(), buf).map_err(std::io::Error::from)) {
                Ok(r) => return r,
                Err(_would_block) => continue,
            }
        }
    }

    /// Write everything.
    pub async fn write_all(&self, mut data: &[u8]) -> std::io::Result<()> {
        while !data.is_empty() {
            let mut guard = self.fd.writable().await?;
            match guard.try_io(|inner| nix::unistd::write(inner.get_ref(), data).map_err(std::io::Error::from)) {
                Ok(Ok(0)) => return Err(std::io::Error::other("port accepted no data")),
                Ok(Ok(n)) => data = &data[n..],
                Ok(Err(e)) => return Err(e),
                Err(_would_block) => continue,
            }
        }
        Ok(())
    }

    /// Restart the board with [`crate::modem::RESET_SEQUENCE`]: both lines are set together in each step
    /// (`TIOCMGET` + `TIOCMSET`): idle, RTS alone (ESP32 auto-reset circuits and the built-in USB-Serial/JTAG
    /// reset without entering the boot loader), idle, then a short DTR pulse (AVR boards reset on that edge through
    /// their capacitor). Both lines end released, so no boot-mode strap is left asserted.
    /// Returns `Err` when the port has no modem lines (e.g. a pseudo-terminal).
    pub async fn pulse_reset(&self) -> Result<(), String> {
        let fd = self.fd.get_ref().as_raw_fd();
        let set = |dtr: bool, rts: bool| -> Result<(), String> {
            let fail = |e: Errno| format!("this port cannot be reset by software ({})", e.desc());
            let mut bits: libc::c_int = 0;
            // SAFETY: TIOCMGET fills an int; TIOCMSET reads one.
            ioctl_err(unsafe { libc::ioctl(fd, libc::TIOCMGET as _, &mut bits as *mut libc::c_int) }).map_err(fail)?;
            bits &= !(libc::TIOCM_DTR | libc::TIOCM_RTS);
            if dtr {
                bits |= libc::TIOCM_DTR;
            }
            if rts {
                bits |= libc::TIOCM_RTS;
            }
            ioctl_err(unsafe { libc::ioctl(fd, libc::TIOCMSET as _, &bits as *const libc::c_int) }).map_err(fail)
        };
        for s in crate::modem::RESET_SEQUENCE {
            set(s.dtr, s.rts)?;
            if s.hold_ms > 0 {
                tokio::time::sleep(Duration::from_millis(s.hold_ms)).await;
            }
        }
        Ok(())
    }
}

impl Drop for Tty {
    fn drop(&mut self) {
        // Give up exclusivity before the descriptor closes: the flag lives on the tty, which can outlive this
        // descriptor (a pseudo-terminal whose master is open, a driver that keeps the port), and the uploader or
        // the next opener would otherwise get EBUSY.
        // SAFETY: plain ioctl on an fd we still own, no argument.
        let _ = ioctl_err(unsafe { libc::ioctl(self.fd.get_ref().as_raw_fd(), libc::TIOCNXCL as _) });
    }
}

/// Raw 8N1 at `baud`, receiver on, modem control lines ignored, HUPCL off, no flow control.
fn configure(fd: &OwnedFd, baud: u32) -> Result<(), Errno> {
    let raw = fd.as_raw_fd();
    // SAFETY: termios2 is plain data; TCGETS2 fills it.
    let mut t: libc::termios2 = unsafe { std::mem::zeroed() };
    ioctl_err(unsafe { libc::ioctl(raw, libc::TCGETS2 as _, &mut t as *mut libc::termios2) })?;
    t.c_iflag &= !(libc::IGNBRK
        | libc::BRKINT
        | libc::PARMRK
        | libc::ISTRIP
        | libc::INLCR
        | libc::IGNCR
        | libc::ICRNL
        | libc::IXON
        | libc::IXOFF
        | libc::IXANY);
    t.c_oflag &= !libc::OPOST;
    t.c_lflag &= !(libc::ECHO | libc::ECHONL | libc::ICANON | libc::ISIG | libc::IEXTEN);
    t.c_cflag &= !(libc::CSIZE | libc::PARENB | libc::CSTOPB | libc::CRTSCTS | libc::HUPCL | libc::CBAUD);
    t.c_cflag |= libc::CS8 | libc::CREAD | libc::CLOCAL | libc::BOTHER;
    t.c_ispeed = baud;
    t.c_ospeed = baud;
    t.c_cc[libc::VMIN] = 1;
    t.c_cc[libc::VTIME] = 0;
    // SAFETY: TCSETS2 reads the struct we pass.
    ioctl_err(unsafe { libc::ioctl(raw, libc::TCSETS2 as _, &t as *const libc::termios2) })
}
