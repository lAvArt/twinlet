// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT

//! The studio's `Theme`, derived from the Omarchy theme's `colors.toml` (`05-ux.md` § The Omarchy
//! look), and the watcher that pushes `theme.changed`. Colour names in Omarchy themes are not
//! semantic (`green` may be amber): `ok` is the foreground and `bad` is red only when it really is.
//! Without an Omarchy theme file (plain Linux, CR1) the built-in default theme is used.

use std::collections::BTreeMap;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use twinlet_proto::api::{Notification, ThemeChangedNotification};
use twinlet_proto::model::{Theme, ThemeMode};

use crate::core::{Core, Options};

/// An sRGB colour.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Rgb(pub f64, pub f64, pub f64);

impl Rgb {
    /// `#rrggbb`, `rrggbb` or `#rgb`.
    pub fn parse(s: &str) -> Option<Rgb> {
        let h = s.trim().trim_start_matches('#');
        let h: String = if h.len() == 3 {
            h.chars().flat_map(|c| [c, c]).collect()
        } else {
            h.to_string()
        };
        if h.len() != 6 || !h.chars().all(|c| c.is_ascii_hexdigit()) {
            return None;
        }
        let n = |i: usize| u8::from_str_radix(&h[i..i + 2], 16).ok().map(|v| v as f64);
        Some(Rgb(n(0)?, n(2)?, n(4)?))
    }

    /// `#rrggbb`, lowercase.
    pub fn hex(&self) -> String {
        let c = |v: f64| v.round().clamp(0.0, 255.0) as u8;
        format!("#{:02x}{:02x}{:02x}", c(self.0), c(self.1), c(self.2))
    }

    /// WCAG relative luminance.
    pub fn luminance(&self) -> f64 {
        let ch = |v: f64| {
            let s = v / 255.0;
            if s <= 0.03928 {
                s / 12.92
            } else {
                ((s + 0.055) / 1.055).powf(2.4)
            }
        };
        0.2126 * ch(self.0) + 0.7152 * ch(self.1) + 0.0722 * ch(self.2)
    }

    /// Hue in degrees (0 for greys).
    pub fn hue(&self) -> f64 {
        let (r, g, b) = (self.0 / 255.0, self.1 / 255.0, self.2 / 255.0);
        let max = r.max(g).max(b);
        let min = r.min(g).min(b);
        let d = max - min;
        if d == 0.0 {
            return 0.0;
        }
        let h = if max == r {
            ((g - b) / d).rem_euclid(6.0)
        } else if max == g {
            (b - r) / d + 2.0
        } else {
            (r - g) / d + 4.0
        };
        h * 60.0
    }

    /// Saturation (HSL), 0..1.
    pub fn saturation(&self) -> f64 {
        let (r, g, b) = (self.0 / 255.0, self.1 / 255.0, self.2 / 255.0);
        let max = r.max(g).max(b);
        let min = r.min(g).min(b);
        let l = (max + min) / 2.0;
        if max == min {
            0.0
        } else {
            (max - min) / (1.0 - (2.0 * l - 1.0).abs())
        }
    }

    fn dist(&self, o: &Rgb) -> f64 {
        ((self.0 - o.0).powi(2) + (self.1 - o.1).powi(2) + (self.2 - o.2).powi(2)).sqrt()
    }
}

/// `a` moved `t` (0..1) of the way to `b`.
pub fn mix(a: Rgb, b: Rgb, t: f64) -> Rgb {
    Rgb(a.0 + (b.0 - a.0) * t, a.1 + (b.1 - a.1) * t, a.2 + (b.2 - a.2) * t)
}

/// WCAG contrast ratio.
pub fn contrast(a: Rgb, b: Rgb) -> f64 {
    let (x, y) = (a.luminance(), b.luminance());
    let (hi, lo) = if x > y { (x, y) } else { (y, x) };
    (hi + 0.05) / (lo + 0.05)
}

/// Move `c` toward `toward` until its contrast on `bg` reaches `min`.
pub fn nudge(c: Rgb, toward: Rgb, bg: Rgb, min: f64) -> Rgb {
    let mut t = 0.0;
    let mut out = c;
    while contrast(out, bg) < min && t < 1.0 {
        t = (t + 0.05f64).min(1.0);
        out = mix(c, toward, t);
    }
    out
}

