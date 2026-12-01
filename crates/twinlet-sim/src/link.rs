// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT

//! Line transports. Both ends of the protocol (simulated device and mock host) work on a pair of
//! channels carrying lines without their newline, whatever carries the bytes: a TCP socket, a
//! pseudo-terminal, or an in-memory pair in tests.

use std::io::{Read, Write};
use std::path::Path;

use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::net::TcpStream;
use tokio::sync::mpsc;

/// One end of a line link. `rx` closes when the peer goes away; dropping `tx` closes the link.
pub struct Lines {
    /// Lines received (no trailing newline, a trailing `\r` removed).
    pub rx: mpsc::Receiver<String>,
    /// Lines to send (the newline is added by the transport).
    pub tx: mpsc::Sender<String>,
    /// Human-readable description of the peer, for messages.
    pub peer: String,
}

/// A connected in-memory pair, for tests.
pub fn pair() -> (Lines, Lines) {
    let (a_tx, b_rx) = mpsc::channel(256);
    let (b_tx, a_rx) = mpsc::channel(256);
    (
        Lines {
            rx: a_rx,
            tx: a_tx,
            peer: "memory".into(),
        },
        Lines {
            rx: b_rx,
            tx: b_tx,
            peer: "memory".into(),
        },
    )
}

/// Split a byte buffer into lines, keeping at most `max` bytes of an over-long line (the rest is
/// dropped up to the newline, and the truncated line is still delivered so the receiver can count
/// it as bad). Invalid UTF-8 is replaced, which makes such a line fail JSON parsing as it should.
struct Splitter {
    buf: Vec<u8>,
    max: usize,
    overflow: bool,
}

impl Splitter {
    fn new(max: usize) -> Splitter {
        Splitter {
            buf: Vec::new(),
            max,
            overflow: false,
        }
    }

    fn push(&mut self, bytes: &[u8], mut emit: impl FnMut(String) -> bool) -> bool {
        for &b in bytes {
            if b == b'\n' {
                let mut line = std::mem::take(&mut self.buf);
                if line.last() == Some(&b'\r') {
                    line.pop();
                }
                self.overflow = false;
                if !emit(String::from_utf8_lossy(&line).into_owned()) {
                    return false;
                }
            } else if self.buf.len() < self.max {
                self.buf.push(b);
            } else {
                self.overflow = true;
            }
        }
        true
    }
}

/// Wrap a TCP stream. Received lines longer than `max_line` are truncated (and will fail to parse).
pub fn tcp(stream: TcpStream, max_line: usize) -> Lines {
    let peer = stream
        .peer_addr()
        .map(|a| a.to_string())
        .unwrap_or_else(|_| "tcp".into());
    let _ = stream.set_nodelay(true);
    let (read, mut write) = stream.into_split();
    let (in_tx, in_rx) = mpsc::channel::<String>(256);
    let (out_tx, mut out_rx) = mpsc::channel::<String>(256);
    tokio::spawn(async move {
        let mut r = BufReader::new(read);
        let mut sp = Splitter::new(max_line);
        let mut chunk = Vec::with_capacity(4096);
        loop {
            chunk.clear();
            let n = match r.fill_buf().await {
                Ok([]) | Err(_) => break,
                Ok(b) => {
                    chunk.extend_from_slice(b);
                    b.len()
                }
            };
            r.consume(n);
            let mut lines = Vec::new();
            sp.push(&chunk, |l| {
                lines.push(l);
                true
            });
            for l in lines {
                if in_tx.send(l).await.is_err() {
                    return;
                }
            }
        }
    });
    tokio::spawn(async move {
        while let Some(mut line) = out_rx.recv().await {
            line.push('\n');
            if write.write_all(line.as_bytes()).await.is_err() {
                break;
            }
        }
        let _ = write.shutdown().await;
    });
    Lines {
        rx: in_rx,
        tx: out_tx,
        peer,
    }
}

/// Open a character device path (a pseudo-terminal in every test) for reading and writing lines.
/// The terminal must already be in raw mode without echo (`socat pty,raw,echo=0`), which is how
/// the tests create it; real serial ports are opened only by the daemon's broker, never here
/// unless a person passes one on the command line.
pub fn tty(path: &Path, max_line: usize) -> std::io::Result<Lines> {
    let file = std::fs::OpenOptions::new().read(true).write(true).open(path)?;
    let mut reader = file.try_clone()?;
    let mut writer = file;
    let (in_tx, in_rx) = mpsc::channel::<String>(256);
    let (out_tx, mut out_rx) = mpsc::channel::<String>(256);
    // A blocking read on a terminal cannot be cancelled, so it runs on its own thread; the thread
    // ends when the terminal closes or the receiving side is dropped (at the next line).
    std::thread::Builder::new()
        .name("twinlet-sim-tty-read".into())
        .spawn(move || {
            let mut sp = Splitter::new(max_line);
            let mut buf = [0u8; 1024];
            loop {
                match reader.read(&mut buf) {
                    Ok(0) | Err(_) => break,
                    Ok(n) => {
                        if !sp.push(&buf[..n], |l| in_tx.blocking_send(l).is_ok()) {
                            break;
                        }
                    }
                }
            }
        })?;
    std::thread::Builder::new()
        .name("twinlet-sim-tty-write".into())
        .spawn(move || {
            while let Some(mut line) = out_rx.blocking_recv() {
                line.push('\n');
                if writer.write_all(line.as_bytes()).and_then(|_| writer.flush()).is_err() {
                    break;
                }
            }
        })?;
    Ok(Lines {
        rx: in_rx,
        tx: out_tx,
        peer: path.display().to_string(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn splitter_handles_crlf_partial_and_overlong_lines() {
        let mut sp = Splitter::new(8);
        let mut out = Vec::new();
        sp.push(b"ab\r\ncd", |l| {
            out.push(l);
            true
        });
        sp.push(b"e\n0123456789abc\nz\n", |l| {
            out.push(l);
            true
        });
        assert_eq!(out, vec!["ab", "cde", "01234567", "z"]);
    }
}
