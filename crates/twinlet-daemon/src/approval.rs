// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT

//! Approvals (`03-mcp.md` § Safety classes and approval): a guarded or hardware call without
//! `approval` answers `approval_required`; the same call with the id runs once a person approved it
//! (desktop mode, also when no panel or studio is open yet: it then waits for one), or at once (agent mode). Bound to a hash of the method and its arguments, single
//! use, with a lifetime.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use serde_json::Value as Json;
use tokio::sync::Notify;
use twinlet_proto::api::{ApprovalChangedNotification, Notification};
use twinlet_proto::model::{Approval, ApprovalMode, ApprovalModeSetting, ApprovalRequired, ApprovalState, EventType};
use twinlet_proto::serde_util::JsonObject;
use twinlet_proto::{ApiError, ErrorCode};

use crate::core::Core;

/// What a request is about, for the person deciding.
#[derive(Debug, Clone)]
pub struct Ask {
    /// One sentence a person can judge.
    pub summary: String,
    /// What changes in the real world.
    pub effects: Vec<String>,
    /// For "always allow": (device, command) when the request is one command on one device.
    pub always: Option<(String, String)>,
}

#[derive(Debug, Clone)]
struct Entry {
    approval: Approval,
    method: String,
    hash: String,
    params_summary: String,
    always: Option<(String, String)>,
    remember: bool,
}

/// Every approval of this daemon run.
#[derive(Default)]
pub struct Approvals {
    map: Mutex<HashMap<String, Entry>>,
    changed: Notify,
}

/// The gate's verdict.
pub enum Gate {
    /// Go ahead.
    Run,
    /// Answer this instead of running.
    Required(ApprovalRequired),
}

/// Hash of the method and its arguments without `approval`.
pub fn bind_hash(method: &str, params: &Json) -> String {
    let mut p = params.clone();
    if let Some(o) = p.as_object_mut() {
        o.remove("approval");
    }
    crate::util::sha256_hex(format!("{method}\n{}", crate::util::canonical_json(&p)).as_bytes())
}

impl Approvals {
    /// Pending approvals (expired ones are marked and announced first).
    pub fn pending(&self, core: &Core) -> Vec<Approval> {
        self.expire(core);
        let mut v: Vec<Approval> = self
            .map
            .lock()
            .unwrap()
            .values()
            .filter(|e| e.approval.state == ApprovalState::Pending)
            .map(|e| e.approval.clone())
            .collect();
        v.sort_by_key(|a| a.expires_at);
        v
    }

    fn expire(&self, core: &Core) {
        let now = core.now();
        let mut expired = Vec::new();
        {
            let mut m = self.map.lock().unwrap();
            for e in m.values_mut() {
                if e.approval.state == ApprovalState::Pending && e.approval.expires_at <= now {
                    e.approval.state = ApprovalState::Expired;
                    expired.push(e.clone());
                }
            }
        }
        for e in expired {
            announce(core, &e);
        }
    }

    /// Record a person's decision. Errors: NOT_FOUND, APPROVAL_EXPIRED.
    pub fn decide(&self, core: &Core, id: &str, approve: bool, always: bool) -> Result<(), ApiError> {
        self.expire(core);
        let entry = {
            let mut m = self.map.lock().unwrap();
            let e = m.get_mut(id).ok_or_else(|| ApiError::not_found("approval", id))?;
            if e.approval.state != ApprovalState::Pending {
                return Err(ApiError::new(ErrorCode::ApprovalExpired));
            }
            e.approval.state = if approve {
                ApprovalState::Approved
            } else {
                ApprovalState::Denied
            };
            e.remember = approve && always;
            e.clone()
        };
        if entry.remember
            && let Some((dev, cmd)) = &entry.always
            && let Err(err) = core.settings.write().unwrap().add_auto_approve(dev, cmd)
        {
            tracing::warn!("cannot save always-allow: {err}");
        }
        core.event(
            EventType::ApprovalDecided,
            None,
            None,
            None,
            &format!(
                "{}: {}",
                if approve { "Approved" } else { "Denied" },
                entry.approval.summary
            ),
            obj(serde_json::json!({"approval_id": id, "approved": approve, "method": entry.method})),
        );
        announce(core, &entry);
        self.changed.notify_waiters();
        Ok(())
    }

    /// The approval gate for one call. `peer_is_person` skips it (the plugin or studio is a person).
    pub async fn gate(
        &self,
        core: &Arc<Core>,
        method: &str,
        params: &Json,
        ask: Ask,
        peer_is_person: bool,
    ) -> Result<Gate, ApiError> {
        if peer_is_person || core.cfg().approval_mode() == ApprovalModeSetting::Off {
            return Ok(Gate::Run);
        }
        let hash = bind_hash(method, params);
        match params.get("approval").and_then(Json::as_str) {
            Some(id) => self.redeem(core, id, &hash).await.map(|_| Gate::Run),
            None => Ok(Gate::Required(self.create(core, method, params, hash, ask))),
        }
    }

