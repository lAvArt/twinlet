# Arduino Library Manager submission: Twinlet library (SUBMITTED 2026-12-06, accepted: arduino/library-registry#9820)

The library is `firmware/arduino/Twinlet` (also embedded in the `twinlet` binary). The Library Manager needs it at the
**root of its own repository**, so it gets a second repository, generated from this one with
`dev/export-arduino-library`. Nothing below has been done on GitHub yet.

Staged locally in `~/Projects/twinlet-arduino-library` (git, one commit, author `lAvArt Studio` with the GitHub no-reply
address; not pushed). `diff -r` against a fresh `dev/export-arduino-library` run is empty.

## Checked against the registry's requirements (FAQ, "Submission")

- Name `Twinlet`: not in the live `library_index.json` (10 577 libraries; no name matches), and does not start with `Arduino`.
- `library.properties` at the repository root, 1.5 format: name, version 0.1.0, author, maintainer, sentence, paragraph,
  category `Communication`, url, architectures `*`, includes `Twinlet.h`, license MIT.
- `src/` layout, `examples/Minimal/Minimal.ino` (folder and sketch name match), `keywords.txt` (tab-separated, every
  identifier exists in the headers), MIT `LICENSE`, README.
- No `.exe`, no `.development` file, no symlinks.
- NOT run here: `arduino-lint` (downloading and running the binary was refused in this session). The staged repo's CI
  runs it as `arduino-lint-action` with `library-manager: submit` and `compliance: strict`, and compiles the example for
  AVR (Uno), ESP32-C6 and ESP8266. Make that CI green before opening the registry pull request.

## Steps (owner)

1. Create the public repository `lAvArt/twinlet-arduino` (empty; `lAvArt/Twinlet` is impossible, GitHub names are
   case-insensitive and `twinlet` exists). Push `~/Projects/twinlet-arduino-library` (`git remote add origin ...`,
   `git push -u origin main`).
2. Wait for the `ci` workflow: `lint` and the three `compile` jobs must pass. Fix what they report in this repository
   (`firmware/arduino/Twinlet` or `dev/arduino-library/`), re-run `dev/export-arduino-library <clone>`, commit.
   Note: a change under `firmware/` changes the embedded runtime, so the release hash in `runtime.lock.json` changes too.
3. Tag the library: `git tag v0.1.0 && git push origin v0.1.0` (the tag must match `version=` in `library.properties`)
   and create a GitHub release for it.
4. Fork `arduino/library-registry`, add one line to the end of `repositories.txt`:
   `https://github.com/lAvArt/twinlet-arduino`
   and open a pull request titled `Add Twinlet`. The registry bot checks the repository and comments; follow its
   instructions. Merge adds it to the list; the indexer then picks up tagged releases hourly.
5. Later releases: bump `version` in `firmware/arduino/Twinlet/library.properties`, export, tag; no registry change.

## Pull request text

Title: `Add Twinlet`

> Adds https://github.com/lAvArt/twinlet-arduino (Twinlet, MIT): a single-include library that makes a board a Twinlet
> device, reporting metrics and accepting commands over USB serial on any board, and over Wi-Fi on ESP32 and ESP8266.
> It never blocks `loop()` and has no dependencies. The repository's CI runs `arduino-lint` with
> `--library-manager submit` and compiles the example for AVR, ESP32 and ESP8266. Tag `v0.1.0` is released.
> The desktop tool it works with is https://github.com/lAvArt/twinlet (free, MIT).
