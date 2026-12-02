// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT

//! The optional Newcastle city demo: every environmental sensor the Newcastle Urban Observatory operates itself in
//! the Newcastle area that reported on the recorded day, replayed as simulated devices.
//!
//! Three steps, each usable on its own (`twinlet geo city …` for maintainers, the daemon's
//! `workspace.import {"path": "demo-city"}` for everyone):
//!
//! 1. [`fetch`]: download the sensor list and the recorded day from the Observatory's public API, politely: one
//!    request at a time with a pause between them, an identifying `User-Agent`, back-off when the server is busy,
//!    every raw answer kept on disk so a rerun (after a cancel or a failure) only asks for what is missing.
//! 2. [`build_pack`]: raw answers → a compact *city pack* ([`Pack`], one JSON file): the chosen sensors with their
//!    position, kind, neighbourhood and one value per 15-minute step for each metric.
//! 3. [`workspace`]: pack → a Twinlet workspace folder (devices, simulators replaying `replay/<id>.csv`, contexts by
//!    neighbourhood, rules), which `workspace.import` loads like the bundled demo.
//!
//! Selection (documented with counts in `demo/city/README.md`): only brokers the Observatory runs itself and
//! that measure the environment ([`BROKERS`]); no people counting, traffic, car parks, CCTV, council feeds or
//! third-party networks (Weather Underground, Environment Agency, DEFRA AURN, BGS). A sensor is kept when at least
//! one metric has readings in [`MIN_STEPS`] of the day's 96 steps and changes during the day (a channel stuck at one
//! value is left out); sensors that were silent are not shown.
//!
//! Data: Urban Observatory, Newcastle University, CC BY 4.0 (<https://newcastle.urbanobservatory.ac.uk/legal>).

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::time::Duration;

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use twinlet_proto::{ApiError, CancellationToken, ErrorCode};

use crate::config::REPO_URL;
use crate::layers::Bounds;
use crate::net::form_encode;

/// The Observatory's public API (no key).
pub const API_DEFAULT: &str = "https://api.v2.urbanobservatory.ac.uk";
/// Development and test override of [`API_DEFAULT`] (a local fake server in tests; never set in normal use).
pub const ENV_API: &str = "TWINLET_OBSERVATORY_API";
/// The name that selects this demo in `workspace.import`.
pub const ALIAS: &str = "demo-city";
/// Version of the pack format and of the workspace derived from it; a change rebuilds the prepared folder.
pub const PACK_FORMAT: u32 = 1;
/// The Newcastle area: Newcastle upon Tyne, Gateshead and the edges of North Tyneside (west, south, east, north).
pub const BBOX: Bounds = [-1.80, 54.90, -1.45, 55.05];
/// The recorded day (UTC), the same day as the bundled offline demo.
pub const DAY: &str = "2026-11-30";
/// Resampling step, as in the bundled demo.
pub const STEP_MIN: u32 = 15;
/// Steps in the recorded day.
pub const STEPS: usize = 96;
/// The day is downloaded in slices of this many hours (eight requests), so no single answer is huge.
pub const SLICE_H: u32 = 3;
/// A metric is kept when it has readings in at least this many of the 96 steps (two hours of the day).
pub const MIN_STEPS: usize = 8;
/// Telemetry interval of every replayed device: one recorded 15-minute step per tick, one day in 4 min 48 s.
pub const INTERVAL_MS: u64 = 3000;
/// Pause between two requests to the Observatory.
pub const PAUSE: Duration = Duration::from_secs(2);
/// Shown on every device and context (change request CR3).
pub const CHIP: &str = "Demo: recorded public data, replayed. Not live.";
/// The credit line (CC BY 4.0 attribution).
pub const CREDIT: &str = "Sensor data: Urban Observatory, Newcastle University, CC BY 4.0, recorded 30 Nov 2026.";
/// CC BY forbids implying endorsement.
pub const NO_AFFILIATION: &str =
    "Twinlet is not affiliated with or endorsed by Newcastle University or the Urban Observatory.";

/// Brokers kept: run by the Observatory itself and measuring the environment. Name → device type label.
pub const BROKERS: &[(&str, &str)] = &[
    ("aq_mesh_api", "Air monitor"),
    ("Emote Air Quality Sensor", "Air sensor"),
    ("LORA", "LoRa air sensor"),
    ("Building External Sensor", "Outdoor air sensor"),
    ("Water SONS", "Water sensor"),
    ("EML_RAIN", "Rain gauge"),
    ("School Weather station", "School weather station"),
    ("Weather Station", "Weather station"),
    ("EML 3d wind sensor", "Wind sensor"),
    ("Bee Hives", "Bee hive"),
];

/// Brokers left out, with the reason (shown by `twinlet geo city list` and in `demo/city/README.md`).
pub const BROKERS_OUT: &[(&str, &str)] = &[
    ("People Counting API", "people counting"),
    ("NE Travel Data API", "traffic (number plates, journey times)"),
    ("Car Park", "car parks"),
    ("Newcastle Council RSS feed", "council feed, not a sensor"),
    ("Wunderground API", "third-party weather network"),
    ("Environment Agency Data API", "third party (Environment Agency)"),
    ("AURN Sensor", "third party (DEFRA AURN network)"),
    ("BGS API", "third party (British Geological Survey)"),
    ("Internal Building Sensors", "indoor sensors in occupied buildings"),
    ("Citizen Science Kits", "privately hosted kits, often at homes"),
    ("Foobot API", "indoor air in occupied rooms"),
    ("Key Building Strain Guages", "structural strain, not environment"),
    ("Nortech Power Sensor", "electrical power, not environment"),
    ("Carbon Capture", "unclear variables"),
    ("elm_sensors", "unclear variables"),
    ("Hawkeye", "unclear purpose"),
    ("Weather XML", "unclear operator"),
];

/// Observatory variable → (metric key, unit, plausible range). Readings outside the range are dropped.
pub const VARIABLES: &[(&str, &str, &str, f64, f64)] = &[
    ("NO2", "no2", "ug/m3", 0.0, 1000.0),
    ("PM2.5", "pm25", "ug/m3", 0.0, 1000.0),
    ("PM10", "pm10", "ug/m3", 0.0, 1000.0),
    ("O3", "o3", "ppb", 0.0, 500.0),
    ("Temperature", "temp", "C", -40.0, 60.0),
    ("Humidity", "hum", "%", 0.0, 100.0),
    ("Sound", "sound", "dB", 0.0, 140.0),
    ("Rain", "rain", "mm", 0.0, 200.0),
    ("Rainfall", "rain", "mm", 0.0, 200.0),
    ("Wind Speed", "wind", "m/s", 0.0, 80.0),
    ("Water Level", "level", "m", -20.0, 50.0),
    ("River Level", "level", "m", -20.0, 50.0),
    ("Brood", "brood", "C", -20.0, 60.0),
    ("Weight", "weight", "kg", 0.0, 500.0),
];

