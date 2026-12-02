// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT

//! The `[map]` section of `config.toml` (`$defs/Config.map`) as the geo service needs it, plus the
//! manners it keeps with public servers. The daemon owns and writes the file; this crate only reads it.

use std::time::Duration;

/// Public Overpass endpoint used when the config names none (`contracts/project.json` `urls`).
pub const OVERPASS_DEFAULT: &str = "https://overpass-api.de/api/interpreter";
/// Public Nominatim endpoint (`contracts/project.json` `urls`).
pub const NOMINATIM_DEFAULT: &str = "https://nominatim.openstreetmap.org/search";
/// Repository URL for the identifying `User-Agent`.
pub const REPO_URL: &str = "https://github.com/lAvArt/twinlet";
/// Shown with every OSM-derived result.
pub const OSM_ATTRIBUTION: &str = "© OpenStreetMap contributors";

/// Settings of the geo service.
#[derive(Debug, Clone)]
pub struct GeoOptions {
    /// Overpass and place search allowed (`map.network`). `Env::network` must also be true.
    pub network: bool,
    /// Overpass endpoints, tried in order.
    pub overpass_endpoints: Vec<String>,
    /// Nominatim endpoint, or `None` when place search is switched off (`map.geocoder = "off"`).
    pub geocoder: Option<String>,
    /// Largest area one Overpass request may cover.
    pub max_area_km2: f64,
    /// Overpass server-side timeout (the `[timeout:25]` of the query) plus slack for queueing and the transfer: a
    /// dense 3 km² city centre took 33 s to its first byte on a busy day (2026-12-02), so 40 s was too tight.
    pub request_timeout: Duration,
    /// Retries after 429/504 before giving up with UPSTREAM_BUSY.
    pub max_retries: u32,
    /// First back-off delay; doubles each retry (a `Retry-After` header wins when larger).
    pub backoff: Duration,
    /// Longest back-off the service will wait inside one call.
    pub max_backoff: Duration,
    /// Minimum spacing between place searches (Nominatim policy: at most 1 request per second).
    pub geocode_spacing: Duration,
    /// Largest response body accepted from a server.
    pub max_response_bytes: usize,
    /// `User-Agent` sent to every server.
    pub user_agent: String,
}

impl GeoOptions {
    /// Defaults for a runtime of version `version`.
    pub fn defaults(version: &str) -> GeoOptions {
        GeoOptions {
            network: true,
            overpass_endpoints: vec![OVERPASS_DEFAULT.to_string()],
            geocoder: Some(NOMINATIM_DEFAULT.to_string()),
            max_area_km2: 4.0,
            request_timeout: Duration::from_secs(90),
            max_retries: 2,
            backoff: Duration::from_secs(5),
            max_backoff: Duration::from_secs(60),
            geocode_spacing: Duration::from_secs(1),
            max_response_bytes: 64 * 1024 * 1024,
            user_agent: format!("twinlet/{version} (open-source Omarchy plugin; {REPO_URL})"),
        }
    }

    /// Defaults overlaid with the `[map]` table of `config.toml` text. Unknown or malformed values are
    /// ignored (the daemon reports config problems; this crate only must not crash on them).
    pub fn from_config_text(version: &str, text: &str) -> GeoOptions {
        let mut o = GeoOptions::defaults(version);
        let Ok(doc) = text.parse::<toml_edit::DocumentMut>() else {
            return o;
        };
        let Some(map) = doc.get("map").and_then(|m| m.as_table_like()) else {
            return o;
        };
        if let Some(b) = map.get("network").and_then(|v| v.as_bool()) {
            o.network = b;
        }
        if let Some(a) = map.get("overpass_endpoints").and_then(|v| v.as_array()) {
            let eps: Vec<String> = a.iter().filter_map(|v| v.as_str().map(str::to_string)).collect();
            if !eps.is_empty() {
                o.overpass_endpoints = eps;
            }
        }
        if let Some(g) = map.get("geocoder").and_then(|v| v.as_str()) {
            o.geocoder = match g {
                "off" => None,
                _ => Some(NOMINATIM_DEFAULT.to_string()),
            };
        }
        if let Some(km2) = map
            .get("max_area_km2")
            .and_then(|v| v.as_float().or_else(|| v.as_integer().map(|i| i as f64)))
            && km2 > 0.0
        {
            o.max_area_km2 = km2;
        }
        o
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_map_table() {
        let o = GeoOptions::from_config_text(
            "0.1.0",
            "[map]\nnetwork = false\ngeocoder = \"off\"\nmax_area_km2 = 2\noverpass_endpoints = [\"http://127.0.0.1:9/api\"]\n",
        );
        assert!(!o.network);
        assert!(o.geocoder.is_none());
        assert_eq!(o.max_area_km2, 2.0);
        assert_eq!(o.overpass_endpoints, vec!["http://127.0.0.1:9/api".to_string()]);
        assert!(o.user_agent.starts_with("twinlet/0.1.0 ("));
    }

    #[test]
    fn bad_text_gives_defaults() {
        let o = GeoOptions::from_config_text("0.1.0", "this is [not toml");
        assert!(o.network);
        assert_eq!(o.max_area_km2, 4.0);
    }
}
