// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT

//! DTR/RTS line-state policy: what Twinlet does with a port's modem lines, as data, plus a model of the ESP32
//! built-in USB-Serial/JTAG reset logic the policy is checked against.
//!
//! * **Opening never touches the lines** ([`OPEN_TOUCHES_LINES`]). Linux itself asserts DTR and RTS when a tty is
//!   opened (the tty layer raises both while the baud rate is not B0), and `cdc_acm` sends them to the board in
//!   *one* `SET_CONTROL_LINE_STATE` request, so the chip sees `(DTR, RTS)` go from `(0, 0)` straight to `(1, 1)`.
//!   On the USB-Serial/JTAG controller that is neither a reset nor a boot-mode request.
//! * **Closing leaves the lines alone**: `HUPCL` is cleared (`tty.rs`), so the last close does not drop them.
//! * **Restarting the board** ([`RESET_SEQUENCE`]) changes both lines at once in every step (`TIOCMSET`), first
//!   to idle `(0, 0)` so no boot-mode strap left behind by another program survives, then `RTS` alone (reset),
//!   then idle again (normal boot), then a short `DTR` pulse for AVR boards (their reset capacitor fires on it).
//!
//! The model ([`EspUsbJtag`]) follows esptool's documented sequences for the USB-Serial/JTAG controller
//! (`ClassicReset`/`USBJTAGSerialReset`): the chip is held in reset while `RTS = 1` and `DTR = 0`; it boots into
//! the ROM download mode when that reset was entered with the strap armed, i.e. after `(DTR 1, RTS 0)` and then
//! `(1, 1)` without passing through `(0, 0)` (esptool: "go through (1,1) instead of (0,0)"); otherwise it boots
//! normally. It is a model for tests, not a datasheet: nothing here is checked on a real chip.

/// Opening a port sets no modem line from Twinlet's side (the kernel's own simultaneous DTR+RTS assert stays).
pub const OPEN_TOUCHES_LINES: bool = false;

/// One step of a line sequence: both lines are set together (one ioctl), then held for `hold_ms`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Step {
    /// DTR asserted.
    pub dtr: bool,
    /// RTS asserted.
    pub rts: bool,
    /// How long to hold this state.
    pub hold_ms: u64,
}

const fn step(dtr: bool, rts: bool, hold_ms: u64) -> Step {
    Step { dtr, rts, hold_ms }
}

/// The software reset (`serial.open {reset: true}`, `board_identify {probe: "reset"}`).
pub const RESET_SEQUENCE: &[Step] = &[
    // Idle: clears any download strap another program may have left armed.
    step(false, false, 20),
    // RTS alone: ESP32 auto-reset circuits and the built-in USB-Serial/JTAG hold the chip in reset.
    step(false, true, 120),
    // Idle again: the chip leaves reset with DTR released, so it boots its program (not the boot loader).
    step(false, false, 50),
    // A short DTR pulse: AVR boards (Uno, Nano, Mega) reset on this edge through their capacitor.
    step(true, false, 100),
    // Both released at the end; no boot-mode strap is left asserted.
    step(false, false, 0),
];

/// Modem line state.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct Lines {
    /// DTR asserted.
    pub dtr: bool,
    /// RTS asserted.
    pub rts: bool,
}

/// How the modelled chip came out of a reset.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Boot {
    /// Runs its program.
    Normal,
    /// ROM download mode (the boot loader; the sketch does not run).
    Download,
}

/// The ESP32 USB-Serial/JTAG controller's reset logic, as esptool drives it.
#[derive(Debug, Clone, Default)]
pub struct EspUsbJtag {
    /// Current lines.
    pub lines: Lines,
    /// Held in reset right now.
    pub in_reset: bool,
    /// The download strap is armed (seen `(1, 0)`, not yet cleared by `(0, 0)`).
    strap: bool,
    /// The strap was armed when the current reset began.
    reset_strap: bool,
    /// Resets so far.
    pub resets: u32,
    /// How each reset ended, in order.
    pub boots: Vec<Boot>,
}

impl EspUsbJtag {
    /// A chip whose host has not set any line yet (`(0, 0)`).
    pub fn new() -> EspUsbJtag {
        EspUsbJtag::default()
    }

