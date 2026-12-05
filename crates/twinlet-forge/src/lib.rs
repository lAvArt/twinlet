// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT

//! Twinlet's toolchain side (work package 3): templates, sketches, compiling and flashing with `arduino-cli`
//! (no account, ever), board identification from the data-driven catalogue, board-support installs, SSH
//! deployment, and checksum-verified catalogue updates.
//!
//! `service(env, ports)` returns the `Service` for `twinlet_proto::api::FORGE_SERVICE_METHODS`; `ports` is the
//! serial broker's `PortLease`, through which an upload borrows the port from the monitor. `main(args)` handles
//! `twinlet forge call <method> [params]` (safe methods only) and `twinlet forge catalog update|show`.
//!
//! Approvals are the daemon's job: guarded and hardware calls (`sketch.flash`, `sketch.remove`,
//! `toolchain.install_core`, `board.identify` with `probe: reset`) reach this crate only after a person said yes.
//! For the same reason the `twinlet forge call` command refuses them.

#![warn(missing_docs)]

pub mod cli;
pub mod compile;
pub mod diagnose;
pub mod embedded;
pub mod fetch;
pub mod remote;
pub mod sketch;

use std::process::ExitCode;
use std::sync::Arc;
use std::time::Duration;

use serde_json::{Value, json};
use tokio::sync::broadcast;
use twinlet_proto::api::{
    BoardCatalogUpdateResult, BoardIdentifyDone, BoardIdentifyDoneCandidatesItem, BoardIdentifyParams,
    BoardIdentifyParamsProbe, BoardListResult, BoardListResultPlatformsItem, FORGE_SERVICE_METHODS, JobKind,
    Notification, SketchCompileParams, SketchCompileResult, SketchCreateParams, SketchCreateParamsKind,
    SketchCreateResult, SketchFlashDone, SketchFlashDoneVia, SketchFlashParams, SketchListResult, SketchReadParams,
    SketchReadResult, SketchRemoveDone, SketchRemoveParams, SketchWriteParams, SketchWriteResult, TemplateListParams,
    TemplateListParamsKind, TemplateListResult, ToolchainInstallCoreDone, ToolchainInstallCoreParams,
    ToolchainStatusResult, ToolchainStatusResultArduinoCli, ToolchainStatusResultPlatformsItem, method,
};
use twinlet_proto::model::{
    Board, BoardCandidatesItem, BoardProtocol, FlashTarget, Provision, SketchKind, TemplateKind,
};
use twinlet_proto::service::{NOTIFICATION_CAPACITY, typed};
use twinlet_proto::{
    ApiError, Approvable, CallCtx, CancellationToken, Env, ErrorCode, JobSink, NullLinkHub, PortLease, Service,
    async_trait,
};
use twinlet_serial::{ArduinoMatch, Candidate, Catalog, SerialService};

use crate::cli::{ArduinoCli, Sub};
use crate::sketch::Store;

/// Removes secrets from anything shown: tool output, diagnostics, job lines, errors.
#[derive(Debug, Clone, Default)]
pub struct Scrub {
    secrets: Vec<String>,
}

impl Scrub {
    /// Hide these values (empty and very short ones are ignored: they would blank ordinary text), also in the
    /// escaped forms they take on the way into a build or a log: as a C string literal (`twinlet_config.h`, so
    /// compiler messages quote it that way), JSON-escaped, and with only quotes or only backslashes escaped.
    pub fn new(secrets: impl IntoIterator<Item = String>) -> Scrub {
        let mut all: Vec<String> = Vec::new();
        for s in secrets.into_iter().filter(|s| s.len() >= 4) {
            let c = sketch::c_string(&s);
            let json = serde_json::to_string(&s).unwrap_or_default();
            for v in [
                c[1..c.len() - 1].to_string(),
                json.get(1..json.len().saturating_sub(1))
                    .unwrap_or_default()
                    .to_string(),
                s.replace('"', "\\\""),
                s.replace('\\', "\\\\"),
                s,
            ] {
                if !all.contains(&v) {
                    all.push(v);
                }
            }
        }
        // Longest first, so an escaped form is replaced whole before a shorter raw form could split it.
        all.sort_by_key(|s| std::cmp::Reverse(s.len()));
        Scrub { secrets: all }
    }

    /// Whether there is nothing to hide.
    pub fn is_empty(&self) -> bool {
        self.secrets.is_empty()
    }

