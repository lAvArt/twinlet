// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT

//! Every control-API method: params are checked against the contract, approvals are applied,
//! daemon-owned methods run here (space, simulators and workspaces in `methods_space`), and
//! capability methods are routed to their service. In debug builds every result is validated
//! against the contract, so a shape bug fails loudly in tests instead of reaching a client.

use std::collections::{BTreeMap, HashSet};
use std::sync::Arc;
use std::time::Duration;

use serde::Serialize;
use serde::de::DeserializeOwned;
use serde_json::{Value as Json, json};
use twinlet_proto::api::*;
use twinlet_proto::model::{
    ApprovalModeSetting, ApprovalRequired, CommandDecl, Device, DeviceStatus, FlashTarget, FlashTargetOta,
    FlashTargetSerial, FlashTargetSsh, LogEntrySource, Provision, Sample, Transport, Value,
};
use twinlet_proto::rpc::{ClientKind, RpcError};
use twinlet_proto::{ApiError, ErrorCode, Safety};

use crate::approval::{Ask, Gate};
use crate::control::{Caller, Reply};
use crate::core::Core;
use crate::store::DeviceRec;

pub(crate) fn p<T: DeserializeOwned>(v: Json) -> Result<T, ApiError> {
    serde_json::from_value(v).map_err(|e| ApiError::invalid_params(e.to_string()))
}

pub(crate) fn ok<T: Serialize>(t: T) -> Result<Json, ApiError> {
    serde_json::to_value(t).map_err(|e| ApiError::internal(e.to_string()))
}

/// Hides every saved Wi-Fi password (and its escaped forms) in text shown to a non-person caller.
pub(crate) fn wifi_scrub(core: &Core) -> twinlet_forge::Scrub {
    twinlet_forge::Scrub::new(core.secrets.lock().unwrap().wifi().iter().map(|w| w.password.clone()))
}

fn required(r: ApprovalRequired) -> Result<Json, ApiError> {
    ok(r)
}

fn without_approval(mut v: Json) -> Json {
    if let Some(o) = v.as_object_mut() {
        o.remove("approval");
    }
    v
}

/// Run one request.
pub async fn handle(core: &Arc<Core>, caller: &Caller, method: &str, params: Json) -> Result<Json, Reply> {
    let Some(info) = twinlet_proto::method_info(method) else {
        return Err(Reply::Rpc(RpcError::method_not_found(method)));
    };
    twinlet_proto::schema::validate_params(method, &params)?;
    if info.safety == Safety::Human {
        let allowed = caller.person || (method == "wifi.set" && caller.client == ClientKind::Cli);
        if !allowed {
            return Err(Reply::Api(ApiError::new(ErrorCode::NotAllowed).with("method", method)));
        }
    }
    // A catalogue mirror and a pinned digest decide what board knowledge (and which board-index hosts)
    // Twinlet trusts, so only a person (or the command line they type) may choose them; an agent gets the
    // project's own catalogue with its published checksum.
    if method == "board.catalog_update"
        && (params.get("url").is_some() || params.get("sha256").is_some())
        && !(caller.person || caller.client == ClientKind::Cli)
    {
        return Err(Reply::Api(
            ApiError::new(ErrorCode::NotAllowed)
                .with("method", method)
                .with("detail", "url and sha256 are chosen by a person: call it without them"),
        ));
    }
    let mut r = dispatch(core, caller, method, params).await?;
    // Text a device or the serial port printed can echo the Wi-Fi password (firmware logging its
    // configuration, a build's header quoted back): only a person sees it as it is.
    if !caller.person && matches!(method, "serial.read" | "device.logs" | "event.list") {
        wifi_scrub(core).apply_json(&mut r);
    }
    if cfg!(debug_assertions)
        && let Err(e) = twinlet_proto::schema::validate_result(method, &r)
    {
        tracing::error!("{method} produced a result that violates the contract: {e}");
        return Err(Reply::Api(ApiError::internal(format!(
            "{method}: result violates the contract: {e}"
        ))));
    }
    Ok(r)
}

