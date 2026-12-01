# Performance (measured 2026-12-01, release binary, this development laptop)

| What | Result | How |
| --- | --- | --- |
| Daemon CPU, 20 simulators at 1 Hz (telemetry stored, rules ticking) | 2.67 % of one core, averaged over 60 s | sandbox daemon, 20 `climate` simulators with `interval_ms` 1000, `/proc/<pid>/stat` utime+stime |
| Daemon resident memory, same load | 20.7 MiB | `/proc/<pid>/status` VmRSS |
| One simulator process | ≈ 8.1 MiB RSS each | average over the 20 children |
| Database after 2 minutes of that load | 252 KiB | `twinlet.db` size |
| Simulator children after `twinlet daemon --stop` | 0 left | they hold a stdin pipe to the daemon and exit with it |
| Real compile of `blink-report` for ESP32-S3 (warm core) | ≈ 30 s | tests/e2e/full-flow.sh |
| `map.snapshot` of the demo area, 1024×640, SwiftShader | ≈ 2 s | tests/e2e/conformance.sh timing |

Not measured: studio frames per second and memory in a visible window (no window may be opened during QA), and an open
real serial port (no real port may be touched). Both belong to the owner's manual session.
