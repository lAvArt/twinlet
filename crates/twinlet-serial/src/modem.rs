// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT

//! DTR/RTS line-state policy: what Twinlet does with a port's modem lines, as data, plus a model of the ESP32
//! built-in USB-Serial/JTAG reset logic the policy is checked against.
//!
//! What happens on the wire, in `(DTR, RTS)` pairs (1 = asserted):
//!
//! * **Opening.** Linux raises both lines when a tty is opened with a non-zero speed, and `cdc_acm` sends them to
//!   the board in *one* `SET_CONTROL_LINE_STATE` request: the board sees `(x, y) -> (1, 1)` without an
//!   intermediate state. Then Twinlet applies the port's [`OpenLines`] policy, again as one request (`TIOCMSET`):
//!   - [`OpenLines::Assert`] (default for Espressif's own USB, vendor `303a`): make sure the lines rest at
//!     `(1, 1)`. Normally they already do and nothing is sent. It matters when another program left the tty at
//!     speed `B0`: then the open raises nothing and setting our speed raises DTR alone (`cdc_acm` does that when
//!     leaving `B0`), which would leave `(1, 0)`, the download-strap state. `(1, 1)` is the state esptool's own
//!     USB-Serial/JTAG sequence passes through without resetting, and DTR asserted is what boards running
//!     TinyUSB CDC treat as "a terminal is listening".
//!   - [`OpenLines::Keep`] (default for every other adapter): send nothing; whatever the kernel did stays. An
//!     Arduino Uno resets on the open itself (its DTR capacitor), exactly as with the Arduino IDE.
//!   - [`OpenLines::Release`]: both lines down `(0, 0)`, for a board whose firmware misbehaves while DTR is up.
//!     Only by a person's choice (config), never a default.
//!
//!   `(1, 0)` and `(0, 1)` are never a resting state: `(0, 1)` holds an Espressif chip in reset and `(1, 0)` arms
//!   its boot-loader strap. A person cannot choose them either.
//! * **Closing** leaves the lines alone: `HUPCL` is cleared (`tty.rs`), so the last close does not drop them.
//! * **Restarting the board** (only when asked: `serial.open {reset: true}`, `board_identify {probe: "reset"}`)
//!   uses [`reset_sequence`]: every step sets both lines at once. Espressif's USB gets idle, RTS alone (reset),
//!   idle ([`ESP_USB_RESET_SEQUENCE`], esptool's `HardReset`); other adapters also get a short DTR pulse at the
//!   end for AVR boards ([`RESET_SEQUENCE`]).
//!
//! The model ([`EspUsbJtag`]) follows Espressif's own reset sequences for the USB-Serial/JTAG controller
//! (esp-pylib `serial_reset.py`, which esptool calls): the chip is held in reset while `(0, 1)`; `(1, 0)` arms
//! the download strap ("Set IO0"); a reset entered with the strap armed boots the ROM download mode (esptool walks
//! `(1, 0) -> (1, 1) -> (0, 1)` to get there), otherwise the chip boots its program. Whether `(0, 0)` clears an
//! armed strap is not documented where we could read it, so the model has both variants ([`Strap`]) and the tests
//! check every policy under both. It is a model for tests, not a datasheet: nothing here ran on a real chip.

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

/// The software reset for adapters other than Espressif's own USB.
pub const RESET_SEQUENCE: &[Step] = &[
    // Idle: clears any download strap another program may have left armed (two-transistor auto-reset circuits).
    step(false, false, 20),
    // RTS alone: ESP32 auto-reset circuits (EN low, IO0 high) hold the chip in reset.
    step(false, true, 120),
    // Idle again: the chip leaves reset with IO0 high, so it boots its program (not the boot loader).
    step(false, false, 50),
    // A short DTR pulse: AVR boards (Uno, Nano, Mega) reset on this edge through their capacitor.
    step(true, false, 100),
    // Both released at the end; no boot-mode strap is left asserted.
    step(false, false, 0),
];