async fn dispatch(core: &Arc<Core>, caller: &Caller, method: &str, params: Json) -> Result<Json, ApiError> {
    let person = caller.person;
    match method {
        "system.status" => system_status(core).await,
        "system.doctor" => system_doctor(core).await,
        "approval.list" => ok(ApprovalListResult {
            approvals: core.approvals.pending(core),
        }),
        "approval.decide" => {
            let q: ApprovalDecideParams = p(params)?;
            core.approvals.decide(
                core,
                &q.id,
                q.decision == ApprovalDecideParamsDecision::Approve,
                q.always.unwrap_or(false),
            )?;
            ok(json!({"ok": true}))
        }
        "theme.show" => ok(ThemeShowResult {
            theme: core.theme.read().unwrap().clone(),
        }),
        "studio.open" => crate::studio::open(core, p(params)?).await,
        "system.open_url" => crate::studio::open_url(core, p(params)?).await,
        "settings.show" => ok(SettingsShowResult {
            settings: settings_view(core),
        }),
        "settings.set" => {
            let q: SettingsSetParams = p(params)?;
            {
                let mut s = core.settings.write().unwrap();
                if let Some(m) = q.approval_mode {
                    s.set_approval_mode(m).map_err(ApiError::internal)?;
                }
                if let Some(n) = q.network {
                    s.set_map_network(n).map_err(ApiError::internal)?;
                }
                if let Some(r) = q.rendering {
                    s.set_rendering(r == SettingsSetParamsRendering::Software)
                        .map_err(ApiError::internal)?;
                }
            }
            ok(SettingsSetResult {
                settings: settings_view(core),
            })
        }
        "wifi.list" => {
            let s = core.secrets.lock().unwrap();
            ok(WifiListResult {
                networks: s
                    .wifi()
                    .iter()
                    .map(|w| WifiListResultNetworksItem {
                        ssid: w.ssid.clone(),
                        default: Some(w.default),
                    })
                    .collect(),
            })
        }
        "wifi.set" => {
            let q: WifiSetParams = p(params)?;
            core.secrets
                .lock()
                .unwrap()
                .set_wifi(&q.ssid, q.password, q.default.unwrap_or(true))
                .map_err(ApiError::internal)?;
            ok(json!({"ok": true}))
        }
        "link.set_lan" => link_set_lan(core, params, person).await,
        "device.list" => device_list(core, p(params)?),
        "device.show" => device_show(core, p(params)?),
        "device.add" => device_add(core, p(params)?),
        "device.update" => device_update(core, p(params)?),
        "device.remove" => device_remove(core, params, person).await,
        "device.approve" => device_approve(core, params, person).await,
        "device.discover" => device_discover(core, p(params)?).await,
        "device.logs" => device_logs(core, p(params)?),
        "device.place" => device_place(core, p(params)?),
        "device.unplace" => {
            let q: DeviceUnplaceParams = p(params)?;
            let mut rec = core.device_rec(&q.device_id)?;
            rec.position = None;
            core.store.device_put(&rec).map_err(ApiError::internal)?;
            core.device_changed(&rec.id);
            ok(json!({"ok": true}))
        }
        "telemetry.latest" => telemetry_latest(core, p(params)?),
        "telemetry.query" => telemetry_query(core, p(params)?),
        "telemetry.wait" => telemetry_wait(core, p(params)?).await,
        "command.list" => {
            let q: CommandListParams = p(params)?;
            let rec = core.device_rec(&q.device_id)?;
            let always: Vec<String> = core
                .cfg()
                .auto_approve()
                .into_iter()
                .filter(|a| a.device_id == rec.id)
                .map(|a| a.command)
                .collect();
            ok(CommandListResult {
                commands: device_commands(&rec),
                always_allowed: Some(always),
            })
        }
        "command.send" => command_send(core, params, person).await,
        "command.status" => {
            let q: CommandStatusParams = p(params)?;
            let r = core
                .store
                .command_get(&q.command_id)
                .map_err(ApiError::internal)?
                .ok_or_else(|| ApiError::not_found("command", &q.command_id))?;
            let state = match r.state.as_str() {
                "acked" => CommandStatusResultState::Acked,
                "rejected" => CommandStatusResultState::Rejected,
                "timeout" => CommandStatusResultState::Timeout,
                _ => CommandStatusResultState::Sent,
            };
            ok(CommandStatusResult {
                command_id: r.id,
                device_id: r.device_id,
                name: r.name,
                state,
                sent_at: r.sent_at,
                acked_at: r.acked_at,
                result: r.result,
                err: r.err,
            })
        }
        "sketch.flash" => sketch_flash(core, params, person).await,
        "sketch.compile" => {
            // Forge cannot read the registry: a compile for a device gets that device's board.
            let mut params = params;
            if params.get("board").is_none()
                && let Some(id) = params.get("device_id").and_then(Json::as_str)
            {
                let rec = core.device_rec(id)?;
                if let Some(b) = rec.board {
                    params["board"] = json!(b);
                }
            }
            if let Some(o) = params.as_object_mut() {
                o.remove("device_id");
            }
            core.call_service(method, params).await
        }
        "serial.open" => {
            // config.toml decides the defaults the caller did not choose.
            let mut params = params;
            if params.get("adopt").is_none() {
                params["adopt"] = json!(core.cfg().serial_auto_adopt());
            }
            if params.get("reset").is_none() && core.cfg().serial_reset_on_open() {
                params["reset"] = json!(true);
            }
            core.call_service(method, params).await
        }
        "board.identify" => {
            let reset = params.get("probe").and_then(Json::as_str) == Some("reset");
            if reset {
                let port = params["port"].as_str().unwrap_or("").to_string();
                let ask = Ask {
                    summary: format!("Restart the board on {port} to read its start-up message"),
                    effects: vec![
                        "The board restarts: the program on it stops and starts again".into(),
                        "Boards with built-in USB disconnect for a moment".into(),
                    ],
                    always: None,
                };
                if let Gate::Required(r) = core.approvals.gate(core, method, &params, ask, person).await? {
                    return required(r);
                }
            }
            core.call_service(method, without_approval(params)).await
        }
        "serial.write" => serial_write(core, params, person).await,
        "serial.adopt" => {
            // The broker attaches the board to the link hub; the registry's view of the resulting
            // device (status, metrics as stored) is what the caller gets back.
            let mut r = core.call_service(method, params).await?;
            if let Some(id) = r["device"]["id"].as_str().map(str::to_string)
                && let Ok(Some(rec)) = core.store.device_get(&id)
            {
                r["device"] =
                    serde_json::to_value(core.device_view(&rec)).map_err(|e| ApiError::internal(e.to_string()))?;
            }
            Ok(r)
        }
        "serial.close" => {
            let port = params["port"].as_str().unwrap_or("").to_string();
            let r = core.call_service(method, params).await;
            if r.is_ok() {
                core.serial_grants.lock().unwrap().remove(&port);
            }
            r
        }
        m if m.starts_with("sim.")
            || m.starts_with("map.")
            || m.starts_with("model.")
            || m.starts_with("context.")
            || m.starts_with("rule.")
            || m.starts_with("event.")
            || m.starts_with("workspace.") =>
        {
            if core.service_for(m).is_some() && !matches!(m, "model.remove") {
                return route_guarded(core, m, params, person).await;
            }
            crate::methods_space::dispatch(core, caller, m, params).await
        }
        _ => route_guarded(core, method, params, person).await,
    }
}

/// Route to a service, applying the approval gate for guarded and hardware methods first.
async fn route_guarded(core: &Arc<Core>, method: &str, params: Json, person: bool) -> Result<Json, ApiError> {
    let info = twinlet_proto::method_info(method).expect("known method");
    // The person's "internet features" switch covers every network-class method, not only map downloads.
    if info.safety == Safety::Network && !(core.env.network && core.cfg().map_network()) {
        return Err(ApiError::new(ErrorCode::NetworkDisabled));
    }
    let needs = matches!(info.safety, Safety::Guarded | Safety::Hardware) && method != "serial.request_access";
    if needs {
        let ask = Ask {
            summary: format!("{} ({})", info.summary.trim_end_matches('.'), short_args(&params)),
            effects: vec![match info.safety {
                Safety::Hardware => "Changes a real device".to_string(),
                _ => "Deletes data or downloads a lot".to_string(),
            }],
            always: None,
        };
        if let Gate::Required(r) = core.approvals.gate(core, method, &params, ask, person).await? {
            return required(r);
        }
    }
    core.call_service(method, without_approval(params)).await
}

fn short_args(params: &Json) -> String {
    let t = crate::util::canonical_json(&without_approval(params.clone()));
    let t: String = t.chars().take(120).collect();
    t
}

// ---- system ----------------------------------------------------------------------------------------------

