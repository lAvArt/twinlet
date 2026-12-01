// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT

//! The two public OpenStreetMap services, used politely: the Overpass API (one request at a time,
//! 25 s server timeout, identifying `User-Agent`, back-off on 429/504, raw answers cached and never
//! refreshed unless asked) and Nominatim (only on an explicit search, at most one request per second,
//! cached). No key and no account at any step.

use std::path::PathBuf;
use std::time::{Duration, Instant};

use serde_json::Value;
use sha2::{Digest, Sha256};
use tokio::sync::Mutex;
use twinlet_proto::{ApiError, ErrorCode};

use crate::config::GeoOptions;
use crate::layers::Bounds;

/// The Overpass query for one box, from `contracts/viewer/layers.schema.json`.
pub const OVERPASS_QUERY_TEMPLATE: &str = "[out:json][timeout:25][bbox:{south},{west},{north},{east}];(way[building];relation[building][type=multipolygon];way['building:part'];way[highway];way[railway~'^(rail|tram|light_rail|subway)$'];way[natural=water];relation[natural=water];way[waterway];way[leisure~'^(park|garden)$'];way[landuse~'^(grass|forest|meadow|recreation_ground|reservoir|basin)$'];way[natural~'^(wood|scrub)$'];);out body geom;";

/// Fill the template for a box (degrees with 7 decimals, as in the layer files).
pub fn overpass_query(b: &Bounds) -> String {
    OVERPASS_QUERY_TEMPLATE
        .replace("{south}", &format!("{:.7}", b[1]))
        .replace("{west}", &format!("{:.7}", b[0]))
        .replace("{north}", &format!("{:.7}", b[3]))
        .replace("{east}", &format!("{:.7}", b[2]))
}

/// Percent-encode for `application/x-www-form-urlencoded` and query strings.
pub fn form_encode(s: &str) -> String {
    let mut out = String::with_capacity(s.len() * 3);
    for b in s.bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => out.push(b as char),
            b' ' => out.push('+'),
            _ => out.push_str(&format!("%{b:02X}")),
        }
    }
    out
}

/// SHA-256 hex of a cache key.
pub fn cache_key(s: &str) -> String {
    hex::encode(Sha256::digest(s.as_bytes()))
}

fn upstream_busy(retry_after_s: u64) -> ApiError {
    ApiError::new(ErrorCode::UpstreamBusy).with("retry_after_s", retry_after_s)
}

fn upstream_failed(detail: impl Into<String>) -> ApiError {
    // No dedicated code for "the server answered with an error"; INTERNAL is retryable and its hint
    // points at `doctor`. The detail says plainly what the server did.
    ApiError::internal(detail.into())
}

/// HTTP plumbing shared by both services.
pub struct Net {
    client: reqwest::Client,
    /// One Overpass request at a time, across all callers of this service.
    overpass_gate: Mutex<()>,
    /// Time of the last place search, for the one-per-second spacing.
    last_geocode: Mutex<Option<Instant>>,
}

impl Net {
    /// The HTTP client takes the `User-Agent` and timeouts from `opts`; everything else is read per
    /// call so a changed config applies without a restart.
    pub fn new(opts: &GeoOptions) -> Result<Net, ApiError> {
        let client = reqwest::Client::builder()
            .user_agent(opts.user_agent.clone())
            .timeout(opts.request_timeout)
            .connect_timeout(Duration::from_secs(10))
            .build()
            .map_err(|e| ApiError::internal(format!("HTTP client: {e}")))?;
        Ok(Net {
            client,
            overpass_gate: Mutex::new(()),
            last_geocode: Mutex::new(None),
        })
    }

    async fn read_body(&self, opts: &GeoOptions, mut resp: reqwest::Response) -> Result<Vec<u8>, ApiError> {
        let mut body = Vec::new();
        while let Some(chunk) = resp
            .chunk()
            .await
            .map_err(|e| upstream_failed(format!("the download broke off: {e}")))?
        {
            body.extend_from_slice(&chunk);
            if body.len() > opts.max_response_bytes {
                return Err(ApiError::new(ErrorCode::LimitExceeded).with(
                    "detail",
                    format!(
                        "the server sent more than {} MB",
                        opts.max_response_bytes / (1024 * 1024)
                    ),
                ));
            }
        }
        Ok(body)
    }

