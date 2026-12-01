// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT

//! Files this crate owns under the data directory: `areas/<id>/` (meta.json + layer GeoJSON),
//! `areas/index.json`, `models/<id>/` (model.obj, model.mtl, meta.json) and `models/index.json`.
//! Every write goes to a sibling temporary path first and is renamed into place.

use std::path::{Path, PathBuf};

use serde::Serialize;
use serde::de::DeserializeOwned;
use twinlet_proto::model::{Area, AreaCounts, AreaLayersItem, AreaSource, BBox, ModelAsset};
use twinlet_proto::{ApiError, Paths};

use crate::layers::{Bounds, Layers};

/// Mean Earth radius in metres.
const EARTH_R: f64 = 6_371_008.8;

/// Lowercase slug for an id (`$defs/Id`: `^[a-z0-9][a-z0-9-]{0,39}$`), or `None` when nothing is left.
pub fn slug(name: &str) -> Option<String> {
    let mut s = String::new();
    for c in name.chars() {
        let c = c.to_ascii_lowercase();
        if c.is_ascii_alphanumeric() {
            s.push(c);
        } else if !s.ends_with('-') && !s.is_empty() {
            s.push('-');
        }
        if s.len() >= 40 {
            break;
        }
    }
    let s = s.trim_matches('-').to_string();
    if s.is_empty() { None } else { Some(s) }
}

/// Whether `id` is a valid `$defs/Id`.
pub fn valid_id(id: &str) -> bool {
    let b = id.as_bytes();
    !b.is_empty()
        && b.len() <= 40
        && (b[0].is_ascii_lowercase() || b[0].is_ascii_digit())
        && b.iter()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || *c == b'-')
}

/// Area of a `[west, south, east, north]` box in km² (spherical, exact for a lat/lon rectangle).
pub fn bbox_km2(b: &Bounds) -> f64 {
    let (w, s, e, n) = (
        b[0].to_radians(),
        b[1].to_radians(),
        b[2].to_radians(),
        b[3].to_radians(),
    );
    (EARTH_R * EARTH_R * (e - w).abs() * (n.sin() - s.sin()).abs()) / 1e6
}

/// The square box of half-side `radius_m` around a point.
pub fn bbox_around(lat: f64, lon: f64, radius_m: f64) -> Bounds {
    let dlat = (radius_m / EARTH_R).to_degrees();
    let dlon = (radius_m / (EARTH_R * lat.to_radians().cos().max(1e-6))).to_degrees();
    [lon - dlon, lat - dlat, lon + dlon, lat + dlat]
}

/// Contract `BBox` from bounds.
pub fn to_bbox(b: &Bounds) -> BBox {
    BBox(round6(b[0]), round6(b[1]), round6(b[2]), round6(b[3]))
}

/// Bounds from a contract `BBox`, checked for sense.
pub fn from_bbox(b: &BBox) -> Result<Bounds, ApiError> {
    let v = [b.0, b.1, b.2, b.3];
    let ok = v.iter().all(|x| x.is_finite())
        && (-180.0..=180.0).contains(&v[0])
        && (-180.0..=180.0).contains(&v[2])
        && (-90.0..=90.0).contains(&v[1])
        && (-90.0..=90.0).contains(&v[3])
        && v[0] < v[2]
        && v[1] < v[3];
    if ok {
        Ok(v)
    } else {
        Err(ApiError::invalid_params(
            "bbox must be [west, south, east, north] in degrees with west < east and south < north",
        ))
    }
}

fn round6(x: f64) -> f64 {
    (x * 1e6).round() / 1e6
}

/// Milliseconds since the Unix epoch.
pub fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn io(e: std::io::Error, what: &Path) -> ApiError {
    ApiError::internal(format!("{}: {e}", what.display()))
}

/// Write `bytes` to `path` atomically (temporary sibling, then rename).
pub fn write_atomic(path: &Path, bytes: &[u8]) -> Result<(), ApiError> {
    let dir = path.parent().ok_or_else(|| ApiError::internal("path without parent"))?;
    std::fs::create_dir_all(dir).map_err(|e| io(e, dir))?;
    let tmp = dir.join(format!(
        ".{}.tmp-{}",
        path.file_name().and_then(|n| n.to_str()).unwrap_or("file"),
        std::process::id()
    ));
    std::fs::write(&tmp, bytes).map_err(|e| io(e, &tmp))?;
    std::fs::rename(&tmp, path).map_err(|e| io(e, path))
}