fn settings_view(core: &Core) -> twinlet_proto::model::Settings {
    let cfg = core.cfg();
    twinlet_proto::model::Settings {
        approval_mode: cfg.approval_mode(),
        network: cfg.map_network(),
        rendering: if cfg.software_rendering() {
            twinlet_proto::model::SettingsRendering::Software
        } else {
            twinlet_proto::model::SettingsRendering::Auto
        },
        lan: cfg.lan(),
    }
}

async fn call_quick(core: &Core, method: &str, params: Json) -> Option<Json> {
    core.service_for(method)?;
    tokio::time::timeout(Duration::from_secs(3), core.call_service(method, params))
        .await
        .ok()?
        .ok()
}

async fn system_status(core: &Arc<Core>) -> Result<Json, ApiError> {
    let devices = core.store.device_list().map_err(ApiError::internal)?;
    let rules = core.store.rule_list().map_err(ApiError::internal)?;
    let contexts = core.store.context_list().map_err(ApiError::internal)?;
    let pending = core.link.pending_ids();
    let online = devices
        .iter()
        .filter(|d| core.status_of(d) == DeviceStatus::Online)
        .count();
    let triggered = rules
        .iter()
        .filter(|r| r.state == Some(twinlet_proto::model::RuleState::Triggered))
        .count();
    let mode = core.cfg().approval_mode();
    let mut attention: Vec<String> = Vec::new();
    let approvals = core.approvals.pending(core);
    if !approvals.is_empty() {
        attention.push(format!(
            "{} request(s) are waiting for a person's approval.",
            approvals.len()
        ));
    }
    if !pending.is_empty() {
        attention.push(format!("{} new device(s) are waiting to be approved.", pending.len()));
    }
    for r in rules
        .iter()
        .filter(|r| r.state == Some(twinlet_proto::model::RuleState::Triggered))
    {
        attention.push(format!("Rule \"{}\" is triggered.", r.name));
    }
    if mode == ApprovalModeSetting::Off {
        attention.push("Approvals are switched off: real hardware changes happen without asking anyone.".into());
    }
    if mode == ApprovalModeSetting::Desktop && !crate::approval::can_show(core) {
        attention.push(
            "No Twinlet panel or studio is open, so requests that need a person's approval wait until one is \
             opened (`twinlet studio`)."
                .into(),
        );
    }
    let serial = match call_quick(core, "serial.ports", json!({})).await {
        Some(v) => {
            let ports = v["ports"].as_array().cloned().unwrap_or_default();
            let denied = ports.iter().any(|p| p["access"] == "denied");
            let open = ports.iter().filter(|p| p["state"] != "closed").count();
            if denied {
                attention.push("Twinlet may not use USB ports yet: allow USB access in the panel.".into());
            }
            Some(SystemStatusResultSerial {
                ports: ports.len() as i64,
                access: if ports.is_empty() {
                    SystemStatusResultSerialAccess::NoPorts
                } else if denied {
                    SystemStatusResultSerialAccess::Denied
                } else {
                    SystemStatusResultSerialAccess::Ok
                },
                open: Some(open as i64),
            })
        }
        None => None,
    };
    let toolchain_ready = call_quick(core, "toolchain.status", json!({}))
        .await
        .map(|v| !v["arduino_cli"].is_null() && v["platforms"].as_array().is_some_and(|a| !a.is_empty()));
    if let Some(extra) = &core.opts.serial_attention {
        attention.extend(extra());
    }
    attention.extend(core.attention.lock().unwrap().iter().cloned());
    let lan = core.link.tcp_lan();
    ok(SystemStatusResult {
        version: core.env.version.to_string(),
        contracts_version: twinlet_proto::CONTRACTS_VERSION,
        uptime_s: Some(((core.now() - core.started_at) / 1000).max(0)),
        link: SystemStatusResultLink {
            lan,
            port: core
                .link
                .tcp_port()
                .map(i64::from)
                .unwrap_or_else(|| core.cfg().tcp_port().into()),
            addresses: if lan { Some(local_addresses()) } else { None },
            mdns: Some(core.link.mdns_running()),
        },
        counts: SystemStatusResultCounts {
            devices: Some(devices.len() as i64),
            online: Some(online as i64),
            pending: Some(pending.len() as i64),
            simulated: Some(devices.iter().filter(|d| d.simulated).count() as i64),
            contexts: Some(contexts.len() as i64),
            rules_triggered: Some(triggered as i64),
        },
        approval_mode: mode,
        studio_open: Some(core.presence.studios.load(std::sync::atomic::Ordering::SeqCst) > 0),
        wifi_configured: Some(!core.secrets.lock().unwrap().wifi().is_empty()),
        serial,
        toolchain_ready,
        attention,
        first_run: devices.is_empty(),
    })
}

/// Addresses of this machine on the local network (for "devices connect to ...").
pub fn local_addresses() -> Vec<String> {
    // Without a netlink crate: the address the kernel would use for an outbound route, found by
    // "connecting" a UDP socket (no packet is sent).
    let mut v = Vec::new();
    if let Ok(s) = std::net::UdpSocket::bind("0.0.0.0:0")
        && s.connect("192.0.2.1:9").is_ok()
        && let Ok(a) = s.local_addr()
        && !a.ip().is_unspecified()
    {
        v.push(a.ip().to_string());
    }
    v
}