    /// Every string inside a JSON value with every secret replaced.
    pub fn apply_json(&self, v: &mut serde_json::Value) {
        if self.secrets.is_empty() {
            return;
        }
        match v {
            serde_json::Value::String(s) => {
                if self.secrets.iter().any(|x| s.contains(x.as_str())) {
                    *s = self.apply(s);
                }
            }
            serde_json::Value::Array(a) => a.iter_mut().for_each(|x| self.apply_json(x)),
            serde_json::Value::Object(o) => o.values_mut().for_each(|x| self.apply_json(x)),
            _ => {}
        }
    }

    /// The pairing key, the OTA password derived from it, and the Wi-Fi password of a provision.
    pub fn from_provision(p: Option<&Provision>) -> Scrub {
        let Some(p) = p else { return Scrub::default() };
        let mut s = vec![p.token.clone()];
        if let Ok(k) = twinlet_proto::tlp::auth::decode_key(&p.token) {
            s.push(twinlet_proto::tlp::auth::ota_password(&k));
        }
        if let Some(w) = &p.wifi_pass {
            s.push(w.clone());
        }
        Scrub::new(s)
    }

    /// Text with every secret replaced.
    pub fn apply(&self, text: &str) -> String {
        let mut t = text.to_string();
        for s in &self.secrets {
            if t.contains(s.as_str()) {
                t = t.replace(s.as_str(), "[hidden]");
            }
        }
        t
    }
}

/// Settings read from `config.toml` (`toolchain` table).
#[derive(Debug, Clone, Default)]
pub struct ToolConfig {
    /// `toolchain.arduino_cli`.
    pub arduino_cli: Option<String>,
    /// `toolchain.additional_urls`.
    pub additional_urls: Vec<String>,
}

impl ToolConfig {
    /// Read (missing or unreadable file = defaults).
    pub fn load(env: &Env) -> ToolConfig {
        let Ok(text) = std::fs::read_to_string(env.paths.config_file()) else {
            return ToolConfig::default();
        };
        let Ok(doc) = text.parse::<toml_edit::DocumentMut>() else {
            return ToolConfig::default();
        };
        let t = doc.get("toolchain");
        ToolConfig {
            arduino_cli: t
                .and_then(|t| t.get("arduino_cli"))
                .and_then(|v| v.as_str())
                .map(str::to_string),
            additional_urls: t
                .and_then(|t| t.get("additional_urls"))
                .and_then(|v| v.as_array())
                .map(|a| a.iter().filter_map(|v| v.as_str().map(str::to_string)).collect())
                .unwrap_or_default(),
        }
    }
}

/// The forge service.
pub struct ForgeService {
    env: Arc<Env>,
    ports: Arc<dyn PortLease>,
    tx: broadcast::Sender<Notification>,
}

/// Create the forge service. `ports` lends serial ports to the uploader.
pub fn service(env: Arc<Env>, ports: Arc<dyn PortLease>) -> ForgeService {
    let (tx, _) = broadcast::channel(NOTIFICATION_CAPACITY);
    ForgeService { env, ports, tx }
}

fn cand_items(c: &[Candidate]) -> Vec<BoardIdentifyDoneCandidatesItem> {
    c.iter()
        .map(|c| BoardIdentifyDoneCandidatesItem {
            fqbn: c.fqbn.clone(),
            name: c.name.clone(),
            why: c.why.clone(),
        })
        .collect()
}

/// `matching_boards` of one address in `arduino-cli board list --json`.
pub fn arduino_matches(list: &Value, address: &str) -> Vec<ArduinoMatch> {
    list["detected_ports"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|p| p["port"]["address"].as_str() == Some(address))
        .flat_map(|p| p["matching_boards"].as_array().cloned().unwrap_or_default())
        .filter_map(|m| {
            Some(ArduinoMatch {
                fqbn: m["fqbn"].as_str()?.to_string(),
                name: m["name"].as_str().unwrap_or("").to_string(),
            })
        })
        .collect()
}

impl ForgeService {
    /// The environment.
    pub fn env(&self) -> &Arc<Env> {
        &self.env
    }

    fn store(&self) -> Store {
        Store::new(&self.env.paths)
    }

    /// The serial broker: the daemon's when `ports` is one, else a private read-only one (CLI use).
    pub fn broker(&self) -> Arc<SerialService> {
        twinlet_serial::broker_of(&self.ports).unwrap_or_else(|| twinlet_serial::service(self.env.clone()))
    }

    fn catalog(&self) -> Arc<Catalog> {
        self.broker().catalog()
    }

    /// arduino-cli if found.
    pub fn cli(&self) -> Option<ArduinoCli> {
        let cfg = ToolConfig::load(&self.env);
        cli::locate(&self.env, cfg.arduino_cli.as_deref()).map(|p| ArduinoCli::new(&self.env, p))
    }

