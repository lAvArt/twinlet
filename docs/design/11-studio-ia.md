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
default, remembered); scale bar beside it; first-use hint once. Tenth pass: the toolbar column starts with
**Pan | Orbit** (what a drag does) and has a 2 × 2 orbit pad (turn, tilt) under compass, 2D/3D and fit; the hint
speaks to the input seen (mouse, touchpad, touch) and goes a few seconds after first use; Settings › Navigation
holds the drag mode, what a touchpad's two-finger scroll does and a readout of the last gesture.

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

## 9 · Connected boards in the top bar (eighth pass, 2026-12-04)

Owner: "the connected device should show in the UI on top as it connects, with colour indicator". One chip per real
board (a USB port or a serial device) sits after the Workspace menu; simulators show only as "N simulated" when no
real board is there, next to a dismissible **Plug in a board** hint. Three or more boards fold into "3 boards ●●●"
with a popover. The state comes from data the studio already has: `serial.list_ports` (state, access, holder, USB
ids), the device list, and the serial ring's markers and line times. `studio/lib/connection.js connectionState` is
pure and unit-tested; the plugin has a copy in `lib/model.js`, kept equal by `tests/plugin/parity-test.mjs`.

| State | Mark (shape) | Colour | When |
| --- | --- | --- | --- |
| plugged in | small dot | grey | USB present, port closed |
| connecting | ring, breathing | amber | port just opened, nothing yet |
| online | filled dot | green | the device's hello or recent device frames |
| printing | half dot | amber | bytes arriving, not Twinlet frames |
| silent | diamond | orange | port open or USB present, no answer for 10 s (or 5 challenges) |
| restarting / uploading | dotted ring / ring, breathing | amber | reset or `sketch.flash` in progress |
| busy / no access | square / struck ring | red | another program holds it / permission denied |
| unplugged | hollow ring | grey | a board device whose port is gone |

- Colours come from the theme (`lib/theme.js stateColours`): for each family the theme's own colour nearest that hue,
  otherwise one made at that hue with the lightness of `bad`; each reaches 3:1 on the surface. The word is always
  written beside the shape, so colour only confirms it. Pulses stop under `prefers-reduced-motion`.
- On a change the chip lights for 1.6 s and a toast says it once per board ("Bench board connected (ESP32-C6,
  /dev/ttyACM0)"); a newer toast for the same board replaces the old one.
- Click opens the inspector. The caret menu has Open serial monitor, Reconnect (closes and opens the port through the
  serial pane), Restart… (asks, then `serial.open` with `reset: true` through the approval path) and Close port.
- Silent says why, in the menu, the inspector banner and the plugin: "Connected over USB but the board isn't
  answering. It may be in the boot loader, running other firmware, or hung. Try its reset button, or Restart…"
- The same state word is the inspector's state and the rail row's status; the bar widget adds the most urgent board's
  shape, the panel's Devices tab starts with a Boards block.
- Missing data (requests in `10-requests-UI5.md`): the port's open time (the studio counts from when it first saw the
  port open), an "opened" and a "no answer" marker, and the device's hello state on `SerialPort`.

## 10 · Panel sizes (eighth pass)

The rail, the inspector, the drawer and the drawer's ports | log | live values columns are resizable
(`lib/panes.js`, `ui/splitter.js`). Each handle is an 8 px separator (`role="separator"`, `aria-valuenow/min/max`)
that highlights on hover and while dragged; double-click resets; on a focused handle the arrows move 16 px
(Shift 64 px), Home and End go to the limits and Enter collapses or opens it.

| Panel | Min – max (px) | Collapses under |
| --- | --- | --- |
| Rail | 192 – 480 | 136 (to the 48 px strip) |
| Inspector | 272 – 640 | 200 (hidden; I shows it) |
| Drawer | 120 – 60 % of the height | 72 (closes to the strip) |
| Ports column | 180 – 520 | 120 |
| Live values | 140 – 420 | 96 |

The map always keeps 40 % of the window's width and height; the limits shrink with the window and with zoom. Maximise
on the drawer is the one deliberate exception. Sizes are kept in `localStorage['twinlet.panes']` per layout mode:
**docked**, and **floating** (under 1100 px, where the inspector overlays the map). The map's canvas follows its box
(ResizeObserver).

## 11 · Grid and the top bar (eighth pass)

- A 4/8 px grid. The top bar, the rail head and the inspector head are one 40 px band (`--top-h`); the drawer strip is
  32 px; controls 28 px, small ones 24 px. Lists, panel heads and the inspector share a 16 px left text edge.
