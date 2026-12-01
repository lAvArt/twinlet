// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT

//! Rule evaluation (`04-data-model.md` § Rule): on every new sample and once a second (for `stale`
//! and `hold_s`). One condition over one metric of a device or a context; `hold_s` is hysteresis in
//! time for both triggering and clearing.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use serde_json::json;
use twinlet_proto::model::{
    Aggregate, EventType, Rule, RuleAction, RuleActionCommandOn, RuleKind, RuleOp, RuleScope, RuleState, Value,
};

use crate::core::Core;
use crate::space::Agg;

#[derive(Debug, Clone, Default)]
struct Rt {
    /// A state the rule is moving towards, and since when (clock ms).
    candidate: Option<(RuleState, i64)>,
    /// When the rule started being evaluated (baseline for `stale` without any data).
    armed_at: i64,
}

/// In-memory timers of every rule.
#[derive(Default)]
pub struct RuleRuntime {
    st: Mutex<HashMap<String, Rt>>,
    eval: tokio::sync::Mutex<()>,
}

impl RuleRuntime {
    /// Forget a rule's timers (after update or removal).
    pub fn reset(&self, id: &str) {
        self.st.lock().unwrap().remove(id);
    }
}

/// The (device, metric) series a rule looks at.
pub fn series(core: &Core, rule: &Rule) -> Vec<String> {
    match &rule.scope {
        RuleScope::Device(d) => vec![d.device_id.clone()],
        RuleScope::Context(c) => {
            let Ok(Some(ctx)) = core.store.context_get(&c.context_id) else {
                return vec![];
            };
            let devices = core.store.device_list().unwrap_or_default();
            crate::space::members(&ctx, &devices)
                .into_iter()
                .map(|(id, _)| id)
                .filter(|id| crate::space::metric_counts(&ctx, id, &rule.metric))
                .collect()
        }
    }
}

/// The condition now: `Some(true)` holds, `Some(false)` does not, `None` unknown (no data).
pub fn condition(core: &Core, rule: &Rule, now: i64, armed_at: i64) -> Option<bool> {
    let devices = series(core, rule);
    let window_ms = rule.window_s.unwrap_or(0).max(0) * 1000;
    match rule.kind {
        RuleKind::Stale => {
            let newest = devices
                .iter()
                .filter_map(|d| core.store.sample_newest_ts(d, &rule.metric).ok().flatten())
                .max();
            // Without any data yet, the time the rule started watching is the baseline.
            let base = newest.unwrap_or(armed_at);
            Some(now - base >= window_ms.max(1000))
        }
        RuleKind::Threshold => {
            let agg = rule.aggregate.unwrap_or(Aggregate::Last);
            let mut a = Agg::default();
            let from = if window_ms == 0 { i64::MIN / 2 } else { now - window_ms };
            for d in &devices {
                let raw = if window_ms == 0 {
                    core.store.samples_range(d, &rule.metric, from, now, 1, true)
                } else {
                    core.store.samples_range(d, &rule.metric, from, now, 100_000, false)
                }
                .unwrap_or_default();
                for s in core.samples_from_raw(&raw) {
                    a.add(s.ts, &s.value);
                }
            }
            let actual: Option<Value> = match agg {
                Aggregate::Last => a.last.map(|(_, v)| v),
                Aggregate::Avg => a.avg().map(Value::Number),
                Aggregate::Min => a.min.map(Value::Number),
                Aggregate::Max => a.max.map(Value::Number),
                Aggregate::Count => Some(Value::Number(a.n as f64)),
            };
            let (Some(actual), Some(op), Some(target)) = (actual, rule.op, rule.value.as_ref()) else {
                return None;
            };
            Some(compare(&actual, op, target))
        }
    }
}

/// `actual op target`. Numbers and booleans compare as numbers; strings only for eq/ne.
pub fn compare(actual: &Value, op: RuleOp, target: &Value) -> bool {
    match (actual.as_f64(), target.as_f64()) {
        (Some(a), Some(b)) => match op {
            RuleOp::Gt => a > b,
            RuleOp::Ge => a >= b,
            RuleOp::Lt => a < b,
            RuleOp::Le => a <= b,
            RuleOp::Eq => a == b,
            RuleOp::Ne => a != b,
        },
        _ => {
            let (a, b) = (text(actual), text(target));
            match op {
                RuleOp::Eq => a == b,
                RuleOp::Ne => a != b,
                _ => false,
            }
        }
    }
}

