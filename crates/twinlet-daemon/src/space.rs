// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT

//! Contexts in space (`04-data-model.md` § Context): point-in-polygon membership, circles,
//! buildings from cached areas, and the per-context summary.

use std::collections::{BTreeMap, HashSet};

use twinlet_proto::model::{Context, LonLat, Polygon, Position, Value};

use crate::store::DeviceRec;

/// How a device belongs to a context.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Via {
    Assigned,
    Inside,
}

/// Ray casting on the outer ring (lon/lat treated as planar: regions are small).
pub fn point_in_ring(lon: f64, lat: f64, ring: &[LonLat]) -> bool {
    let mut inside = false;
    let n = ring.len();
    if n < 3 {
        return false;
    }
    let mut j = n - 1;
    for i in 0..n {
        let (xi, yi) = (ring[i].0, ring[i].1);
        let (xj, yj) = (ring[j].0, ring[j].1);
        if ((yi > lat) != (yj > lat)) && (lon < (xj - xi) * (lat - yi) / (yj - yi) + xi) {
            inside = !inside;
        }
        j = i;
    }
    inside
}

/// Is `pos` inside the context's region (footprint and vertical range)?
pub fn contains(ctx: &Context, pos: &Position) -> bool {
    let Some(ring) = ctx.footprint.coordinates.first() else {
        return false;
    };
    if !point_in_ring(pos.lon, pos.lat, ring) {
        return false;
    }
    let h = pos.height_m.unwrap_or(0.0);
    let base = ctx.base_m.unwrap_or(0.0);
    match ctx.height_m {
        Some(height) => base <= h && h < base + height,
        None => h >= base,
    }
}

/// Members of a context: assigned devices, then devices inside (when `auto_include`).
pub fn members(ctx: &Context, devices: &[DeviceRec]) -> Vec<(String, Via)> {
    let mut out: Vec<(String, Via)> = Vec::new();
    let mut seen = HashSet::new();
    for m in &ctx.members {
        if devices.iter().any(|d| d.id == m.device_id) && seen.insert(m.device_id.clone()) {
            out.push((m.device_id.clone(), Via::Assigned));
        }
    }
    if ctx.auto_include {
        for d in devices {
            if let Some(p) = &d.position
                && contains(ctx, p)
                && seen.insert(d.id.clone())
            {
                out.push((d.id.clone(), Via::Inside));
            }
        }
    }
    out
}

/// Whether `metric` of `device_id` counts for the context (an assignment may name some metrics).
pub fn metric_counts(ctx: &Context, device_id: &str, metric: &str) -> bool {
    match ctx.members.iter().find(|m| m.device_id == device_id) {
        Some(m) => match &m.metrics {
            Some(list) if !list.is_empty() => list.iter().any(|k| k == metric),
            _ => true,
        },
        None => true,
    }
}

/// Contexts whose region contains a position.
pub fn containing(contexts: &[Context], pos: &Position) -> Vec<String> {
    contexts
        .iter()
        .filter(|c| contains(c, pos))
        .map(|c| c.id.clone())
        .collect()
}

/// A closed 16-sided circle of `radius_m` around a point.
pub fn circle(lat: f64, lon: f64, radius_m: f64) -> Polygon {
    let dlat = radius_m / 111_320.0;
    let dlon = radius_m / (111_320.0 * lat.to_radians().cos().max(1e-6));
    let mut ring: Vec<LonLat> = (0..16)
        .map(|i| {
            let a = std::f64::consts::TAU * (i as f64) / 16.0;
            LonLat(round7(lon + dlon * a.cos()), round7(lat + dlat * a.sin()))
        })
        .collect();
    ring.push(ring[0].clone());
    Polygon {
        r#type: Default::default(),
        coordinates: vec![ring],
    }
}

fn round7(x: f64) -> f64 {
    (x * 1e7).round() / 1e7
}

/// Check a footprint: one closed ring, 4 to 201 points (200 distinct), finite coordinates.
pub fn check_footprint(p: &Polygon) -> Result<(), String> {
    let Some(ring) = p.coordinates.first() else {
        return Err("footprint has no ring".into());
    };
    if p.coordinates.len() != 1 {
        return Err("footprint must be one ring without holes".into());
    }
    if ring.len() < 4 {
        return Err("footprint needs at least three corners".into());
    }
    if ring.len() > 201 {
        return Err("footprint has more than 200 points".into());
    }
    let (a, b) = (&ring[0], &ring[ring.len() - 1]);
    if a.0 != b.0 || a.1 != b.1 {
        return Err("footprint ring must be closed (first point equals last)".into());
    }
    if ring
        .iter()
        .any(|p| !p.0.is_finite() || !p.1.is_finite() || p.1.abs() > 90.0 || p.0.abs() > 180.0)
    {
        return Err("footprint has coordinates outside WGS84".into());
    }
    Ok(())
}