    fn require_cli(&self) -> Result<ArduinoCli, ApiError> {
        self.cli().ok_or_else(|| ApiError::new(ErrorCode::ToolchainMissing))
    }

    /// Board indexes for a platform: the catalogue's, plus the user's configured ones.
    fn extra_urls(&self, platform: Option<&str>) -> Vec<String> {
        let mut v = ToolConfig::load(&self.env).additional_urls;
        if let Some(p) = platform
            && let Some(u) = self.catalog().platform(p).and_then(|p| p.index_url.clone())
            && !v.contains(&u)
        {
            v.push(u);
        }
        v
    }

    /// `template.list`.
    pub fn templates(&self, p: TemplateListParams) -> TemplateListResult {
        let templates = embedded::templates()
            .into_iter()
            .filter(|t| match p.kind {
                Some(TemplateListParamsKind::Arduino) => t.kind == TemplateKind::Arduino,
                Some(TemplateListParamsKind::Python) => t.kind == TemplateKind::Python,
                None => true,
            })
            .filter(|t| {
                p.board
                    .as_deref()
                    .is_none_or(|b| t.boards.iter().any(|g| embedded::glob_match(g, b)))
            })
            .collect();
        TemplateListResult { templates }
    }

    /// `sketch.compile`.
    pub async fn compile(&self, p: SketchCompileParams, ctx: &CallCtx) -> Result<SketchCompileResult, ApiError> {
        let store = self.store();
        let sketch = store.get(&p.sketch_id)?;
        let cat = self.catalog();
        let tpl_boards = sketch
            .template
            .as_ref()
            .and_then(|t| embedded::templates().into_iter().find(|x| x.id == *t))
            .map(|t| t.boards)
            .unwrap_or_default();
        // `device_id` needs the registry, which the daemon owns: it passes the device's board as `board`.
        let board = compile::check_board(&cat, p.board.as_deref().or(sketch.board.as_deref()), &tpl_boards)?;
        let cli = self.require_cli()?;
        let job = ctx.jobs.start(JobKind::Compile);
        let urls = self.extra_urls(Catalog::platform_of(&board).as_deref());
        let r = compile::compile(
            &store,
            &cli,
            &cat,
            &self.env.paths.cache_dir,
            &p.sketch_id,
            &board,
            None,
            Some(&job),
            &ctx.cancel,
            &urls,
        )
        .await;
        let ok = r.as_ref().is_ok_and(|b| b.result.ok);
        job.finish(ok);
        Ok(r?.result)
    }

