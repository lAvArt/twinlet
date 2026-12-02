// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT

//! The optional Newcastle city demo: `workspace.import {"path": "demo-city"}` (`twinlet demo city`, the studio's
//! "Load all of Newcastle"). Nothing is bundled: on first use the sensor list and the recorded day are downloaded
//! from the Urban Observatory's public API (`twinlet_geo::city`), turned into a workspace folder in
//! `<data>/city/<day>/`, and imported from there like any workspace. Later imports reuse that folder (no network).
//!
//! The rules of every download hold: the internet setting and `TWINLET_NO_NETWORK` (NETWORK_DISABLED), the approval
//! path for agents (a guarded "downloads a lot" step; a person in the studio has already confirmed), `job.progress`
//! (kind `import`) for every request, and cancellation when the caller goes away (its studio WebSocket closes or
//! its socket can no longer be written). Raw answers are kept in `<cache>/observatory/<day>/`, so a cancelled or
//! failed run continues where it stopped.

use std::path::PathBuf;
use std::sync::Arc;

use serde_json::Value as Json;
use twinlet_geo::city;
use twinlet_proto::api::JobKind;
use twinlet_proto::model::ApprovalRequired;
use twinlet_proto::{ApiError, CancellationToken, Job};

use crate::approval::{Ask, Gate};
use crate::core::Core;

/// One city download at a time; a second caller waits and then finds the folder ready.
static RUNNING: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

/// What [`prepare`] found.
pub enum Prepared {
    /// The workspace folder to import, the job to finish when the import is done (none when nothing was
    /// downloaded or built), and whether a person approved a download (so the caller does not ask again).
    Ready(PathBuf, Option<Job>, bool),
    /// An agent must get a person's approval for the download first.
    Approval(ApprovalRequired),
}

/// Make sure the prepared city workspace exists, downloading and building it when needed.
pub async fn prepare(
    core: &Arc<Core>,
    params: &Json,
    person: bool,
    replace: bool,
    cancel: &CancellationToken,
) -> Result<Prepared, ApiError> {
    let (dir, raw) = city::runtime_dirs(&core.env.paths);
    if city::prepared(&dir) {
        return Ok(Prepared::Ready(dir, None, false));
    }
    let mut approved = false;
    if !city::raw_complete(&raw) {
        if !(core.env.network && core.cfg().map_network()) {
            return Err(ApiError::network_disabled());
        }
        let mut effects = vec![
            format!(
                "Adds the Observatory's environmental sensors that reported on {} as replayed simulated devices, with contexts by neighbourhood and NO2/PM2.5 rules",
                city::DAY
            ),
            "Recorded public data, replayed. Not live. Only the Observatory's API is contacted".to_string(),
        ];
        if replace {
            effects.insert(
                0,
                "Current devices, contexts, rules and simulators are deleted with their history".into(),
            );
        }
        let ask = Ask {
            summary: "Download the Newcastle city demo: about 11 MB of recorded sensor readings from the Urban Observatory's public API (api.v2.urbanobservatory.ac.uk)".into(),
            effects,
            always: None,
        };
        match core
            .approvals
            .gate(core, "workspace.import", params, ask, person)
            .await?
        {
            Gate::Required(r) => return Ok(Prepared::Approval(r)),
            Gate::Run => approved = !person,
        }
    }
    let _one = tokio::select! {
        g = RUNNING.lock() => g,
        _ = cancel.cancelled() => return Err(ApiError::internal("the city download was cancelled")),
    };
    if city::prepared(&dir) {
        return Ok(Prepared::Ready(dir, None, approved));
    }
    let job = core.call_ctx().jobs.start(JobKind::Import);
    job.phase("downloading", Some(0.0));
    job.line("Newcastle city demo: recorded public data from the Urban Observatory, replayed. Not live.");
    let opts = core
        .opts
        .city_fetch
        .clone()
        .unwrap_or_else(|| city::FetchOptions::new(core.env.version));
    city::fetch(&opts, &raw, cancel, |s| {
        let pct = (s.done as f64 / s.total.max(1) as f64 * 80.0).round();
        job.phase(&format!("downloading {}/{}", s.done, s.total), Some(pct));
        job.line(&s.line);
    })
    .await?;
    job.phase("preparing", Some(85.0));
    job.line("Choosing the sensors that reported that day and resampling to 15-minute steps.");
    let api = opts.api.clone();
    let raw2 = raw.clone();
    let pack = tokio::task::spawn_blocking(move || city::build_pack(&raw2, &api))
        .await
        .map_err(|e| ApiError::internal(e.to_string()))??;
    if pack.sensors.is_empty() {
        return Err(ApiError::new(twinlet_proto::ErrorCode::UpstreamFailed).with(
            "detail",
            format!(
                "Urban Observatory API: no Observatory environmental sensor reported on {}",
                city::DAY
            ),
        ));
    }
    let wf = city::workspace(&pack);
    let tmp = dir.with_extension("building");
    let _ = std::fs::remove_dir_all(&tmp);
    city::write_workspace(&tmp, &wf, &pack).map_err(|e| ApiError::internal(format!("{}: {e}", tmp.display())))?;
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::rename(&tmp, &dir).map_err(|e| ApiError::internal(format!("{}: {e}", dir.display())))?;
    job.phase("importing", Some(95.0));
    job.line(&format!(
        "Prepared {} sensors in {} neighbourhoods.",
        pack.sensors.len(),
        wf.workspace["contexts"].as_array().map_or(0, Vec::len)
    ));
    Ok(Prepared::Ready(dir, Some(job), approved))
}
