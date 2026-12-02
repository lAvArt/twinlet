// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT

//! `twinlet geo …`: developer subcommands. The bundled demo area and model are built with `convert`
//! and `import-obj`, so they come out of exactly the code the service runs.
//!
//! ```text
//! twinlet geo convert <file> --out <dir> [--id ID] [--name NAME] [--bbox W,S,E,N] [--source bundled]
//!                            [--attribution TEXT] [--fetched-at UNIX_MS]
//! twinlet geo import-obj <file.obj> --out <dir> [--id ID] [--name NAME] [--up y|z] [--scale K]
//! twinlet geo query --bbox W,S,E,N          # print the Overpass query for a box (no network)
//! twinlet geo call <method> ['<json params>']   # run one geo control method in-process
//! twinlet geo city fetch <raw-dir>              # download the city demo's recorded day (network, polite)
//! twinlet geo city list <raw-dir>               # brokers: listed, reporting that day, kept (no network)
//! twinlet geo city pack <raw-dir> --out <city-pack.json>
//! twinlet geo city workspace <city-pack.json> --out <dir>   # the folder `workspace.import` loads
//! ```

use std::path::PathBuf;
use std::process::ExitCode;
use std::sync::Arc;

use clap::{Parser, Subcommand};
use serde_json::Value;
use twinlet_proto::model::AreaSource;
use twinlet_proto::{ApiError, CallCtx, Env, Service};

use crate::config::OSM_ATTRIBUTION;
use crate::layers::Bounds;
use crate::store::{area_record, now_ms, slug, valid_id, write_area_dir, write_model_dir};
use crate::{GeoService, layers, model_asset, net, obj, readers};

#[derive(Parser, Debug)]
#[command(
    name = "twinlet geo",
    about = "Map data: OpenStreetMap areas and OBJ models (developer commands)."
)]
struct Cli {
    #[command(subcommand)]
    cmd: Cmd,
}

#[derive(Subcommand, Debug)]
enum Cmd {
    /// Convert an Overpass JSON, .osm, .osm.pbf or GeoJSON file into an area directory.
    Convert {
        input: PathBuf,
        #[arg(long)]
        out: PathBuf,
        #[arg(long)]
        id: Option<String>,
        #[arg(long)]
        name: Option<String>,
        /// west,south,east,north
        #[arg(long, value_parser = parse_bbox)]
        bbox: Option<Bounds>,
        /// overpass, extract or bundled
        #[arg(long, default_value = "extract")]
        source: String,
        #[arg(long)]
        attribution: Option<String>,
        /// Unix milliseconds recorded as `fetched_at` (default: now).
        #[arg(long)]
        fetched_at: Option<i64>,
        /// Leave out roads of this class (major, minor, path, rail); repeatable. Used to trim the
        /// bundled demo under the marketplace scanner's 512 KiB-per-file limit.
        #[arg(long)]
        drop_road_class: Vec<String>,
        /// Round coordinates to this many decimals (at most 7, the contract's precision).
        #[arg(long, default_value_t = 7)]
        decimals: u32,
    },
    /// Convert an OBJ file into a model directory.
    ImportObj {
        input: PathBuf,
        #[arg(long)]
        out: PathBuf,
        #[arg(long)]
        id: Option<String>,
        #[arg(long)]
        name: Option<String>,
        #[arg(long, default_value = "y")]
        up: String,
        #[arg(long, default_value_t = 1.0)]
        scale: f64,
        /// Unix milliseconds recorded as `imported_at` (default: now).
        #[arg(long)]
        imported_at: Option<i64>,
    },
    /// Print the Overpass query for a box.
    Query {
        #[arg(long, value_parser = parse_bbox)]
        bbox: Bounds,
    },
    /// Run one geo control-API method with the environment's TWINLET_HOME / XDG paths.
    Call { method: String, params: Option<String> },
    /// The Newcastle city demo (see `demo/city/README.md`).
    #[command(subcommand)]
    City(CityCmd),
}

#[derive(Subcommand, Debug)]
enum CityCmd {
    /// Download the sensor list and the recorded day into <raw> (only what is missing; one request at a time).
    Fetch {
        raw: PathBuf,
        /// API base (default: the public API, or TWINLET_OBSERVATORY_API).
        #[arg(long)]
        api: Option<String>,
    },
    /// Print the broker inventory of a raw directory: listed, reporting that day, kept.
    List { raw: PathBuf },
    /// Build the compact city pack from a raw directory.
    Pack {
        raw: PathBuf,
        #[arg(long)]
        out: PathBuf,
    },
    /// Write the workspace folder (workspace.json + replay/*.csv) from a city pack.
    Workspace {
        pack: PathBuf,
        #[arg(long)]
        out: PathBuf,
    },
}