    /// `sketch.flash` (forge side: `target` and `provision` already resolved by the daemon, approval obtained).
    pub async fn flash(&self, p: SketchFlashParams, ctx: &CallCtx) -> Result<SketchFlashDone, ApiError> {
        let started = std::time::Instant::now();
        let target = p.target.clone().ok_or_else(|| {
            ApiError::invalid_params(
                "target is missing: call sketch_flash through the Twinlet service, which resolves the device and asks for approval",
            )
        })?;
        let store = self.store();
        let sketch = store.get(&p.sketch_id)?;
        let provision = p.provision.as_ref();
        let scrub = Scrub::from_provision(provision);
        let job = ctx.jobs.start(JobKind::Flash);
        let r = async {
            match target {
                FlashTarget::Serial(t) => {
                    let cat = self.catalog();
                    let board = compile::check_board(&cat, Some(&t.board), &[])?;
                    let cli = self.require_cli()?;
                    let urls = self.extra_urls(Catalog::platform_of(&board).as_deref());
                    let built = compile::compile(
                        &store,
                        &cli,
                        &cat,
                        &self.env.paths.cache_dir,
                        &p.sketch_id,
                        &board,
                        provision,
                        Some(&job),
                        &ctx.cancel,
                        &urls,
                    )
                    .await?;
                    if !built.result.ok {
                        return Err(diagnose::compile_failed(
                            &built.result.diagnostics,
                            "the sketch did not compile",
                        ));
                    }
                    let build = built.result.build.clone().unwrap_or_default();
                    job.phase("taking the port from the monitor", None);
                    let since = twinlet_serial::broker_of(&self.ports).and_then(|b| b.last_seq(&t.port));
                    let lease = self.ports.release(&t.port).await?;
                    job.phase("uploading", Some(0.0));
                    let args = vec![
                        "--fqbn".into(),
                        board.clone(),
                        "--port".into(),
                        lease.upload_path().to_string(),
                        "--input-dir".into(),
                        built.out_dir.display().to_string(),
                        "--no-color".into(),
                        built.src_dir.display().to_string(),
                    ];
                    let o = cli
                        .run(
                            Sub::Upload,
                            &args,
                            Some(&job),
                            &ctx.cancel,
                            Duration::from_secs(600),
                            &scrub,
                        )
                        .await;
                    // Give the port back before anything else: the monitor reopens it (following a re-enumerated
                    // native-USB board to its new node) whether the upload worked or not.
                    drop(lease);
                    let o = o?;
                    let tail = scrub.apply(&format!("{}{}", o.stdout, o.stderr));
                    if !o.ok() {
                        return Err(diagnose::upload_error(&tail, &t.port));
                    }
                    let wait = p.wait_online_s.unwrap_or(30.0).clamp(0.0, 120.0);
                    let online = match twinlet_serial::broker_of(&self.ports) {
                        Some(b) if wait > 0.0 => {
                            job.phase("waiting for the board to say hello", None);
                            b.wait_for_build(&t.port, &build, since, Duration::from_secs_f64(wait))
                                .await
                        }
                        _ => false,
                    };
                    Ok(SketchFlashDone {
                        ok: true,
                        build,
                        via: SketchFlashDoneVia::Serial,
                        online,
                        output_tail: Some(tail_lines(&tail, 15)),
                        elapsed_s: Some(started.elapsed().as_secs_f64()),
                    })
                }
                FlashTarget::Ota(t) => {
                    let cat = self.catalog();
                    let board = compile::check_board(&cat, Some(&t.board), &[])?;
                    let prov = provision.ok_or_else(|| {
                        ApiError::invalid_params("an over-the-air update needs the device's provision (pairing key)")
                    })?;
                    let key = twinlet_proto::tlp::auth::decode_key(&prov.token)
                        .map_err(|e| ApiError::invalid_params(e.to_string()))?;
                    let cli = self.require_cli()?;
                    let urls = self.extra_urls(Catalog::platform_of(&board).as_deref());
                    let built = compile::compile(
                        &store,
                        &cli,
                        &cat,
                        &self.env.paths.cache_dir,
                        &p.sketch_id,
                        &board,
                        provision,
                        Some(&job),
                        &ctx.cancel,
                        &urls,
                    )
                    .await?;
                    if !built.result.ok {
                        return Err(diagnose::compile_failed(
                            &built.result.diagnostics,
                            "the sketch did not compile",
                        ));
                    }
                    job.phase("uploading over the network", Some(0.0));
                    let args = vec![
                        "--fqbn".into(),
                        board.clone(),
                        "--port".into(),
                        t.address.clone(),
                        "--protocol".into(),
                        "network".into(),
                        "--upload-field".into(),
                        format!("password={}", twinlet_proto::tlp::auth::ota_password(&key)),
                        "--input-dir".into(),
                        built.out_dir.display().to_string(),
                        "--no-color".into(),
                        built.src_dir.display().to_string(),
                    ];
                    let o = cli
                        .run(
                            Sub::Upload,
                            &args,
                            Some(&job),
                            &ctx.cancel,
                            Duration::from_secs(600),
                            &scrub,
                        )
                        .await?;
                    let tail = scrub.apply(&format!("{}{}", o.stdout, o.stderr));
                    if !o.ok() {
                        return Err(diagnose::upload_error(&tail, &t.address));
                    }
                    Ok(SketchFlashDone {
                        ok: true,
                        build: built.result.build.unwrap_or_default(),
                        via: SketchFlashDoneVia::Ota,
                        online: false,
                        output_tail: Some(tail_lines(&tail, 15)),
                        elapsed_s: Some(started.elapsed().as_secs_f64()),
                    })
                }
                FlashTarget::Ssh(t) => {
                    if sketch.kind != SketchKind::Python {
                        return Err(ApiError::invalid_params(format!(
                            "{} is an Arduino sketch; only Python scripts deploy over SSH",
                            p.sketch_id
                        )));
                    }
                    let main = Store::main_file(&p.sketch_id, SketchKind::Python);
                    let script = std::fs::read(store.dir(&p.sketch_id).join(&main))
                        .map_err(|_| ApiError::not_found("file", &main))?;
                    let sources = store.sources(&p.sketch_id)?;
                    let build = compile::build_hash("linux", &sources);
                    let cfg = compile::build_config(&p.sketch_id, &build, provision);
                    let cfg_json =
                        serde_json::to_vec_pretty(&cfg.json()).map_err(|e| ApiError::internal(e.to_string()))?;
                    job.phase("copying to the device", None);
                    let dir = t.remote_dir.clone().unwrap_or_else(|| "~/.twinlet".into());
                    let log = remote::deploy(&t.target, &dir, &script, embedded::python_library(), &cfg_json).await?;
                    Ok(SketchFlashDone {
                        ok: true,
                        build,
                        via: SketchFlashDoneVia::Ssh,
                        online: false,
                        output_tail: Some(scrub.apply(&log)),
                        elapsed_s: Some(started.elapsed().as_secs_f64()),
                    })
                }
            }
        }
        .await;
        job.finish(r.is_ok());
        r.map_err(|e| scrub_error(e, &scrub))
    }

