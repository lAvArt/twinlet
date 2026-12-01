// Copyright (c) 2026 Twinise and LAS Leicester Ltd
// SPDX-License-Identifier: MIT

//! Command line of `twinlet sim run | conformance | host`.
//!
//! Supervision by the daemon (`twinlet sim run SPEC --events --control-stdin --exit-on-stdin-eof`):
//!
//! * stdout carries one JSON object per line: `{"event":"connected","peer":…}`,
//!   `{"event":"welcome","id":…,"state":"approved"|"pending"}`, `{"event":"paired"}` (a key arrived;
//!   the key is never printed), `{"event":"disconnected","reason":…}`, `{"event":"retry","in_s":…}`,
//!   and finally `{"event":"stopped","reason":…}`.
//! * stdin accepts one JSON object per line: the params of `sim.inject` as they arrive at the daemon
//!   (`{"set":{…},"fault":"disconnect"|"freeze"|"garbage","for_s":30}`, `sim_id` ignored), or
//!   `{"stop":true}`. A line that cannot be applied is reported on stderr and ignored.
//! * SIGINT/SIGTERM: the device says `bye{shutdown}` and exits 0.

use std::path::PathBuf;
use std::process::ExitCode;
use std::sync::Arc;
use std::time::Duration;

use clap::{Args, Parser, Subcommand};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::mpsc;
use twinlet_proto::tlp::{self, auth};

use crate::conformance::{self, Status};
use crate::device::{Control, DeviceOptions, SessionEnd, SimDevice, SimEvent};
use crate::host::{self, HostOptions};
use crate::link;
use crate::script::Script;
use crate::spec;

#[derive(Parser, Debug)]
#[command(
    name = "twinlet sim",
    about = "Simulated devices, the protocol conformance suite, and a mock host."
)]
struct Cli {
    #[command(subcommand)]
    cmd: Cmd,
}

#[derive(Subcommand, Debug)]
enum Cmd {
    /// Run a virtual device from a SimSpec file or a preset (blink, climate, door, power, motion).
    Run(RunArgs),
    /// Run the protocol test-suite against a host.
    Conformance(ConfArgs),
    /// Play the host side and check what a device sends (firmware library tests, bench).
    Host(HostArgs),
}

#[derive(Args, Debug)]
struct RunArgs {
    /// SimSpec JSON file, or a preset name.
    spec: Option<String>,
    /// Use a preset instead of a file.
    #[arg(long, conflicts_with = "spec")]
    preset: Option<String>,
    /// Host to connect to over TCP.
    #[arg(long, default_value = "127.0.0.1:4810", conflicts_with = "serial")]
    host: String,
    /// Speak TLP on a serial device or pseudo-terminal instead of TCP.
    #[arg(long)]
    serial: Option<PathBuf>,
    /// Pairing key (base64url or 64 hex digits). Also read from TWINLET_SIM_KEY, which (unlike the command
    /// line) other local users cannot see; the daemon passes it that way.
    #[arg(long)]
    key: Option<String>,
    /// Override the spec's id.
    #[arg(long)]
    id: Option<String>,
    /// Override the spec's name.
    #[arg(long)]
    name: Option<String>,
    /// Override the spec's seed.
    #[arg(long)]
    seed: Option<i64>,
    /// `hello.board`.
    #[arg(long)]
    board: Option<String>,
    /// Fixed device nonce (tests).
    #[arg(long, hide = true)]
    cn: Option<String>,
    /// Exit after one session instead of reconnecting.
    #[arg(long)]
    once: bool,
    /// Exit after this many seconds.
    #[arg(long)]
    duration: Option<f64>,
    /// JSON event lines on stdout.
    #[arg(long)]
    events: bool,
    /// Read control lines (sim.inject params, {"stop":true}) from stdin.
    #[arg(long)]
    control_stdin: bool,
    /// Stop when stdin closes (the supervisor went away).
    #[arg(long, requires = "control_stdin")]
    exit_on_stdin_eof: bool,
    /// Validate the spec, print it as JSON and exit.
    #[arg(long)]
    check: bool,
}