- The mark has a fixed 112 px cell (48 px mark column + the word) and never clips; under 860 px only the mark stays.
- The collapsed rail is a 48 px column of 40 px buttons: collapse, the list icons (the current one marked with an
  accent bar), then +. Counts are small superscripts at the top right, red when a device needs a look. Each button has a
  tooltip beside the strip with its name and shortcut; the + menu opens beside the strip.
- Search is a magnifier at the right of the top bar. On hover or keyboard focus (from 900 px wide) it opens over the
  free space to its left into "Search or run a command… Ctrl K" in 150 ms (instant with reduced motion); its slot
  never changes width, so the Workspace menu and the chips never move. A click, a tap or Ctrl+K opens the palette
  unchanged; / stays the list filter's key (as before).
- The studio draws no window frame. An accent border around the window is the window manager's (Hyprland's active
  border), not the page.

## 12 · Device management (ninth pass, 2026-12-04)

Owner: "have a proper device management system" and "we need options for device settings, type, models, serial port
baud rate etc". The rail and the inspector stay the place to *use* a device on the map; managing many devices
(looking them over, setting them up, adding, removing, approving) gets its own full-width view. Contract gaps are
requests in `10-requests-UI6.md`; this section says what the studio does today.

### 12.1 Where it opens

**Devices** (the manager) is a full-width view over the rail, the map and the inspector; the top bar (chips, search)
and the drawer strip (serial monitor) stay, so a port can be watched while it is set up. It opens from:
the rail header's **Manage** button (beside +) · the Workspace menu's *Manage devices…* · the palette's
*Manage devices* · the key **D** · the inspector's ⋮ *Device settings…* (opens the manager on that device's Settings).
**← Map**, Esc (when nothing is selected and no field is being typed in) or D again go back; the map, the rail
and the inspector are left exactly as they were (they are made `inert` underneath, not rebuilt). Its sort, filters,
grouping, columns and the detail pane's width and tab are remembered in this browser; the manager itself always
starts closed (the map is the studio's home). In the search box Esc first empties it, then leaves.

### 12.2 The manager at 1600 × 1000

```
┌──────────────────────────────────────────────────────────────────────────────────────────────────────────┐
│ [□]twinlet  My workspace ▾  ● Bench board ▾                                                     ⌕   ⋯   │ 40 top bar
├──────────────────────────────────────────────────────────────────────────────────────────────────────────┤
│ ← Map   Devices 14    [⌕ Search name, id, board, port, tag  /]          [Columns ▾] [Export]  [+ Add device]│ 40 toolbar
│ All 14 · Online 9 · Offline 3 · Alerts 1 · Pending 1 │ Real 3 · Simulated 11 │ Type ▾ Context ▾ Board ▾ │ Group: None ▾│ 32 chips
├──────────────────────────────────────────────────────────────────────────────────────────────────────────┤
│ ! 1 waiting for approval · LAN devices that connected without a pairing key                        ▾     │ pending
│   ! esp32c6-garden   from 192.168.1.40 · first seen 2 min ago · ESP32-C6     [Approve…]  [Not now]       │ (only if any)
├──────────────────────────────────────────────────────────────────────────┬─┬─────────────────────────────┤
│ ☐ │ Status ▾    │ Name          │ Type        │ Board       │ Connection            │ Last seen ║ ● Bench board        × │
│ ☐ │ ● online    │ Bench board   │ Arduino/ESP │ ESP32-C6    │ USB ttyACM0 · 115200  │ 1 s      ║ online · USB · ESP32-C6  │
│ ☑ │ ◆ silent    │ Garden probe  │ Arduino/ESP │ Which board?│ USB ttyUSB0 · 9600    │ 3 min    ║ Commands Rules Contexts  │
│ ☐ │ ◍ online    │ Desk climate  │ Simulated   │ —           │ Simulator · climate   │ 0 s      ║ Details Settings History │
│ ☐ │ ○ offline   │ Pi greenhouse │ Linux board │ —           │ SSH pi@green.local    │ 2 h      ║ ─────────────────────── │
│   │             │               │             │             │                       │          ║ (tab content; Settings:  │
│   ▸ grouped rows: "Bench (3)" headers when Group ≠ None (folded groups remembered)               ║  the form, Save/Revert   │
├──────────────────────────────────────────────────────────────────────────┤ ║  pinned at the bottom)  │
│ 1 selected · [Add to context ▾] [Tags…] [Connect] [Disconnect] [Export] [Remove…]          [Clear] │ ║                         │
└──────────────────────────────────────────────────────────────────────────┴─┴─────────────────────────────┘
  table 1fr (horizontal scroll inside the table only)                       8px  detail clamp(26rem, 32vw, 45rem)
```

At **1280 × 720** the Type and Last seen columns are hidden by default (the column chooser brings them back), the
chips wrap to a second line only for Type/Context/Board, and the detail pane overlays the table's right edge (a
raised panel, × closes) below 1100 px, like the inspector. Under 860 px the toolbar keeps ← Map, the search and +.


