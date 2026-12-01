# 04 · Data model

Machine-readable: `contracts/data-model/defs.schema.json` (48 definitions), examples in `contracts/examples/`.

## The model in one picture

```
Area (cached OSM)          ModelAsset ──< ModelInstance (position)
        │ drawn under
        ▼
  ┌──────────── map: lat / lon / height above ground ────────────┐
  │   Device ──(position)                                         │
  │     ├─< metric  ──< sample (ts, value)                        │
  │     ├─< command declaration ──< command record               │
  │     └─< log entry                                             │
  │   Context = footprint polygon + base_m + height_m             │
  │     ├─< member: assigned Device (optionally some metrics)     │
  │     └─  auto_include: Devices whose position is inside        │
  │   Rule ── scope: one Context or one Device, one metric        │
  │     └─< Event                                                 │
  └───────────────────────────────────────────────────────────────┘
```

Designed from first principles for a single user's desk, house or workshop. Five nouns carry everything: **device,
metric, command, context, rule**.

## Entities

### Device

A thing that speaks TLP. Fields: `id` (slug), `name`, `kind` (`arduino`, `linux`, `sim`, `other`), `simulated`,
`uid` (what the hardware calls itself), `board` (FQBN), `transport` (`tcp` / `serial` / `ssh`), `status`,
`last_seen`, `firmware {name, ver, build, sketch_id}`, `metrics[]`, `commands[]`, `position`, `interval_ms`,
`tags[]`, `notes`.

Status is derived, never stored as truth: `never_seen` → `pending` (connected, unapproved) → `online` ⇄ `offline`.

A serial device's transport carries the adapter's **USB identity** (`vid`, `pid`, serial number, by-id name) next
to the current `/dev` node, because the node name changes between plug-ins. A device adopted from a board that
only prints text also carries a `bridge` (format, column names, units, text commands): `02-protocols.md` § Bridge.

### Serial port and serial line (not stored)

`SerialPort` (node, USB identity, adapter chip, product string, driver, board guess, `access`, `state`, holder,
baud, device) and `SerialLine` (`seq`, `ts`, `dir` rx/tx/info, `text`) describe the live serial monitor. Lines
live in a 5,000-line ring per open port in memory; they are **not** written to the database, except that non-protocol
lines from a port carrying a device are also kept as that device's log.

### Metric and sample

A **metric** is a named value a device reports (`temp`, `door_open`): key, kind (`number`, `boolean`, `string`),
unit, label. A **sample** is one value at one time. There is no schema registry: a device declares its metrics in
`hello`, and an undeclared key that arrives is added.

### Command

Declared by the device (`name`, typed `args`). A command record keeps what was sent, when, and how it ended
(`sent`, `acked`, `rejected`, `timeout`).

### Position

`lat`, `lon` (WGS84), `height_m` above local ground, optional `heading_deg`. Ground is flat: Twinlet has no
terrain model, and says so. Positions are absolute, so a device keeps its place if a map area is deleted.

### Context

> A **Context** is a named region of space with devices assigned to it.

| Field | Meaning |
| --- | --- |
| `footprint` | One GeoJSON polygon ring (no holes), up to 200 points |
| `base_m`, `height_m` | Vertical range above ground. `height_m: null` means a flat area with no upper limit (a garden); a number makes it a prism (a room on the second floor: `base_m: 3.2`, `height_m: 3`) |
| `members[]` | Explicit assignments: a device, optionally only some of its metrics |
| `auto_include` | Devices positioned inside the region are members too (default on) |
| `tone` | Which of six theme series colours draws it |

Rules that keep it simple:

- **Membership = assigned ∪ inside.** `context_show` reports which way each device got in (`via`).
- Contexts **may overlap** and a device may belong to several. There is no hierarchy; a building and one of its
  rooms are two contexts. (Nesting was considered and left out: it adds inheritance questions and no capability a
  second context does not give.)
- "Inside" is point-in-polygon on the footprint and `base_m ≤ height_m_of_device < base_m + height_m` when the
  context has a height.
- Three ways to make one: draw a polygon, give a centre and radius, or pick a building (its outline and height
  become the region).
- **Per-context view** (`context_summary`): member devices online/total, and per metric across members over a
  window: last, average, minimum, maximum, newest timestamp; plus rule states. Boolean metrics aggregate as
  0/1 (so `avg` reads as "share that is true"); string metrics report `last` and `count` only.

### Rule

One condition over one metric, scoped to a context or a device.