/// Order of metrics on a device (air first, then weather, water, bees).
const METRIC_ORDER: &[&str] = &[
    "no2", "pm25", "pm10", "o3", "temp", "hum", "sound", "rain", "wind", "level", "brood", "weight",
];

/// Neighbourhoods a sensor is grouped by (first match wins), as (id, name, [west, south, east, north], tone).
/// Boxes follow the usual extents of these places; positions decide, never the sensor's name.
pub const AREAS: &[(&str, &str, Bounds, u8)] = &[
    ("city-centre", "City centre", [-1.6265, 54.9690, -1.6040, 54.9775], 1),
    ("quayside", "Quayside", [-1.6150, 54.9668, -1.5900, 54.9690], 3),
    (
        "haymarket-university",
        "Haymarket and University",
        [-1.6265, 54.9775, -1.6040, 54.9840],
        2,
    ),
    (
        "gateshead-quays",
        "Gateshead Quays",
        [-1.6150, 54.9600, -1.5850, 54.9668],
        3,
    ),
    ("ouseburn", "Ouseburn", [-1.5900, 54.9668, -1.5700, 54.9790], 4),
    ("jesmond", "Jesmond", [-1.6150, 54.9840, -1.5850, 54.9990], 5),
    (
        "heaton-byker",
        "Heaton and Byker",
        [-1.5850, 54.9700, -1.5400, 54.9950],
        6,
    ),
    (
        "benton-coast-road",
        "Benton and the Coast Road",
        [-1.5850, 54.9950, -1.5300, 55.0200],
        2,
    ),
    (
        "arthurs-hill-fenham",
        "Arthur's Hill and Fenham",
        [-1.6700, 54.9690, -1.6265, 54.9900],
        4,
    ),
    (
        "elswick-benwell",
        "Elswick and Benwell",
        [-1.6700, 54.9550, -1.6150, 54.9690],
        2,
    ),
    ("gosforth", "Gosforth", [-1.6400, 54.9990, -1.5850, 55.0300], 5),
    (
        "kenton-fawdon",
        "Kenton and Fawdon",
        [-1.6900, 54.9900, -1.6400, 55.0300],
        1,
    ),
    ("gateshead", "Gateshead", [-1.6400, 54.9300, -1.5600, 54.9600], 6),
    (
        "south-gateshead",
        "South Gateshead",
        [-1.6600, 54.9000, -1.5300, 54.9300],
        4,
    ),
    (
        "walker-wallsend",
        "Walker and Wallsend",
        [-1.5400, 54.9600, -1.4500, 55.0300],
        3,
    ),
    (
        "west-newcastle",
        "West Newcastle and the Tyne valley",
        [-1.8000, 54.9300, -1.6700, 55.0500],
        2,
    ),
    (
        "north-newcastle",
        "North Newcastle",
        [-1.6900, 55.0300, -1.4500, 55.0500],
        4,
    ),
];
/// Fallback neighbourhood for a sensor outside every box above.
pub const AREA_OTHER: (&str, &str, u8) = ("wider-tyneside", "Wider Tyneside", 1);

/// NO2 alert: the average over the last 15 s of replay (five recorded steps, 75 minutes) above 40 µg/m³.
pub const NO2_LIMIT: f64 = 40.0;
/// PM2.5 alert: the same window, above 25 µg/m³.
pub const PM25_LIMIT: f64 = 25.0;
const RULE_WINDOW_S: i64 = 15;
const RULE_HOLD_S: i64 = 9;

/// Building tiles for the dense cores, each under the 4 km² per-download limit of `map.fetch_area` (west, south,
/// east, north). The studio and `twinlet demo city` fetch them after the import; everything else is sensors over a
/// plain ground. Kept equal to `studio/lib/city.js` by `studio/test/city.test.js`.
pub const CORE_TILES: &[(&str, &str, Bounds)] = &[
    (
        "city-core-centre",
        "Newcastle city centre",
        [-1.6280, 54.9650, -1.6000, 54.9820],
    ),
    (
        "city-core-quayside",
        "Quayside, Ouseburn and Gateshead Quays",
        [-1.6000, 54.9600, -1.5720, 54.9760],
    ),
    (
        "city-core-jesmond",
        "Jesmond and Sandyford",
        [-1.6150, 54.9820, -1.5870, 54.9960],
    ),
];

/// Device ids the bundled offline demo already uses for the same sensors, so loading both never shows a sensor
/// twice (the city import skips ids that exist).
pub const DEMO_IDS: &[(&str, &str)] = &[
    ("PER_AIRMON_MONITOR1135100", "uo-queen-victoria-rd"),
    ("PER_AIRMON_MESH1968150", "uo-bigg-market"),
    ("PER_AIRMON_MONITOR1157100", "uo-st-james-blvd"),
    ("PER_AIRMON_MONITOR1056100", "uo-gateshead-hwy"),
];

/// The `User-Agent` for the Observatory.
pub fn user_agent(version: &str) -> String {
    format!("twinlet/{version} (open-source Omarchy plugin; city demo; {REPO_URL})")
}

/// The API base in force: [`ENV_API`] when set (tests), else [`API_DEFAULT`].
pub fn api_base() -> String {
    std::env::var(ENV_API)
        .ok()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| API_DEFAULT.to_string())
        .trim_end_matches('/')
        .to_string()
}

fn bbox_query() -> String {
    format!(
        "bbox_p1_x={:.2}&bbox_p1_y={:.2}&bbox_p2_x={:.2}&bbox_p2_y={:.2}",
        BBOX[0], BBOX[1], BBOX[2], BBOX[3]
    )
}

/// Path and query of the sensor list request.
pub fn sensors_path() -> String {
    format!("/sensors/json?limit=5000&{}", bbox_query())
}

/// Path and query of data slice `i` (0..8): readings of [`VARIABLES`] from `DAY` + 3·i h to + 3·(i+1) h.
pub fn slice_path(i: u32) -> String {
    let (start, end) = slice_bounds(i);
    let mut vars: Vec<&str> = VARIABLES.iter().map(|v| v.0).collect();
    vars.dedup();
    let vq: Vec<String> = vars.iter().map(|v| format!("variables={}", form_encode(v))).collect();
    format!(
        "/sensors/data/json?start={start}&end={end}&limit=-1&{}&{}",
        bbox_query(),
        vq.join("&")
    )
}

