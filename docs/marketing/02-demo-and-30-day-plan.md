# Demo and 30-day plan

Day 0 is **not today**. Day 0 is the day the release gate in `../design/07-work-packages.md` (WP9) has passed
and the owner has approved the repository going public. Nothing below happens before that, and every public step
needs the owner's explicit go-ahead with the text shown first.

## The 60-second demo

One take of real hardware, one screen recording, no voice-over (captions burned in, so it works muted and
translates). Recorded on an empty workspace, default accent, made-up device names, no personal windows. The board
is the owner's Espressif built-in-USB board; **flashing it on camera overwrites its firmware and needs the owner's
approval at that moment** (decision 4). If the owner declines, shot 4 uses a second board bought for the purpose.

Framing: split screen, 70 % desktop capture, 30 % a locked-off close shot of the board on a plain surface with its
LED visible. 1920×1080 master, 60 fps; crops for 9:16 and 1:1 are planned in the framing.

| # | Time | Screen | Board camera | Caption |
| --- | --- | --- | --- | --- |
| 1 | 0–5 s | Empty desktop, bar only. A hand plugs the cable in; the bar mark shows "1" | Cable goes in, power LED on | "Plug in a board." |
| 2 | 5–14 s | Serial tab: the port is listed by chip name; open; boot lines scroll | — | "See what it says. No account, no setup." |
| 3 | 14–26 s | Terminal with an agent. Typed, real time or sped up with a visible ×: "Make this board report temperature and blink when I ask. Put it on my desk on the map." Tool calls scroll: `serial_ports`, `board_identify`, `sketch_write`, `sketch_compile` | — | "Ask your agent." |
| 4 | 26–36 s | The approval notification: "Flash sketch … to … ?" The pointer clicks **Approve**. Monitor shows "released for upload … reopened", then the hello line | Board LED flickers during upload, then blinks | "It asks before it touches hardware." |
| 5 | 36–48 s | Studio opens on the Newcastle demo map; the new device appears as a marker with a live value; the camera tilts once over the 3D buildings; demo chip visible: "Demo: recorded public data, replayed" | LED steady | "On a map of where it really is." |
| 6 | 48–55 s | A region is drawn around the device and two demo sensors; the inspector shows their average | — | "Group devices into a space." |
| 7 | 55–60 s | End card on a dark ground: the install line and repository URL; small "A Twinise open-source project" with the logo; credit line for map and sensor data | — | "Free. Local. Open source." |

Rules for the edit:

- Any speed-up is labelled on screen. The compile is cut with a visible "×8".
- The approval click is shown at real speed; it is the trust moment.
- The end card carries: "Map data © OpenStreetMap contributors. Sensor data © Newcastle University, Urban
  Observatory, CC BY 4.0, recorded <date>. Not affiliated with or endorsed by them."
- No Twinise product, screen, or sentence about it appears anywhere in the video.
- Description text is two lines plus the tagged link (`utm_medium=video&utm_content=video`).

Cut-downs from the same take: 15 s (shots 1, 2, 4, 5) for social; a silent 8 s loop of shot 5 for the README; a
no-hardware variant (simulated device instead of shots 1–4) labelled "simulated".

Assets to prepare first: the take list above as a shot checklist; a rehearsal on a simulated device; a still for
`preview.png` taken from shot 5.

## The optional city demo: honest limits

"Load all of Newcastle" (studio, `twinlet demo city`) is a strong visual, and every sentence about it must stay true:

- Say **"every environmental sensor the Newcastle Urban Observatory runs itself that reported on 30 November 2026"**
  and the number: **23 air monitors** in 10 neighbourhoods. Never "the whole Observatory", "hundreds of sensors" or
  "1,500 sensors": most of what the Observatory lists counts people or traffic, comes from third parties, or was
  silent that day, and **sensors that were silent are not shown**.
- It is **the recorded day, replayed** (one day loops every 4 min 48 s), **not live**. Every frame shows the demo chip;
  captions say "recorded public data, replayed".
- Buildings exist only for **three city-centre areas (about 9 km²)**; elsewhere the sensors stand on a plain ground,
  and the map's coverage note says so. Do not crop the note out of a frame that shows the plain ground.
- The red neighbourhoods use a readable line (average NO2 above 40 µg/m³ over the last 75 recorded minutes) on
  **low-cost sensors that read high**. Do not call them breaches, pollution alerts or anything health-related; say
  "a rule over the replayed readings".
- The first load downloads about 11 MB from the Observatory's public API and asks for nothing else; that is a feature
  worth one line ("downloaded once, on request, then offline").
- Credit line on any image or clip of it: "Sensor data © Newcastle University, Urban Observatory, CC BY 4.0, recorded
  30 Nov 2026. Map data © OpenStreetMap contributors. Not affiliated with or endorsed by them."