fn parse_bbox(s: &str) -> Result<Bounds, String> {
    let v: Vec<f64> = s
        .split(',')
        .map(|x| x.trim().parse::<f64>().map_err(|e| e.to_string()))
        .collect::<Result<_, _>>()?;
    if v.len() != 4 || v[0] >= v[2] || v[1] >= v[3] {
        return Err("expected west,south,east,north".into());
    }
    Ok([v[0], v[1], v[2], v[3]])
}

fn round_coords(v: &mut Value, k: f64) {
    match v {
        Value::Number(n) => {
            if let Some(x) = n.as_f64() {
                *v = serde_json::json!((x * k).round() / k);
            }
        }
        Value::Array(a) => a.iter_mut().for_each(|x| round_coords(x, k)),
        _ => {}
    }
}

fn fail(e: ApiError) -> ExitCode {
    eprintln!("twinlet geo: {}\n  {}", e.message(), e.hint());
    ExitCode::FAILURE
}

/// Entry point: `args` is the full argv (`twinlet geo …`).
pub async fn run(args: Vec<String>) -> ExitCode {
    let mut argv: Vec<String> = args.into_iter().skip(1).collect();
    if argv.first().map(String::as_str) != Some("geo") {
        argv.insert(0, "geo".into());
    }
    argv[0] = "twinlet geo".into();
    let cli = match Cli::try_parse_from(&argv) {
        Ok(c) => c,
        Err(e) => {
            let _ = e.print();
            return if e.use_stderr() {
                ExitCode::from(2)
            } else {
                ExitCode::SUCCESS
            };
        }
    };
    match cli.cmd {
        Cmd::City(c) => city(c).await,
        Cmd::Convert {
            input,
            out,
            id,
            name,
            bbox,
            source,
            attribution,
            fetched_at,
            drop_road_class,
            decimals,
        } => {
            let source = match source.as_str() {
                "overpass" => AreaSource::Overpass,
                "bundled" => AreaSource::Bundled,
                "extract" => AreaSource::Extract,
                other => return fail(ApiError::invalid_params(format!("unknown source {other}"))),
            };
            let data = match readers::read_file(&input) {
                Ok(d) => d,
                Err(e) => return fail(e),
            };
            let mut layers = layers::build(&data.candidates, bbox);
            layers.roads.retain(|f| {
                let class = f["properties"]["class"].as_str().unwrap_or("");
                !drop_road_class.iter().any(|d| d == class)
            });
            if decimals < 7 {
                let k = 10f64.powi(decimals as i32);
                for (_, feats) in [
                    (0, &mut layers.buildings),
                    (1, &mut layers.roads),
                    (2, &mut layers.water),
                    (3, &mut layers.green),
                ] {
                    for f in feats.iter_mut() {
                        round_coords(&mut f["geometry"]["coordinates"], k);
                    }
                }
            }
            let Some(bounds) = bbox.or_else(|| layers.bounds()) else {
                return fail(readers::unreadable(&input, "nothing to draw was found"));
            };
            let name = name.unwrap_or_else(|| input.file_stem().and_then(|s| s.to_str()).unwrap_or("area").to_string());
            let id = id.or_else(|| slug(&name)).unwrap_or_else(|| "area".into());
            if !valid_id(&id) {
                return fail(ApiError::invalid_params(format!("\"{id}\" is not a valid id")));
            }
            let attribution = attribution.unwrap_or_else(|| OSM_ATTRIBUTION.to_string());
            let area = area_record(
                &id,
                &name,
                &bounds,
                source,
                fetched_at.unwrap_or_else(now_ms),
                &layers,
                &attribution,
            );
            if let Err(e) = write_area_dir(&out, &area, &layers) {
                return fail(e);
            }
            println!("{}", serde_json::to_string_pretty(&area).unwrap_or_default());
            ExitCode::SUCCESS
        }
        Cmd::ImportObj {
            input,
            out,
            id,
            name,
            up,
            scale,
            imported_at,
        } => {
            let up = if up == "z" { obj::UpAxis::Z } else { obj::UpAxis::Y };
            let model = match obj::import(&input, up, scale) {
                Ok(m) => m,
                Err(e) => return fail(e),
            };
            let name = name.unwrap_or_else(|| {
                input
                    .file_stem()
                    .and_then(|s| s.to_str())
                    .unwrap_or("model")
                    .to_string()
            });
            let id = id.or_else(|| slug(&name)).unwrap_or_else(|| "model".into());
            let mut asset = model_asset(&id, &name, &input, &model, up);
            // A relative source path keeps machine-specific paths out of committed files.
            asset.source_file = input.file_name().and_then(|n| n.to_str()).map(str::to_string);
            if let Some(t) = imported_at {
                asset.imported_at = t;
            }
            let colors = model.has_colors();
            if let Err(e) = write_model_dir(
                &out,
                &asset,
                &model.to_obj(colors),
                colors.then(|| model.to_mtl()).as_deref(),
            ) {
                return fail(e);
            }
            println!("{}", serde_json::to_string_pretty(&asset).unwrap_or_default());
            ExitCode::SUCCESS
        }
        Cmd::Query { bbox } => {
            println!("{}", net::overpass_query(&bbox));
            ExitCode::SUCCESS
        }
        Cmd::Call { method, params } => {
            let params: Value = match params.as_deref().map(serde_json::from_str).transpose() {
                Ok(p) => p.unwrap_or_else(|| Value::Object(Default::default())),
                Err(e) => return fail(ApiError::invalid_params(format!("params are not JSON: {e}"))),
            };
            let env = Env::from_env();
            let ctx = CallCtx::for_test(env.clone());
            let svc = GeoService::new(Arc::new(env), None);
            match svc.call(&method, params, &ctx).await {
                Ok(v) => {
                    println!("{}", serde_json::to_string_pretty(&v).unwrap_or_default());
                    ExitCode::SUCCESS
                }
                Err(e) => {
                    println!("{}", serde_json::to_string_pretty(&e.to_object()).unwrap_or_default());
                    ExitCode::FAILURE
                }
            }
        }
    }
}

