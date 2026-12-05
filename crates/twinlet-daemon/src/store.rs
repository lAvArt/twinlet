// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT

//! The SQLite store (`04-data-model.md` § Database schema). Only the daemon opens the file. Calls are
//! short and synchronous behind one mutex; the database is small (tens of devices, one user).

use std::path::{Path, PathBuf};
use std::sync::Mutex;

use rusqlite::{Connection, OptionalExtension, params};
use serde::Serialize;
use serde::de::DeserializeOwned;
use twinlet_proto::model::{
    Bridge, CommandDecl, Context, ContextMember, Event, EventType, Firmware, LogEntry, LogEntrySource, LogLevel,
    MetricDecl, ModelInstance, ModelInstanceStyle, Polygon, Position, Rule, RuleState, Transport,
};
use twinlet_proto::serde_util::JsonObject;

/// Schema version this build writes (`PRAGMA user_version`).
pub const SCHEMA_VERSION: i64 = 1;

const SCHEMA: &str = r#"
CREATE TABLE IF NOT EXISTS device (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, kind TEXT NOT NULL, simulated INTEGER NOT NULL DEFAULT 0,
  uid TEXT UNIQUE, board TEXT, transport TEXT NOT NULL,
  approved INTEGER NOT NULL DEFAULT 1, last_seen INTEGER,
  fw_name TEXT, fw_ver TEXT, fw_build TEXT, sketch_id TEXT,
  metrics TEXT NOT NULL DEFAULT '[]', commands TEXT NOT NULL DEFAULT '[]',
  lat REAL, lon REAL, height_m REAL, heading_deg REAL,
  bridge TEXT,
  interval_ms INTEGER NOT NULL DEFAULT 5000, tags TEXT NOT NULL DEFAULT '[]', notes TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS sample (
  device_id TEXT NOT NULL REFERENCES device(id) ON DELETE CASCADE,
  metric TEXT NOT NULL, ts INTEGER NOT NULL,
  num REAL, txt TEXT,
  PRIMARY KEY (device_id, metric, ts)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS log (
  id INTEGER PRIMARY KEY, ts INTEGER NOT NULL, device_id TEXT NOT NULL REFERENCES device(id) ON DELETE CASCADE,
  source TEXT NOT NULL, level TEXT NOT NULL, msg TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS log_dev_ts ON log(device_id, ts);
CREATE TABLE IF NOT EXISTS command (
  id TEXT PRIMARY KEY, device_id TEXT NOT NULL REFERENCES device(id) ON DELETE CASCADE,
  name TEXT NOT NULL, args TEXT NOT NULL, state TEXT NOT NULL, sent_at INTEGER NOT NULL, acked_at INTEGER,
  result TEXT, err TEXT, origin TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS context (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, description TEXT NOT NULL DEFAULT '',
  footprint TEXT NOT NULL, base_m REAL NOT NULL DEFAULT 0, height_m REAL,
  west REAL NOT NULL, south REAL NOT NULL, east REAL NOT NULL, north REAL NOT NULL,
  auto_include INTEGER NOT NULL DEFAULT 1, tone INTEGER NOT NULL DEFAULT 1,
  tags TEXT NOT NULL DEFAULT '[]', created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS context_member (
  context_id TEXT NOT NULL REFERENCES context(id) ON DELETE CASCADE,
  device_id TEXT NOT NULL REFERENCES device(id) ON DELETE CASCADE,
  metrics TEXT NOT NULL DEFAULT '[]', PRIMARY KEY (context_id, device_id)
);
CREATE TABLE IF NOT EXISTS rule (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 1,
  context_id TEXT REFERENCES context(id) ON DELETE CASCADE, device_id TEXT REFERENCES device(id) ON DELETE CASCADE,
  spec TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'unknown', since INTEGER,
  CHECK ((context_id IS NULL) <> (device_id IS NULL))
);
CREATE TABLE IF NOT EXISTS event (
  id INTEGER PRIMARY KEY, ts INTEGER NOT NULL, type TEXT NOT NULL,
  device_id TEXT, context_id TEXT, rule_id TEXT, message TEXT NOT NULL, data TEXT NOT NULL DEFAULT '{}'
);
CREATE INDEX IF NOT EXISTS event_ts ON event(ts);
CREATE TABLE IF NOT EXISTS model_instance (
  id TEXT PRIMARY KEY, model_id TEXT NOT NULL, lat REAL NOT NULL, lon REAL NOT NULL, height_m REAL NOT NULL DEFAULT 0,
  heading_deg REAL NOT NULL DEFAULT 0, scale REAL NOT NULL DEFAULT 1, style TEXT NOT NULL DEFAULT 'theme'
);
CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT NOT NULL);
"#;

/// A storage failure (always a bug or a broken disk; reported as INTERNAL).
pub type DbResult<T> = Result<T, String>;

fn e(err: rusqlite::Error) -> String {
    format!("database: {err}")
}

fn to_json<T: Serialize>(v: &T) -> String {
    serde_json::to_string(v).unwrap_or_else(|_| "null".into())
}

fn from_json<T: DeserializeOwned + Default>(s: &str) -> T {
    serde_json::from_str(s).unwrap_or_default()
}

fn enum_str<T: Serialize>(v: &T) -> String {
    serde_json::to_value(v)
        .ok()
        .and_then(|v| v.as_str().map(str::to_string))
        .unwrap_or_default()
}

fn str_enum<T: DeserializeOwned>(s: &str) -> Option<T> {
    serde_json::from_value(serde_json::Value::String(s.to_string())).ok()
}

/// A device row, before its live status is added.
#[derive(Debug, Clone, PartialEq)]
pub struct DeviceRec {
    pub id: String,
    pub name: String,
    /// `arduino`, `linux`, `sim`, `other`.
    pub kind: String,
    pub simulated: bool,
    pub uid: Option<String>,
    pub board: Option<String>,
    pub transport: Transport,
    pub approved: bool,
    pub last_seen: Option<i64>,
    pub firmware: Option<Firmware>,
    pub sketch_id: Option<String>,
    pub metrics: Vec<MetricDecl>,
    pub commands: Vec<CommandDecl>,
    pub position: Option<Position>,
    pub bridge: Option<Bridge>,
    pub interval_ms: i64,
    pub tags: Vec<String>,
    pub notes: String,
    pub created_at: i64,
}

/// A stored sample as raw columns (booleans and numbers are both `num`; the device's metric kind
/// tells them apart).
#[derive(Debug, Clone, PartialEq)]
pub struct RawSample {
    pub device_id: String,
    pub metric: String,
    pub ts: i64,
    pub num: Option<f64>,
    pub txt: Option<String>,
}

/// A command record.
#[derive(Debug, Clone, PartialEq)]
pub struct CommandRec {
    pub id: String,
    pub device_id: String,
    pub name: String,
    pub args: JsonObject,
    /// `sent`, `acked`, `rejected`, `timeout`.
    pub state: String,
    pub sent_at: i64,
    pub acked_at: Option<i64>,
    pub result: Option<JsonObject>,
    pub err: Option<String>,
    pub origin: String,
}

/// A rule row: the spec without state, plus state and since.
#[derive(Debug, Clone, PartialEq)]
pub struct RuleRec {
    pub rule: Rule,
}

/// The database.
pub struct Store {
    conn: Mutex<Connection>,
}

impl Store {
    /// Open (creating) the database file and apply the schema. Refuses a newer schema.
    pub fn open(path: &Path) -> DbResult<Store> {
        if let Some(dir) = path.parent() {
            std::fs::create_dir_all(dir).map_err(|err| format!("{}: {err}", dir.display()))?;
        }
        // Readings, logs and events are the user's alone: the file (and SQLite's journal files, which
        // copy its mode) is 0600, also when an older version created it more open.
        {
            use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
            std::fs::OpenOptions::new()
                .create(true)
                .append(true)
                .mode(0o600)
                .open(path)
                .map_err(|err| format!("{}: {err}", path.display()))?;
            for suffix in ["", "-wal", "-shm", "-journal"] {
                let p = PathBuf::from(format!("{}{suffix}", path.display()));
                if p.exists() {
                    std::fs::set_permissions(&p, std::fs::Permissions::from_mode(0o600))
                        .map_err(|err| format!("{}: {err}", p.display()))?;
                }
            }
        }
        let conn = Connection::open(path).map_err(e)?;
        Store::init(conn)
    }

    /// An in-memory database (unit tests).
    pub fn memory() -> DbResult<Store> {
        Store::init(Connection::open_in_memory().map_err(e)?)
    }

    fn init(conn: Connection) -> DbResult<Store> {
        conn.pragma_update(None, "journal_mode", "WAL").map_err(e)?;
        conn.pragma_update(None, "foreign_keys", "ON").map_err(e)?;
        conn.busy_timeout(std::time::Duration::from_secs(5)).map_err(e)?;
        let version: i64 = conn.pragma_query_value(None, "user_version", |r| r.get(0)).map_err(e)?;
        if version > SCHEMA_VERSION {
            return Err(format!(
                "the database was written by a newer Twinlet (schema {version}, this build knows {SCHEMA_VERSION}); install that version or newer"
            ));
        }
        conn.execute_batch(&format!(
            "BEGIN; {SCHEMA} PRAGMA user_version = {SCHEMA_VERSION}; COMMIT;"
        ))
        .map_err(e)?;
        Ok(Store { conn: Mutex::new(conn) })
    }

    fn with<T>(&self, f: impl FnOnce(&Connection) -> rusqlite::Result<T>) -> DbResult<T> {
        let c = self.conn.lock().map_err(|_| "database lock poisoned".to_string())?;
        f(&c).map_err(e)
    }

    // ---- devices ---------------------------------------------------------------------------------------

    fn device_from_row(r: &rusqlite::Row<'_>) -> rusqlite::Result<DeviceRec> {
        let transport: String = r.get("transport")?;
        let fw_name: Option<String> = r.get("fw_name")?;
        let fw_ver: Option<String> = r.get("fw_ver")?;
        let fw_build: Option<String> = r.get("fw_build")?;
        let sketch_id: Option<String> = r.get("sketch_id")?;
        let lat: Option<f64> = r.get("lat")?;
        let lon: Option<f64> = r.get("lon")?;
        let bridge: Option<String> = r.get("bridge")?;
        Ok(DeviceRec {
            id: r.get("id")?,
            name: r.get("name")?,
            kind: r.get("kind")?,
            simulated: r.get::<_, i64>("simulated")? != 0,
            uid: r.get("uid")?,
            board: r.get("board")?,
            transport: serde_json::from_str(&transport)
                .unwrap_or(Transport::Tcp(twinlet_proto::model::TransportTcp { peer: None })),
            approved: r.get::<_, i64>("approved")? != 0,
            last_seen: r.get("last_seen")?,
            firmware: fw_name.map(|name| Firmware {
                name,
                ver: fw_ver.unwrap_or_default(),
                build: fw_build,
                sketch_id: sketch_id.clone(),
            }),
            sketch_id,
            metrics: from_json(&r.get::<_, String>("metrics")?),
            commands: from_json(&r.get::<_, String>("commands")?),
            position: match (lat, lon) {
                (Some(lat), Some(lon)) => Some(Position {
                    lat,
                    lon,
                    height_m: Some(r.get::<_, Option<f64>>("height_m")?.unwrap_or(0.0)),
                    heading_deg: Some(r.get::<_, Option<f64>>("heading_deg")?.unwrap_or(0.0)),
                }),
                _ => None,
            },
            bridge: bridge.and_then(|b| serde_json::from_str(&b).ok()),
            interval_ms: r.get("interval_ms")?,
            tags: from_json(&r.get::<_, String>("tags")?),
            notes: r.get("notes")?,
            created_at: r.get("created_at")?,
        })
    }

    /// Insert a new device.
    pub fn device_insert(&self, d: &DeviceRec) -> DbResult<()> {
        self.with(|c| {
            c.execute(
                "INSERT INTO device (id, name, kind, simulated, uid, board, transport, approved, last_seen,
                   fw_name, fw_ver, fw_build, sketch_id, metrics, commands, lat, lon, height_m, heading_deg,
                   bridge, interval_ms, tags, notes, created_at)
                 VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?16,?17,?18,?19,?20,?21,?22,?23,?24)",
                params![
                    d.id,
                    d.name,
                    d.kind,
                    d.simulated as i64,
                    d.uid,
                    d.board,
                    to_json(&d.transport),
                    d.approved as i64,
                    d.last_seen,
                    d.firmware.as_ref().map(|f| f.name.clone()),
                    d.firmware.as_ref().map(|f| f.ver.clone()),
                    d.firmware.as_ref().and_then(|f| f.build.clone()),
                    d.sketch_id,
                    to_json(&d.metrics),
                    to_json(&d.commands),
                    d.position.as_ref().map(|p| p.lat),
                    d.position.as_ref().map(|p| p.lon),
                    d.position.as_ref().map(|p| p.height_m.unwrap_or(0.0)),
                    d.position.as_ref().map(|p| p.heading_deg.unwrap_or(0.0)),
                    d.bridge.as_ref().map(to_json),
                    d.interval_ms,
                    to_json(&d.tags),
                    d.notes,
                    d.created_at,
                ],
            )
            .map(|_| ())
        })
    }

    /// Rewrite every column of an existing device (never REPLACE: that would cascade-delete history).
    pub fn device_put(&self, d: &DeviceRec) -> DbResult<()> {
        self.with(|c| {
            c.execute(
                "UPDATE device SET name=?2, kind=?3, simulated=?4, uid=?5, board=?6, transport=?7, approved=?8,
                   last_seen=?9, fw_name=?10, fw_ver=?11, fw_build=?12, sketch_id=?13, metrics=?14, commands=?15,
                   lat=?16, lon=?17, height_m=?18, heading_deg=?19, bridge=?20, interval_ms=?21, tags=?22,
                   notes=?23 WHERE id=?1",
                params![
                    d.id,
                    d.name,
                    d.kind,
                    d.simulated as i64,
                    d.uid,
                    d.board,
                    to_json(&d.transport),
                    d.approved as i64,
                    d.last_seen,
                    d.firmware.as_ref().map(|f| f.name.clone()),
                    d.firmware.as_ref().map(|f| f.ver.clone()),
                    d.firmware.as_ref().and_then(|f| f.build.clone()),
                    d.sketch_id,
                    to_json(&d.metrics),
                    to_json(&d.commands),
                    d.position.as_ref().map(|p| p.lat),
                    d.position.as_ref().map(|p| p.lon),
                    d.position.as_ref().map(|p| p.height_m.unwrap_or(0.0)),
                    d.position.as_ref().map(|p| p.heading_deg.unwrap_or(0.0)),
                    d.bridge.as_ref().map(to_json),
                    d.interval_ms,
                    to_json(&d.tags),
                    d.notes,
                ],
            )
            .map(|_| ())
        })
    }

    /// Only `last_seen` (hot path: every received line).
    pub fn device_touch(&self, id: &str, ts: i64) -> DbResult<()> {
        self.with(|c| {
            c.execute("UPDATE device SET last_seen=?2 WHERE id=?1", params![id, ts])
                .map(|_| ())
        })
    }

    /// One device.
    pub fn device_get(&self, id: &str) -> DbResult<Option<DeviceRec>> {
        self.with(|c| {
            c.query_row("SELECT * FROM device WHERE id=?1", params![id], Store::device_from_row)
                .optional()
        })
    }

    /// The device that reported `uid` in a hello.
    pub fn device_by_uid(&self, uid: &str) -> DbResult<Option<DeviceRec>> {
        self.with(|c| {
            c.query_row(
                "SELECT * FROM device WHERE uid=?1",
                params![uid],
                Store::device_from_row,
            )
            .optional()
        })
    }

    /// Every device, by id.
    pub fn device_list(&self) -> DbResult<Vec<DeviceRec>> {
        self.with(|c| {
            let mut st = c.prepare("SELECT * FROM device ORDER BY id")?;
            st.query_map([], Store::device_from_row)?.collect()
        })
    }

    /// Delete a device. With `keep_history` its samples and logs stay (foreign keys are suspended for
    /// the delete), so a later device with the same id finds its history again.
    pub fn device_delete(&self, id: &str, keep_history: bool) -> DbResult<()> {
        self.with(|c| {
            if keep_history {
                c.execute_batch("PRAGMA foreign_keys = OFF;")?;
                let r = c.execute("DELETE FROM device WHERE id=?1", params![id]);
                c.execute_batch("PRAGMA foreign_keys = ON;")?;
                c.execute("DELETE FROM context_member WHERE device_id=?1", params![id])?;
                c.execute("DELETE FROM rule WHERE device_id=?1", params![id])?;
                r.map(|_| ())
            } else {
                c.execute("DELETE FROM device WHERE id=?1", params![id]).map(|_| ())
            }
        })
    }

    // ---- samples ---------------------------------------------------------------------------------------

    /// Store samples of one device at one time (same key and time replaces).
    pub fn samples_insert(&self, rows: &[RawSample]) -> DbResult<()> {
        self.with(|c| {
            let tx = c.unchecked_transaction()?;
            {
                let mut st = tx.prepare_cached(
                    "INSERT OR REPLACE INTO sample (device_id, metric, ts, num, txt) VALUES (?1,?2,?3,?4,?5)",
                )?;
                for r in rows {
                    st.execute(params![r.device_id, r.metric, r.ts, r.num, r.txt])?;
                }
            }
            tx.commit()
        })
    }

    fn raw(r: &rusqlite::Row<'_>) -> rusqlite::Result<RawSample> {
        Ok(RawSample {
            device_id: r.get(0)?,
            metric: r.get(1)?,
            ts: r.get(2)?,
            num: r.get(3)?,
            txt: r.get(4)?,
        })
    }

    /// The newest sample of every metric of a device.
    pub fn samples_latest(&self, device_id: &str) -> DbResult<Vec<RawSample>> {
        self.with(|c| {
            let mut st = c.prepare_cached(
                "SELECT s.device_id, s.metric, s.ts, s.num, s.txt FROM sample s
                 JOIN (SELECT metric, MAX(ts) AS ts FROM sample WHERE device_id=?1 GROUP BY metric) m
                   ON s.metric = m.metric AND s.ts = m.ts
                 WHERE s.device_id=?1 ORDER BY s.metric",
            )?;
            st.query_map(params![device_id], Store::raw)?.collect()
        })
    }

    /// Samples of one metric of one device in `[from, to]`, oldest first, at most `limit`
    /// (`newest = true` takes the newest `limit` instead, still returned oldest first).
    pub fn samples_range(
        &self,
        device_id: &str,
        metric: &str,
        from: i64,
        to: i64,
        limit: i64,
        newest: bool,
    ) -> DbResult<Vec<RawSample>> {
        self.with(|c| {
            let order = if newest { "DESC" } else { "ASC" };
            let mut st = c.prepare_cached(&format!(
                "SELECT device_id, metric, ts, num, txt FROM sample
                 WHERE device_id=?1 AND metric=?2 AND ts>=?3 AND ts<=?4 ORDER BY ts {order} LIMIT ?5"
            ))?;
            let mut v: Vec<RawSample> = st
                .query_map(params![device_id, metric, from, to, limit], Store::raw)?
                .collect::<rusqlite::Result<_>>()?;
            if newest {
                v.reverse();
            }
            Ok(v)
        })
    }

    /// Newest sample time of one metric of one device.
    pub fn sample_newest_ts(&self, device_id: &str, metric: &str) -> DbResult<Option<i64>> {
        self.with(|c| {
            c.query_row(
                "SELECT MAX(ts) FROM sample WHERE device_id=?1 AND metric=?2",
                params![device_id, metric],
                |r| r.get(0),
            )
        })
    }

    /// Number of stored samples (tests, doctor).
    pub fn sample_count(&self) -> DbResult<i64> {
        self.with(|c| c.query_row("SELECT COUNT(*) FROM sample", [], |r| r.get(0)))
    }

    // ---- logs ------------------------------------------------------------------------------------------

    /// Append a log entry.
    pub fn log_insert(&self, l: &LogEntry) -> DbResult<()> {
        self.with(|c| {
            c.execute(
                "INSERT INTO log (ts, device_id, source, level, msg) VALUES (?1,?2,?3,?4,?5)",
                params![l.ts, l.device_id, enum_str(&l.source), enum_str(&l.level), l.msg],
            )
            .map(|_| ())
        })
    }

    /// Log entries of a device, newest `limit + 1` (so the caller can say `truncated`), oldest first.
    pub fn log_list(
        &self,
        device_id: &str,
        since: Option<i64>,
        min_level: Option<LogLevel>,
        source: Option<LogEntrySource>,
        limit: i64,
    ) -> DbResult<Vec<LogEntry>> {
        let levels: Vec<&str> = match min_level {
            None | Some(LogLevel::Debug) => vec!["debug", "info", "warn", "error"],
            Some(LogLevel::Info) => vec!["info", "warn", "error"],
            Some(LogLevel::Warn) => vec!["warn", "error"],
            Some(LogLevel::Error) => vec!["error"],
        };
        let level_list = levels.iter().map(|l| format!("'{l}'")).collect::<Vec<_>>().join(",");
        let src = source.map(|s| enum_str(&s));
        self.with(|c| {
            let mut st = c.prepare(&format!(
                "SELECT ts, device_id, source, level, msg FROM log
                 WHERE device_id=?1 AND ts>=?2 AND level IN ({level_list}) AND (?3 IS NULL OR source=?3)
                 ORDER BY ts DESC, id DESC LIMIT ?4"
            ))?;
            let mut v: Vec<LogEntry> = st
                .query_map(params![device_id, since.unwrap_or(0), src, limit + 1], |r| {
                    Ok(LogEntry {
                        ts: r.get(0)?,
                        device_id: r.get(1)?,
                        source: str_enum(&r.get::<_, String>(2)?).unwrap_or(LogEntrySource::Device),
                        level: str_enum(&r.get::<_, String>(3)?).unwrap_or(LogLevel::Info),
                        msg: r.get(4)?,
                    })
                })?
                .collect::<rusqlite::Result<_>>()?;
            v.reverse();
            Ok(v)
        })
    }

    // ---- commands --------------------------------------------------------------------------------------

    /// Record a sent command.
    pub fn command_insert(&self, r: &CommandRec) -> DbResult<()> {
        self.with(|c| {
            c.execute(
                "INSERT OR REPLACE INTO command (id, device_id, name, args, state, sent_at, acked_at, result, err, origin)
                 VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10)",
                params![
                    r.id,
                    r.device_id,
                    r.name,
                    to_json(&r.args),
                    r.state,
                    r.sent_at,
                    r.acked_at,
                    r.result.as_ref().map(to_json),
                    r.err,
                    r.origin
                ],
            )
            .map(|_| ())
        })
    }

    /// One command record.
    pub fn command_get(&self, id: &str) -> DbResult<Option<CommandRec>> {
        self.with(|c| {
            c.query_row("SELECT * FROM command WHERE id=?1", params![id], |r| {
                let result: Option<String> = r.get("result")?;
                Ok(CommandRec {
                    id: r.get("id")?,
                    device_id: r.get("device_id")?,
                    name: r.get("name")?,
                    args: from_json(&r.get::<_, String>("args")?),
                    state: r.get("state")?,
                    sent_at: r.get("sent_at")?,
                    acked_at: r.get("acked_at")?,
                    result: result.and_then(|s| serde_json::from_str(&s).ok()),
                    err: r.get("err")?,
                    origin: r.get("origin")?,
                })
            })
            .optional()
        })
    }

    // ---- contexts --------------------------------------------------------------------------------------

    fn context_from_row(r: &rusqlite::Row<'_>) -> rusqlite::Result<Context> {
        let fp: String = r.get("footprint")?;
        let desc: String = r.get("description")?;
        Ok(Context {
            id: r.get("id")?,
            name: r.get("name")?,
            description: Some(desc),
            footprint: serde_json::from_str::<Polygon>(&fp).unwrap_or_default(),
            base_m: Some(r.get("base_m")?),
            height_m: r.get("height_m")?,
            members: Vec::new(),
            auto_include: r.get::<_, i64>("auto_include")? != 0,
            tone: Some(r.get("tone")?),
            tags: Some(from_json(&r.get::<_, String>("tags")?)),
            created_at: r.get("created_at")?,
        })
    }

    /// Insert or rewrite a context with its members.
    pub fn context_put(&self, ctx: &Context) -> DbResult<()> {
        let (w, s, e_, n) = bbox_of(&ctx.footprint);
        self.with(|c| {
            let tx = c.unchecked_transaction()?;
            let exists: bool = tx
                .query_row("SELECT 1 FROM context WHERE id=?1", params![ctx.id], |_| Ok(true))
                .optional()?
                .unwrap_or(false);
            let vals = params![
                ctx.id,
                ctx.name,
                ctx.description.clone().unwrap_or_default(),
                to_json(&ctx.footprint),
                ctx.base_m.unwrap_or(0.0),
                ctx.height_m,
                w,
                s,
                e_,
                n,
                ctx.auto_include as i64,
                ctx.tone.unwrap_or(1),
                to_json(&ctx.tags.clone().unwrap_or_default()),
                ctx.created_at,
            ];
            if exists {
                tx.execute(
                    "UPDATE context SET name=?2, description=?3, footprint=?4, base_m=?5, height_m=?6, west=?7,
                       south=?8, east=?9, north=?10, auto_include=?11, tone=?12, tags=?13, created_at=?14 WHERE id=?1",
                    vals,
                )?;
            } else {
                tx.execute(
                    "INSERT INTO context (id, name, description, footprint, base_m, height_m, west, south, east, north,
                       auto_include, tone, tags, created_at) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14)",
                    vals,
                )?;
            }
            tx.execute("DELETE FROM context_member WHERE context_id=?1", params![ctx.id])?;
            for m in &ctx.members {
                tx.execute(
                    "INSERT OR REPLACE INTO context_member (context_id, device_id, metrics) VALUES (?1,?2,?3)",
                    params![ctx.id, m.device_id, to_json(&m.metrics.clone().unwrap_or_default())],
                )?;
            }
            tx.commit()
        })
    }

    fn members(c: &Connection, id: &str) -> rusqlite::Result<Vec<ContextMember>> {
        let mut st =
            c.prepare_cached("SELECT device_id, metrics FROM context_member WHERE context_id=?1 ORDER BY device_id")?;
        st.query_map(params![id], |r| {
            let metrics: Vec<String> = from_json(&r.get::<_, String>(1)?);
            Ok(ContextMember {
                device_id: r.get(0)?,
                metrics: Some(metrics),
            })
        })?
        .collect()
    }

    /// One context with its members.
    pub fn context_get(&self, id: &str) -> DbResult<Option<Context>> {
        self.with(|c| {
            let ctx = c
                .query_row(
                    "SELECT * FROM context WHERE id=?1",
                    params![id],
                    Store::context_from_row,
                )
                .optional()?;
            match ctx {
                Some(mut ctx) => {
                    ctx.members = Store::members(c, id)?;
                    Ok(Some(ctx))
                }
                None => Ok(None),
            }
        })
    }

    /// All contexts with members.
    pub fn context_list(&self) -> DbResult<Vec<Context>> {
        self.with(|c| {
            let mut st = c.prepare("SELECT * FROM context ORDER BY id")?;
            let mut v: Vec<Context> = st
                .query_map([], Store::context_from_row)?
                .collect::<rusqlite::Result<_>>()?;
            for ctx in &mut v {
                ctx.members = Store::members(c, &ctx.id)?;
            }
            Ok(v)
        })
    }

    /// Delete a context (its members and rules go with it).
    pub fn context_delete(&self, id: &str) -> DbResult<bool> {
        self.with(|c| c.execute("DELETE FROM context WHERE id=?1", params![id]).map(|n| n > 0))
    }

    // ---- rules -----------------------------------------------------------------------------------------

    /// Insert or rewrite a rule (spec, state and since).
    pub fn rule_put(&self, rule: &Rule) -> DbResult<()> {
        use twinlet_proto::model::RuleScope;
        let (ctx, dev) = match &rule.scope {
            RuleScope::Context(c) => (Some(c.context_id.clone()), None),
            RuleScope::Device(d) => (None, Some(d.device_id.clone())),
        };
        let mut spec = rule.clone();
        spec.state = None;
        spec.since = None;
        let state = enum_str(&rule.state.unwrap_or(RuleState::Unknown));
        self.with(|c| {
            let exists: bool = c
                .query_row("SELECT 1 FROM rule WHERE id=?1", params![rule.id], |_| Ok(true))
                .optional()?
                .unwrap_or(false);
            let vals = params![
                rule.id,
                rule.name,
                rule.enabled.unwrap_or(true) as i64,
                ctx,
                dev,
                to_json(&spec),
                state,
                rule.since
            ];
            if exists {
                c.execute(
                    "UPDATE rule SET name=?2, enabled=?3, context_id=?4, device_id=?5, spec=?6, state=?7, since=?8 WHERE id=?1",
                    vals,
                )?;
            } else {
                c.execute(
                    "INSERT INTO rule (id, name, enabled, context_id, device_id, spec, state, since) VALUES (?1,?2,?3,?4,?5,?6,?7,?8)",
                    vals,
                )?;
            }
            Ok(())
        })
    }

    fn rule_from_row(r: &rusqlite::Row<'_>) -> rusqlite::Result<Rule> {
        let spec: String = r.get("spec")?;
        let mut rule: Rule = serde_json::from_str(&spec)
            .map_err(|err| rusqlite::Error::FromSqlConversionFailure(0, rusqlite::types::Type::Text, Box::new(err)))?;
        rule.state = Some(str_enum(&r.get::<_, String>("state")?).unwrap_or(RuleState::Unknown));
        rule.since = r.get("since")?;
        Ok(rule)
    }

    /// One rule.
    pub fn rule_get(&self, id: &str) -> DbResult<Option<Rule>> {
        self.with(|c| {
            c.query_row("SELECT * FROM rule WHERE id=?1", params![id], Store::rule_from_row)
                .optional()
        })
    }

    /// All rules.
    pub fn rule_list(&self) -> DbResult<Vec<Rule>> {
        self.with(|c| {
            let mut st = c.prepare("SELECT * FROM rule ORDER BY id")?;
            st.query_map([], Store::rule_from_row)?.collect()
        })
    }

    /// Update only state and since.
    pub fn rule_set_state(&self, id: &str, state: RuleState, since: Option<i64>) -> DbResult<()> {
        self.with(|c| {
            c.execute(
                "UPDATE rule SET state=?2, since=?3 WHERE id=?1",
                params![id, enum_str(&state), since],
            )
            .map(|_| ())
        })
    }

    /// Delete a rule.
    pub fn rule_delete(&self, id: &str) -> DbResult<bool> {
        self.with(|c| c.execute("DELETE FROM rule WHERE id=?1", params![id]).map(|n| n > 0))
    }

    // ---- events ----------------------------------------------------------------------------------------

    /// Append an event; returns it with its id.
    #[allow(clippy::too_many_arguments)]
    pub fn event_insert(
        &self,
        ts: i64,
        ty: EventType,
        device_id: Option<&str>,
        context_id: Option<&str>,
        rule_id: Option<&str>,
        message: &str,
        data: JsonObject,
    ) -> DbResult<Event> {
        self.with(|c| {
            c.execute(
                "INSERT INTO event (ts, type, device_id, context_id, rule_id, message, data) VALUES (?1,?2,?3,?4,?5,?6,?7)",
                params![ts, enum_str(&ty), device_id, context_id, rule_id, message, to_json(&data)],
            )?;
            Ok(Event {
                id: c.last_insert_rowid(),
                ts,
                r#type: ty,
                device_id: device_id.map(str::to_string),
                context_id: context_id.map(str::to_string),
                rule_id: rule_id.map(str::to_string),
                message: message.to_string(),
                data: Some(data),
            })
        })
    }

    /// Events, newest first, at most `limit + 1` (for `truncated`).
    pub fn event_list(
        &self,
        since: Option<i64>,
        types: &[String],
        device_id: Option<&str>,
        context_id: Option<&str>,
        limit: i64,
    ) -> DbResult<Vec<Event>> {
        let types_json = to_json(&types);
        self.with(|c| {
            let mut st = c.prepare(
                "SELECT id, ts, type, device_id, context_id, rule_id, message, data FROM event
                 WHERE ts>=?1 AND (?2 = '[]' OR type IN (SELECT value FROM json_each(?2)))
                   AND (?3 IS NULL OR device_id=?3) AND (?4 IS NULL OR context_id=?4)
                 ORDER BY ts DESC, id DESC LIMIT ?5",
            )?;
            st.query_map(
                params![since.unwrap_or(0), types_json, device_id, context_id, limit + 1],
                |r| {
                    Ok(Event {
                        id: r.get(0)?,
                        ts: r.get(1)?,
                        r#type: str_enum(&r.get::<_, String>(2)?).unwrap_or(EventType::ApprovalDecided),
                        device_id: r.get(3)?,
                        context_id: r.get(4)?,
                        rule_id: r.get(5)?,
                        message: r.get(6)?,
                        data: Some(from_json(&r.get::<_, String>(7)?)),
                    })
                },
            )?
            .collect()
        })
    }

    // ---- model instances -------------------------------------------------------------------------------

    /// Insert or rewrite a placed model.
    pub fn instance_put(&self, m: &ModelInstance) -> DbResult<()> {
        self.with(|c| {
            c.execute(
                "INSERT OR REPLACE INTO model_instance (id, model_id, lat, lon, height_m, heading_deg, scale, style)
                 VALUES (?1,?2,?3,?4,?5,?6,?7,?8)",
                params![
                    m.id,
                    m.model_id,
                    m.position.lat,
                    m.position.lon,
                    m.position.height_m.unwrap_or(0.0),
                    m.position.heading_deg.unwrap_or(0.0),
                    m.scale.unwrap_or(1.0),
                    enum_str(&m.style.unwrap_or(ModelInstanceStyle::Theme))
                ],
            )
            .map(|_| ())
        })
    }

    /// All placed models.
    pub fn instance_list(&self) -> DbResult<Vec<ModelInstance>> {
        self.with(|c| {
            let mut st = c.prepare(
                "SELECT id, model_id, lat, lon, height_m, heading_deg, scale, style FROM model_instance ORDER BY id",
            )?;
            st.query_map([], |r| {
                Ok(ModelInstance {
                    id: r.get(0)?,
                    model_id: r.get(1)?,
                    position: Position {
                        lat: r.get(2)?,
                        lon: r.get(3)?,
                        height_m: Some(r.get(4)?),
                        heading_deg: Some(r.get(5)?),
                    },
                    scale: Some(r.get(6)?),
                    style: str_enum(&r.get::<_, String>(7)?),
                })
            })?
            .collect()
        })
    }

    /// Delete one placed model.
    pub fn instance_delete(&self, id: &str) -> DbResult<bool> {
        self.with(|c| {
            c.execute("DELETE FROM model_instance WHERE id=?1", params![id])
                .map(|n| n > 0)
        })
    }

    /// Delete every placement of a model.
    pub fn instance_delete_model(&self, model_id: &str) -> DbResult<usize> {
        self.with(|c| c.execute("DELETE FROM model_instance WHERE model_id=?1", params![model_id]))
    }

    // ---- kv --------------------------------------------------------------------------------------------

    /// Read a bookkeeping value.
    pub fn kv_get(&self, k: &str) -> DbResult<Option<String>> {
        self.with(|c| {
            c.query_row("SELECT v FROM kv WHERE k=?1", params![k], |r| r.get(0))
                .optional()
        })
    }

    /// Write a bookkeeping value.
    pub fn kv_set(&self, k: &str, v: &str) -> DbResult<()> {
        self.with(|c| {
            c.execute("INSERT OR REPLACE INTO kv (k, v) VALUES (?1, ?2)", params![k, v])
                .map(|_| ())
        })
    }

    // ---- retention -------------------------------------------------------------------------------------

    /// Retention and thinning (`04-data-model.md` § Retention and size): delete samples, logs and
    /// events older than `retention_cut`; reduce samples older than `thin_cut` to the last one per
    /// metric per minute. Returns (pruned, thinned) sample counts.
    pub fn maintain(&self, retention_cut: i64, thin_cut: i64) -> DbResult<(usize, usize)> {
        self.with(|c| {
            let tx = c.unchecked_transaction()?;
            let pruned = tx.execute("DELETE FROM sample WHERE ts < ?1", params![retention_cut])?;
            tx.execute("DELETE FROM log WHERE ts < ?1", params![retention_cut])?;
            tx.execute("DELETE FROM event WHERE ts < ?1", params![retention_cut])?;
            let thinned = tx.execute(
                "DELETE FROM sample WHERE ts < ?1 AND EXISTS (
                   SELECT 1 FROM sample s2 WHERE s2.device_id = sample.device_id AND s2.metric = sample.metric
                     AND s2.ts / 60000 = sample.ts / 60000 AND s2.ts > sample.ts)",
                params![thin_cut],
            )?;
            tx.commit()?;
            Ok((pruned, thinned))
        })
    }

    /// Size of the database file in bytes (page count x page size).
    pub fn size_bytes(&self) -> DbResult<i64> {
        self.with(|c| {
            let pages: i64 = c.pragma_query_value(None, "page_count", |r| r.get(0))?;
            let size: i64 = c.pragma_query_value(None, "page_size", |r| r.get(0))?;
            Ok(pages * size)
        })
    }

    /// Delete the oldest `fraction` of samples (the hard stop of `storage.max_db_mb`).
    pub fn prune_oldest(&self, fraction: f64) -> DbResult<usize> {
        self.with(|c| {
            let n: i64 = c.query_row("SELECT COUNT(*) FROM sample", [], |r| r.get(0))?;
            let k = ((n as f64) * fraction).ceil() as i64;
            if k == 0 {
                return Ok(0);
            }
            let cut: Option<i64> = c
                .query_row(
                    "SELECT ts FROM sample ORDER BY ts LIMIT 1 OFFSET ?1",
                    params![k - 1],
                    |r| r.get(0),
                )
                .optional()?;
            match cut {
                Some(cut) => c.execute("DELETE FROM sample WHERE ts <= ?1", params![cut]),
                None => Ok(0),
            }
        })
    }

    /// Delete everything the user made (workspace import with mode `replace`).
    pub fn clear_user_data(&self) -> DbResult<()> {
        self.with(|c| {
            c.execute_batch("DELETE FROM rule; DELETE FROM context_member; DELETE FROM context; DELETE FROM device;")
        })
    }
}