async fn system_doctor(core: &Arc<Core>) -> Result<Json, ApiError> {
    let mut checks = Vec::new();
    let mut add = |id: &str, ok: bool, title: &str, detail: Option<String>, fix: Option<String>| {
        checks.push(SystemDoctorResultChecksItem {
            id: id.into(),
            ok,
            title: title.into(),
            detail,
            fix,
        });
    };
    let p = &core.env.paths;
    let writable = crate::util::write_atomic(&p.state_dir.join(".doctor"), b"ok", None).is_ok();
    let _ = std::fs::remove_file(p.state_dir.join(".doctor"));
    add(
        "data_dir",
        writable,
        "Twinlet's folders can be written",
        Some(p.data_dir.display().to_string()),
        (!writable).then(|| format!("Check the permissions of {}", p.data_dir.display())),
    );
    let db = core.store.size_bytes();
    add(
        "database",
        db.is_ok(),
        "The database opens",
        db.as_ref().ok().map(|b| format!("{} KB", b / 1024)),
        db.err(),
    );
    add(
        "control_socket",
        p.control_socket().exists(),
        "The control socket is listening",
        Some(p.control_socket().display().to_string()),
        None,
    );
    let studio = core.studio.read().unwrap().clone();
    add(
        "studio_server",
        studio.is_some(),
        "The studio server runs on this computer only",
        studio.map(|s| format!("127.0.0.1:{}", s.port)),
        None,
    );
    add(
        "device_listener",
        core.link.tcp_port().is_some(),
        if core.link.tcp_lan() {
            "Devices on the local network can connect"
        } else {
            "Simulators and local devices can connect (local network off)"
        },
        core.link.tcp_port().map(|p| format!("TCP port {p}")),
        None,
    );
    let theme = crate::theme::theme_path(&core.opts).filter(|p| p.exists());
    add(
        "theme",
        true,
        if theme.is_some() {
            "The studio follows the Omarchy theme"
        } else {
            "No Omarchy theme found: the studio uses its built-in theme"
        },
        theme.map(|p| p.display().to_string()),
        None,
    );
    let browser = crate::studio::find_browser(core);
    let has_browser = browser.is_some();
    add(
        "browser",
        has_browser,
        "A Chromium-based browser is available for the studio window",
        browser.map(|b| b.display().to_string()),
        (!has_browser).then(|| ApiError::new(ErrorCode::BrowserMissing).hint()),
    );
    let mode = core.cfg().approval_mode();
    add(
        "approvals",
        mode != ApprovalModeSetting::Off,
        "A person approves changes to real hardware",
        Some(format!("approval mode: {}", mode.as_str())),
        (mode == ApprovalModeSetting::Off).then(|| "Set safety.approval = \"desktop\" in config.toml".to_string()),
    );
    add(
        "network",
        true,
        if core.env.network && core.cfg().map_network() {
            "Map downloads are allowed (only when you ask for them)"
        } else {
            "Network features are off"
        },
        None,
        None,
    );
    if let Some(v) = call_quick(core, "serial.ports", json!({})).await {
        let ports = v["ports"].as_array().cloned().unwrap_or_default();
        let denied = ports.iter().any(|p| p["access"] == "denied");
        add(
            "serial",
            !denied,
            "USB serial ports can be used",
            Some(format!("{} port(s)", ports.len())),
            denied
                .then(|| "Press \"Allow USB access\" in the Twinlet panel, or call serial_request_access.".to_string()),
        );
    }
    if let Some(extra) = &core.opts.doctor_checks {
        for c in extra() {
            if let Ok(i) = serde_json::from_value::<SystemDoctorResultChecksItem>(c) {
                add(&i.id, i.ok, &i.title, i.detail, i.fix);
            }
        }
    }
    if let Some(v) = call_quick(core, "toolchain.status", json!({})).await {
        let found = !v["arduino_cli"].is_null();
        add(
            "toolchain",
            found,
            "The Arduino build tool is available",
            v["arduino_cli"]["path"].as_str().map(str::to_string),
            (!found).then(|| "Call toolchain_install_core: Twinlet fetches a pinned copy on first use.".to_string()),
        );
    }
    ok(SystemDoctorResult { checks })
}

async fn link_set_lan(core: &Arc<Core>, params: Json, person: bool) -> Result<Json, ApiError> {
    let q: LinkSetLanParams = p(params.clone())?;
    if q.enabled {
        let ask = Ask {
            summary: "Let devices on the local network connect to Twinlet (TCP port 4810, paired devices only)".into(),
            effects: vec![
                "Twinlet listens on the local network, not only on this computer".into(),
                "Traffic on the local network is authenticated but not encrypted".into(),
            ],
            always: None,
        };
        if let Gate::Required(r) = core.approvals.gate(core, "link.set_lan", &params, ask, person).await? {
            return required(r);
        }
    }
    core.settings
        .write()
        .unwrap()
        .set_lan(q.enabled)
        .map_err(ApiError::internal)?;
    crate::link::start_tcp(core, q.enabled)
        .await
        .map_err(ApiError::internal)?;
    ok(LinkSetLanDone {
        lan: q.enabled,
        addresses: q.enabled.then(local_addresses),
    })
}

// ---- devices ---------------------------------------------------------------------------------------------

pub(crate) fn device_commands(rec: &DeviceRec) -> Vec<CommandDecl> {
    let mut v = rec.commands.clone();
    if let Some(b) = &rec.bridge {
        for c in b.commands.iter().flatten() {
            if !v.iter().any(|x| x.name == c.name) {
                v.push(CommandDecl {
                    name: c.name.clone(),
                    label: None,
                    args: c.args.clone(),
                });
            }
        }
    }
    v
}

fn device_list(core: &Arc<Core>, q: DeviceListParams) -> Result<Json, ApiError> {
    let mut devices = core.all_devices()?;
    if let Some(s) = q.status {
        devices.retain(|d| d.status == s);
    }
    if let Some(sim) = q.simulated {
        devices.retain(|d| d.simulated == sim);
    }
    if let Some(tag) = &q.tag {
        devices.retain(|d| d.tags.as_ref().is_some_and(|t| t.contains(tag)));
    }
    if let Some(ctx) = &q.context_id {
        let c = core
            .store
            .context_get(ctx)
            .map_err(ApiError::internal)?
            .ok_or_else(|| ApiError::not_found("context", ctx))?;
        let recs = core.store.device_list().map_err(ApiError::internal)?;
        let ids: HashSet<String> = crate::space::members(&c, &recs).into_iter().map(|(id, _)| id).collect();
        devices.retain(|d| ids.contains(&d.id));
    }
    ok(DeviceListResult { devices })
}

fn find_device(core: &Arc<Core>, id: &str) -> Result<Device, ApiError> {
    if let Some(rec) = core.store.device_get(id).map_err(ApiError::internal)? {
        return Ok(core.device_view(&rec));
    }
    core.link
        .pending_devices(core.now())
        .into_iter()
        .find(|d| d.id == id)
        .ok_or_else(|| ApiError::not_found("device", id))
}

fn device_show(core: &Arc<Core>, q: DeviceShowParams) -> Result<Json, ApiError> {
    let device = find_device(core, &q.device_id)?;
    let latest = if device.status == DeviceStatus::Pending && core.store.device_get(&device.id).ok().flatten().is_none()
    {
        core.link
            .pending_latest(&device.id)
            .into_iter()
            .map(|(metric, ts, value)| Sample {
                device_id: device.id.clone(),
                metric,
                ts,
                value,
            })
            .collect()
    } else {
        core.latest(&device.id)
    };
    let contexts = contexts_of(core, &device.id);
    let last_log = core
        .store
        .log_list(&device.id, None, None, None, 0)
        .map_err(ApiError::internal)?
        .pop();
    ok(DeviceShowResult {
        device,
        latest,
        contexts,
        last_log,
    })
}