/// Colours that count as "the same" in the series.
const NEAR: f64 = 40.0;

/// Derive the Theme from the colour table of a `colors.toml`.
pub fn derive(colors: &BTreeMap<String, String>) -> Theme {
    let get = |k: &str| colors.get(k).and_then(|s| Rgb::parse(s));
    let bg = get("background").unwrap_or(Rgb(0x12 as f64, 0x12 as f64, 0x12 as f64));
    let fg = get("foreground").unwrap_or(Rgb(0xdd as f64, 0xdd as f64, 0xdd as f64));
    let mode = match colors.get("mode").map(String::as_str) {
        Some("light") => ThemeMode::Light,
        Some("dark") => ThemeMode::Dark,
        _ if bg.luminance() > 0.5 => ThemeMode::Light,
        _ => ThemeMode::Dark,
    };
    let (surface, raised) = match get("lighter_background") {
        Some(s) => (s, mix(s, fg, 0.06)),
        None => (mix(bg, fg, 0.06), mix(bg, fg, 0.12)),
    };
    let line = get("muted").unwrap_or_else(|| mix(bg, fg, 0.18));
    let muted = nudge(
        get("light_foreground").unwrap_or_else(|| mix(fg, bg, 0.40)),
        fg,
        bg,
        4.5,
    );
    let accent = get("accent").unwrap_or(Rgb(0xff as f64, 0xd6 as f64, 0x0a as f64));
    let black = Rgb(0.0, 0.0, 0.0);
    let white = Rgb(255.0, 255.0, 255.0);
    let on_accent = if contrast(black, accent) >= contrast(white, accent) {
        black
    } else {
        white
    };
    let bad = match get("red") {
        Some(r) if (r.hue() >= 330.0 || r.hue() <= 30.0) && r.saturation() > 0.25 && contrast(r, bg) >= 3.0 => r,
        _ => Rgb(0xe5 as f64, 0x48 as f64, 0x4d as f64),
    };
    // Series: theme colours that differ from each other and from the ground and text.
    let mut series: Vec<Rgb> = Vec::new();
    let distinct = |c: &Rgb, chosen: &[Rgb], near: f64| {
        c.dist(&fg) >= near && c.dist(&bg) >= near && chosen.iter().all(|x| x.dist(c) >= near)
    };
    for k in ["accent", "cyan", "magenta", "green", "orange", "blue"] {
        if let Some(c) = get(k)
            && distinct(&c, &series, NEAR)
            && series.len() < 6
        {
            series.push(c);
        }
    }
    // Refill with accent/foreground mixes, relaxing the distance only if the theme is very narrow.
    let mut near = NEAR;
    let mut step = 1;
    while series.len() < 6 {
        let t = (step as f64) * 0.17;
        for c in [mix(accent, fg, t.min(0.9)), mix(accent, bg, t.min(0.9))] {
            if series.len() < 6 && distinct(&c, &series, near) {
                series.push(c);
            }
        }
        step += 1;
        if step > 6 {
            step = 1;
            near /= 2.0;
            if near < 1.0 {
                while series.len() < 6 {
                    series.push(accent);
                }
            }
        }
    }
    Theme {
        mode,
        background: bg.hex(),
        surface: surface.hex(),
        raised: Some(raised.hex()),
        line: line.hex(),
        foreground: fg.hex(),
        muted: muted.hex(),
        accent: accent.hex(),
        on_accent: on_accent.hex(),
        ok: fg.hex(),
        warn: accent.hex(),
        bad: bad.hex(),
        series: series.iter().map(Rgb::hex).collect(),
        radius: Some(0.0),
        font: None,
        mono: None,
        language: None,
    }
}

/// Parse the top-level string keys of a `colors.toml`.
pub fn parse_colors(text: &str) -> Option<BTreeMap<String, String>> {
    let doc: toml_edit::DocumentMut = text.parse().ok()?;
    Some(
        doc.iter()
            .filter_map(|(k, v)| v.as_str().map(|s| (k.to_string(), s.to_string())))
            .collect(),
    )
}

