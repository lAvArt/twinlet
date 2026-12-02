// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT

//! The map data service (work package 4): OpenStreetMap areas from the Overpass API or a local
//! extract, place search through Nominatim, and simple OBJ model import. It implements the control
//! methods in `twinlet_proto::api::GEO_SERVICE_METHODS` behind the `Service` trait, and `twinlet geo
//! …` for developers (`cli`).
//!
//! Network manners and the on-disk layout are in `docs/design/01-architecture.md` § OpenStreetMap
//! pipeline and `04-data-model.md` § On disk; the layer format and height rule are
//! `contracts/viewer/layers.schema.json`.

pub mod city;
pub mod cli;
pub mod config;
pub mod layers;
pub mod net;
pub mod obj;
pub mod osm;
pub mod pbf;
pub mod readers;
pub mod store;

use std::path::{Path, PathBuf};
use std::process::ExitCode;
use std::sync::Arc;

use serde_json::Value;
use tokio::sync::broadcast;
use twinlet_proto::api::{
    GEO_SERVICE_METHODS, JobKind, MapChangedNotification, MapChangedNotificationWhat, MapFetchAreaParams,
    MapFetchAreaResult, MapImportExtractParams, MapImportExtractResult, MapRemoveAreaParams, MapRemoveAreaResult,
    MapSearchParams, MapSearchResult, MapSearchResultResultsItem, ModelImportParams, ModelImportParamsUpAxis,
    ModelImportResult, ModelRemoveDone, ModelRemoveParams, ModelRemoveResult, Notification, method,
};
use twinlet_proto::model::{AreaSource, ModelAsset, ModelAssetUpAxis};
use twinlet_proto::service::{NOTIFICATION_CAPACITY, typed};
use twinlet_proto::{ApiError, Approvable, CallCtx, Env, ErrorCode, Service, async_trait};

use crate::config::{GeoOptions, OSM_ATTRIBUTION};
use crate::layers::Bounds;
use crate::net::{Cache, Net, overpass_query, parse_nominatim};
use crate::store::{Store, area_record, bbox_around, bbox_km2, from_bbox, now_ms, slug, to_bbox, valid_id};

/// Create the geo service. Options come from `config.toml` `[map]` on every call, so a changed
/// setting applies without restarting the daemon.
pub fn service(env: Arc<Env>) -> impl Service + 'static {
    GeoService::new(env, None)
}

/// The geo service. Public so tests and the CLI can inject options (local fake servers, short
/// back-off).
pub struct GeoService {
    env: Arc<Env>,
    store: Store,
    net: Net,
    fixed: Option<GeoOptions>,
    tx: broadcast::Sender<Notification>,
}

impl GeoService {
    /// `fixed`: use these options instead of reading `config.toml`.
    pub fn new(env: Arc<Env>, fixed: Option<GeoOptions>) -> GeoService {
        let base = fixed.clone().unwrap_or_else(|| GeoOptions::defaults(env.version));
        let net = Net::new(&base).expect("the HTTP client builds (no network is used to build it)");
        let (tx, _) = broadcast::channel(NOTIFICATION_CAPACITY);
        GeoService {
            store: Store::new(env.paths.clone()),
            env,
            net,
            fixed,
            tx,
        }
    }

    /// Options in force for this call.
    pub fn options(&self) -> GeoOptions {
        if let Some(o) = &self.fixed {
            return o.clone();
        }
        let text = std::fs::read_to_string(self.env.paths.config_file()).unwrap_or_default();
        GeoOptions::from_config_text(self.env.version, &text)
    }

    /// The on-disk store.
    pub fn store(&self) -> &Store {
        &self.store
    }

    fn changed(&self, what: MapChangedNotificationWhat) {
        let _ = self.tx.send(Notification::MapChanged(MapChangedNotification { what }));
    }

    fn require_network(&self, opts: &GeoOptions) -> Result<(), ApiError> {
        self.env.require_network()?;
        if !opts.network {
            return Err(ApiError::network_disabled());
        }
        Ok(())
    }