fn slice_bounds(i: u32) -> (String, String) {
    let h0 = i * SLICE_H;
    let h1 = h0 + SLICE_H;
    let start = format!("{DAY}T{h0:02}:00:00");
    let end = if h1 >= 24 {
        format!("{}T00:00:00", next_day(DAY))
    } else {
        format!("{DAY}T{h1:02}:00:00")
    };
    (start, end)
}

/// Number of data requests.
pub fn slices() -> u32 {
    24 / SLICE_H
}

fn next_day(day: &str) -> String {
    let (y, m, d) = parse_date(day).expect("DAY is a valid date");
    let dim = match m {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        4 | 6 | 9 | 11 => 30,
        _ if (y % 4 == 0 && y % 100 != 0) || y % 400 == 0 => 29,
        _ => 28,
    };
    let (y, m, d) = if d < dim {
        (y, m, d + 1)
    } else if m < 12 {
        (y, m + 1, 1)
    } else {
        (y + 1, 1, 1)
    };
    format!("{y:04}-{m:02}-{d:02}")
}

fn parse_date(s: &str) -> Option<(i32, u32, u32)> {
    let mut it = s.split('-');
    let y = it.next()?.parse().ok()?;
    let m = it.next()?.parse().ok()?;
    let d = it.next()?.parse().ok()?;
    Some((y, m, d))
}

/// Unix milliseconds of a UTC date at midnight (days-from-civil).
fn day_ms(day: &str) -> i64 {
    let (y, m, d) = parse_date(day).expect("valid date");
    let y = if m <= 2 { y - 1 } else { y } as i64;
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = y - era * 400;
    let mp = (m as i64 + 9) % 12;
    let doy = (153 * mp + 2) / 5 + d as i64 - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    (era * 146097 + doe - 719468) * 86_400_000
}

/// Step index (0..96) of an Observatory timestamp (`2026-11-30T12:00:11`, UTC, with or without a zone suffix or
/// fractional seconds) on the recorded day; `None` for other days.
pub fn step_of(ts: &str) -> Option<usize> {
    let ts = ts.trim();
    if ts.len() < 16 || &ts[..10] != DAY {
        return None;
    }
    let sep = ts.as_bytes()[10];
    if sep != b'T' && sep != b' ' {
        return None;
    }
    let h: usize = ts[11..13].parse().ok()?;
    let m: usize = ts[14..16].parse().ok()?;
    if h > 23 || m > 59 {
        return None;
    }
    Some((h * 60 + m) / STEP_MIN as usize)
}

// ---- fetching ----------------------------------------------------------------------------------------------

/// What [`fetch`] reports while it works.
#[derive(Debug, Clone)]
pub struct FetchStep {
    /// Requests finished (from the disk copy or the network).
    pub done: u32,
    /// Requests in all (the sensor list plus the data slices).
    pub total: u32,
    /// One plain sentence.
    pub line: String,
}

fn upstream_failed(detail: impl Into<String>) -> ApiError {
    ApiError::new(ErrorCode::UpstreamFailed).with("detail", format!("Urban Observatory API: {}", detail.into()))
}

fn cancelled() -> ApiError {
    ApiError::internal("the city download was cancelled")
}

/// Whether an error is the cancellation from [`fetch`].
pub fn is_cancelled(e: &ApiError) -> bool {
    e.code == ErrorCode::Internal && e.to_string().contains("was cancelled")
}

async fn pause(d: Duration, cancel: &CancellationToken) -> Result<(), ApiError> {
    tokio::select! {
        _ = tokio::time::sleep(d) => Ok(()),
        _ = cancel.cancelled() => Err(cancelled()),
    }
}

/// Options for [`fetch`].
#[derive(Debug, Clone)]
pub struct FetchOptions {
    /// API base without a trailing slash.
    pub api: String,
    /// `User-Agent`.
    pub user_agent: String,
    /// Pause between requests.
    pub pause: Duration,
    /// First back-off after a busy answer (doubles, at most three retries).
    pub backoff: Duration,
    /// Per-request timeout.
    pub timeout: Duration,
    /// Largest answer accepted.
    pub max_bytes: usize,
}

impl FetchOptions {
    /// Polite defaults for runtime version `version`.
    pub fn new(version: &str) -> FetchOptions {
        FetchOptions {
            api: api_base(),
            user_agent: user_agent(version),
            pause: PAUSE,
            backoff: Duration::from_secs(5),
            timeout: Duration::from_secs(120),
            max_bytes: 96 * 1024 * 1024,
        }
    }
}

/// File names of the raw answers in a raw directory, in request order.
pub fn raw_files() -> Vec<(String, String)> {
    let mut v = vec![("sensors.json".to_string(), sensors_path())];
    for i in 0..slices() {
        v.push((format!("data-{:02}.json", i * SLICE_H), slice_path(i)));
    }
    v
}

/// Whether every raw answer is on disk.
pub fn raw_complete(raw: &Path) -> bool {
    raw_files().iter().all(|(f, _)| raw.join(f).is_file())
}

/// Download what is missing from `raw` (sensor list, then the data slices), one request at a time with
/// [`FetchOptions::pause`] between them. Each answer is checked to be JSON and written atomically, so a cancel or a
/// failure leaves only whole files and the next run continues where this one stopped. `report` hears every step.
pub async fn fetch(
    opts: &FetchOptions,
    raw: &Path,
    cancel: &CancellationToken,
    mut report: impl FnMut(FetchStep) + Send,
) -> Result<(), ApiError> {
    std::fs::create_dir_all(raw).map_err(|e| ApiError::internal(format!("{}: {e}", raw.display())))?;
    let client = reqwest::Client::builder()
        .user_agent(opts.user_agent.clone())
        .timeout(opts.timeout)
        .connect_timeout(Duration::from_secs(15))
        .build()
        .map_err(|e| ApiError::internal(format!("HTTP client: {e}")))?;
    let files = raw_files();
    let total = files.len() as u32;
    let mut asked = false;
    for (n, (file, path)) in files.iter().enumerate() {
        let dest = raw.join(file);
        let what = if n == 0 {
            "the sensor list".to_string()
        } else {
            let (s, e) = slice_bounds(n as u32 - 1);
            format!(
                "readings {}–{} UTC",
                &s[11..16],
                if e.ends_with("T00:00:00") { "24:00" } else { &e[11..16] }
            )
        };
        if dest.is_file() {
            report(FetchStep {
                done: n as u32 + 1,
                total,
                line: format!("Using the saved copy of {what}."),
            });
            continue;
        }
        if cancel.is_cancelled() {
            return Err(cancelled());
        }
        if asked {
            pause(opts.pause, cancel).await?;
        }
        asked = true;
        report(FetchStep {
            done: n as u32,
            total,
            line: format!("Asking the Urban Observatory for {what}."),
        });
        let url = format!("{}{}", opts.api, path);
        let body = get_politely(&client, opts, &url, cancel, &mut |l| {
            report(FetchStep {
                done: n as u32,
                total,
                line: l,
            })
        })
        .await?;
        if serde_json::from_slice::<Value>(&body).is_err() {
            return Err(upstream_failed(format!("the answer for {what} is not JSON")));
        }
        let tmp = dest.with_extension("part");
        std::fs::write(&tmp, &body)
            .and_then(|_| std::fs::rename(&tmp, &dest))
            .map_err(|e| ApiError::internal(format!("{}: {e}", dest.display())))?;
        report(FetchStep {
            done: n as u32 + 1,
            total,
            line: format!("Got {what} ({:.1} MB).", body.len() as f64 / 1_048_576.0),
        });
    }
    let stamp = raw.join("retrieved_at.txt");
    if asked || !stamp.exists() {
        let mut t = std::fs::read_to_string(&stamp).unwrap_or_default();
        t.push_str(&utc_now());
        t.push('\n');
        let _ = std::fs::write(&stamp, t);
    }
    Ok(())
}

