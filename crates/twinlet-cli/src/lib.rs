// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT

//! Twinlet's agent surface (work package 5): the command line (`twinlet <noun> <verb>`, `doctor`,
//! `studio`, `wifi add`, `skill install`, `--version`) and the MCP server (`twinlet mcp`), both thin
//! clients of the control API, plus the agent guide (`AGENTS.md`) they serve.
//!
//! `main(args)` receives the full argv (`args[0]` is the program) for everything the `twinlet` binary
//! does not route to another crate.

#![warn(missing_docs)]

pub mod b64;
pub mod brand;
pub mod catalog;
pub mod cli;
pub mod conn;
pub mod guide;
pub mod mcp;
pub mod render;

use std::process::ExitCode;

use twinlet_proto::rpc::ClientKind;

use crate::conn::ConnectConfig;

/// `twinlet ...`: the command line, or the MCP server for `twinlet mcp`.
pub async fn main(args: Vec<String>) -> ExitCode {
    if args.get(1).map(String::as_str) == Some("mcp") && !args.iter().any(|a| a == "--help" || a == "-h") {
        return mcp_main(&args[2..]).await;
    }
    let stdout = std::io::stdout();
    let stderr = std::io::stderr();
    let mut out = stdout.lock();
    let mut err = stderr.lock();
    let tty = std::path::PathBuf::from("/dev/tty");
    let mut io = cli::Io {
        out: &mut out,
        err: &mut err,
        tty: tty.exists().then_some(tty),
        home: std::env::var_os("HOME").map(Into::into),
    };
    let code = cli::run(&args, ConnectConfig::from_env(ClientKind::Cli), &mut io).await;
    ExitCode::from(code as u8)
}

async fn mcp_main(rest: &[String]) -> ExitCode {
    let mut spec = "all".to_string();
    let mut i = 0;
    while i < rest.len() {
        match rest[i].as_str() {
            "--tools" => {
                let Some(v) = rest.get(i + 1) else {
                    eprintln!("twinlet mcp: --tools needs a list such as core,serial");
                    return ExitCode::from(2);
                };
                spec = v.clone();
                i += 2;
            }
            other => match other.strip_prefix("--tools=") {
                Some(v) => {
                    spec = v.to_string();
                    i += 1;
                }
                None => {
                    eprintln!("twinlet mcp: unknown argument {other}\n\n{}", cli::mcp_help());
                    return ExitCode::from(2);
                }
            },
        }
    }
    let enabled = match catalog::parse_toolsets(&spec) {
        Ok(s) => s,
        Err(e) => {
            eprintln!("twinlet mcp: {e}");
            return ExitCode::from(2);
        }
    };
    let opts = mcp::McpOptions {
        conn: ConnectConfig::from_env(ClientKind::Mcp),
        enabled,
    };
    let (stdin, stdout) = rmcp::transport::stdio();
    match mcp::serve(opts, stdin, stdout).await {
        Ok(()) => ExitCode::SUCCESS,
        Err(e) => {
            // stdout belongs to the protocol; diagnostics go to stderr only.
            eprintln!("twinlet mcp: {e}");
            ExitCode::FAILURE
        }
    }
}