fn write_json<T: Serialize>(path: &Path, v: &T, pretty: bool) -> Result<(), ApiError> {
    let mut bytes = if pretty {
        serde_json::to_vec_pretty(v)
    } else {
        serde_json::to_vec(v)
    }
    .map_err(|e| ApiError::internal(e.to_string()))?;
    bytes.push(b'\n');
    write_atomic(path, &bytes)
}

fn read_json<T: DeserializeOwned>(path: &Path) -> Option<T> {
    let bytes = std::fs::read(path).ok()?;
    serde_json::from_slice(&bytes).ok()
}

/// Build the `Area` record for layers about to be written.
pub fn area_record(
    id: &str,
    name: &str,
    bbox: &Bounds,
    source: AreaSource,
    fetched_at: i64,
    layers: &Layers,
    attribution: &str,
) -> Area {
    let name: String = name.chars().take(60).collect();
    Area {
        id: id.to_string(),
        name,
        bbox: to_bbox(bbox),
        source,
        fetched_at,
        counts: Some(AreaCounts {
            buildings: Some(layers.buildings.len() as i64),
            roads: Some(layers.roads.len() as i64),
            water: Some(layers.water.len() as i64),
            green: Some(layers.green.len() as i64),
        }),
        layers: vec![
            AreaLayersItem::Buildings,
            AreaLayersItem::Roads,
            AreaLayersItem::Water,
            AreaLayersItem::Green,
        ],
        attribution: attribution.to_string(),
    }
}

/// Write an area directory (`meta.json` + four layer files) into `dir`, replacing an existing one as a
/// whole: the new directory is complete before the old one goes.
pub fn write_area_dir(dir: &Path, area: &Area, layers: &Layers) -> Result<(), ApiError> {
    let parent = dir
        .parent()
        .ok_or_else(|| ApiError::internal("area dir without parent"))?;
    std::fs::create_dir_all(parent).map_err(|e| io(e, parent))?;
    let tmp = parent.join(format!(".{}.tmp-{}", area.id, std::process::id()));
    let _ = std::fs::remove_dir_all(&tmp);
    std::fs::create_dir_all(&tmp).map_err(|e| io(e, &tmp))?;
    for (name, feats) in layers.iter() {
        let bytes = serde_json::to_vec(&Layers::collection(feats)).map_err(|e| ApiError::internal(e.to_string()))?;
        let p = tmp.join(format!("{name}.geojson"));
        std::fs::write(&p, [bytes.as_slice(), b"\n"].concat()).map_err(|e| io(e, &p))?;
    }
    write_json(&tmp.join("meta.json"), area, true)?;
    if dir.exists() {
        let old = parent.join(format!(".{}.old-{}", area.id, std::process::id()));
        std::fs::rename(dir, &old).map_err(|e| io(e, dir))?;
        std::fs::rename(&tmp, dir).map_err(|e| io(e, dir))?;
        let _ = std::fs::remove_dir_all(&old);
    } else {
        std::fs::rename(&tmp, dir).map_err(|e| io(e, dir))?;
    }
    Ok(())
}

/// Cached areas and imported models on disk.
pub struct Store {
    paths: Paths,
}

impl Store {
    pub fn new(paths: Paths) -> Store {
        Store { paths }
    }

    pub fn paths(&self) -> &Paths {
        &self.paths
    }

    /// `meta.json` of one area.
    pub fn area(&self, id: &str) -> Option<Area> {
        read_json(&self.paths.area_dir(id).join("meta.json"))
    }

    /// Every area with a readable `meta.json`, sorted by id.
    pub fn areas(&self) -> Vec<Area> {
        list_dir_meta(&self.paths.areas_dir())
    }

    /// Write an area and refresh `areas/index.json`.
    pub fn put_area(&self, area: &Area, layers: &Layers) -> Result<(), ApiError> {
        if !valid_id(&area.id) {
            return Err(ApiError::invalid_params(format!("\"{}\" is not a valid id", area.id)));
        }
        write_area_dir(&self.paths.area_dir(&area.id), area, layers)?;
        self.write_area_index()
    }

    /// Delete an area.
    pub fn remove_area(&self, id: &str) -> Result<(), ApiError> {
        let dir = self.paths.area_dir(id);
        if !valid_id(id) || !dir.join("meta.json").exists() {
            return Err(ApiError::not_found("area", id));
        }
        std::fs::remove_dir_all(&dir).map_err(|e| io(e, &dir))?;
        self.write_area_index()
    }