    /// `board.list`.
    pub async fn board_list(&self) -> Result<BoardListResult, ApiError> {
        let broker = self.broker();
        let cat = broker.catalog();
        let cli = self.cli();
        let (installed, list) = match &cli {
            Some(c) => (
                c.installed_platforms().await.unwrap_or_default(),
                c.board_list().await.unwrap_or_default(),
            ),
            None => (Vec::new(), Value::Null),
        };
        let has_core =
            |fqbn: &str| Catalog::platform_of(fqbn).is_some_and(|p| installed.iter().any(|(id, _, _)| *id == p));
        let mut connected = Vec::new();
        for port in broker.port_list(false) {
            let cands: Vec<Candidate> = port
                .candidates
                .clone()
                .unwrap_or_default()
                .into_iter()
                .map(|c| Candidate {
                    fqbn: c.fqbn,
                    name: c.name,
                    why: c.why,
                })
                .collect();
            let merged = cat.merge_arduino_matches(&cands, &arduino_matches(&list, &port.port));
            let fqbn = (merged.len() == 1).then(|| merged[0].fqbn.clone());
            let name = match &fqbn {
                Some(f) => cat.board_name(f),
                None => port
                    .board_guess
                    .clone()
                    .or(port.chip.clone())
                    .unwrap_or_else(|| "Unknown board".into()),
            };
            let platform = fqbn
                .as_deref()
                .or(merged.first().map(|c| c.fqbn.as_str()))
                .and_then(Catalog::platform_of);
            connected.push(Board {
                core_installed: fqbn
                    .as_deref()
                    .or(merged.first().map(|c| c.fqbn.as_str()))
                    .is_some_and(has_core),
                fqbn,
                candidates: Some(
                    merged
                        .iter()
                        .map(|c| BoardCandidatesItem {
                            fqbn: c.fqbn.clone(),
                            name: c.name.clone(),
                            why: c.why.clone(),
                        })
                        .collect(),
                ),
                name,
                port: Some(port.port.clone()),
                protocol: BoardProtocol::Serial,
                address: None,
                platform,
            });
        }
        for p in list["detected_ports"].as_array().into_iter().flatten() {
            if p["port"]["protocol"].as_str() != Some("network") {
                continue;
            }
            let addr = p["port"]["address"].as_str().unwrap_or("").to_string();
            let matches = arduino_matches(&list, &addr);
            let exact: Vec<&ArduinoMatch> = matches.iter().filter(|m| cat.is_exact(&m.fqbn)).collect();
            let fqbn = (exact.len() == 1).then(|| exact[0].fqbn.clone());
            connected.push(Board {
                core_installed: fqbn.as_deref().is_some_and(has_core),
                name: exact
                    .first()
                    .map(|m| m.name.clone())
                    .unwrap_or_else(|| format!("Network board at {addr}")),
                platform: fqbn.as_deref().and_then(Catalog::platform_of),
                fqbn,
                candidates: Some(
                    exact
                        .iter()
                        .map(|m| BoardCandidatesItem {
                            fqbn: m.fqbn.clone(),
                            name: m.name.clone(),
                            why: Some("arduino-cli (network)".into()),
                        })
                        .collect(),
                ),
                port: None,
                protocol: BoardProtocol::Network,
                address: Some(addr),
            });
        }
        Ok(BoardListResult {
            connected,
            platforms: installed
                .into_iter()
                .map(|(id, version, name)| BoardListResultPlatformsItem { id, version, name })
                .collect(),
        })
    }