    /// `map.fetch_area`.
    pub async fn fetch_area(&self, p: MapFetchAreaParams, ctx: &CallCtx) -> Result<MapFetchAreaResult, ApiError> {
        let opts = self.options();
        let bounds: Bounds = match (&p.bbox, &p.center) {
            (Some(b), _) => from_bbox(b)?,
            (None, Some(c)) => {
                if !(-85.0..=85.0).contains(&c.lat) || !(-180.0..=180.0).contains(&c.lon) {
                    return Err(ApiError::invalid_params(
                        "center is outside the map (lat -85..85, lon -180..180)",
                    ));
                }
                let r = p.radius_m.unwrap_or(400.0);
                if !(50.0..=1200.0).contains(&r) {
                    return Err(ApiError::invalid_params("radius_m must be between 50 and 1200"));
                }
                bbox_around(c.lat, c.lon, r)
            }
            (None, None) => return Err(ApiError::invalid_params("give either center (with radius_m) or bbox")),
        };
        let km2 = bbox_km2(&bounds);
        if km2 > opts.max_area_km2 {
            return Err(ApiError::new(ErrorCode::AreaTooLarge)
                .with("km2", (km2 * 100.0).round() / 100.0)
                .with("limit_km2", opts.max_area_km2));
        }
        let name = p.name.clone().unwrap_or_else(|| {
            let c = [(bounds[1] + bounds[3]) / 2.0, (bounds[0] + bounds[2]) / 2.0];
            format!("Area near {:.4}, {:.4}", c[0], c[1])
        });
        let id = match &p.id {
            Some(id) => checked_id(id)?,
            None => slug(&name).unwrap_or_else(|| format!("area-{}", &net::cache_key(&format!("{bounds:?}"))[..8])),
        };
        let refresh = p.refresh.unwrap_or(false);
        if let Some(existing) = self.store.area(&id)
            && !refresh
        {
            let same = (existing.bbox.0 - bounds[0]).abs() < 1e-5
                && (existing.bbox.1 - bounds[1]).abs() < 1e-5
                && (existing.bbox.2 - bounds[2]).abs() < 1e-5
                && (existing.bbox.3 - bounds[3]).abs() < 1e-5;
            if same {
                return Ok(MapFetchAreaResult {
                    area: existing,
                    cached: true,
                });
            }
            return Err(ApiError::already_exists("area", &id));
        }
        let query = overpass_query(&bounds);
        let cache = Cache {
            dir: self.env.paths.overpass_cache(),
        };
        let job = ctx.jobs.start(JobKind::FetchArea);
        let (raw, cached) = match (refresh, cache.get(&query)) {
            (false, Some(bytes)) => {
                job.line("Using the saved copy of this area (no download).");
                (bytes, true)
            }
            _ => {
                self.require_network(&opts)?;
                job.phase("downloading", Some(5.0));
                job.line(&format!("Asking the OpenStreetMap data server for {km2:.2} km²."));
                let bytes = self.net.overpass(&opts, &query, |msg| job.line(msg)).await?;
                cache.put(&query, &bytes);
                (bytes, false)
            }
        };
        job.phase("converting", Some(60.0));
        let data = tokio::task::spawn_blocking(move || readers::read_overpass_json(&raw))
            .await
            .map_err(|e| ApiError::internal(e.to_string()))?
            .map_err(|e| ApiError::internal(format!("the map server's answer could not be read: {e}")))?;
        let layers = layers::build(&data.candidates, Some(bounds));
        job.phase("writing", Some(90.0));
        let area = area_record(
            &id,
            &name,
            &bounds,
            AreaSource::Overpass,
            now_ms(),
            &layers,
            OSM_ATTRIBUTION,
        );
        self.store.put_area(&area, &layers)?;
        job.finish(true);
        self.changed(MapChangedNotificationWhat::Areas);
        Ok(MapFetchAreaResult { area, cached })
    }