- Speed: if Overpass is busy some building areas are missing; record after they are all in (the studio's "Fetch
  missing buildings"), or show the honest card.

## Launch sequencing

Order matters because each audience checks the previous one's reaction.

1. **Quiet week (days −7 to 0):** repository public, release built, README complete, issues enabled, three people
   outside the project install from scratch and their problems are fixed. No posts.
2. **Home ground (days 1–3):** Omarchy plugin marketplace submission (the owner approves the issue text first);
   a post in Omarchy's own community channel if its rules allow project posts.
3. **Agent community (days 4–8):** submission to MCP server directories and lists; a short written piece on how
   the approval model works ("an agent cannot approve its own flash").
4. **Makers (days 9–16):** one post in one community at a time, written for that community, by a person who then
   stays in the thread for the day. Read each community's rules on the day; where self-promotion is restricted,
   ask the moderators first or do not post.
5. **Show HN (one day in days 10–20, only if Twinlet runs on plain Linux by then):** see below.
6. **Follow-through (days 17–30):** answer every issue within two working days; one "what we learned" post; fix
   what the launch exposed; record numbers weekly.

### Show HN conditions

Post only if all are true: it can be tried on an ordinary Linux machine in a few minutes with no hardware (the
simulator and demo map); the link is the repository, not a landing page; the title says what it is
("Show HN: Twinlet – an MCP server that lets your agent flash and monitor microcontrollers"); the first comment
discloses the Twinise relationship in the first sentence and lists the limits; nobody is asked to upvote or
comment; the poster is available for the whole day. If the plain-Linux path is not ready, skip Show HN rather than
spend it.

## 30-day plan

| Days | Work | Owner of the step | Output |
| --- | --- | --- | --- |
| −7 to −1 | Release gate passed; repository public; record the demo; three outside installs; name question settled | Owner approves each public step | Release, video master, fixed install notes |
| 0 | Baseline numbers recorded (all zero); UTM links checked end to end on twinise.com | Marketing | Sheet started |
| 1–3 | Marketplace submission; Omarchy community post | Owner approves issue text | Listing pending review |
| 4–8 | MCP directories; approval-model write-up; video published | Marketing + dev review | Two listings, one article |
| 9–16 | Maker community posts, one at a time; Arduino forum showcase; Hackaday tip; answer threads | Dev present in threads | Three to four posts |
| 10–20 | Show HN, if conditions hold | Dev | One submission |
| 17–24 | Issue triage; a patch release for launch findings; second cut of the video if the first underperforms | Dev | Patch release |
| 25–30 | Review against targets; decide on plain-Linux polish, macOS, and whether the twinise.com landing page is worth writing | Owner | Decision note |

## What to measure

No telemetry is added to the project for any of this.

| Signal | Source | Read | Meaning |
| --- | --- | --- | --- |
| Runtime downloads | GitHub release asset download count | Weekly | Installs that reached first-run setup (upper bound on active users; includes re-installs and updates) |
| Repository visitors, referrers, clones | GitHub Insights → Traffic | Weekly (kept 14 days) | Reach, and which channel worked |
| Stars, forks, issues opened by outsiders | GitHub | Weekly | Interest; issues are the best sign of real use |
| Marketplace listing state | Marketplace page | Weekly | Verified / update pending |
| Tagged sessions on twinise.com, by `utm_content` | The website's own analytics | Weekly | Clicks from README vs app vs video (a floor: some browsers strip the tag) |
| Tagged visitors who then act | The website's own analytics and inbox | Monthly | The only bottom-of-funnel signal; expect single digits |
| Video views and average watch time | Host platform | Weekly | Whether the first 15 seconds work |

## Targets for the first 30 days, with confidence

These are estimates from comparable small open-source tool launches and general developer-tool funnel medians,
not forecasts from data about this project. Confidence is **low** throughout; the ranges are wide on purpose.

| Metric | Pessimistic | Expected | Good | Confidence | Notes |
| --- | --- | --- | --- | --- | --- |
| Repository unique visitors | 800 | 3,000 | 15,000 | Low | The top of the range needs a front-page day |
| Stars | 40 | 250 | 1,200 | Low | Roughly 5–10 % of visitors star |
| Runtime downloads (installs) | 20 | 150 | 700 | Low | Omarchy-only keeps this near the bottom; plain Linux roughly triples the ceiling |
| Outside issues or PRs | 2 | 10 | 40 | Low | |
| Video views (all cuts) | 500 | 5,000 | 50,000 | Very low | Dominated by whether one post lands |
| Tagged clicks to twinise.com | 10 | 60 | 300 | Low | Assumes 1–2 % of repository visitors click a sponsor link; undercounted by tag stripping |
| Tagged visitors who contact Twinise | 0 | 1 | 5 | Very low | Zero is a normal outcome and not a failure of the asset |
| Chance of a Hacker News front-page day | — | about 1 in 8 | — | Low | Only if it is posted at all |

How to read the result: success for a credibility asset is the first five rows plus qualitative signals (who
starred, which threads, what the issues say). The last two rows are reported but must not be the pass mark. If
after 30 days installs are under 20 and nobody outside has opened an issue, the product or its reach is the
problem, not the link.

## Standing rules

- Every public sentence about Twinise is in the claims table in `01-positioning-and-launch.md` and approved.
- Every public sentence about Twinlet describes something that passed its acceptance test.
- Disclosure first: whoever posts says they work on it and who is behind it.
- One community at a time; stay and answer; never ask for votes.
- If a post is removed by moderators, do not repost or argue.