    /// `board.identify`.
    pub async fn identify(&self, p: BoardIdentifyParams) -> Result<BoardIdentifyDone, ApiError> {
        let broker = self.broker();
        let reset = p.probe == Some(BoardIdentifyParamsProbe::Reset);
        let id = broker.identify(&p.port, reset).await?;
        let cat = broker.catalog();
        let mut evidence = id.evidence.clone();
        let mut cands = id.candidates.clone();
        if id.chip.is_none()
            && let Some(cli) = self.cli()
            && let Ok(list) = cli.board_list().await
        {
            let m = arduino_matches(&list, &id.port);
            if !m.is_empty() {
                evidence.push(format!(
                    "arduino-cli matched: {}",
                    m.iter().map(|x| x.name.as_str()).collect::<Vec<_>>().join(", ")
                ));
                cands = cat.merge_arduino_matches(&cands, &m);
            }
        }
        let fqbn = (cands.len() == 1).then(|| cands[0].fqbn.clone());
        if cands.len() > 1 {
            evidence.push("more than one board fits: ask the user which one it is".into());
        }
        Ok(BoardIdentifyDone {
            port: id.port,
            chip: id.chip,
            fqbn,
            candidates: cand_items(&cands),
            evidence,
        })
    }

    /// `toolchain.status`.
    pub async fn toolchain_status(&self) -> Result<ToolchainStatusResult, ApiError> {
        let (arduino_cli, platforms) = match self.cli() {
            Some(c) => {
                let v = c.version().await.ok();
                let plats = c.installed_platforms().await.unwrap_or_default();
                (
                    v.map(|version| ToolchainStatusResultArduinoCli {
                        path: c.path.display().to_string(),
                        version,
                    }),
                    plats
                        .into_iter()
                        .map(|(id, version, _)| ToolchainStatusResultPlatformsItem { id, version })
                        .collect(),
                )
            }
            None => (None, Vec::new()),
        };
        Ok(ToolchainStatusResult {
            arduino_cli,
            platforms,
            serial_permission: self.broker().access_all_ok(),
            ssh_available: cli::ssh_available(),
        })
    }

    /// `toolchain.install_core` (approved by a person; downloads from the board's own index).
    pub async fn install_core(
        &self,
        p: ToolchainInstallCoreParams,
        ctx: &CallCtx,
    ) -> Result<ToolchainInstallCoreDone, ApiError> {
        self.env.require_network()?;
        let platform = p.platform.as_str().to_string();
        let job = ctx.jobs.start(JobKind::InstallCore);
        let r = async {
            let cli = match self.cli() {
                Some(c) => c,
                None => {
                    let path = fetch::fetch_arduino_cli(&self.env, Some(&job)).await?;
                    ArduinoCli::new(&self.env, path)
                }
            };
            let urls = self.extra_urls(Some(&platform));
            let mut base = Vec::new();
            if !urls.is_empty() {
                base.push("--additional-urls".to_string());
                base.push(urls.join(","));
            }
            job.phase("updating the board index", None);
            let mut a = vec!["update-index".to_string()];
            a.extend(base.clone());
            let o = cli
                .run(
                    Sub::Core,
                    &a,
                    Some(&job),
                    &ctx.cancel,
                    Duration::from_secs(300),
                    &Scrub::default(),
                )
                .await?;
            if !o.ok() {
                return Err(ApiError::internal(format!(
                    "arduino-cli could not update the board index: {}",
                    cli::last_line(&o.stderr)
                )));
            }
            job.phase("installing", Some(0.0));
            let mut a = vec!["install".to_string(), platform.clone()];
            a.extend(base);
            let o = cli
                .run(
                    Sub::Core,
                    &a,
                    Some(&job),
                    &ctx.cancel,
                    Duration::from_secs(3600),
                    &Scrub::default(),
                )
                .await?;
            if !o.ok() {
                return Err(ApiError::internal(format!(
                    "installing {platform} failed: {}",
                    cli::last_line(&format!("{}{}", o.stdout, o.stderr))
                )));
            }
            let version = cli
                .installed_platforms()
                .await
                .ok()
                .and_then(|v| v.into_iter().find(|(id, _, _)| *id == platform).map(|(_, ver, _)| ver));
            Ok(ToolchainInstallCoreDone {
                platform: platform.clone(),
                version,
                job_id: Some(job.id().to_string()),
            })
        }
        .await;
        job.finish(r.is_ok());
        r
    }
}

fn tail_lines(s: &str, n: usize) -> String {
    let lines: Vec<&str> = s.lines().filter(|l| !l.trim().is_empty()).collect();
    lines[lines.len().saturating_sub(n)..].join("\n")
}

fn scrub_error(mut e: ApiError, scrub: &Scrub) -> ApiError {
    for v in e.details.values_mut() {
        if let Value::String(s) = v {
            *s = scrub.apply(s);
        } else if !v.is_null() {
            let text = scrub.apply(&v.to_string());
            if let Ok(nv) = serde_json::from_str(&text) {
                *v = nv;
            }
        }
    }
    e
}