/// The software reset for Espressif's built-in USB (USB-Serial/JTAG): esptool's `HardReset`, framed by idle. No
/// DTR pulse: `(1, 0)` arms that chip's boot-loader strap.
pub const ESP_USB_RESET_SEQUENCE: &[Step] = &[step(false, false, 20), step(false, true, 200), step(false, false, 0)];

/// Modem line state.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct Lines {
    /// DTR asserted.
    pub dtr: bool,
    /// RTS asserted.
    pub rts: bool,
}

impl Lines {
    /// Both up.
    pub const BOTH: Lines = Lines { dtr: true, rts: true };
    /// Both down.
    pub const NONE: Lines = Lines { dtr: false, rts: false };
}

/// What Twinlet does with DTR/RTS right after a port is opened (and after it comes back or is reset).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OpenLines {
    /// Send nothing: the kernel's own assert on open stays.
    Keep,
    /// Make sure both lines rest asserted `(1, 1)`, in one request.
    Assert,
    /// Both lines down `(0, 0)`, in one request.
    Release,
}

impl OpenLines {
    /// The value written in `config.toml` (`keep`, `assert`, `release`; `auto` = the adapter's default = `None`).
    pub fn parse(s: &str) -> Result<Option<OpenLines>, String> {
        match s.trim() {
            "auto" | "" => Ok(None),
            "keep" => Ok(Some(OpenLines::Keep)),
            "assert" => Ok(Some(OpenLines::Assert)),
            "release" => Ok(Some(OpenLines::Release)),
            other => Err(format!(
                "\"{other}\" is not a line policy (use \"auto\", \"keep\", \"assert\" or \"release\")"
            )),
        }
    }

    /// Its name.
    pub fn as_str(self) -> &'static str {
        match self {
            OpenLines::Keep => "keep",
            OpenLines::Assert => "assert",
            OpenLines::Release => "release",
        }
    }

    /// The default for an adapter: Espressif's own USB (vendor `303a`: USB-Serial/JTAG and TinyUSB CDC) rests at
    /// `(1, 1)`; every other adapter is left as the kernel opened it.
    pub fn default_for(vid: Option<&str>) -> OpenLines {
        if vid.is_some_and(|v| v.eq_ignore_ascii_case(ESPRESSIF_VID)) {
            OpenLines::Assert
        } else {
            OpenLines::Keep
        }
    }

    /// What to set, given the lines now: `None` = send nothing.
    pub fn plan(self, now: Lines) -> Option<Lines> {
        let want = match self {
            OpenLines::Keep => return None,
            OpenLines::Assert => Lines::BOTH,
            OpenLines::Release => Lines::NONE,
        };
        (now != want).then_some(want)
    }
}

/// Espressif's USB vendor id.
pub const ESPRESSIF_VID: &str = "303a";

/// The reset sequence for an adapter (by USB vendor id).
pub fn reset_sequence(vid: Option<&str>) -> &'static [Step] {
    if vid.is_some_and(|v| v.eq_ignore_ascii_case(ESPRESSIF_VID)) {
        ESP_USB_RESET_SEQUENCE
    } else {
        RESET_SEQUENCE
    }
}

/// How the modelled chip came out of a reset.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Boot {
    /// Runs its program.
    Normal,
    /// ROM download mode (the boot loader; the sketch does not run).
    Download,
}

/// When an armed download strap is forgotten (not documented where we could read it; tests use both).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum Strap {
    /// `(0, 0)` clears it (and a reset consumes it).
    #[default]
    ClearedByIdle,
    /// Only a reset consumes it (the pessimistic reading).
    ClearedByResetOnly,
}

/// The ESP32 USB-Serial/JTAG controller's reset logic, as Espressif's tools drive it.
#[derive(Debug, Clone, Default)]
pub struct EspUsbJtag {
    /// Which strap variant.
    pub variant: Strap,
    /// Current lines.
    pub lines: Lines,
    /// Held in reset right now.
    pub in_reset: bool,
    /// The download strap is armed.
    pub strap: bool,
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