| Field | Meaning |
| --- | --- |
| `kind` | `threshold`: compare an aggregate to a value. `stale`: no data for `window_s` |
| `aggregate`, `window_s` | `last`, `avg`, `min`, `max`, `count` over the look-back window. On a context the aggregate runs over all members' samples in the window |
| `op`, `value` | `gt ge lt le eq ne` against a number, boolean or string |
| `hold_s` | The condition must hold this long to trigger, and fail this long to clear (built-in hysteresis in time) |
| `actions[]` | `notify` (always: a desktop notification and an event), optionally `command` to a device on trigger or clear |
| `state`, `since` | `ok`, `triggered`, `unknown` (no data yet) |

Evaluation: on every new sample that could affect the rule, and once a second for `stale` and `hold_s` timers.
A rule that sends a command to a real device needed a person's approval when it was created; firing later does not
ask again, and each firing is recorded as events (`rule_triggered`, `command_sent`, …).

No expressions, no multi-metric logic, no schedules. If a job needs more, the answer is an agent reading
`context_summary`, or firmware.

### Event

Append-only record: rule triggered/cleared, device online/offline/pending, firmware changed, command
sent/acked/failed, flash done, approval requested/decided.

### Area, model asset, model instance

- **Area:** a cached piece of OpenStreetMap: `id`, `name`, `bbox`, `source` (`overpass`, `extract`, `bundled`),
  counts, layer files, attribution.
- **Model asset:** an imported OBJ: triangle count, size in metres, up axis.
- **Model instance:** an asset placed at a position with a scale and a style (`theme` or `source` colours).

### Simulator spec, sketch, template

`SimSpec` (signals, state, commands, faults, seed), `Sketch` (files, default board, last build), `Template`
(manifest in `templates/<id>/template.json`): see the schema file. They are files, not database rows.

### Workspace

A portable snapshot of devices, contexts, rules, simulator specs, model placements and area/model metadata, with
the files beside it. **No telemetry, no pairing keys, no Wi-Fi.** Used for the bundled demo, examples, backup and
sharing.

## On disk

`TWINLET_HOME=/some/dir` relocates all of this under one directory (`config/`, `data/`, `cache/`, `state/`,
`run/`); tests always set it.

```
~/.config/twinlet/
  config.toml                 # shape: $defs/Config. Hand-editable; the daemon rewrites it atomically and keeps comments it wrote

~/.local/share/twinlet/
  twinlet.db                  # SQLite, WAL mode (owner: the daemon, nobody else opens it)
  secrets.json                # 0600. {"devices": {"<id>": {"key": "<base64url>"}}, "wifi": [{"ssid","password","default"}]}
  sketches/<sketch_id>/       # <sketch_id>.ino or agent.py, extra files, sketch.json (owner: twinlet-forge)
  areas/<area_id>/            # meta.json + buildings|roads|water|green.geojson (owner: twinlet-geo)
  areas/index.json
  models/<model_id>/          # model.obj, model.mtl?, meta.json (owner: twinlet-geo)
  models/index.json
  sims/<sim_id>.json          # SimSpec (owner: the daemon)
  exports/<timestamp>/        # workspace.json + areas/ + models/

~/.cache/twinlet/             # safe to delete at any time
  build/<sketch_id>/          # copied sketch + generated twinlet_config.h + arduino-cli build dir
  overpass/<sha256>.json      # raw responses
  geocode/<sha256>.json
  snapshots/<timestamp>.png

~/.local/state/twinlet/
  daemon.log                  # rotated at 5 MB, 3 files; never contains secrets

$XDG_RUNTIME_DIR/twinlet/
  control.sock                # 0600
  daemon.lock
  studio.json                 # 0600: {port, token} of the loopback studio server
```

Also under the data directory:

```
  runtime/<version>/twinlet   # the fetched runtime binary; `runtime/current` names the active version
  runtime/arduino-cli/<ver>/  # only if Twinlet had to fetch arduino-cli itself
  browser/                    # the studio's own Chromium profile
  udev/70-twinlet-serial.rules  # the rule text, written here so the privileged step only copies a known file
```

and one file outside it: `~/.local/bin/twinlet` (a two-line launcher for agents and terminals, created at setup).

Embedded in the runtime binary, read-only: templates, firmware libraries, the demo workspace and its area, the
studio, `AGENTS.md`. The plugin checkout under `~/.config/omarchy/plugins/<id>/` is never written to.

All writes of user files are atomic (write beside, then rename). Originals passed to import tools are never modified.

## Database schema (owned by the daemon; no other component reads the file)