Columns follow the width the table has, not the window: below 1000 px of table (the detail pane open on a 1280 px
window) the default set is Status, Name, Board, Connection, Contexts; Columns ▾ can add the rest, and the table
then scrolls sideways inside its own area. Under the manager the toasts sit above the Save bar and the bulk bar.

### 12.3 The table

- **Rows are keyed** (`data-fk="mgr-row:<id>"`) and patched in place (`lib/dom.js`): telemetry, connection changes
  and new devices never reset the scroll, the selection, the focus or an open menu. Over **200 rows** the table is
  virtualised: fixed 32 px rows, only the rows in view (+ 8 above and below) are in the DOM between two spacer
  rows; `aria-rowcount` / `aria-rowindex` keep the true numbers for a screen reader.
- **Columns**: select · Status · Name · Type · Board model · Connection · Firmware · Last seen · Contexts · Tags · Id.
  Status uses the connection words of § 9 for real boards (plugged in, connecting, online, silent, busy, no access,
  unplugged…), the device status for the others, and *waiting for approval* for pending devices; it sorts by urgency
  (alert first). Firmware, Tags and Id are off by default. The chooser is a menu of check boxes; Name cannot be hidden.
- **Sort**: click a header (again reverses); `aria-sort` on it; ties keep the name order. Default: Status, then name.
- **Search** (`/`): name, id, board name and FQBN, port, address, SSH target, tags, notes.
- **Filter chips**: one status chip at a time (All · Online · Offline · Alerts · Pending), Real / Simulated as a pair
  of toggles, and three menus with check boxes: **Type** (Arduino/ESP, Linux board, Other, Simulated), **Context**
  (each context, plus "in no context"), **Board** (families: ESP32, ESP8266, Arduino AVR, megaAVR, SAMD, RP2040,
  Renesas, nRF52, Linux, Unknown). Inside one menu the choices widen the list (or); across chips they narrow it (and).
  A chip shows its count; an active menu shows "Board: ESP32 +1". **Clear filters** appears when any is on.
- **Group**: None · Context · Type · Connection (USB, LAN, SSH, Simulator). Group headers fold; a device in two
  contexts appears under both (the count says so).
- **Selection**: the check box column (and Space on a row), Shift+click / Shift+↑↓ for a range, Ctrl+A for every row
  shown, Esc clears. The **active row** (the one in the detail pane) is separate from the checked rows.
- **Keyboard** (`role="grid"`): ↑ ↓ Home End PageUp PageDown move the active row; Enter or → moves into the detail
  pane; Space checks; ← in the detail pane comes back. Focus rings are 2 px accent; the active row has the accent bar.

### 12.4 Bulk actions (shown in a bar when one or more rows are checked)

| Action | How | Asks first |
| --- | --- | --- |
| Add to context ▾ / Take out of context ▾ | `context.assign` / `context.unassign` (only devices added by hand can be taken out) | no |
| Tags… | a small dialog: tags to add, tags to remove; one `device.update {tags}` per device | no |
| Connect / Disconnect | USB: open/close the port through the serial pane (reads only; nothing is written); simulators: `sim.start` / `sim.stop`; others are skipped and counted ("2 skipped: not on USB") | no |
| Export | one JSON file with each device's settings (no keys, no history) | no |
| Remove… | `device.remove` / `sim.remove` per device through the approval path; the dialog lists the names and says the history goes too (**Forget** keeps history: `keep_history: true`) | yes, always |

Results come back as one toast ("3 removed, 1 failed: …") and the failed ones stay checked.

### 12.5 Pending approval