fn text(v: &Value) -> String {
    match v {
        Value::String(s) => s.clone(),
        Value::Number(n) => n.to_string(),
        Value::Bool(b) => b.to_string(),
    }
}

/// Evaluate every enabled rule now (spawned so callers on the telemetry path do not wait).
pub fn evaluate_all(core: &Arc<Core>) {
    let c = core.clone();
    tokio::spawn(async move { evaluate_now(&c).await });
}

/// Evaluate every enabled rule and apply transitions; returns when done (tests call this).
pub async fn evaluate_now(core: &Arc<Core>) {
    let _guard = core.rules.eval.lock().await;
    let now = core.now();
    let rules = core.store.rule_list().unwrap_or_default();
    for rule in rules {
        if !rule.enabled.unwrap_or(true) {
            continue;
        }
        step(core, &rule, now).await;
    }
}

async fn step(core: &Arc<Core>, rule: &Rule, now: i64) {
    let armed_at = {
        let mut st = core.rules.st.lock().unwrap();
        st.entry(rule.id.clone())
            .or_insert_with(|| Rt {
                candidate: None,
                armed_at: now,
            })
            .armed_at
    };
    let cond = condition(core, rule, now, armed_at);
    let current = rule.state.unwrap_or(RuleState::Unknown);
    let Some(cond) = cond else { return };
    let desired = if cond { RuleState::Triggered } else { RuleState::Ok };
    let hold_ms = rule.hold_s.unwrap_or(0).max(0) * 1000;
    let go = {
        let mut st = core.rules.st.lock().unwrap();
        let rt = st.entry(rule.id.clone()).or_default();
        if desired == current {
            rt.candidate = None;
            false
        } else if current == RuleState::Unknown && desired == RuleState::Ok {
            rt.candidate = None;
            true
        } else {
            let since = match rt.candidate {
                Some((s, t)) if s == desired => t,
                _ => {
                    rt.candidate = Some((desired, now));
                    now
                }
            };
            if now - since >= hold_ms {
                rt.candidate = None;
                true
            } else {
                false
            }
        }
    };
    if !go {
        return;
    }
    if core.store.rule_set_state(&rule.id, desired, Some(now)).is_err() {
        return;
    }
    let (ctx, dev) = match &rule.scope {
        RuleScope::Context(c) => (Some(c.context_id.as_str()), None),
        RuleScope::Device(d) => (None, Some(d.device_id.as_str())),
    };
    let custom = rule.actions.iter().flatten().find_map(|a| match a {
        RuleAction::Notify(n) => n.message.clone(),
        _ => None,
    });
    match (current, desired) {
        (_, RuleState::Triggered) => {
            let msg = custom.unwrap_or_else(|| format!("Rule \"{}\" triggered.", rule.name));
            core.event(
                EventType::RuleTriggered,
                dev,
                ctx,
                Some(&rule.id),
                &msg,
                json!({"metric": rule.metric}).as_object().cloned().unwrap_or_default(),
            );
            core.notifier.info(&format!("Twinlet: {}", rule.name), &msg);
        }
        (RuleState::Triggered, RuleState::Ok) => {
            core.event(
                EventType::RuleCleared,
                dev,
                ctx,
                Some(&rule.id),
                &format!("Rule \"{}\" cleared.", rule.name),
                Default::default(),
            );
        }
        _ => {}
    }
    core.emit(twinlet_proto::api::Notification::ContextChanged(
        twinlet_proto::api::ContextChangedNotification {
            what: twinlet_proto::api::ContextChangedNotificationWhat::Rules,
            id: Some(rule.id.clone()),
        },
    ));
    // Command actions: approved by a person when the rule was created; firing does not ask again.
    if current == RuleState::Unknown && desired == RuleState::Ok {
        return;
    }
    for a in rule.actions.iter().flatten() {
        if let RuleAction::Command(c) = a {
            let on = c.on.unwrap_or(RuleActionCommandOn::Trigger);
            let fire = matches!(
                (on, desired),
                (RuleActionCommandOn::Trigger, RuleState::Triggered) | (RuleActionCommandOn::Clear, RuleState::Ok)
            );
            if fire {
                let core = core.clone();
                let c = c.clone();
                let origin = format!("rule:{}", rule.id);
                tokio::spawn(async move {
                    let _ =
                        crate::link::send_command(&core, &c.device_id, &c.name, c.args.clone(), 10.0, &origin).await;
                });
            }
        }
    }
}