```sql
PRAGMA journal_mode = WAL;  PRAGMA foreign_keys = ON;  PRAGMA user_version = 1;

CREATE TABLE device (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, kind TEXT NOT NULL, simulated INTEGER NOT NULL DEFAULT 0,
  uid TEXT UNIQUE, board TEXT, transport TEXT NOT NULL,          -- transport: JSON ($defs/Transport)
  approved INTEGER NOT NULL DEFAULT 1, last_seen INTEGER,
  fw_name TEXT, fw_ver TEXT, fw_build TEXT, sketch_id TEXT,
  metrics TEXT NOT NULL DEFAULT '[]', commands TEXT NOT NULL DEFAULT '[]',   -- JSON arrays
  lat REAL, lon REAL, height_m REAL, heading_deg REAL,
  bridge TEXT,                                                  -- JSON ($defs/Bridge) for adopted print-only boards
  interval_ms INTEGER NOT NULL DEFAULT 5000, tags TEXT NOT NULL DEFAULT '[]', notes TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL
);
CREATE TABLE sample (
  device_id TEXT NOT NULL REFERENCES device(id) ON DELETE CASCADE,
  metric TEXT NOT NULL, ts INTEGER NOT NULL,
  num REAL, txt TEXT,                                           -- booleans stored as num 0/1 with txt NULL; strings in txt
  PRIMARY KEY (device_id, metric, ts)
) WITHOUT ROWID;
CREATE TABLE log (
  id INTEGER PRIMARY KEY, ts INTEGER NOT NULL, device_id TEXT NOT NULL REFERENCES device(id) ON DELETE CASCADE,
  source TEXT NOT NULL, level TEXT NOT NULL, msg TEXT NOT NULL
);
CREATE INDEX log_dev_ts ON log(device_id, ts);
CREATE TABLE command (
  id TEXT PRIMARY KEY, device_id TEXT NOT NULL REFERENCES device(id) ON DELETE CASCADE,
  name TEXT NOT NULL, args TEXT NOT NULL, state TEXT NOT NULL, sent_at INTEGER NOT NULL, acked_at INTEGER,
  result TEXT, err TEXT, origin TEXT NOT NULL                   -- origin: 'mcp' | 'app' | 'cli' | 'rule:<id>'
);
CREATE TABLE context (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, description TEXT NOT NULL DEFAULT '',
  footprint TEXT NOT NULL, base_m REAL NOT NULL DEFAULT 0, height_m REAL,
  west REAL NOT NULL, south REAL NOT NULL, east REAL NOT NULL, north REAL NOT NULL,   -- bbox for a cheap pre-test
  auto_include INTEGER NOT NULL DEFAULT 1, tone INTEGER NOT NULL DEFAULT 1,
  tags TEXT NOT NULL DEFAULT '[]', created_at INTEGER NOT NULL
);
CREATE TABLE context_member (
  context_id TEXT NOT NULL REFERENCES context(id) ON DELETE CASCADE,
  device_id TEXT NOT NULL REFERENCES device(id) ON DELETE CASCADE,
  metrics TEXT NOT NULL DEFAULT '[]', PRIMARY KEY (context_id, device_id)
);
CREATE TABLE rule (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 1,
  context_id TEXT REFERENCES context(id) ON DELETE CASCADE, device_id TEXT REFERENCES device(id) ON DELETE CASCADE,
  spec TEXT NOT NULL,                                           -- JSON ($defs/Rule without state/since)
  state TEXT NOT NULL DEFAULT 'unknown', since INTEGER,
  CHECK ((context_id IS NULL) <> (device_id IS NULL))
);
CREATE TABLE event (
  id INTEGER PRIMARY KEY, ts INTEGER NOT NULL, type TEXT NOT NULL,
  device_id TEXT, context_id TEXT, rule_id TEXT, message TEXT NOT NULL, data TEXT NOT NULL DEFAULT '{}'
);
CREATE INDEX event_ts ON event(ts);
CREATE TABLE model_instance (
  id TEXT PRIMARY KEY, model_id TEXT NOT NULL, lat REAL NOT NULL, lon REAL NOT NULL, height_m REAL NOT NULL DEFAULT 0,
  heading_deg REAL NOT NULL DEFAULT 0, scale REAL NOT NULL DEFAULT 1, style TEXT NOT NULL DEFAULT 'theme'
);
CREATE TABLE kv (k TEXT PRIMARY KEY, v TEXT NOT NULL);            -- map home, schema bookkeeping
```

Retention and size:

- Samples older than `storage.retention_days` (30) are pruned hourly; logs and events at the same age.
- Aggregation is computed at query time (`GROUP BY ts / bucket`); the primary key makes range scans cheap. At one
  sample per 5 s, 20 devices × 4 metrics × 30 days ≈ 41 million rows is too many, so the daemon **thins on write**:
  after 24 h, samples are reduced to one per metric per minute (the last one), keeping about 3.5 million rows.
  `storage.max_db_mb` (512) is a hard stop that prunes oldest first and raises an attention item.
- Pending (unapproved) devices write nothing here.

Migrations: `PRAGMA user_version`; each migration is one transaction; the daemon refuses to open a newer database
than it knows and says which version to install.
