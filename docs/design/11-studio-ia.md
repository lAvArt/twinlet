# 11 · Studio information architecture and layout (fourth UI pass, 2026-12-02)

Owner: "the UI is still terribly organised", and "how does the user open a workspace or a sketch or a project".
Earlier passes patched screens one at a time; this pass decides **where things live** and then draws every screen
from one small visual system. The plugin panel follows the same structure where a panel can (§ 8).

## 1 · What is wrong today (owner screenshots `images/2.png`, `images/3.png`; ours: `docs/qa/out/ui/before4-ia-*`)

| # | Problem | Seen in |
| --- | --- | --- |
| P1 | The selected device **unfolds inline in the left list** with values, board, connection, firmware, commands, rules and map buttons: the same facts as the inspector, twice, and the other devices and the whole Contexts list are pushed off screen | 3.png left |
| P2 | Devices and Contexts are **stacked in one sidebar** and compete for height; two big buttons ("New simulated device", "Draw a context") sit at the bottom all the time | 3.png left |
| P3 | The inspector shows **everything at once**: every command as an open form with empty inputs (`cue name`, `brightness percent`, `led on`, `identify`), the five-control rule builder, Details, wrapping button rows. Nothing says what to click first | 2.png right |
| P4 | The **map legend** is open over the map and covers a quarter of it; the toolbar buttons are bare glyphs with no labels | 2.png, 3.png |
| P5 | **Type is big and uneven**: 14 px body, ten other sizes (10–20 px) scattered through the CSS, 28 px controls; at the owner's 2× scale the window holds little | both |
| P6 | **No way to open or save a workspace**, or to bring a sketch in from disk: the daemon keeps one implicit workspace; the studio only imports the bundled demo from the empty-map card | — |

## 2 · The layout

One rule: **each thing has one home.** Lists choose, the inspector acts, the map shows, the drawer is for the bench.

### 1600 × 1000 (logical px)

```
┌─────────────────────────────────────────────────────────────────────────────────────────────────────┐
│ [□]twinlet  My workspace ▾  (Demo: replayed)    [ ⌕ Search or run a command…      Ctrl K ]   ! 1   ⋯ │ 40
├────────────────────────┬─────────────────────────────────────────────────────┬──────────────────────┤
│ Devices 5 │ Contexts 3 +│                                     [+]            │ ● Bench board     ⋮ ×│
│ ⌕ Filter (/)           │                                     [−]            │ online · 1 s · USB   │
│ All Online Alerts Real │                                     [◎] compass    ├──────────────────────┤
│ Simulated              │                 3D map                [⬚] 2D/3D    │ NOW                  │
│ ● Bench board  cue …1 s│           (largest area of the window)  [⛶] fit    │ cue       led        │
│ ◍ Bigg Market  10.8 C 0s│                                     [≋] layers    │ heartbeat on         │
│ ◍ Gateshead    9.1 C  0s│                                                    │ uptime_s             │
│ ◍ Queen Vic…   7.2 C  0s│                                                    │ 2923 s  ╱╲╱──        │
│ ◍ St James'  37.8 ug 0s│                                                    ├──────────────────────┤
│                        │                                                    │ [Identify] [Cue ▾]   │
│                        │                                                    │ [Turn LED off]       │
│                        │                                                    ├──────────────────────┤
│                        │                                                    │ Commands 4 · Rules · │
│                        │ [Legend]  ⊢100 m⊣              © OSM · credits     │ Contexts 1 · Details │
├────────────────────────┴─────────────────────────────────────────────────────┴──────────────────────┤
│ Serial  Sketch  Events   ● ttyACM0 open · 115200 · last line 2 s ago                            ▴ │ 32
└─────────────────────────────────────────────────────────────────────────────────────────────────────┘
  rail clamp(15rem, 18vw, 18rem)      stage 1fr                          inspector clamp(19rem, 22vw, 23rem)
```

### 1280 × 720

```
┌──────────────────────────────────────────────────────────────────────────────┐
│ [□]twinlet  My workspace ▾   [ ⌕ Search or run a command… Ctrl K ]       ⋯   │
├───────────────────┬───────────────────────────────────────┬──────────────────┤
│ Devices 5│Ctx 3  +│                                 [+][−]│ ● Bench board ⋮ ×│
│ ⌕ Filter          │              3D map               [◎] │ NOW  (2 columns) │
│ All Online Alerts…│                                   [⬚] │ [Identify][Cue ▾]│
│ ● Bench board  1 s│                                   [⛶] │ [Turn LED off]   │
│ ◍ Bigg Market  0 s│                                   [≋] │ Commands Rules … │
│ …                 │ [Legend] ⊢100 m⊣                      │ (tab content)    │
├───────────────────┴───────────────────────────────────────┴──────────────────┤
│ Serial  Sketch  Events   No board open                                     ▴ │
└──────────────────────────────────────────────────────────────────────────────┘
```

Below **1100 px** the inspector **overlays** the right edge of the map (a raised panel with a shadow, × or Esc
closes it) instead of squeezing the map. Below 900 px the rail starts collapsed to icons.

## 3 · The pieces