    /// The host sets both lines in one request.
    pub fn set(&mut self, dtr: bool, rts: bool) {
        let next = Lines { dtr, rts };
        if next == self.lines {
            return;
        }
        self.lines = next;
        match (dtr, rts) {
            (true, false) => self.strap = true,
            (false, false) => self.strap = false,
            _ => {}
        }
        let reset_now = rts && !dtr;
        if reset_now && !self.in_reset {
            self.in_reset = true;
            self.resets += 1;
            self.reset_strap = self.strap;
        } else if !reset_now && self.in_reset {
            self.in_reset = false;
            self.boots
                .push(if self.reset_strap { Boot::Download } else { Boot::Normal });
            self.reset_strap = false;
        }
    }

    /// Run a sequence of steps.
    pub fn run(&mut self, seq: &[Step]) {
        for s in seq {
            self.set(s.dtr, s.rts);
        }
    }

    /// What Linux does on `open(2)`: both lines asserted in one request.
    pub fn kernel_open(&mut self) {
        self.set(true, true);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// esptool's `USBJTAGSerialReset` (download mode).
    const ESPTOOL_DOWNLOAD: &[Step] = &[
        step(false, false, 100),
        step(true, false, 100),
        step(true, true, 0),
        step(false, true, 100),
        step(false, false, 0),
    ];

    #[test]
    fn a_plain_open_neither_resets_nor_enters_the_boot_loader() {
        assert!(!OPEN_TOUCHES_LINES, "open() must not issue TIOCMBIS/TIOCMBIC/TIOCMSET");
        let mut chip = EspUsbJtag::new();
        chip.kernel_open();
        assert_eq!((chip.resets, chip.in_reset), (0, false));
        // Another program left (DTR 1, RTS 0): our open still only adds RTS, with DTR up: no reset.
        let mut chip = EspUsbJtag::new();
        chip.set(true, false);
        chip.kernel_open();
        assert_eq!((chip.resets, chip.in_reset), (0, false));
        assert!(chip.boots.is_empty());
    }

    #[test]
    fn our_reset_restarts_once_into_the_program_and_releases_both_lines() {
        for prior in [(false, false), (true, false), (false, true), (true, true)] {
            let mut chip = EspUsbJtag::new();
            chip.set(prior.0, prior.1);
            chip.set(false, false);
            chip.set(prior.0, prior.1);
            chip.kernel_open();
            let before = chip.resets;
            chip.run(RESET_SEQUENCE);
            assert_eq!(chip.resets - before, 1, "exactly one reset from prior {prior:?}");
            assert_eq!(
                chip.boots.last(),
                Some(&Boot::Normal),
                "normal boot from prior {prior:?}"
            );
            assert_eq!(chip.lines, Lines { dtr: false, rts: false });
            assert!(!chip.in_reset);
        }
        // Even with the strap armed right before (another program's (1, 0), then our open's (1, 1)).
        let mut chip = EspUsbJtag::new();
        chip.set(true, false);
        chip.kernel_open();
        chip.run(RESET_SEQUENCE);
        assert_eq!(chip.boots, vec![Boot::Normal]);
        let last = RESET_SEQUENCE.last().unwrap();
        assert!(!last.dtr && !last.rts);
    }

    #[test]
    fn the_model_knows_esptools_download_sequence() {
        let mut chip = EspUsbJtag::new();
        chip.run(ESPTOOL_DOWNLOAD);
        assert_eq!(chip.resets, 1);
        assert_eq!(chip.boots, vec![Boot::Download]);
        // The naive "DTR off first" restart from a state reached through (1, 0) would land in the boot loader.
        let mut chip = EspUsbJtag::new();
        chip.set(true, false);
        chip.kernel_open();
        chip.set(false, true);
        chip.set(false, false);
        assert_eq!(chip.boots, vec![Boot::Download]);
    }

    #[test]
    fn setting_rts_before_dtr_in_two_requests_would_reset() {
        let mut chip = EspUsbJtag::new();
        chip.set(false, true); // RTS first ...
        chip.set(true, true); // ... then DTR
        assert_eq!(
            chip.resets, 1,
            "this is why Twinlet never sets the lines itself on open"
        );
        assert_eq!(chip.boots, vec![Boot::Normal]);
    }
}