async fn get_politely(
    client: &reqwest::Client,
    opts: &FetchOptions,
    url: &str,
    cancel: &CancellationToken,
    say: &mut (dyn FnMut(String) + Send),
) -> Result<Vec<u8>, ApiError> {
    let mut delay = opts.backoff;
    for attempt in 0..=3u32 {
        let sent = tokio::select! {
            r = client.get(url).send() => r,
            _ = cancel.cancelled() => return Err(cancelled()),
        };
        let mut resp = match sent {
            Ok(r) => r,
            Err(e) if attempt < 3 && (e.is_timeout() || e.is_connect()) => {
                say(format!(
                    "The Urban Observatory did not answer ({e}); trying again in {} s.",
                    delay.as_secs()
                ));
                pause(delay, cancel).await?;
                delay *= 2;
                continue;
            }
            Err(e) => return Err(upstream_failed(format!("could not reach {}: {e}", host_of(url)))),
        };
        let status = resp.status().as_u16();
        if status == 200 {
            let mut body = Vec::new();
            loop {
                let chunk = tokio::select! {
                    c = resp.chunk() => c,
                    _ = cancel.cancelled() => return Err(cancelled()),
                };
                match chunk {
                    Ok(Some(c)) => {
                        body.extend_from_slice(&c);
                        if body.len() > opts.max_bytes {
                            return Err(ApiError::new(ErrorCode::LimitExceeded).with(
                                "detail",
                                format!("the Urban Observatory sent more than {} MB", opts.max_bytes / 1_048_576),
                            ));
                        }
                    }
                    Ok(None) => return Ok(body),
                    Err(e) => return Err(upstream_failed(format!("the download broke off: {e}"))),
                }
            }
        }
        if matches!(status, 429 | 502 | 503 | 504) && attempt < 3 {
            let retry_after = resp
                .headers()
                .get("retry-after")
                .and_then(|v| v.to_str().ok())
                .and_then(|s| s.trim().parse::<u64>().ok())
                .map(Duration::from_secs);
            let wait = retry_after.unwrap_or(delay).max(delay).min(Duration::from_secs(90));
            say(format!(
                "The Urban Observatory is busy (HTTP {status}); waiting {} s before asking again.",
                wait.as_secs()
            ));
            pause(wait, cancel).await?;
            delay *= 2;
            continue;
        }
        if matches!(status, 429 | 502 | 503 | 504) {
            return Err(ApiError::new(ErrorCode::UpstreamBusy).with("retry_after_s", 60).with(
                "detail",
                format!("Urban Observatory API: still busy after 4 tries (HTTP {status})"),
            ));
        }
        return Err(upstream_failed(format!(
            "HTTP {status} for {}",
            url.split('?').next().unwrap_or(url)
        )));
    }
    unreachable!("the loop returns")
}

fn host_of(url: &str) -> &str {
    url.split("://").nth(1).and_then(|r| r.split('/').next()).unwrap_or(url)
}

fn utc_now() -> String {
    let ms = crate::store::now_ms();
    utc_string(ms)
}

/// `YYYY-MM-DDTHH:MM:SSZ` of Unix milliseconds.
pub fn utc_string(ms: i64) -> String {
    let secs = ms.div_euclid(1000);
    let days = secs.div_euclid(86_400);
    let rem = secs.rem_euclid(86_400);
    // civil-from-days
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = if m <= 2 { y + 1 } else { y };
    format!(
        "{y:04}-{m:02}-{d:02}T{:02}:{:02}:{:02}Z",
        rem / 3600,
        rem % 3600 / 60,
        rem % 60
    )
}

// ---- the city pack -----------------------------------------------------------------------------------------

/// The compact city pack: everything the workspace is built from, in one JSON file.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct Pack {
    /// Format version ([`PACK_FORMAT`]).
    pub twinlet_city_pack: u32,
    pub title: String,
    pub publisher: String,
    pub licence: String,
    pub licence_url: String,
    pub terms_url: String,
    pub api: String,
    pub credit: String,
    /// Start and end of the recorded day, UTC.
    pub recorded_utc: [String; 2],
    pub step_min: u32,
    /// When the raw answers were downloaded (first line of `retrieved_at.txt`).
    pub retrieved_utc: Option<String>,
    /// How values were made from readings.
    pub resampling: String,
    /// Requests the pack was built from (path and query, relative to `api`).
    pub sources: Vec<String>,
    /// Per broker: sensors listed in the area, sensors with readings that day, sensors kept.
    pub brokers: BTreeMap<String, BrokerCount>,
    pub sensors: Vec<PackSensor>,
}

/// Counts for one broker.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
pub struct BrokerCount {
    pub listed: usize,
    pub reporting: usize,
    pub kept: usize,
    /// `in` or the reason it is left out.
    pub decision: String,
}

/// One kept sensor.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct PackSensor {
    /// Device id (`uo-…`).
    pub id: String,
    /// Display name (type and neighbourhood).
    pub name: String,
    /// Observatory sensor name.
    pub sensor: String,
    pub broker: String,
    /// `air`, `weather`, `water`, `noise` or `bees`.
    pub kind: String,
    /// Neighbourhood id (one of [`AREAS`] or [`AREA_OTHER`]).
    pub area: String,
    pub lat: f64,
    pub lon: f64,
    pub height_m: f64,
    pub metrics: Vec<PackMetric>,
}

