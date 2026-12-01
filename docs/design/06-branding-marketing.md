# 06 · Branding and marketing

## The line that must hold

Twinlet exists to make people curious about Twinise. It does that by being a good, honest, self-contained tool,
and by saying one true thing: *it is powered by Twinise*. It does **not** do it by connecting to, describing, or
resembling anything of Twinise's.

**Hard rules for every file in this repository and every binary built from it:**

1. No call to, dependency on, or mention of any Twinise service, endpoint, API, repository, SDK, data model,
   feature name or sign-in. The only Twinise strings allowed anywhere are the name "Twinise", the logo files in
   `assets/brand/`, and the two URLs in `contracts/project.json` (`twinise_website`, `twinise_cta`).
2. No telemetry, analytics, crash reporting, update check or "phone home" of any kind, to anyone.
3. No claim about what Twinise's product does. Not in the app, the README, the site, commit messages or code
   comments.
4. Twinlet's own vocabulary (device, metric, command, context, rule, area, model) is its own, chosen from first
   principles for a single desk. It is not presented as, and must not be designed toward, a smaller copy of
   anything.

WP9 enforces 1–2 mechanically (`07-work-packages.md` § QA): a grep allow-list for the string `twinise` and a
network test that runs the whole flow after setup with every outbound connection blocked.

> **Read with:** `08-decisions.md` (owner decisions: publisher lAvArt Studio, copyright "Twinise and LAS Leicester
> Ltd", approved wording and UTM tag, Newcastle demo) and `../marketing/` (evaluation of the marketing assessment,
> positioning, demo script, 30-day plan). Where this file and those differ, the decisions file wins, then
> `../marketing/`. The section "Outcome of the marketing evaluation" at the end lists what changed.

## Verified public facts (read 2026-12-01)

| Fact | Source |
| --- | --- |
| Public website: **https://twinise.com** (HTTP 200) | `curl -I` |
| Public page title: "Twinise \| Digital Twin Infrastructure for Real-World Operations" | page `<title>` |
| Public logo files: `https://twinise.com/brand/twinise-logo-white.png` and `…-black.png` (640×640 RGBA) | `curl`; copied to `assets/brand/` |
| No public SVG of the logo was found at `/brand/*.svg` | `curl` (404) |

Nothing else about Twinise is used or needed.

## Two visual systems, kept apart

| Surface | Follows |
| --- | --- |
| The plugin's bar widget and panel, the studio, the map | **Omarchy theme**, live |
| The "Powered by Twinise" block in the studio's About, the README header/footer, `preview.png`'s corner mark, the project site | **Twinise brand** (Editorial Instrument): ground `#0A0D10`, panel `#14181C`/`#1E2328`, hairline `#32363A`, text `#F1F4F6`/`#A5ABB2`/`#878D93`, amber `#E78D40` for headlines and the call to action; Space Grotesk (display, wordmark), Inter (body), JetBrains Mono (technical); hairlines, corner brackets, a ghosted second frame; **no glow, no gradient washes, no drop shadows**. Azure `#54B7E7` means live data only: on the site it may colour the moving telemetry in the demo clip's overlay and nothing else |

Twinlet's own mark: the word "twinlet" in JetBrains Mono, lowercase, with a small bracketed square. It is not the
Twinise logo and never sits closer to it than one logo-height. The Twinise logo is used unmodified, white on dark
or black on light, minimum 24 px.

Fonts on the site are self-hosted (all three are OFL). No font, script or image is loaded from a third party.

## Where "Powered by Twinise" appears

| Place | Content |
| --- | --- |
| Studio → About (`F1`) | Brand block: logo, "Powered by Twinise", link "Discover what Twinise can do at full scale →" |
| Panel → setup and first-run screen, footer | Text "Powered by Twinise" (plain text in the theme's muted colour; opens the studio's About) |
| Marketplace listing | Manifest `author`; the description stays about the tool. `preview.png` shows the product with a small "Powered by Twinise" mark in a corner |
| `twinlet --version`, `twinlet doctor` | Last line: `Powered by Twinise · https://twinise.com` |
| README | Badge-free header line under the title; closing section with logo and link |
| Project site | Footer block on every page; one mid-page section (below) |
| Release notes | One closing line |

Not on: the bar widget, the serial monitor, the map, snapshots, exported workspaces, firmware, the protocol, MCP tool output.

## The funnel

```
demo clip / post ─▶ marketplace listing ─▶ paste one line, first device in 3 minutes ─▶ "this is a twin of my desk"
                     GitHub README
                         │                                   │
                         └──────▶ project site ◀─────────────┘
                                        │  "Discover what Twinise can do at full scale →"
                                        ▼
                                   twinise.com
```