    fn create(&self, core: &Arc<Core>, method: &str, params: &Json, hash: String, ask: Ask) -> ApprovalRequired {
        let setting = core.cfg().approval_mode();
        // Desktop mode stays desktop mode even when nothing can show the request right now: it waits for a
        // person to open the panel or the studio (fail closed). Only `safety.approval = "agent"` lets the
        // caller's second call be the confirmation.
        let can_show = can_show(core);
        let mode = if setting == ApprovalModeSetting::Desktop {
            ApprovalMode::Desktop
        } else {
            ApprovalMode::Agent
        };
        let id = format!("ap_{}", core.entropy().token(12));
        let approval = Approval {
            id: id.clone(),
            mode,
            summary: ask.summary.clone(),
            effects: ask.effects.clone(),
            expires_at: core.now() + core.cfg().approval_timeout_s() * 1000,
            state: ApprovalState::Pending,
        };
        let tool = twinlet_proto::method_info(method)
            .and_then(|m| m.mcp_tool)
            .unwrap_or(method);
        let next = match mode {
            ApprovalMode::Desktop if !can_show => format!(
                "Nobody can see this request yet: no Twinlet panel or studio is open and desktop notifications cannot ask. \
                 Tell the user what you are about to do and ask them to open the Twinlet studio (`twinlet studio`) or panel \
                 and approve it there. Then call {tool} again with the same arguments plus approval: \"{id}\"."
            ),
            ApprovalMode::Desktop => format!(
                "Tell the user what you are about to do and ask them to approve it on the desktop. Then call {tool} again with the same arguments plus approval: \"{id}\"."
            ),
            ApprovalMode::Agent => format!(
                "Tell the user what you are about to do and make sure they want it. Then call {tool} again with the same arguments plus approval: \"{id}\"."
            ),
        };
        let mut p = params.clone();
        if let Some(o) = p.as_object_mut() {
            o.remove("approval");
        }
        let entry = Entry {
            approval: approval.clone(),
            method: method.to_string(),
            hash,
            params_summary: crate::util::canonical_json(&p).chars().take(300).collect(),
            always: ask.always,
            remember: false,
        };
        self.map.lock().unwrap().insert(id.clone(), entry.clone());
        core.event(
            EventType::ApprovalRequested,
            None,
            None,
            None,
            &format!("Approval asked: {}", approval.summary),
            obj(serde_json::json!({"approval_id": id, "method": method, "mode": mode})),
        );
        announce(core, &entry);
        if mode == ApprovalMode::Desktop {
            core.notifier.ask(core.clone(), approval.clone());
        }
        ApprovalRequired {
            status: Default::default(),
            approval,
            next,
        }
    }

    async fn redeem(&self, core: &Arc<Core>, id: &str, hash: &str) -> Result<(), ApiError> {
        self.expire(core);
        let deadline = tokio::time::Instant::now() + core.opts.approval_wait;
        loop {
            let notified = self.changed.notified();
            {
                let mut m = self.map.lock().unwrap();
                let Some(e) = m.get_mut(id) else {
                    return Err(ApiError::new(ErrorCode::ApprovalExpired));
                };
                if e.hash != hash {
                    return Err(ApiError::new(ErrorCode::ApprovalExpired));
                }
                match e.approval.state {
                    ApprovalState::Approved => {
                        m.remove(id); // single use
                        return Ok(());
                    }
                    ApprovalState::Denied => {
                        m.remove(id);
                        return Err(ApiError::new(ErrorCode::ApprovalDenied));
                    }
                    ApprovalState::Expired => {
                        m.remove(id);
                        return Err(ApiError::new(ErrorCode::ApprovalExpired));
                    }
                    ApprovalState::Pending if e.approval.mode == ApprovalMode::Agent => {
                        // Agent mode: the second call is the confirmation.
                        e.approval.state = ApprovalState::Approved;
                        let done = e.clone();
                        m.remove(id);
                        drop(m);
                        announce(core, &done);
                        return Ok(());
                    }
                    ApprovalState::Pending => {}
                }
            }
            tokio::select! {
                _ = notified => {}
                _ = tokio::time::sleep_until(deadline) => return Err(ApiError::new(ErrorCode::ApprovalPending)),
                _ = tokio::time::sleep(std::time::Duration::from_millis(500)) => self.expire(core),
            }
        }
    }
}

/// Whether a person can see a desktop approval now: a panel or studio is connected, or desktop
/// notifications can carry Approve/Deny buttons.
pub fn can_show(core: &Core) -> bool {
    core.presence.plugins.load(std::sync::atomic::Ordering::SeqCst) > 0
        || core.presence.studios.load(std::sync::atomic::Ordering::SeqCst) > 0
        || core.notifier.has_actions()
}

fn announce(core: &Core, e: &Entry) {
    core.emit(Notification::ApprovalChanged(ApprovalChangedNotification {
        approval: e.approval.clone(),
        method: Some(e.method.clone()),
        params_summary: Some(e.params_summary.clone()),
    }));
}

fn obj(v: Json) -> JsonObject {
    v.as_object().cloned().unwrap_or_default()
}