/// One metric of a kept sensor: one value per step.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct PackMetric {
    pub key: String,
    /// Observatory variable.
    pub variable: String,
    pub unit: String,
    /// Unflagged, plausible readings used.
    pub readings: usize,
    /// Steps without a reading, filled from the neighbouring step.
    pub filled: usize,
    pub values: Vec<f64>,
}

#[derive(Debug, Clone)]
struct SensorInfo {
    broker: String,
    lat: f64,
    lon: f64,
    height_m: f64,
}

fn sensor_info(v: &Value) -> Option<(String, SensorInfo)> {
    let name = v.get("Sensor_Name")?.as_str()?.to_string();
    let lat = v.get("Sensor_Centroid_Latitude")?.as_f64()?;
    let lon = v.get("Sensor_Centroid_Longitude")?.as_f64()?;
    if !(-90.0..=90.0).contains(&lat) || !(-180.0..=180.0).contains(&lon) {
        return None;
    }
    Some((
        name,
        SensorInfo {
            broker: v.get("Broker_Name").and_then(Value::as_str).unwrap_or("").to_string(),
            lat,
            lon,
            height_m: v
                .get("Sensor_Height_Above_Ground")
                .and_then(Value::as_f64)
                .filter(|h| h.is_finite() && (-5.0..=300.0).contains(h))
                .unwrap_or(2.0),
        },
    ))
}

fn read_json(path: &Path) -> Result<Value, ApiError> {
    let bytes = std::fs::read(path).map_err(|e| ApiError::internal(format!("{}: {e}", path.display())))?;
    serde_json::from_slice(&bytes).map_err(|e| upstream_failed(format!("{} is not JSON: {e}", path.display())))
}

fn broker_label(broker: &str) -> Option<&'static str> {
    BROKERS.iter().find(|(b, _)| *b == broker).map(|(_, l)| *l)
}

/// Neighbourhood of a position: (id, name, tone).
pub fn area_of(lon: f64, lat: f64) -> (&'static str, &'static str, u8) {
    for (id, name, b, tone) in AREAS {
        if lon >= b[0] && lon < b[2] && lat >= b[1] && lat < b[3] {
            return (id, name, *tone);
        }
    }
    AREA_OTHER
}

/// `uo-<short name>`: the sensor name without its `PER_` and network prefixes, as a slug of at most 36 characters
/// (so `sim-<id>` fits the 40-character uid).
pub fn device_id(sensor: &str) -> String {
    if let Some((_, id)) = DEMO_IDS.iter().find(|(s, _)| *s == sensor) {
        return id.to_string();
    }
    let mut s = sensor.trim();
    for p in ["PER_", "per_"] {
        s = s.strip_prefix(p).unwrap_or(s);
    }
    for p in [
        "AIRMON_",
        "TTN_",
        "EMLFLOOD_UO-",
        "EML_EML_",
        "BUILDING_OAT_",
        "SCHOOL_",
        "WEATHER_",
    ] {
        s = s.strip_prefix(p).unwrap_or(s);
    }
    let s = s.strip_suffix("_TREND_MOM").unwrap_or(s);
    let mut out = String::new();
    for c in s.chars() {
        let c = c.to_ascii_lowercase();
        if c.is_ascii_alphanumeric() {
            out.push(c);
        } else if !out.is_empty() && !out.ends_with('-') {
            out.push('-');
        }
    }
    let out = out.trim_end_matches('-');
    let mut id = format!("uo-{out}");
    id.truncate(36);
    id.trim_end_matches('-').to_string()
}

fn kind_of(keys: &[&str]) -> &'static str {
    let has = |k: &str| keys.contains(&k);
    if ["no2", "pm25", "pm10", "o3"].iter().any(|k| has(k)) {
        "air"
    } else if ["level"].iter().any(|k| has(k)) {
        "water"
    } else if ["brood", "weight"].iter().any(|k| has(k)) {
        "bees"
    } else if ["temp", "hum", "rain", "wind"].iter().any(|k| has(k)) {
        "weather"
    } else {
        "noise"
    }
}

fn round1(x: f64) -> f64 {
    (x * 10.0).round() / 10.0
}

