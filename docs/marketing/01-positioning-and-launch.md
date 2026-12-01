# Positioning and launch material

Everything here is a proposal until the owner approves it. Copy marked **[approved]** repeats an owner decision
(`../design/08-decisions.md`); copy marked **[proposed]** is new.

## Role

Twinlet is a **credibility and top-of-funnel asset**. It earns Twinise attention from people who build with
hardware and agents, by being useful and honest. It is not a lead generator and must not be judged as one.

## Who it is for, in order of reach

| Audience | Size signal (2026-12-01) | What they want from it | Line that reaches them |
| --- | --- | --- | --- |
| People using coding agents (MCP clients) on Linux | `modelcontextprotocol/servers` 92k stars | A real-world thing their agent can do | "Your agent can flash a board and watch it boot." |
| Makers on ESP32 / Arduino / Pico | ESPHome 12k, PlatformIO 10k stars | A faster bench loop | "Plug it in. See what it says. Flash it. No account." |
| Omarchy users | Omarchy 48k stars; plugin marketplace repo 411 | A polished plugin | "One paste from the marketplace." |
| People moving a prototype toward a building or a city (the ones who may one day talk to Twinise) | Not measurable | To think in devices-plus-space before committing to anything | Reached through the three above; addressed only by the limits section and the link |

## Positioning statements [proposed]

- **One sentence:** Twinlet lets you and your coding agent plug in a microcontroller, watch it talk, flash it,
  and see it on a 3D map of where it really is: local, free, no account.
- **For agent users:** An MCP server for real hardware. Your agent lists serial ports, reads boot logs, writes and
  compiles a sketch, and asks you before it flashes anything.
- **For makers:** A serial monitor and flasher that turns a board printing `temp=21.4` into a device on a map,
  without changing its firmware.
- **For Omarchy:** A shell plugin that installs with one pasted line and follows your theme.
- **The idea, last and short:** devices + space + context = a digital twin. Shown, not argued; the phrase appears
  once, after the reader has seen it work.

Order of emphasis everywhere: **agent + bench first, map second, "digital twin" third, Twinise last.**

## Naming and search [decision needed]

`twinlet.com` is an unrelated company's product ("Twinlet, Inc.", "twinlet™", private beta) as of 2026-12-01.

| Option | For | Against |
| --- | --- | --- |
| A. Keep "Twinlet", never use a bare domain, always write "Twinlet for Omarchy" / `lAvArt/twinlet` | No rework | Shared search results; possible trademark objection aimed at a project carrying the Twinise brand; confused visitors land on a stranger's sign-up form |
| B. Rename before anything is public (cost today: text and ids only; after listing, the marketplace id is permanent) | Clean search, clean mark | A naming round; contracts and docs to update |
| C. Keep the name, have counsel check the mark's classes and status first | Informed | Slower; may still end in B |

Recommendation: **C now, B if there is any doubt**, because renaming is nearly free today and impossible to do
cleanly after the marketplace listing. Whatever the name, the repository description should carry the search terms
people actually type: "MCP server", "serial monitor", "ESP32", "Arduino", "arduino-cli", "3D map", "OpenStreetMap".

## The gap, without naming a feature [proposed]

The reader should meet the edge of Twinlet as a plain fact about Twinlet, then a link. No sentence says what lies
beyond it.

README section, placed after the quick start:

> **What Twinlet is not**
> Twinlet is built for one desk: one computer, one person, tens of devices, a network you trust, and about a
> month of history. It has no accounts, no remote access and no encryption on the local network. That is on
> purpose; it keeps the whole thing understandable.
> If what you are building has outgrown a desk, that is the kind of problem Twinise works on.
> [Discover what Twinise can do at full scale →](https://twinise.com/?utm_source=twinlet&utm_medium=oss&utm_campaign=powered-by&utm_content=readme-limits)

The last sentence before the link is the only new statement about Twinise. It is deliberately a statement of
subject matter, consistent with the public site title ("Digital Twin Infrastructure for Real-World Operations",
read 2026-12-01), not of capability. It needs the owner's approval like every other Twinise sentence. If it is not
approved, delete it; the section works without it.

In the product: **no "Scale-up" panel, no upsell surface.** The same limits paragraph may appear once, in the
studio's About under the heading "Limits", above the existing brand block. Nothing in the bar widget, the panel
body, the serial monitor or the map.

## Landing page outline for twinise.com [for the owner; this project does not publish it]

Audience: someone whose prototype works and who has just been asked "can this run for the whole building?".
Constraint: no product feature is named in this outline; every factual sentence about Twinise on the real page
goes through the owner's claims check with proof, and anything unproven is cut.

| Section | Purpose | Content guidance |
| --- | --- | --- |
| Arrival line | Acknowledge where they came from | "You came from Twinlet." One sentence that Twinlet is the open-source project and stays free and local |
| The moment | Name their situation in their words | The prototype works on a desk; now it has to work somewhere real, for other people, for a long time. Questions, not answers: who looks at it, who is told when it breaks, what happens to the data, who maintains it |
| What changes past the desk | Make the gap felt | A short list of *questions that appear* at building or city scale. Phrased as questions the reader must answer whoever they work with. No "we provide" |
| What Twinise is | One paragraph | Taken from already-public site copy only |
| Proof | Credibility | Only public, shipped, checkable items the owner supplies |
| One action | Conversion | A single contact route ("Tell us what you are building"). No gated download, no newsletter wall |
| Footer | Honesty | Link back to the Twinlet repository; a line that Twinlet never sends data to Twinise |

Until such a page exists the link goes to the homepage, as approved.

## Copy changes in this repository

| Where | Now | Proposed | Why |
| --- | --- | --- | --- |
| README line under the title | "Free and open source. Powered by Twinise." | "Free and open source. A Twinise open-source project, built and maintained with the support of Twinise." *or keep as is plus the approved sentence directly after it* | The copyright line names Twinise as owner; say so before a reader finds it |
| README opening sentence | Leads with "IoT on the fly, on Omarchy" | Lead with the one-sentence positioning; "Installs as an Omarchy plugin; runs on any Linux" (the second half only if the change request below is accepted) | Reach |
| README | — | Add "What Twinlet is not" (above) | The gap |
| README privacy table | Five rows | Add the sentence already in the design: the Twinise link carries a campaign tag and nothing about you | Literal-minded reviewers |
| README demo | — | Under any Newcastle image: "Public sensor data © Newcastle University, Urban Observatory, CC BY 4.0, recorded <date> and replayed on this computer. Twinlet and Twinise are not affiliated with or endorsed by Newcastle University or the Urban Observatory." | CC BY no-endorsement term; claims |
| Studio demo banner | — | Persistent chip on the demo workspace: "Demo: recorded public data, replayed. Not live." with the attribution in About and NOTICE | Same |
| About block | "Powered by Twinise" + link | Add the approved sentence "It runs entirely on your computer and does not connect to Twinise or anyone else." directly under the mark | "Powered by" otherwise implies technology inside |
| Manifest `author` | `Twinise` in the design | Per decision 1 the publisher is lAvArt Studio; the description stays about the tool | Consistency with the listing account |
| First comment template for any launch post | — | "I work on this at Twinise. It is our open-source project; it does not talk to our product or to us. Here is what it does not do: …" | Disclosure norms |

## UTM scheme

Approved base **[approved]**: `utm_source=twinlet&utm_medium=oss&utm_campaign=powered-by`.

Proposed addition **[proposed]**: `utm_content=<surface>`, a fixed string per place, never anything about the
user, device, version or machine.

| Surface | `utm_content` |
| --- | --- |
| README header line | `readme-top` |
| README "What Twinlet is not" | `readme-limits` |
| README closing block | `readme-footer` |
| Studio About | `app-about` |
| `twinlet --version` / `doctor` text | `cli` |
| Project site | `site` |
| Video description | `video` (and `utm_medium=video`) |
| Launch posts | `hn`, `reddit`, `forum` (and `utm_medium=social`) |

Rules: links are plain anchors opened only by a click; no redirector, no shortener, no pixel; the tag is disclosed
in the README and About; counts are read only on twinise.com under that site's own privacy notice and are a lower
bound (some browsers and extensions strip `utm_*`). Signals that need no tag: GitHub release-asset downloads
(installs), repository traffic and referrers (record weekly; GitHub keeps 14 days), stars, issues.

## Claims check: every Twinise-related sentence in the repository (as of this commit)

| # | Where | Text | Type | Status |
| --- | --- | --- | --- | --- |
| 1 | `LICENSE`, `Cargo.toml`, `rust-toolchain.toml`, About | "Copyright (c) 2026 Twinise and LAS Leicester Ltd" | Legal notice | Owner decision 2. Check: is "Twinise" a legal entity? |
| 2 | `LICENSE`, `README.md`, `assets/brand/README.md`, `00-overview.md` | "The Twinise name and logo are trademarks of their owner" | Legal notice | Fine. "used with permission" in `00-overview.md` needs that permission to exist in writing |
| 3 | `README.md` top | "Powered by Twinise." | Attribution | Owner's phrase. Literal-reading risk noted; pair with #5 |
| 4 | `README.md`, About | "Twinlet is built and maintained with the support of Twinise." | Fact about sponsorship | **Approved** (decision 5) |
| 5 | `README.md`, About | "It runs entirely on your computer and does not connect to Twinise or anyone else." | Fact about Twinlet | True only once the blocked-network test passes; publish with that test's output |
| 6 | `README.md`, About, site | "Discover what Twinise can do at full scale →" | Invitation, not a claim | Approved wording; target is the public homepage |
| 7 | `contracts/project.json` | The two URLs | Data | Approved (decision 5). Still holds the old plugin id `io.github.twinise.twinlet`; decision 1 says `io.github.lavart.twinlet` (for the integrator; not changed here) |
| 8 | `01-architecture.md` manifest example | `"author": "Twinise"`, old id | Data | Superseded by decision 1; for the integrator |
| 9 | `05-ux.md` | Panel footer "Powered by Twinise" | Attribution | Same as #3 |
| 10 | `06-branding-marketing.md` | "Twinlet exists to make people curious about Twinise" | Internal intent | Internal; fine in a design doc, never in public copy |
| 11 | *Proposed*, this file | "If what you are building has outgrown a desk, that is the kind of problem Twinise works on." | Statement of subject matter | **Needs owner approval**; basis: public site title |
| 12 | *Proposed* | "A Twinise open-source project" | Fact about ownership | **Needs owner approval**; basis: copyright line |
| 13 | *Proposed* demo credit | "Twinlet and Twinise are not affiliated with or endorsed by Newcastle University or the Urban Observatory." | Disclaimer | Needs owner confirmation that it is true |

Nowhere in the repository is there a sentence about what Twinise's product does, and none is proposed.