    /// The same, with a strap variant.
    pub fn with(variant: Strap) -> EspUsbJtag {
        EspUsbJtag {
            variant,
            ..EspUsbJtag::default()
        }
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
            (false, false) if self.variant == Strap::ClearedByIdle => self.strap = false,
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
            self.strap = false;
        }
    }

    /// Set lines.
    pub fn set_lines(&mut self, l: Lines) {
        self.set(l.dtr, l.rts);
    }

    /// Run a sequence of steps.
    pub fn run(&mut self, seq: &[Step]) {
        for s in seq {
            self.set(s.dtr, s.rts);
        }
    }

    /// What Linux does on `open(2)` at a non-zero speed: both lines asserted in one request.
    pub fn kernel_open(&mut self) {
        self.set(true, true);
    }

    /// Open when another program left the tty at `B0`: the open raises nothing, and `cdc_acm` raises DTR alone
    /// when our configuration leaves `B0`.
    pub fn kernel_open_after_b0(&mut self) {
        let rts = self.lines.rts;
        self.set(true, rts);
    }

    /// Apply a policy the way the broker does after opening.
    pub fn apply(&mut self, policy: OpenLines) {
        if let Some(l) = policy.plan(self.lines) {
            self.set_lines(l);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// esp-pylib's `usb_jtag_bootloader_reset` (download mode), in asserted terms.
    const ESPTOOL_DOWNLOAD: &[Step] = &[
        step(false, false, 100),
        step(true, false, 100),
        step(true, true, 0),
        step(false, true, 100),
        step(false, false, 0),
    ];

    const ALL: [(bool, bool); 4] = [(false, false), (true, false), (false, true), (true, true)];
    const VARIANTS: [Strap; 2] = [Strap::ClearedByIdle, Strap::ClearedByResetOnly];

    /// A chip whose lines another program left at `prior` (reached from idle without a reset where possible).
    fn left_at(variant: Strap, prior: (bool, bool), strap: bool) -> EspUsbJtag {
        let mut chip = EspUsbJtag::with(variant);
        if prior == (false, true) {
            // A program left it held in reset: that reset is not ours.
            chip.set(false, true);
        } else {
            chip.set(prior.0, prior.1);
        }
        if strap {
            chip.strap = true;
        }
        chip
    }

    #[test]
    fn the_model_knows_esptools_sequences() {
        for v in VARIANTS {
            let mut chip = EspUsbJtag::with(v);
            chip.run(ESPTOOL_DOWNLOAD);
            assert_eq!(chip.resets, 1);
            assert_eq!(chip.boots, vec![Boot::Download], "{v:?}");
            // esptool's HardReset (RTS pulse with DTR down) from idle boots the program.
            let mut chip = EspUsbJtag::with(v);
            chip.run(ESP_USB_RESET_SEQUENCE);
            assert_eq!(chip.boots, vec![Boot::Normal]);
        }
        // RTS set before DTR in two requests resets the chip: why every change here is one request.
        let mut chip = EspUsbJtag::new();
        chip.set(false, true);
        chip.set(true, true);
        assert_eq!(chip.resets, 1);
    }

    #[test]
    fn opening_with_each_policy_never_resets_from_any_left_state() {
        for v in VARIANTS {
            for prior in ALL {
                for strap in [false, true] {
                    for policy in [OpenLines::Keep, OpenLines::Assert, OpenLines::Release] {
                        for b0 in [false, true] {
                            let mut chip = left_at(v, prior, strap);
                            let resets = chip.resets;
                            if b0 {
                                chip.kernel_open_after_b0();
                            } else {
                                chip.kernel_open();
                            }
                            chip.apply(policy);
                            let case = format!("{v:?} prior {prior:?} strap {strap} {policy:?} b0 {b0}");
                            assert_eq!(chip.resets, resets, "no new reset: {case}");
                            if policy != OpenLines::Keep {
                                assert!(!chip.in_reset, "not left in reset: {case}");
                                assert_ne!(chip.lines, Lines { dtr: true, rts: false }, "strap state: {case}");
                            }
                        }
                    }
                }
            }
        }
    }

    #[test]
    fn assert_fixes_the_b0_case_that_keep_leaves_in_the_strap_state() {
        let mut chip = EspUsbJtag::new();
        chip.kernel_open_after_b0();
        assert_eq!(
            chip.lines,
            Lines { dtr: true, rts: false },
            "the kernel alone leaves (1, 0)"
        );
        chip.apply(OpenLines::Assert);
        assert_eq!(chip.lines, Lines::BOTH);
        assert_eq!(chip.resets, 0);
        // The normal case sends nothing.
        assert_eq!(OpenLines::Assert.plan(Lines::BOTH), None);
        assert_eq!(OpenLines::Keep.plan(Lines::NONE), None);
        assert_eq!(OpenLines::Release.plan(Lines::BOTH), Some(Lines::NONE));
    }

    #[test]
    fn the_rejected_dtr_only_rest_state_would_arm_the_boot_loader() {
        // "Open, then DTR on and RTS off": no reset now, but the strap is armed, and the next reset that does not
        // pass through idle (a terminal's reset button, esptool's run, a DTR drop) lands in the boot loader.
        let mut chip = EspUsbJtag::with(Strap::ClearedByResetOnly);
        chip.kernel_open();
        chip.set(true, false);
        assert!(chip.strap);
        chip.set(false, true);
        chip.set(true, true);
        assert_eq!(chip.boots, vec![Boot::Download]);
    }

    #[test]
    fn our_resets_restart_once_into_the_program() {
        for v in VARIANTS {
            for prior in [(false, false), (true, true)] {
                let mut chip = left_at(v, prior, false);
                chip.kernel_open();
                chip.apply(OpenLines::Assert);
                chip.run(ESP_USB_RESET_SEQUENCE);
                assert_eq!(chip.resets, 1, "{v:?} {prior:?}");
                assert_eq!(chip.boots, vec![Boot::Normal], "{v:?} {prior:?}");
                assert!(!chip.strap, "no strap left armed");
                // After it comes back the policy puts the lines up again without a reset.
                chip.apply(OpenLines::Assert);
                assert_eq!((chip.resets, chip.lines), (1, Lines::BOTH));
            }
        }
        // The generic sequence ends with an AVR DTR pulse; with the idle-clears variant it still boots normally.
        let mut chip = EspUsbJtag::new();
        chip.set(true, false);
        chip.kernel_open();
        chip.run(RESET_SEQUENCE);
        assert_eq!(chip.boots, vec![Boot::Normal]);
        assert_eq!(chip.lines, Lines::NONE);
        // The pessimistic variant shows why Espressif USB does not get the generic sequence: its DTR pulse leaves
        // the strap armed for the next reset.
        let mut chip = EspUsbJtag::with(Strap::ClearedByResetOnly);
        chip.kernel_open();
        chip.run(RESET_SEQUENCE);
        assert!(chip.strap);
        assert_eq!(reset_sequence(Some("303a")), ESP_USB_RESET_SEQUENCE);
        assert_eq!(reset_sequence(Some("1a86")), RESET_SEQUENCE);
        assert_eq!(reset_sequence(None), RESET_SEQUENCE);
    }

    #[test]
    fn defaults_and_names() {
        assert_eq!(OpenLines::default_for(Some("303a")), OpenLines::Assert);
        assert_eq!(OpenLines::default_for(Some("303A")), OpenLines::Assert);
        assert_eq!(OpenLines::default_for(Some("10c4")), OpenLines::Keep);
        assert_eq!(OpenLines::default_for(None), OpenLines::Keep);
        for p in [OpenLines::Keep, OpenLines::Assert, OpenLines::Release] {
            assert_eq!(OpenLines::parse(p.as_str()), Ok(Some(p)));
        }
        assert_eq!(OpenLines::parse("auto"), Ok(None));
        assert!(OpenLines::parse("dtr").is_err());
    }
}