/// Build the city pack from a raw directory written by [`fetch`].
pub fn build_pack(raw: &Path, api: &str) -> Result<Pack, ApiError> {
    let list = read_json(&raw.join("sensors.json"))?;
    let mut info: HashMap<String, SensorInfo> = HashMap::new();
    let mut listed: BTreeMap<String, usize> = BTreeMap::new();
    for s in list.get("Sensors").and_then(Value::as_array).into_iter().flatten() {
        if let Some((name, i)) = sensor_info(s) {
            *listed.entry(i.broker.clone()).or_default() += 1;
            info.insert(name, i);
        }
    }
    let var_map: HashMap<&str, (&str, &str, f64, f64)> = VARIABLES
        .iter()
        .map(|(v, k, u, lo, hi)| (*v, (*k, *u, *lo, *hi)))
        .collect();
    // sensor -> key -> (variable, buckets of values)
    type Buckets = Vec<Vec<f64>>;
    let mut data: BTreeMap<String, BTreeMap<String, (String, Buckets)>> = BTreeMap::new();
    let mut reporting: BTreeMap<String, BTreeSet<String>> = BTreeMap::new();
    let mut seen: HashSet<(String, String, String)> = HashSet::new();
    for (file, _) in raw_files().iter().skip(1) {
        let d = read_json(&raw.join(file))?;
        // Sensors the list did not carry (or carried without a position) come with the data answer.
        if let Some(m) = d.get("Sensors").and_then(Value::as_object) {
            for v in m.values() {
                if let Some((name, i)) = sensor_info(v) {
                    info.entry(name).or_insert(i);
                }
            }
        }
        for r in d.get("Readings").and_then(Value::as_array).into_iter().flatten() {
            let (Some(sensor), Some(var), Some(ts)) = (
                r.get("Sensor_Name").and_then(Value::as_str),
                r.get("Variable").and_then(Value::as_str),
                r.get("Timestamp").and_then(Value::as_str),
            ) else {
                continue;
            };
            let Some(i) = info.get(sensor) else { continue };
            if broker_label(&i.broker).is_none() {
                continue;
            }
            reporting
                .entry(i.broker.clone())
                .or_default()
                .insert(sensor.to_string());
            if r.get("Flagged").and_then(Value::as_bool).unwrap_or(false) {
                continue;
            }
            let Some(&(key, _, lo, hi)) = var_map.get(var) else {
                continue;
            };
            let Some(v) = r.get("Value").and_then(Value::as_f64).filter(|v| v.is_finite()) else {
                continue;
            };
            if v < lo || v > hi {
                continue;
            }
            let Some(step) = step_of(ts) else { continue };
            // Slices meet at their edges: a reading at exactly 03:00:00 may come twice.
            if !seen.insert((sensor.to_string(), var.to_string(), ts.to_string())) {
                continue;
            }
            let entry = data
                .entry(sensor.to_string())
                .or_default()
                .entry(key.to_string())
                .or_insert_with(|| (var.to_string(), vec![Vec::new(); STEPS]));
            entry.1[step].push(v);
        }
    }
    let mut sensors = Vec::new();
    let mut used_ids: HashSet<String> = HashSet::new();
    for (sensor, metrics) in &data {
        let i = &info[sensor];
        let mut kept: Vec<PackMetric> = Vec::new();
        for (key, (var, buckets)) in metrics {
            let have = buckets.iter().filter(|b| !b.is_empty()).count();
            if have < MIN_STEPS {
                continue;
            }
            // A channel that reads the same all day (humidity 0 %, PM 0.0) is stuck, not a measurement.
            let mut distinct = buckets.iter().flatten().map(|v| round1(*v).to_bits());
            let first_bits = distinct.next();
            if distinct.all(|b| Some(b) == first_bits) {
                continue;
            }
            let mut vals: Vec<Option<f64>> = buckets
                .iter()
                .map(|b| (!b.is_empty()).then(|| round1(b.iter().sum::<f64>() / b.len() as f64)))
                .collect();
            let first = vals.iter().flatten().next().copied().unwrap_or(0.0);
            let mut last = first;
            for v in vals.iter_mut() {
                match v {
                    Some(x) => last = *x,
                    None => *v = Some(last),
                }
            }
            let unit = var_map[var.as_str()].1;
            kept.push(PackMetric {
                key: key.clone(),
                variable: var.clone(),
                unit: unit.to_string(),
                readings: buckets.iter().map(Vec::len).sum(),
                filled: STEPS - have,
                values: vals.into_iter().map(|v| v.unwrap_or(0.0)).collect(),
            });
        }
        if kept.is_empty() {
            continue;
        }
        kept.sort_by_key(|m| METRIC_ORDER.iter().position(|k| *k == m.key).unwrap_or(99));
        let keys: Vec<&str> = kept.iter().map(|m| m.key.as_str()).collect();
        let kind = kind_of(&keys);
        let (area, _, _) = area_of(i.lon, i.lat);
        let mut id = device_id(sensor);
        if used_ids.contains(&id) {
            let base = id.clone();
            let mut n = 2;
            while used_ids.contains(&id) {
                id = format!("{}-{n}", &base[..base.len().min(33)]);
                n += 1;
            }
        }
        used_ids.insert(id.clone());
        sensors.push(PackSensor {
            id,
            name: String::new(),
            sensor: sensor.clone(),
            broker: i.broker.clone(),
            kind: kind.to_string(),
            area: area.to_string(),
            lat: (i.lat * 1e6).round() / 1e6,
            lon: (i.lon * 1e6).round() / 1e6,
            height_m: i.height_m,
            metrics: kept,
        });
    }
    name_sensors(&mut sensors);
    let mut brokers: BTreeMap<String, BrokerCount> = BTreeMap::new();
    for (b, n) in &listed {
        let decision = if broker_label(b).is_some() {
            "in".to_string()
        } else {
            BROKERS_OUT
                .iter()
                .find(|(x, _)| x == b)
                .map(|(_, why)| format!("out: {why}"))
                .unwrap_or_else(|| "out: not an Observatory environmental broker".into())
        };
        brokers.insert(
            b.clone(),
            BrokerCount {
                listed: *n,
                reporting: reporting.get(b).map_or(0, BTreeSet::len),
                kept: sensors.iter().filter(|s| &s.broker == b).count(),
                decision,
            },
        );
    }
    let retrieved = std::fs::read_to_string(raw.join("retrieved_at.txt"))
        .ok()
        .and_then(|t| t.lines().next().map(str::to_string));
    Ok(Pack {
        twinlet_city_pack: PACK_FORMAT,
        title: "Newcastle Urban Observatory city pack for the Twinlet city demo".into(),
        publisher: "Urban Observatory, Newcastle University".into(),
        licence: "CC BY 4.0".into(),
        licence_url: "https://creativecommons.org/licenses/by/4.0/".into(),
        terms_url: "https://newcastle.urbanobservatory.ac.uk/legal".into(),
        api: api.to_string(),
        credit: CREDIT.into(),
        recorded_utc: [format!("{DAY}T00:00:00Z"), format!("{}T00:00:00Z", next_day(DAY))],
        step_min: STEP_MIN,
        retrieved_utc: retrieved,
        resampling: format!(
            "mean of unflagged, plausible readings per {STEP_MIN}-minute step; a metric needs readings in {MIN_STEPS} of {STEPS} steps and must change during the day; empty steps carry the previous value (the first one the next)"
        ),
        sources: raw_files().into_iter().map(|(_, p)| p).collect(),
        brokers,
        sensors,
    })
}

/// "Air monitor · Jesmond 2": the type and the neighbourhood, numbered when a neighbourhood has several of a type.
fn name_sensors(sensors: &mut [PackSensor]) {
    let mut groups: BTreeMap<(String, &'static str), Vec<usize>> = BTreeMap::new();
    for (i, s) in sensors.iter().enumerate() {
        let label = broker_label(&s.broker).unwrap_or("Sensor");
        groups.entry((s.area.clone(), label)).or_default().push(i);
    }
    for ((area, label), idx) in groups {
        let area_name = area_name(&area);
        // Number west to east so the names read in map order.
        let mut idx = idx;
        idx.sort_by(|a, b| sensors[*a].lon.total_cmp(&sensors[*b].lon));
        let many = idx.len() > 1;
        for (n, i) in idx.into_iter().enumerate() {
            let name = if many {
                format!("{label} · {area_name} {}", n + 1)
            } else {
                format!("{label} · {area_name}")
            };
            sensors[i].name = name.chars().take(60).collect();
        }
    }
}

/// Display name of a neighbourhood id.
pub fn area_name(id: &str) -> &'static str {
    AREAS.iter().find(|a| a.0 == id).map(|a| a.1).unwrap_or(AREA_OTHER.1)
}

fn area_tone(id: &str) -> u8 {
    AREAS.iter().find(|a| a.0 == id).map(|a| a.3).unwrap_or(AREA_OTHER.2)
}

// ---- the workspace -----------------------------------------------------------------------------------------

/// A workspace folder's contents: `workspace.json` and the replay files, as (relative path, text).
pub struct WorkspaceFiles {
    pub workspace: Value,
    pub files: Vec<(String, String)>,
}

