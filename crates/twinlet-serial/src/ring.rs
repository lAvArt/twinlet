// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT

//! The per-port line ring (`project.json` `serial.ring_lines`, 5,000 lines) with sequence numbers and cursors.

use std::collections::VecDeque;

use twinlet_proto::model::{SerialLine, SerialLineDir};

/// Default capacity.
pub const RING_LINES: usize = 5000;

/// A bounded history of monitor lines. Sequence numbers start at 1 and never repeat for a port.
#[derive(Debug)]
pub struct Ring {
    cap: usize,
    lines: VecDeque<SerialLine>,
    next_seq: i64,
}

/// One page of lines for `serial.read`.
#[derive(Debug, Clone, PartialEq)]
pub struct Page {
    /// Lines, oldest first.
    pub lines: Vec<SerialLine>,
    /// Pass as `since_seq` next time.
    pub next_seq: i64,
    /// Lines lost to wrapping since `since_seq`.
    pub dropped: i64,
}

impl Ring {
    /// A ring holding at most `cap` lines.
    pub fn new(cap: usize) -> Ring {
        Ring {
            cap: cap.max(1),
            lines: VecDeque::new(),
            next_seq: 1,
        }
    }

    /// Append a line and return it.
    pub fn push(&mut self, dir: SerialLineDir, text: String, ts: i64) -> SerialLine {
        let line = SerialLine {
            seq: self.next_seq,
            ts,
            dir,
            text,
        };
        self.next_seq += 1;
        if self.lines.len() == self.cap {
            self.lines.pop_front();
        }
        self.lines.push_back(line.clone());
        line
    }

    /// Sequence number the next line will get.
    pub fn next_seq(&self) -> i64 {
        self.next_seq
    }

    /// Sequence number of the newest line (0 when empty).
    pub fn last_seq(&self) -> i64 {
        self.next_seq - 1
    }

    /// Every line still held, oldest first.
    pub fn iter(&self) -> std::collections::vec_deque::Iter<'_, SerialLine> {
        self.lines.iter()
    }

    /// Lines after `since` (or the newest ones when `since` is `None`), at most `max`, optionally only those
    /// containing `pattern`. `next_seq` is the last line the caller has now seen (filtered-out lines count as
    /// seen), so passing it back never repeats or skips a line.
    pub fn read(&self, since: Option<i64>, max: usize, pattern: Option<&str>) -> Page {
        let max = max.max(1);
        let matches = |l: &SerialLine| pattern.is_none_or(|p| l.text.contains(p));
        match since {
            None => {
                let mut lines: Vec<SerialLine> = self
                    .lines
                    .iter()
                    .rev()
                    .filter(|l| matches(l))
                    .take(max)
                    .cloned()
                    .collect();
                lines.reverse();
                Page {
                    lines,
                    next_seq: self.last_seq(),
                    dropped: 0,
                }
            }
            Some(since) => {
                let oldest = self.lines.front().map(|l| l.seq).unwrap_or(self.next_seq);
                let dropped = (oldest - since - 1).max(0);
                let mut lines = Vec::new();
                let mut seen = since.min(self.last_seq());
                for l in self.lines.iter().filter(|l| l.seq > since) {
                    if lines.len() == max {
                        break;
                    }
                    seen = l.seq;
                    if matches(l) {
                        lines.push(l.clone());
                    }
                }
                Page {
                    lines,
                    next_seq: seen,
                    dropped,
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cursor_and_dropped() {
        let mut r = Ring::new(3);
        for i in 0..5 {
            r.push(SerialLineDir::Rx, format!("l{i}"), i);
        }
        // seqs 3, 4, 5 remain.
        let p = r.read(Some(1), 10, None);
        assert_eq!(p.dropped, 1);
        assert_eq!(p.lines.iter().map(|l| l.seq).collect::<Vec<_>>(), vec![3, 4, 5]);
        assert_eq!(p.next_seq, 5);
        let p = r.read(Some(5), 10, None);
        assert!(p.lines.is_empty());
        assert_eq!(p.next_seq, 5);
        let p = r.read(None, 2, None);
        assert_eq!(p.lines.iter().map(|l| l.seq).collect::<Vec<_>>(), vec![4, 5]);
        let p = r.read(Some(2), 1, None);
        assert_eq!(p.lines[0].seq, 3);
        assert_eq!(p.next_seq, 3);
        let p = r.read(Some(2), 10, Some("l4"));
        assert_eq!(p.lines.len(), 1);
        assert_eq!(p.next_seq, 5);
    }
}
