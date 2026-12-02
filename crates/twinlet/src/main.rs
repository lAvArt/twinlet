// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT

//! `twinlet`: the one multi-call binary of the runtime. It only decides which crate handles the
//! command line and runs it on a Tokio runtime; every crate's `main` receives the full argv
//! (`args[0]` is the program path).
//!
//! | Command line | Handled by |
//! | --- | --- |
//! | `twinlet daemon ...` | `twinlet_daemon::main` |
//! | `twinlet mock-control ...` | `twinlet_proto::mock::main` |
//! | `twinlet sim run|conformance|host ...` | `twinlet_sim::main` |
//! | `twinlet serial call ...` | `twinlet_serial::main` |
//! | `twinlet forge ...` | `twinlet_forge::main` |
//! | `twinlet geo ...` | `twinlet_geo::main` |
//! | everything else, including `twinlet mcp`, `--version`, `doctor` and `<noun> <verb>` | `twinlet_cli::main` |
//!
//! `sim` and `serial` are also control-API nouns (`twinlet sim list`, `twinlet serial ports`), so
//! only the listed sub-words go to the simulator and serial crates.

use std::process::ExitCode;

/// Which crate handles a command line.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Route {
    Daemon,
    MockControl,
    Sim,
    Serial,
    Forge,
    Geo,
    Cli,
}

fn route(args: &[String]) -> Route {
    let word = |i: usize| args.get(i).map(String::as_str);
    match (word(1), word(2)) {
        (Some("daemon"), _) => Route::Daemon,
        (Some("mock-control"), _) => Route::MockControl,
        (Some("sim"), Some(sub)) if twinlet_sim::SUBCOMMANDS.contains(&sub) => Route::Sim,
        (Some("serial"), Some("call")) => Route::Serial,
        (Some("forge"), _) => Route::Forge,
        (Some("geo"), _) => Route::Geo,
        _ => Route::Cli,
    }
}

fn main() -> ExitCode {
    let args: Vec<String> = std::env::args().collect();
    // A simulated device is one TCP connection and a few timers: one thread is plenty. The daemon starts one
    // `sim run` per simulator, and a worker thread per core in each of them added up to thousands of threads with
    // a few hundred replayed devices (docs/qa/perf.md).
    let single = route(&args) == Route::Sim && args.get(2).is_some_and(|w| w == "run");
    let builder = if single {
        tokio::runtime::Builder::new_current_thread().enable_all().build()
    } else {
        tokio::runtime::Builder::new_multi_thread().enable_all().build()
    };
    let runtime = match builder {
        Ok(rt) => rt,
        Err(e) => {
            eprintln!("twinlet: cannot start the async runtime: {e}");
            return ExitCode::FAILURE;
        }
    };
    runtime.block_on(async move {
        match route(&args) {
            Route::Daemon => twinlet_daemon::main(args).await,
            Route::MockControl => twinlet_proto::mock::main(args).await,
            Route::Sim => twinlet_sim::main(args).await,
            Route::Serial => twinlet_serial::main(args).await,
            Route::Forge => twinlet_forge::main(args).await,
            Route::Geo => twinlet_geo::main(args).await,
            Route::Cli => twinlet_cli::main(args).await,
        }
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn r(words: &[&str]) -> Route {
        let mut v = vec!["twinlet".to_string()];
        v.extend(words.iter().map(|s| s.to_string()));
        route(&v)
    }

    #[test]
    fn routes() {
        assert_eq!(r(&["daemon"]), Route::Daemon);
        assert_eq!(r(&["mock-control", "--ws", "127.0.0.1:0"]), Route::MockControl);
        assert_eq!(r(&["sim", "run", "spec.json"]), Route::Sim);
        assert_eq!(r(&["sim", "host", "--listen", "127.0.0.1:4899"]), Route::Sim);
        assert_eq!(r(&["sim", "list"]), Route::Cli);
        assert_eq!(r(&["serial", "call", "serial.ports", "{}"]), Route::Serial);
        assert_eq!(r(&["serial", "ports", "--json"]), Route::Cli);
        assert_eq!(r(&["forge"]), Route::Forge);
        assert_eq!(r(&["geo"]), Route::Geo);
        assert_eq!(r(&["mcp"]), Route::Cli);
        assert_eq!(r(&["--version"]), Route::Cli);
        assert_eq!(r(&[]), Route::Cli);
    }
}
