// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT

//! Turning a byte stream into monitor lines (`01-architecture.md` § Monitor): split on `\n` (a preceding `\r`
//! is dropped), flush a partial line after 200 ms of silence (prompts without a newline), split lines longer
//! than 4,096 bytes, and show bytes that are not UTF-8 as `\xNN`.

use std::time::{Duration, Instant};

/// Silence after which a partial line is shown.
pub const IDLE_FLUSH: Duration = Duration::from_millis(200);
/// Longest monitor line; longer ones are split (and ignored by the protocol).
pub const MAX_LINE: usize = twinlet_proto::tlp::MAX_LINE_SERIAL;

/// Incremental splitter.
#[derive(Debug, Default)]
pub struct LineSplitter {
    buf: Vec<u8>,
    last: Option<Instant>,
}

impl LineSplitter {
    /// A new, empty splitter.
    pub fn new() -> Self {
        Self::default()
    }

    /// Feed bytes; returns the complete lines (as raw bytes, without the newline).
    pub fn push(&mut self, bytes: &[u8], now: Instant) -> Vec<Vec<u8>> {
        let mut out = Vec::new();
        for &b in bytes {
            if b == b'\n' {
                let mut line = std::mem::take(&mut self.buf);
                if line.last() == Some(&b'\r') {
                    line.pop();
                }
                out.push(line);
            } else {
                self.buf.push(b);
                if self.buf.len() >= MAX_LINE {
                    out.push(std::mem::take(&mut self.buf));
                }
            }
        }
        self.last = Some(now);
        out
    }

    /// The partial line, if it has been quiet for [`IDLE_FLUSH`].
    pub fn flush_idle(&mut self, now: Instant) -> Option<Vec<u8>> {
        match self.last {
            Some(t) if !self.buf.is_empty() && now.duration_since(t) >= IDLE_FLUSH => {
                let mut line = std::mem::take(&mut self.buf);
                if line.last() == Some(&b'\r') {
                    line.pop();
                }
                Some(line)
            }
            _ => None,
        }
    }

    /// When the partial line will be due, if there is one.
    pub fn idle_deadline(&self) -> Option<Instant> {
        if self.buf.is_empty() {
            None
        } else {
            self.last.map(|t| t + IDLE_FLUSH)
        }
    }

    /// Drop any partial line (after a reopen the old fragment belongs to nothing).
    pub fn clear(&mut self) {
        self.buf.clear();
        self.last = None;
    }
}

/// Bytes as monitor text: valid UTF-8 is kept; every byte of an invalid sequence, and control characters other
/// than tab, become `\xNN`, so the text is always printable and plain.
pub fn to_text(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len());
    let mut rest = bytes;
    loop {
        match std::str::from_utf8(rest) {
            Ok(s) => {
                push_escaped(&mut out, s);
                return out;
            }
            Err(e) => {
                let (good, bad) = rest.split_at(e.valid_up_to());
                push_escaped(&mut out, std::str::from_utf8(good).unwrap_or_default());
                let n = e.error_len().unwrap_or(bad.len());
                for b in &bad[..n] {
                    out.push_str(&format!("\\x{b:02X}"));
                }
                rest = &bad[n..];
            }
        }
    }
}

fn push_escaped(out: &mut String, s: &str) {
    for c in s.chars() {
        if (c.is_control() && c != '\t') || c == '\u{7f}' {
            let mut buf = [0u8; 4];
            for b in c.encode_utf8(&mut buf).bytes() {
                out.push_str(&format!("\\x{b:02X}"));
            }
        } else {
            out.push(c);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn splits_and_drops_cr() {
        let mut s = LineSplitter::new();
        let now = Instant::now();
        let l = s.push(b"a\r\nbc\nd", now);
        assert_eq!(l, vec![b"a".to_vec(), b"bc".to_vec()]);
        assert!(s.flush_idle(now).is_none());
        assert_eq!(s.flush_idle(now + IDLE_FLUSH).unwrap(), b"d".to_vec());
    }

    #[test]
    fn long_lines_are_split() {
        let mut s = LineSplitter::new();
        let l = s.push(&vec![b'x'; MAX_LINE + 10], Instant::now());
        assert_eq!(l.len(), 1);
        assert_eq!(l[0].len(), MAX_LINE);
    }

    #[test]
    fn non_utf8_and_controls_are_escaped() {
        assert_eq!(to_text(b"temp=\xff21\xc3"), "temp=\\xFF21\\xC3");
        assert_eq!(to_text("héllo\t\u{1b}[0m".as_bytes()), "héllo\t\\x1B[0m");
    }
}
