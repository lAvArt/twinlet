# WP7 · Shell plugin: hand-off

## What was built

| Path | What |
| --- | --- |
| `manifest.json` | `io.github.lavart.twinlet`, kinds `service` + `bar-widget`, `keepLoaded`, bar widget with one `showCount` setting |
| `Service.qml` | Runtime state from `bin/twinlet-bootstrap --status`; runs the bootstrap only on Set up / Update / Build it here (or the `setup` IPC call); starts `twinlet daemon` via `bin/twinlet-run` when nothing answers on the control socket (3 starts a minute at most); JSON-RPC client on `Quickshell.Io.Socket` (`hello` as `plugin`, `events.subscribe`, loads, notifications); IPC target `twinlet`: `status`, `setup`, `openStudio`, `refresh` (none opens the panel); watches `runtime.lock.json` for "Update ready"; detects a shell restart need (manifest version ≠ code version); stops the daemon inline on destruction |
| `BarWidget.qml` | `⌁ 3` + one mark (`!` › `▲` › `↓` › `×`), one-sentence tooltip; left click panel, right click studio |
| `Panel.qml`, `panel/` | Devices (first-run doors, rows, contexts, device detail with commands), Serial (ports, USB-access card, monitor with follow/timestamps/filter/reset/clear, send with line ending, Make this a device, Identify), Activity (click-only approvals, jobs, events), setup states, notices, footer attribution; every text is `PlainText` |
| `lib/rpc.js`, `lib/setup.js`, `lib/model.js` | Pure, node-tested: framing, setup state machine, view models |
| `bin/twinlet-bootstrap`, `bin/twinlet-run` | Download → `sha256sum -c` + size → unpack → `runtime/current` → launcher; `--status`, `--from-source`; JSON progress lines |
| `i18n/en.json`, `runtime.lock.json` | English catalogue; lock with placeholder hashes |

## Commands that pass

```
git archive HEAD | tar -x -C $E && omarchy plugin validate $E   # exit 0
tests/plugin/qmllint.sh        # exit 0, no errors (162 missing-property warnings on the shell's QtObject-typed APIs, tolerated and counted)
node tests/plugin/model-test.js    # 67 passed (parity-test.mjs: 59) (includes tests/plugin/parity-test.mjs: studio and panel decide alike)
tests/plugin/bootstrap-test.sh     # 46 passed (temp HOME, file:// release)
tests/plugin/service-test.sh       # 32 passed (real Service.qml, headless qs, sandbox, mock-control)
tests/plugin/panel-test.sh         # 44 passed (real Panel.qml + BarWidget.qml headless, incl. a negative control)
tests/plugin/panel-shots.sh        # Serial and Devices tabs, dark/light theme, PNGs in docs/qa/out/ui/ (offscreen)
find . -type l -not -path './.git/*'                               # nothing
grep -RnE 'sudo |systemctl|pacman|yay|curl[^|]*\|[^|]*sh' bin/ *.qml panel/ lib/   # nothing
```

The headless tests run Quickshell with `QT_QPA_PLATFORM=offscreen` and every XDG folder, `XDG_RUNTIME_DIR` and
`TWINLET_HOME` in a temporary folder; the panel stays closed. In panel-test the layer-shell `KeyboardPanel` is
replaced by a plain Item in the temporary config (offscreen has no layer shell).

## Decisions and deviations

- `barWidget.category` is `"System"`, not `"Developer"`: no built-in widget uses "Developer" (they use AI, Audio,
  Compositor, Files, Info, Layout, Media, Network, Status, System, Time), so it would be a group of one.
- `author` is "lAvArt Studio" (decision 1, as the owner's other plugins); the copyright holder is in an extra
  `copyright` field (decision 2). The shell ignores unknown keys.
- The runtime goes under `$TWINLET_HOME/data/runtime` when `TWINLET_HOME` is set (as `Paths`), else
  `$XDG_DATA_HOME/twinlet/runtime`. The launcher bakes in the absolute data folder.
- The bootstrap refuses archives with links or unsafe paths, checks the size as well as the hash, keeps the
  previous runtime for one version, and never overwrites a `~/.local/bin/twinlet` it did not write.
- A placeholder (64-zero) hash means "no ready-made build": the panel offers Build it here.
- The Serial tab shows `SerialPort.board` (stored with `serial.set_board` in the studio or by an agent) as
  "Board: … (chosen)" and then hides Identify.
- UI pass (2026-12-02): the Serial tab has port cards folded to one line with one main action each, unfolded
  detail with the board choice (`serial.set_board`, likely board first), line kinds, pause, filter with tinted
  matching lines, times, copy (wl-copy), live values (Canvas sparklines), send history (↑ ↓) and quick-send chips,
  and a status line; the Devices tab folds every device and context to one line (attention mark and edge stay
  visible) and unfolds inline (click, Enter/→; ←/Esc fold; E all). Expansion and send history live in the panel's
  memory while the shell runs.
- Not implemented in the panel (left to the studio and agents): Flash a sketch, commands with arguments, Save to a
  file, the live parse preview before adoption (adoption uses `bridge: {format: "auto"}` and shows the result).

## Contract issues

`docs/design/10-requests-WP7.md` items 4 and 5 are now in the contract: the footer opens the studio's About
(`studio.open {view: "about"}`), and the board choice is `serial.set_board` / `SerialPort.board`. Still open: the
daemon stop request (item 1).

## Not verified

- The plugin in the live omarchy-shell (bar placement, the real `KeyboardPanel`, focus, theme and language
  switches, `omarchy plugin add/update/remove`). Needs the owner's go-ahead.
- The real daemon (WP2) behind the socket: tested against `twinlet mock-control` only.
- A real download from GitHub releases (no release exists; tested with `file://`).
- `--from-source` end to end (only the "no cargo" path is tested).
- `wl-copy` for the Copy buttons and the USB-access `pkexec` prompt (never run).