async fn city(c: CityCmd) -> ExitCode {
    use crate::city;
    match c {
        CityCmd::Fetch { raw, api } => {
            let mut opts = city::FetchOptions::new(twinlet_proto::VERSION);
            if let Some(a) = api {
                opts.api = a.trim_end_matches('/').to_string();
            }
            let cancel = twinlet_proto::CancellationToken::new();
            let r = city::fetch(&opts, &raw, &cancel, |s| {
                eprintln!("[{}/{}] {}", s.done, s.total, s.line)
            })
            .await;
            match r {
                Ok(()) => ExitCode::SUCCESS,
                Err(e) => fail(e),
            }
        }
        CityCmd::List { raw } => match city::build_pack(&raw, &city::api_base()) {
            Ok(p) => {
                print!("{}", city::inventory(&p));
                ExitCode::SUCCESS
            }
            Err(e) => fail(e),
        },
        CityCmd::Pack { raw, out } => match city::build_pack(&raw, &city::api_base()) {
            Ok(p) => {
                let mut t = serde_json::to_string(&p).expect("pack serialises");
                t.push('\n');
                if let Err(e) = std::fs::write(&out, t) {
                    return fail(ApiError::internal(format!("{}: {e}", out.display())));
                }
                eprintln!("{}: {} sensors", out.display(), p.sensors.len());
                ExitCode::SUCCESS
            }
            Err(e) => fail(e),
        },
        CityCmd::Workspace { pack, out } => {
            let p: city::Pack = match std::fs::read(&pack).ok().and_then(|b| serde_json::from_slice(&b).ok()) {
                Some(p) => p,
                None => return fail(readers::unreadable(&pack, "not a city pack")),
            };
            let wf = city::workspace(&p);
            if let Err(e) = city::write_workspace(&out, &wf, &p) {
                return fail(ApiError::internal(format!("{}: {e}", out.display())));
            }
            eprintln!(
                "{}: {} devices, {} contexts, {} rules",
                out.display(),
                wf.workspace["devices"].as_array().map_or(0, Vec::len),
                wf.workspace["contexts"].as_array().map_or(0, Vec::len),
                wf.workspace["rules"].as_array().map_or(0, Vec::len)
            );
            ExitCode::SUCCESS
        }
    }
}