fn rect_polygon(b: Bounds) -> Value {
    let r = |x: f64| (x * 1e6).round() / 1e6;
    json!({"type": "Polygon", "coordinates": [[[r(b[0]), r(b[1])], [r(b[2]), r(b[1])], [r(b[2]), r(b[3])], [r(b[0]), r(b[3])], [r(b[0]), r(b[1])]]]})
}

/// Build the workspace from a pack: one replayed simulated device per sensor, one context per neighbourhood that has
/// sensors (its members' extent plus about 250 m, members listed explicitly), NO2 and PM2.5 rules per context.
pub fn workspace(pack: &Pack) -> WorkspaceFiles {
    let created = day_ms(DAY) + 86_400_000; // fixed, so rebuilds are byte-identical
    let mut devices = Vec::new();
    let mut sims = Vec::new();
    let mut files = Vec::new();
    for s in &pack.sensors {
        let file = format!("replay/{}.csv", s.id);
        let mut csv = String::from("ts");
        for m in &s.metrics {
            csv.push(',');
            csv.push_str(&m.key);
        }
        csv.push('\n');
        let start = day_ms(DAY);
        for i in 0..STEPS {
            csv.push_str(&utc_string(start + i as i64 * STEP_MIN as i64 * 60_000));
            for m in &s.metrics {
                csv.push_str(&format!(",{:.1}", m.values.get(i).copied().unwrap_or(0.0)));
            }
            csv.push('\n');
        }
        files.push((file.clone(), csv));
        let note = format!(
            "{CHIP} Replays Observatory sensor {} ({}). {CREDIT} {NO_AFFILIATION}",
            s.sensor, s.broker
        );
        devices.push(json!({
            "id": s.id, "name": s.name, "kind": "sim", "simulated": true, "uid": format!("sim-{}", s.id),
            "board": null, "transport": {"type": "tcp"}, "status": "never_seen", "last_seen": null,
            "firmware": {"name": "uo-replay", "ver": DAY, "sketch_id": null},
            "metrics": s.metrics.iter().map(|m| json!({"key": m.key, "unit": m.unit, "kind": "number", "label": m.variable})).collect::<Vec<_>>(),
            "commands": [],
            "position": {"lat": s.lat, "lon": s.lon, "height_m": s.height_m, "heading_deg": 0},
            "bridge": null, "interval_ms": INTERVAL_MS,
            "tags": ["demo", "replay", "urban-observatory", "city", s.kind.as_str()],
            "notes": note, "created_at": created,
        }));
        sims.push(json!({
            "id": s.id, "name": s.name, "uid": format!("sim-{}", s.id),
            "firmware": {"name": "uo-replay", "ver": DAY}, "interval_ms": INTERVAL_MS,
            "metrics": s.metrics.iter().map(|m| json!({
                "key": m.key, "unit": m.unit, "kind": "number",
                "signal": {"kind": "replay", "file": file, "column": m.key, "loop": true}
            })).collect::<Vec<_>>(),
            "state": {}, "commands": [], "faults": {"latency_ms": 0}, "seed": 1, "time_scale": 1,
        }));
    }
    // Contexts: neighbourhoods in the order of AREAS (then the fallback), only where there are sensors.
    let mut order: Vec<&str> = AREAS.iter().map(|a| a.0).collect();
    order.push(AREA_OTHER.0);
    let mut contexts = Vec::new();
    let mut rules = Vec::new();
    for area in order {
        let members: Vec<&PackSensor> = pack.sensors.iter().filter(|s| s.area == area).collect();
        if members.is_empty() {
            continue;
        }
        let (mut w, mut s, mut e, mut n) = (f64::MAX, f64::MAX, f64::MIN, f64::MIN);
        for m in &members {
            w = w.min(m.lon);
            e = e.max(m.lon);
            s = s.min(m.lat);
            n = n.max(m.lat);
        }
        let pad_lat = 0.00225; // about 250 m
        let pad_lon = 0.0039;
        let name = area_name(area);
        let kinds: BTreeSet<&str> = members.iter().map(|m| m.kind.as_str()).collect();
        let kinds: Vec<&str> = kinds.into_iter().collect();
        let desc = format!(
            "{} replayed Observatory sensor{} in {name} ({}). {CHIP}",
            members.len(),
            if members.len() == 1 { "" } else { "s" },
            kinds.join(", ")
        );
        contexts.push(json!({
            "id": format!("city-{area}"), "name": name, "description": desc,
            "footprint": rect_polygon([w - pad_lon, s - pad_lat, e + pad_lon, n + pad_lat]),
            "base_m": 0, "height_m": null,
            "members": members.iter().map(|m| json!({"device_id": m.id})).collect::<Vec<_>>(),
            "auto_include": false, "tone": area_tone(area),
            "tags": ["demo", "city", "urban-observatory"], "created_at": created,
        }));
        let has = |k: &str| members.iter().any(|m| m.metrics.iter().any(|x| x.key == k));
        for (key, limit, label) in [("no2", NO2_LIMIT, "NO2"), ("pm25", PM25_LIMIT, "PM2.5")] {
            if !has(key) {
                continue;
            }
            rules.push(json!({
                "id": format!("city-{area}-{key}"),
                "name": format!("{name}: {label} high").chars().take(60).collect::<String>(),
                "enabled": true, "scope": {"context_id": format!("city-{area}")},
                "kind": "threshold", "metric": key, "aggregate": "avg", "window_s": RULE_WINDOW_S,
                "op": "gt", "value": limit, "hold_s": RULE_HOLD_S,
                "actions": [{"type": "notify", "message": format!("{name}: average {label} above {limit} ug/m3 (replayed recording)").chars().take(120).collect::<String>()}],
                "state": "unknown", "since": null,
            }));
        }
    }
    let (lat, lon) = if pack.sensors.is_empty() {
        (54.9745, -1.6140)
    } else {
        let n = pack.sensors.len() as f64;
        (
            pack.sensors.iter().map(|s| s.lat).sum::<f64>() / n,
            pack.sensors.iter().map(|s| s.lon).sum::<f64>() / n,
        )
    };
    let ws = json!({
        "twinlet_workspace": 1,
        "exported_at": created,
        "home": {"lat": (lat * 1e5).round() / 1e5, "lon": (lon * 1e5).round() / 1e5, "zoom": 12.0, "label": "Newcastle upon Tyne (city demo)"},
        "devices": devices, "contexts": contexts, "rules": rules, "sims": sims,
        "model_instances": [], "areas": [], "models": [],
    });
    WorkspaceFiles { workspace: ws, files }
}

