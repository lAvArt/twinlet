// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT

//! Desktop notifications over D-Bus (`org.freedesktop.Notifications`): rule alerts, and approval
//! requests with Approve / Deny buttons whose answers the daemon receives itself (so an agent cannot
//! press them through its tools). Disabled in tests: nothing may appear on the user's desktop.

use std::collections::HashMap;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};

use futures_util::StreamExt;
use twinlet_proto::model::Approval;

use crate::core::Core;

const DEST: &str = "org.freedesktop.Notifications";
const PATH: &str = "/org/freedesktop/Notifications";

/// The notification client.
pub struct Notifier {
    enabled: bool,
    actions: AtomicBool,
}

impl Notifier {
    /// `enabled = false` makes every call a no-op.
    pub fn new(enabled: bool) -> Notifier {
        Notifier {
            enabled,
            actions: AtomicBool::new(false),
        }
    }

    /// Whether the notification service shows action buttons (checked once at start).
    pub fn has_actions(&self) -> bool {
        self.enabled && self.actions.load(Ordering::SeqCst)
    }

    /// Ask the notification service for its capabilities.
    pub async fn probe(&self) {
        if !self.enabled || std::env::var_os("DBUS_SESSION_BUS_ADDRESS").is_none() {
            return;
        }
        let r = async {
            let conn = zbus::Connection::session().await?;
            let reply = conn
                .call_method(Some(DEST), PATH, Some(DEST), "GetCapabilities", &())
                .await?;
            let caps: Vec<String> = reply.body().deserialize()?;
            Ok::<_, zbus::Error>(caps)
        }
        .await;
        match r {
            Ok(caps) => self
                .actions
                .store(caps.iter().any(|c| c == "actions"), Ordering::SeqCst),
            Err(e) => tracing::info!("no desktop notifications: {e}"),
        }
    }

    /// Show a plain notification (rule alerts).
    pub fn info(&self, summary: &str, body: &str) {
        if !self.enabled {
            return;
        }
        let (s, b) = (summary.to_string(), body.to_string());
        tokio::spawn(async move {
            if let Err(e) = send(&s, &b, &[]).await {
                tracing::info!("desktop notification failed: {e}");
            }
        });
    }

    /// Show an approval request with Approve / Deny and apply the answer.
    pub fn ask(&self, core: Arc<Core>, approval: Approval) {
        if !self.has_actions() {
            return;
        }
        tokio::spawn(async move {
            let r = async {
                let conn = zbus::Connection::session().await?;
                conn.call_method(
                    Some("org.freedesktop.DBus"),
                    "/org/freedesktop/DBus",
                    Some("org.freedesktop.DBus"),
                    "AddMatch",
                    &("type='signal',interface='org.freedesktop.Notifications',member='ActionInvoked'",),
                )
                .await?;
                let mut invoked = zbus::MessageStream::from(&conn);
                let body = approval.effects.join(" · ");
                let id = notify_on(&conn, &approval.summary, &body, &["deny", "Deny", "approve", "Approve"]).await?;
                let wait = (approval.expires_at - core.now()).max(0) as u64;
                let deadline = tokio::time::Instant::now() + std::time::Duration::from_millis(wait);
                while let Ok(Some(msg)) = tokio::time::timeout_at(deadline, invoked.next()).await {
                    let Ok(msg) = msg else { continue };
                    if msg.header().member().map(|m| m.as_str()) != Some("ActionInvoked") {
                        continue;
                    }
                    let Ok((nid, action)) = msg.body().deserialize::<(u32, String)>() else {
                        continue;
                    };
                    if nid == id {
                        let _ = core.approvals.decide(&core, &approval.id, action == "approve", false);
                        break;
                    }
                }
                Ok::<_, zbus::Error>(())
            }
            .await;
            if let Err(e) = r {
                tracing::info!("approval notification failed: {e}");
            }
        });
    }
}

async fn send(summary: &str, body: &str, actions: &[&str]) -> zbus::Result<u32> {
    let conn = zbus::Connection::session().await?;
    notify_on(&conn, summary, body, actions).await
}

async fn notify_on(conn: &zbus::Connection, summary: &str, body: &str, actions: &[&str]) -> zbus::Result<u32> {
    let hints: HashMap<&str, zbus::Variant<'_>> = HashMap::new();
    let reply = conn
        .call_method(
            Some(DEST),
            PATH,
            Some(DEST),
            "Notify",
            &("Twinlet", 0u32, "", summary, body, actions.to_vec(), hints, -1i32),
        )
        .await?;
    reply.body().deserialize::<u32>()
}