The move from Twinlet to Twinise is made by the reader, from one sentence and one link. Twinlet shows the concept
at the scale of a desk; the link invites the question "what does this look like for a real operation?" and lets
Twinise's own site answer it.

### README placement

1. Title, one-sentence description, then on its own line: *Free and open source. Powered by [Twinise](https://twinise.com).*
2. Hero image: a `map_snapshot` of the demo (made-up devices, default accent).
3. "Three minutes to a device on the map" quick start.
4. … features, agent usage, protocol, privacy …
5. Closing section **Powered by Twinise**: logo on a `#0A0D10` strip, two sentences, the link.

Closing copy (complete; every sentence passes the claims check below):

> **Powered by Twinise**
> Twinlet is built and maintained with the support of Twinise. It runs entirely on your computer and does not
> connect to Twinise or anyone else.
> [Discover what Twinise can do at full scale →](https://twinise.com)

### Project site (static, `site/`, one page plus docs)

| Section | Content |
| --- | --- |
| Hero | "Your devices, in place." Sub: "Plug in a board or simulate one, watch it talk, see it on a 3D map of where it really is, and group devices into spaces. Free, open source, local." The install command with a copy button · *GitHub* |
| 20-second loop | The demo clip (muted, captions burned in) |
| The idea | Three bracketed frames: **Devices** (a board and a value) + **Space** (a building on the map) + **Context** (a region holding both) = **a digital twin**. One sentence each |
| Ask your agent | A real transcript: one request, the tool calls, the approval, the snapshot |
| No hardware? | The simulator, in two sentences |
| Private by construction | The network disclosure table, verbatim |
| Powered by Twinise | Same block as the README closing section |
| Footer | Logo, "Powered by Twinise", MIT, © OpenStreetMap contributors, GitHub |

A matching page on Twinise's own site (for example `/twinlet`) is Twinise's to write; suggested outline only: what
Twinlet is (one paragraph, linking to GitHub), why Twinise sponsors it (one sentence about lowering the barrier to
thinking in devices-plus-space), and the site's normal navigation. No feature comparison table.

### Demo clip and GIF ideas

All recorded on an empty workspace with made-up data, default accent, no personal names, places or files.

| # | Length | What happens | Caption |
| --- | --- | --- | --- |
| 0 | 15 s | Marketplace page → copy → paste in a terminal → bar mark appears → *Set up* → progress bar → panel shows a live simulated device | "Paste one line." |
| 1 | 20 s | *Try a simulated device* → *Open the map* → marker on the Newcastle demo map (recorded public data, labelled as replayed), value ticking → Space sends `led` → badge flips | "A device on the map in 20 seconds. No hardware." |
| 1b | 20 s | Plug in a board → serial tab lists it → *Allow USB access* → lines scroll → *Make this a device* → it is on the map | "Plug it in. That's the setup." |
| 2 | 30 s | Terminal: one sentence to the agent → tool calls scroll → approval sheet → *Approve* → real ESP32 LED turns on beside the screen (split frame) → marker pulses | "Ask. Approve. Done." |
| 3 | 15 s | Draw a region around three devices → name it → the inspector shows the average → a simulated value is pushed over the threshold → the region's outline thickens with `!` | "A context: a space that knows its sensors." |
| 4 | 10 s (GIF) | Theme switch: the whole app and map restyle live through three Omarchy themes | "Follows your theme." |
| 5 | 15 s | Drop an OBJ of a shed into a garden, place a sensor on it | "Bring your own model." |

Clip 2 shows real hardware, so it is recorded once on a real board and labelled as recorded, not simulated.

## Claims check

The owner's rule for anything published: every sentence about a product must describe something that is live,
with proof; anything unconfirmed changes or goes. Applied to this project it gives two lists.

**Sentences about Twinise** — the complete allowed set:

| Sentence | Level | Proof |
| --- | --- | --- |
| "Powered by Twinise." | Live | Sponsorship is a fact the owner asserts by publishing the project |
| "Twinlet is built and maintained with the support of Twinise." | Live | Same; **needs the product owner's OK on wording before first publication** |
| "It … does not connect to Twinise or anyone else." | Live once WP9's blocked-network test passes | Test output linked in the release |
| "Discover what Twinise can do at full scale →" | Not a product claim (an invitation) | Link target is the public homepage |

Never written, anywhere: what Twinise's product does or supports; "the same technology as"; "a lite / community /
free edition of"; "upgrade to"; "compatible with"; "import into"; device counts, latencies, prices; any comparison;
"first", "only", "best". If a reader wants to know, the link is the answer.

**Sentences about Twinlet** follow the same discipline: only what is built and tested is described in the present
tense; the README's feature list is generated from the WP9 acceptance checklist, and anything not yet passing is
listed under "Not yet".

Before anything is published (repository made public, site deployed, post or clip): the owner's explicit
approval, with the claims table above attached. No agent creates a public repository, pushes, or posts on its own.

## Network disclosure (shown in About, the README and the site, verbatim)

| Twinlet connects to | When | Sends | Can be turned off |
| --- | --- | --- | --- |
| The Overpass API (public OpenStreetMap data server; address configurable) | Only when you or your agent download a map area | The rectangle's coordinates | Yes: `map.network = false`, or import a file |
| Nominatim (public OpenStreetMap place search) | Only when you or your agent search for a place | The search text | Yes: `map.geocoder = "off"` |
| This project's GitHub release page | When you press *Set up* or *Update* in the panel | A plain download request for the runtime (checked against a SHA-256 in the plugin before use) | It is the install; nothing is fetched without the click |
| The Arduino project's release page and the Arduino and board vendors' package servers, through `arduino-cli` | Only when you first build for a board family, after you approve | What a download of `arduino-cli` and a board package sends | Yes: do not install; an existing `arduino-cli` and installed cores are used as they are |
| Devices on your own network or cable | When you connect them | The protocol in `docs/design/02-protocols.md` | Yes: LAN listening is off by default |

Nothing else. No account, no keys, no analytics, no automatic update check, no crash reports. The studio page is
sealed to this computer (its content policy allows no other host). Loading or enabling the plugin contacts nothing. The "Discover Twinise" link opens your browser only if you click it; it carries a
campaign tag in the URL (`utm_source=twinlet`) so the website can count arrivals, and nothing about you or your
devices.

## Outcome of the marketing evaluation (2026-12-01)

Full reasoning and evidence: `../marketing/00-assessment-evaluation.md`. What it changes in this file:

**Role.** Twinlet is a credibility and top-of-funnel asset, not a lead generator. Success is measured by use and
reach; contacts to Twinise are reported but are not the pass mark.

**Positioning order.** Agent and bench first, map second, the phrase "digital twin" third and once, Twinise last.
"Works with any MCP agent" is the widest true statement; "Omarchy plugin" is how it installs, not what it is.

**The gap is Twinlet's own limits.** The reader meets the edge of the tool as a fact about the tool (one computer,
one person, tens of devices, a trusted network, a month of history), then the link. No sentence describes what
lies beyond. There is **no upsell or "scale-up" surface in the product**; the limits paragraph may appear once in
About. Proposed README section and the one new Twinise sentence it contains (needs approval):
`../marketing/01-positioning-and-launch.md`.

**Ownership is stated, not implied away.** The copyright notice names Twinise, so public copy says so plainly
("A Twinise open-source project", proposed) instead of presenting an arm's-length sponsor. Whoever posts about it
discloses that they work on it.

**"Powered by" always carries its clarifier.** Wherever the mark appears with room for a sentence, the approved
line follows it: "It runs entirely on your computer and does not connect to Twinise or anyone else."

**Newcastle demo rules** (decision 6 stands; these make it safe):

- Credit on every image, the video end card, About and NOTICE: "Sensor data © Newcastle University, Urban
  Observatory, CC BY 4.0" with the dataset citation (doi:10.17634/154300-19), and the recording date.
- A persistent chip on the demo workspace: "Demo: recorded public data, replayed. Not live."
- A no-affiliation line: Twinlet and Twinise are not affiliated with or endorsed by Newcastle University or the
  Urban Observatory (CC BY forbids implying endorsement).
- Environmental sensors only; nothing that could be read as monitoring people.
- The licence of the **live API** was not confirmed (only the published dataset's CC BY 4.0 was). Until someone
  reads the API's own terms, the optional live refresh stays off by default and is described as experimental.
- The Twinise mark never appears on the map or on a snapshot of it (already a rule).

**Measurement.** The approved UTM tag stays. Proposed: add `utm_content=<surface>` so README, About, CLI, site and
video can be told apart (table in `../marketing/01-positioning-and-launch.md`). Signals that need no tag and no
telemetry: GitHub release-asset downloads as an install count, repository traffic and referrers (recorded weekly),
stars and outside issues. UTM counts are a lower bound. The README privacy table must carry the campaign-tag
sentence that is already in this file's network disclosure.

**Name.** `twinlet.com` belongs to an unrelated company using "twinlet™" (checked 2026-12-01). Whether to keep the
name is an open owner decision that should be settled before any public step, because the marketplace id is
permanent once listed.

**Timing.** Nothing is announced before the release gate passes. Launch order, the 60-second demo and targets:
`../marketing/02-demo-and-30-day-plan.md`. Hacker News is used only if Twinlet can be tried on plain Linux.

**Corrections to earlier text in this file** (superseded, kept above for history): the demo area is Newcastle, not
a generic city block; the manifest `author` and plugin id follow decision 1; "A matching page on Twinise's own
site" is specified further as an outline for people moving from a prototype to a building or a city, with no
product statements.