#[async_trait]
impl Service for ForgeService {
    fn methods(&self) -> &'static [&'static str] {
        FORGE_SERVICE_METHODS
    }

    async fn call(&self, m: &str, params: Value, ctx: &CallCtx) -> Result<Value, ApiError> {
        match m {
            "template.list" => typed::<method::TemplateList, _, _>(params, |p| async { Ok(self.templates(p)) }).await,
            "sketch.list" => {
                typed::<method::SketchList, _, _>(params, |_| async {
                    Ok(SketchListResult {
                        sketches: self.store().list(),
                    })
                })
                .await
            }
            "sketch.create" => {
                typed::<method::SketchCreate, _, _>(params, |p: SketchCreateParams| async move {
                    let kind = p.kind.map(|k| match k {
                        SketchCreateParamsKind::Arduino => SketchKind::Arduino,
                        SketchCreateParamsKind::Python => SketchKind::Python,
                    });
                    let tpl = p.template.clone().unwrap_or_else(|| "blink-report".into());
                    let sketch = self.store().create(&p.id, &tpl, kind, p.board.clone())?;
                    Ok(SketchCreateResult { sketch })
                })
                .await
            }
            "sketch.read" => {
                typed::<method::SketchRead, _, _>(params, |p: SketchReadParams| async move {
                    let (path, content, sha256) = self.store().read(&p.sketch_id, p.path.as_deref())?;
                    Ok(SketchReadResult { path, content, sha256 })
                })
                .await
            }
            "sketch.write" => {
                typed::<method::SketchWrite, _, _>(params, |p: SketchWriteParams| async move {
                    let (path, sha256, bytes) =
                        self.store()
                            .write(&p.sketch_id, p.path.as_deref(), &p.content, p.if_sha256.as_deref())?;
                    Ok(SketchWriteResult { path, sha256, bytes })
                })
                .await
            }
            "sketch.remove" => {
                typed::<method::SketchRemove, _, _>(params, |p: SketchRemoveParams| async move {
                    self.store().remove(&p.sketch_id)?;
                    let _ = std::fs::remove_dir_all(self.env.paths.build_dir(&p.sketch_id));
                    Ok(Approvable::Done(SketchRemoveDone { ok: Default::default() }))
                })
                .await
            }
            "sketch.compile" => typed::<method::SketchCompile, _, _>(params, |p| self.compile(p, ctx)).await,
            "sketch.flash" => {
                typed::<method::SketchFlash, _, _>(params, |p| async { self.flash(p, ctx).await.map(Approvable::Done) })
                    .await
            }
            "board.list" => typed::<method::BoardList, _, _>(params, |_| self.board_list()).await,
            "board.identify" => {
                typed::<method::BoardIdentify, _, _>(params, |p| async { self.identify(p).await.map(Approvable::Done) })
                    .await
            }
            "board.catalog_update" => {
                typed::<method::BoardCatalogUpdate, _, _>(params, |p| async move {
                    let u = fetch::catalog_update(&self.env, p.url.as_deref(), p.sha256.as_deref()).await?;
                    if u.updated {
                        // The serial broker holds the catalogue in use; it re-reads the layers now.
                        self.broker().reload_catalog();
                    }
                    Ok(BoardCatalogUpdateResult {
                        revision_before: u.revision_before,
                        revision_fetched: u.revision_fetched,
                        updated: u.updated,
                        boards: u.boards as i64,
                        sha256: u.sha256,
                        message: u.message,
                    })
                })
                .await
            }
            "toolchain.status" => typed::<method::ToolchainStatus, _, _>(params, |_| self.toolchain_status()).await,
            "toolchain.install_core" => {
                typed::<method::ToolchainInstallCore, _, _>(params, |p| async {
                    self.install_core(p, ctx).await.map(Approvable::Done)
                })
                .await
            }
            "ssh.check" => {
                typed::<method::SshCheck, _, _>(params, |p| async move { remote::check(&p.target).await }).await
            }
            other => Err(ApiError::unsupported(format!("{other} is not a forge method"))),
        }
    }

    fn notifications(&self) -> broadcast::Receiver<Notification> {
        self.tx.subscribe()
    }
}

/// Methods `twinlet forge call` refuses: they need a person's approval, which only the daemon obtains.
pub const NEEDS_APPROVAL: &[&str] = &["sketch.flash", "sketch.remove", "toolchain.install_core"];

