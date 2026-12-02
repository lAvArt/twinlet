# 10 · Requests from the second UI pass (studio and panel, 2026-12-02)

Each row is a contract change the second UI pass would need, with what the code does today instead. `contracts/` is
read-only for this pass; nothing below is implemented against an invented field.

## Serial

| # | To | Request | Workaround now |
| --- | --- | --- | --- |
| S1 | WP0/WP3 (contract) | The serial monitor cannot show the DTR/RTS line state: `SerialPort` and `serial.open` only carry `reset` (a DTR/RTS pulse on open) and nothing reports the lines afterwards. Proposal: `SerialPort.lines {dtr: bool, rts: bool}` (read-only, refreshed in `serial.ports_changed`), so the monitor can show "DTR on · RTS off" and explain why an ESP32 sits in download mode. Setting them would be a board-changing action and must stay behind the approval path (`serial.set_lines`, class `hardware`) | No indicator. The port card explains "Restart the board" (open with `reset: true`) and the boot/download note in words |
| S2 | WP0/WP3 (contract) | `SerialLine.text` shows bytes that are not UTF-8 as `\xNN`, so a board that really prints the four characters `\x41` cannot be told from the byte 0x41 in the hex view. Proposal: an optional `bytes_b64` on `serial.read` lines when the text is lossy | The hex view reads `\xNN` back as the byte (documented in `lib/monitor.js` `lineBytes`) |
| S3 | WP0/WP3 (contract) | The wrong-speed hint can only judge text the daemon already decoded. Proposal: a `garbled` ratio (non-text bytes / bytes) per port in `serial.ports_changed`, computed on raw bytes | `garbleScore` counts `\xNN`, U+FFFD and control characters in the last 40 received lines; the hint needs ≥ 24 characters and a ratio ≥ 0.2 |
| S4 | WP0 (contract) | Marks in the serial log are per session: a line's `seq` restarts when a port is reopened, so a mark cannot survive a reopen or a studio reload. Proposal: a per-port `opened_at` (or an epoch id) in `SerialPort`, so `(opened_at, seq)` is stable | Marks live in memory for the session and are keyed by `seq` (or time and text for the studio's own notes) |