    fn write_area_index(&self) -> Result<(), ApiError> {
        write_json(&self.paths.areas_index(), &self.areas(), true)
    }

    /// `meta.json` of one model.
    pub fn model(&self, id: &str) -> Option<ModelAsset> {
        read_json(&self.paths.model_dir(id).join("meta.json"))
    }

    /// Every model, sorted by id.
    pub fn models(&self) -> Vec<ModelAsset> {
        list_dir_meta(&self.paths.models_dir())
    }

    /// Write a model directory and refresh `models/index.json`.
    pub fn put_model(&self, asset: &ModelAsset, obj: &str, mtl: Option<&str>) -> Result<(), ApiError> {
        write_model_dir(&self.paths.model_dir(&asset.id), asset, obj, mtl)?;
        write_json(&self.paths.models_index(), &self.models(), true)
    }

    /// Delete a model.
    pub fn remove_model(&self, id: &str) -> Result<(), ApiError> {
        let dir = self.paths.model_dir(id);
        if !valid_id(id) || !dir.join("meta.json").exists() {
            return Err(ApiError::not_found("model", id));
        }
        std::fs::remove_dir_all(&dir).map_err(|e| io(e, &dir))?;
        write_json(&self.paths.models_index(), &self.models(), true)
    }

    /// A free id: `base` itself, else `base-2`, `base-3`, …
    pub fn free_id(&self, base: &str, taken: impl Fn(&str) -> bool) -> String {
        if !taken(base) {
            return base.to_string();
        }
        for n in 2.. {
            let suffix = format!("-{n}");
            let stem: String = base.chars().take(40 - suffix.len()).collect();
            let id = format!("{}{suffix}", stem.trim_end_matches('-'));
            if !taken(&id) {
                return id;
            }
        }
        unreachable!()
    }
}

/// Write a model directory (`model.obj`, optional `model.mtl`, `meta.json`) atomically as a whole.
pub fn write_model_dir(dir: &Path, asset: &ModelAsset, obj: &str, mtl: Option<&str>) -> Result<(), ApiError> {
    let parent = dir
        .parent()
        .ok_or_else(|| ApiError::internal("model dir without parent"))?;
    std::fs::create_dir_all(parent).map_err(|e| io(e, parent))?;
    let tmp = parent.join(format!(".{}.tmp-{}", asset.id, std::process::id()));
    let _ = std::fs::remove_dir_all(&tmp);
    std::fs::create_dir_all(&tmp).map_err(|e| io(e, &tmp))?;
    std::fs::write(tmp.join("model.obj"), obj).map_err(|e| io(e, &tmp))?;
    if let Some(m) = mtl {
        std::fs::write(tmp.join("model.mtl"), m).map_err(|e| io(e, &tmp))?;
    }
    write_json(&tmp.join("meta.json"), asset, true)?;
    if dir.exists() {
        std::fs::remove_dir_all(dir).map_err(|e| io(e, dir))?;
    }
    std::fs::rename(&tmp, dir).map_err(|e| io(e, dir))
}

fn list_dir_meta<T: DeserializeOwned>(dir: &Path) -> Vec<T> {
    let mut names: Vec<PathBuf> = std::fs::read_dir(dir)
        .map(|rd| {
            rd.flatten()
                .map(|e| e.path())
                .filter(|p| p.is_dir() && p.file_name().and_then(|n| n.to_str()).map(valid_id).unwrap_or(false))
                .collect()
        })
        .unwrap_or_default();
    names.sort();
    names.iter().filter_map(|p| read_json(&p.join("meta.json"))).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn slugs() {
        assert_eq!(slug("Newcastle upon Tyne").as_deref(), Some("newcastle-upon-tyne"));
        assert_eq!(slug("  !!  ").as_deref(), None);
        assert_eq!(slug("Çay Bahçesi 2").as_deref(), Some("ay-bah-esi-2"));
        assert!(valid_id(&slug(&"x".repeat(80)).unwrap()));
    }

    #[test]
    fn km2() {
        // 1 km half-side square: 4 km², within a percent.
        let b = bbox_around(54.97, -1.61, 1000.0);
        let a = bbox_km2(&b);
        assert!((a - 4.0).abs() < 0.04, "{a}");
    }
}