    /// `map.import_extract`.
    pub async fn import_extract(
        &self,
        p: MapImportExtractParams,
        ctx: &CallCtx,
    ) -> Result<MapImportExtractResult, ApiError> {
        let path = PathBuf::from(&p.path);
        if !path.is_file() {
            return Err(readers::unreadable(&path, "no such file"));
        }
        let clip = p.bbox.as_ref().map(from_bbox).transpose()?;
        let stem = file_stem(&path);
        let name = p.name.clone().unwrap_or_else(|| stem.clone());
        let id = match &p.id {
            Some(id) => {
                let id = checked_id(id)?;
                if self.store.area(&id).is_some() {
                    return Err(ApiError::already_exists("area", &id));
                }
                id
            }
            None => {
                let base = slug(&name).unwrap_or_else(|| "area".into());
                self.store.free_id(&base, |i| self.store.area(i).is_some())
            }
        };
        let job = ctx.jobs.start(JobKind::Import);
        job.phase("reading", Some(10.0));
        let read_path = path.clone();
        let data = tokio::task::spawn_blocking(move || readers::read_file(&read_path))
            .await
            .map_err(|e| ApiError::internal(e.to_string()))??;
        job.phase("converting", Some(60.0));
        let layers = layers::build(&data.candidates, clip);
        let bounds = match clip.or_else(|| layers.bounds()) {
            Some(b) if layers.iter().iter().any(|(_, f)| !f.is_empty()) => b,
            _ => {
                return Err(readers::unreadable(
                    &path,
                    "no buildings, roads, water or green areas were found (inside the bbox, if one was given)",
                ));
            }
        };
        let area = area_record(
            &id,
            &name,
            &bounds,
            AreaSource::Extract,
            now_ms(),
            &layers,
            OSM_ATTRIBUTION,
        );
        self.store.put_area(&area, &layers)?;
        job.finish(true);
        self.changed(MapChangedNotificationWhat::Areas);
        Ok(MapImportExtractResult { area })
    }

    /// `map.remove_area`.
    pub async fn remove_area(&self, p: MapRemoveAreaParams) -> Result<MapRemoveAreaResult, ApiError> {
        self.store.remove_area(&p.area_id)?;
        self.changed(MapChangedNotificationWhat::Areas);
        Ok(MapRemoveAreaResult { ok: Default::default() })
    }

    /// `map.search`.
    pub async fn search(&self, p: MapSearchParams) -> Result<MapSearchResult, ApiError> {
        let opts = self.options();
        let q = p.query.trim().to_string();
        if q.chars().count() < 2 {
            return Err(ApiError::invalid_params("query needs at least 2 characters"));
        }
        let limit = p.limit.unwrap_or(3).clamp(1, 5);
        let cache = Cache {
            dir: self.env.paths.geocode_cache(),
        };
        let key = format!("{limit}|{}", q.to_lowercase());
        let bytes = match cache.get(&key) {
            Some(b) => b,
            None => {
                let Some(endpoint) = opts.geocoder.clone() else {
                    return Err(ApiError::network_disabled());
                };
                self.require_network(&opts)?;
                let b = self.net.geocode(&opts, &endpoint, &q, limit).await?;
                cache.put(&key, &b);
                b
            }
        };
        let results = parse_nominatim(&bytes)?
            .into_iter()
            .take(limit as usize)
            .map(|(label, lat, lon, bbox)| MapSearchResultResultsItem {
                label,
                lat,
                lon,
                bbox: bbox.map(|b| to_bbox(&b)),
            })
            .collect();
        Ok(MapSearchResult {
            results,
            attribution: Some(format!("{OSM_ATTRIBUTION} (Nominatim)")),
        })
    }

    /// `model.import`.
    pub async fn model_import(&self, p: ModelImportParams, ctx: &CallCtx) -> Result<ModelImportResult, ApiError> {
        let path = PathBuf::from(&p.path);
        if !path.is_file() {
            return Err(readers::unreadable(&path, "no such file"));
        }
        let up = match p.up_axis {
            Some(ModelImportParamsUpAxis::Z) => obj::UpAxis::Z,
            _ => obj::UpAxis::Y,
        };
        let scale = p.unit_scale.unwrap_or(1.0);
        let stem = file_stem(&path);
        let name: String = p
            .name
            .clone()
            .unwrap_or_else(|| stem.clone())
            .chars()
            .take(60)
            .collect();
        let id = match &p.id {
            Some(id) => {
                let id = checked_id(id)?;
                if self.store.model(&id).is_some() {
                    return Err(ApiError::already_exists("model", &id));
                }
                id
            }
            None => {
                let base = slug(&name).unwrap_or_else(|| "model".into());
                self.store.free_id(&base, |i| self.store.model(i).is_some())
            }
        };
        let job = ctx.jobs.start(JobKind::Import);
        job.phase("reading", Some(10.0));
        let read_path = path.clone();
        let model = tokio::task::spawn_blocking(move || obj::import(&read_path, up, scale))
            .await
            .map_err(|e| ApiError::internal(e.to_string()))??;
        let asset = model_asset(&id, &name, &path, &model, up);
        let colors = model.has_colors();
        self.store
            .put_model(&asset, &model.to_obj(colors), colors.then(|| model.to_mtl()).as_deref())?;
        job.finish(true);
        self.changed(MapChangedNotificationWhat::Models);
        Ok(ModelImportResult { model: asset })
    }