#[derive(Args, Debug)]
struct ConfArgs {
    /// Host to test.
    #[arg(long, default_value = "127.0.0.1:4810")]
    host: String,
    /// Pairing key of a device the host knows.
    #[arg(long, requires = "uid")]
    key: Option<String>,
    /// Uid of that device.
    #[arg(long)]
    uid: Option<String>,
    /// The listener enforces pairing keys (LAN): a wrong mac must get bye{auth}.
    #[arg(long)]
    expect_auth: bool,
    /// Include cases that wait for timeouts (15 s heartbeat).
    #[arg(long)]
    slow: bool,
    /// The host's control socket, to test command delivery.
    #[arg(long)]
    socket: Option<PathBuf>,
    /// One JSON object instead of text.
    #[arg(long)]
    json: bool,
    /// Run only this case (repeatable).
    #[arg(long = "case")]
    cases: Vec<String>,
}

#[derive(Args, Debug)]
struct HostArgs {
    /// Listen for devices on TCP.
    #[arg(long, conflicts_with = "serial", required_unless_present = "serial")]
    listen: Option<String>,
    /// Use a serial device or pseudo-terminal.
    #[arg(long)]
    serial: Option<PathBuf>,
    /// Pairing key devices must prove.
    #[arg(long)]
    key: Option<String>,
    /// Script to run in each session.
    #[arg(long)]
    script: Option<PathBuf>,
    /// Handle one session and exit with its result.
    #[arg(long)]
    once: bool,
    /// Exit after this many sessions (0 = never), with status 1 if any failed.
    #[arg(long, default_value_t = 0)]
    max_sessions: usize,
    /// Fixed challenge nonce.
    #[arg(long)]
    nonce: Option<String>,
    /// Fixed welcome.time.
    #[arg(long)]
    time: Option<i64>,
    /// welcome.interval_ms.
    #[arg(long, default_value_t = 5000)]
    interval: i64,
    /// Seconds to wait for hello (default 5 on TCP, 60 on serial).
    #[arg(long)]
    hello_timeout: Option<f64>,
    /// Do not print the transcript.
    #[arg(long)]
    quiet: bool,
}

fn parse_key(s: &str) -> Result<[u8; 32], String> {
    if s.len() == 64 && s.bytes().all(|b| b.is_ascii_hexdigit()) {
        let v = hex::decode(s).map_err(|e| e.to_string())?;
        return v.try_into().map_err(|_| "key must be 32 bytes".to_string());
    }
    auth::decode_key(s).map_err(|e| e.to_string())
}

/// Entry point (full argv).
pub async fn main(args: Vec<String>) -> ExitCode {
    let cli = match Cli::try_parse_from(args.iter().skip(1)) {
        Ok(c) => c,
        Err(e) => {
            let _ = e.print();
            return if e.use_stderr() {
                ExitCode::from(2)
            } else {
                ExitCode::SUCCESS
            };
        }
    };
    let res = match cli.cmd {
        Cmd::Run(a) => run(a).await,
        Cmd::Conformance(a) => conf(a).await,
        Cmd::Host(a) => host_cmd(a).await,
    };
    match res {
        Ok(code) => code,
        Err(e) => {
            eprintln!("twinlet sim: {e}");
            ExitCode::FAILURE
        }
    }
}