/// Write a workspace folder atomically enough for the importer: files first, `workspace.json` last, then a
/// `prepared.json` marker naming the pack format. A folder without the marker is rebuilt.
pub fn write_workspace(dir: &Path, wf: &WorkspaceFiles, pack: &Pack) -> std::io::Result<()> {
    std::fs::create_dir_all(dir.join("replay"))?;
    for (rel, text) in &wf.files {
        std::fs::write(dir.join(rel), text)?;
    }
    let mut ws = serde_json::to_string_pretty(&wf.workspace).expect("workspace serialises");
    ws.push('\n');
    std::fs::write(dir.join("workspace.json"), ws)?;
    let mut p = serde_json::to_string(pack).expect("pack serialises");
    p.push('\n');
    std::fs::write(dir.join("city-pack.json"), p)?;
    let marker = json!({"pack_format": PACK_FORMAT, "day": DAY, "sensors": pack.sensors.len()});
    std::fs::write(dir.join("prepared.json"), marker.to_string())
}

/// Whether `dir` holds a complete prepared workspace of the current pack format.
pub fn prepared(dir: &Path) -> bool {
    std::fs::read(dir.join("prepared.json"))
        .ok()
        .and_then(|b| serde_json::from_slice::<Value>(&b).ok())
        .is_some_and(|v| v["pack_format"] == PACK_FORMAT && v["day"] == DAY)
        && dir.join("workspace.json").is_file()
}

/// Where the runtime keeps the prepared folder (`<data>/city/<day>/`) and the raw answers
/// (`<cache>/observatory/<day>/`, safe to delete).
pub fn runtime_dirs(paths: &twinlet_proto::Paths) -> (PathBuf, PathBuf) {
    (
        paths.data_dir.join("city").join(DAY),
        paths.cache_dir.join("observatory").join(DAY),
    )
}

/// Short sentence for the inventory (`twinlet geo city list`): counts per broker.
pub fn inventory(pack: &Pack) -> String {
    let mut out = String::new();
    out.push_str(&format!(
        "{:<32} {:>7} {:>10} {:>5}  decision\n",
        "broker", "listed", "reporting", "kept"
    ));
    let mut rows: Vec<(&String, &BrokerCount)> = pack.brokers.iter().collect();
    rows.sort_by_key(|r| std::cmp::Reverse(r.1.listed));
    for (b, c) in rows {
        let reporting = if c.decision == "in" {
            c.reporting.to_string()
        } else {
            "-".into()
        };
        out.push_str(&format!(
            "{:<32} {:>7} {:>10} {:>5}  {}\n",
            b, c.listed, reporting, c.kept, c.decision
        ));
    }
    let mut by_kind: BTreeMap<&str, usize> = BTreeMap::new();
    let mut by_area: BTreeMap<&str, usize> = BTreeMap::new();
    for s in &pack.sensors {
        *by_kind.entry(s.kind.as_str()).or_default() += 1;
        *by_area.entry(area_name(&s.area)).or_default() += 1;
    }
    out.push_str(&format!(
        "\nkept: {} sensors; by kind {:?}\nby neighbourhood {:?}\n",
        pack.sensors.len(),
        by_kind,
        by_area
    ));
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn steps_and_days() {
        assert_eq!(step_of("2026-11-30T00:00:00"), Some(0));
        assert_eq!(step_of("2026-11-30T00:14:59"), Some(0));
        assert_eq!(step_of("2026-11-30 12:15:00"), Some(49));
        assert_eq!(step_of("2026-11-30T23:59:59.5Z"), Some(95));
        assert_eq!(step_of("2026-12-01T00:00:00"), None);
        assert_eq!(next_day("2026-11-30"), "2026-12-01");
        assert_eq!(next_day("2026-12-31"), "2027-01-01");
        assert_eq!(utc_string(day_ms("2026-11-30")), "2026-11-30T00:00:00Z");
        assert_eq!(utc_string(day_ms("2024-03-01") + 3_723_000), "2024-03-01T01:02:03Z");
    }

    #[test]
    fn slices_cover_the_day() {
        assert_eq!(slices(), 8);
        assert!(slice_path(0).contains("start=2026-11-30T00:00:00&end=2026-11-30T03:00:00"));
        assert!(slice_path(7).contains("start=2026-11-30T21:00:00&end=2026-12-01T00:00:00"));
        assert!(slice_path(0).contains("variables=PM2.5&"));
        assert!(slice_path(0).contains("variables=Wind+Speed"));
        assert!(slice_path(0).contains("bbox_p1_x=-1.80&bbox_p1_y=54.90&bbox_p2_x=-1.45&bbox_p2_y=55.05"));
        assert_eq!(raw_files().len(), 9);
    }

    #[test]
    fn ids_and_areas() {
        assert_eq!(device_id("PER_AIRMON_MESH1968150"), "uo-bigg-market");
        assert_eq!(device_id("PER_AIRMON_MESH1756150"), "uo-mesh1756150");
        assert_eq!(device_id("PER_TTN_SENSECAP_AIR_05"), "uo-sensecap-air-05");
        assert_eq!(
            device_id("PER_BUILDING_OAT_GREAT_NORTH_MUSEUM_TREND_MOM"),
            "uo-great-north-museum"
        );
        assert_eq!(device_id("PER_SCHOOL_WELBECK ACADEMY"), "uo-welbeck-academy");
        let long = device_id("PER_CITIZEN_CROWD_SOURCED_NEWCASTLE_UNIVERSITY_SCK_HEATON_PSG2");
        assert!(long.len() <= 36 && !long.ends_with('-'), "{long}");
        for s in ["PER_X", "PER_AIRMON_MESH1", "PER_TTN_AIRQUALITY005"] {
            let id = device_id(s);
            assert!(twinlet_proto::tlp::is_slug_id(&id), "{id}");
        }
        assert_eq!(area_of(-1.6127, 54.9740).0, "city-centre"); // Grey's Monument
        assert_eq!(area_of(-1.6000, 54.9690 - 0.0001).0, "quayside");
        assert_eq!(area_of(-1.6000, 54.9900).0, "jesmond");
        assert_eq!(area_of(-1.6030, 54.9630).0, "gateshead-quays");
        assert_eq!(area_of(-1.60341, 54.96565).0, "gateshead-quays"); // Gateshead Highway, south of the river
        assert_eq!(area_of(-1.623043, 54.970093).0, "city-centre"); // St James' Boulevard
        assert_eq!(area_of(-1.30, 54.90).0, AREA_OTHER.0);
        for t in CORE_TILES {
            assert!(
                crate::store::bbox_km2(&t.2) <= 4.0,
                "{} is {} km2",
                t.0,
                crate::store::bbox_km2(&t.2)
            );
        }
        for a in AREAS {
            assert!(twinlet_proto::tlp::is_slug_id(&format!("city-{}-pm25", a.0)), "{}", a.0);
        }
    }
}