/// [west, south, east, north] of a polygon's ring.
pub fn bbox_of(p: &Polygon) -> (f64, f64, f64, f64) {
    let mut w = f64::INFINITY;
    let mut s = f64::INFINITY;
    let mut e_ = f64::NEG_INFINITY;
    let mut n = f64::NEG_INFINITY;
    for ring in &p.coordinates {
        for pt in ring {
            w = w.min(pt.0);
            e_ = e_.max(pt.0);
            s = s.min(pt.1);
            n = n.max(pt.1);
        }
    }
    if !w.is_finite() {
        return (0.0, 0.0, 0.0, 0.0);
    }
    (w, s, e_, n)
}

#[cfg(test)]
mod tests {
    use super::*;
    use twinlet_proto::model::TransportTcp;

    #[test]
    fn database_file_is_owner_only() {
        use std::os::unix::fs::PermissionsExt;
        let t = tempfile::tempdir().unwrap();
        let mode = |p: &Path| std::fs::metadata(p).unwrap().permissions().mode() & 0o777;
        let fresh = t.path().join("fresh.db");
        drop(Store::open(&fresh).unwrap());
        assert_eq!(mode(&fresh), 0o600);
        // A file an older version left readable by others is tightened on open.
        let old = t.path().join("old.db");
        std::fs::write(&old, b"").unwrap();
        std::fs::set_permissions(&old, std::fs::Permissions::from_mode(0o644)).unwrap();
        drop(Store::open(&old).unwrap());
        assert_eq!(mode(&old), 0o600);
    }