async fn run(a: RunArgs) -> Result<ExitCode, String> {
    let (mut sp, dir) = match (&a.preset, &a.spec) {
        (Some(p), _) => (
            spec::preset(p).ok_or_else(|| format!("unknown preset {p:?} (presets: {})", spec::PRESETS.join(", ")))?,
            None,
        ),
        (None, Some(s)) => spec::load(s).map_err(|e| e.message())?,
        (None, None) => return Err("give a SimSpec file or --preset NAME".into()),
    };
    if let Some(id) = &a.id {
        sp.id = id.clone();
    }
    if let Some(n) = &a.name {
        sp.name = n.clone();
    }
    if let Some(s) = a.seed {
        sp.seed = Some(s);
    }
    let v = serde_json::to_value(&sp).map_err(|e| e.to_string())?;
    let sp = spec::parse_value(&v, dir.as_deref()).map_err(|e| e.message())?;
    if a.check {
        println!("{}", serde_json::to_string_pretty(&sp).unwrap_or_default());
        return Ok(ExitCode::SUCCESS);
    }
    let env_key = std::env::var("TWINLET_SIM_KEY").ok().filter(|k| !k.is_empty());
    let key = a.key.as_deref().or(env_key.as_deref()).map(parse_key).transpose()?;
    let events = a.events;
    let opts = DeviceOptions {
        key,
        cn: a.cn.clone(),
        board: a.board.clone(),
        serial: a.serial.is_some(),
        base_dir: dir,
        events: Some(Arc::new(move |e: SimEvent| {
            if events {
                println!("{}", e.to_json());
            } else {
                eprintln!("twinlet sim: {}", describe(&e));
            }
        })),
        ..DeviceOptions::default()
    };
    let (ctl_tx, mut ctl_rx) = mpsc::channel::<Control>(32);
    if a.control_stdin {
        let tx = ctl_tx.clone();
        let exit_on_eof = a.exit_on_stdin_eof;
        // Tokio's stdin needs a feature the workspace does not enable; a thread does the same job.
        std::thread::spawn(move || {
            use std::io::BufRead;
            for line in std::io::stdin().lock().lines() {
                let Ok(l) = line else { break };
                if l.trim().is_empty() {
                    continue;
                }
                match Control::parse(&l) {
                    Ok(c) => {
                        if tx.blocking_send(c).is_err() {
                            return;
                        }
                    }
                    Err(e) => eprintln!("twinlet sim: ignoring control line: {e}"),
                }
            }
            if exit_on_eof {
                let _ = tx.blocking_send(Control::Stop);
            }
        });
    }
    {
        let tx = ctl_tx.clone();
        tokio::spawn(async move {
            stop_signal().await;
            let _ = tx.send(Control::Stop).await;
        });
    }
    if let Some(d) = a.duration {
        let tx = ctl_tx.clone();
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_secs_f64(d.max(0.0))).await;
            let _ = tx.send(Control::Stop).await;
        });
    }
    let mut dev = SimDevice::new(sp, opts);
    let end = match &a.serial {
        Some(path) => {
            let path = path.clone();
            dev.run(
                || {
                    let p = path.clone();
                    async move { link::tty(&p, 4096) }
                },
                &mut ctl_rx,
                a.once,
            )
            .await
        }
        None => {
            let host = a.host.clone();
            dev.run(
                || {
                    let h = host.clone();
                    async move {
                        let s = tokio::time::timeout(Duration::from_secs(5), TcpStream::connect(&h))
                            .await
                            .map_err(|_| std::io::Error::new(std::io::ErrorKind::TimedOut, "connect timed out"))??;
                        Ok(link::tcp(s, tlp::MAX_LINE_DEFAULT * 64))
                    }
                },
                &mut ctl_rx,
                a.once,
            )
            .await
        }
    };
    let reason = match &end {
        SessionEnd::Stopped => "stopped".to_string(),
        SessionEnd::Replaced => "replaced by another session for the same device".to_string(),
        SessionEnd::Closed(r) => r.clone(),
        SessionEnd::Away(_) => "away".to_string(),
    };
    if events {
        println!("{}", serde_json::json!({"event": "stopped", "reason": reason}));
    }
    Ok(match end {
        SessionEnd::Stopped | SessionEnd::Away(_) => ExitCode::SUCCESS,
        SessionEnd::Closed(_) if a.once => ExitCode::SUCCESS,
        _ => ExitCode::FAILURE,
    })
}