/// Where the Omarchy theme lives.
pub fn theme_path(opts: &Options) -> Option<PathBuf> {
    opts.theme_file.clone().or_else(|| {
        std::env::var_os("HOME").map(|h| PathBuf::from(h).join(".local/state/omarchy/current/theme/colors.toml"))
    })
}

/// Where Omarchy keeps the display language (`omarchy-language` owns the file; the shell reads the same path,
/// and `OMARCHY_LANGUAGE_FILE` overrides it as it does for the shell).
pub fn language_path(opts: &Options) -> Option<PathBuf> {
    if let Some(p) = &opts.language_file {
        return Some(p.clone());
    }
    if let Some(p) = std::env::var_os("OMARCHY_LANGUAGE_FILE").filter(|p| !p.is_empty()) {
        return Some(PathBuf::from(p));
    }
    std::env::var_os("XDG_CONFIG_HOME")
        .filter(|p| !p.is_empty())
        .map(PathBuf::from)
        .or_else(|| std::env::var_os("HOME").map(|h| PathBuf::from(h).join(".config")))
        .map(|d| d.join("omarchy/language"))
}

/// The display language code, validated like the shell does (`en` when missing or malformed).
pub fn current_language(opts: &Options) -> String {
    let raw = language_path(opts)
        .and_then(|p| std::fs::read_to_string(p).ok())
        .unwrap_or_default();
    let code = raw.trim();
    let valid = {
        let (base, region) = match code.split_once('-') {
            Some((b, r)) => (b, Some(r)),
            None => (code, None),
        };
        (2..=3).contains(&base.len())
            && base.bytes().all(|b| b.is_ascii_lowercase())
            && region.is_none_or(|r| r.len() == 2 && r.bytes().all(|b| b.is_ascii_alphabetic()))
    };
    if valid { code.to_string() } else { "en".to_string() }
}

/// The theme now: from the file, else the built-in default.
pub fn current(opts: &Options) -> Theme {
    let colors = theme_path(opts)
        .and_then(|p| std::fs::read_to_string(p).ok())
        .and_then(|t| parse_colors(&t))
        .unwrap_or_default();
    let mut t = derive(&colors);
    t.language = Some(current_language(opts));
    if opts.desktop_queries {
        desktop_extras(opts, &mut t);
    }
    t
}

fn desktop_extras(opts: &Options, t: &mut Theme) {
    let path = opts
        .exec_path
        .clone()
        .unwrap_or_else(|| std::env::var("PATH").unwrap_or_default());
    let run = |exe: &str, args: &[&str]| -> Option<String> {
        let p = crate::util::find_exe(exe, &path)?;
        let out = std::process::Command::new(p).args(args).output().ok()?;
        out.status
            .success()
            .then(|| String::from_utf8_lossy(&out.stdout).trim().to_string())
    };
    if let Some(j) = run("hyprctl", &["getoption", "decoration:rounding", "-j"])
        && let Ok(v) = serde_json::from_str::<serde_json::Value>(&j)
        && let Some(n) = v["int"].as_f64()
    {
        t.radius = Some(n);
    }
    t.font = run("fc-match", &["-f", "%{family[0]}", "sans-serif"]).filter(|s| !s.is_empty());
    t.mono = run("fc-match", &["-f", "%{family[0]}", "monospace"]).filter(|s| !s.is_empty());
}