    /// `model.remove` (the daemon has already removed the placements and handled approval).
    pub async fn model_remove(&self, p: ModelRemoveParams) -> Result<ModelRemoveResult, ApiError> {
        self.store.remove_model(&p.model_id)?;
        self.changed(MapChangedNotificationWhat::Models);
        Ok(Approvable::Done(ModelRemoveDone { ok: Default::default() }))
    }
}

/// The `ModelAsset` record for a converted model.
pub fn model_asset(id: &str, name: &str, source: &Path, model: &obj::Model, up: obj::UpAxis) -> ModelAsset {
    let size = model.size();
    ModelAsset {
        id: id.to_string(),
        name: name.chars().take(60).collect(),
        source_file: Some(source.display().to_string()),
        triangles: model.triangles() as i64,
        size_m: size.iter().map(|s| (s * 1000.0).round() / 1000.0).collect(),
        up_axis: match up {
            obj::UpAxis::Y => ModelAssetUpAxis::Y,
            obj::UpAxis::Z => ModelAssetUpAxis::Z,
        },
        has_colors: Some(model.has_colors()),
        imported_at: now_ms(),
    }
}

fn checked_id(id: &str) -> Result<String, ApiError> {
    if valid_id(id) {
        Ok(id.to_string())
    } else {
        Err(ApiError::invalid_params(format!(
            "\"{id}\" is not a valid id (lowercase letters, digits and dashes, up to 40)"
        )))
    }
}

fn file_stem(p: &Path) -> String {
    let name = p.file_name().and_then(|n| n.to_str()).unwrap_or("import");
    let stem = name
        .trim_end_matches(".osm.pbf")
        .trim_end_matches(".pbf")
        .trim_end_matches(".osm")
        .trim_end_matches(".geojson")
        .trim_end_matches(".json")
        .trim_end_matches(".obj");
    if stem.is_empty() {
        "import".into()
    } else {
        stem.to_string()
    }
}

#[async_trait]
impl Service for GeoService {
    fn methods(&self) -> &'static [&'static str] {
        GEO_SERVICE_METHODS
    }

    async fn call(&self, m: &str, params: Value, ctx: &CallCtx) -> Result<Value, ApiError> {
        match m {
            "map.search" => typed::<method::MapSearch, _, _>(params, |p| self.search(p)).await,
            "map.fetch_area" => typed::<method::MapFetchArea, _, _>(params, |p| self.fetch_area(p, ctx)).await,
            "map.import_extract" => {
                typed::<method::MapImportExtract, _, _>(params, |p| self.import_extract(p, ctx)).await
            }
            "map.remove_area" => typed::<method::MapRemoveArea, _, _>(params, |p| self.remove_area(p)).await,
            "model.import" => typed::<method::ModelImport, _, _>(params, |p| self.model_import(p, ctx)).await,
            "model.remove" => typed::<method::ModelRemove, _, _>(params, |p| self.model_remove(p)).await,
            other => Err(ApiError::unsupported(format!("{other} is not a geo method"))),
        }
    }

    fn notifications(&self) -> broadcast::Receiver<Notification> {
        self.tx.subscribe()
    }
}

/// `twinlet geo …` (full argv; `args[0]` is the program).
pub async fn main(args: Vec<String>) -> ExitCode {
    cli::run(args).await
}