fn describe(e: &SimEvent) -> String {
    match e {
        SimEvent::Connected { peer } => format!("connected to {peer}"),
        SimEvent::Welcome { id, state } => format!("welcomed as {id} ({state})"),
        SimEvent::Paired => "received a pairing key".into(),
        SimEvent::Disconnected { reason } => format!("disconnected: {reason}"),
        SimEvent::Retry { in_s } => format!("trying again in {in_s} s"),
    }
}

async fn stop_signal() {
    use tokio::signal::unix::{SignalKind, signal};
    let (Ok(mut i), Ok(mut t)) = (signal(SignalKind::interrupt()), signal(SignalKind::terminate())) else {
        return std::future::pending().await;
    };
    tokio::select! {
        _ = i.recv() => {}
        _ = t.recv() => {}
    }
}

async fn conf(a: ConfArgs) -> Result<ExitCode, String> {
    let o = conformance::Options {
        host: a.host.clone(),
        key: a.key.as_deref().map(parse_key).transpose()?,
        uid: a.uid.clone(),
        expect_auth: a.expect_auth,
        slow: a.slow,
        socket: a.socket.clone(),
        only: a.cases.clone(),
    };
    if let Some(bad) = o.only.iter().find(|c| !conformance::CASES.contains(&c.as_str())) {
        return Err(format!(
            "unknown case {bad:?} (cases: {})",
            conformance::CASES.join(", ")
        ));
    }
    let results = conformance::run(&o).await;
    if a.json {
        println!("{}", conformance::to_json(&results));
    } else {
        for r in &results {
            let s = match r.status {
                Status::Ok => "ok  ",
                Status::Fail => "FAIL",
                Status::Skip => "skip",
            };
            println!("{s} {:<26} {}", r.name, r.detail);
        }
        let j = conformance::to_json(&results);
        println!(
            "conformance {}: {} passed, {} failed, {} skipped",
            a.host, j["passed"], j["failed"], j["skipped"]
        );
    }
    let failed = results.iter().any(|r| r.status == Status::Fail);
    Ok(if failed { ExitCode::FAILURE } else { ExitCode::SUCCESS })
}

async fn host_cmd(a: HostArgs) -> Result<ExitCode, String> {
    let script = match &a.script {
        Some(p) => {
            let text = std::fs::read_to_string(p).map_err(|e| format!("cannot read {}: {e}", p.display()))?;
            let name = p
                .file_name()
                .map(|n| n.to_string_lossy().into_owned())
                .unwrap_or_default();
            Some(Arc::new(Script::parse(&name, &text)?))
        }
        None => None,
    };
    let serial = a.serial.is_some();
    let o = HostOptions {
        key: a.key.as_deref().map(parse_key).transpose()?,
        nonce: a.nonce.clone(),
        time: a.time,
        interval_ms: a.interval.max(100),
        serial,
        hello_timeout: Duration::from_secs_f64(a.hello_timeout.unwrap_or(if serial { 60.0 } else { 5.0 })),
        print: !a.quiet,
        ..HostOptions::default()
    };
    let max = if a.once { 1 } else { a.max_sessions };
    if let Some(path) = &a.serial {
        let mut all_ok = true;
        let mut n = 0;
        loop {
            let l =
                link::tty(path, tlp::MAX_LINE_SERIAL).map_err(|e| format!("cannot open {}: {e}", path.display()))?;
            let r = host::session(l, &o, script.as_deref(), None).await;
            all_ok &= r.passed();
            n += 1;
            if max != 0 && n >= max {
                break;
            }
        }
        return Ok(if all_ok { ExitCode::SUCCESS } else { ExitCode::FAILURE });
    }
    let addr = a.listen.clone().unwrap_or_default();
    let listener = TcpListener::bind(&addr)
        .await
        .map_err(|e| format!("cannot listen on {addr}: {e}"))?;
    eprintln!(
        "twinlet sim host: listening on {}",
        listener.local_addr().map(|a| a.to_string()).unwrap_or(addr)
    );
    let all_ok = host::serve_tcp(listener, o, script, max, stop_signal()).await;
    Ok(if all_ok { ExitCode::SUCCESS } else { ExitCode::FAILURE })
}