/// Watch the theme file (polling the content every second: a theme switch replaces files and
/// symlinks, which a polled read follows naturally) and push `theme.changed`.
pub fn spawn_watcher(core: &Arc<Core>) {
    let core = core.clone();
    tokio::spawn(async move {
        let path = theme_path(&core.opts);
        let lang = language_path(&core.opts);
        // The language file is watched with the theme: both restyle the studio live.
        let read = || {
            (
                path.as_ref().and_then(|p| std::fs::read(p).ok()),
                lang.as_ref().and_then(|p| std::fs::read(p).ok()),
            )
        };
        let mut last = read();
        let mut tick = tokio::time::interval(Duration::from_millis(500));
        loop {
            tokio::select! {
                _ = tick.tick() => {}
                _ = core.cancel.cancelled() => break,
            }
            let now = read();
            if now == last {
                continue;
            }
            last = now;
            let opts = core.opts.clone();
            let theme = tokio::task::spawn_blocking(move || current(&opts))
                .await
                .unwrap_or_else(|_| derive(&BTreeMap::new()));
            let changed = {
                let mut t = core.theme.write().unwrap();
                if *t != theme {
                    *t = theme.clone();
                    true
                } else {
                    false
                }
            };
            if changed {
                core.emit(Notification::ThemeChanged(ThemeChangedNotification { theme }));
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fixture(name: &str) -> BTreeMap<String, String> {
        let p = format!("{}/../../tests/fixtures/omarchy/{name}", env!("CARGO_MANIFEST_DIR"));
        parse_colors(&std::fs::read_to_string(p).unwrap()).unwrap()
    }

    fn valid(t: &Theme) {
        twinlet_proto::schema::validate_def("Theme", &serde_json::to_value(t).unwrap()).unwrap();
        let bg = Rgb::parse(&t.background).unwrap();
        assert!(contrast(Rgb::parse(&t.muted).unwrap(), bg) >= 4.5, "muted contrast");
        assert!(
            contrast(Rgb::parse(&t.foreground).unwrap(), bg) >= 4.5,
            "foreground contrast"
        );
        assert_eq!(t.series.len(), 6);
        for (i, a) in t.series.iter().enumerate() {
            for b in &t.series[i + 1..] {
                assert_ne!(a, b, "series has duplicates: {:?}", t.series);
            }
        }
    }

    #[test]
    fn standard_theme() {
        let t = derive(&fixture("colors-standard.toml"));
        valid(&t);
        assert_eq!(t.mode, ThemeMode::Dark);
        assert_eq!(t.background, "#1a1b26");
        assert_eq!(t.surface, "#24283b");
        assert_eq!(t.line, "#565f89");
        assert_eq!(t.accent, "#7aa2f7");
        assert_eq!(t.ok, t.foreground);
        assert_eq!(t.warn, t.accent);
        assert_eq!(t.bad, "#f7768e");
        assert_eq!(t.series[0], "#7aa2f7");
        assert!(t.series.contains(&"#7dcfff".to_string()));
        assert!(t.series.contains(&"#9ece6a".to_string()));
    }

    #[test]
    fn green_that_is_amber_is_not_ok() {
        let c = fixture("colors-amber-green.toml");
        assert_eq!(c["green"], "#FFC107");
        let t = derive(&c);
        valid(&t);
        // ok is the foreground, never the theme's "green" (amber here).
        assert_eq!(t.ok, "#bebebe");
        assert_ne!(t.ok, "#ffc107");
        // bad is the real red; "yellow" (dark red) plays no semantic role.
        assert_eq!(t.bad, "#d35f5f");
        assert_eq!(t.warn, "#e68e0d");
        // blue duplicates the accent and cyan equals the foreground: both dropped from the series.
        assert_eq!(t.series.iter().filter(|s| *s == "#e68e0d").count(), 1);
        assert!(!t.series.contains(&"#bebebe".to_string()));
        // muted text was lifted to readable contrast.
        let bg = Rgb::parse("#121212").unwrap();
        assert!(contrast(Rgb::parse(&t.muted).unwrap(), bg) >= 4.5);
    }

    #[test]
    fn no_theme_file_gives_the_default() {
        let t = derive(&BTreeMap::new());
        valid(&t);
        assert_eq!(t.background, "#121212");
        assert_eq!(t.foreground, "#dddddd");
        assert_eq!(t.accent, "#ffd60a");
        assert_eq!(t.on_accent, "#000000");
        assert_eq!(t.bad, "#e5484d");
    }

    #[test]
    fn a_red_that_is_not_red_is_replaced() {
        let mut c = fixture("colors-standard.toml");
        c.insert("red".into(), "#7aa2f7".into()); // blue named red
        assert_eq!(derive(&c).bad, "#e5484d");
    }
}
