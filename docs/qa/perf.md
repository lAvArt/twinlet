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

## City demo and hundreds of devices (measured 2026-12-02, release binary, same laptop, `docs/qa/city-perf.sh`)

Sandbox daemon, 15 s warm-up, 40 s sample, replays at 3 s per recorded step. "Synthetic 300" is
`demo/tools/city-scale.py` (copies of the real replays at moved positions, no contexts or rules).

| Workspace | Online | Daemon CPU (one core) | Daemon RSS / PSS | Simulators: CPU, PSS total, threads | Database growth |
| --- | --- | --- | --- | --- | --- |
| City demo, 23 sensors, 10 contexts, 20 rules | 23/23 | 8.8 % | 28.6 / 19.0 MiB | 0.07 %, 54 MiB, 46 | 306 KiB/min |
| Synthetic 300 replayed devices | 300/300 | 10.1 % | 40.4 / 30.5 MiB | 0.5 %, 603 MiB, 600 | 1.5 MiB/min |
| Same two, before `sim run` went single-threaded | 23/23, 300/300 | 7.8 %, 8.6 % | 28.4, 39.9 MiB RSS | 61.5 MiB / 506 threads; 699 MiB / 6,600 threads | as above |

The daemon keeps up (about 100 samples a second at 300 devices for 10 % of a core). What grows is the one process per
simulator: about 2 MiB PSS each now (was 2.3 MiB and 22 threads). Hundreds of replayed devices therefore cost a few
hundred MiB; batching several simulators into one process is request C9 in `docs/design/10-requests-CITY.md`.

Studio with the city loaded (headless Chromium, SwiftShader, 1440×900, `studio/tools/city-shots.sh`): zoomed out the
map draws 0 DOM markers, 9 GPU dots and 2 cluster chips (14 devices inside them); zoomed in on the nine co-located
Haymarket sensors, 9 DOM markers fanned out and 14 dots. Whole-city view: without buildings idle 60 fps and a
continuous rotation (one `setCamera` per frame) 13 fps; with the three building tiles (about 9 km² of extruded
buildings) idle 43 fps and rotation 5 fps (CPU rendering); label layout 0.22–0.25 ms per pass, JS heap 31–34 MiB.
A real GPU is not measured (no window may be opened during QA). The first load took 47 s with two tiles already
saved; Overpass needed 33 s before its first byte for the dense city-centre tile.

Not measured: studio frames per second and memory in a visible window (no window may be opened during QA), and an open
real serial port (no real port may be touched). Both belong to the owner's manual session.