    /// Run one Overpass query: endpoints in order, back-off on 429/504 (honouring `Retry-After`),
    /// UPSTREAM_BUSY when every attempt was refused. `on_wait` reports each back-off.
    pub async fn overpass(
        &self,
        opts: &GeoOptions,
        query: &str,
        mut on_wait: impl FnMut(&str),
    ) -> Result<Vec<u8>, ApiError> {
        let _gate = self.overpass_gate.lock().await;
        let body = format!("data={}", form_encode(query));
        let mut last_retry_after = opts.backoff.as_secs().max(1);
        let mut last_err: Option<ApiError> = None;
        for endpoint in &opts.overpass_endpoints {
            let mut delay = opts.backoff;
            for attempt in 0..=opts.max_retries {
                let resp = self
                    .client
                    .post(endpoint)
                    .header("Content-Type", "application/x-www-form-urlencoded")
                    .body(body.clone())
                    .send()
                    .await;
                let resp = match resp {
                    Ok(r) => r,
                    Err(e) => {
                        last_err = Some(upstream_failed(format!("could not reach {endpoint}: {e}")));
                        break; // next endpoint
                    }
                };
                let status = resp.status().as_u16();
                if status == 200 {
                    return self.read_body(opts, resp).await;
                }
                if status == 429 || status == 504 || status == 503 || status == 502 {
                    let retry_after = resp
                        .headers()
                        .get("retry-after")
                        .and_then(|v| v.to_str().ok())
                        .and_then(|s| s.trim().parse::<u64>().ok());
                    let wait = retry_after.map(Duration::from_secs).unwrap_or(delay).max(delay);
                    last_retry_after = wait.as_secs().max(1);
                    last_err = Some(upstream_busy(last_retry_after));
                    if attempt == opts.max_retries || wait > opts.max_backoff {
                        break;
                    }
                    on_wait(&format!(
                        "{endpoint} is busy (HTTP {status}); waiting {} s before trying again",
                        wait.as_secs()
                    ));
                    tokio::time::sleep(wait).await;
                    delay = delay.saturating_mul(2);
                    continue;
                }
                let text = String::from_utf8_lossy(&self.read_body(opts, resp).await.unwrap_or_default())
                    .chars()
                    .take(300)
                    .collect::<String>();
                if status == 400 {
                    return Err(upstream_failed(format!("the map server rejected the query: {text}")));
                }
                last_err = Some(upstream_failed(format!("{endpoint} answered HTTP {status}")));
                break;
            }
        }
        Err(last_err.unwrap_or_else(|| upstream_busy(last_retry_after)))
    }

    /// One Nominatim search, spaced at least `geocode_spacing` after the previous one.
    pub async fn geocode(
        &self,
        opts: &GeoOptions,
        endpoint: &str,
        query: &str,
        limit: i64,
    ) -> Result<Vec<u8>, ApiError> {
        let mut last = self.last_geocode.lock().await;
        if let Some(t) = *last {
            let since = t.elapsed();
            if since < opts.geocode_spacing {
                tokio::time::sleep(opts.geocode_spacing - since).await;
            }
        }
        *last = Some(Instant::now());
        let url = format!(
            "{endpoint}?q={}&format=jsonv2&limit={limit}&addressdetails=0",
            form_encode(query)
        );
        let resp = self
            .client
            .get(&url)
            .send()
            .await
            .map_err(|e| upstream_failed(format!("could not reach the place search: {e}")))?;
        let status = resp.status().as_u16();
        if status == 429 || status == 503 {
            return Err(upstream_busy(1));
        }
        if status != 200 {
            return Err(upstream_failed(format!("the place search answered HTTP {status}")));
        }
        self.read_body(opts, resp).await
    }
}

/// Raw-answer cache under `cache/<kind>/<sha256>.json`.
pub struct Cache {
    pub dir: PathBuf,
}

impl Cache {
    pub fn get(&self, key: &str) -> Option<Vec<u8>> {
        std::fs::read(self.dir.join(format!("{}.json", cache_key(key)))).ok()
    }

    pub fn put(&self, key: &str, bytes: &[u8]) {
        // The cache is an optimisation: a failed write is logged, not an error.
        if let Err(e) = crate::store::write_atomic(&self.dir.join(format!("{}.json", cache_key(key))), bytes) {
            tracing::warn!("cache write failed: {}", e.message());
        }
    }
}

/// Parse Nominatim `jsonv2` results into `(label, lat, lon, bbox)`.
pub fn parse_nominatim(bytes: &[u8]) -> Result<Vec<(String, f64, f64, Option<Bounds>)>, ApiError> {
    let v: Value = serde_json::from_slice(bytes)
        .map_err(|e| upstream_failed(format!("the place search sent something unexpected: {e}")))?;
    let arr = v.as_array().cloned().unwrap_or_default();
    let num = |x: &Value| x.as_f64().or_else(|| x.as_str().and_then(|s| s.parse().ok()));
    Ok(arr
        .iter()
        .filter_map(|r| {
            let label = r.get("display_name")?.as_str()?.to_string();
            let lat = num(r.get("lat")?)?;
            let lon = num(r.get("lon")?)?;
            // Nominatim boundingbox is [south, north, west, east].
            let bbox = r.get("boundingbox").and_then(Value::as_array).and_then(|b| {
                let s = num(b.first()?)?;
                let n = num(b.get(1)?)?;
                let w = num(b.get(2)?)?;
                let e = num(b.get(3)?)?;
                Some([w, s, e, n])
            });
            Some((label, lat, lon, bbox))
        })
        .collect())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn query_has_bbox_in_overpass_order() {
        let q = overpass_query(&[-1.62, 54.97, -1.60, 54.98]);
        assert!(q.starts_with("[out:json][timeout:25][bbox:54.9700000,-1.6200000,54.9800000,-1.6000000];"));
        assert!(q.ends_with("out body geom;"));
    }

    #[test]
    fn form_encoding() {
        assert_eq!(form_encode("a b&c=d'é"), "a+b%26c%3Dd%27%C3%A9");
    }

    #[test]
    fn nominatim_parse() {
        let r = parse_nominatim(
            br#"[{"display_name":"Newcastle upon Tyne, England","lat":"54.97","lon":"-1.61","boundingbox":["54.95","55.0","-1.70","-1.50"]}]"#,
        )
        .unwrap();
        assert_eq!(r[0].0, "Newcastle upon Tyne, England");
        assert_eq!(r[0].3, Some([-1.70, 54.95, -1.50, 55.0]));
    }
}