**Top bar (40 px).** Mark · **Workspace** menu (the current workspace's name, default "My workspace") · the demo
chip only while the demo is loaded · connection and job words only when there is something to say · one
**search / command box** (a button that looks like a field; Ctrl+K or a click opens the palette) · the approval badge
when one waits · **⋯** (Settings, Keyboard shortcuts, About). Nothing else. (The old top-bar "City demo" button is
gone with the city demo; the slot it used is simply not there.)

**Palette (Ctrl+K).** One list for every action and every device or context: type to narrow, ↑ ↓, Enter runs, Esc
closes. Actions: New simulated device, Add a real device, Draw a context, Use a building's outline, Open workspace…,
Export workspace…, Load the Newcastle demo, New empty workspace, New sketch…, Open sketch…, Compile, Flash, Serial
monitor, Events, Fit everything, Map style, Legend, Collapse the list, Hide the inspector, Settings, Shortcuts, About.
Each shows its key. It is the long tail's home, so the screen itself can stay short.

**Left rail: one list at a time.** Tabs **Devices n | Contexts n** (←/→ on the tabs, remembered). A filter field
(`/`), filter chips **All · Online · Alerts · Real · Simulated** (one at a time; remembered), type chips only for
large workspaces. Rows are **one line, never unfolded**: status shape, name, one key value, age, an alert mark.
Selecting a row selects it on the map and opens the inspector; Enter moves the focus into the inspector; ↑ ↓ Home End
move; double-click flies to it. A device row can be dragged onto the Contexts tab (it switches) and dropped on a
context. One **+** menu in the rail head: New simulated device · Add a real device · Draw a context · Use a building's
outline. Empty lists say what to do and offer the one action. `\` collapses the rail to a 48 px icon strip (counts
on the icons); remembered.

**Inspector: a task panel.** Opens when something is selected, closes with × / Esc / `I`; nothing selected = no
inspector (the map gets the room).
- Header: shape, name, a kebab **⋮** (Rename, Place or Move on the map, Fly to it, Serial monitor, Flash a sketch…),
  ×. Under it one line: state · last seen · connection.
- A needs-a-look banner only when something needs a look (rule triggered, waiting for approval, offline).
- **Now**: the latest values as a two-column grid of tiles, each with a 10-minute sparkline when it is a number.
- **Primary actions**, at most three, chosen from what the device declares (`lib/models.js primaryActions`, the same
  rule in the panel): a command without arguments named like identify/blink/ping first (the filled primary button),
  then a single-text command as a **chooser** (one menu button; chips for the values it knows: sent before, the
  device's own value, learned from a refusal; "Other…" types one), then a single on/off command as one button that
  says what it will do ("Turn LED off"). One status line under the strip (Sending… / Done in 84 ms / what went wrong
  and what to do).
- **Tabs**: **Commands n** (every command, each row folded; a row unfolds to its generated form; the approval and
  error wording is unchanged) · **Rules n** (sentences with their state, × to remove, **New rule…** opens a small
  dialog with the sentence builder) · **Contexts n** (chips, × to take out, Add to a context…) · **Details** (id, kind,
  board, connection, firmware, position and height, tags, notes with Edit). Tab remembered per kind of subject.
- **Danger zone** at the bottom, folded: Take off the map · Remove this device… (red outline, asks first).
- Context inspector: header and line (members online, triggered); Now = per-metric figures (average, min–max);
  primary: **Add devices…**, Fly to it, New rule…; tabs **Devices n** (state, value, how it got in, × for added ones)
  · **Rules n** · **Appearance** (colour, height, include placed devices automatically); Danger zone: Remove context.

**Map.** The largest area. Toolbar on the right with one icon set (16 px, 1.5 stroke) and a tooltip naming each
button and its key; Legend moves to a labelled **Legend** button at the bottom left that opens a popover (closed by
default, remembered); scale bar beside it; first-use hint once.

**Bottom drawer.** Collapsed to a 32 px strip: the tabs **Serial · Sketch · Events** and the active port's state in
words ("● ttyACM0 open · 115200 · last line 2 s ago", or "No board open"); a tab or ▴ opens it at the height it had.
Inside, the panes are unchanged (port cards, monitor, plot, marks, sketch editor, events).

## 4 · Workspaces and sketches (owner addition)

**One word: workspace.** What the owner calls a project is a workspace: devices, contexts, rules, simulators, areas
and models. The daemon keeps exactly one open workspace in its data folder; a workspace on disk is a folder with a
`workspace.json` (what Export writes). The studio says "workspace" only.

- **Workspace ▾** (top bar, also in the palette): *Open workspace folder…* · *Export workspace to a folder…* · *Recent*
  (last 5, name and the path's last two parts; remembered in this browser) · *Load the Newcastle demo* · *New empty
  workspace…*.
- **Paths are typed or pasted.** A browser page cannot give the daemon a real path: the directory picker returns a
  handle without one, and a dropped folder only gives a name. So the dialogs take an absolute path (`/home/…/bench`
  or `…/workspace.json`), offer the recent ones, and check the obvious before asking the daemon (absolute, no
  `~`: "Use the full path, starting with /. The daemon does not expand ~."). The daemon's answer is turned into words:
  what failed (could not be read / not a Twinlet workspace) and what to try (the folder Export made, or its
  workspace.json). No native picker is offered.
- **Open** replaces what is open (default; the person's click in the studio is the consent, so no approval sheet;
  the dialog says what will be deleted) or adds to it (merge). **Export** writes to a folder (empty = the data folder's
  `exports/<time>/`), shows the path with Copy, and adds it to Recent. **New empty workspace** asks first, saves a
  copy by default (Export), then removes the rules, contexts, simulators and devices one by one (no contract method
  empties a workspace: request W1). The name returns to "My workspace".
- **Sketch drawer**: *New sketch…* (templates as cards with their plain titles and one-line summaries), *Open a sketch
  from disk…* (an `.ino`/`.py` file or a whole sketch folder, read **in the browser** with a file input, then
  `sketch.create` from the blank template and `sketch.write` per file: request W2 asks for a real import), *Export*
  (downloads the open sketch's files), and the list says which device runs each sketch.
- **Panel**: a Workspace line in the header menu with the same entries, each opening the studio (the panel shows no
  paths it cannot know; `studio.open` has no `workspace` view yet: request W3).

## 5 · Visual system

| Token | Values |
| --- | --- |
| Type (rem, 1rem = the browser's default, 16 px) | 12 · **13 body** · 14 · 16 · 20 px (`--fs-xs/sm/md/lg/xl`); line height 1.45; numbers tabular |
| Space | 4 · 8 · 12 · 16 (`--sp-1…4`), 24 for page-level gaps |
| Controls | 28 px tall (`--ctl`), 24 px small, icon buttons 28 × 28; hit area never under 24 px |
| Radius | the theme's `radius` for controls, `radius + 2` for panels/popovers (0 stays 0) |
| Elevation | one shadow for anything floating (menus, popovers, overlay inspector, palette); panels are flat surfaces |
| Colour | Theme tokens only (`lib/theme.js`): `--bg` page, `--surface` panels, `--raised` hover/selected, `--line` hairlines (used sparingly), text `--fg`/`--muted`, `--accent` for the one primary action, focus and selection, `--bad` destructive and alerts, `--warn` cautions |
| Buttons | primary = accent fill (one per area) · secondary = outline · tertiary = text · destructive = `--bad` outline and always confirms |
| Icons | inline SVG, 16 px box, 1.5 stroke, round caps, `currentColor` |
| Motion | 150 ms ease-out for opening and hover; nothing under `prefers-reduced-motion` |

The page respects the system scale (Chromium's device scale factor) and the browser's default font size, since
everything is in rem. Checked at 100 %, 150 % and 200 %.

## 6 · Interaction rules

1. Selecting is cheap and never changes data; actions are in the inspector, the palette or a menu, once each.
2. A list row never grows. Detail lives in the inspector.
3. At most three primary actions are visible; the first is the only filled button in the inspector.
4. Every form is folded until asked for, and keeps what was typed through live updates (in-place patching, `lib/dom.js`).
5. Every floating thing closes on Esc and on a click outside, and gives the focus back.
6. Collapsing the rail, hiding the inspector, the drawer height, the list tab, the filter chip, the inspector tab and
   the legend are remembered in this browser.
7. State is shape + word; colour only reinforces. Text is 4.5:1 on its background; focus rings are 2 px accent.

## 7 · What moved, what went

| Before | Now |
| --- | --- |
| Inline unfolded rows in the sidebar, Expand all / Collapse all | Gone: one-line rows; detail in the inspector |
| Devices and Contexts stacked | Two tabs in one rail |
| "Simulate a device" / "Draw a context" buttons at the bottom of the sidebar | The rail's **+** menu, the palette, and the empty list states |
| Settings and More in the top bar | **⋯** menu (Settings, Keyboard shortcuts, About) |
| Every command's open form | Primary actions strip + Commands tab with folded rows |
| Rule builder always open | Rules tab + New rule… dialog |
| On the map section (Move, Show on the map, height note) | Kebab menu (Place/Move, Fly to), Details (position and height), Danger zone (Take off the map) |
| Inspector "More" (Rename, Remove from map, Serial monitor, Flash) | Kebab menu; removal in the Danger zone |
| Legend open over the map, legend button in the toolbar | **Legend** button at the bottom left, popover closed by default |
| Drawer bar with three tabs | 32 px strip with the tabs and the port state |
| No workspace handling; demo only from the empty-map card | Workspace menu + palette entries; the empty-map card keeps its demo button |
| Sketch "New" with a long select | New sketch (template cards), Open from disk, Export |

## 8 · The panel

The panel has no inspector, so its rows still unfold, but in the same order as the studio's inspector: the needs-a-look
line, the values, the **primary actions** (same rule, `lib/model.js primaryActions`, parity-tested), then the other
commands, rules, details. The Devices tab gets the same **Devices | Contexts** switch with counts and the same filter
chips (All, Online, Alerts, Real, Simulated; `chipMatches`, parity-tested). The header gets a **Workspace** menu whose
entries open the studio.
