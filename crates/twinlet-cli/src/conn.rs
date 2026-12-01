// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT

//! One lazily opened control-API connection, shared by every request of the MCP server or the CLI.
//! It is opened on first use (so `initialize` works with no daemon running), started by
//! [`ControlClient`] when the daemon is absent, and reopened after the daemon restarts.

use std::path::PathBuf;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};

use serde_json::Value;
use tokio::sync::Mutex;
use twinlet_proto::rpc::ClientKind;
use twinlet_proto::{ApiError, ConnectOptions, ControlClient, Env, ErrorCode};

/// Where and how to connect.
#[derive(Debug, Clone)]
pub struct ConnectConfig {
    /// Paths (control socket) and network setting.
    pub env: Env,
    /// Socket override (tests); default: the environment's control socket.
    pub socket: Option<PathBuf>,
    /// Start `twinlet daemon` when nothing listens.
    pub autostart: bool,
    /// `hello.client`.
    pub client: ClientKind,
}

impl ConnectConfig {
    /// From the process environment, autostart on.
    pub fn from_env(client: ClientKind) -> ConnectConfig {
        ConnectConfig {
            env: Env::from_env(),
            socket: None,
            autostart: true,
            client,
        }
    }

    /// A fixed socket, never starting anything (tests).
    pub fn socket(path: impl Into<PathBuf>, client: ClientKind) -> ConnectConfig {
        let path = path.into();
        ConnectConfig {
            env: Env::for_test(path.parent().unwrap_or(&path)),
            socket: Some(path),
            autostart: false,
            client,
        }
    }
}

/// A connection plus a generation counter, so subscribers can tell when it was replaced.
pub struct Conn {
    cfg: ConnectConfig,
    current: Mutex<Option<(u64, Arc<ControlClient>)>>,
    generation: AtomicU64,
}

impl Conn {
    /// Not connected yet.
    pub fn new(cfg: ConnectConfig) -> Conn {
        Conn {
            cfg,
            current: Mutex::new(None),
            generation: AtomicU64::new(0),
        }
    }

    /// The configuration.
    pub fn config(&self) -> &ConnectConfig {
        &self.cfg
    }

    /// The live client and its generation, connecting first if needed.
    pub async fn client(&self) -> Result<(u64, Arc<ControlClient>), ApiError> {
        let mut cur = self.current.lock().await;
        if let Some((g, c)) = cur.as_ref() {
            return Ok((*g, c.clone()));
        }
        let mut opts = ConnectOptions::new(self.cfg.client);
        opts.socket = self.cfg.socket.clone();
        opts.autostart = self.cfg.autostart;
        let client = Arc::new(ControlClient::connect_with(&self.cfg.env, opts).await?);
        let g = self.generation.fetch_add(1, Ordering::SeqCst) + 1;
        *cur = Some((g, client.clone()));
        Ok((g, client))
    }

    /// Forget generation `g` (its connection closed); the next call reconnects.
    pub async fn drop_generation(&self, g: u64) {
        let mut cur = self.current.lock().await;
        if cur.as_ref().is_some_and(|(cg, _)| *cg == g) {
            *cur = None;
        }
    }

    /// Call `method`. When the connection turns out to be closed, it is dropped so the next call
    /// reconnects; a call that `retry` allows (it changes nothing) is retried once on a fresh connection.
    pub async fn call(&self, method: &str, params: Value, retry: bool) -> Result<Value, ApiError> {
        let (g, client) = self.client().await?;
        match client.call(method, params.clone()).await {
            Err(e) if e.code == ErrorCode::DaemonUnavailable => {
                self.drop_generation(g).await;
                if retry {
                    let (_, client) = self.client().await?;
                    client.call(method, params).await
                } else {
                    Err(e)
                }
            }
            other => other,
        }
    }
}
