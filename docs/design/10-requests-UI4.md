# 10 · Requests from the fourth UI pass (information architecture, workspaces, 2026-12-02)

The studio's new layout (`docs/design/11-studio-ia.md`) and the owner's question "how does the user open a workspace or
a sketch or a project". `contracts/` is read-only for this pass; every row says what the code does today instead.

| # | To | Request | Workaround now |
| --- | --- | --- | --- |
| W1 | WP0/WP1 (`methods.json`) | `workspace.new {save_copy?: bool}` (guarded): empty the open workspace (devices, contexts, rules, simulators) in one call, optionally exporting first; or `workspace.import {path: "empty"}` like the `demo` alias | "New empty workspace…" asks first, exports a copy by default (`workspace.export`), then calls `rule.remove`, `context.remove`, `sim.remove` / `device.remove` one by one (a studio click is a person, so no approval sheet per item) |
| W2 | WP0/WP7 (`methods.json`) | `sketch.import {path, id?}`: copy an existing sketch folder (or `.ino`/`.py`) from disk into the workspace, so an agent and the studio can bring one in by path | The studio reads the picked files in the browser (`<input type=file webkitdirectory>` or several files), then `sketch.create` from the `blank` (or `pi-cpu-temp`) template and `sketch.write` per file (`lib/workspace.js planSketchImport`). Files in sub-folders are left out and listed as such (SketchFile.path is flat) |
| W3 | WP0/WP5 (`studio.open`) | `view: "workspace"` (opens the studio with the Workspace menu / Open dialog), so the panel's Workspace entries land on the right place | The panel's entries open the studio with `view: "map"` (workspace) or `view: "sketch"` (sketch entries); the person then uses the Workspace menu |
| W4 | WP0/WP1 (`system.status` or `settings.show`) | `workspace {name, path?, opened_at}`: which workspace is open and where it came from, so the name is a fact shared by the studio, the panel and agents | The studio remembers the name and the last opened path in this browser (`twinlet.workspace`); the panel says "Workspace" without a name |
| W5 | WP0/WP2 (`$defs/CommandDecl`) | Repeats U4 (`docs/design/10-requests-UI3.md`): per-argument `choices[]`, so the Cue chooser can list every cue from the start | The chooser offers the device's current value, values sent before, and those learned from a refusal; "Other…" types one |
| W6 | WP0 (`methods.json`) | `workspace.export` with `path` relative to a known folder (e.g. `~/Twinlet/<name>`), or a `paths.workspaces` the studio can show | Export without a path writes `data_dir/exports/<time>/` and shows the full path with Copy |

## Notes for the owner

- A browser page cannot give the daemon a real folder path (the directory picker returns a handle, not a path), so
  "Open workspace folder…" takes a typed or pasted absolute path, offers the last five, and refuses `~/…` and relative
  paths in words before asking the daemon. Opening replaces what is open by default (the dialog says what is deleted);
  "Add to what is open" merges.
- Sketches are the other way round: the browser can read the files a person picks, so a sketch comes in without any
  path at all; the originals are not changed.