LAN devices that connected without a pairing key (`device.list` status `pending`) sit in a band above the table,
oldest first, each with what is known (id, address, board, values it sent) and **Approve…** (asks for a name, then
`device.approve` through the approval path: the sheet names what happens, "gets a pairing key… travels once in clear
text") and **Not now** (hides it in this browser until it connects again; a real *Reject* is request D6). When the
LAN switch is off, the band says so with **Open Settings**. The band folds and says "1 waiting for approval"; the
chip *Pending* filters the table to them as well.

### 12.6 The detail pane

The same header as the inspector (shape, name, the state line) with ⋮ (Show on the map, Open serial monitor,
Duplicate, Export settings, Forget…, Remove…) and ×. Tabs: **Commands · Rules · Contexts · Details** (the
inspector's own builders, so the wording and the approval handling are the same) **· Settings · History**. History
is the last 20 events of this device (`event.list {device_id, limit: 20}`) and its last 20 log lines
(`device.logs`), newest first, with *All events* (opens the Events drawer). Its width is a § 10 panel
(`detail`: 320 – 760 px, the table keeps 40 %), dragged on an 8 px separator, remembered.

### 12.7 Settings

```
┌ Settings ─────────────────────────────────────────────────────────── ● 3 unsaved changes ┐
│ GENERAL                                                                                   │
│ Name          [Bench board                         ]                     applies at once  │
│ Id            bench-board  (set when the device was added)                                │
│ Type          (●) Arduino / ESP  ( ) Linux board  ( ) Other  ( ) Simulated   next update  │
│ Board model   [ESP32-C6 Dev Module            Change… ]  esp32:esp32:esp32c6 applies at once│
│               ! Which board? ESP32-S3 · C3 · C6 · H2 · C5 share USB id 303a:1001           │
│ Tags          [bench ×] [lights ×] [+ tag]                                applies at once  │
│ Notes         [                                                     ]     applies at once  │
│ Report every  (1 s) (2 s) [5 s] (10 s) (30 s) (1 min) [Custom… ms]   sent to the device now│
│ Contexts      ☑ Bench (added)  ☑ Studio (inside its area: move it to change)  ☐ Garden     │
│ Position      54.97330, −1.61550 · height [2.0] m   Show on the map                        │
│ SERIAL CONNECTION                                                                         │
│ Port          [ttyACM0 · ESP32-C6 (usb-Espressif_…-if00) ▾]   follows the board by its USB id│
│ Baud rate     [115 200 (default) ▾]  This board talks over its own USB: the speed is ignored│
│ Data bits 8 · Parity None · Stop bits 1 · Flow control None       coming with the next update│
│ Line ending   (None) (LF) (CR) [CR+LF]            when you send from the monitor · this browser│
│ ☐ Open automatically when plugged in               this browser, used after the next update│
│ ☐ Reset on open   ! restarts the board each time: an ESP32 may stop in its boot loader;     │
│                     DTR/RTS are pulsed. Each restart asks for your approval.               │
│ Protocol      (●) Twinlet protocol ( ) Plain printed lines (name=value) ( ) Auto  next update│
│ Encoding      UTF-8 · Timestamps ☑ show times in the monitor          monitor · this browser │
│                                                                    [Revert]  [ Save ]    │
└───────────────────────────────────────────────────────────────────────────────────────────┘
```

- Every field has a small **apply tag** in words: *applies at once* (daemon), *reopens the port* (the speed is
  changed on an open port in place; nothing is written to the board), *asks for approval*, *this browser* (kept in
  localStorage, used by this studio), *next daemon update* (shown, disabled, listed in `10-requests-UI6.md`).
- **Dirty state**: the header says "● n unsaved changes"; changed fields get the accent bar; Save is the one filled
  button and is enabled only when something changed and everything is valid; **Revert** puts the saved values back.
  Leaving the device or the manager with unsaved changes asks "Discard changes" or "Keep editing" (Save stays in
  the form, where the errors are shown). Errors show as you type, for the fields you changed only. Live updates of the
  device under the form never overwrite what is being typed (the base moves; the draft stays).
- **Validation in plain words**, under the field: "A name is needed." · "Up to 60 characters." · "Tags: at most 16,
  each up to 24 characters, no commas." · "Report interval: at least 100 ms (0.1 s)." · "Baud rate: a whole number
  from 300 to 4 000 000." · "SSH target looks like user@host or a Host from ~/.ssh/config." · "Height: 0 to 1 000 m."
- **Board model** opens a searchable picker over the 473-board catalogue (`studio/catalogue/boards.json`, generated
  from `crates/twinlet-serial/data/boards.json`, kept equal by a test; request D8 asks for `board.catalog`): family
  chips (ESP32 → chip chips S2 S3 C2 C3 C5 C6 C61 H2 P4; ESP8266; Arduino AVR; megaAVR; SAMD; RP2040; Renesas;
  nRF52), the port's candidates first with *likely* and why, and the ambiguity in words when several chips share the
  USB id (then nothing is chosen and nothing is marked *likely*: the person picks the one on their desk). Saving sets `device.update {board}` and, when the port is here, `serial.set_board` (remembered by the
  adapter's serial number, so it follows the board).
- **Baud rates**: 9600, 19200, 38400, 57600, 74880 (ESP8266 boot messages), **115200 (default)**, 230400, 460800,
  921600, 1500000, 2000000, then 300 … 4800, 14400, 28800, 76800, 128000, 250000, 256000, 500000, 1000000, then
  *Custom…*. Kept on the device (`transport.baud`) and used whenever the studio opens the port.
- **Simulator group**: interval (`sim.update`), each metric's signal kind and its numbers (`sim.update spec`),
  Start / Stop, and *Fault injection* (set a value or disconnect / freeze / garbage for n s, `sim.inject`).
  **LAN group**: address (read-only), pairing state, *Re-pair* (next update, D7). **SSH group**: target
  (`device.update transport`), *Check connection* (`ssh.check`, says python and architecture or why not).
- Nothing in Settings writes to a board: the speed change reopens nothing on the board's side; *Reset on open* only
  takes effect when the studio opens the port and goes through the approval path then.

### 12.8 Add a device (wizard)

From the rail's + menu (*Add a device…*), the empty device list, the manager's **+ Add device** and the palette.
Three steps in one dialog, a stepper at the top, one filled button per step, Back always possible:

```
┌ Add a device ────────────────────────────────────────────── 1 How it connects · 2 Name · 3 Check ┐
│ (●) USB board      a board on a cable: Arduino, ESP32, ESP8266, RP2040                         │
│ ( ) Simulator      a pretend device that behaves like hardware: costs nothing                  │
│ ( ) LAN device     a board on your Wi-Fi network                                               │
│ ( ) Raspberry Pi   a Linux board you can reach with ssh                                        │
│ ─ USB boards found ─────────────────────────────────────────────────────── [Look again]       │
│ (●) ttyACM0  ESP32-C6 (likely) · Espressif native USB · free                                  │
│ ( ) ttyUSB0  CH340 · Which board? · no access yet            [Allow access]                  │
│                                                              [Cancel]  [ Next ]              │
└───────────────────────────────────────────────────────────────────────────────────────────────┘
```

- **USB**: the ports from `serial.ports` with chip, likely model and access; *Allow access* is the existing
  `serial.request_access` flow; a port that is already a device says which. How it talks: *Twinlet firmware or not
  sure* (the daemon tries the protocol, then reads printed values) or *it prints values* (`bridge.format`). Finish:
  `serial.adopt {port, id, name, board, bridge?}` (opens the port to read; it writes only the protocol's hello
  challenge, as "Make this a device" does).
- **Simulator**: the five presets as cards; Finish: `sim.create`.
- **LAN**: in words how pairing works (register here, flash the starter sketch once over USB: it carries the key;
  or let it connect and approve it in Pending), and that the LAN setting is off by default (with its state). Finish:
  `device.add {kind: arduino, transport: tcp}`.
- **Raspberry Pi over SSH**: the target and *Check connection* (`ssh.check`) before Next. Finish: `device.add {kind:
  linux, transport: ssh}`.
- Step 2: name (the id follows the name, editable), board model (USB and LAN; the likely board first). Step 3: what
  will happen, in words, and **Add device**. Errors keep the dialog open with what to try (the error's hint).

### 12.9 Other device actions

- **Reassign port**: when a USB device's port is missing and a port with the same USB serial or by-id name is present
  under another node (re-enumeration), the Settings tab and the detail header offer *Use ttyACM1* (`device.update
  transport {port, usb, baud}`); any port can also be picked in the Port field.
- **Forget** (`device.remove {keep_history: true}`) removes the registration and key and keeps its history;
  **Remove** deletes the history as well. Both ask first and go through the approval path.
- **Duplicate**: a new device with the same type, board, tags, notes and interval, named "… copy", not connected
  (`device.add`); a simulator duplicates its spec (`sim.create`).
- **Export / Import settings**: one device as JSON (`twinlet.device-settings`, version 1: name, kind, board, tags,
  notes, interval, transport without the peer address, bridge, simulator spec, the browser preferences; never keys,
  Wi-Fi or history). Import fills the Settings form (as unsaved changes) after checking it.

### 12.10 The panel

The panel has no manager. Its Devices tab gets a **Pending** line ("1 waiting for approval · Approve in the studio")
and, in an unfolded row's details, the settings summary in one line ("USB ttyACM0 · 115200 baud · ESP32-C6 · every
5 s"), from the same functions as the studio (`lib/model.js` = `studio/lib/devsummary.js`, parity-tested). The
panel opens the studio on the device (`studio.open {device_id}`; a `devices` view is request D9).