/// `twinlet forge call <method> [params-json]`, `twinlet forge catalog update [--url U] [--sha256 H]`,
/// `twinlet forge catalog show` (full argv; `args[0]` is the program).
pub async fn main(args: Vec<String>) -> ExitCode {
    let rest: Vec<&str> = args
        .iter()
        .skip_while(|a| a.as_str() != "forge")
        .skip(1)
        .map(String::as_str)
        .collect();
    let env = Arc::new(Env::from_env());
    let print = |v: &Value| println!("{}", serde_json::to_string_pretty(v).unwrap_or_default());
    let fail = |e: &ApiError| {
        eprintln!("{}", serde_json::to_string_pretty(&e.to_object()).unwrap_or_default());
        ExitCode::FAILURE
    };
    match rest.as_slice() {
        ["call", m, more @ ..] => {
            let params: Value = match more.first().map(|p| serde_json::from_str(p)) {
                Some(Ok(v)) => v,
                Some(Err(e)) => {
                    eprintln!("twinlet forge: params are not valid JSON: {e}");
                    return ExitCode::from(2);
                }
                None => json!({}),
            };
            let reset = *m == "board.identify" && params["probe"] == "reset";
            if NEEDS_APPROVAL.contains(m) || reset {
                eprintln!(
                    "twinlet forge: {m} changes hardware or downloads a lot, so it needs a person's approval. Use the \
                     Twinlet service (twinlet {} or the MCP tool), which asks for it.",
                    m.replace('.', " ")
                );
                return ExitCode::from(2);
            }
            let serial = twinlet_serial::service(env.clone());
            let svc = service(env.clone(), serial);
            let ctx = CallCtx {
                env,
                jobs: JobSink::discard(),
                cancel: CancellationToken::new(),
                link: Arc::new(NullLinkHub),
            };
            match svc.call(m, params, &ctx).await {
                Ok(v) => {
                    print(&v);
                    ExitCode::SUCCESS
                }
                Err(e) => fail(&e),
            }
        }
        ["catalog", "update", opts @ ..] => {
            let mut url = None;
            let mut sha = None;
            let mut it = opts.iter();
            while let Some(o) = it.next() {
                match *o {
                    "--url" => url = it.next().copied(),
                    "--sha256" => sha = it.next().copied(),
                    other => {
                        eprintln!("twinlet forge catalog update: unknown option {other}");
                        return ExitCode::from(2);
                    }
                }
            }
            match fetch::catalog_update(&env, url, sha).await {
                Ok(r) => {
                    print(&serde_json::to_value(&r).unwrap_or_default());
                    ExitCode::SUCCESS
                }
                Err(e) => fail(&e),
            }
        }
        ["catalog", "show"] => {
            let (cat, info) = Catalog::load(&env.paths);
            print(&json!({
                "revision": info.revision, "source": info.source, "downloaded": info.downloaded, "local": info.local,
                "warnings": info.warnings, "boards": cat.boards.len(), "adapters": cat.adapters.len(),
                "chips": cat.chips.iter().map(|c| c.name.clone()).collect::<Vec<_>>(),
                "update_url": fetch::CATALOG_URL,
            }));
            ExitCode::SUCCESS
        }
        _ => {
            eprintln!(
                "usage: twinlet forge call <method> [params-json]   (methods: {})\n       twinlet forge catalog update [--url URL] [--sha256 HEX]\n       twinlet forge catalog show",
                FORGE_SERVICE_METHODS.join(", ")
            );
            ExitCode::from(2)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::Scrub;

    #[test]
    fn scrub_hides_raw_and_escaped_forms() {
        let pass = r#"pa"ss\wörd1"#;
        let s = Scrub::new([pass.to_string(), "abc".to_string()]);
        let c = crate::sketch::c_string(pass);
        let json = serde_json::to_string(pass).unwrap();
        for text in [
            format!("connecting with {pass} now"),
            format!("#define TWINLET_WIFI_PASS {c}"),
            format!("{{\"password\":{json}}}"),
            format!("x {} y", pass.replace('"', "\\\"")),
            format!("x {} y", pass.replace('\\', "\\\\")),
        ] {
            let out = s.apply(&text);
            assert!(out.contains("[hidden]"), "{text} -> {out}");
            assert!(!out.contains("ss\\"), "{text} -> {out}");
            assert!(!out.contains("rd1"), "{text} -> {out}");
        }
        // Very short values are not secrets worth blanking ordinary text for.
        assert_eq!(s.apply("abc"), "abc");
        let mut v = serde_json::json!({"lines": [{"text": format!("pw={pass}")}], "n": 1});
        s.apply_json(&mut v);
        assert_eq!(v["lines"][0]["text"], "pw=[hidden]");
    }
}