/// The outline and height of the cached building at a point (`context.create` `building_at`).
pub fn building_at(areas_dir: &std::path::Path, lat: f64, lon: f64) -> Option<(Polygon, f64, f64)> {
    let entries = std::fs::read_dir(areas_dir).ok()?;
    for e in entries.flatten() {
        let path = e.path().join("buildings.geojson");
        let Ok(text) = std::fs::read_to_string(&path) else {
            continue;
        };
        let Ok(fc) = serde_json::from_str::<serde_json::Value>(&text) else {
            continue;
        };
        for f in fc["features"].as_array().into_iter().flatten() {
            let props = &f["properties"];
            if props["has_parts"].as_bool() == Some(true) {
                continue;
            }
            let geom = &f["geometry"];
            let rings: Vec<&serde_json::Value> = match geom["type"].as_str() {
                Some("Polygon") => geom["coordinates"]
                    .as_array()
                    .and_then(|r| r.first())
                    .into_iter()
                    .collect(),
                Some("MultiPolygon") => geom["coordinates"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter_map(|p| p.as_array().and_then(|r| r.first()))
                    .collect(),
                _ => vec![],
            };
            for r in rings {
                let ring: Vec<LonLat> = r
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter_map(|pt| Some(LonLat(pt[0].as_f64()?, pt[1].as_f64()?)))
                    .collect();
                if point_in_ring(lon, lat, &ring) {
                    let h = props["h"].as_f64().unwrap_or(9.0);
                    let base = props["base"].as_f64().unwrap_or(0.0);
                    let mut ring = ring;
                    if ring.len() > 201 {
                        let step = ring.len().div_ceil(200);
                        let last = ring[ring.len() - 1].clone();
                        ring = ring.into_iter().step_by(step).collect();
                        ring.push(last);
                    }
                    return Some((
                        Polygon {
                            r#type: Default::default(),
                            coordinates: vec![ring],
                        },
                        base,
                        (h - base).max(0.5),
                    ));
                }
            }
        }
    }
    None
}

/// Aggregates of one metric over samples (booleans count as 0/1; strings only `last` and count).
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Agg {
    pub last: Option<(i64, Value)>,
    pub sum: f64,
    pub n_num: usize,
    pub n: usize,
    pub min: Option<f64>,
    pub max: Option<f64>,
}

impl Agg {
    /// Add one sample.
    pub fn add(&mut self, ts: i64, v: &Value) {
        self.n += 1;
        if self.last.as_ref().is_none_or(|(t, _)| ts >= *t) {
            self.last = Some((ts, v.clone()));
        }
        if let Some(x) = v.as_f64() {
            self.sum += x;
            self.n_num += 1;
            self.min = Some(self.min.map_or(x, |m| m.min(x)));
            self.max = Some(self.max.map_or(x, |m| m.max(x)));
        }
    }
    /// Average of numeric values.
    pub fn avg(&self) -> Option<f64> {
        (self.n_num > 0).then(|| self.sum / self.n_num as f64)
    }
}

/// Group helper: metric key -> aggregate.
pub type AggMap = BTreeMap<String, Agg>;

#[cfg(test)]
mod tests {
    use super::*;

    fn square() -> Context {
        Context {
            id: "c".into(),
            name: "c".into(),
            description: None,
            footprint: Polygon {
                r#type: Default::default(),
                coordinates: vec![vec![
                    LonLat(0.0, 0.0),
                    LonLat(1.0, 0.0),
                    LonLat(1.0, 1.0),
                    LonLat(0.0, 1.0),
                    LonLat(0.0, 0.0),
                ]],
            },
            base_m: Some(3.0),
            height_m: Some(3.0),
            members: vec![],
            auto_include: true,
            tone: None,
            tags: None,
            created_at: 0,
        }
    }

    fn at(lon: f64, lat: f64, h: f64) -> Position {
        Position {
            lat,
            lon,
            height_m: Some(h),
            heading_deg: None,
        }
    }

    #[test]
    fn prism_membership() {
        let c = square();
        assert!(contains(&c, &at(0.5, 0.5, 3.0)));
        assert!(contains(&c, &at(0.5, 0.5, 5.9)));
        assert!(!contains(&c, &at(0.5, 0.5, 6.0)));
        assert!(!contains(&c, &at(0.5, 0.5, 2.9)));
        assert!(!contains(&c, &at(1.5, 0.5, 4.0)));
        let mut flat = square();
        flat.height_m = None;
        flat.base_m = Some(0.0);
        assert!(contains(&flat, &at(0.5, 0.5, 100.0)));
    }

    #[test]
    fn circle_is_closed_and_contains_centre() {
        let p = circle(54.97, -1.61, 50.0);
        check_footprint(&p).unwrap();
        assert!(point_in_ring(-1.61, 54.97, &p.coordinates[0]));
        assert!(!point_in_ring(-1.60, 54.97, &p.coordinates[0]));
    }
}
