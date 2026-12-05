// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT

//! Daemon methods about space and simulation: simulators, the map, placed models, contexts, rules,
//! events and workspaces.

use std::collections::{BTreeMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::Arc;

use serde_json::{Value as Json, json};
use twinlet_proto::api::*;
use twinlet_proto::model::{
    Area, Context, ContextMember, MapHome, ModelAsset, ModelInstance, ModelInstanceStyle, Rule, RuleAction, RuleKind,
    RuleScope, RuleState, SimSpec, Value, Workspace,
};
use twinlet_proto::rpc::ClientKind;
use twinlet_proto::{ApiError, ErrorCode};

use crate::approval::{Ask, Gate};
use crate::control::Caller;
use crate::core::Core;
use crate::methods::{ok, p};

/// Run one daemon method of these groups.
pub async fn dispatch(core: &Arc<Core>, caller: &Caller, method: &str, params: Json) -> Result<Json, ApiError> {
    let person = caller.person;
    match method {
        "sim.list" => ok(SimListResult {
            sims: crate::sims::list_specs(core)
                .into_iter()
                .map(|s| crate::sims::view(core, s))
                .collect(),
        }),
        "sim.create" => sim_create(core, p(params)?),
        "sim.update" => {
            let q: SimUpdateParams = p(params)?;
            if q.spec.id != q.sim_id {
                return Err(ApiError::invalid_params("spec.id must equal sim_id."));
            }
            crate::sims::load_spec(core, &q.sim_id)?;
            crate::sims::check_spec(&q.spec)?;
            crate::sims::save_spec(core, &q.spec)?;
            if let Ok(Some(mut rec)) = core.store.device_get(&q.sim_id) {
                let fresh = crate::sims::device_from_spec(&q.spec, rec.created_at);
                rec.name = fresh.name;
                rec.metrics = fresh.metrics;
                rec.commands = fresh.commands;
                rec.firmware = fresh.firmware;
                rec.interval_ms = fresh.interval_ms;
                core.store.device_put(&rec).map_err(ApiError::internal)?;
                core.device_changed(&rec.id);
            }
            if core.sims.pid(&q.sim_id).is_some() {
                crate::sims::stop(core, &q.sim_id)?;
                crate::sims::start(core, &q.sim_id)?;
            }
            ok(SimUpdateResult {
                sim: crate::sims::view(core, q.spec),
            })
        }
        "sim.start" => {
            let q: SimStartParams = p(params)?;
            crate::sims::start(core, &q.sim_id)?;
            ok(SimStartResult {
                sim: crate::sims::view(core, crate::sims::load_spec(core, &q.sim_id)?),
            })
        }
        "sim.stop" => {
            let q: SimStopParams = p(params)?;
            crate::sims::stop(core, &q.sim_id)?;
            ok(SimStopResult {
                sim: crate::sims::view(core, crate::sims::load_spec(core, &q.sim_id)?),
            })
        }
        "sim.remove" => {
            let q: SimRemoveParams = p(params)?;
            crate::sims::stop(core, &q.sim_id)?;
            let _ = std::fs::remove_file(core.env.paths.sim_file(&q.sim_id));
            if core.store.device_get(&q.sim_id).map_err(ApiError::internal)?.is_some() {
                core.store
                    .device_delete(&q.sim_id, q.keep_history.unwrap_or(false))
                    .map_err(ApiError::internal)?;
                let _ = core.secrets.lock().unwrap().remove_key(&q.sim_id);
                core.emit(Notification::DeviceRemoved(DeviceRemovedNotification {
                    device_id: q.sim_id.clone(),
                }));
            }
            ok(json!({"ok": true}))
        }
        "sim.inject" => {
            let q: SimInjectParams = p(params)?;
            let fault = q.fault.map(|f| f.as_str());
            crate::sims::inject(core, &q.sim_id, q.set, fault, q.for_s.unwrap_or(30.0))?;
            ok(json!({"ok": true}))
        }
        "map.show" => ok(MapShowResult {
            home: map_home(core),
            areas: list_areas(core),
            network: core.env.network && core.cfg().map_network(),
            attribution: "© OpenStreetMap contributors".into(),
        }),
        "map.set_home" => {
            let q: MapSetHomeParams = p(params)?;
            let text = serde_json::to_string(&q.home).map_err(|e| ApiError::internal(e.to_string()))?;
            core.store.kv_set("map.home", &text).map_err(ApiError::internal)?;
            core.emit(Notification::MapChanged(MapChangedNotification {
                what: MapChangedNotificationWhat::Home,
            }));
            ok(json!({"ok": true}))
        }
        "map.focus" => {
            let q: MapFocusParams = p(params)?;
            if let Some(d) = &q.device_id {
                core.device_rec(d)?;
            }
            if let Some(c) = &q.context_id
                && core.store.context_get(c).map_err(ApiError::internal)?.is_none()
            {
                return Err(ApiError::not_found("context", c));
            }
            if q.open_studio.unwrap_or(false) && core.presence.studios.load(std::sync::atomic::Ordering::SeqCst) == 0 {
                let _ = crate::studio::open(core, StudioOpenParams::default()).await;
            }
            core.emit(Notification::MapFocus(MapFocusNotification {
                camera: q.camera,
                device_id: q.device_id,
                context_id: q.context_id,
            }));
            ok(MapFocusResult {
                shown: core.presence.studios.load(std::sync::atomic::Ordering::SeqCst) > 0,
            })
        }
        "map.snapshot" => crate::studio::snapshot(core, p(params)?).await,
        "model.list" => ok(ModelListResult {
            models: list_models(core),
            instances: core.store.instance_list().map_err(ApiError::internal)?,
        }),
        "model.place" => model_place(core, p(params)?),
        "model.unplace" => {
            let q: ModelUnplaceParams = p(params)?;
            if !core.store.instance_delete(&q.instance_id).map_err(ApiError::internal)? {
                return Err(ApiError::not_found("model instance", &q.instance_id));
            }
            core.emit(Notification::MapChanged(MapChangedNotification {
                what: MapChangedNotificationWhat::Instances,
            }));
            ok(json!({"ok": true}))
        }
        "model.remove" => model_remove(core, params, person).await,
        "context.list" => ok(ContextListResult {
            contexts: core.store.context_list().map_err(ApiError::internal)?,
        }),
        "context.show" => context_show(core, p(params)?),
        "context.create" => context_create(core, p(params)?),
        "context.update" => context_update(core, p(params)?),
        "context.remove" => {
            let q: ContextRemoveParams = p(params.clone())?;
            let ctx = get_context(core, &q.context_id)?;
            let n_rules = rules_of_context(core, &ctx.id).len();
            let ask = Ask {
                summary: format!("Remove context \"{}\"", ctx.name),
                effects: vec![format!(
                    "The context and its {n_rules} rule(s) are deleted; devices and their data stay"
                )],
                always: None,
            };
            if let Gate::Required(r) = core
                .approvals
                .gate(core, "context.remove", &params, ask, person)
                .await?
            {
                return ok(r);
            }
            core.store.context_delete(&ctx.id).map_err(ApiError::internal)?;
            for r in rules_of_context(core, &ctx.id) {
                core.rules.reset(&r.id);
            }
            context_changed(core, ContextChangedNotificationWhat::Contexts, &ctx.id);
            ok(json!({"ok": true}))
        }
        "context.assign" => {
            let q: ContextAssignParams = p(params)?;
            let mut ctx = get_context(core, &q.context_id)?;
            for m in q.members {
                core.device_rec(&m.device_id)?;
                ctx.members.retain(|x| x.device_id != m.device_id);
                ctx.members.push(ContextMember {
                    device_id: m.device_id,
                    metrics: Some(m.metrics.unwrap_or_default()),
                });
            }
            ctx.members.sort_by(|a, b| a.device_id.cmp(&b.device_id));
            core.store.context_put(&ctx).map_err(ApiError::internal)?;
            context_changed(core, ContextChangedNotificationWhat::Contexts, &ctx.id);
            crate::rules::evaluate_all(core);
            ok(ContextAssignResult {
                context: get_context(core, &ctx.id)?,
            })
        }
        "context.unassign" => {
            let q: ContextUnassignParams = p(params)?;
            let mut ctx = get_context(core, &q.context_id)?;
            ctx.members.retain(|m| !q.device_ids.contains(&m.device_id));
            core.store.context_put(&ctx).map_err(ApiError::internal)?;
            context_changed(core, ContextChangedNotificationWhat::Contexts, &ctx.id);
            crate::rules::evaluate_all(core);
            ok(ContextUnassignResult {
                context: get_context(core, &ctx.id)?,
            })
        }
        "context.summary" => context_summary(core, p(params)?),
        "rule.list" => {
            let q: RuleListParams = p(params)?;
            let rules = core
                .store
                .rule_list()
                .map_err(ApiError::internal)?
                .into_iter()
                .filter(|r| match (&q.context_id, &r.scope) {
                    (Some(c), RuleScope::Context(s)) => &s.context_id == c,
                    (Some(_), _) => false,
                    _ => true,
                })
                .filter(|r| match (&q.device_id, &r.scope) {
                    (Some(d), RuleScope::Device(s)) => &s.device_id == d,
                    (Some(_), _) => false,
                    _ => true,
                })
                .filter(|r| match q.state {
                    Some(s) => {
                        let st = r.state.unwrap_or(RuleState::Unknown);
                        matches!(
                            (s, st),
                            (RuleListParamsState::Ok, RuleState::Ok)
                                | (RuleListParamsState::Triggered, RuleState::Triggered)
                                | (RuleListParamsState::Unknown, RuleState::Unknown)
                        )
                    }
                    None => true,
                })
                .collect();
            ok(RuleListResult { rules })
        }
        "rule.create" => rule_save(core, params, person, true).await,
        "rule.update" => rule_save(core, params, person, false).await,
        "rule.remove" => {
            let q: RuleRemoveParams = p(params)?;
            if !core.store.rule_delete(&q.rule_id).map_err(ApiError::internal)? {
                return Err(ApiError::not_found("rule", &q.rule_id));
            }
            core.rules.reset(&q.rule_id);
            context_changed(core, ContextChangedNotificationWhat::Rules, &q.rule_id);
            ok(json!({"ok": true}))
        }
        "event.list" => {
            let q: EventListParams = p(params)?;
            let limit = q.limit.unwrap_or(100);
            let mut events = core
                .store
                .event_list(
                    q.since,
                    q.types.as_deref().unwrap_or(&[]),
                    q.device_id.as_deref(),
                    q.context_id.as_deref(),
                    limit,
                )
                .map_err(ApiError::internal)?;
            let truncated = events.len() as i64 > limit;
            events.truncate(limit as usize);
            ok(EventListResult { events, truncated })
        }
        "workspace.export" => workspace_export(core, p(params)?, person || caller.client == ClientKind::Cli),
        "workspace.import" => workspace_import(core, params, person).await,
        // Geo-owned methods when no geo service is installed.
        _ => core.call_service(method, params).await,
    }
}

// ---- simulators ------------------------------------------------------------------------------------------

fn sim_create(core: &Arc<Core>, q: SimCreateParams) -> Result<Json, ApiError> {
    let mut spec: SimSpec = match (&q.spec, q.preset) {
        (Some(s), _) => s.clone(),
        (None, Some(pr)) => {
            let id =
                q.id.clone()
                    .unwrap_or_else(|| core.free_device_id(&format!("sim-{}", pr.as_str())));
            crate::sims::preset(pr.as_str(), &id, q.name.as_deref()).ok_or_else(|| ApiError::internal("preset"))?
        }
        (None, None) => return Err(ApiError::invalid_params("Give a spec or a preset.")),
    };
    if let Some(id) = &q.id {
        spec.id = id.clone();
    }
    if let Some(n) = &q.name {
        spec.name = n.clone();
    }
    crate::sims::check_spec(&spec)?;
    if core.store.device_get(&spec.id).map_err(ApiError::internal)?.is_some()
        || core.env.paths.sim_file(&spec.id).exists()
    {
        return Err(ApiError::already_exists("simulator", &spec.id));
    }
    crate::sims::save_spec(core, &spec)?;
    let rec = crate::sims::device_from_spec(&spec, core.now());
    core.store.device_insert(&rec).map_err(ApiError::internal)?;
    let key = core.entropy().key();
    core.secrets
        .lock()
        .unwrap()
        .set_key(&spec.id, &key)
        .map_err(ApiError::internal)?;
    core.device_changed(&spec.id);
    if q.start.unwrap_or(true)
        && let Err(e) = crate::sims::start(core, &spec.id)
    {
        tracing::warn!("simulator {} created but not started: {}", spec.id, e.message());
    }
    let rec = core.device_rec(&spec.id)?;
    ok(SimCreateResult {
        sim: crate::sims::view(core, spec),
        device: core.device_view(&rec),
    })
}

// ---- map and models --------------------------------------------------------------------------------------

pub(crate) fn map_home(core: &Core) -> Option<MapHome> {
    core.store
        .kv_get("map.home")
        .ok()
        .flatten()
        .and_then(|t| serde_json::from_str(&t).ok())
        .or_else(|| core.cfg().map_home())
}

fn read_meta<T: serde::de::DeserializeOwned>(dir: &Path) -> Vec<T> {
    let mut v: Vec<(String, T)> = std::fs::read_dir(dir)
        .into_iter()
        .flatten()
        .flatten()
        .filter(|e| e.path().is_dir())
        .filter_map(|e| {
            let name = e.file_name().to_string_lossy().to_string();
            let bytes = std::fs::read(e.path().join("meta.json")).ok()?;
            Some((name, serde_json::from_slice(&bytes).ok()?))
        })
        .collect();
    v.sort_by(|a, b| a.0.cmp(&b.0));
    v.into_iter().map(|(_, t)| t).collect()
}

/// Cached areas (`areas/<id>/meta.json`, each an `Area`).
pub(crate) fn list_areas(core: &Core) -> Vec<Area> {
    read_meta(&core.env.paths.areas_dir())
}

/// Imported models (`models/<id>/meta.json`, each a `ModelAsset`).
pub(crate) fn list_models(core: &Core) -> Vec<ModelAsset> {
    read_meta(&core.env.paths.models_dir())
}

fn model_place(core: &Arc<Core>, q: ModelPlaceParams) -> Result<Json, ApiError> {
    if !list_models(core).iter().any(|m| m.id == q.model_id) {
        return Err(ApiError::not_found("model", &q.model_id));
    }
    let existing = core.store.instance_list().map_err(ApiError::internal)?;
    let id = match &q.instance_id {
        Some(id) => {
            if existing.iter().any(|i| &i.id == id) {
                return Err(ApiError::already_exists("model instance", id));
            }
            id.clone()
        }
        None => (1..)
            .map(|n| crate::util::slug(&format!("{}-{n}", q.model_id)))
            .find(|c| !existing.iter().any(|i| &i.id == c))
            .expect("a free id"),
    };
    let mut pos = q.position;
    pos.height_m = Some(pos.height_m.unwrap_or(0.0));
    pos.heading_deg = Some(pos.heading_deg.unwrap_or(0.0));
    let inst = ModelInstance {
        id,
        model_id: q.model_id,
        position: pos,
        scale: Some(q.scale.unwrap_or(1.0)),
        style: Some(match q.style {
            Some(ModelPlaceParamsStyle::Source) => ModelInstanceStyle::Source,
            _ => ModelInstanceStyle::Theme,
        }),
    };
    core.store.instance_put(&inst).map_err(ApiError::internal)?;
    core.emit(Notification::MapChanged(MapChangedNotification {
        what: MapChangedNotificationWhat::Instances,
    }));
    ok(ModelPlaceResult { instance: inst })
}

async fn model_remove(core: &Arc<Core>, params: Json, person: bool) -> Result<Json, ApiError> {
    let q: ModelRemoveParams = p(params.clone())?;
    let model = list_models(core)
        .into_iter()
        .find(|m| m.id == q.model_id)
        .ok_or_else(|| ApiError::not_found("model", &q.model_id))?;
    let placed = core
        .store
        .instance_list()
        .map_err(ApiError::internal)?
        .iter()
        .filter(|i| i.model_id == model.id)
        .count();
    let ask = Ask {
        summary: format!("Delete the imported model \"{}\"", model.name),
        effects: vec![format!(
            "The model file and its {placed} placement(s) are deleted (your original file stays)"
        )],
        always: None,
    };
    if let Gate::Required(r) = core.approvals.gate(core, "model.remove", &params, ask, person).await? {
        return ok(r);
    }
    core.store
        .instance_delete_model(&model.id)
        .map_err(ApiError::internal)?;
    let fwd = json!({"model_id": model.id});
    if core.service_for("model.remove").is_some() {
        core.call_service("model.remove", fwd).await?;
    } else {
        let dir = core.env.paths.model_dir(&model.id);
        std::fs::remove_dir_all(&dir).map_err(|e| ApiError::internal(format!("{}: {e}", dir.display())))?;
    }
    core.emit(Notification::MapChanged(MapChangedNotification {
        what: MapChangedNotificationWhat::Models,
    }));
    ok(json!({"ok": true}))
}

// ---- contexts --------------------------------------------------------------------------------------------

fn get_context(core: &Core, id: &str) -> Result<Context, ApiError> {
    core.store
        .context_get(id)
        .map_err(ApiError::internal)?
        .ok_or_else(|| ApiError::not_found("context", id))
}

fn rules_of_context(core: &Core, id: &str) -> Vec<Rule> {
    core.store
        .rule_list()
        .unwrap_or_default()
        .into_iter()
        .filter(|r| matches!(&r.scope, RuleScope::Context(c) if c.context_id == id))
        .collect()
}

fn context_changed(core: &Core, what: ContextChangedNotificationWhat, id: &str) {
    core.emit(Notification::ContextChanged(ContextChangedNotification {
        what,
        id: Some(id.to_string()),
    }));
}

fn context_show(core: &Arc<Core>, q: ContextShowParams) -> Result<Json, ApiError> {
    let ctx = get_context(core, &q.context_id)?;
    let recs = core.store.device_list().map_err(ApiError::internal)?;
    let devices = crate::space::members(&ctx, &recs)
        .into_iter()
        .filter_map(|(id, via)| {
            let rec = recs.iter().find(|r| r.id == id)?;
            Some(ContextShowResultDevicesItem {
                device_id: id,
                via: match via {
                    crate::space::Via::Assigned => ContextShowResultDevicesItemVia::Assigned,
                    crate::space::Via::Inside => ContextShowResultDevicesItemVia::Inside,
                },
                status: core.status_of(rec),
            })
        })
        .collect();
    ok(ContextShowResult {
        rules: rules_of_context(core, &ctx.id),
        context: ctx,
        devices,
    })
}

fn context_create(core: &Arc<Core>, q: ContextCreateParams) -> Result<Json, ApiError> {
    let shapes = [q.footprint.is_some(), q.around.is_some(), q.building_at.is_some()]
        .iter()
        .filter(|b| **b)
        .count();
    if shapes != 1 {
        return Err(ApiError::invalid_params(
            "Give exactly one of footprint, around (a circle) or building_at.",
        ));
    }
    let id = match &q.id {
        Some(id) => {
            if core.store.context_get(id).map_err(ApiError::internal)?.is_some() {
                return Err(ApiError::already_exists("context", id));
            }
            id.clone()
        }
        None => {
            let base = crate::util::slug(&q.name);
            let free = |c: &str| core.store.context_get(c).ok().flatten().is_none();
            if free(&base) {
                base
            } else {
                (2..).map(|n| format!("{base}-{n}")).find(|c| free(c)).expect("free id")
            }
        }
    };
    let mut base_m = q.base_m;
    let mut height_m: Option<f64> = q.height_m.flatten();
    let footprint = if let Some(f) = q.footprint {
        f
    } else if let Some(a) = q.around {
        crate::space::circle(a.lat, a.lon, a.radius_m)
    } else {
        let b = q.building_at.expect("checked above");
        let (poly, bbase, bheight) =
            crate::space::building_at(&core.env.paths.areas_dir(), b.lat, b.lon).ok_or_else(|| {
                ApiError::not_found(
                    "building at that point (fetch the map area first)",
                    &format!("{}, {}", b.lat, b.lon),
                )
            })?;
        if base_m.is_none() {
            base_m = Some(bbase);
        }
        if q.height_m.is_none() {
            height_m = Some(bheight);
        }
        poly
    };
    crate::space::check_footprint(&footprint).map_err(ApiError::invalid_params)?;
    for m in q.members.iter().flatten() {
        core.device_rec(&m.device_id)?;
    }
    let ctx = Context {
        id: id.clone(),
        name: q.name,
        description: Some(q.description.unwrap_or_default()),
        footprint,
        base_m: Some(base_m.unwrap_or(0.0)),
        height_m,
        members: q
            .members
            .unwrap_or_default()
            .into_iter()
            .map(|m| ContextMember {
                device_id: m.device_id,
                metrics: Some(m.metrics.unwrap_or_default()),
            })
            .collect(),
        auto_include: q.auto_include.unwrap_or(true),
        tone: Some(q.tone.unwrap_or(1)),
        tags: Some(q.tags.unwrap_or_default()),
        created_at: core.now(),
    };
    core.store.context_put(&ctx).map_err(ApiError::internal)?;
    let ctx = get_context(core, &id)?;
    let recs = core.store.device_list().map_err(ApiError::internal)?;
    let included = crate::space::members(&ctx, &recs)
        .into_iter()
        .filter(|(_, via)| *via == crate::space::Via::Inside)
        .map(|(id, _)| id)
        .collect();
    context_changed(core, ContextChangedNotificationWhat::Contexts, &id);
    crate::rules::evaluate_all(core);
    ok(ContextCreateResult { context: ctx, included })
}

fn context_update(core: &Arc<Core>, q: ContextUpdateParams) -> Result<Json, ApiError> {
    let mut ctx = get_context(core, &q.context_id)?;
    if let Some(n) = q.name {
        ctx.name = n;
    }
    if let Some(d) = q.description {
        ctx.description = Some(d);
    }
    if let Some(f) = q.footprint {
        crate::space::check_footprint(&f).map_err(ApiError::invalid_params)?;
        ctx.footprint = f;
    }
    if let Some(b) = q.base_m {
        ctx.base_m = Some(b);
    }
    if let Some(h) = q.height_m {
        ctx.height_m = h;
    }
    if let Some(a) = q.auto_include {
        ctx.auto_include = a;
    }
    if let Some(t) = q.tone {
        ctx.tone = Some(t);
    }
    if let Some(t) = q.tags {
        ctx.tags = Some(t);
    }
    core.store.context_put(&ctx).map_err(ApiError::internal)?;
    context_changed(core, ContextChangedNotificationWhat::Contexts, &ctx.id);
    crate::rules::evaluate_all(core);
    ok(ContextUpdateResult {
        context: get_context(core, &ctx.id)?,
    })
}

fn context_summary(core: &Arc<Core>, q: ContextSummaryParams) -> Result<Json, ApiError> {
    let ctx = get_context(core, &q.context_id)?;
    let window_s = q.window_s.unwrap_or(300);
    let now = core.now();
    let recs = core.store.device_list().map_err(ApiError::internal)?;
    let members = crate::space::members(&ctx, &recs);
    let online = members
        .iter()
        .filter(|(id, _)| {
            recs.iter()
                .find(|r| &r.id == id)
                .is_some_and(|r| core.status_of(r) == twinlet_proto::model::DeviceStatus::Online)
        })
        .count();
    // metric -> (unit, devices reporting it in the window, aggregate)
    let mut per: BTreeMap<String, (Option<String>, HashSet<String>, crate::space::Agg, bool)> = BTreeMap::new();
    for (id, _) in &members {
        let Some(rec) = recs.iter().find(|r| &r.id == id) else {
            continue;
        };
        for m in &rec.metrics {
            if !crate::space::metric_counts(&ctx, id, &m.key) {
                continue;
            }
            let raw = core
                .store
                .samples_range(id, &m.key, now - window_s * 1000, now, 100_000, false)
                .map_err(ApiError::internal)?;
            let entry = per.entry(m.key.clone()).or_insert_with(|| {
                (
                    m.unit.clone(),
                    HashSet::new(),
                    crate::space::Agg::default(),
                    m.kind == twinlet_proto::model::MetricKind::String,
                )
            });
            if entry.0.is_none() {
                entry.0 = m.unit.clone();
            }
            if !raw.is_empty() {
                entry.1.insert(id.clone());
            }
            for s in core.samples_from_raw(&raw) {
                entry.2.add(s.ts, &s.value);
            }
        }
    }
    let metrics = per
        .into_iter()
        .map(
            |(metric, (unit, devs, agg, is_string))| ContextSummaryResultMetricsItem {
                metric,
                unit,
                devices: devs.len() as i64,
                last: agg.last.as_ref().map(|(_, v)| v.clone()),
                avg: if is_string { None } else { agg.avg() },
                min: if is_string { None } else { agg.min },
                max: if is_string { None } else { agg.max },
                newest_ts: agg.last.as_ref().map(|(t, _)| *t),
            },
        )
        .collect();
    let rules = rules_of_context(core, &ctx.id)
        .into_iter()
        .map(|r| ContextSummaryResultRulesItem {
            rule_id: r.id,
            state: match r.state.unwrap_or(RuleState::Unknown) {
                RuleState::Ok => ContextSummaryResultRulesItemState::Ok,
                RuleState::Triggered => ContextSummaryResultRulesItemState::Triggered,
                RuleState::Unknown => ContextSummaryResultRulesItemState::Unknown,
            },
            since: r.since,
        })
        .collect();
    ok(ContextSummaryResult {
        context_id: ctx.id,
        window_s,
        devices: ContextSummaryResultDevices {
            total: members.len() as i64,
            online: online as i64,
        },
        metrics,
        rules,
    })
}

// ---- rules -----------------------------------------------------------------------------------------------

fn check_rule(core: &Core, rule: &Rule) -> Result<(), ApiError> {
    if !twinlet_proto::tlp::is_slug_id(&rule.id) {
        return Err(ApiError::invalid_params(format!("\"{}\" is not a valid id", rule.id)));
    }
    match &rule.scope {
        RuleScope::Context(c) => {
            get_context(core, &c.context_id)?;
        }
        RuleScope::Device(d) => {
            core.device_rec(&d.device_id)?;
        }
    }
    match rule.kind {
        RuleKind::Threshold => {
            if rule.op.is_none() || rule.value.is_none() {
                return Err(ApiError::invalid_params("A threshold rule needs op and value."));
            }
        }
        RuleKind::Stale => {
            if rule.window_s.unwrap_or(0) <= 0 {
                return Err(ApiError::invalid_params(
                    "A stale rule needs window_s (seconds without data).",
                ));
            }
        }
    }
    for a in rule.actions.iter().flatten() {
        if let RuleAction::Command(c) = a {
            core.device_rec(&c.device_id)?;
        }
    }
    Ok(())
}

async fn rule_save(core: &Arc<Core>, params: Json, person: bool, create: bool) -> Result<Json, ApiError> {
    let method = if create { "rule.create" } else { "rule.update" };
    let mut rule: Rule =
        serde_json::from_value(params["rule"].clone()).map_err(|e| ApiError::invalid_params(e.to_string()))?;
    let exists = core.store.rule_get(&rule.id).map_err(ApiError::internal)?.is_some();
    if create && exists {
        return Err(ApiError::already_exists("rule", &rule.id));
    }
    if !create && !exists {
        return Err(ApiError::not_found("rule", &rule.id));
    }
    check_rule(core, &rule)?;
    // write*, escalated to hardware when an action commands a real (non-simulated) device.
    let real: Vec<String> = rule
        .actions
        .iter()
        .flatten()
        .filter_map(|a| match a {
            RuleAction::Command(c) => core
                .store
                .device_get(&c.device_id)
                .ok()
                .flatten()
                .filter(|d| !d.simulated)
                .map(|d| format!("\"{}\" to {}", c.name, d.name)),
            _ => None,
        })
        .collect();
    if !real.is_empty() {
        let ask = Ask {
            summary: format!(
                "{} rule \"{}\", which sends command {} by itself when it fires",
                if create { "Create" } else { "Change" },
                rule.name,
                real.join(" and ")
            ),
            effects: vec!["A real device will act automatically, without asking again".into()],
            always: None,
        };
        if let Gate::Required(r) = core.approvals.gate(core, method, &params, ask, person).await? {
            return ok(r);
        }
    }
    rule.state = Some(RuleState::Unknown);
    rule.since = None;
    if rule.enabled.is_none() {
        rule.enabled = Some(true);
    }
    core.store.rule_put(&rule).map_err(ApiError::internal)?;
    core.rules.reset(&rule.id);
    crate::rules::evaluate_now(core).await;
    let rule = core
        .store
        .rule_get(&rule.id)
        .map_err(ApiError::internal)?
        .expect("just saved");
    context_changed(core, ContextChangedNotificationWhat::Rules, &rule.id);
    if create {
        ok(RuleCreateDone { rule })
    } else {
        ok(RuleUpdateDone { rule })
    }
}

// ---- workspaces ------------------------------------------------------------------------------------------

fn copy_dir(from: &Path, to: &Path) -> std::io::Result<()> {
    std::fs::create_dir_all(to)?;
    for e in std::fs::read_dir(from)? {
        let e = e?;
        let ft = e.file_type()?;
        if ft.is_dir() {
            copy_dir(&e.path(), &to.join(e.file_name()))?;
        } else if ft.is_file() {
            std::fs::copy(e.path(), to.join(e.file_name()))?;
        }
    }
    Ok(())
}

/// Where an agent may export to: inside the user's home folder (not a hidden folder there, where programs keep
/// their settings) or Twinlet's data folder. A person (or the command line they type) may pick any folder.
fn agent_may_write(core: &Core, dir: &Path) -> bool {
    use std::path::Component;
    if dir
        .components()
        .any(|c| matches!(c, Component::ParentDir | Component::CurDir))
    {
        return false;
    }
    // Resolve symbolic links in the part that exists already.
    let mut existing = dir.to_path_buf();
    let mut rest = Vec::new();
    while !existing.exists() {
        match (existing.file_name().map(|n| n.to_os_string()), existing.parent()) {
            (Some(n), Some(parent)) => {
                rest.push(n);
                existing = parent.to_path_buf();
            }
            _ => return false,
        }
    }
    let Ok(mut real) = existing.canonicalize() else {
        return false;
    };
    for n in rest.into_iter().rev() {
        real.push(n);
    }
    let canon = |p: &Path| p.canonicalize().unwrap_or_else(|_| p.to_path_buf());
    let data = canon(&core.env.paths.data_dir);
    if real.starts_with(&data) {
        return true;
    }
    match std::env::var_os("HOME").filter(|h| !h.is_empty()).map(PathBuf::from) {
        Some(home) => {
            let home = canon(&home);
            real.strip_prefix(&home).is_ok_and(|below| {
                below.components().next().is_some()
                    && !below
                        .components()
                        .any(|c| c.as_os_str().to_string_lossy().starts_with('.'))
            })
        }
        None => false,
    }
}

fn workspace_export(core: &Arc<Core>, q: WorkspaceExportParams, any_path: bool) -> Result<Json, ApiError> {
    let now = core.now();
    let dir = match &q.path {
        Some(p) => {
            let p = PathBuf::from(p);
            if !p.is_absolute() {
                return Err(ApiError::invalid_params("The export path must be absolute."));
            }
            if !any_path && !agent_may_write(core, &p) {
                return Err(ApiError::invalid_params(format!(
                    "An agent may only export inside the home folder (not a hidden folder) or Twinlet's data folder; \
                     leave path out to use {}, or ask the user to export it with `twinlet workspace export`.",
                    core.env.paths.exports_dir().display()
                )));
            }
            p
        }
        None => core.env.paths.exports_dir().join(now.to_string()),
    };
    if dir.join("workspace.json").exists() {
        return Err(ApiError::already_exists("export", &dir.display().to_string()));
    }
    let mut devices = core.all_devices()?;
    devices.retain(|d| {
        d.status != twinlet_proto::model::DeviceStatus::Pending || core.store.device_get(&d.id).ok().flatten().is_some()
    });
    for d in &mut devices {
        // A snapshot is not live: no status or last-seen from this machine.
        d.status = twinlet_proto::model::DeviceStatus::NeverSeen;
        d.last_seen = None;
    }
    let areas = list_areas(core);
    let models = list_models(core);
    let ws = Workspace {
        twinlet_workspace: Default::default(),
        exported_at: Some(now),
        home: map_home(core),
        devices,
        contexts: core.store.context_list().map_err(ApiError::internal)?,
        rules: core.store.rule_list().map_err(ApiError::internal)?,
        sims: Some(crate::sims::list_specs(core)),
        model_instances: Some(core.store.instance_list().map_err(ApiError::internal)?),
        areas: Some(areas.clone()),
        models: Some(models.clone()),
    };
    let text = serde_json::to_vec_pretty(&ws).map_err(|e| ApiError::internal(e.to_string()))?;
    let io = |e: std::io::Error| {
        ApiError::new(ErrorCode::FileUnreadable)
            .with("path", dir.display().to_string())
            .with("detail", e.to_string())
    };
    std::fs::create_dir_all(&dir).map_err(io)?;
    crate::util::write_atomic(&dir.join("workspace.json"), &text, None).map_err(io)?;
    if q.include_files.unwrap_or(true) {
        for a in &areas {
            copy_dir(&core.env.paths.area_dir(&a.id), &dir.join("areas").join(&a.id)).map_err(io)?;
        }
        for m in &models {
            copy_dir(&core.env.paths.model_dir(&m.id), &dir.join("models").join(&m.id)).map_err(io)?;
        }
    }
    ok(WorkspaceExportResult {
        path: dir.display().to_string(),
        workspace: Some(ws),
    })
}

async fn workspace_import(core: &Arc<Core>, params: Json, person: bool) -> Result<Json, ApiError> {
    let q: WorkspaceImportParams = p(params.clone())?;
    let mode = q.mode.unwrap_or(WorkspaceImportParamsMode::Merge);
    // `demo` names the bundled workspace (written to the data directory first, since it is embedded).
    let path = if q.path == crate::demo::ALIAS {
        crate::demo::materialise(&core.env).map_err(|e| {
            ApiError::new(ErrorCode::FileUnreadable)
                .with("path", "demo")
                .with("detail", format!("the bundled demo could not be prepared: {e}"))
        })?
    } else {
        PathBuf::from(&q.path)
    };
    let unreadable = |d: String| {
        ApiError::new(ErrorCode::FileUnreadable)
            .with("path", q.path.clone())
            .with("detail", d)
    };
    let meta = std::fs::metadata(&path).map_err(|e| unreadable(e.to_string()))?;
    // Sketch folders are written by agents (sketch.write): they are never a workspace.
    let sketches = core.env.paths.sketches_dir();
    let sketches = sketches.canonicalize().unwrap_or(sketches);
    if path.canonicalize().is_ok_and(|p| p.starts_with(&sketches)) {
        return Err(unreadable("a sketch folder is not a workspace".into()));
    }
    let (file, base) = if meta.is_dir() {
        (path.join("workspace.json"), path.clone())
    } else {
        (path.clone(), path.parent().map(Path::to_path_buf).unwrap_or_default())
    };
    let bytes = std::fs::read(&file).map_err(|e| unreadable(e.to_string()))?;
    let ws: Workspace =
        serde_json::from_slice(&bytes).map_err(|e| unreadable(format!("not a Twinlet workspace: {e}")))?;
    if mode == WorkspaceImportParamsMode::Merge {
        // The same gate as rule.create: a rule that commands a real (non-simulated) device acts on the
        // world by itself, so importing one needs a person's approval too. Real means real here or in the
        // workspace (a device it declares that is not one of its simulators).
        let sim_ids: HashSet<&str> = ws.sims.iter().flatten().map(|s| s.id.as_str()).collect();
        let real_device = |id: &str| -> Option<String> {
            if let Some(d) = core.store.device_get(id).ok().flatten() {
                return (!d.simulated).then_some(d.name);
            }
            ws.devices
                .iter()
                .find(|d| d.id == id && !sim_ids.contains(id))
                .map(|d| d.name.clone())
        };
        let real: Vec<String> = ws
            .rules
            .iter()
            .filter(|r| core.store.rule_get(&r.id).ok().flatten().is_none())
            .flat_map(|r| r.actions.iter().flatten())
            .filter_map(|a| match a {
                RuleAction::Command(c) => real_device(&c.device_id).map(|n| format!("\"{}\" to {n}", c.name)),
                _ => None,
            })
            .collect();
        if !real.is_empty() {
            let ask = Ask {
                summary: format!(
                    "Import the workspace in {}, whose rules send command {} by themselves when they fire",
                    q.path,
                    real.join(" and ")
                ),
                effects: vec!["A real device will act automatically, without asking again".into()],
                always: None,
            };
            if let Gate::Required(r) = core
                .approvals
                .gate(core, "workspace.import", &params, ask, person)
                .await?
            {
                return ok(r);
            }
        }
    }
    if mode == WorkspaceImportParamsMode::Replace {
        let ask = Ask {
            summary: format!("Replace everything in Twinlet with the workspace in {}", q.path),
            effects: vec![
                "Current devices, contexts, rules and simulators are deleted with their history".into(),
                "The workspace's items are added in their place".into(),
            ],
            always: None,
        };
        if let Gate::Required(r) = core
            .approvals
            .gate(core, "workspace.import", &params, ask, person)
            .await?
        {
            return ok(r);
        }
        core.sims.stop_all();
        for d in core.store.device_list().map_err(ApiError::internal)? {
            core.link.close(&d.id, twinlet_proto::tlp::ByeReason::Other);
            let _ = core.secrets.lock().unwrap().remove_key(&d.id);
        }
        for s in crate::sims::list_specs(core) {
            let _ = std::fs::remove_file(core.env.paths.sim_file(&s.id));
        }
        core.store.clear_user_data().map_err(ApiError::internal)?;
    }
    let mut added = WorkspaceImportDoneAdded::default();
    let mut skipped = Vec::new();
    let now = core.now();
    let sim_ids: HashSet<String> = ws.sims.iter().flatten().map(|s| s.id.clone()).collect();
    // Simulators first: they define their devices.
    let mut n = 0;
    for spec in ws.sims.iter().flatten() {
        if core.store.device_get(&spec.id).map_err(ApiError::internal)?.is_some()
            || core.env.paths.sim_file(&spec.id).exists()
        {
            skipped.push(format!("simulator {}", spec.id));
            continue;
        }
        if crate::sims::check_spec(spec).is_err() {
            skipped.push(format!("simulator {} (invalid spec)", spec.id));
            continue;
        }
        // Replay files are relative to the workspace folder: copy them next to the stored specs so the
        // simulator keeps working when the imported folder goes away.
        let spec = &crate::sims::localise_files(core, spec, &base).map_err(unreadable)?;
        crate::sims::save_spec(core, spec)?;
        let mut rec = crate::sims::device_from_spec(spec, now);
        if let Some(d) = ws.devices.iter().find(|d| d.id == spec.id) {
            rec.position = d.position.clone();
            rec.tags = d.tags.clone().unwrap_or_default();
            rec.notes = d.notes.clone().unwrap_or_default();
        }
        core.store.device_insert(&rec).map_err(ApiError::internal)?;
        let _ = core.secrets.lock().unwrap().set_key(&spec.id, &core.entropy().key());
        n += 1;
    }
    added.sims = Some(n);
    let mut n = 0;
    for d in &ws.devices {
        if sim_ids.contains(&d.id) {
            continue;
        }
        if core.store.device_get(&d.id).map_err(ApiError::internal)?.is_some()
            || d.uid
                .as_ref()
                .is_some_and(|u| core.store.device_by_uid(u).ok().flatten().is_some())
        {
            skipped.push(format!("device {}", d.id));
            continue;
        }
        let rec = crate::store::DeviceRec {
            id: d.id.clone(),
            name: d.name.clone(),
            kind: serde_json::to_value(d.kind)
                .ok()
                .and_then(|v| v.as_str().map(str::to_string))
                .unwrap_or("other".into()),
            // Only a device the workspace's own simulators define is simulated: a "simulated" flag
            // without a simulator would let a real board that later connects with this uid skip the
            // approvals real devices need.
            simulated: false,
            uid: d.uid.clone(),
            board: d.board.clone(),
            transport: d.transport.clone(),
            approved: true,
            last_seen: None,
            firmware: d.firmware.clone(),
            sketch_id: d.firmware.as_ref().and_then(|f| f.sketch_id.clone()),
            metrics: d.metrics.clone(),
            commands: d.commands.clone(),
            position: d.position.clone(),
            bridge: d.bridge.clone(),
            interval_ms: d.interval_ms.unwrap_or(5000),
            tags: d.tags.clone().unwrap_or_default(),
            notes: d.notes.clone().unwrap_or_default(),
            created_at: now,
        };
        core.store.device_insert(&rec).map_err(ApiError::internal)?;
        n += 1;
    }
    added.devices = Some(n);
    let mut n = 0;
    for c in &ws.contexts {
        if core.store.context_get(&c.id).map_err(ApiError::internal)?.is_some() {
            skipped.push(format!("context {}", c.id));
            continue;
        }
        let mut c = c.clone();
        c.members
            .retain(|m| core.store.device_get(&m.device_id).ok().flatten().is_some());
        core.store.context_put(&c).map_err(ApiError::internal)?;
        n += 1;
    }
    added.contexts = Some(n);
    let mut n = 0;
    for r in &ws.rules {
        if core.store.rule_get(&r.id).map_err(ApiError::internal)?.is_some() || check_rule(core, r).is_err() {
            skipped.push(format!("rule {}", r.id));
            continue;
        }
        let mut r = r.clone();
        r.state = Some(RuleState::Unknown);
        r.since = None;
        core.store.rule_put(&r).map_err(ApiError::internal)?;
        n += 1;
    }
    added.rules = Some(n);
    // Area and model files travel beside the workspace file.
    let mut n = 0;
    for a in ws.areas.iter().flatten() {
        let src = base.join("areas").join(&a.id);
        let dst = core.env.paths.area_dir(&a.id);
        if dst.exists() {
            skipped.push(format!("area {}", a.id));
        } else if src.join("meta.json").is_file() && twinlet_proto::tlp::is_slug_id(&a.id) {
            copy_dir(&src, &dst).map_err(|e| unreadable(e.to_string()))?;
            n += 1;
        }
    }
    added.areas = Some(n);
    let mut n = 0;
    for m in ws.models.iter().flatten() {
        let src = base.join("models").join(&m.id);
        let dst = core.env.paths.model_dir(&m.id);
        if dst.exists() {
            skipped.push(format!("model {}", m.id));
        } else if src.join("meta.json").is_file() && twinlet_proto::tlp::is_slug_id(&m.id) {
            copy_dir(&src, &dst).map_err(|e| unreadable(e.to_string()))?;
            n += 1;
        }
    }
    added.models = Some(n);
    let models: HashSet<String> = list_models(core).into_iter().map(|m| m.id).collect();
    for i in ws.model_instances.iter().flatten() {
        if models.contains(&i.model_id) {
            let exists = core
                .store
                .instance_list()
                .map_err(ApiError::internal)?
                .iter()
                .any(|x| x.id == i.id);
            if exists {
                skipped.push(format!("model instance {}", i.id));
            } else {
                core.store.instance_put(i).map_err(ApiError::internal)?;
            }
        }
    }
    if let Some(home) = &ws.home
        && (mode == WorkspaceImportParamsMode::Replace || map_home(core).is_none())
    {
        let _ = core
            .store
            .kv_set("map.home", &serde_json::to_string(home).unwrap_or_default());
    }
    // Start the imported simulators.
    for spec in ws.sims.iter().flatten() {
        if !skipped.iter().any(|s| s == &format!("simulator {}", spec.id)) {
            let _ = crate::sims::start(core, &spec.id);
        }
    }
    for what in [
        MapChangedNotificationWhat::Home,
        MapChangedNotificationWhat::Areas,
        MapChangedNotificationWhat::Instances,
    ] {
        core.emit(Notification::MapChanged(MapChangedNotification { what }));
    }
    core.emit(Notification::ContextChanged(ContextChangedNotification {
        what: ContextChangedNotificationWhat::Contexts,
        id: None,
    }));
    for d in core.store.device_list().unwrap_or_default() {
        core.device_changed(&d.id);
    }
    crate::rules::evaluate_all(core);
    let _ = Value::Bool(true);
    ok(WorkspaceImportDone { added, skipped })
}