pub(crate) fn contexts_of(core: &Core, device_id: &str) -> Vec<String> {
    let recs = core.store.device_list().unwrap_or_default();
    core.store
        .context_list()
        .unwrap_or_default()
        .iter()
        .filter(|c| crate::space::members(c, &recs).iter().any(|(id, _)| id == device_id))
        .map(|c| c.id.clone())
        .collect()
}

fn device_add(core: &Arc<Core>, q: DeviceAddParams) -> Result<Json, ApiError> {
    let id = match &q.id {
        Some(id) => {
            if core.store.device_get(id).map_err(ApiError::internal)?.is_some() || core.link.is_pending(id) {
                return Err(ApiError::already_exists("device", id));
            }
            id.clone()
        }
        None => core.free_device_id(&q.name),
    };
    let now = core.now();
    let rec = DeviceRec {
        id: id.clone(),
        name: q.name.clone(),
        kind: q.kind.as_str().into(),
        simulated: false,
        uid: None,
        board: q.board.clone(),
        transport: q
            .transport
            .clone()
            .unwrap_or(Transport::Tcp(twinlet_proto::model::TransportTcp { peer: None })),
        approved: true,
        last_seen: None,
        firmware: None,
        sketch_id: None,
        metrics: vec![],
        commands: vec![],
        position: None,
        bridge: None,
        interval_ms: q.interval_ms.unwrap_or(5000),
        tags: q.tags.clone().unwrap_or_default(),
        notes: q.notes.clone().unwrap_or_default(),
        created_at: now,
    };
    core.store.device_insert(&rec).map_err(ApiError::internal)?;
    // Path 1 of pairing: the key is created now and baked in at flash time.
    let key = core.entropy().key();
    core.secrets
        .lock()
        .unwrap()
        .set_key(&id, &key)
        .map_err(ApiError::internal)?;
    if let Transport::Ssh(t) = &rec.transport {
        crate::link::start_ssh(core, &id, t);
    }
    core.device_changed(&id);
    ok(DeviceAddResult {
        device: core.device_view(&rec),
    })
}

fn device_update(core: &Arc<Core>, q: DeviceUpdateParams) -> Result<Json, ApiError> {
    let mut rec = core.device_rec(&q.device_id)?;
    if let Some(n) = q.name {
        rec.name = n;
    }
    if let Some(b) = q.board {
        rec.board = Some(b);
    }
    let mut ssh_changed = false;
    if let Some(t) = q.transport {
        ssh_changed = matches!(t, Transport::Ssh(_)) || matches!(rec.transport, Transport::Ssh(_));
        rec.transport = t;
    }
    if let Some(t) = q.tags {
        rec.tags = t;
    }
    if let Some(n) = q.notes {
        rec.notes = n;
    }
    if let Some(i) = q.interval_ms {
        rec.interval_ms = i;
        crate::link::send_interval(core, &rec.id, i);
    }
    core.store.device_put(&rec).map_err(ApiError::internal)?;
    if ssh_changed {
        match &rec.transport {
            Transport::Ssh(t) => crate::link::start_ssh(core, &rec.id, t),
            _ => crate::link::stop_ssh(core, &rec.id),
        }
    }
    core.device_changed(&rec.id);
    ok(DeviceUpdateResult {
        device: core.device_view(&rec),
    })
}

async fn device_remove(core: &Arc<Core>, params: Json, person: bool) -> Result<Json, ApiError> {
    let q: DeviceRemoveParams = p(params.clone())?;
    let rec = core.device_rec(&q.device_id)?;
    let keep = q.keep_history.unwrap_or(false);
    let ask = Ask {
        summary: format!("Remove device \"{}\" from Twinlet", rec.name),
        effects: vec![if keep {
            "Its registration and pairing key are deleted; its history is kept".into()
        } else {
            "Its registration, pairing key and all of its history are deleted".into()
        }],
        always: None,
    };
    if let Gate::Required(r) = core.approvals.gate(core, "device.remove", &params, ask, person).await? {
        return required(r);
    }
    core.link.close(&rec.id, twinlet_proto::tlp::ByeReason::Other);
    crate::link::stop_ssh(core, &rec.id);
    core.store.device_delete(&rec.id, keep).map_err(ApiError::internal)?;
    let _ = core.secrets.lock().unwrap().remove_key(&rec.id);
    core.emit(Notification::DeviceRemoved(DeviceRemovedNotification {
        device_id: rec.id.clone(),
    }));
    ok(json!({"ok": true}))
}

