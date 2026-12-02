# 10 · Requests from the third UI pass (studio and panel, 2026-12-02)

Owner feedback after using the studio with a real ESP32-C6: contexts and their devices, the list that kept scrolling
up, a simpler studio, the Sketch drawer not showing the bench board's sketch, command errors, About, dialogs.
`contracts/` is read-only for this pass; every row below says what the code does today instead.

| # | To | Request | Workaround now |
| --- | --- | --- | --- |
| U1 | WP0/WP9 (`contracts/viewer/bridge.json`) | `setHighlight {device_ids: Id[] \| null}`: devices to stand out (the members of the selected context), the rest dimmed | `view.ext.setHighlight(ids)` in `studio/map/index.js` (feature-detected; the plan view has no highlight). DOM markers get `tw-member` / `tw-dimmed`; GPU dots in dense mode are not dimmed |
| U2 | WP0/WP5 (methods.json notifications) | `sketch.changed {sketch_id, what: created \| written \| removed \| built \| flashed}` on topic `jobs` (or a new `sketches`), so a sketch made or built from the CLI or by an agent appears at once | The Sketch drawer re-reads `sketch.list` every 4 s while it is open, after every build or upload it starts, and when a compile/flash job ends |
| U3 | WP0/WP5 (`$defs/Sketch`) | `last_flash {at, device_id, build}` (or `devices: Id[]`), so "which device runs this sketch" is a fact, not a match | `lib/sketches.js`: a device runs a sketch when `firmware.sketch_id` names it, or when `firmware.build` equals the sketch's `last_build.build` |
| U4 | WP0/WP2 (`$defs/CommandDecl`, TLP `cmds`) | Optional per-argument hints: `{type, min, max, choices[], unit}` (e.g. `cue.name` choices, `brightness.percent` 0–100), so the studio can offer a list or a slider from what the sketch declares | `lib/commands.js`: arguments named like a percentage (`percent`, `brightness`, `level`…) get a 0–100 slider; string suggestions come from values sent before, the device's metric of the same name, and the words after "try …" in a refusal (`COMMAND_REJECTED.device_message`) |
| U5 | WP0/WP1 (`system.status` or `settings.show`) | `paths {data}` (shown with `~`), `catalogue {revision, source}` and `toolchain` summary, for About's "What's running" | Data folder: derived from a sketch's `dir`; board catalogue: shown as "not reported"; toolchain from `toolchain.status` |
| U6 | WP0 (errors.json) | `COMMAND_REJECTED` could carry `accepted: string[]` when a device lists the values it takes | Suggestions are parsed from the device's own words (see U4) |

## Notes for the owner

- A command clicked in the studio or the panel is the person's own action: the daemon runs it without the approval
  sheet (`approval.rs`: `peer_is_person`). The CLI is not a person, so it shows "Waiting for approval on the desktop".
  The studio still handles `approval_required` (another approval mode, a future change) and then says "Waiting for
  your approval…" beside the command with the sheet open.
- The exact error the owner saw on the real board was not reproduced: against a sandbox daemon with a pretend
  cue-light board (`studio/tools/fake-device.mjs`) every command works from the old and the new inspector. See
  `studio/HANDOFF.md` § Third UI pass for what was wrong in the inspector and what is still unverified.