    fn dev(id: &str) -> DeviceRec {
        DeviceRec {
            id: id.into(),
            name: id.into(),
            kind: "other".into(),
            simulated: false,
            uid: None,
            board: None,
            transport: Transport::Tcp(TransportTcp { peer: None }),
            approved: true,
            last_seen: None,
            firmware: None,
            sketch_id: None,
            metrics: vec![],
            commands: vec![],
            position: None,
            bridge: None,
            interval_ms: 5000,
            tags: vec![],
            notes: String::new(),
            created_at: 1,
        }
    }

    #[test]
    fn thinning_keeps_last_per_minute_and_retention_prunes() {
        let s = Store::memory().unwrap();
        s.device_insert(&dev("a")).unwrap();
        let minute = 60_000;
        // Three samples in minute 10, two in minute 11, one very old one.
        let rows: Vec<RawSample> = [
            10 * minute + 1,
            10 * minute + 20_000,
            10 * minute + 59_000,
            11 * minute + 5,
            11 * minute + 6,
            1,
        ]
        .iter()
        .map(|&ts| RawSample {
            device_id: "a".into(),
            metric: "t".into(),
            ts,
            num: Some(ts as f64),
            txt: None,
        })
        .collect();
        s.samples_insert(&rows).unwrap();
        let (pruned, thinned) = s.maintain(2, 12 * minute).unwrap();
        assert_eq!(pruned, 1);
        assert_eq!(thinned, 3);
        let left: Vec<i64> = s
            .samples_range("a", "t", 0, i64::MAX, 100, false)
            .unwrap()
            .iter()
            .map(|r| r.ts)
            .collect();
        assert_eq!(left, vec![10 * minute + 59_000, 11 * minute + 6]);
    }

    #[test]
    fn device_round_trip_and_history() {
        let s = Store::memory().unwrap();
        let mut d = dev("b");
        d.position = Some(Position {
            lat: 1.0,
            lon: 2.0,
            height_m: Some(3.0),
            heading_deg: None,
        });
        s.device_insert(&d).unwrap();
        let got = s.device_get("b").unwrap().unwrap();
        assert_eq!(got.position.unwrap().height_m, Some(3.0));
        s.samples_insert(&[RawSample {
            device_id: "b".into(),
            metric: "x".into(),
            ts: 5,
            num: Some(1.0),
            txt: None,
        }])
        .unwrap();
        s.device_delete("b", true).unwrap();
        assert_eq!(s.sample_count().unwrap(), 1);
    }
}