async fn device_approve(core: &Arc<Core>, params: Json, person: bool) -> Result<Json, ApiError> {
    let q: DeviceApproveParams = p(params.clone())?;
    if !core.link.is_pending(&q.device_id) {
        return Err(ApiError::not_found("pending device", &q.device_id));
    }
    let ask = Ask {
        summary: format!(
            "Approve the new device \"{}\" that connected over the local network",
            q.device_id
        ),
        effects: vec![
            "The device gets a pairing key and may send data and receive commands".into(),
            "The key travels once in clear text on the local network".into(),
        ],
        always: None,
    };
    if let Gate::Required(r) = core
        .approvals
        .gate(core, "device.approve", &params, ask, person)
        .await?
    {
        return required(r);
    }
    let id = crate::link::approve_pending(core, &q.device_id, q.new_id.as_deref(), q.name.as_deref())?;
    // The session sends the welcome and registers itself; give it a moment so the answer shows online.
    for _ in 0..20 {
        if core.link.is_online(&id, 60) {
            break;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    let rec = core.device_rec(&id)?;
    ok(DeviceApproveDone {
        device: core.device_view(&rec),
    })
}

async fn device_discover(core: &Arc<Core>, q: DeviceDiscoverParams) -> Result<Json, ApiError> {
    let timeout = q.timeout_s.unwrap_or(3.0);
    let serial: Vec<twinlet_proto::model::Board> = match call_quick(core, "board.list", json!({})).await {
        Some(v) => serde_json::from_value(v["connected"].clone()).unwrap_or_default(),
        None => vec![],
    };
    let network = if core.opts.mdns {
        crate::link::browse_arduino(Duration::from_secs_f64(timeout))
            .await
            .into_iter()
            .map(|(name, address, board)| DeviceDiscoverResultNetworkItem {
                name,
                address,
                service: "_arduino._tcp".into(),
                board,
            })
            .collect()
    } else {
        vec![]
    };
    ok(DeviceDiscoverResult {
        serial,
        network,
        pending: core.link.pending_ids(),
    })
}

fn device_logs(core: &Arc<Core>, q: DeviceLogsParams) -> Result<Json, ApiError> {
    core.device_rec(&q.device_id)?;
    let limit = q.limit.unwrap_or(100);
    let src = q.source.map(|s| match s {
        DeviceLogsParamsSource::Device => LogEntrySource::Device,
        DeviceLogsParamsSource::Link => LogEntrySource::Link,
        DeviceLogsParamsSource::Toolchain => LogEntrySource::Toolchain,
    });
    let mut entries = core
        .store
        .log_list(&q.device_id, q.since, q.level, src, limit)
        .map_err(ApiError::internal)?;
    let truncated = entries.len() as i64 > limit;
    if truncated {
        entries.remove(0);
    }
    ok(DeviceLogsResult { entries, truncated })
}

fn device_place(core: &Arc<Core>, q: DevicePlaceParams) -> Result<Json, ApiError> {
    let mut rec = core.device_rec(&q.device_id)?;
    let mut pos = q.position;
    pos.height_m = Some(pos.height_m.unwrap_or(0.0));
    pos.heading_deg = Some(pos.heading_deg.unwrap_or(0.0));
    rec.position = Some(pos.clone());
    core.store.device_put(&rec).map_err(ApiError::internal)?;
    let contexts = crate::space::containing(&core.store.context_list().map_err(ApiError::internal)?, &pos);
    core.device_changed(&rec.id);
    crate::rules::evaluate_all(core);
    ok(DevicePlaceResult {
        device: core.device_view(&rec),
        contexts,
    })
}

// ---- telemetry -------------------------------------------------------------------------------------------

fn member_ids(core: &Core, context_id: &str) -> Result<Vec<String>, ApiError> {
    let ctx = core
        .store
        .context_get(context_id)
        .map_err(ApiError::internal)?
        .ok_or_else(|| ApiError::not_found("context", context_id))?;
    let recs = core.store.device_list().map_err(ApiError::internal)?;
    Ok(crate::space::members(&ctx, &recs)
        .into_iter()
        .map(|(id, _)| id)
        .collect())
}

fn telemetry_latest(core: &Arc<Core>, q: TelemetryLatestParams) -> Result<Json, ApiError> {
    let ids: Vec<String> = match (&q.device_ids, &q.context_id) {
        (Some(ids), _) => ids.clone(),
        (None, Some(c)) => member_ids(core, c)?,
        (None, None) => core.all_devices()?.into_iter().map(|d| d.id).collect(),
    };
    let wanted: Option<HashSet<&String>> = q.metrics.as_ref().map(|m| m.iter().collect());
    let mut samples = Vec::new();
    for id in &ids {
        let mut s = core.latest(id);
        if s.is_empty() && core.link.is_pending(id) {
            s = core
                .link
                .pending_latest(id)
                .into_iter()
                .map(|(metric, ts, value)| Sample {
                    device_id: id.clone(),
                    metric,
                    ts,
                    value,
                })
                .collect();
        }
        samples.extend(
            s.into_iter()
                .filter(|x| wanted.as_ref().is_none_or(|w| w.contains(&x.metric))),
        );
    }
    ok(TelemetryLatestResult {
        samples,
        now: core.now(),
    })
}

fn telemetry_query(core: &Arc<Core>, q: TelemetryQueryParams) -> Result<Json, ApiError> {
    let ids: Vec<String> = match (&q.device_id, &q.context_id) {
        (Some(d), _) => {
            if core.store.device_get(d).map_err(ApiError::internal)?.is_none() {
                return Err(ApiError::not_found("device", d));
            }
            vec![d.clone()]
        }
        (None, Some(c)) => member_ids(core, c)?,
        (None, None) => return Err(ApiError::invalid_params("Give device_id or context_id.")),
    };
    let now = core.now();
    let (from, to) = match q.last_s {
        Some(s) => (now - s * 1000, now),
        None => (q.from.unwrap_or(now - 3_600_000), q.to.unwrap_or(now)),
    };
    if from > to {
        return Err(ApiError::invalid_params("\"from\" is after \"to\"."));
    }
    let limit = q.limit.unwrap_or(500);
    let bucket_ms = q.bucket_s.unwrap_or(0) * 1000;
    let unit = ids.iter().find_map(|id| {
        core.store
            .device_get(id)
            .ok()
            .flatten()
            .and_then(|d| d.metrics.into_iter().find(|m| m.key == q.metric))
            .and_then(|m| m.unit)
    });
    let mut all: Vec<Sample> = Vec::new();
    const CAP: i64 = 200_000;
    for id in &ids {
        let raw = core
            .store
            .samples_range(
                id,
                &q.metric,
                from,
                to,
                if bucket_ms == 0 { limit + 1 } else { CAP },
                bucket_ms == 0,
            )
            .map_err(ApiError::internal)?;
        all.extend(core.samples_from_raw(&raw));
    }
    all.sort_by_key(|s| s.ts);
    let mut points: Vec<TelemetryQueryResultPointsItem> = if bucket_ms == 0 {
        all.into_iter()
            .map(|s| TelemetryQueryResultPointsItem {
                ts: s.ts,
                value: Some(s.value),
                n: None,
            })
            .collect()
    } else {
        let agg = q.aggregate.unwrap_or(twinlet_proto::model::Aggregate::Avg);
        let mut buckets: BTreeMap<i64, crate::space::Agg> = BTreeMap::new();
        for s in &all {
            let b = from + ((s.ts - from) / bucket_ms) * bucket_ms;
            buckets.entry(b).or_default().add(s.ts, &s.value);
        }
        buckets
            .into_iter()
            .map(|(ts, a)| {
                let value = match agg {
                    twinlet_proto::model::Aggregate::Last => a.last.clone().map(|(_, v)| v),
                    twinlet_proto::model::Aggregate::Avg => a.avg().map(Value::Number),
                    twinlet_proto::model::Aggregate::Min => a.min.map(Value::Number),
                    twinlet_proto::model::Aggregate::Max => a.max.map(Value::Number),
                    twinlet_proto::model::Aggregate::Count => Some(Value::Number(a.n as f64)),
                };
                TelemetryQueryResultPointsItem {
                    ts,
                    value,
                    n: Some(a.n as i64),
                }
            })
            .collect()
    };
    let truncated = points.len() as i64 > limit;
    if truncated {
        // Keep the newest points: that is what "recent history" asks for.
        let cut = points.len() - limit as usize;
        points.drain(..cut);
    }
    ok(TelemetryQueryResult {
        points,
        unit,
        truncated,
    })
}

fn wait_matches(q: &TelemetryWaitParams, v: &Value) -> bool {
    use twinlet_proto::model::RuleOp;
    let op = match q.op.unwrap_or(TelemetryWaitParamsOp::Any) {
        TelemetryWaitParamsOp::Any => return true,
        TelemetryWaitParamsOp::Gt => RuleOp::Gt,
        TelemetryWaitParamsOp::Ge => RuleOp::Ge,
        TelemetryWaitParamsOp::Lt => RuleOp::Lt,
        TelemetryWaitParamsOp::Le => RuleOp::Le,
        TelemetryWaitParamsOp::Eq => RuleOp::Eq,
        TelemetryWaitParamsOp::Ne => RuleOp::Ne,
    };
    match &q.value {
        Some(target) => crate::rules::compare(v, op, target),
        None => true,
    }
}

async fn telemetry_wait(core: &Arc<Core>, q: TelemetryWaitParams) -> Result<Json, ApiError> {
    core.device_rec(&q.device_id)?;
    let mut rx = core.tx.subscribe();
    let started = tokio::time::Instant::now();
    let conditional = !matches!(q.op, None | Some(TelemetryWaitParamsOp::Any));
    if conditional && q.value.is_none() {
        return Err(ApiError::invalid_params("A condition needs a value."));
    }
    // A condition that already holds answers at once.
    if conditional
        && let Some(s) = core.latest(&q.device_id).into_iter().find(|s| s.metric == q.metric)
        && wait_matches(&q, &s.value)
    {
        return ok(TelemetryWaitResult {
            matched: true,
            sample: Some(s),
            waited_s: 0.0,
        });
    }
    let timeout = Duration::from_secs_f64(q.timeout_s.unwrap_or(15.0));
    let deadline = started + timeout;
    loop {
        match tokio::time::timeout_at(deadline, rx.recv()).await {
            Ok(Ok(Notification::TelemetrySample(t))) => {
                if let Some(s) = t
                    .samples
                    .into_iter()
                    .find(|s| s.device_id == q.device_id && s.metric == q.metric && wait_matches(&q, &s.value))
                {
                    return ok(TelemetryWaitResult {
                        matched: true,
                        sample: Some(s),
                        waited_s: started.elapsed().as_secs_f64(),
                    });
                }
            }
            Ok(Ok(_)) | Ok(Err(tokio::sync::broadcast::error::RecvError::Lagged(_))) => {}
            Ok(Err(_)) | Err(_) => {
                return ok(TelemetryWaitResult {
                    matched: false,
                    sample: None,
                    waited_s: started.elapsed().as_secs_f64(),
                });
            }
        }
    }
}

// ---- commands --------------------------------------------------------------------------------------------

fn args_text(args: &Option<twinlet_proto::serde_util::JsonObject>) -> String {
    match args {
        Some(a) if !a.is_empty() => {
            let parts: Vec<String> = a.iter().map(|(k, v)| format!("{k}: {v}")).collect();
            format!(" ({})", parts.join(", "))
        }
        _ => String::new(),
    }
}

fn describe_device(rec: &DeviceRec) -> String {
    let what = match &rec.transport {
        Transport::Serial(s) => format!("on {}", s.port),
        Transport::Tcp(_) => "over the network".into(),
        Transport::Ssh(s) => format!("over SSH to {}", s.target),
    };
    format!(
        "{} ({}, real device {what})",
        rec.name,
        rec.board.clone().unwrap_or_else(|| "board not set".into())
    )
}

async fn command_send(core: &Arc<Core>, params: Json, person: bool) -> Result<Json, ApiError> {
    let q: CommandSendParams = p(params.clone())?;
    if core.link.is_pending(&q.device_id)
        && core
            .store
            .device_get(&q.device_id)
            .map_err(ApiError::internal)?
            .is_none()
    {
        return Err(ApiError::new(ErrorCode::DevicePending).with("device", q.device_id.clone()));
    }
    let rec = core.device_rec(&q.device_id)?;
    // Hardware class: approval unless simulated or marked "always allow" by the user.
    let exempt = rec.simulated || core.cfg().always_allowed(&rec.id, &q.name);
    if !exempt {
        let ask = Ask {
            summary: format!(
                "Send command \"{}\"{} to {}",
                q.name,
                args_text(&q.args),
                describe_device(&rec)
            ),
            effects: vec![format!("{} runs the command immediately", rec.name)],
            always: Some((rec.id.clone(), q.name.clone())),
        };
        if let Gate::Required(r) = core.approvals.gate(core, "command.send", &params, ask, person).await? {
            return required(r);
        }
    }
    let origin = "control";
    let out = crate::link::send_command(
        core,
        &q.device_id,
        &q.name,
        q.args.clone(),
        q.timeout_s.unwrap_or(10.0),
        origin,
    )
    .await?;
    ok(CommandSendDone {
        command_id: out.command_id,
        ok: true,
        result: out.result,
        elapsed_ms: out.elapsed_ms,
    })
}

// ---- serial (approval and grants; the broker is twinlet-serial) ------------------------------------------

async fn serial_write(core: &Arc<Core>, params: Json, person: bool) -> Result<Json, ApiError> {
    let port = params["port"].as_str().unwrap_or("").to_string();
    let granted = core.serial_grants.lock().unwrap().contains(&port);
    let mut newly = false;
    if !granted {
        let data = params["data"].as_str().unwrap_or("");
        let shown: String = data.chars().take(60).collect();
        let ask = Ask {
            summary: format!("Write \"{shown}\" to the board on {port}, and allow writing to it until the port closes"),
            effects: vec!["The board receives the text and may act on it".into()],
            always: None,
        };
        match core.approvals.gate(core, "serial.write", &params, ask, person).await? {
            Gate::Required(r) => return required(r),
            Gate::Run => newly = !person,
        }
    }
    let r = core.call_service("serial.write", without_approval(params)).await?;
    if newly {
        // The approval grants this port session: later writes need no new approval.
        core.serial_grants.lock().unwrap().insert(port);
    }
    Ok(r)
}

/// Watch serial notifications: a port that closed or vanished loses its write grant.
pub fn track_serial_grants(core: &Arc<Core>, n: &Notification) {
    if let Notification::SerialPortsChanged(c) = n {
        let open: HashSet<String> = c
            .ports
            .iter()
            .filter(|p| !matches!(p.state, twinlet_proto::model::SerialPortState::Closed))
            .map(|p| p.port.clone())
            .collect();
        core.serial_grants.lock().unwrap().retain(|p| open.contains(p));
    }
}

// ---- flashing (daemon part of forge+daemon) --------------------------------------------------------------

async fn sketch_flash(core: &Arc<Core>, params: Json, person: bool) -> Result<Json, ApiError> {
    let q: SketchFlashParams = p(params.clone())?;
    let (target, provision, rec) = match (&q.device_id, &q.target) {
        (Some(id), _) => {
            let rec = core.device_rec(id)?;
            if rec.simulated {
                return Err(ApiError::unsupported(
                    "A simulated device runs no firmware; change its behaviour with sim_update.",
                ));
            }
            let board = || -> Result<String, ApiError> {
                rec.board.clone().ok_or_else(|| {
                    ApiError::new(ErrorCode::BoardAmbiguous)
                        .with("port", transport_where(&rec.transport))
                        .with("candidates", json!(["(no board chosen yet)"]))
                })
            };
            let target = match &rec.transport {
                Transport::Serial(s) => FlashTarget::Serial(FlashTargetSerial {
                    port: s.port.clone(),
                    board: board()?,
                }),
                Transport::Tcp(t) => {
                    let address = t
                        .peer
                        .as_ref()
                        .and_then(|p| p.parse::<std::net::SocketAddr>().ok())
                        .map(|a| a.ip().to_string())
                        .ok_or_else(|| {
                            ApiError::new(ErrorCode::DeviceOffline)
                                .with("device", rec.name.clone())
                                .with("ago", crate::util::ago(core.now(), rec.last_seen))
                        })?;
                    FlashTarget::Ota(FlashTargetOta {
                        address,
                        board: board()?,
                    })
                }
                Transport::Ssh(s) => FlashTarget::Ssh(FlashTargetSsh {
                    target: s.target.clone(),
                    remote_dir: None,
                }),
            };
            let provision = build_provision(core, &rec)?;
            (target, Some(provision), Some(rec))
        }
        (None, Some(t)) => (t.clone(), None, None),
        (None, None) => return Err(ApiError::invalid_params("Give device_id (or a target).")),
    };
    let what = match &target {
        FlashTarget::Serial(s) => format!("{} on {}", s.board, s.port),
        FlashTarget::Ota(o) => format!("{} at {} (over the air)", o.board, o.address),
        FlashTarget::Ssh(s) => format!("{} over SSH", s.target),
    };
    let name = rec
        .as_ref()
        .map(|r| r.name.clone())
        .unwrap_or_else(|| "the board".into());
    let ask = Ask {
        summary: format!("Flash sketch \"{}\" to {name} ({what})", q.sketch_id),
        effects: vec![
            format!("Replaces the firmware now running on {name}"),
            "The device restarts".into(),
        ],
        always: None,
    };
    if let Gate::Required(r) = core.approvals.gate(core, "sketch.flash", &params, ask, person).await? {
        return required(r);
    }
    let mut fwd = json!({"sketch_id": q.sketch_id, "target": target});
    if let Some(pv) = &provision {
        fwd["provision"] = serde_json::to_value(pv).map_err(|e| ApiError::internal(e.to_string()))?;
    }
    if let Some(w) = q.wait_online_s {
        fwd["wait_online_s"] = json!(w);
    }
    let mut result = core.call_service("sketch.flash", fwd).await?;
    if let Some(rec) = rec {
        let build = result["build"].as_str().unwrap_or("").to_string();
        if result["ok"] == true {
            if let Ok(Some(mut r)) = core.store.device_get(&rec.id) {
                r.sketch_id = Some(q.sketch_id.clone());
                let _ = core.store.device_put(&r);
            }
            // Online with the new build = the device said hello with fw.build equal to this build.
            let wait = Duration::from_secs_f64(q.wait_online_s.unwrap_or(30.0).max(0.0));
            let deadline = tokio::time::Instant::now() + wait;
            let mut online = false;
            loop {
                if let Ok(Some(r)) = core.store.device_get(&rec.id)
                    && core.status_of(&r) == DeviceStatus::Online
                    && r.firmware.as_ref().and_then(|f| f.build.as_deref()) == Some(build.as_str())
                {
                    online = true;
                    break;
                }
                if tokio::time::Instant::now() >= deadline {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(200)).await;
            }
            result["online"] = json!(online);
            core.event(
                twinlet_proto::model::EventType::FlashDone,
                Some(&rec.id),
                None,
                None,
                &format!("Flashed \"{}\" to {}.", q.sketch_id, rec.name),
                json!({"build": build, "online": online})
                    .as_object()
                    .cloned()
                    .unwrap_or_default(),
            );
        }
    }
    Ok(result)
}

fn transport_where(t: &Transport) -> String {
    match t {
        Transport::Serial(s) => s.port.clone(),
        Transport::Tcp(t) => t.peer.clone().unwrap_or_else(|| "the network".into()),
        Transport::Ssh(s) => s.target.clone(),
    }
}

/// Values baked into the build: id, where to connect, the pairing key, Wi-Fi (network boards only).
fn build_provision(core: &Core, rec: &DeviceRec) -> Result<Provision, ApiError> {
    let token = {
        let mut s = core.secrets.lock().unwrap();
        match s.key_b64(&rec.id) {
            Some(k) => k,
            None => {
                let k = core.entropy().key();
                s.set_key(&rec.id, &k).map_err(ApiError::internal)?;
                twinlet_proto::tlp::auth::encode_key(&k)
            }
        }
    };
    let (wifi_ssid, wifi_pass) = match &rec.transport {
        Transport::Tcp(_) => {
            let s = core.secrets.lock().unwrap();
            let w = s.default_wifi().ok_or_else(|| ApiError::new(ErrorCode::WifiNotSet))?;
            (Some(w.ssid.clone()), Some(w.password.clone()))
        }
        _ => (None, None),
    };
    let host = match &rec.transport {
        Transport::Tcp(_) => local_addresses().into_iter().next(),
        _ => None,
    };
    Ok(Provision {
        device_id: rec.id.clone(),
        host: Some(host.unwrap_or_default()),
        port: core.link.tcp_port().map(i64::from).unwrap_or(4810),
        token,
        wifi_ssid,
        wifi_pass,
    })
}
